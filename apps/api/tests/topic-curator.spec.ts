import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { openDatabase, migrate, seed, transaction } from '../src/database.js'
import { provisionTestAccounts } from '../src/auth.js'
import { ChatService } from '../src/chat.js'
import { serviceFor, type ModelCall, type ModelResult } from '../src/execution-worker.js'
import { runPersonalModel } from '../src/personal-models.js'
import { queueTopicCuration, topicIndexWanted } from '../src/topic-curator-queue.js'
import { TopicCuratorWorker } from '../src/topic-curator-worker.js'
import { ChatWorker } from '../src/chat-worker.js'
import { expireRelationshipMemories, fitRelationshipContext, relationshipReminder } from '../src/assistant-relationship-memory.js'
import { topicReference } from '../src/topic-context.js'
import { correctTopic } from '../src/assistant-topics.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
const result = (value: unknown): ModelResult => ({ text: JSON.stringify(value), failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 })
async function fixture(enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'acceptcat-topic-curator-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const master = join(root, 'synthetic.key'); writeFileSync(master, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(root, 'db.sqlite'), BLOB_ROOT: join(root, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4173', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: master })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true); cleanup.push(() => db.close()); migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', [{ memberId: 'member_A', username: 'synthetic-a', password: 'SyntheticPassword123!' }])
  const service = new ChatService(serviceFor(db, 'member_A', config).c, config)
  const call = (name: RouteName, body: unknown = null, id?: string, key = randomUUID(), query: Record<string, unknown> = {}) => transaction(db, () => service.run(name as never, routes[name].request.parse({ body, params: id ? { id } : {}, query, headers: routes[name].method === 'GET' ? {} : { 'Idempotency-Key': key } }) as never)) as { data: any }
  if (enabled) transaction(db, () => runPersonalModel(db, service.c.actor, 'createPersonalModel', { body: { name: 'Synthetic model', provider: 'deepseek', model: 'synthetic-model', enabled: true, apiKey: 'SYNTHETIC_API_KEY' }, params: {}, query: {}, headers: { 'Idempotency-Key': randomUUID() } } as never, config))
  const { agent, conversation } = call('personalConversation', {}).data
  const topic = call('createAssistantTopic', { assistantId: agent.id, title: '初始话题', summary: '初始摘要', context: '原来的背景' }).data
  const message = (text: string, origin: 'human' | 'model', turnId: string | null = null) => service.message(conversation.id, {
    senderContactId: origin === 'human' ? service.human().id : agent.id, origin, text, mentions: [], resources: [], actionIds: [], turnId,
  })
  const queue = (text = '上一轮合成问题') => {
    const turnId = `turn_${randomUUID()}`
    const input = message(text, 'human', turnId)
    const output = message('上一轮合成回复', 'model')
    const document = JSON.stringify({ agentContactId: agent.id, inputMessageId: input.id, outputMessageId: output.id })
    db.prepare("INSERT INTO chat_turns(id,conversation_id,owner_id,root_id,status,fence,request_json,document) VALUES(?,?,?,?,'succeeded',0,'{}',?)").run(turnId, conversation.id, 'member_A', turnId, document)
    queueTopicCuration(db, 'member_A', agent.id, conversation.id, turnId)
    return turnId
  }
  const job = (turnId: string) => db.prepare('SELECT status,result_json,failure FROM assistant_topic_curator_jobs WHERE turn_id=?').get(turnId) as { status: string; result_json: string | null; failure: string | null }
  const current = () => db.prepare('SELECT version,title,summary,title_status,state FROM assistant_topics WHERE id=?').get(topic.id) as { version: number; title: string; summary: string; title_status: string; state: string }
  const readTopic = () => call('assistantTopic', null, topic.id, undefined, { view: 'entries' }).data
  return { db, config, service, agent, conversation, topic, queue, job, current, readTopic, call, message }
}

const threadSubject = '离子凝胶的对照实验'
const threadQuote = `我的${threadSubject}还没有做，之后想和你讨论。`
const noteSubject = '拉曼光谱外审'
const noteQuote = `上周的${noteSubject}第一次通过，指导老师指出我整理的图表解释很清楚。`
const sendDaily = async (f: Awaited<ReturnType<typeof fixture>>, text: string, observe?: (input: Record<string, any>) => void) => {
  const sent = f.call('agentChatMessage', { text }, f.conversation.id).data
  const worker = new ChatWorker(f.db, f.config, async input => { observe?.(JSON.parse(input.prompt)); return { ...result({}), text: '收到，我们可以接着讨论。' } })
  expect(await worker.tick()).toBe(true)
  expect(f.call('chatTurn', null, sent.turn.id).data.status).toBe('succeeded')
  return sent
}

function enableLearning(f: Awaited<ReturnType<typeof fixture>>) {
  const settings = f.call('assistantProactiveSettings').data
  f.call('updateAssistantProactiveSettings', { expectedVersion: settings.version, mode: settings.mode, learnFromChat: true })
}

it('drops an in-flight topic split when the owner deletes its input topic', { timeout: 30000 }, async () => {
  const f = await fixture()
  const turnId = f.queue('合成待整理记录 DELETED_TOPIC_CANARY')
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => {
    transaction(f.db, () => correctTopic(f.service, f.topic.id, { action: 'delete_topic', expectedVersion: 1 }))
    return result({ action: 'new_topic', title: '试图重新整理', summary: 'DELETED_TOPIC_CANARY' })
  })
  expect(await worker.tick()).toBe(true)
  expect(JSON.parse(f.job(turnId).result_json!)).toMatchObject({ action: 'stale' })
  expect(topicReference(f.service, f.agent.id, 'personal', { includeIndex: true })).toBeUndefined()
  expect(f.db.prepare('SELECT id FROM assistant_topics WHERE assistant_id=?').all(f.agent.id)).toEqual([{ id: f.topic.id }])
})

it('puts a long-memory proposal into the owner confirmation queue with original message provenance', { timeout: 30000 }, async () => {
  const f = await fixture()
  const turnId = f.queue('请记住光谱图统一用共同基线。')
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async request => {
    const input = JSON.parse(request.prompt)
    return result({ action: 'no_change', reason: 'no_increment', longMemoryCandidate: {
      kind: 'knowledge', title: '光谱图基线', text: '光谱图使用共同基线。', sourceMessageId: input.currentUserMessageIds[0],
    } })
  })
  expect(await worker.tick()).toBe(true)
  expect(f.job(turnId).status).toBe('succeeded')
  const candidate = f.db.prepare('SELECT kind,state,title,sources FROM assistant_long_memory_current').get()
  expect(candidate).toMatchObject({ kind: 'knowledge', state: 'candidate', title: '光谱图基线' })
  expect(JSON.parse(String(candidate?.sources))).toEqual([{ kind: 'message', conversationId: f.conversation.id, messageId: expect.any(String) }])
})

it('keeps alternatives and replacement reasons through topic lookups, legacy edits and resumption', { timeout: 30000 }, async () => {
  const f = await fixture()
  const legacy = (id: string) => f.call('assistantTopic', null, id).data
  const decisions = (id: string) => f.call('assistantTopic', null, id, undefined, { view: 'decisions' }).data
  const run = async (text: string, output: (prompt: any) => unknown) => {
    const turn = f.queue(text)
    expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => result(output(JSON.parse(input.prompt)))).tick()).toBe(true)
    expect(f.job(turn).status, JSON.stringify(f.job(turn))).toBe('succeeded')
  }
  const update = (prompt: any, body: unknown) => ({ action: 'update_topic', topicId: f.topic.id, baseVersion: prompt.currentTopic.version, body })
  await run('论文确定准备投 ACL。', prompt => update(prompt, { add: [{ section: 'decision', text: '准备投 ACL', sourceMessageId: prompt.currentUserMessageIds[0] }] }))
  await run('也在考虑 EMNLP 这个备选。', prompt => update(prompt, { add: [{ section: 'decision', text: '改投 EMNLP', decisionOption: 'considering', sourceMessageId: prompt.currentUserMessageIds[0] }] }))
  const original = legacy(f.topic.id)
  expect(original.body.decisions).toEqual([{ text: '准备投 ACL', status: 'confirmed' }])
  expect(f.readTopic().entries).toHaveLength(1)
  f.call('updateAssistantTopic', { expectedVersion: original.version, body: { ...original.body, context: '补充背景' } }, f.topic.id)
  expect(decisions(f.topic.id).entries).toEqual(expect.arrayContaining([expect.objectContaining({ decisionOption: 'considering', text: '改投 EMNLP' })]))
  expect(topicReference(f.service, f.agent.id, 'personal')?.topic).toMatchObject({ decisions: ['准备投 ACL'], decisionHistory: [{ status: 'considering' }] })

  await run('第二篇论文单独讨论核对抽样参数。', () => ({ action: 'new_topic', title: '第二篇论文', summary: '核对抽样参数' }))
  await run('顺便查一下原来准备投 ACL 那篇的参数。', () => ({ action: 'no_change', reason: 'no_increment' }))
  expect(f.current().state).toBe('paused')
  const reason = 'ACL 的时间来不及完成对照实验'
  let reasonId = ''
  await run(`回到第一篇论文，确定改投 EMNLP，因为${reason}。`, prompt => {
    const first = prompt.pausedTopics.find((topic: { id: string }) => topic.id === f.topic.id)
    reasonId = prompt.currentUserMessageIds[0]
    return { action: 'update_topic', topicId: first.id, baseVersion: first.version, body: {
      add: [{ section: 'decision', text: '改投 EMNLP', sourceMessageId: reasonId }],
      retire: [{ id: 'd1', resolution: 'superseded', reason, sourceMessageId: reasonId }, { id: 'd2', resolution: 'superseded' }],
    } }
  })
  expect(f.current().state).toBe('active')
  expect(legacy(f.topic.id).body.decisions).toEqual([{ text: '准备投 ACL', status: 'superseded' }, { text: '改投 EMNLP', status: 'confirmed' }])
  expect(decisions(f.topic.id).entries.find((entry: { text: string }) => entry.text === '准备投 ACL')).toMatchObject({
    resolutionEvidence: { reason, messageId: reasonId },
  })
  const review = () => topicReference(f.service, f.agent.id, 'personal', { conversationId: f.conversation.id, sequence: 999, query: '之前为什么放弃 ACL？' })
  expect(review()?.topic?.decisionHistory).toEqual(expect.arrayContaining([expect.objectContaining({ reason, status: 'superseded' })]))
  f.db.prepare('INSERT INTO chat_message_retractions VALUES (?,?,?)').run(reasonId, f.service.c.actor.id, new Date().toISOString())
  expect(JSON.stringify(review() ?? {})).not.toContain(reason)
  expect(JSON.stringify(decisions(f.topic.id))).not.toContain(reason)
})

it('learns only the owner’s sourced statement from a page turn and honors the learning setting', { timeout: 30000 }, async () => {
  const f = await fixture()
  const pageContext = { label: '论文', evidence: [{ label: '合成摘录', text: 'PAGE_EVIDENCE_CANARY' }] }
  const pageReply = 'PAGE_REPLY_CANARY'
  const pageWorker = new ChatWorker(f.db, f.config, async () => ({ ...result({}), text: pageReply }))
  const sendPage = async (text: string) => {
    const sent = f.call('agentChatMessage', { text, pageContext }, f.conversation.id).data
    expect(await pageWorker.tick()).toBe(true)
    expect(f.call('chatTurn', null, sent.turn.id).data.status).toBe('succeeded')
    return sent
  }

  const subject = '相位对照第二张图'
  const quote = `${subject}先别上组会，因为样本量才 4 例。`
  const sent = await sendPage(quote)
  const remember = { kind: 'research_decision', messageId: sent.message.id, subject, quote }
  const reply = f.call('chatTurn', null, sent.turn.id).data.outputMessageId
  expect(f.job(sent.turn.id).status).toBe('queued')
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const prompt = JSON.parse(input.prompt)
    expect(prompt.messages).toEqual([{ id: sent.message.id, role: 'user', text: quote }])
    expect(prompt.relationship.sourceMessageIds).toEqual([sent.message.id])
    expect(prompt).not.toHaveProperty('outreach')
    expect(input.prompt).not.toMatch(/PAGE_(EVIDENCE|REPLY)_CANARY/)
    return result({ action: 'new_topic', title: '试图保存页面内容', summary: 'PAGE_EVIDENCE_CANARY',
      body: { add: [{ section: 'decision', text: 'PAGE_EVIDENCE_CANARY', sourceMessageId: reply }] }, relationship: { remember: [
      { kind: 'experience', messageId: reply, subject: 'PAGE_REPLY', quote: pageReply },
      remember,
    ] } })
  }).tick()).toBe(true)
  expect(f.current()).toMatchObject({ version: 1, state: 'active' })
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ subject, text: quote, source: { messageId: sent.message.id } }])

  const pending = await sendPage(threadQuote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => {
    const policy = f.call('assistantProactiveSettings').data
    f.call('updateAssistantProactiveSettings', { expectedVersion: policy.version, mode: policy.mode, learnFromChat: false })
    return result({ action: 'no_change', relationship: { remember: [{ kind: 'open_thread', messageId: pending.message.id, subject: threadSubject, quote: threadQuote }] } })
  }).tick()).toBe(true)
  const whileDisabled = await sendPage(noteQuote)
  expect(f.job(whileDisabled.turn.id)).toBeUndefined()

  await sendDaily(f, `${subject}当时为什么没上组会？`, prompt => {
    expect(prompt.relationshipMemories).toMatchObject([{ kind: 'research_decision', subject, text: quote }])
    expect(prompt.messages.flat()).toContain(pageReply)
  })
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(input.prompt).not.toMatch(/PAGE_(EVIDENCE|REPLY)_CANARY|相位对照第二张图先别上组会/)
    expect(JSON.parse(input.prompt)).not.toHaveProperty('relationship')
    return result({ action: 'no_change' })
  }).tick()).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ subject, text: quote }])
  expect(f.call('assistantRelationshipMemories').data).toHaveLength(1)
})

it('learns sourced episodes through ordinary private turns and recalls only relevant entries', { timeout: 30000 }, async () => {
  const f = await fixture()
  const defaultPolicy = f.call('assistantProactiveSettings').data
  expect(defaultPolicy.learnFromChat).toBe(true)
  f.call('updateAssistantProactiveSettings', { expectedVersion: defaultPolicy.version, mode: defaultPolicy.mode, learnFromChat: false })
  // Matching old and current messages is insufficient without the owner's policy.
  const before = await sendDaily(f, threadQuote)
  enableLearning(f)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const model = JSON.parse(input.prompt)
    expect(model.relationship).toBeUndefined()
    return result({ action: 'no_change', relationship: { remember: [{ kind: 'open_thread', messageId: before.message.id, subject: threadSubject, quote: threadQuote }] } })
  }).tick()).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toEqual([])
  const episode = await sendDaily(f, noteQuote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const model = JSON.parse(input.prompt)
    expect(model.relationship.sourceMessageIds).toEqual([episode.message.id])
    return result({ action: 'no_change', relationship: { remember: [
      { kind: 'open_thread', messageId: before.message.id, subject: threadSubject, quote: threadQuote },
      { kind: 'experience', messageId: episode.message.id, subject: noteSubject, quote: noteQuote },
    ] } })
  }).tick()).toBe(true)
  const opened = await sendDaily(f, threadQuote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'no_change', relationship: { remember: [
    { kind: 'open_thread', messageId: opened.message.id, subject: threadSubject, quote: threadQuote },
    { kind: 'experience', messageId: opened.message.id, subject: '合成假消息', quote: '合成的虚假实验数据' },
  ] } })).tick()).toBe(true)

  // A separate account session/device reads the same owner-scoped server records.
  const sameOwner = new ChatService(serviceFor(f.db, 'member_A', f.config).c, f.config)
  await provisionTestAccounts(f.db, 'test', [{ memberId: 'member_B', username: 'synthetic-b', password: 'SyntheticPassword123!' }])
  const otherOwner = new ChatService(serviceFor(f.db, 'member_B', f.config).c, f.config)
  const listReq = routes.assistantRelationshipMemories.request.parse({ params: {}, body: null, headers: {}, query: {} })
  const owned = sameOwner.run('assistantRelationshipMemories', listReq) as { data: { id: string; kind: string }[] }
  expect(owned.data).toMatchObject([
    { kind: 'open_thread', subject: threadSubject, status: 'active', source: { conversationId: f.conversation.id, messageId: opened.message.id } },
    { kind: 'experience', subject: noteSubject, text: noteQuote, source: { messageId: episode.message.id } },
  ])
  expect(otherOwner.run('assistantRelationshipMemories', listReq)).toMatchObject({ data: [] })
  const update = routes.updateAssistantRelationshipMemory.request.parse({ params: { id: owned.data[0]!.id }, body: { operation: 'forget', expectedVersion: 1 }, headers: { 'Idempotency-Key': randomUUID() }, query: {} })
  expect(() => otherOwner.run('updateAssistantRelationshipMemory', update)).toThrow('NOT_FOUND')
  const recall = await sendDaily(f, `${threadSubject}可以怎么安排？`, prompt => {
    expect(prompt.relationshipMemories).toEqual([expect.objectContaining({ subject: threadSubject, sourceMessageId: opened.message.id })])
  })
  await sendDaily(f, '帮我翻译词语 ethernet。', prompt => expect(prompt.relationshipMemories).toBeUndefined())
  expect(f.job(recall.turn.id).status).toBe('queued')
  expect(relationshipReminder(f.service, f.conversation, f.agent.id, Date.now(), () => false)).toMatchObject({ subject: threadSubject, sourceMessageId: opened.message.id })
})

it('keeps grounded personal facts after transient expiry and exposes corrections only to the owner', { timeout: 30000 }, async () => {
  const f = await fixture()
  const subject = '光谱成像'
  const quote = `我的长期研究方向是${subject}，我负责组里的成像设备维护。`
  const fact = await sendDaily(f, quote)
  const curate = (kind: 'personal_fact' | 'experience', messageId: string, subject: string, quote: string) =>
    new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({
      action: 'no_change', relationship: { remember: [{ kind, messageId, subject, quote }] },
    })).tick()
  expect(await curate('personal_fact', fact.message.id, subject, quote)).toBe(true)
  const quoted = `导师说：“我的长期研究方向是遥感勘测。”`
  const example = await sendDaily(f, quoted)
  expect(await curate('personal_fact', example.message.id, '遥感勘测', '我的长期研究方向是遥感勘测。')).toBe(true)
  const temporary = '我负责今天的会议签到。'
  const singleTask = await sendDaily(f, temporary)
  expect(await curate('personal_fact', singleTask.message.id, '会议签到', temporary)).toBe(true)
  const episode = await sendDaily(f, noteQuote)
  expect(await curate('experience', episode.message.id, noteSubject, noteQuote)).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ kind: 'experience', subject: noteSubject }])
  const list = () => f.call('assistantRelationshipMemories', null, undefined, undefined, { memoryKinds: 'all' }).data
  expect(list()).toMatchObject([
    { kind: 'experience', subject: noteSubject },
    { kind: 'personal_fact', subject, text: quote, expiresAt: null, source: { messageId: fact.message.id } },
  ])

  expireRelationshipMemories(f.db, Date.now() + 121 * 86400_000)
  const [memory] = list()
  expect(list()).toHaveLength(1)
  expect(f.call('assistantRelationshipMemories').data).toHaveLength(0)
  await provisionTestAccounts(f.db, 'test', [{ memberId: 'member_B', username: 'synthetic-b', password: 'SyntheticPassword123!' }])
  const other = new ChatService(serviceFor(f.db, 'member_B', f.config).c, f.config)
  expect(other.run('assistantRelationshipMemories', routes.assistantRelationshipMemories.request.parse({
    params: {}, body: null, headers: {}, query: { memoryKinds: 'all' },
  }))).toMatchObject({ data: [] })
  const corrected = '我长期研究显微成像。'
  f.call('updateAssistantRelationshipMemory', { operation: 'edit', expectedVersion: memory.version, subject: '显微成像', text: corrected }, memory.id)
  await sendDaily(f, '你记得我研究什么吗？', prompt => {
    expect(prompt.relationshipMemories).toMatchObject([{ kind: 'personal_fact', text: corrected }])
    expect(JSON.stringify(prompt)).not.toContain(quote)
  })
  f.call('updateAssistantRelationshipMemory', { operation: 'forget', expectedVersion: memory.version + 1 }, memory.id)
  expect(list()).toEqual([])
  await sendDaily(f, '你记得我研究什么吗？', prompt => {
    expect(prompt.relationshipMemories).toBeUndefined()
    expect(JSON.stringify(prompt)).not.toContain(corrected)
  })
})

it('drops an in-flight episode if the owner changes learning policy', { timeout: 30000 }, async () => {
  const f = await fixture(); enableLearning(f)
  const episode = await sendDaily(f, noteQuote)
  const curator = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(JSON.parse(input.prompt).relationship.sourceMessageIds).toEqual([episode.message.id])
    const policy = f.call('assistantProactiveSettings').data
    f.call('updateAssistantProactiveSettings', { expectedVersion: policy.version, mode: policy.mode, learnFromChat: false })
    f.call('updateAssistantProactiveSettings', { expectedVersion: policy.version + 1, mode: policy.mode, learnFromChat: true })
    return result({ action: 'no_change', relationship: { remember: [{ kind: 'experience', messageId: episode.message.id, subject: noteSubject, quote: noteQuote }] } })
  })
  expect(await curator.tick()).toBe(true)
  expect(JSON.parse(f.job(episode.turn.id).result_json!)).toMatchObject({ action: 'stale' })
  expect(f.call('assistantRelationshipMemories').data).toEqual([])
})

it('rechecks correction, forgetting, and dependent topic summaries before reuse', { timeout: 30000 }, async () => {
  const f = await fixture(); enableLearning(f)
  const first = await sendDaily(f, threadQuote)
  const curator = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({
    action: 'update_topic', topicId: f.topic.id, baseVersion: 1, title: threadSubject, summary: threadQuote,
    body: { add: [{ section: 'open_question', text: threadQuote }] }, relationship: { remember: [{ kind: 'open_thread', messageId: first.message.id, subject: threadSubject, quote: threadQuote }] },
  }))
  expect(await curator.tick()).toBe(true)
  const memory = f.call('assistantRelationshipMemories').data[0]
  expect(memory).toMatchObject({ subject: threadSubject, text: threadQuote, version: 1 })
  const editKey = randomUUID()
  const edit = { operation: 'edit', expectedVersion: 1, subject: threadSubject, text: `关于${threadSubject}，安排改在下个月。` }
  expect(f.call('updateAssistantRelationshipMemory', edit, memory.id, editKey).data).toMatchObject({ status: 'active', version: 2 })
  expect(() => f.call('updateAssistantRelationshipMemory', { operation: 'forget', expectedVersion: 1 }, memory.id)).toThrow('VERSION_CONFLICT')
  expect(relationshipReminder(f.service, f.conversation, f.agent.id, Date.now(), () => false)).toBeUndefined()
  const pending = f.call('agentChatMessage', { text: `说一下${threadSubject}。` }, f.conversation.id).data
  const forget = { operation: 'forget', expectedVersion: 2 }
  const worker = new ChatWorker(f.db, f.config, async input => {
    const prompt = JSON.parse(input.prompt)
    expect(input.prompt).not.toContain(threadQuote)
    expect(prompt.currentTopic).toBeUndefined()
    expect(prompt.relationshipMemories).toMatchObject([{ text: edit.text }])
    expect(f.call('updateAssistantRelationshipMemory', forget, memory.id).data).toMatchObject({ status: 'forgotten', version: 3 })
    return { ...result({}), text: 'This model response is stale.' }
  })
  expect(await worker.tick()).toBe(true)
  expect(f.call('chatTurn', null, pending.turn.id).data).toMatchObject({ status: 'cancelled', outputMessageId: null })
  expect(f.call('assistantRelationshipMemories').data).toEqual([])
  expect(f.call('updateAssistantRelationshipMemory', edit, memory.id, editKey).data).toMatchObject({ status: 'forgotten', version: 3 })
  expect(f.db.prepare('SELECT subject,text FROM assistant_relationship_memories WHERE id=?').get(memory.id)).toEqual({ subject: null, text: null })
  expect(f.service.projectedMessage(first.message.id).text).toBe(threadQuote)
  await sendDaily(f, `还记得${threadSubject}吗？`, prompt => {
    expect(prompt.relationshipMemories).toBeUndefined()
    expect(prompt.currentTopic).toBeUndefined()
    expect(JSON.stringify(prompt)).not.toContain(threadQuote)
  })
  expect(await curator.tick()).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toEqual([])
})

it('resolves only explicit owner updates, keeps closure, and erases withdrawn memory contents', { timeout: 30000 }, async () => {
  const f = await fixture(); enableLearning(f)
  const first = await sendDaily(f, threadQuote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'no_change', relationship: { remember: [{ kind: 'open_thread', messageId: first.message.id, subject: threadSubject, quote: threadQuote }] } })).tick()).toBe(true)
  const [memory] = f.call('assistantRelationshipMemories').data
  const complete = `${threadSubject}已经完成，结果等我自己核对。`
  const updated = await sendDaily(f, complete)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ id: memory.id, status: 'resolved', version: 2 }])
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(JSON.parse(input.prompt).relationship.openThreads).toEqual([])
    return result({ action: 'no_change', relationship: { resolve: [{ id: memory.id, messageId: updated.message.id, quote: complete }] } })
  }).tick()).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ id: memory.id, status: 'resolved', version: 2 }])
  expect(relationshipReminder(f.service, f.conversation, f.agent.id, Date.now(), () => false)).toBeUndefined()
  const episode = await sendDaily(f, noteQuote)
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'no_change', relationship: { remember: [{ kind: 'experience', messageId: episode.message.id, subject: noteSubject, quote: noteQuote }] } })).tick()).toBe(true)
  transaction(f.db, () => f.service.run('withdrawChatMessage', { params: { id: f.conversation.id, messageId: episode.message.id }, body: { expectedVersion: 1 }, query: {}, headers: { 'Idempotency-Key': randomUUID() } }))
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ id: memory.id }])
  expect(await new TopicCuratorWorker(f.db, f.config, () => Date.now() + 15 * 86400_000).tick()).toBe(false)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ id: memory.id, status: 'resolved', expiresAt: null }])
  expect(f.db.prepare('SELECT status,subject,text FROM assistant_relationship_memories ORDER BY status').all()).toEqual([
    { status: 'forgotten', subject: null, text: null }, { status: 'resolved', subject: threadSubject, text: threadQuote },
  ])
})

const figureSubject = '相位对照第二张图'
const figureDecision = `${figureSubject}先别上组会，样本量才 4 例。`
const benchSubject = '恒温槽标定'
const benchDecision = `${benchSubject}先暂停，因为温度读数的误差太大。`

async function curateDecision(f: Awaited<ReturnType<typeof fixture>>, subject: string, quote: string, text = quote) {
  const sent = await sendDaily(f, text)
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'no_change', relationship: {
    remember: [{ kind: 'research_decision', messageId: sent.message.id, subject, quote }],
  } }))
  expect(await worker.tick()).toBe(true)
  return sent.message.id as string
}

it('recalls the attributable reason weeks later after unrelated messages fill the budget, including after closure', { timeout: 30000 }, async () => {
  const f = await fixture()
  const source = await curateDecision(f, figureSubject, figureDecision)
  await curateDecision(f, benchSubject, benchDecision)
  // The model can propose a recall, but only exact owner decisions with an
  // attributable reason qualify. A quoted adviser, question, or unspoken
  // rationale must never be stored as the owner's decision.
  await curateDecision(f, '第一张图', '第一张图先别上组会，样本量不够。', '导师说第一张图先别上组会，样本量不够。')
  await curateDecision(f, '第三张图', '第三张图先别上组会，样本量也不够。', '第三张图先别上组会。')
  await curateDecision(f, '第四张图', '第四张图先别上组会，样本量也不够。', '如果第四张图先别上组会，样本量也不够。')
  await curateDecision(f, '第五张图', '第五张图可能先不带去，样本量也不够。')
  expect(f.call('assistantRelationshipMemories').data).toHaveLength(2)

  for (let n = 0; n < 85; n++) f.message(`无关记录 ${n}：${'公开词典举例，不涉及任何科研内容。'.repeat(12)}`, 'human')
  const question = '上回汇报为什么没展示第二幅结果？'
  const remembered = { kind: 'research_decision', subject: figureSubject, text: figureDecision, sourceMessageId: source }
  const threeWeeksLater = Date.now() + 21 * 86400_000
  const recalled = await sendDaily(f, question, prompt => {
    expect(prompt.earlierMessagesOmitted).toBe(true)
    expect(prompt.relationshipMemories).toEqual([expect.objectContaining({ ...remembered, status: 'active' })])
  })
  expect(JSON.parse(String(f.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(recalled.turn.id)!.request_json)).relationshipMemorySources).toHaveLength(1)

  const closed = await sendDaily(f, `${figureSubject}这件事已经处理完了，不用再跟进。`)
  const memory = f.call('assistantRelationshipMemories').data.find((value: { subject: string }) => value.subject === figureSubject)
  expect(memory).toMatchObject({ kind: 'open_thread', status: 'resolved', text: figureDecision, source: { messageId: source } })
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'no_change' })).tick()).toBe(true)
  expect(f.job(closed.turn.id).status).toBe('queued')

  expireRelationshipMemories(f.db, threeWeeksLater)
  const context = () => fitRelationshipContext(f.service, f.agent.id, question, 'system', '{}', 16000, threeWeeksLater)
  expect(JSON.parse(context()!.prompt).relationshipMemories).toEqual([expect.objectContaining({ ...remembered, status: 'resolved' })])
  f.call('updateAssistantRelationshipMemory', { operation: 'forget', expectedVersion: memory.version }, memory.id)
  expect(context()).toBeUndefined()
})

it('closes only the presentation referenced by an adjacent proactive message', { timeout: 30000 }, async () => {
  const f = await fixture()
  const figure = await curateDecision(f, figureSubject, figureDecision)
  const bench = await curateDecision(f, benchSubject, benchDecision)
  const delivery = (source: string, suffix: string, at = Date.now()) => {
    const notice = f.service.message(f.conversation.id, { senderContactId: f.agent.id, origin: 'service', text: '刚刚的事有新进展吗？',
      mentions: [], resources: [], actionIds: [], turnId: null })
    f.db.prepare('INSERT INTO assistant_proactive_deliveries VALUES (?,?,?,?,?,?)')
      .run('member_A', `research-decision:${suffix}`, `2026-11-${suffix}`, new Date(at).toISOString(), source, notice.id)
  }
  const statuses = () => Object.fromEntries(f.call('assistantRelationshipMemories').data.map(({ subject, status }: { subject: string; status: string }) => [subject, status]))
  delivery(figure, '21', Date.now() - 7 * 60 * 60_000)
  await sendDaily(f, '组会讲完了')
  delivery(figure, '22')
  await sendDaily(f, '还没讲完，等讲完再说。')
  delivery(figure, '23')
  f.message('先聊件别的事。', 'human')
  await sendDaily(f, '组会讲完了')
  delivery(bench, '24')
  await sendDaily(f, '讲完啦')
  expect(statuses()).toEqual({ [figureSubject]: 'active', [benchSubject]: 'active' })
  delivery(figure, '25')
  await sendDaily(f, '我已经汇报完了，老师让我再补对照。')
  expect(statuses()).toEqual({ [figureSubject]: 'resolved', [benchSubject]: 'active' })
})

it('retains the original rationale without reopening it when completion precedes curation', { timeout: 30000 }, async () => {
  const f = await fixture()
  const first = await sendDaily(f, figureDecision)
  const curator = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(JSON.parse(input.prompt).outreach.sourceMessageIds).toEqual([first.message.id])
    await sendDaily(f, `${figureSubject}已经处理完了。`)
    return result({ action: 'no_change', relationship: { remember: [{ kind: 'research_decision', messageId: first.message.id,
      subject: figureSubject, quote: figureDecision }] }, outreach: { purpose: 'ask', messageId: first.message.id,
      quote: figureDecision, detail: figureSubject, text: `你对${figureSubject}有新的打算吗？` } })
  })
  expect(await curator.tick()).toBe(true)
  expect(f.call('assistantRelationshipMemories').data).toMatchObject([{ subject: figureSubject, status: 'resolved', text: figureDecision }])
  expect(f.db.prepare('SELECT count(*) AS count FROM assistant_outreach_drafts').get()?.count).toBe(0)
})

it('applies an update_topic patch and consumes one job', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  f.message('后续问题不能写进上一轮话题', 'human')
  let prompt = ''
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    prompt = input.prompt
    expect(JSON.parse(input.prompt).currentTopic.id).toBe(f.topic.id)
    expect(JSON.parse(input.prompt).messages.map((message: { text: string }) => message.text)).toEqual(['上一轮合成问题', '上一轮合成回复'])
    return result({ action: 'update_topic', topicId: f.topic.id, baseVersion: 1, title: '新标题', summary: '新摘要', body: { add: [{ section: 'next', text: '下一步' }, { section: 'constraint', text: '约束' }] } })
  })
  expect(await worker.tick()).toBe(true)
  expect(f.job(turnId)).toMatchObject({ status: 'succeeded' })
  expect(JSON.parse(f.job(turnId).result_json!)).toMatchObject({ action: 'update_topic', version: 2, modelSource: 'personal' })
  expect(f.current()).toMatchObject({ version: 2, title: '新标题', summary: '新摘要', title_status: 'provisional' })
  expect(f.readTopic().context).toBe('原来的背景')
  expect(prompt).toContain('上一轮合成回复')
})

it('keeps the topic chosen by the owner while curation is in flight', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => {
    f.call('closeAssistantTopic', { expectedVersion: 1 }, f.topic.id)
    f.call('createAssistantTopic', { assistantId: f.agent.id, title: '我选择的话题', summary: '保留这次选择' })
    return result({ action: 'new_topic', title: '过期模型结果', summary: '不应覆盖手动选择' })
  })
  expect(await worker.tick()).toBe(true)
  expect(JSON.parse(f.job(turnId).result_json!)).toMatchObject({ action: 'stale' })
  expect(f.db.prepare("SELECT title FROM assistant_topics WHERE state='active'").get()?.title).toBe('我选择的话题')
})

it('drops a stale patch and keeps the newer topic', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({ action: 'update_topic', topicId: f.topic.id, baseVersion: 0, summary: '过期摘要', body: { add: [{ section: 'next', text: '过期' }] } }))
  expect(await worker.tick()).toBe(true)
  expect(f.job(turnId)).toMatchObject({ status: 'succeeded' })
  expect(JSON.parse(f.job(turnId).result_json!)).toMatchObject({ action: 'stale' })
  expect(f.current()).toMatchObject({ version: 1, summary: '初始摘要' })
})

it('drops a topic update when its source is withdrawn while the model is running', { timeout: 30000 }, async () => {
  const f = await fixture()
  const sent = await sendDaily(f, '接下来我会核对对照组汇总表。')
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const { currentTopic, currentUserMessageIds } = JSON.parse(input.prompt)
    expect(currentUserMessageIds).toEqual([sent.message.id])
    transaction(f.db, () => f.service.run('withdrawChatMessage', {
      params: { id: f.conversation.id, messageId: sent.message.id }, body: { expectedVersion: 1 },
      query: {}, headers: { 'Idempotency-Key': randomUUID() },
    }))
    return result({ action: 'update_topic', topicId: currentTopic.id, baseVersion: currentTopic.version,
      body: { add: [{ section: 'next', text: '核对对照组汇总表', sourceMessageId: sent.message.id }] } })
  })
  expect(await worker.tick()).toBe(true)
  expect(JSON.parse(f.job(sent.turn.id).result_json!)).toMatchObject({ action: 'stale' })
  expect(f.current().version).toBe(1)
  expect(f.readTopic().entries).toEqual([])
})

it('drops curator patches when an individual entry loses its source and keeps the remaining short IDs stable', { timeout: 30000 }, async () => {
  const f = await fixture()
  const source = f.message('原始合成消息', 'human')
  const withdrawn = 'WITHDRAWN_TOPIC_ENTRY'
  const retained = 'READABLE_TOPIC_ENTRY'
  const saved = f.call('updateAssistantTopic', { expectedVersion: 1, add: [
    { section: 'next', text: withdrawn, sourceMessageId: source.id },
    { section: 'next', text: retained },
  ] }, f.topic.id).data
  const run = async (call: ModelCall) => {
    const turnId = f.queue()
    expect(await new TopicCuratorWorker(f.db, f.config, Date.now, call).tick()).toBe(true)
    return f.job(turnId)
  }
  const lost = await run(async input => {
    const { currentTopic } = JSON.parse(input.prompt)
    expect(currentTopic.entries).toEqual([
      { id: 'n1', section: 'next', text: withdrawn },
      { id: 'n2', section: 'next', text: retained },
    ])
    transaction(f.db, () => f.service.run('withdrawChatMessage', {
      params: { id: f.conversation.id, messageId: source.id }, body: { expectedVersion: 1 },
      query: {}, headers: { 'Idempotency-Key': randomUUID() },
    }))
    return result({ action: 'update_topic', topicId: f.topic.id, baseVersion: saved.version,
      body: { retire: [{ id: 'n2', resolution: 'done' }] } })
  })
  expect(JSON.parse(lost.result_json!)).toMatchObject({ action: 'stale' })
  expect(f.current().version).toBe(saved.version)

  const guess = await run(async input => {
    expect(JSON.parse(input.prompt).currentTopic.entries).toEqual([{ id: 'n2', section: 'next', text: retained }])
    expect(input.prompt).not.toContain(withdrawn)
    return result({ action: 'update_topic', topicId: f.topic.id, baseVersion: saved.version,
      body: { replace: [{ id: 'n1', text: 'UNAUTHORIZED_EDIT' }] } })
  })
  expect(guess).toMatchObject({ status: 'failed', failure: 'CURATOR_APPLY_FAILED' })
  expect(f.current().version).toBe(saved.version)

  const valid = await run(async input => {
    expect(JSON.parse(input.prompt).currentTopic.entries).toEqual([{ id: 'n2', section: 'next', text: retained }])
    return result({ action: 'update_topic', topicId: f.topic.id, baseVersion: saved.version,
      body: { retire: [{ id: 'n2', resolution: 'done' }] } })
  })
  expect(JSON.parse(valid.result_json!)).toMatchObject({ action: 'update_topic', version: saved.version + 1 })
  expect(f.readTopic().entries).toEqual([expect.objectContaining({ text: retained, status: 'resolved' })])
  expect(f.db.prepare('SELECT text,status FROM assistant_topic_entries WHERE source_id=?').get(source.id))
    .toMatchObject({ text: withdrawn, status: 'active' })
})

it('keeps cross-topic derived text usable until its original entry source is withdrawn', async () => {
  const f = await fixture()
  f.config.constitutionRules = true
  const source = f.message('合成决定来源', 'human')
  const hiddenSource = f.message('另一条已撤回的合成来源', 'human')
  const marker = 'CROSS_TOPIC_ENTRY_CANARY'
  const independent = '仍有效的独立记录'
  const excluded = 'EXCLUDED_TOPIC_ENTRY_CANARY'
  f.call('updateAssistantTopic', { expectedVersion: 1, add: [
    { section: 'decision', text: marker, sourceMessageId: source.id },
    { section: 'next', text: independent },
    { section: 'constraint', text: excluded, sourceMessageId: hiddenSource.id },
  ] }, f.topic.id)
  const withdraw = (id: string) => transaction(f.db, () => f.service.run('withdrawChatMessage', {
    params: { id: f.conversation.id, messageId: id }, body: { expectedVersion: 1 },
    query: {}, headers: { 'Idempotency-Key': randomUUID() },
  }))
  withdraw(hiddenSource.id)
  // Source messages are older than the curator's dialogue window; the marker
  // is available only through the original topic entry.
  for (let i = 0; i < 12; i++) f.message('合成过渡消息 ' + i, 'human')
  const first = f.queue('开始讨论一个子话题')
  const split = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const prompt = JSON.parse(input.prompt)
    expect(prompt.currentTopic.entries).toContainEqual(expect.objectContaining({ text: marker }))
    expect(input.prompt).not.toContain(excluded)
    expect(prompt.messages.map((message: { id: string }) => message.id)).not.toContain(source.id)
    expect(JSON.stringify(prompt.messages)).not.toContain(marker)
    return result({ action: 'new_topic', title: '派生话题', summary: marker,
      body: { context: marker, add: [{ section: 'decision', text: marker }] } })
  })
  expect(await split.tick()).toBe(true)
  const derived = JSON.parse(f.job(first).result_json!)
  expect(derived).toMatchObject({ action: 'new_topic', version: 1 })
  expect(f.db.prepare('SELECT 1 FROM assistant_topic_memory_sources WHERE topic_id=? AND message_id=?')
    .get(derived.topicId, hiddenSource.id)).toBeUndefined()
  const detail = (id: string) => f.call('assistantTopic', null, id, undefined, { view: 'entries' }).data
  const history = (id: string) => f.call('assistantTopicHistory', null, id, undefined, { view: 'entries' }).data
  const index = () => f.call('assistantTopics', null, undefined, undefined, { assistantId: f.agent.id }).data
  expect(JSON.stringify(detail(derived.topicId))).toContain(marker)
  expect(JSON.stringify(history(derived.topicId))).toContain(marker)
  expect(JSON.stringify(index())).toContain(marker)
  const continued = await sendDaily(f, '接下来继续讨论这个子话题。', prompt => {
    expect(JSON.stringify(prompt)).toContain(marker)
  })

  // Transfer the first derived topic again, without a direct source-bearing
  // entry in that topic. Its inherited topic-level source must survive.
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(JSON.parse(input.prompt).currentTopic.summary).toBe(marker)
    return result({ action: 'new_topic', title: '进一步派生', summary: marker,
      body: { context: marker, add: [{ section: 'next', text: marker }] } })
  }).tick()).toBe(true)
  const transitive = JSON.parse(f.job(continued.turn.id).result_json!)
  expect(transitive).toMatchObject({ action: 'new_topic', version: 1 })
  expect(JSON.stringify(detail(transitive.topicId))).toContain(marker)

  withdraw(source.id)
  expect(f.readTopic().entries).toEqual([expect.objectContaining({ text: independent })])
  for (const id of [derived.topicId, transitive.topicId]) {
    expect(JSON.stringify(detail(id))).not.toContain(marker)
    expect(JSON.stringify(history(id))).not.toContain(marker)
  }
  expect(JSON.stringify(index())).not.toContain(marker)
  expect(JSON.stringify(topicReference(f.service, f.agent.id, 'personal', { includeIndex: true }))).not.toContain(marker)
  await sendDaily(f, '继续讨论现在可用的记录。', prompt => {
    expect(JSON.stringify(prompt)).not.toContain(marker)
  })
})

it('tracks entry sources when the curator rewrites topic text using the existing assertions', async () => {
  const f = await fixture()
  const source = f.message('合成来源', 'human')
  const marker = 'REWRITTEN_TOPIC_ENTRY_CANARY'
  const saved = f.call('updateAssistantTopic', { expectedVersion: 1,
    add: [{ section: 'decision', text: marker, sourceMessageId: source.id }] }, f.topic.id).data
  for (let i = 0; i < 12; i++) f.message('合成过渡消息 ' + i, 'human')
  const turnId = f.queue('整理这次讨论的摘要')
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const prompt = JSON.parse(input.prompt)
    expect(prompt.currentTopic.entries).toContainEqual(expect.objectContaining({ text: marker }))
    expect(prompt.messages.map((message: { id: string }) => message.id)).not.toContain(source.id)
    return result({ action: 'update_topic', topicId: f.topic.id, baseVersion: saved.version,
      summary: marker, body: { context: marker, retire: [{ id: 'd1', resolution: 'superseded' }] } })
  }).tick()).toBe(true)
  expect(JSON.parse(f.job(turnId).result_json!)).toMatchObject({ action: 'update_topic', version: saved.version + 1 })
  expect(f.readTopic()).toMatchObject({ summary: marker, context: marker })
  transaction(f.db, () => f.service.run('withdrawChatMessage', {
    params: { id: f.conversation.id, messageId: source.id }, body: { expectedVersion: 1 },
    query: {}, headers: { 'Idempotency-Key': randomUUID() },
  }))
  expect(JSON.stringify(f.readTopic())).not.toContain(marker)
  expect(JSON.stringify(f.call('assistantTopicHistory', null, f.topic.id, undefined, { view: 'entries' }).data)).not.toContain(marker)
})

it('fails invalid model output and unavailable models without touching the topic', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async () => ({ text: 'not json', failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 })).tick()).toBe(true)
  expect(f.job(turnId).failure).toBe('INVALID_MODEL_OUTPUT')
  expect(JSON.parse(f.job(turnId).result_json!)).toEqual({ modelSource: 'personal' })
  expect(f.current()).toMatchObject({ version: 1, summary: '初始摘要' })
  const g = await fixture(false), otherTurn = g.queue()
  expect(await new TopicCuratorWorker(g.db, g.config).tick()).toBe(true)
  expect(g.job(otherTurn)).toMatchObject({ failure: 'MODEL_UNAVAILABLE', result_json: null })
})

it('shapes over-long output instead of rejecting the patch', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({
    action: 'update_topic', topicId: f.topic.id, baseVersion: 1,
    title: 't'.repeat(70), summary: 's'.repeat(320),
    body: { context: 'c'.repeat(1200), add: Array.from({ length: 6 }, (_, index) => ({ section: 'decision' as const, text: `${index}`.padEnd(320, 'd') })) },
  }))
  expect(await worker.tick()).toBe(true)
  expect(f.job(turnId)).toMatchObject({ status: 'succeeded' })
  const saved = f.readTopic()
  expect(saved.title.length).toBe(60)
  expect(saved.summary.length).toBe(300)
  expect(saved.context.length).toBe(400)
  expect(saved.entries.filter((entry: { section: string }) => entry.section === 'decision').length).toBe(3)
  expect(JSON.parse(f.job(turnId).result_json!).shaped.trimmed).toBeGreaterThan(0)
})

it('records an over-cap body and passes the split signal to the next turn', { timeout: 30000 }, async () => {
  const f = await fixture(), first = f.queue()
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({
    action: 'update_topic', topicId: f.topic.id, baseVersion: 1,
    body: { context: '背'.repeat(400), add: Array.from({ length: 3 }, (_, index) => ({ section: 'decision' as const, text: `${index}`.padEnd(300, '约') })) },
  }))
  expect(await worker.tick()).toBe(true)
  expect(f.job(first)).toMatchObject({ status: 'failed', failure: 'PAYLOAD_TOO_LARGE' })
  expect(JSON.parse(f.job(first).result_json!).action).toBe('over_limit')
  expect(f.current()).toMatchObject({ version: 1 })
  const second = f.queue()
  let prompt = ''
  const next = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    prompt = input.prompt
    return result({ action: 'no_change', reason: 'no_increment' })
  })
  expect(await next.tick()).toBe(true)
  expect(JSON.parse(prompt).previousFailure).toBe('over_limit')
  expect(f.job(second)).toMatchObject({ status: 'succeeded' })
})

it('rolls back the active topic and its history when a new topic is too large', { timeout: 30000 }, async () => {
  const f = await fixture(), turnId = f.queue()
  const before = f.call('assistantTopicHistory', null, f.topic.id).data
  const worker = new TopicCuratorWorker(f.db, f.config, Date.now, async () => result({
    action: 'new_topic', title: '另一个话题', summary: '新的话题摘要',
    body: { context: '背'.repeat(400), add: Array.from({ length: 3 }, (_, index) => ({ section: 'decision' as const, text: `${index}`.padEnd(300, '约') })) },
  }))
  expect(await worker.tick()).toBe(true)
  const job = f.job(turnId)
  expect(job).toMatchObject({ status: 'failed', failure: 'PAYLOAD_TOO_LARGE' })
  const failure = JSON.parse(job.result_json!)
  expect(failure.action).toBe('over_limit')
  expect(failure.bytes).toBeGreaterThan(4000)
  expect(f.call('assistantTopicHistory', null, f.topic.id).data).toEqual(before)
  expect(f.db.prepare('SELECT id,state FROM assistant_topics').all()).toEqual([{ id: f.topic.id, state: 'active' }])
})

it('asks for the topic index only after a no-change curation', { timeout: 30000 }, async () => {
  const f = await fixture()
  const settle = (turnId: string, action: string) => f.db.prepare("UPDATE assistant_topic_curator_jobs SET status='succeeded',result_json=? WHERE turn_id=?").run(JSON.stringify({ action }), turnId)
  const first = f.queue()
  settle(first, 'update_topic')
  expect(topicIndexWanted(f.db, f.conversation.id)).toBe(false)
  const second = f.queue()
  settle(second, 'no_change')
  expect(topicIndexWanted(f.db, f.conversation.id)).toBe(true)
  f.queue()
  expect(topicIndexWanted(f.db, f.conversation.id)).toBe(true)
})

it('applies verb patches and rejects sources outside the current user messages', { timeout: 30000 }, async () => {
  const f = await fixture()
  const first = f.queue()
  expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const prompt = JSON.parse(input.prompt)
    const source = prompt.messages.find((message: { role: string }) => message.role === 'user').id
    return result({
      action: 'update_topic', topicId: prompt.currentTopic.id, baseVersion: prompt.currentTopic.version,
      body: { context: '新的背景', add: [{ section: 'decision', text: '用多重插补', sourceMessageId: source }] },
    })
  }).tick()).toBe(true)
  expect(f.job(first).status).toBe('succeeded')
  const saved = f.readTopic()
  expect(saved.context).toBe('新的背景')
  expect(saved.entries).toContainEqual(expect.objectContaining({ section: 'decision', text: '用多重插补', status: 'active' }))

  for (const source of ['historical', 'assistant', 'fabricated'] as const) {
    const turn = f.queue()
    expect(await new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
      const { currentTopic, currentUserMessageIds, messages } = JSON.parse(input.prompt)
      const historical = messages.find((message: { id: string; role: string }) => message.role === 'user' && !currentUserMessageIds.includes(message.id))
      const assistant = messages.at(-1)
      expect(assistant.role).toBe('assistant')
      const invalid = { historical: historical.id, assistant: assistant.id, fabricated: 'msg_missing' }
      return result({
        action: 'update_topic', topicId: currentTopic.id, baseVersion: currentTopic.version,
        body: { add: [{ section: 'decision', text: '不合格的来源', sourceMessageId: invalid[source] }] },
      })
    }).tick()).toBe(true)
    expect(f.job(turn)).toMatchObject({ status: 'failed', failure: 'INVALID_MODEL_OUTPUT' })
  }
  expect(f.current().version).toBe(2)
})

it('lets the model retire a previously added entry using its current section ordinal', { timeout: 30000 }, async () => {
  const f = await fixture()
  const doneText = '核对对照组汇总表', nextText = '复看缺失值说明', decision = '使用第二版汇总表'
  const firstText = `决定${decision}，接下来我会${doneText}和${nextText}。`
  const first = f.queue(firstText)
  const add = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const { currentTopic, currentUserMessageIds, messages } = JSON.parse(input.prompt)
    expect(currentTopic).toEqual({ id: f.topic.id, version: 1, title: '初始话题', summary: '初始摘要', context: '原来的背景', entries: [] })
    const [id] = currentUserMessageIds
    expect(messages).toContainEqual({ id, role: 'user', text: firstText })
    return result({ action: 'update_topic', topicId: currentTopic.id, baseVersion: currentTopic.version, body: { add: [
      { section: 'next', text: doneText, sourceMessageId: id },
      { section: 'next', text: nextText, sourceMessageId: id },
      { section: 'decision', text: decision, sourceMessageId: id },
    ] } })
  })
  expect(await add.tick()).toBe(true)
  expect(JSON.parse(f.job(first).result_json!)).toMatchObject({ action: 'update_topic', version: 2 })
  const added = f.readTopic().entries.find((entry: { text: string }) => entry.text === doneText)

  const secondText = `我已经${doneText}了。`
  const second = f.queue(secondText)
  const retire = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    const { currentTopic, currentUserMessageIds, messages } = JSON.parse(input.prompt)
    expect(currentTopic.entries).toEqual([
      { id: 'd1', section: 'decision', text: decision },
      { id: 'n1', section: 'next', text: doneText },
      { id: 'n2', section: 'next', text: nextText },
    ])
    const sent = messages.find((message: { text: string }) => message.text === secondText)
    expect(sent.role).toBe('user')
    expect(currentUserMessageIds).toEqual([sent.id])
    const target = currentTopic.entries.find((entry: { text: string }) => entry.text === doneText)
    return result({ action: 'update_topic', topicId: currentTopic.id, baseVersion: currentTopic.version,
      body: { retire: [{ id: target.id, resolution: 'done' }] } })
  })
  expect(await retire.tick()).toBe(true)
  expect(JSON.parse(f.job(second).result_json!)).toMatchObject({ action: 'update_topic', version: 3 })
  expect(f.readTopic().entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: added.id, text: doneText, status: 'resolved', resolution: 'done' }),
    expect.objectContaining({ text: nextText, status: 'active' }),
  ]))

  const third = f.queue(`仍然决定${decision}。`)
  const repeat = new TopicCuratorWorker(f.db, f.config, Date.now, async input => {
    expect(JSON.parse(input.prompt).currentTopic).toMatchObject({ version: 3, entries: [
      { id: 'd1', section: 'decision', text: decision },
      { id: 'n1', section: 'next', text: nextText },
    ] })
    return result({ action: 'no_change', reason: 'duplicate' })
  })
  expect(await repeat.tick()).toBe(true)
  expect(JSON.parse(f.job(third).result_json!)).toMatchObject({ action: 'no_change', reason: 'duplicate' })
  expect(f.current().version).toBe(3)
})
