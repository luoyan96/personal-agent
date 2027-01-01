import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { afterEach, expect, it } from 'vitest'
import { provisionTestAccounts } from '../src/auth.js'
import { ChatWorker } from '../src/chat-worker.js'
import { ChatService } from '../src/chat.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed, transaction } from '../src/database.js'
import { serviceFor } from '../src/execution-worker.js'
import { runPersonalModel } from '../src/personal-models.js'
import { readScopedMemory, writeScopedMemory } from '../src/scoped-memory-context.js'
import { readMemoryCurrent, readMemoryEvents } from '../src/scoped-memory-store.js'
import { ScopedMemoryWorker } from '../src/scoped-memory-worker.js'
import { TopicCuratorWorker } from '../src/topic-curator-worker.js'
import { runWorkContext } from '../src/work-context.js'

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
const model = (text: string) => ({ text, failure: null, inputTokens: 80, outputTokens: 50, elapsedMs: 10 })

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'scoped-memory-pipeline-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const keyFile = join(root, 'test.key')
  writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: keyFile, BLOB_ROOT: join(root, 'memory'), DATABASE_PATH: join(root, 'db.sqlite') })
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(id => ({ memberId: `member_${id}`, username: `fixture_${id}`, password: 'FixedSyntheticPassword123!' })))
  const service = (id: 'A' | 'B') => new ChatService(serviceFor(db, `member_${id}`, config).c, config)
  const owner = service('A'), other = service('B')
  for (const s of [owner, other]) transaction(db, () => runPersonalModel(db, s.c.actor, 'createPersonalModel', {
    body: { name: '合成模型', provider: 'deepseek', model: 'synthetic-chat', enabled: true, apiKey: 'synthetic-only-test-key' },
    params: {}, query: {}, headers: { 'Idempotency-Key': randomUUID() },
  } as never, config))
  const call = (s: ChatService, name: RouteName, body: unknown = null, id?: string) => transaction(db, () => s.run(name as never,
    routes[name].request.parse({ body, params: id ? { id } : {}, query: {}, headers: routes[name].method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() } }) as never)) as { data: any }
  const chat = (s: ChatService) => call(s, 'personalConversation', {}).data
  const send = async (s: ChatService, text: string, response = '已收到。') => {
    const group = chat(s).conversation
    const value = call(s, 'agentChatMessage', { text }, group.id).data
    let prompt = ''
    expect(await new ChatWorker(db, config, async input => { prompt = input.prompt; return model(response) }).tick()).toBe(true)
    const turn = call(s, 'chatTurn', null, value.turn.id).data
    expect(turn.status).toBe('succeeded')
    return { value, prompt, turn }
  }
  return { db, config, service, owner, other, call, chat, send }
}

it('uses current Markdown and explicit historical recall, then drops inherited text after a revocation', { timeout: 30_000 }, async () => {
  const f = await fixture()
  const title = 'NEBULA-81 decision', privateText = 'NEBULA-81 calibration memo includes synthetic marker MK-376.'
  const write = (value: Parameters<typeof writeScopedMemory>[3], key = randomUUID()) =>
    transaction(f.db, () => writeScopedMemory(f.owner, 'personal', undefined, value, key))
  const entry = write({ title, text: privateText, kind: 'decision', status: 'active' }).entries[0]!
  const followed = await f.send(f.owner, 'What is the NEBULA-81 decision?', `Here is the synthetic memo: ${privateText}`)
  expect(JSON.parse(followed.prompt).scopedMemory).toMatchObject([{ scope: 'personal', current: expect.stringContaining('MK-376') }])
  expect((await f.send(f.other, 'What is the NEBULA-81 decision?')).prompt).not.toContain('MK-376')
  const echo = await f.send(f.owner, 'Could you repeat the details?', `For my second reply: ${privateText}`)
  const refs = f.db.prepare('SELECT json_extract(request_json,\'$.scopedMemoryRefs\') refs FROM chat_turns WHERE id=?').get(echo.turn.id)
  expect(String(refs?.refs)).toContain(entry.id)

  const revised = { title, text: 'The new calibration uses synthetic method REV-903.', kind: 'decision', status: 'active', id: entry.id, expectedVersion: entry.version } as const
  expect(write(revised).entries[0]).toMatchObject({ status: 'active', version: 2 })
  expect((await f.send(f.owner, 'What is the NEBULA-81 decision?')).prompt).not.toContain('MK-376')
  const earlier = await f.send(f.owner, 'Why did we make the previous NEBULA-81 decision?')
  expect(JSON.parse(earlier.prompt).scopedMemory).toMatchObject([{ scope: 'personal', history: expect.stringContaining('MK-376') }])
  const resolved = { ...revised, status: 'resolved', expectedVersion: 2 } as const
  const key = randomUUID()
  expect(write(resolved, key).entries[0]).toMatchObject({ status: 'resolved', version: 3 })
  // Emulate the recoverable interval between a durable file append and the DB receipt.
  f.db.prepare("DELETE FROM idempotency_results WHERE command='saveScopedMemory' AND key=?").run(key)
  expect(write(resolved, key).entries[0]).toMatchObject({ status: 'resolved', version: 3 })
  expect(readMemoryEvents(f.db, { kind: 'personal', id: f.owner.c.actor.id })).toHaveLength(3)
  expect((await f.send(f.owner, 'What is the NEBULA-81 decision?')).prompt).not.toContain('MK-376')
  const historical = await f.send(f.owner, 'Why did we make the previous NEBULA-81 MK-376 decision?')
  expect(JSON.parse(historical.prompt).scopedMemory).toMatchObject([{ scope: 'personal', history: expect.stringContaining('MK-376') }])
  write({ ...resolved, status: 'revoked', expectedVersion: 3 })
  const final = await f.send(f.owner, 'Why did we make the previous NEBULA-81 decision?')
  expect(final.prompt).not.toContain(privateText)
  expect(JSON.parse(final.prompt).scopedMemory).toBeUndefined()
  expect(readScopedMemory(f.owner, 'personal').log).not.toContain('MK-376')
})

it('mirrors grounded curation and an existing topic lifecycle without using a closed topic again', { timeout: 30_000 }, async () => {
  const f = await fixture(), scope = { kind: 'personal', id: f.owner.c.actor.id } as const
  const { agent } = f.chat(f.owner)
  const topic = f.call(f.owner, 'createAssistantTopic', { assistantId: agent.id, title: 'SYNTHETIC_TOPIC', summary: 'SYNTHETIC_CLOSURE_MARKER', context: 'Synthetic owner note' }).data
  const subject = '离子凝胶对照实验', quote = `我决定${subject}使用原配方，因为仪器只能在这周校准。`
  const first = await f.send(f.owner, quote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => model(JSON.stringify({ action: 'no_change',
    relationship: { remember: [{ kind: 'open_thread', messageId: first.value.message.id, subject, quote }] },
  }))).tick()).toBe(true)
  const current = readMemoryCurrent(f.db, scope)
  expect(current).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'decision', title: subject, text: quote })]))
  expect(current).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'thread', title: 'SYNTHETIC_TOPIC' })]))
  expect(readScopedMemory(f.other, 'personal').entries).toEqual([])
  f.call(f.owner, 'closeAssistantTopic', { expectedVersion: topic.version }, topic.id)
  expect(await new ScopedMemoryWorker(f.db, f.config).tick()).toBe(true)
  const closed = readScopedMemory(f.owner, 'personal')
  expect(closed.current).not.toContain('SYNTHETIC_CLOSURE_MARKER')
  expect(closed.entries).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'resolved', title: 'SYNTHETIC_TOPIC' })]))
  expect((await f.send(f.owner, 'Can you recall the previous SYNTHETIC_TOPIC decision?')).prompt).not.toContain('SYNTHETIC_CLOSURE_MARKER')
  const relationship = f.db.prepare('SELECT id,version FROM assistant_relationship_memories WHERE owner_id=? AND subject=?').get(scope.id, subject)!
  await f.send(f.owner, `先别再跟进${subject}了。`)
  expect(f.db.prepare('SELECT status,followup_paused FROM assistant_relationship_memories WHERE id=?').get(relationship.id!))
    .toMatchObject({ status: 'active', followup_paused: 1 })
  await f.send(f.owner, `${subject}已经完成了。`)
  expect(f.db.prepare('SELECT status FROM assistant_relationship_memories WHERE id=?').get(relationship.id!)?.status).toBe('resolved')
})

it('retains project sources but enforces full access to both the current and original tasks', { timeout: 30_000 }, async () => {
  const f = await fixture()
  const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
  const plan = f.owner.c.handlers.createPlan({ params: {}, query: {}, headers: {}, body: {
    labId: 'lab_synthetic', goal: 'Synthetic project', proposedItems: ['one', 'two'].map(id => ({ id, title: id, goal: 'Compare methods', deliverable: 'Table',
      acceptanceCriteria: 'Cite evidence', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null })), unresolvedQuestions: [],
  } }) as { data: { id: string } }
  f.owner.c.handlers.confirmPlan({ params: { id: plan.data.id }, query: {}, headers: {}, body: { expectedVersion: 1 } })
  const [source, current] = f.db.prepare('SELECT id FROM tasks WHERE plan_id=? ORDER BY id').all(plan.data.id).map(row => String(row.id)) as [string, string]
  for (const id of [source, current]) f.db.prepare("INSERT INTO task_access VALUES (?,?,'full')").run(id, f.other.c.actor.id)
  const title = 'Synthetic project explicit decision', text = 'PRIVATE_TASK_MARKER';
  transaction(f.db, () => writeScopedMemory(f.owner, 'project', source, { title, text, kind: 'decision', status: 'active' }, randomUUID()))
  transaction(f.db, () => runWorkContext(f.owner, 'saveWorkRule', routes.saveWorkRule.request.parse({ params: { kind: 'research', id: source }, query: {},
    headers: { 'Idempotency-Key': randomUUID() }, body: { scope: 'project', kind: 'memory', title: 'Existing confirmed note', content: 'LEGACY_TASK_MARKER',
      recordId: null, expectedVersion: 0, action: 'save' } })))
  expect(readScopedMemory(f.other, 'project', current).current).toMatch(/PRIVATE_TASK_MARKER/)
  expect(readScopedMemory(f.other, 'project', current).current).toMatch(/LEGACY_TASK_MARKER/)
  f.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id=?").run(source, f.other.c.actor.id)
  const filtered = readScopedMemory(f.other, 'project', current)
  expect(JSON.stringify(filtered)).not.toMatch(/PRIVATE_TASK_MARKER|LEGACY_TASK_MARKER/)
  expect(() => readScopedMemory(f.other, 'project', source)).toThrow('NOT_FOUND')
  expect(readScopedMemory(f.owner, 'project', current).current).toMatch(/PRIVATE_TASK_MARKER/)
})
