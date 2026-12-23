import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { ChatWorker } from '../src/chat-worker.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase } from '../src/database.js'
import { parts } from '../src/personal-time.js'
import { createServer } from '../src/server.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const zone = 'Asia/Shanghai'

function atLocalDate(offset: number, utcHour = 15, minute = 58) {
  const local = parts(Date.now(), zone)
  return new Date(Date.UTC(local.year, local.month - 1, local.day + offset, utcHour, minute)).toISOString()
}

async function topicFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-continuation-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const key = join(dir, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(dir, 'test.sqlite'),
    BLOB_ROOT: join(dir, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4317', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key })
  mkdirSync(config.blobRoot)
  let db = openDatabase(config.databasePath, true)
  migrate(db)
  let app = createServer(config), url = await app.listen({ host: '127.0.0.1', port: 0 })
  cleanup.push(async () => { await app.close(); db.close() })
  let cookie = '', csrf = ''
  const call = async (name: RouteName, body: unknown = null, params: Record<string, string> = {}, key: string = randomUUID()) => {
    const route = routes[name]
    const res = await fetch(url + route.path.replace(/\{(\w+)\}/g, (_, id: string) => params[id]!), {
      method: route.method, headers: { origin: config.origin, 'content-type': 'application/json',
        'idempotency-key': key, cookie, 'x-csrf-token': csrf },
      ...(route.method === 'GET' ? {} : { body: JSON.stringify(body) }),
    })
    const result = await res.json()
    expect(res.status, JSON.stringify(result)).toBeLessThan(300)
    if (name === 'login') cookie = res.headers.get('set-cookie')!.split(';')[0]!
    return result.data
  }
  const credentials = { username: 'resume_' + randomUUID().slice(0, 8), password: '12345678' }
  await call('register', { ...credentials, displayName: '合成会话负责人' })
  await call('login', credentials)
  csrf = (await call('session')).csrfToken
  await call('createPersonalModel', { name: 'Synthetic continuation model', provider: 'deepseek', model: 'deepseek-flash',
    enabled: true, apiKey: 'synthetic-continuation-only' })
  const own = await call('personalConversation', {})
  const send = (text: string, replyToMessageId?: string, key?: string) => call('agentChatMessage', { text, continuous: true,
    ...(replyToMessageId ? { replyToMessageId } : {}) }, { id: own.conversation.id }, key)
  const topic = async (title: string, date: string) => {
    const created = await call('createAssistantTopic', { assistantId: own.agent.id, title, summary: '合成方案讨论', add: [
      { section: 'decision', text: '采用盲法标注，因为要隔离预期偏差。' },
      { section: 'constraint', text: '保留原始对照。' },
      { section: 'next', text: '先起草双人标注流程。' },
      { section: 'open_question', text: '冲突标签是否请第三人复核？' },
    ] })
    db.prepare("UPDATE assistant_topics SET state='paused',created_at=?,updated_at=?,last_active_at=? WHERE id=?").run(date, date, date, created.id)
    return created.id as string
  }
  const restart = async () => {
    await app.close()
    db.close()
    db = openDatabase(config.databasePath, true)
    app = createServer(config)
    url = await app.listen({ host: '127.0.0.1', port: 0 })
    await call('login', credentials)
    csrf = (await call('session')).csrfToken
  }
  return { get db() { return db }, config, call, send, topic, restart }
}

it('asks once and resumes the selected paused topic after a server and SQLite restart', { timeout: 30000 }, async () => {
  const s = await topicFixture()
  const chosen = await s.topic('盲法标注方案', atLocalDate(-1))
  await s.topic('显微镜校正流程', atLocalDate(-1, 14))
  // UTC date is still the previous day, but the owner's calendar already advanced.
  await s.topic('今天讨论的温度曲线', atLocalDate(-1, 16, 2))
  const request = await s.send('昨天那个接着往下做吧')
  const prompt = await s.call('chatMessageDetails', null, { id: request.turn.conversationId, messageId: request.turn.outputMessageId })
  expect(prompt.message.text).toContain('你指的是哪一项')
  expect(prompt.message.text).toContain('盲法标注方案')
  expect(prompt.message.text).toContain('显微镜校正流程')
  expect(prompt.message.text).not.toContain('温度曲线')
  await s.restart()
  const key = randomUUID()
  const selected = await s.send('盲法标注方案', request.turn.outputMessageId, key)
  expect(selected.turn.status).toBe('queued')
  expect((await s.send('盲法标注方案', request.turn.outputMessageId, key)).turn.id).toBe(selected.turn.id)
  const tick = new ChatWorker(s.db, s.config, async input => {
    const context = JSON.parse(input.prompt)
    expect(context).toMatchObject({
      currentRequest: '盲法标注方案', continuationRequest: '昨天那个接着往下做吧',
      currentTopic: { id: chosen, decisions: ['采用盲法标注，因为要隔离预期偏差。'],
        constraints: ['保留原始对照。'], next: ['先起草双人标注流程。'], openQuestions: ['冲突标签是否请第三人复核？'] },
    })
    return projectModelResult(JSON.stringify({ answer: '先用匿名编号分发同一批样本，由两人独立标注。冲突标签暂列清单，等你确认复核方式。' }))
  })
  expect(await tick.tick()).toBe(true)
  const turn = await s.call('chatTurn', null, { id: selected.turn.id })
  expect(turn).toMatchObject({ status: 'succeeded', outputMessageId: expect.any(String) })
  const result = await s.call('chatMessageDetails', null, { id: selected.turn.conversationId, messageId: turn.outputMessageId })
  expect(result.message.text).toContain('两人独立标注')
  expect(s.db.prepare('SELECT state FROM assistant_topics WHERE id=?').get(chosen)?.state).toBe('paused')
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()?.n).toBe(0)
})

it('does not substitute an unrelated topic or use one closed after selection', { timeout: 30000 }, async () => {
  const s = await topicFixture()
  const chosen = await s.topic('旧样本索引', atLocalDate(-1))
  const named = await s.send('继续昨天的「未登记的样本清单」')
  expect(named.turn.status).toBe('succeeded')
  const missing = await s.call('chatMessageDetails', null, { id: named.turn.conversationId, messageId: named.turn.outputMessageId })
  expect(missing.message.text).toContain('没找到')
  expect(missing.message.text).not.toContain('旧样本索引')
  const selected = await s.send('继续昨天的「旧样本索引」')
  expect(selected.turn.status).toBe('queued')
  s.db.prepare("UPDATE assistant_topics SET state='closed',version=version+1 WHERE id=?").run(chosen)
  const forbiddenCall = new ChatWorker(s.db, s.config, async () => { throw new Error('Revoked topic reached the model') })
  expect(await forbiddenCall.tick()).toBe(false)
  expect(await s.call('chatTurn', null, { id: selected.turn.id })).toMatchObject({ status: 'cancelled', failure: 'INPUT_CHANGED' })
})

it('keeps a casual quoted follow-up in normal chat and rejects action output from the topic worker', { timeout: 30000 }, async () => {
  const s = await topicFixture()
  await s.topic('对照设计讨论', atLocalDate(-1))
  const first = await s.send('聊聊假设和结论的区别。')
  const ordinary = () => new ChatWorker(s.db, s.config, async () => projectModelResult('假设提出待验证的解释，结论根据证据得出。'),
    undefined, () => Date.now() + 30_000)
  expect(await ordinary().tick()).toBe(true)
  const firstTurn = await s.call('chatTurn', null, { id: first.turn.id })
  const followup = await s.send('请继续解释', firstTurn.outputMessageId)
  expect(followup.turn.status).toBe('queued')
  expect(await ordinary().tick()).toBe(true)
  const topic = await s.send('接着做昨天的「对照设计讨论」')
  const proposedAction = new ChatWorker(s.db, s.config, async input => {
    expect(JSON.parse(input.prompt)).not.toHaveProperty('continuationRequest')
    return projectModelResult(JSON.stringify({ kind: 'project', title: '不应建立的任务' }))
  })
  expect(await proposedAction.tick()).toBe(true)
  const turn = await s.call('chatTurn', null, { id: topic.turn.id })
  expect(turn).toMatchObject({ status: 'failed', failure: 'INVALID_MODEL_OUTPUT', outputMessageId: null })
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()?.n).toBe(0)
})

it('requeues a prior authorized project commitment and keeps unrelated chat away from the project', { timeout: 30000 }, async () => {
  const s = await setupAssistantProject()
  const { project } = await s.create()
  const yesterday = atLocalDate(-1)
  s.db.prepare("UPDATE assistant_projects SET status='blocked',created_at=?,updated_at=? WHERE id=?").run(yesterday, yesterday, project.id)
  s.db.prepare("UPDATE assistant_project_commitments SET status='blocked',failure='MODEL_UNAVAILABLE' WHERE project_id=?").run(project.id)
  for (const text of ['你觉得昨天那个还有必要继续做吗？', '昨天那个先别继续改', '昨天那个不用停止提醒', '假设有人说「昨天那个继续做」']) {
    await s.send(text)
    await s.tick(async () => projectModelResult('这条消息留在讨论中。'))
    expect(s.db.prepare("SELECT count(*) n FROM assistant_project_events WHERE project_id=? AND kind='owner_decision'").get(project.id)?.n).toBe(0)
  }
  const result = await s.send('昨天那个继续做')
  expect(result.turn.assistantReceipt).toMatchObject({ kind: 'work_task', taskId: project.workTaskId })
  const event = s.db.prepare("SELECT document FROM assistant_project_events WHERE project_id=? AND kind='owner_decision'").get(project.id)
  expect(JSON.parse(String(event?.document))).toMatchObject({ messageId: result.message.id, mode: 'retry' })
  expect(s.db.prepare("SELECT count(*) n FROM assistant_projects").get()?.n).toBe(1)
  s.advance()
  expect(await s.projectTick()).toBe(true)
  const running = await s.send('继续「合成研究方案核对」')
  expect(running.turn).toMatchObject({ status: 'succeeded', assistantReceipt: { taskId: project.workTaskId } })
  expect(s.db.prepare("SELECT count(*) n FROM assistant_project_events WHERE project_id=? AND kind='owner_decision'").get(project.id)?.n).toBe(1)
  let scope = ''
  await s.tick(async input => { scope = input.prompt; return projectModelResult('已有方案与说明有一处差异，原始依据待确认。') })
  expect(scope).toContain('解释为什么将方法A改为方法B')
})

it('keeps a missing-input blocker open through unrelated chat and applies only a fresh scoped answer', { timeout: 30000 }, async () => {
  const s = await setupAssistantProject()
  const { project } = await s.create()
  const yesterday = atLocalDate(-1)
  s.db.prepare("UPDATE assistant_projects SET status='blocked',created_at=?,updated_at=? WHERE id=?").run(yesterday, yesterday, project.id)
  s.db.prepare("UPDATE assistant_project_commitments SET status='blocked',failure='OWNER_DECISION' WHERE project_id=?").run(project.id)
  const request = await s.send('昨天那个接着做')
  expect(request.turn).toMatchObject({ status: 'succeeded', assistantReceipt: { taskId: project.workTaskId } })
  await s.send('今天吃什么？')
  await s.tick(async () => projectModelResult('可以先看看你喜欢什么。'))
  const countDecisions = () => s.db.prepare("SELECT count(*) n FROM assistant_project_events WHERE project_id=? AND kind='owner_decision'").get(project.id)?.n
  expect(countDecisions()).toBe(0)
  const answer = await s.call('agentChatMessage', { text: '确认采用方法B，样本共有40例。', replyToMessageId: request.turn.outputMessageId }, { id: s.own.conversation.id })
  expect(answer.status, JSON.stringify(answer.value)).toBe(201)
  expect(countDecisions()).toBe(1)
  expect(s.db.prepare("SELECT count(*) n FROM assistant_projects").get()?.n).toBe(1)
})

it.each(['continue', 'stop'] as const)('requires an explicit owner selection before a semantic %s request affects prior work', { timeout: 30000 }, async intent => {
  const s = await setupAssistantProject()
  const { project } = await s.create()
  if (intent === 'continue') {
    s.db.prepare("UPDATE assistant_projects SET status='blocked' WHERE id=?").run(project.id)
    s.db.prepare("UPDATE assistant_project_commitments SET status='blocked',failure='MODEL_UNAVAILABLE' WHERE project_id=?").run(project.id)
  }
  const text = intent === 'continue' ? '把先前搁置的方案重新摆上日程。' : '把旧方案的定期播报收起来吧。'
  const request = await s.send(text)
  const eventKind = intent === 'continue' ? 'owner_decision' : 'tracking_stopped'
  const decisions = () => s.db.prepare('SELECT document FROM assistant_project_events WHERE project_id=? AND kind=?').all(project.id, eventKind)
  expect(request.turn.status).toBe('queued')
  const worker = new ChatWorker(s.db, s.config, async () => { throw new Error('Clarification should be generated from actual work options') },
    undefined, () => Date.now() + 30_000, undefined, async input => {
      const candidates = JSON.parse(input.prompt).continuationCandidates
      expect(candidates).toContainEqual(expect.objectContaining({id:`project:${project.id}`,title:'合成研究方案核对'}))
      return projectModelResult(JSON.stringify({ kind: intent, query: '旧安排', evidence: text, continuationIds:[`project:${project.id}`] }))
    })
  await worker.tick()
  const turn = (await s.call('chatTurn', null, { id: request.turn.id })).value.data
  expect(turn.status).toBe('succeeded')
  const detail = (await s.call('chatMessageDetails', null, { id: turn.conversationId, messageId: turn.outputMessageId })).value.data
  expect(detail.message.text).toContain('合成研究方案核对')
  expect(decisions()).toHaveLength(0)
  const selected = await s.call('agentChatMessage', { text: '1', replyToMessageId: turn.outputMessageId }, { id: turn.conversationId })
  expect(selected.status, JSON.stringify(selected.value)).toBe(201)
  expect(decisions()).toHaveLength(1)
  expect(JSON.parse(String(decisions()[0]!.document))).toMatchObject({ authorizationMessageId: request.message.id })
})

it('routes a reply to a stored work record before selecting a continuation and requires a definite choice', {timeout:30000}, async()=>{
  const s=await setupAssistantProject({'X-AcceptCat-File-Delegation':'files-v1','X-AcceptCat-Owner-File-Routing':'semantic-v1'})
  const {source,project}=await s.create()
  s.db.prepare("UPDATE assistant_projects SET status='blocked' WHERE id=?").run(project.id)
  s.db.prepare("UPDATE assistant_project_commitments SET status='blocked',failure='MODEL_UNAVAILABLE' WHERE project_id=?").run(project.id)
  const original=(await s.call('chatTurn',null,{id:source.turn.id})).value.data
  const request='这个项目继续做。'
  const sent=(await s.call('agentChatMessage',{text:request,replyToMessageId:original.outputMessageId},{id:s.own.conversation.id})).value.data
  expect(sent.turn.status).toBe('queued')
  const decisions=()=>s.db.prepare("SELECT count(*) n FROM assistant_project_events WHERE project_id=? AND kind='owner_decision'").get(project.id)?.n
  expect(decisions()).toBe(0)
  await new ChatWorker(s.db,s.config,async()=>{throw new Error('Expected bounded choice first')},undefined,Date.now,undefined,async input=>{
    expect(JSON.parse(input.prompt).continuationCandidates).toContainEqual(expect.objectContaining({id:`project:${project.id}`,replyTarget:true}))
    return projectModelResult(JSON.stringify({kind:'continue',continuationIds:[`project:${project.id}`],evidence:request}))
  }).tick()
  const choice=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(choice.status).toBe('succeeded')
  expect(decisions()).toBe(0)
  await s.call('agentChatMessage',{text:'还在考虑合成研究方案核对',replyToMessageId:choice.outputMessageId},{id:s.own.conversation.id})
  expect(decisions()).toBe(0)
  const selected=await s.call('agentChatMessage',{text:'1',replyToMessageId:choice.outputMessageId},{id:s.own.conversation.id})
  expect(selected.status).toBe(201)
  expect(decisions()).toBe(1)
})
