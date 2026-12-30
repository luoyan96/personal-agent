import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AssistantTopic, AssistantTopicBody, AssistantTopicHistory, routes, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase } from '../src/database.js'
import { createServer } from '../src/server.js'
import { ChatService } from '../src/chat.js'
import { serviceFor } from '../src/execution-worker.js'
import { applyTopicPatch } from '../src/assistant-topics.js'
import { fitTopicIndex, topicReference } from '../src/topic-context.js'
import { fitLongMemory, longMemoryRefsCurrent } from '../src/assistant-long-memory.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const entryView = '?view=entries'

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-topic-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const key = join(dir, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(dir, 'test.sqlite'), BLOB_ROOT: join(dir, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4317', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db)
  const app = createServer(config), url = await app.listen({ host: '127.0.0.1', port: 0 })
  cleanup.push(() => app.close())
  type Session = { cookie: string; csrf: string; id: string }
  const call = async (name: RouteName, session: Session, body: unknown = null, params: Record<string, string> = {}, query = '', key = randomUUID()) => {
    const route = routes[name]
    const response = await fetch(url + route.path.replace(/\{(\w+)\}/g, (_, id: string) => params[id]!) + query, { method: route.method, headers: { origin: config.origin, 'content-type': 'application/json', 'idempotency-key': key, cookie: session.cookie, 'x-csrf-token': session.csrf }, ...(route.method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    const text = await response.text()
    return { status: response.status, value: JSON.parse(text), text, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
  }
  const member = async (label: string): Promise<Session & { agentId: string }> => {
    const username = `topic_${label}_${randomUUID().slice(0, 8)}`
    const session: Session = { cookie: '', csrf: '', id: '' }
    expect((await call('register', session, { username, password: '12345678', displayName: `Synthetic ${label}` })).status).toBe(201)
    const login = await call('login', session, { username, password: '12345678' })
    session.cookie = login.cookie
    session.csrf = (await call('session', session)).value.data.csrfToken
    session.id = login.value.data.id
    const agent = (await call('createPersonalAgent', session, { displayName: 'Synthetic agent', introduction: '合成助理', capabilityDescription: '整理合成话题', personality: '简洁' })).value.data
    return { ...session, agentId: agent.id }
  }
  return { db, config, call, member }
}

it('keeps one assistant conversation and projects authorized task references separately from a corrected topic', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner'), other = await s.member('other')
  const first = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  const second = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  expect(first.status, first.text).toBe(200)
  expect(second.value.data.id).toBe(first.value.data.id)
  const main = await s.call('personalConversation', owner, {})
  expect(main.status, main.text).toBe(200)
  const { conversation, agent } = main.value.data
  const lab = (await s.call('createLab', owner, { name: 'Synthetic references' })).value.data
  const items = ['alignment', 'metrics'].map(id => ({ id, title: `Synthetic ${id}`, goal: 'Compare records', deliverable: 'Report',
    acceptanceCriteria: 'Evidence present', allocation: { kind: 'self' }, dependencies: [], inputArtifactIds: [], budget: null,
    schedule: { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null } }))
  const plan = await s.call('createPlan', owner, { labId: lab.id, goal: 'Synthetic comparison', proposedItems: items, unresolvedQuestions: [] })
  expect(plan.status, plan.text).toBe(201)
  const confirmed = await s.call('confirmPlan', owner, { expectedVersion: plan.value.data.version }, { id: plan.value.data.id })
  const taskIds = confirmed.value.data.taskIds as string[]
  expect(taskIds).toHaveLength(2)
  const getTasks = () => Promise.all(taskIds.map(id => s.call('task', owner, null, { id }).then(reply => reply.value.data.task)))
  const tasks = await getTasks()
  const sent = await s.call('sendChatMessage', owner, { text: 'SYNTHETIC_OLD_PARAMETER',
    context: tasks.map(task => ({ kind: 'task', ref: { id: task.id, version: task.version } })) }, { id: conversation.id })
  expect(sent.status, sent.text).toBe(201)
  const message = sent.value.data.message
  const topic = (await s.call('createAssistantTopic', owner, { assistantId: agent.id, title: 'Synthetic active topic',
    summary: 'SYNTHETIC_OLD_PARAMETER', add: [{ section: 'decision', text: 'SYNTHETIC_OLD_PARAMETER', sourceMessageId: message.id }] }, {}, entryView)).value.data
  const params = { id: topic.id }
  const entries = await s.call('assistantTopicSources', owner, null, params)
  expect(entries.status, entries.text).toBe(200)
  expect(entries.value.data.entries).toEqual([expect.objectContaining({ source: expect.objectContaining({ kind: 'message', id: message.id }),
    tasks: expect.arrayContaining(tasks.map(task => ({ id: task.id, title: task.title, version: task.version }))) })])
  expect((await s.call('assistantTopicSources', other, null, params)).status).toBe(404)
  const correction = { action: 'replace_entry', expectedVersion: 1, entryId: topic.entries[0].id, section: 'constraint', text: 'SYNTHETIC_NEW_PARAMETER' }
  const changed = await s.call('correctAssistantTopic', owner, correction, params)
  expect(changed.status, changed.text).toBe(200)
  expect((await s.call('correctAssistantTopic', owner, correction, params)).status).toBe(409)
  const history = await s.call('assistantTopicHistory', owner, null, params, entryView)
  expect(history.value.data.topic.entries).toEqual([expect.objectContaining({ section: 'constraint', text: 'SYNTHETIC_NEW_PARAMETER' })])
  expect(history.text).toContain('SYNTHETIC_NEW_PARAMETER')
  expect(history.text).not.toContain('SYNTHETIC_OLD_PARAMETER')
  expect(await getTasks()).toEqual(tasks)
  const original = await s.call('chatMessageDetails', owner, null, { id: conversation.id, messageId: message.id })
  expect(original.value.data.message.text).toBe('SYNTHETIC_OLD_PARAMETER')
  const deletionKey = randomUUID()
  const deletion = { action: 'delete_topic', expectedVersion: 2 }
  expect((await s.call('correctAssistantTopic', owner, deletion, params, '', deletionKey)).value.data).toMatchObject({ id: topic.id, deleted: true, version: 3 })
  expect((await s.call('correctAssistantTopic', owner, deletion, params, '', deletionKey)).status).toBe(200)
  expect((await s.call('resumeAssistantTopic', owner, { expectedVersion: 3 }, params)).status).toBe(404)
  expect((await s.call('assistantTopic', owner, null, params, entryView)).status).toBe(404)
  expect((await s.call('assistantTopics', owner, null, {}, `?assistantId=${agent.id}`)).value.data).toEqual([])
})

it('confirms, merges, replaces and retires structured memory with current source versions', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner'), other = await s.member('other')
  const { value } = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const fit = () => fitLongMemory(service, value.data, owner.agentId, 'spectral alignment', 'Owner system', '{}', 16000, 0)
  const oldTopic = (await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: 'Spectral alignment',
    summary: 'Synthesis methods', add: [{ section: 'decision', text: 'Spectral alignment method A' }] }, {}, entryView)).value.data
  const source = { kind: 'topic_entry', topicId: oldTopic.id, entryId: oldTopic.entries[0].id, version: 1 }
  const draft = { assistantId: owner.agentId, kind: 'knowledge', title: 'Spectral alignment', text: 'Method A baseline', sources: [source] }
  const key = randomUUID()
  const first = await s.call('proposeAssistantLongMemory', owner, draft, {}, '', key)
  expect(first.status, first.text).toBe(200)
  const entry = first.value.data
  expect(entry.state).toBe('candidate')
  expect(fit()).toBeUndefined()
  expect((await s.call('listAssistantLongMemory', other, null, {}, `?assistantId=${owner.agentId}`)).status).toBe(404)
  expect((await s.call('proposeAssistantLongMemory', owner, draft, {}, '', key)).value.data.id).toBe(entry.id)
  const change = (id: string, action: unknown) => s.call('changeAssistantLongMemory', owner, action, { id })
  expect((await change(entry.id, { action: 'confirm', expectedVersion: 1 })).value.data.state).toBe('active')
  const insert = s.db.prepare(`INSERT INTO assistant_long_memory_revisions VALUES(?,1,?,?,'knowledge',?,?,?,'[]',NULL,'2099-01-01T00:00:00.000Z')`)
  for (let i = 0; i < 105; i++) insert.run(`candidate_${i}`, owner.id, owner.agentId, 'candidate', 'Unrelated synthetic candidate', 'Unrelated text')
  for (let i = 0; i < 401; i++) insert.run(`active_${i}`, owner.id, owner.agentId, 'active', 'Unrelated confirmed record', 'Unrelated text')
  const page = (query = '') => s.call('listAssistantLongMemory', owner, null, {}, `?assistantId=${owner.agentId}${query}`)
  expect((await page()).value.data.every((memory: { state: string }) => memory.state === 'candidate')).toBe(true)
  const older = await page('&offset=100')
  expect(older.status, older.text).toBe(200)
  expect(older.value.data).toHaveLength(100)
  expect((await page('&search=alignment%20spectral')).value.data).toMatchObject([{ id: entry.id, version: 2 }])
  await s.call('closeAssistantTopic', owner, { expectedVersion: 1 }, { id: oldTopic.id })
  expect((await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: 'New topic', summary: 'Synthetic independent topic' })).status).toBe(201)
  expect(fit()?.prompt).toContain('Method A baseline')
  expect(fit()?.refs).toEqual([{ id: entry.id, version: 2 }])
  const second = (await s.call('proposeAssistantLongMemory', owner, { ...draft, title: 'Spectral detail', sources: [] })).value.data
  expect((await change(second.id, { action: 'confirm', expectedVersion: 1 })).status).toBe(200)
  const merged = await change(entry.id, { action: 'merge', expectedVersion: 2, mergedId: second.id, mergedVersion: 2, title: draft.title, text: 'Combined method A' })
  expect(merged.status, merged.text).toBe(200)
  expect(merged.value.data).toMatchObject({ version: 3, sources: [source] })
  expect(longMemoryRefsCurrent(service, owner.agentId, [{ id: entry.id, version: 2 }])).toBe(false)
  expect((await change(entry.id, { action: 'replace', expectedVersion: 3, title: draft.title, text: 'Corrected method B' })).status).toBe(200)
  expect(fit()?.prompt).toContain('Corrected method B')
  expect(fit()?.prompt).not.toContain('Combined method A')
  expect((await s.call('correctAssistantTopic', owner, { action: 'delete_topic', expectedVersion: 2 }, { id: oldTopic.id })).status).toBe(200)
  const list = await page('&offset=500')
  expect(list.value.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: entry.id, version: 4, sourceStatus: 'unavailable', text: '', sources: [] }),
    expect.objectContaining({ id: second.id, version: 3, state: 'retired', mergedInto: entry.id }),
  ]))
  expect(fit()).toBeUndefined()
  expect((await change(entry.id, { action: 'retire', expectedVersion: 4 })).value.data.state).toBe('retired')
})

it('creates one active topic, versions edits and keeps closed topics readable', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const created = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '实验讨论', summary: '讨论实验现象' })
  expect(created.status, created.text).toBe(201)
  const topic = created.value.data
  expect(topic).toMatchObject({ state: 'active', titleStatus: 'final', origin: 'owner', version: 1, allowedActions: ['edit', 'close'] })
  expect(AssistantTopic.parse(topic).body).toEqual(AssistantTopicBody.parse({}))

  const duplicate = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '第二个话题', summary: '不应创建' })
  expect(duplicate.status, duplicate.text).toBe(409)
  expect(duplicate.value.error.code).toBe('INVALID_STATE')

  const listed = await s.call('assistantTopics', owner, null, {}, `?assistantId=${owner.agentId}&state=active`)
  expect(listed.value.data.map((entry: { id: string }) => entry.id)).toEqual([topic.id])
  expect(listed.value.data[0].body).toBeUndefined()

  const renamed = await s.call('updateAssistantTopic', owner, { expectedVersion: 1, title: '实验讨论 A' }, { id: topic.id })
  expect(renamed.status, renamed.text).toBe(200)
  expect(renamed.value.data).toMatchObject({ titleStatus: 'provisional', version: 2 })

  const decided = await s.call('updateAssistantTopic', owner, { expectedVersion: 2, add: [{ section: 'decision', text: '采用方案 A' }] }, { id: topic.id })
  expect(decided.value.data.titleStatus).toBe('final')

  const stale = await s.call('updateAssistantTopic', owner, { expectedVersion: 2, summary: '过期版本' }, { id: topic.id })
  expect(stale.status, stale.text).toBe(409)
  expect(stale.value.error.code).toBe('VERSION_CONFLICT')

  const closed = await s.call('closeAssistantTopic', owner, { expectedVersion: 3 }, { id: topic.id })
  expect(closed.status, closed.text).toBe(200)
  expect(closed.value.data).toMatchObject({ state: 'closed', allowedActions: ['resume'] })
  expect((await s.call('assistantTopics', owner, null, {}, `?assistantId=${owner.agentId}&state=active`)).value.data).toEqual([])

  const editAfterClose = await s.call('updateAssistantTopic', owner, { expectedVersion: 4, summary: '关闭后不应可改' }, { id: topic.id })
  expect(editAfterClose.status, editAfterClose.text).toBe(409)
  expect(editAfterClose.value.error.code).toBe('INVALID_STATE')

  const history = await s.call('assistantTopicHistory', owner, null, { id: topic.id })
  expect(history.status, history.text).toBe(200)
  expect(history.value.data.topic.id).toBe(topic.id)
  expect(history.value.data.revisions.map((entry: { version: number }) => entry.version)).toEqual([1, 2, 3, 4])
})

it('resumes a closed topic and keeps a single active topic', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const first = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '旧话题', summary: '已经关闭的话题' })
  expect(first.status, first.text).toBe(201)
  const closed = await s.call('closeAssistantTopic', owner, { expectedVersion: 1 }, { id: first.value.data.id })
  expect(closed.value.data).toMatchObject({ state: 'closed', allowedActions: ['resume'] })

  const second = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '新话题', summary: '当前活跃的话题' })
  expect(second.status, second.text).toBe(201)

  const resumed = await s.call('resumeAssistantTopic', owner, { expectedVersion: 2 }, { id: first.value.data.id })
  expect(resumed.status, resumed.text).toBe(200)
  expect(resumed.value.data).toMatchObject({ state: 'active', version: 3, allowedActions: ['edit', 'close'] })

  const paused = await s.call('assistantTopic', owner, null, { id: second.value.data.id })
  expect(paused.value.data).toMatchObject({ state: 'paused', allowedActions: ['edit', 'close', 'resume'] })

  const active = await s.call('resumeAssistantTopic', owner, { expectedVersion: 3 }, { id: first.value.data.id })
  expect(active.status, active.text).toBe(409)
  expect(active.value.error.code).toBe('INVALID_STATE')

  const back = await s.call('resumeAssistantTopic', owner, { expectedVersion: 2 }, { id: second.value.data.id })
  expect(back.status, back.text).toBe(200)
  expect(back.value.data).toMatchObject({ state: 'active', version: 3 })

  const history = await s.call('assistantTopicHistory', owner, null, { id: first.value.data.id })
  expect(history.value.data.revisions.map((entry: { state: string }) => entry.state)).toEqual(['active', 'closed', 'active', 'paused'])
  expect(history.value.data.revisions.map((entry: { version: number }) => entry.version)).toEqual([1, 2, 3, 4])
})

it('hides another member topic and rejects unknown agents', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner'), other = await s.member('other')
  const created = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '私有话题', summary: '只给本人' })
  expect(created.status, created.text).toBe(201)
  const id = created.value.data.id
  expect((await s.call('assistantTopic', other, null, { id })).status).toBe(404)
  expect((await s.call('updateAssistantTopic', other, { expectedVersion: 1, summary: '越权修改' }, { id })).status).toBe(404)
  expect((await s.call('assistantTopics', other, null, {}, `?assistantId=${owner.agentId}`)).status).toBe(404)
  expect((await s.call('createAssistantTopic', owner, { assistantId: 'missing_agent', title: '无效', summary: '无效' })).status).toBe(404)
})

it('inspects only the owned agent, sanitizes jobs, and keeps bounded queue health read-only', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner'), other = await s.member('other')
  const second = (await s.call('createPersonalAgent', owner, { displayName: 'Second synthetic agent', introduction: '合成助理', capabilityDescription: '整理话题', personality: '简洁' })).value.data
  const conversation = (await s.call('createDirectConversation', owner, { contactId: owner.agentId })).value.data
  const otherConversation = (await s.call('createDirectConversation', other, { contactId: other.agentId })).value.data
  const ownTopicInput = { assistantId: owner.agentId, title: '合成实验', summary: '合成摘要', context: '合成背景' }
  const source = (await s.call('sendChatMessage', owner, { text: '合成来源' }, { id: conversation.id })).value.data.message
  const withdrawnSource = (await s.call('sendChatMessage', owner, { text: '待撤回合成来源' }, { id: conversation.id })).value.data.message
  const created = await s.call('createAssistantTopic', owner, { ...ownTopicInput, add: [
    { section: 'decision', text: '保留的可读条目', sourceMessageId: source.id },
    { section: 'next', text: 'WITHDRAWN_ENTRY_CANARY', sourceMessageId: withdrawnSource.id },
  ] }, {}, entryView)
  expect(created.status, created.text).toBe(201)
  const topic = created.value.data
  const foreign = (await s.call('createAssistantTopic', other, { assistantId: other.agentId, title: 'FOREIGN_TOPIC_CANARY', summary: '其他话题' })).value.data
  expect((await s.call('withdrawChatMessage', owner, { expectedVersion: 1 }, { id: conversation.id, messageId: withdrawnSource.id })).status).toBe(200)

  const insertTurn = s.db.prepare("INSERT INTO chat_turns(id,conversation_id,owner_id,root_id,status,fence,request_json,document) VALUES(?,?,?,?,'succeeded',0,'{}','{}')")
  const insertJob = s.db.prepare('INSERT INTO assistant_topic_curator_jobs(id,owner_id,assistant_id,conversation_id,turn_id,status,result_json,failure,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  const at = (minute: number) => `2026-12-14T00:${String(minute).padStart(2, '0')}:00.000Z`
  const job = (id: string, minute: number, status: string, result?: object, failure: string | null = null,
    member = owner, assistantId = owner.agentId, conversationId = conversation.id) => {
    const turnId = randomUUID()
    insertTurn.run(turnId, conversationId, member.id, turnId)
    insertJob.run(id, member.id, assistantId, conversationId, turnId, status, result ? JSON.stringify(result) : null, failure, at(0), at(minute))
  }
  const olderTopic = s.db.prepare(`INSERT INTO assistant_topics
    (id,owner_id,assistant_id,title,title_status,summary,body_json,context,state,origin,version,created_at,updated_at,last_active_at)
    SELECT ?,owner_id,assistant_id,title,title_status,summary,body_json,context,'closed',origin,version,created_at,updated_at,?
    FROM assistant_topics WHERE id=?`)
  for (let index = 0; index < 31; index++) {
    olderTopic.run(`older_${index}`, at(0), topic.id)
    job(`pending_${index}`, index + 1, 'queued')
  }
  job('newest', 42, 'succeeded', { action: 'update_topic', topicId: topic.id, modelSource: 'personal', prompt: 'PRIVATE_PROMPT_CANARY' })
  job('undocumented', 41, 'failed', { action: 'RAW_ACTION_CANARY', topicId: foreign.id, modelSource: 'PRIVATE_MODEL_CANARY' }, 'RAW_FAILURE_CANARY')
  job('older_success', 0, 'succeeded', { action: 'no_change' })
  job('running', 39, 'running')
  job('another_assistant', 50, 'queued', undefined, null, owner, second.id)
  job('another_owner', 52, 'failed', undefined, 'LEASE_EXPIRED', other, other.agentId, otherConversation.id)
  s.db.prepare('DELETE FROM chat_contact_profiles WHERE contact_id=?').run(owner.agentId)

  const query = `?assistantId=${owner.agentId}`
  expect((await s.call('assistantTopicInspection', { cookie: '', csrf: '', id: '' }, null, {}, query)).status).toBe(401)
  expect((await s.call('assistantTopicInspection', other, null, {}, query)).status).toBe(404)
  expect((await s.call('assistantTopicInspection', owner, null, {}, `${query}&ownerId=${other.id}`)).status).toBe(400)
  const inspected = await s.call('assistantTopicInspection', owner, null, {}, query)
  expect(inspected.status, inspected.text).toBe(200)
  const data = inspected.value.data
  expect(data).toMatchObject({ assistantId: owner.agentId,
    health: { pendingCount: 32, lastSucceededAt: at(42), lastFailedAt: at(41) },
  })
  expect(data.topics).toHaveLength(20)
  expect(data.topics[0]).toMatchObject({ ...ownTopicInput, state: 'active', origin: 'owner', version: 1, lastActiveAt: topic.lastActiveAt,
    entries: [expect.objectContaining({ text: '保留的可读条目' })],
  })
  expect(data.jobs).toHaveLength(30)
  expect(data.jobs.slice(0, 2)).toEqual([
    { id: 'newest', status: 'succeeded', action: 'update_topic', topicId: topic.id, failure: null, modelSource: 'personal', createdAt: at(0), updatedAt: at(42) },
    { id: 'undocumented', status: 'failed', action: null, topicId: null, failure: 'UNKNOWN', modelSource: null, createdAt: at(0), updatedAt: at(41) },
  ])
  expect(inspected.text).not.toMatch(/CANARY|sourceMessageId|source_id|allowedActions|another_assistant|another_owner|older_success/)
  expect(s.db.prepare('SELECT 1 FROM chat_contact_profiles WHERE contact_id=?').get(owner.agentId)).toBeUndefined()

  s.db.prepare('INSERT INTO assistant_topic_memory_sources VALUES (?,?)').run(topic.id, withdrawnSource.id)
  const unreadable = await s.call('assistantTopicInspection', owner, null, {}, query)
  expect(unreadable.value.data.topics[0]).toMatchObject({ title: '话题来源不可用', context: '', entries: [] })
  expect(unreadable.value.data.jobs[0].topicId).toBeNull()
})

it('hides a topic with withdrawn provenance across the index, details, history and replay', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner'), other = await s.member('other')
  const input = { assistantId: owner.agentId, title: '私有合成标题', summary: '私有合成摘要', context: '私有合成背景',
    add: [{ section: 'decision', text: '私有合成条目' }] }
  const key = randomUUID()
  const created = await s.call('createAssistantTopic', owner, input, {}, entryView, key)
  expect(created.status, created.text).toBe(201)
  const topic = created.value.data
  const params = { id: topic.id }
  const direct = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  expect(direct.status, direct.text).toBe(200)
  const conversation = direct.value.data
  const sent = await s.call('sendChatMessage', owner, { text: '合成来源消息' }, { id: conversation.id })
  expect(sent.status, sent.text).toBe(201)
  const source = sent.value.data.message

  const ownerService = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const otherService = new ChatService(serviceFor(s.db, other.id, s.config).c, s.config)
  expect(topicReference(ownerService, owner.agentId, 'personal')?.topic).toMatchObject({ id: topic.id })
  expect(topicReference(otherService, owner.agentId, 'personal')).toBeUndefined()

  s.db.prepare('INSERT INTO assistant_topic_memory_sources VALUES (?,?)').run(topic.id, source.id)
  expect(topicReference(ownerService, owner.agentId, 'personal')?.topic).toMatchObject({ id: topic.id })
  const withdrawn = await s.call('withdrawChatMessage', owner, { expectedVersion: 1 }, { id: conversation.id, messageId: source.id })
  expect(withdrawn.status, withdrawn.text).toBe(200)
  expect(topicReference(ownerService, owner.agentId, 'personal', { includeIndex: true })).toBeUndefined()

  const listed = await s.call('assistantTopics', owner, null, {}, `?assistantId=${owner.agentId}`)
  expect(listed.value.data).toEqual([expect.objectContaining({ id: topic.id, title: '话题来源不可用', summary: '来源已撤回或无法读取' })])
  const details = await s.call('assistantTopic', owner, null, params, entryView)
  expect(details.value.data).toMatchObject({ id: topic.id, version: 1, context: '', entries: [], allowedActions: ['close'] })
  const legacy = await s.call('assistantTopic', owner, null, params)
  expect(AssistantTopic.parse(legacy.value.data).body).toEqual(AssistantTopicBody.parse({}))
  const replay = await s.call('createAssistantTopic', owner, input, {}, entryView, key)
  expect(replay.value.data).toEqual(details.value.data)
  const history = await s.call('assistantTopicHistory', owner, null, params, entryView)
  expect(history.value.data).toEqual({ topic: details.value.data, revisions: [] })
  const legacyHistory = await s.call('assistantTopicHistory', owner, null, params)
  expect(legacyHistory.value.data).toEqual({ topic: legacy.value.data, revisions: [] })
  expect([listed, details, legacy, replay, history, legacyHistory].map(response => response.text).join('')).not.toContain('私有合成')

  const edited = await s.call('updateAssistantTopic', owner, { expectedVersion: 1, summary: '更新' }, params)
  expect(edited.status, edited.text).toBe(409)
  const closed = await s.call('closeAssistantTopic', owner, { expectedVersion: 1 }, params, entryView)
  expect(closed.value.data).toMatchObject({ state: 'closed', allowedActions: ['resume'], context: '', entries: [] })
  const resumed = await s.call('resumeAssistantTopic', owner, { expectedVersion: 2 }, params, entryView)
  expect(resumed.value.data).toMatchObject({ state: 'active', allowedActions: ['close'], context: '', entries: [] })
  expect(closed.text + resumed.text).not.toContain('私有合成')
  expect(s.db.prepare('SELECT title,summary,context FROM assistant_topics WHERE id=?').get(topic.id))
    .toMatchObject({ title: input.title, summary: input.summary, context: input.context })
  expect(s.db.prepare('SELECT text FROM assistant_topic_entries WHERE topic_id=?').get(topic.id)?.text).toBe(input.add[0]!.text)
})

it('filters individual withdrawn and revoked entries while keeping readable current and historical entries', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const direct = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  expect(direct.status, direct.text).toBe(200)
  const conversation = direct.value.data
  const sent = await s.call('sendChatMessage', owner, { text: '合成条目来源' }, { id: conversation.id })
  expect(sent.status, sent.text).toBe(201)
  const source = sent.value.data.message
  const created = await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: '个别条目权限', summary: '独立的标题和摘要',
    body: { context: '独立的背景', decisions: [{ text: '单独撤销的结论' }, { text: '可读结论' }],
      notes: [{ text: '带已撤回消息的笔记', sourceRefs: [source.id] }, { text: '可读笔记' }] },
  })
  expect(created.status, created.text).toBe(201)
  const initial = AssistantTopic.parse(created.value.data)
  const params = { id: initial.id }
  // A legacy revision has no stable ids, so its obsolete projection must be filtered by section and content.
  s.db.prepare('UPDATE assistant_topic_revisions SET document=? WHERE topic_id=? AND version=1').run(JSON.stringify(initial), initial.id)
  const edited = await s.call('updateAssistantTopic', owner, {
    expectedVersion: 1, body: { ...initial.body, decisions: [initial.body.decisions[1]!] },
  }, params)
  expect(edited.status, edited.text).toBe(200)
  const before = await s.call('updateAssistantTopic', owner, { expectedVersion: 2, add: [
    { section: 'decision', text: '带已撤回消息的结论', sourceMessageId: source.id },
    { section: 'next', text: '可回顾的步骤' },
  ] }, params, entryView)
  expect(before.status, before.text).toBe(200)
  const sourced = before.value.data.entries.find((entry: { text: string }) => entry.text === '带已撤回消息的结论')
  const resolved = before.value.data.entries.find((entry: { text: string }) => entry.text === '可回顾的步骤')
  expect(sourced).toBeDefined()
  const advanced = await s.call('updateAssistantTopic', owner, { expectedVersion: 3,
    replace: [{ id: sourced.id, text: '带已撤回消息的修订' }], retire: [{ id: resolved.id, resolution: 'done' }],
  }, params, entryView)
  expect(advanced.status, advanced.text).toBe(200)
  const withdrawn = await s.call('withdrawChatMessage', owner, { expectedVersion: 1 }, { id: conversation.id, messageId: source.id })
  expect(withdrawn.status, withdrawn.text).toBe(200)

  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  expect(topicReference(service, owner.agentId, 'personal')?.topic?.decisions).toEqual(['可读结论'])
  const detail = await s.call('assistantTopic', owner, null, params, entryView)
  expect(detail.value.data).toMatchObject({ context: '独立的背景', title: '个别条目权限', entries: [
    expect.objectContaining({ text: '可读结论', status: 'active' }),
    expect.objectContaining({ id: resolved.id, text: '可回顾的步骤', status: 'resolved' }),
  ] })
  const legacy = await s.call('assistantTopic', owner, null, params)
  expect(legacy.value.data.body).toMatchObject({ decisions: [{ text: '可读结论', status: 'confirmed' }], notes: [expect.objectContaining({ text: '可读笔记' })] })
  for (const query of ['', entryView]) {
    const history = await s.call('assistantTopicHistory', owner, null, params, query)
    expect(history.status, history.text).toBe(200)
    expect(history.value.data.revisions.map((revision: { version: number }) => revision.version)).toEqual([1, 2, 3, 4])
    expect(history.text).toContain('可读结论')
    expect(history.text).toContain('可回顾的步骤')
    expect(history.text).not.toContain('单独撤销的结论')
    expect(history.text).not.toContain('带已撤回消息')
  }
  expect(s.db.prepare('SELECT text,status FROM assistant_topic_entries WHERE id=?').get(sourced.id))
    .toMatchObject({ text: '带已撤回消息的修订', status: 'active' })
})

it('exposes the fresh active topic and only asks for an index when requested', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const created = await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '实验讨论', summary: '结晶条件', add: [{ section: 'next', text: '补充对照组' }, { section: 'open_question', text: '温度上限' }] })
  expect(created.status, created.text).toBe(201)
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const reference = topicReference(service, owner.agentId, 'personal')
  expect(reference?.topic).toMatchObject({ id: created.value.data.id, next: ['补充对照组'], openQuestions: ['温度上限'] })
  expect(reference?.index).toBeUndefined()
  expect(topicReference(service, owner.agentId, 'group')).toBeUndefined()
  await s.call('closeAssistantTopic', owner, { expectedVersion: 1 }, { id: created.value.data.id })
  expect(topicReference(service, owner.agentId, 'personal', { includeIndex: true })).toBeUndefined()
})

it('drops the body after a day and excludes closed topics from the index', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const older = (await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '旧话题', summary: '旧摘要' })).value.data
  await s.call('closeAssistantTopic', owner, { expectedVersion: 1 }, { id: older.id })
  const current = (await s.call('createAssistantTopic', owner, { assistantId: owner.agentId, title: '当前话题', summary: '当前摘要', add: [{ section: 'next', text: '下一步' }] })).value.data
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const now = Date.now()
  s.db.prepare('UPDATE assistant_topics SET last_active_at=? WHERE id=?').run(new Date(now - 25 * 60 * 60 * 1000).toISOString(), current.id)
  s.db.prepare('UPDATE assistant_topics SET last_active_at=? WHERE id=?').run(new Date(now - 30 * 60 * 60 * 1000).toISOString(), older.id)
  expect(topicReference(service, owner.agentId, 'personal', { now })).toBeUndefined()
  const index = topicReference(service, owner.agentId, 'personal', { now, includeIndex: true })?.index
  expect(index?.entries).toEqual([{ id: current.id, title: '当前话题', summary: '当前摘要', state: 'active' }])
  expect(index?.omitted).toBe(0)
  const listed = await s.call('assistantTopics', owner, null, {}, `?assistantId=${owner.agentId}&state=all`)
  expect(listed.status).toBe(200)
  const closed = listed.value.data.find((entry: { id: string }) => entry.id === older.id)
  expect(closed).toMatchObject({ id: older.id, state: 'closed' })
  expect(closed).not.toHaveProperty('allowedActions')
  expect(closed).not.toHaveProperty('body')
})

it('replaces current sections, keeps decisions and ignores punctuation-only renames', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const created = (await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: '蛋炒饭', summary: '蛋炒饭的做法',
    add: [
      { section: 'constraint', text: '少油' }, { section: 'next', text: '先炒蛋' }, { section: 'decision', text: '用隔夜饭' },
    ],
  })).value.data
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const curate = (body: Record<string, unknown>, extra: Record<string, unknown>) =>
    applyTopicPatch(service, { topicId: created.id, baseVersion: 1, body, ...extra } as never, { agent: 'assistant' })
  curate({ add: [{ section: 'constraint', text: '控糖' }, { section: 'next', text: '先备菜' }], retire: [{ id: 'c1', resolution: 'obsolete' }, { id: 'n1', resolution: 'done' }] }, { baseVersion: 1, title: '健康午餐', summary: '午餐流程' })
  let topic = (await s.call('assistantTopic', owner, null, { id: created.id }, entryView)).value.data
  const entries = (section: string, status?: string) => topic.entries.filter((entry: { section: string; status: string }) => entry.section === section && (!status || entry.status === status))
  expect(entries('constraint', 'active').map((entry: { text: string }) => entry.text)).toEqual(['控糖'])
  expect(entries('next', 'active').map((entry: { text: string }) => entry.text)).toEqual(['先备菜'])
  expect(entries('decision', 'active').map((entry: { text: string }) => entry.text)).toEqual(['用隔夜饭'])
  expect(topic).toMatchObject({ title: '健康午餐', titleStatus: 'provisional' })
  curate({ retire: [{ id: 'd1', resolution: 'superseded' }], add: [{ section: 'decision', text: '用杂粮饭' }] }, { baseVersion: 2 })
  topic = (await s.call('assistantTopic', owner, null, { id: created.id }, entryView)).value.data
  expect(topic.entries.filter((entry: { section: string }) => entry.section === 'decision').map((entry: { text: string; status: string }) => ({ text: entry.text, status: entry.status }))).toMatchObject([{ text: '用隔夜饭', status: 'resolved' }, { text: '用杂粮饭', status: 'active' }])
  expect(topicReference(service, owner.agentId, 'personal')?.topic?.decisions).toEqual(['用杂粮饭'])
  curate({ context: '健康午餐的流程', add: [{ section: 'next', text: '按人份定量' }] }, { baseVersion: 3, title: '健康午餐。' })
  topic = (await s.call('assistantTopic', owner, null, { id: created.id }, entryView)).value.data
  expect(topic.title).toBe('健康午餐')
  expect(topic.titleStatus).toBe('final')
})

it('keeps topic entries in sync with owner and curator writes', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const response = await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: 'A17 校对', summary: '校对缺失值',
    context: '第三轮校对',
    add: [
      { section: 'decision', text: '用多重插补' }, { section: 'decision', text: '第一版用均值' },
      { section: 'open_question', text: '随机种子' }, { section: 'next', text: '补跑结果' }, { section: 'constraint', text: '数据不出组' },
    ],
  }, {}, entryView)
  expect(response.status, response.text).toBe(201)
  const topic = response.value.data
  const rows = () => s.db.prepare('SELECT section,text,status,resolution,position FROM assistant_topic_entries WHERE topic_id=? ORDER BY section,position')
    .all(topic.id).map(row => ({ ...row }))
  expect(rows()).toEqual([
    { section: 'constraint', text: '数据不出组', status: 'active', resolution: null, position: 0 },
    { section: 'decision', text: '用多重插补', status: 'active', resolution: null, position: 0 },
    { section: 'decision', text: '第一版用均值', status: 'active', resolution: null, position: 1 },
    { section: 'next', text: '补跑结果', status: 'active', resolution: null, position: 0 },
    { section: 'open_question', text: '随机种子', status: 'active', resolution: null, position: 0 },
  ])
  expect({ ...s.db.prepare('SELECT context FROM assistant_topics WHERE id=?').get(topic.id) }).toEqual({ context: '第三轮校对' })

  const updated = await s.call('updateAssistantTopic', owner, {
    expectedVersion: 1, context: '第四轮',
    add: [{ section: 'next', text: '核对' }],
    retire: [{ id: topic.entries.find((entry: { section: string }) => entry.section === 'constraint').id, resolution: 'obsolete' }],
  }, { id: topic.id }, entryView)
  expect(updated.status, updated.text).toBe(200)
  expect(rows()).toEqual([
    { section: 'constraint', text: '数据不出组', status: 'resolved', resolution: 'obsolete', position: 0 },
    { section: 'decision', text: '用多重插补', status: 'active', resolution: null, position: 0 },
    { section: 'decision', text: '第一版用均值', status: 'active', resolution: null, position: 1 },
    { section: 'next', text: '补跑结果', status: 'active', resolution: null, position: 0 },
    { section: 'next', text: '核对', status: 'active', resolution: null, position: 1 },
    { section: 'open_question', text: '随机种子', status: 'active', resolution: null, position: 0 },
  ])
  expect({ ...s.db.prepare('SELECT context FROM assistant_topics WHERE id=?').get(topic.id) }).toEqual({ context: '第四轮' })

  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  applyTopicPatch(service, {
    topicId: topic.id, baseVersion: 2,
    body: { retire: [{ id: 'd1', resolution: 'superseded' }], add: [{ section: 'decision', text: '多重插补并固定种子' }] },
  } as never, { agent: 'assistant' })
  expect(rows().filter(row => row.section === 'decision')).toEqual([
    { section: 'decision', text: '用多重插补', status: 'resolved', resolution: 'superseded', position: 0 },
    { section: 'decision', text: '第一版用均值', status: 'active', resolution: null, position: 1 },
    { section: 'decision', text: '多重插补并固定种子', status: 'active', resolution: null, position: 2 },
  ])
})

it('reads the active topic slices from entries and keeps the old caps', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const decisions = Array.from({ length: 5 }, (_, index) => ({ text: `结论 ${index}`, status: 'confirmed' }))
  const constraints = Array.from({ length: 5 }, (_, index) => `约束 ${index}`)
  const next = Array.from({ length: 6 }, (_, index) => `步骤 ${index}`)
  const openQuestions = Array.from({ length: 4 }, (_, index) => `问题 ${index}`)
  const add = [
    ...decisions.map(decision => ({ section: 'decision' as const, text: decision.text })),
    ...constraints.map(text => ({ section: 'constraint' as const, text })),
    ...next.map(text => ({ section: 'next' as const, text })),
    ...openQuestions.map(text => ({ section: 'open_question' as const, text })),
  ]
  const created = await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: '切片', summary: '切片', add,
  })
  expect(created.status, created.text).toBe(201)
  const topic = created.value.data
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const reference = () => topicReference(service, owner.agentId, 'personal')?.topic
  expect(reference()).toMatchObject({
    decisions: ['结论 2', '结论 3', '结论 4'],
    constraints: ['约束 2', '约束 3', '约束 4'],
    next: ['步骤 0', '步骤 1', '步骤 2'],
    openQuestions: ['问题 0', '问题 1', '问题 2'],
  })
  applyTopicPatch(service, { topicId: topic.id, baseVersion: 1, body: { retire: [{ id: 'd5', resolution: 'superseded' }] } } as never, { agent: 'assistant' })
  expect(reference()?.decisions).toEqual(['结论 1', '结论 2', '结论 3'])
  // The body is no longer the injection source: a corrupt body must not change the reference.
  s.db.prepare('UPDATE assistant_topics SET body_json=? WHERE id=?').run('{"decisions":[{"text":"旧正文","status":"confirmed"}]}', topic.id)
  expect(reference()?.decisions).toEqual(['结论 1', '结论 2', '结论 3'])
})

it('applies curator verbs by short id and returns current entries', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const direct = await s.call('createDirectConversation', owner, { contactId: owner.agentId })
  expect(direct.status, direct.text).toBe(200)
  const sent = await s.call('sendChatMessage', owner, { text: '固定随机种子' }, { id: direct.value.data.id })
  expect(sent.status, sent.text).toBe(201)
  const sourceMessageId = sent.value.data.message.id
  const created = await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: 'A17', summary: '校对',
    context: '第三轮',
    add: [
      { section: 'decision', text: '用多重插补' }, { section: 'decision', text: '旧方案' },
      { section: 'open_question', text: '种子' }, { section: 'next', text: '补跑' }, { section: 'constraint', text: '不出组' },
    ],
  })
  expect(created.status, created.text).toBe(201)
  const topic = created.value.data
  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  const updated = applyTopicPatch(service, {
    topicId: topic.id, baseVersion: 1, title: 'A17 校对', summary: '校对缺失值',
    body: {
      context: '第四轮',
      add: [{ section: 'decision', text: '固定随机种子', sourceMessageId }],
      replace: [{ id: 'n1', text: '补跑并核对' }],
      retire: [{ id: 'c1', resolution: 'obsolete' }],
    },
  } as never, { agent: 'assistant' })
  expect(updated.version).toBe(2)
  const saved = (await s.call('assistantTopic', owner, null, { id: topic.id }, entryView)).value.data
  expect(saved).toMatchObject({ title: 'A17 校对', titleStatus: 'provisional' })
  expect(saved.context).toBe('第四轮')
  expect(saved.entries.map((entry: { section: string; text: string; status: string; resolution: string | null }) => ({
    section: entry.section, text: entry.text, status: entry.status, resolution: entry.resolution,
  }))).toEqual(expect.arrayContaining([
    { section: 'decision', text: '固定随机种子', status: 'active', resolution: null },
    { section: 'constraint', text: '不出组', status: 'resolved', resolution: 'obsolete' },
    { section: 'next', text: '补跑并核对', status: 'active', resolution: null },
  ]))
  const rows = s.db.prepare('SELECT section,text,status,resolution,source_id FROM assistant_topic_entries WHERE topic_id=? ORDER BY section,position')
    .all(topic.id).map(row => ({ ...row }))
  expect(rows).toContainEqual({ section: 'constraint', text: '不出组', status: 'resolved', resolution: 'obsolete', source_id: null })
  expect(rows).toContainEqual({ section: 'decision', text: '固定随机种子', status: 'active', resolution: null, source_id: sourceMessageId })
  expect(rows).toContainEqual({ section: 'next', text: '补跑并核对', status: 'active', resolution: null, source_id: null })
})

it('keeps the legacy body, notes, version history and mutation receipts compatible', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const original = AssistantTopicBody.parse({
    context: '原有上下文'.repeat(90),
    decisions: [{ text: '用方案 A' }, { text: '停用 B', status: 'superseded' }],
    openQuestions: ['核对等级'],
    next: ['补跑'],
    constraints: ['保留原记录'],
    notes: [{ text: '查合成资料', kind: 'reference', status: 'confirmed', importance: 'high', sourceRefs: ['msg_fixture'] }],
  })
  const payload = { assistantId: owner.agentId, title: '旧版话题', summary: '保护旧版正文结构', body: original }
  const key = randomUUID()
  const created = await s.call('createAssistantTopic', owner, payload, {}, '', key)
  expect(created.status, created.text).toBe(201)
  expect(created.value.data).not.toHaveProperty('context')
  expect(created.value.data).not.toHaveProperty('entries')
  const topic = AssistantTopic.parse(created.value.data)
  const params = { id: topic.id }
  expect(topic.body).toEqual(original)
  // Represent the current body and history document of a topic first saved before 054.
  s.db.prepare('UPDATE assistant_topics SET body_json=? WHERE id=?').run(JSON.stringify(original), topic.id)
  s.db.prepare('UPDATE assistant_topic_revisions SET document=? WHERE topic_id=? AND version=1').run(JSON.stringify(topic), topic.id)

  const next = { ...original, next: ['继续核对'], notes: [...original.notes, { ...original.notes[0]!, text: '跟进报告', sourceRefs: [] }] }
  const edited = await s.call('updateAssistantTopic', owner, { expectedVersion: 1, body: next }, params)
  expect(edited.status, edited.text).toBe(200)
  expect(AssistantTopic.parse(edited.value.data).body).toEqual(next)
  const replay = await s.call('createAssistantTopic', owner, payload, {}, '', key)
  expect(replay.status, replay.text).toBe(201)
  expect(AssistantTopic.parse(replay.value.data).body).toEqual(next)

  const service = new ChatService(serviceFor(s.db, owner.id, s.config).c, s.config)
  applyTopicPatch(service, { topicId: topic.id, baseVersion: 2, body: { replace: [{ id: 'n1', text: '校验结果' }] } }, { agent: 'assistant' })
  const closed = await s.call('closeAssistantTopic', owner, { expectedVersion: 3 }, params)
  expect(AssistantTopic.parse(closed.value.data).body).toEqual({ ...next, next: ['校验结果'] })
  const resumed = await s.call('resumeAssistantTopic', owner, { expectedVersion: 4 }, params)
  expect(AssistantTopic.parse(resumed.value.data).body.notes).toEqual(next.notes)
  const history = await s.call('assistantTopicHistory', owner, null, params)
  const parsed = AssistantTopicHistory.parse(history.value.data)
  expect(parsed.topic.body.context).toBe(original.context)
  expect(parsed.revisions.map(revision => [revision.version, revision.body.notes])).toEqual([
    [1, original.notes], [2, next.notes], [3, next.notes], [4, next.notes], [5, next.notes],
  ])
  const entryHistory = await s.call('assistantTopicHistory', owner, null, params, entryView)
  expect(entryHistory.value.data.revisions[0]).toMatchObject({
    context: original.context, entries: expect.arrayContaining([expect.objectContaining({ text: '停用 B', status: 'resolved' })]),
  })
})

it('uses returned stable entry ids for public updates and retires full decision sets within the active budget', { timeout: 30000 }, async () => {
  const s = await fixture(), owner = await s.member('owner')
  const text = (index: number) => `${index}：${'合'.repeat(43)}`
  const created = await s.call('createAssistantTopic', owner, {
    assistantId: owner.agentId, title: '合成决定', summary: '测试已满的决定区',
    add: [
      ...Array.from({ length: 20 }, (_, index) => ({ section: 'decision', text: text(index) })),
      { section: 'next', text: '整理初稿' },
    ],
  }, {}, entryView)
  expect(created.status, created.text).toBe(201)
  let topic = created.value.data
  const params = { id: topic.id }
  const firstId = topic.entries[0].id
  const nextId = topic.entries.find((entry: { section: string }) => entry.section === 'next').id
  const replaced = await s.call('updateAssistantTopic', owner, {
    expectedVersion: topic.version, replace: [{ id: firstId, text: text(20) }],
    retire: [{ id: nextId, resolution: 'done' }],
  }, params, entryView)
  expect(replaced.status, replaced.text).toBe(200)
  expect(replaced.value.data.entries[0]).toMatchObject({ id: firstId, text: text(20) })
  topic = replaced.value.data

  for (let index = 0; index < 6; index += 1) {
    const entry = topic.entries.find((entry: { status: string }) => entry.status === 'active')
    const updated = await s.call('updateAssistantTopic', owner, {
      expectedVersion: topic.version, retire: [{ id: entry.id, resolution: 'superseded' }],
      add: [{ section: 'decision', text: text(21 + index) }],
    }, params, entryView)
    expect(updated.status, updated.text).toBe(200)
    topic = updated.value.data
  }
  expect(topic.entries.filter((entry: { status: string }) => entry.status === 'active')).toHaveLength(20)
  expect(topic.entries.filter((entry: { section: string; status: string }) => entry.section === 'decision' && entry.status === 'resolved')).toHaveLength(6)
  const legacy = AssistantTopic.parse((await s.call('assistantTopic', owner, null, params)).value.data)
  expect(legacy.body.decisions).toHaveLength(20)
  expect(legacy.body.decisions.every(decision => decision.status === 'confirmed')).toBe(true)
  const legacyEdit = await s.call('updateAssistantTopic', owner, {
    expectedVersion: topic.version, body: { ...legacy.body, next: ['整理决定'] },
  }, params, entryView)
  expect(legacyEdit.status, legacyEdit.text).toBe(200)
  topic = legacyEdit.value.data
  expect(topic.entries.filter((entry: { section: string; status: string }) => entry.section === 'decision' && entry.status === 'resolved')).toHaveLength(6)
  expect(topic.entries).toContainEqual(expect.objectContaining({ id: nextId, status: 'resolved', resolution: 'done' }))
  const active = topic.entries.find((entry: { status: string }) => entry.status === 'active')
  const overflow = await s.call('updateAssistantTopic', owner, {
    expectedVersion: topic.version, replace: [{ id: active.id, text: '长'.repeat(300) }],
  }, params, entryView)
  expect(overflow.status, overflow.text).toBe(413)
  const tooMany = await s.call('updateAssistantTopic', owner, {
    expectedVersion: topic.version, add: [{ section: 'decision', text: '额外决定' }],
  }, params, entryView)
  expect(tooMany.status, tooMany.text).toBe(413)
  const retired = await s.call('updateAssistantTopic', owner, {
    expectedVersion: topic.version, replace: [{ id: firstId, text: '旧方案' }],
  }, params, entryView)
  expect(retired.status, retired.text).toBe(400)
  expect((await s.call('assistantTopic', owner, null, params, entryView)).value.data).toEqual(topic)
})

it('fits the topic index under its own budget and the reply reserve', { timeout: 30000 }, async () => {
  const prompt = JSON.stringify({ currentRequest: { messageIds: ['m1'] } })
  const entries = Array.from({ length: 20 }, (_, index) => ({ id: `topic_${index}`, title: `话题${index}`, summary: '摘'.repeat(40), state: 'active' as const }))
  const fitted = fitTopicIndex('system', prompt, { entries, omitted: 0 }, 16000)
  expect(fitted).toBeDefined()
  expect(fitted!.entries.length).toBeLessThan(entries.length)
  expect(fitted!.omitted).toBeGreaterThan(0)
  expect(JSON.parse(fitted!.prompt).topicIndex.length).toBe(fitted!.entries.length)
  expect(JSON.parse(fitted!.prompt).currentRequest).toEqual({ messageIds: ['m1'] })
  expect(fitTopicIndex('system', prompt, { entries, omitted: 0 }, 300)).toBeUndefined()
})
