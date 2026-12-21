import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { routes, type AgentTurn, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { openDatabase, migrate, seed, transaction } from '../src/database.js'
import { provisionTestAccounts } from '../src/auth.js'
import { ChatService, type TurnInput } from '../src/chat.js'
import { serviceFor } from '../src/execution-worker.js'
import { executeOwnerRead, OwnerReadRequest, revalidateOwnerRead } from '../src/owner-chat-reads.js'
import { curatorSystem } from '../src/topic-curator-prompt.js'
import { parseResearchImport, ResearchLibraryService } from '../src/research-library.js'
import { dialogueSources } from '../src/dialogue-context.js'
import { relationshipDerivedContextCurrent } from '../src/assistant-relationship-memory.js'

const cleanup: (() => unknown)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'owner-chat-reads-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const key = join(root, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(root, 'db.sqlite'), BLOB_ROOT: join(root, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4173', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(letter => ({ memberId: `member_${letter}`, username: `synthetic-${letter.toLowerCase()}`, password: 'SyntheticPassword123!' })))
  const owner = new ChatService(serviceFor(db, 'member_A', config).c, config)
  const other = new ChatService(serviceFor(db, 'member_B', config).c, config)
  const call = (s: ChatService, name: RouteName, body: unknown = null, id?: string) => transaction(db, () => {
    const request = routes[name].request.parse({ body, params: id ? { id } : {}, query: {}, headers: routes[name].method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() } })
    return (name === 'createPlan' || name === 'confirmPlan' || name === 'start' || name === 'submit' || name === 'review' ? s.c.run(name as never, request as never) : s.run(name as never, request as never)) as { data: any }
  }).data
  const privateChat = (s: ChatService) => {
    const { agent, conversation } = call(s, 'personalConversation', {})
    const turn = { id: randomUUID(), conversationId: conversation.id, agentContactId: agent.id, inputMessageId: randomUUID() } as AgentTurn
    const input: TurnInput = { dailyChat: true, ordinaryOwnerPrompt: true, context: [], budget: { maxTokens: 32000, maxSeconds: 90 }, conversationVersion: conversation.version, inputSequence: 10000 }
    const read = (request: OwnerReadRequest) => executeOwnerRead(s, turn, input, request)
    return { turn, input, agent, conversation, read, current: (result: ReturnType<typeof read>) => revalidateOwnerRead(s, turn, input, result) }
  }
  return { db, owner, other, call, own: privateChat(owner), peer: privateChat(other) }
}

it('reads only current owner memory, checks source versions, and ignores unrelated new records during revalidation', async () => {
  const f = await fixture()
  const memory = f.call(f.owner, 'createPersonalMemory', { topic: 'Raman', content: 'Raman calibration reference', scope: 'general' })
  f.call(f.other, 'createPersonalMemory', { topic: 'Raman', content: 'FOREIGN_MEMORY_CANARY', scope: 'general' })
  const result = f.own.read({ kind: 'search_memories', query: 'Raman' })
  expect(JSON.stringify(result.data)).toContain('Raman calibration reference')
  expect(JSON.stringify(result.data)).not.toContain('FOREIGN_MEMORY_CANARY')
  expect(result.sources).toMatchObject([{ kind: 'memory', id: memory.id, version: memory.version }])
  const semantic = f.own.read({ kind: 'search_memories', query: '光谱仪器的标准化办法' })
  expect(semantic.data).toMatchObject({ selection: 'semantic_candidates' })
  expect(JSON.stringify(semantic.data)).toContain('Raman calibration reference')
  expect(JSON.stringify(semantic.data)).not.toContain('FOREIGN_MEMORY_CANARY')
  f.call(f.owner, 'createPersonalMemory', { topic: 'Travel', content: 'Unrelated detail', scope: 'general' })
  expect(f.own.current(result)).toBe(true)
  f.call(f.owner, 'updatePersonalMemory', { expectedVersion: memory.version, topic: memory.topic, content: 'New calibration reference', scope: 'general' }, memory.id)
  expect(f.own.current(result)).toBe(false)
  expect(() => executeOwnerRead(f.other, f.own.turn, f.own.input, { kind: 'search_memories', query: '' })).toThrow()
  expect(() => executeOwnerRead(f.owner, f.own.turn, { ...f.own.input, fileSource: { messageId: 'file' } }, { kind: 'search_memories', query: '' })).toThrow()
  expect(OwnerReadRequest.safeParse({ kind: 'read_task', id: 'task', scope: 'personal', ownerId: 'member_B' }).success).toBe(false)
})

it('reads historical topics and owner messages with source withdrawal enforced at read and replay', async () => {
  const f = await fixture()
  const message = transaction(f.db, () => f.owner.message(f.own.conversation.id, { senderContactId: f.owner.human().id, origin: 'human', text: 'Raman HISTORY_CANARY', mentions: [], resources: [], actionIds: [], turnId: null }))
  const topic = f.call(f.owner, 'createAssistantTopic', { assistantId: f.own.agent.id, title: 'Raman history', summary: 'Raman decision', add: [{ section: 'decision', text: 'HISTORY_CANARY', sourceMessageId: message.id }] })
  f.call(f.owner, 'closeAssistantTopic', { expectedVersion: topic.version }, topic.id)
  const index = f.own.read({ kind: 'search_topics', query: 'Raman' }), detail = f.own.read({ kind: 'read_topic', id: topic.id })
  const history = f.own.read({ kind: 'search_history', query: 'Raman' })
  expect(JSON.stringify(index.data)).toContain('Raman history')
  expect(JSON.stringify(detail.data)).toContain('HISTORY_CANARY')
  expect(JSON.stringify(history.data)).toContain('HISTORY_CANARY')
  const semanticTopic = f.own.read({ kind: 'search_topics', query: '光谱测量的决定' })
  const semanticHistory = f.own.read({ kind: 'search_history', query: 'spectrometer' })
  expect(JSON.stringify(semanticTopic.data)).toContain('Raman decision')
  expect(JSON.stringify(semanticHistory.data)).toContain('HISTORY_CANARY')
  const classified = { ...f.own.input, ownerSemanticRouteSources: dialogueSources(f.owner, [message.id]) }
  expect(relationshipDerivedContextCurrent(f.owner, classified)).toBe(true)
  expect(f.peer.read({ kind: 'read_topic', id: topic.id }).data).toEqual({ state: 'unavailable' })
  f.db.prepare('INSERT INTO chat_message_retractions VALUES(?,?,?)').run(message.id, 'member_A', new Date().toISOString())
  expect(f.own.current(index)).toBe(false)
  expect(f.own.current(detail)).toBe(false)
  expect(f.own.current(history)).toBe(false)
  expect(f.own.current(semanticTopic)).toBe(false)
  expect(f.own.current(semanticHistory)).toBe(false)
  expect(relationshipDerivedContextCurrent(f.owner, classified)).toBe(false)
  expect(f.own.read({ kind: 'read_topic', id: topic.id }).data).toEqual({ state: 'unavailable' })
  expect(curatorSystem).not.toContain('主人')
})

it('supplies bound library candidates for paraphrases and fences withdrawn or unbound passages', async () => {
  const f = await fixture()
  const library = new ResearchLibraryService(f.db, f.owner.c.actor, f.owner.config.blobRoot)
  const request = (body: unknown, id?: string) => ({ body, params: (id ? { id } : {}) as Record<string, string>, query: {}, headers: { 'Idempotency-Key': randomUUID() } })
  const collection = (name: string) => (library.run('createResearchCollection', request({ name, scope: 'owner_private', taskIds: [] })) as { data: { id: string; version: number } }).data
  const bound = collection('Bound synthetic collection'), ignored = collection('Unbound synthetic collection')
  const upload = async (target: typeof bound, text: string) => {
    const body = { expectedCollectionVersion: target.version, filename: 'technique.txt', mediaType: 'text/plain', contentBase64: Buffer.from(text).toString('base64') }
    return (library.run('importResearchFile', request(body, target.id), await parseResearchImport(body)) as {data: {id: string; version: number}}).data
  }
  const file = await upload(bound, 'Raman calibration reference BOUND_CANARY')
  await upload(ignored, 'Raman calibration reference UNBOUND_CANARY')
  library.run('bindAgentResearchCollections', request({ expectedVersion: 1, collectionIds: [bound.id] }, f.own.agent.id))
  const search = { kind: 'search_library' as const, query: '光谱仪器的标准化办法' }
  const result = f.own.read(search)
  expect(JSON.stringify(result.data)).toContain('BOUND_CANARY')
  expect(JSON.stringify(result.data)).not.toContain('UNBOUND_CANARY')
  expect(result.sources[0]).toMatchObject({ kind: 'library_excerpt', citation: { sourceId: file.id, pageNumber: 1 } })
  expect(f.own.current(result)).toBe(true)
  expect(f.peer.read(search).sources).toHaveLength(0)
  library.run('bindAgentResearchCollections', request({ expectedVersion: 2, collectionIds: [] }, f.own.agent.id))
  expect(f.own.current(result)).toBe(false)
  library.run('bindAgentResearchCollections', request({ expectedVersion: 3, collectionIds: [bound.id] }, f.own.agent.id))
  const current = f.own.read(search)
  expect(f.own.current(current)).toBe(true)
  library.run('withdrawResearchFile', request({ expectedVersion: file.version }, file.id))
  expect(f.own.current(current)).toBe(false)
  expect(f.own.read(search).sources).toHaveLength(0)
})

it('reports a ready personal to-do as pending execution until the owner completes it', async () => {
  const f = await fixture()
  const todo = f.call(f.owner, 'createPersonalTodo', { title: '核对合成数据' })
  const read = { kind: 'read_task' as const, id: todo.id, scope: 'personal' as const }
  const result = f.own.read(read)
  expect(result.data).toMatchObject({ record: { status: 'ready', personalTodo: true, pendingExecution: true, statusMeaning: expect.stringContaining('未完成的待办，等待执行') } })
  expect(f.own.read({ kind: 'search_tasks', query: '' }).data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: todo.id, pendingExecution: true })]) })
  expect(f.own.read({ kind: 'search_tasks', query: '待执行' }).data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: todo.id, pendingExecution: true })]) })
  expect(f.own.current(result)).toBe(true)
  f.call(f.owner, 'completePersonalTodo', { expectedVersion: todo.version }, todo.id)
  expect(f.own.current(result)).toBe(false)
  expect(f.own.read(read).data).toMatchObject({ record: { status: 'completed', statusMeaning: '已完成' } })
  expect(f.own.read(read).data).not.toHaveProperty('record.pendingExecution')
})

it('uses task, plan, chain and delivery authorities with summary and revocation boundaries', async () => {
  const f = await fixture(), schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
  const draft = f.call(f.owner, 'createPlan', {
    labId: 'lab_synthetic', goal: 'Private Raman plan', unresolvedQuestions: [], proposedItems: [{ id: 'item_1', title: 'Raman task', goal: 'PRIVATE_GOAL_CANARY', deliverable: 'Raman report', acceptanceCriteria: 'Check result', allocation: { kind: 'claim', audience: 'lab_members', summary: 'Visible Raman summary' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }],
  })
  const confirmed = f.call(f.owner, 'confirmPlan', { expectedVersion: draft.version }, draft.id)
  const taskId = String(f.db.prepare('SELECT id FROM tasks WHERE plan_id=?').get(draft.id)!.id)
  const plan = f.own.read({ kind: 'read_plan', id: draft.id })
  expect(JSON.stringify(plan.data)).toContain('Private Raman plan')
  const planSearch = f.own.read({ kind: 'search_tasks', query: 'Private Raman plan' })
  expect(planSearch.sources.some(source => source.kind === 'plan' && source.id === draft.id)).toBe(true)
  expect(f.own.current(planSearch)).toBe(true)
  expect(f.peer.read({ kind: 'read_plan', id: draft.id }).data).toEqual({ state: 'unavailable' })
  const summary = f.peer.read({ kind: 'read_task', id: taskId, scope: 'lab' })
  expect(JSON.stringify(summary.data)).toContain('Visible Raman summary')
  expect(JSON.stringify(summary.data)).not.toContain('PRIVATE_GOAL_CANARY')
  expect(f.peer.read({ kind: 'read_deliveries', id: taskId, scope: 'lab' }).data).toEqual({ state: 'unavailable' })
  const chainId = String(f.db.prepare('SELECT id FROM task_chains WHERE unit_id=?').get(draft.id)!.id)
  const chain = f.own.read({ kind: 'read_task_chain', id: chainId })
  expect(JSON.stringify(chain.data)).toContain('Raman task')
  expect(JSON.stringify(f.peer.read({ kind: 'read_task_chain', id: chainId }).data)).not.toContain('Private Raman plan')
  f.db.prepare("INSERT INTO task_access VALUES (?,'member_B','revoked') ON CONFLICT(task_id,member_id) DO UPDATE SET access='revoked'").run(taskId)
  expect(f.peer.current(summary)).toBe(false)
  const selfPlan = f.call(f.owner, 'createPlan', {
    labId: 'lab_synthetic', goal: 'Lab delivery plan', unresolvedQuestions: [], proposedItems: [{ id: 'delivery_item', title: 'Lab delivery task', goal: 'Deliver report', deliverable: 'Report', acceptanceCriteria: 'Review result', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }],
  })
  f.call(f.owner, 'confirmPlan', { expectedVersion: selfPlan.version }, selfPlan.id)
  const labTask = f.db.prepare('SELECT id,version FROM tasks WHERE plan_id=?').get(selfPlan.id)!
  const started = f.call(f.owner, 'start', { expectedVersion: labTask.version }, String(labTask.id))
  const labDelivery = f.call(f.owner, 'submit', { expectedVersion: started.version, summary: 'LAB_DELIVERY_CANARY', artifactRefs: [], sources: [] }, started.id)
  const beforeReview = f.own.read({ kind: 'read_deliveries', id: started.id, scope: 'lab' })
  expect(JSON.stringify(beforeReview.data)).toContain('LAB_DELIVERY_CANARY')
  const currentTask = f.owner.c.task(started.id)
  f.call(f.owner, 'review', { expectedVersion: labDelivery.version, expectedTaskVersion: currentTask.version, revision: labDelivery.revision, decision: 'accepted', comment: 'LAB_REVIEW_CANARY' }, labDelivery.id)
  expect(f.own.current(beforeReview)).toBe(false)
  expect(JSON.stringify(f.own.read({ kind: 'read_deliveries', id: started.id, scope: 'lab' }).data)).toContain('LAB_REVIEW_CANARY')
  const work = f.call(f.owner, 'createPersonalWorkTask', { title: 'Local Raman report', goal: 'Deliver local result', contactIds: [] })
  const active = f.call(f.owner, 'activatePersonalWorkTask', { expectedVersion: work.version }, work.id)
  const submitted = f.call(f.owner, 'submitPersonalWorkResult', { expectedVersion: active.version, text: 'DELIVERY_CANARY' }, work.id)
  const delivery = f.own.read({ kind: 'read_deliveries', id: work.id, scope: 'personal' })
  expect(JSON.stringify(delivery.data)).toContain('DELIVERY_CANARY')
  expect(f.peer.read({ kind: 'read_task', id: work.id, scope: 'personal' }).data).toEqual({ state: 'unavailable' })
  f.call(f.owner, 'reviewPersonalWorkResult', { expectedVersion: submitted.version, messageId: submitted.result.messageId, decision: 'accept' }, work.id)
  expect(f.own.current(delivery)).toBe(false)
  expect(JSON.stringify(f.own.read({ kind: 'read_deliveries', id: work.id, scope: 'personal' }).data)).toContain('"accepted":true')
  expect(confirmed).toBeDefined()
})
