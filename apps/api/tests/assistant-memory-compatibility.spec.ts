import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { routes, type PersonalMemory, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase } from '../src/database.js'
import { createServer } from '../src/server.js'
import { personalPreferencesFingerprint } from '../src/personal-preferences.js'
import { currentHabit } from '../src/feedback-queue.js'
import { ChatWorker } from '../src/chat-worker.js'
import { FeedbackWorker } from '../src/feedback-worker.js'
import { MemoryCompressionWorker } from '../src/memory-compression-worker.js'
import { TopicCuratorWorker } from '../src/topic-curator-worker.js'
import { ScopedMemoryWorker } from '../src/scoped-memory-worker.js'
import { reusablePreferenceFeedback } from '../src/preference-feedback.js'
import type { ModelCall, ModelResult } from '../src/execution-worker.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const result = (text: string): ModelResult => ({ text, failure: null, inputTokens: 100, outputTokens: 100, elapsedMs: 1 })
async function fixture(constitution = '0') {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-memory-compat-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const key = join(dir, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(dir, 'test.sqlite'), BLOB_ROOT: join(dir, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4317', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key, CONSTITUTION_RULES: constitution })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db)
  const app = createServer(config), url = await app.listen({ host: '127.0.0.1', port: 0 })
  cleanup.push(() => app.close())
  let cookie = '', csrf = ''
  const call = async (name: RouteName, body: unknown = null, params: Record<string, string> = {}, query = '', auth = { cookie, csrf }, key = randomUUID()) => {
    const route = routes[name]
    const response = await fetch(url + route.path.replace(/\{(\w+)\}/g, (_, id: string) => params[id]!) + query, { method: route.method, headers: { origin: config.origin, 'content-type': 'application/json', 'idempotency-key': key, cookie: auth.cookie, 'x-csrf-token': auth.csrf }, ...(route.method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    const text = await response.text()
    return { status: response.status, value: JSON.parse(text), text, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
  }
  const username = `compat_${randomUUID().slice(0, 8)}`
  expect((await call('register', { username, password: '12345678', displayName: 'Synthetic owner' })).status).toBe(201)
  const login = await call('login', { username, password: '12345678' })
  cookie = login.cookie
  csrf = (await call('session')).value.data.csrfToken
  expect((await call('createPersonalModel', { name: 'Synthetic model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-no-network' })).status).toBe(201)
  const own = (await call('personalConversation', {})).value.data
  const send = async (text: string) => {
    const response = await call('agentChatMessage', { text }, { id: own.conversation.id })
    expect(response.status, response.text).toBe(201)
    return response.value.data
  }
  const tick = (model: ModelCall) => new ChatWorker(db, config, model).tick()
  return { db, config, call, own, send, tick, username, owner: login.value.data.id }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

function seedLegacyPreference(s: Fixture, content: string, topic = '回复方式', status: PersonalMemory['status'] = 'confirmed') {
  const id = randomUUID(), at = '2020-01-01T00:00:00.000Z'
  const row: PersonalMemory = {
    id, topic, content, scope: 'general', status, origin: status === 'candidate' ? 'inferred' : 'explicit',
    version: 1, sourceMessageId: null, createdAt: at, updatedAt: at, allowedActions: [],
  }
  s.db.prepare('INSERT INTO personal_memories VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, s.owner, topic, row.scope, status, row.origin, row.sourceMessageId, content, row.version, at, at)
  s.db.prepare('INSERT INTO personal_memory_revisions VALUES(?,?,?,?)').run(id, row.version, JSON.stringify(row), at)
  return row
}

function typedPreference(value: string, topic = '回答方式') {
  return { topic, type: 'preference', summary: value, detail: null, payload: { type: 'preference', value, appliesTo: 'general' } }
}

it('forgets a sourced preference across history, idempotent replay, projections and private chat', async () => {
  const s = await fixture('1')
  const marker = 'SYNTHETIC_FORGOTTEN_CONTENT'
  const sent = await s.send('请对照这个可读的合成标识 ' + marker)
  await s.tick(async () => result('收到。'))
  const body = { ...typedPreference(marker, '合成检索标签'), source: { kind: 'message', id: sent.message.id } }
  const key = randomUUID()
  const created = await s.call('createAssistantMemory', body, {}, '', undefined, key)
  expect(created.status, created.text).toBe(201)
  const { id, version } = created.value.data
  const independent = await s.call('createAssistantMemory', typedPreference('INDEPENDENT_PREFERENCE', '无关偏好'))
  expect(independent.status).toBe(201)
  await new ScopedMemoryWorker(s.db, s.config).tick()
  expect((await s.call('personalScopedMemory')).text).toContain(marker)
  expect((await s.call('decideAssistantMemory', { expectedVersion: version, decision: 'revoke' }, { id })).status).toBe(200)
  expect((await s.call('assistantMemoryHistory', null, { id })).text).not.toContain(marker)
  const replay = await s.call('createAssistantMemory', body, {}, '', undefined, key)
  expect(replay.status, replay.text).toBe(201)
  expect(replay.value.data).toMatchObject({ id, version: version + 1, status: 'revoked' })
  expect(replay.text).not.toContain(marker)
  expect((await s.call('assistantMemory', null, { id: independent.value.data.id })).text).toContain('INDEPENDENT_PREFERENCE')
  expect(s.db.prepare('SELECT 1 FROM personal_memory_source_blocks WHERE owner_id=? AND message_id=?').get(s.owner, sent.message.id)).toBeTruthy()
  expect((await s.call('chatMessageDetails', null, { id: s.own.conversation.id, messageId: sent.message.id })).text).toContain(marker)
  await new ScopedMemoryWorker(s.db, s.config).tick()
  expect((await s.call('personalScopedMemory')).text).not.toContain(marker)
  await promptPreferences(s, prompt => expect(prompt).not.toContain(marker))
})

async function promptPreferences(s: Fixture, verify: (prompt: string, memories: unknown) => void) {
  const sent = await s.send('讨论这组实验的结果。')
  let prompt = ''
  expect(await s.tick(async input => {
    prompt = input.prompt
    return result('先看对照实验。')
  })).toBe(true)
  expect((await s.call('chatTurn', null, { id: sent.turn.id })).value.data.status).toBe('succeeded')
  verify(prompt, JSON.parse(prompt).personalMemories ?? [])
}

it('keeps a turn-specific request out of saved preferences and reports provenance only on opt-in reads', async () => {
  const s = await fixture()
  const explicit = await s.send('以后回答简短一点。')
  expect(explicit.turn.memoryReceipt).toMatchObject({ operation: 'saved', topic: '回复方式' })
  const currentRequest = '本轮请展开解释各项假设。'
  expect(reusablePreferenceFeedback(currentRequest)).toBe('')
  expect(reusablePreferenceFeedback('以后自己处理。')).toBe('')
  await s.send(currentRequest)
  expect(await s.tick(async input => {
    expect(input.prompt).toContain(currentRequest)
    expect(input.system).toContain("this turn's explicit request")
    return result('以下逐项解释各项假设。')
  })).toBe(true)
  const legacy = await s.call('personalMemories', null, {}, '?status=confirmed')
  expect(legacy.value.data[0]).not.toHaveProperty('preferenceKind')
  let visible = await s.call('personalMemories', null, {}, '?status=confirmed&view=provenance')
  expect(visible.value.data).toMatchObject([{ content: '以后回答简短一点。', preferenceKind: 'explicit' }])
  const memory = visible.value.data[0]
  expect((await s.call('updatePersonalMemory', { topic: memory.topic, scope: 'general', content: '先写一句结论。', expectedVersion: memory.version }, { id: memory.id })).status).toBe(200)
  visible = await s.call('personalMemories', null, {}, '?status=confirmed&view=provenance')
  expect(visible.value.data).toMatchObject([{ content: '先写一句结论。', preferenceKind: 'explicit' }])

  s.db.prepare('DELETE FROM assistant_feedback').run()
  const feedback = '我习惯对比实验时先看对照数据。'
  const learned = await s.send(feedback)
  expect(await s.tick(async () => result('先看对照数据。'))).toBe(true)
  expect(await new FeedbackWorker(s.db, s.config, async () => result(JSON.stringify({ evidence: feedback, summary: '对比实验先列对照数据。' }))).tick()).toBe(true)
  const inferred = (await s.call('personalMemories', null, {}, '?status=confirmed&view=provenance')).value.data
    .find((entry: PersonalMemory) => entry.preferenceKind === 'inferred')
  expect(inferred).toMatchObject({ sourceMessageId: learned.message.id, content: '对比实验先列对照数据。' })
  expect((await s.call('decidePersonalMemory', { expectedVersion: inferred.version, decision: 'revoke' }, { id: inferred.id })).status).toBe(200)
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ content: '先写一句结论。', preferenceKind: 'explicit' }]))
})

it('shares the same companion, conversation and greeting policy across two independent owner sessions', async () => {
  const s = await fixture()
  const phone = { cookie: '', csrf: '' }
  const call = (name: RouteName, body: unknown = null, params: Record<string, string> = {}) =>
    s.call(name, body, params, '', phone)
  phone.cookie = (await call('login', { username: s.username, password: '12345678' })).cookie
  phone.csrf = (await call('session')).value.data.csrfToken
  expect((await call('personalConversation', {})).value.data.conversation.id).toBe(s.own.conversation.id)
  const policy = (await call('assistantProactiveSettings')).value.data
  expect(policy.learnFromChat).toBe(true)
  expect((await call('updateAssistantProactiveSettings', { mode: 'contextual', learnFromChat: true, expectedVersion: policy.version })).status).toBe(200)
  expect((await s.call('assistantProactiveSettings')).value.data).toEqual({ mode: 'contextual', learnFromChat: true, version: policy.version + 1 })
  expect((await s.call('updateAssistantProactiveSettings', { mode: 'off', expectedVersion: policy.version })).status).toBe(409)
  const quote = '下次组会要把两篇论文的评测方法放在一起比较。'
  const sent = await call('agentChatMessage', { text: quote }, { id: s.own.conversation.id })
  expect(sent.status, sent.text).toBe(201)
  const prompts: string[] = []
  await s.tick(async input => {
    prompts.push(input.prompt)
    return result('好，我们从评测方法开始。')
  })
  await s.send('接着刚才的讨论。')
  await s.tick(async input => {
    prompts.push(input.prompt)
    return result('先看它们用的测试集。')
  })
  expect(prompts).toHaveLength(2)
  for (const prompt of prompts) expect(prompt).toContain('两篇论文的评测方法')
  const curator = new TopicCuratorWorker(s.db, s.config, Date.now, async () => result(JSON.stringify({
    action: 'no_change',
    relationship: { remember: [{ kind: 'open_thread', subject: '评测方法', quote, messageId: sent.value.data.message.id }] },
  })))
  expect(await curator.tick()).toBe(true)
  const [episode] = (await s.call('assistantRelationshipMemories')).value.data
  expect(episode).toMatchObject({ text: quote, source: { messageId: sent.value.data.message.id } })
  const edited = await s.call('updateAssistantRelationshipMemory', {
    expectedVersion: episode.version, operation: 'edit', subject: '评测方法', text: '只对比测试集构成。',
  }, { id: episode.id })
  expect(edited.status, edited.text).toBe(200)
  const [fromPhone] = (await call('assistantRelationshipMemories')).value.data
  expect(fromPhone.text).toBe('只对比测试集构成。')
  expect((await call('updateAssistantRelationshipMemory', {
    expectedVersion: fromPhone.version, operation: 'forget',
  }, { id: fromPhone.id })).status).toBe(200)
  expect((await s.call('assistantRelationshipMemories')).value.data).toEqual([])
})

it('keeps old memory routes and revisions authoritative alongside compressed agent notes, and drops revoked-note dialogue', { timeout: 30000 }, async () => {
  const s = await fixture()
  seedLegacyPreference(s, 'LEGACY_HABIT', '交流与工作习惯')
  const settings = (await s.call('personalMemorySettings')).value.data
  expect((await s.call('updatePersonalMemorySettings', { expectedVersion: settings.version, quietHours: settings.quietHours, timeZone: 'Europe/London', candidateLearning: true })).status).toBe(200)
  const legacy = await s.call('createChatMemory', { scope: 'private_agent', scopeId: s.own.agent.id, content: 'LEGACY_PRIVATE_NOTE', source: 'Synthetic legacy' })
  expect(legacy.status, legacy.text).toBe(201)
  const note = { scope: 'agent', subjectId: s.own.agent.id, topic: '引用格式', type: 'note', summary: '摘要', detail: 'NEW_COMPRESSED_NOTE', payload: { type: 'note', text: 'NEW_COMPRESSED_NOTE' } }
  for (let index = 0; index < 2; index++) expect((await s.call('createAssistantMemory', note)).status).toBe(201)
  const queued = await s.call('compressAssistantMemories', { subjectId: s.own.agent.id })
  expect(queued.status, queued.text).toBe(202)
  expect(await new MemoryCompressionWorker(s.db, s.config, Date.now, async () => result('{"groups":[]}')).tick()).toBe(true)
  expect(s.db.prepare("SELECT count(*) n FROM assistant_memories WHERE status='confirmed'").get()!.n).toBe(1)
  const active = s.db.prepare("SELECT id,version FROM assistant_memories WHERE status='confirmed'").get()!
  const legacyList = await s.call('chatMemories', null, {}, `?scope=private_agent&scopeId=${s.own.agent.id}`)
  expect(legacyList.value.data.map((memory: { id: string }) => memory.id)).toEqual([legacy.value.data.id])
  expect((await s.call('chatMemoryHistory', null, { id: legacy.value.data.id })).value.data.revisions).toHaveLength(1)
  expect((await s.call('personalMemorySettings')).value.data).toMatchObject({ timeZone: 'Europe/London', candidateLearning: true, version: 2 })
  await s.send('一起讨论这组实验')
  await s.tick(async input => {
    expect(input.prompt).toContain('LEGACY_HABIT')
    expect(input.prompt).toContain('LEGACY_PRIVATE_NOTE')
    expect(input.prompt).toContain('NEW_COMPRESSED_NOTE')
    return result('MODEL_USING_NEW_NOTE')
  })
  const firstSources = JSON.parse(String(s.db.prepare("SELECT request_json FROM chat_turns ORDER BY rowid DESC LIMIT 1").get()!.request_json)).memoryContextSources
  expect(firstSources).toContainEqual({ id: active.id, version: active.version, kind: 'assistant' })
  let enter!: () => void, release!: (value: ModelResult) => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const late = await s.send('继续比较数据')
  const pending = s.tick(async () => { enter(); return new Promise<ModelResult>(resolve => { release = resolve }) })
  await entered
  expect((await s.call('decideAssistantMemory', { expectedVersion: active.version, decision: 'revoke' }, { id: String(active.id) })).status).toBe(200)
  release(result('STALE_MEMORY_REPLY'))
  await pending
  expect((await s.call('chatTurn', null, { id: late.turn.id })).value.data).toMatchObject({ status: 'cancelled', failure: 'INPUT_CHANGED' })
  await s.send('接着看看结论')
  await s.tick(async input => {
    expect(input.prompt).toContain('LEGACY_HABIT')
    expect(input.prompt).toContain('LEGACY_PRIVATE_NOTE')
    expect(input.prompt).not.toContain('NEW_COMPRESSED_NOTE')
    expect(input.prompt).not.toContain('MODEL_USING_NEW_NOTE')
    return result('根据当前可用内容继续。')
  })
  expect(s.db.prepare('SELECT count(*) n FROM personal_memory_revisions').get()!.n).toBe(1)
})

it('projects the historical preference and its revisions through both APIs with a shared version', async () => {
  const s = await fixture()
  const { id, version, status } = seedLegacyPreference(s, 'OLD_CONFIRMED')
  const oldFingerprint = createHash('sha256').update(JSON.stringify({ settings: 1, all: [{ id, version, status }] })).digest('hex')
  expect(personalPreferencesFingerprint(s.db, s.owner, 1)).toBe(oldFingerprint)
  expect((await s.call('assistantMemory', null, { id })).value.data).toMatchObject({
    id, version, status, payload: { type: 'preference', value: 'OLD_CONFIRMED', appliesTo: 'general' },
  })
  const details = { summary: 'Typed summary', detail: 'Historical record context', source: { kind: 'manual', label: 'Owner note' } }
  const corrected = await s.call('createAssistantMemory', { ...typedPreference('TYPED_CORRECTION'), ...details })
  expect(corrected.status, corrected.text).toBe(201)
  expect(corrected.value.data).toMatchObject({ id, version: 2 })
  const legacyInput = { topic: '回复风格', content: 'LEGACY_CORRECTION', scope: 'general' }
  expect((await s.call('updatePersonalMemory', { ...legacyInput, expectedVersion: 1 }, { id })).status).toBe(409)
  expect((await s.call('updatePersonalMemory', { ...legacyInput, expectedVersion: 2 }, { id })).value.data)
    .toMatchObject({ id, version: 3, content: 'LEGACY_CORRECTION' })
  expect((await s.call('personalMemories', null, {}, '?status=confirmed')).value.data)
    .toMatchObject([{ id, version: 3, content: 'LEGACY_CORRECTION' }])
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=confirmed')).value.data)
    .toMatchObject([{ id, version: 3, ...details, payload: { value: 'LEGACY_CORRECTION' } }])
  const history = await s.call('assistantMemoryHistory', null, { id })
  expect(history.status, history.text).toBe(200)
  expect(history.value.data.revisions).toMatchObject([
    { id, version: 1, payload: { value: 'OLD_CONFIRMED' } },
    { id, version: 2, ...details, payload: { value: 'TYPED_CORRECTION' } },
    { id, version: 3, ...details, payload: { value: 'LEGACY_CORRECTION' } },
  ])
  expect(s.db.prepare('SELECT version FROM personal_memories WHERE id=?').get(id)).toMatchObject({ version: 3 })
  expect(s.db.prepare("SELECT count(*) n FROM assistant_memories WHERE scope='personal' AND type='preference'").get()!.n).toBe(0)
})

it('keeps typed metadata through an edit by a legacy client in another session', async () => {
  const s = await fixture()
  const request = { ...typedPreference('TYPED_VALUE'), summary: 'Specific summary', detail: 'Additional detail', source: { kind: 'manual', label: 'Synthetic owner setting' } }
  const created = await s.call('createAssistantMemory', request)
  expect(created.status, created.text).toBe(201)
  const id = created.value.data.id
  const session = await s.call('login', { username: s.username, password: '12345678' }, {}, '', { cookie: '', csrf: '' })
  const legacyAuth = { cookie: session.cookie, csrf: '' }
  legacyAuth.csrf = (await s.call('session', null, {}, '', legacyAuth)).value.data.csrfToken
  const before = await s.call('personalMemory', null, { id }, '', legacyAuth)
  expect(before.value.data).toMatchObject({ id, content: 'TYPED_VALUE', version: 1 })
  const changed = await s.call('updatePersonalMemory', { topic: '回复方式', content: 'LEGACY_VALUE', scope: 'general', expectedVersion: 1 }, { id }, '', legacyAuth)
  expect(changed.status, changed.text).toBe(200)
  expect((await s.call('assistantMemory', null, { id })).value.data).toMatchObject({
    id, version: 2, payload: { value: 'LEGACY_VALUE' }, detail: request.detail, source: request.source,
  })
  const stale = await s.call('updateAssistantMemory', { ...request, expectedVersion: 1 }, { id })
  expect(stale.status, stale.text).toBe(409)
  expect((await s.call('assistantMemoryHistory', null, { id })).value.data.revisions).toMatchObject([
    { version: 1, summary: request.summary, detail: request.detail, source: request.source, payload: { value: 'TYPED_VALUE' } },
    { version: 2, detail: request.detail, source: request.source, payload: { value: 'LEGACY_VALUE' } },
  ])
})

it('retires a superseded historical alias when the winning preference is revoked', async () => {
  const s = await fixture()
  const typed = await s.call('createAssistantMemory', typedPreference('TYPED_WINNER'))
  expect(typed.status, typed.text).toBe(201)
  const winner = typed.value.data
  // Old releases could leave an independently confirmed alias in each table.
  const legacy = seedLegacyPreference(s, 'OLD_SHADOW')
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id: winner.id, content: 'TYPED_WINNER' }]))
  expect((await s.call('decideAssistantMemory', { expectedVersion: winner.version, decision: 'revoke' }, { id: winner.id })).status).toBe(200)
  expect((await s.call('personalMemories', null, {}, '?status=confirmed')).value.data).toEqual([])
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=confirmed')).value.data).toEqual([])
  expect((await s.call('personalMemory', null, { id: legacy.id })).value.data)
    .toMatchObject({ status: 'revoked', allowedActions: [] })
  await promptPreferences(s, (_prompt, memories) => expect(memories).toEqual([]))
  const fresh = await s.call('createPersonalMemory', { topic: '回复方式', content: 'EXPLICIT_FRESH_VALUE' })
  expect(fresh.status, fresh.text).toBe(201)
  expect([winner.id, legacy.id]).not.toContain(fresh.value.data.id)
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=confirmed')).value.data)
    .toMatchObject([{ id: fresh.value.data.id, version: 1, payload: { value: 'EXPLICIT_FRESH_VALUE' } }])
})

it('retires an old alias when the current preference is renamed', async () => {
  const s = await fixture()
  const created = await s.call('createAssistantMemory', typedPreference('RENAMED_PREFERENCE'))
  expect(created.status, created.text).toBe(201)
  const winner = created.value.data
  const legacy = seedLegacyPreference(s, 'OLD_REPLY_ALIAS', '回答方式')
  const renamed = await s.call('updatePersonalMemory', { expectedVersion: winner.version, topic: '写作', content: 'WRITING_PREFERENCE' }, { id: winner.id })
  expect(renamed.status, renamed.text).toBe(200)
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=confirmed')).value.data)
    .toMatchObject([{ id: winner.id, topic: '写作', payload: { value: 'WRITING_PREFERENCE' } }])
  expect((await s.call('personalMemory', null, { id: legacy.id })).value.data).toMatchObject({ status: 'revoked', version: 2 })
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id: winner.id, content: 'WRITING_PREFERENCE' }]))
})

it('keeps the shared confirmed preference limit when confirming from the typed API', async () => {
  const s = await fixture()
  for (let index = 1; index <= 50; index++) seedLegacyPreference(s, `Preference ${index}`, `Fixture topic ${index}`)
  const candidate = seedLegacyPreference(s, 'New independent preference', 'New topic', 'candidate')
  const duplicate = seedLegacyPreference(s, 'Correction at the same limit', 'Fixture topic 1', 'candidate')
  const rejected = await s.call('decideAssistantMemory', { expectedVersion: candidate.version, decision: 'confirm' }, { id: candidate.id })
  expect(rejected.status, rejected.text).toBe(429)
  expect((await s.call('personalMemory', null, { id: candidate.id })).value.data).toMatchObject({ status: 'candidate', version: 1 })
  const replacement = await s.call('decideAssistantMemory', { expectedVersion: duplicate.version, decision: 'confirm' }, { id: duplicate.id })
  expect(replacement.status, replacement.text).toBe(200)
  expect((await s.call('personalMemories', null, {}, '?status=confirmed&limit=100')).value.data).toHaveLength(50)
})

it('saves E9 in the common preference store and fences an in-flight turn after a cross-API version change', async () => {
  const s = await fixture('1')
  const profile = (await s.call('chatContact', null, { id: s.own.agent.id })).value.data.profile
  const e9 = '以后回答简短一点'
  const statement = await s.send(e9)
  expect(statement.turn).toMatchObject({ status: 'succeeded', memoryReceipt: { operation: 'saved', topic: '回复方式', status: 'confirmed', version: 1 } })
  const id = statement.turn.memoryReceipt.memoryId
  expect(await s.tick(async () => result('E9 should never reach the model'))).toBe(false)
  expect((await s.call('chatContact', null, { id: s.own.agent.id })).value.data.profile).toEqual(profile)
  expect((await s.call('personalMemory', null, { id })).value.data)
    .toMatchObject({ id, content: e9, sourceMessageId: statement.message.id, version: 1 })
  expect((await s.call('assistantMemory', null, { id })).value.data)
    .toMatchObject({ id, payload: { value: e9 }, source: { kind: 'message', id: statement.message.id }, version: 1 })
  expect(s.db.prepare('SELECT id FROM personal_memories WHERE id=?').get(id)).toBeUndefined()
  expect(s.db.prepare('SELECT version FROM assistant_memories WHERE id=?').get(id)).toMatchObject({ version: 1 })

  const turn = await s.send('讨论这组实验的结果。')
  let entered!: (prompt: string) => void
  let release!: (reply: ModelResult) => void
  const prompt = new Promise<string>(resolve => { entered = resolve })
  const reply = new Promise<ModelResult>(resolve => { release = resolve })
  const active = s.tick(async input => { entered(input.prompt); return reply })
  try {
    const modelInput = await Promise.race([prompt, active.then(() => { throw new Error('Expected a model call') })])
    expect(JSON.parse(modelInput).personalMemories).toMatchObject([{ id, content: e9 }])
    const stored = s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(turn.turn.id)!
    expect(JSON.parse(String(stored.request_json)).memoryContextSources).toContainEqual(expect.objectContaining({ id, version: 1 }))
    const edited = await s.call('updateAssistantMemory', { ...typedPreference('UPDATED_E9'), expectedVersion: 1 }, { id })
    expect(edited.status, edited.text).toBe(200)
    expect((await s.call('personalMemory', null, { id })).value.data).toMatchObject({ id, version: 2, content: 'UPDATED_E9' })
  } finally {
    release(result('STALE_E9_REPLY'))
    await active
  }
  expect((await s.call('chatTurn', null, { id: turn.turn.id })).value.data)
    .toMatchObject({ status: 'cancelled', failure: 'INPUT_CHANGED', outputMessageId: null, usage: { inputTokens: 100, outputTokens: 100 } })
  const forget = await s.send('忘记回复方式')
  expect(forget.turn.memoryReceipt).toMatchObject({ operation: 'forgotten', memoryId: id, status: 'revoked', version: 3 })
  await promptPreferences(s, (input, memories) => {
    expect(memories).toEqual([])
    expect(input).not.toContain('STALE_E9_REPLY')
  })
})

it('removes a preference and its derived replies after the owner withdraws the source message', async () => {
  const s = await fixture('1')
  const source = await s.send('记住：比较方案时先列反例。')
  const id = source.turn.memoryReceipt.memoryId
  expect(source.turn.memoryReceipt).toMatchObject({ status: 'confirmed', version: 1 })
  const earlier = await s.send('讨论这组实验的结果。')
  expect(await s.tick(async input => {
    expect(JSON.parse(input.prompt).personalMemories).toMatchObject([{ id, content: '比较方案时先列反例。' }])
    return result('REPLY_DERIVED_FROM_WITHDRAWN_PREFERENCE')
  })).toBe(true)
  expect((await s.call('chatTurn', null, { id: earlier.turn.id })).value.data.status).toBe('succeeded')
  const withdrawal = await s.call('withdrawChatMessage', { expectedVersion: 1 }, { id: s.own.conversation.id, messageId: source.message.id })
  expect(withdrawal.status, withdrawal.text).toBe(200)
  expect((await s.call('personalMemories', null, {}, '?status=confirmed')).value.data).toEqual([])
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=confirmed')).value.data).toEqual([])
  await promptPreferences(s, (input, memories) => {
    expect(memories).toEqual([])
    expect(input).not.toContain('比较方案时先列反例')
    expect(input).not.toContain('REPLY_DERIVED_FROM_WITHDRAWN_PREFERENCE')
  })
})

it('removes a preference anchored to a superseded task version', async () => {
  const s = await fixture('1')
  const lab = (await s.call('createLab', { name: 'Synthetic preference sources' })).value.data
  const plan = await s.call('createPlan', { labId: lab.id, goal: 'Synthetic method comparison', unresolvedQuestions: [], proposedItems: [{
    id: 'method', title: 'Compare methods', goal: 'Compare the datasets', acceptanceCriteria: 'Evidence cited',
    deliverable: 'Comparison', allocation: { kind: 'self' }, dependencies: [],
    schedule: { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }, inputArtifactIds: [], budget: null,
  }] })
  expect(plan.status, plan.text).toBe(201)
  const confirmed = await s.call('confirmPlan', { expectedVersion: plan.value.data.version }, { id: plan.value.data.id })
  expect(confirmed.status, confirmed.text).toBe(200)
  const taskId = confirmed.value.data.taskIds[0]
  const task = (await s.call('task', null, { id: taskId })).value.data.task
  const preference = await s.call('createAssistantMemory', {
    ...typedPreference('PREFERENCE_FROM_TASK_VERSION'), source: { kind: 'task', id: taskId, version: task.version },
  })
  expect(preference.status, preference.text).toBe(201)
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id: preference.value.data.id, content: 'PREFERENCE_FROM_TASK_VERSION' }]))
  const started = await s.call('start', { expectedVersion: task.version }, { id: taskId })
  expect(started.status, started.text).toBe(200)
  expect((await s.call('personalMemory', null, { id: preference.value.data.id })).status).toBe(404)
  expect((await s.call('assistantMemoryHistory', null, { id: preference.value.data.id })).status).toBe(404)
  await promptPreferences(s, (_prompt, memories) => expect(memories).toEqual([]))
})

it('preserves typed reclassification history subject to the source permissions of each revision', async () => {
  const s = await fixture()
  const original = await s.send('记住：称呼我小白。')
  const id = original.turn.memoryReceipt.memoryId
  const note = await s.call('updateAssistantMemory', {
    topic: '说明', type: 'note', summary: 'Synthetic note', payload: { type: 'note', text: 'Synthetic note' }, expectedVersion: 1,
  }, { id })
  expect(note.status, note.text).toBe(200)
  expect((await s.call('personalMemory', null, { id })).status).toBe(404)
  expect((await s.call('assistantMemoryHistory', null, { id })).value.data.revisions).toMatchObject([
    { id, version: 1, type: 'preference', source: { kind: 'message', id: original.message.id } }, { id, version: 2, type: 'note' },
  ])
  expect((await s.call('withdrawChatMessage', { expectedVersion: 1 }, { id: s.own.conversation.id, messageId: original.message.id })).status).toBe(200)
  expect((await s.call('assistantMemoryHistory', null, { id })).value.data.revisions).toMatchObject([{ id, version: 2, type: 'note' }])
  const preference = await s.call('updateAssistantMemory', { ...typedPreference('INDEPENDENT_PREFERENCE', '称呼'), expectedVersion: 2 }, { id })
  expect(preference.status, preference.text).toBe(200)
  expect((await s.call('personalMemory', null, { id })).value.data).toMatchObject({ id, version: 3, content: 'INDEPENDENT_PREFERENCE' })
  expect((await s.call('assistantMemoryHistory', null, { id })).value.data.revisions).toMatchObject([
    { id, version: 2, type: 'note' }, { id, version: 3, type: 'preference', payload: { value: 'INDEPENDENT_PREFERENCE' } },
  ])
})

it('projects candidates and keeps them out of current preference until confirmed by the owner', async () => {
  const s = await fixture()
  const oldCandidate = seedLegacyPreference(s, 'OLD_CANDIDATE', '回复方式', 'candidate')
  const active = (await s.call('createAssistantMemory', typedPreference('EXPLICIT_CONFIRMED'))).value.data
  expect((await s.call('assistantMemories', null, {}, '?scope=personal&status=candidate')).value.data)
    .toMatchObject([{ id: oldCandidate.id, status: 'candidate' }])
  expect((await s.call('decideAssistantMemory', { expectedVersion: oldCandidate.version, decision: 'revoke' }, { id: oldCandidate.id })).status).toBe(200)
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id: active.id, content: 'EXPLICIT_CONFIRMED' }]))
  const settings = (await s.call('personalMemorySettings')).value.data
  expect((await s.call('updatePersonalMemorySettings', {
    expectedVersion: settings.version, timeZone: settings.timeZone, quietHours: settings.quietHours, candidateLearning: true,
  })).status).toBe(200)
  const learned = await s.send('我通常回答先给结论')
  expect(learned.turn.memoryReceipt).toMatchObject({ operation: 'candidate', status: 'candidate', version: 1 })
  const id = learned.turn.memoryReceipt.memoryId
  const candidates = (await s.call('assistantMemories', null, {}, '?scope=personal&status=candidate')).value.data
  expect(candidates).toMatchObject([{ id, status: 'candidate' }])
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id: active.id, content: 'EXPLICIT_CONFIRMED' }]))
  const approved = await s.call('decideAssistantMemory', { decision: 'confirm', expectedVersion: 1 }, { id })
  expect(approved.status, approved.text).toBe(200)
  expect((await s.call('personalMemory', null, { id })).value.data)
    .toMatchObject({ id, status: 'confirmed', version: 2, sourceMessageId: learned.message.id })
  await promptPreferences(s, (_prompt, memories) => expect(memories).toMatchObject([{ id, content: learned.message.text }]))

  const otherName = `other_${randomUUID().slice(0, 8)}`
  expect((await s.call('register', { username: otherName, password: '12345678', displayName: 'Other owner' })).status).toBe(201)
  const login = await s.call('login', { username: otherName, password: '12345678' }, {}, '', { cookie: '', csrf: '' })
  const auth = { cookie: login.cookie, csrf: '' }
  auth.csrf = (await s.call('session', null, {}, '', auth)).value.data.csrfToken
  for (const record of [id, oldCandidate.id]) {
    for (const route of ['personalMemory', 'assistantMemory', 'assistantMemoryHistory'] as const) {
      expect((await s.call(route, null, { id: record }, '', auth)).status).toBe(404)
    }
    for (const route of ['decidePersonalMemory', 'decideAssistantMemory'] as const) {
      expect((await s.call(route, { expectedVersion: 2, decision: 'revoke' }, { id: record }, '', auth)).status).toBe(404)
    }
  }
  expect((await s.call('personalMemories', null, {}, '', auth)).value.data).toEqual([])
  expect((await s.call('assistantMemories', null, {}, '?scope=personal', auth)).value.data).toEqual([])
  expect(personalPreferencesFingerprint(s.db, login.value.data.id, 1))
    .toBe(createHash('sha256').update(JSON.stringify({ settings: 1, all: [] })).digest('hex'))
  expect((await s.call('decidePersonalMemory', { decision: 'revoke', expectedVersion: 2 }, { id })).status).toBe(200)
  await promptPreferences(s, (_prompt, memories) => expect(memories).toEqual([]))
})

it('lets confirmed owner feedback preferences take precedence over inferred habit updates', async () => {
  const s = await fixture()
  const habit = await s.call('createAssistantMemory', typedPreference('NEW_SHARED_HABIT', '交流与工作习惯'))
  expect(habit.status, habit.text).toBe(201)
  expect(currentHabit(s.db, s.owner).content).toBe('NEW_SHARED_HABIT')
  s.db.prepare('DELETE FROM assistant_feedback').run()
  const feedback = '对比方法时，这样先列证据的写法更清楚。'
  await s.send(feedback)
  await s.tick(async () => result('继续按证据比较。'))
  let reflections = 0
  await new FeedbackWorker(s.db, s.config, async () => {
    reflections++
    return result(JSON.stringify({ evidence: feedback, summary: 'UPDATED_SHARED_HABIT' }))
  }).tick()
  expect(reflections).toBe(0)
  expect(currentHabit(s.db, s.owner).content).toBe('NEW_SHARED_HABIT')
  expect(s.db.prepare('SELECT version FROM assistant_memories WHERE id=?').get(habit.value.data.id)!.version).toBe(1)
})
