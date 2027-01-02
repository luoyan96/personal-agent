import { afterEach, expect, it, vi } from 'vitest'
import { assistantProgressEvidenceRef, loadAssistantProgressContext, type AssistantProgressContext } from '../src/assistant-progress-context.js'
import { cancelProgressContinuations, progressContinuationReplySubject, progressEvents, saveProgressDeferred, saveProgressWait,
  settleProgressEvents } from '../src/assistant-progress-events.js'
import { AssistantProgressWorker } from '../src/assistant-progress-worker.js'
import { ChatWorker } from '../src/chat-worker.js'
import { readableDialogueMessage } from '../src/dialogue-context.js'
import type { ModelCall } from '../src/execution-worker.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

const minute = 60_000
const iso = (at: number) => new Date(at).toISOString()

afterEach(() => vi.useRealTimers())

async function setup() {
  const f = await setupAssistantProject()
  const member = f.s.c.actor.id, conversation = f.own.conversation.id, assistant = f.own.agent.id
  const preferences = await f.call('assistantProgressPreferences')
  expect((await f.call('saveAssistantProgressPreferences', { expectedVersion: preferences.value.data.version,
    enabled: true, timeZone: 'UTC', quietHours: null })).status).toBe(200)
  const read = (at: number) => loadAssistantProgressContext(f.s, conversation, assistant, at)
  const schedule = () => f.db.prepare('SELECT * FROM assistant_progress_reviews WHERE member_id=?').get(member)!
  const defer = (next: number) => f.db.prepare('UPDATE assistant_progress_reviews SET next_at=? WHERE member_id=?').run(next, member)
  return { ...f, member, conversation, assistant, read, schedule, defer }
}

it('wakes a scoped review from an upstream delivery, dependency release, and changed problem, then deduplicates a replay', async () => {
  const f = await setup()
  const at = Date.now(), future = at + 60 * minute
  const lab = f.s.c.actor.labId
  f.db.prepare("INSERT INTO plans VALUES ('synthetic-plan',?,?,1,'{}')").run(lab, f.member)
  const insert = f.db.prepare(`INSERT INTO tasks (id,lab_id,plan_id,item_id,initiator_id,lead_id,reviewer_id,status,claimable,version,created_at,document,summary_document)
    VALUES (?,?,'synthetic-plan',?,?,NULL,?,'ready',0,1,?,'{}','{}')`)
  insert.run('upstream', lab, 'upstream', f.member, f.member, iso(at))
  insert.run('dependent', lab, 'dependent', f.member, f.member, iso(at))
  f.db.prepare("INSERT INTO task_access VALUES ('dependent',?,'full')").run(f.member)
  f.db.exec("INSERT INTO task_dependencies VALUES ('dependent','upstream',NULL)")
  const initial: AssistantProgressContext = { now: iso(at), fingerprint: 'one', evidence: [
    { ref: 'upstream', kind: 'team_task', title: 'Upstream dataset', status: 'in_progress', updatedAt: iso(at) },
    { ref: 'dependent', kind: 'team_task', title: 'Downstream review', status: 'blocked', dependencyBlocked: true, updatedAt: iso(at) },
    { ref: 'issue', kind: 'memory', status: 'open_thread', text: 'Check calibration uncertainty', updatedAt: iso(at) },
  ] }
  settleProgressEvents(f.s, f.conversation, progressEvents(f.s, initial, f.conversation, at), at)
  f.defer(future)
  const wake = f.schedule().wake_version
  f.db.exec("INSERT INTO deliverables VALUES ('synthetic-delivery','upstream',1,1,'{}')")
  expect(f.schedule()).toMatchObject({ next_at: 0, wake_version: Number(wake) + 1 })
  f.defer(future)
  f.db.exec("DELETE FROM task_dependencies WHERE task_id='dependent' AND upstream_id='upstream'")
  expect(f.schedule().next_at).toBe(0)
  const source = f.s.message(f.conversation, { origin: 'human', senderContactId: f.s.human().id,
    text: 'Calibration uncertainty is still open', mentions: [], resources: [], actionIds: [], turnId: null })
  f.defer(future)
  f.db.prepare(`INSERT INTO assistant_relationship_memories (id,owner_id,assistant_id,conversation_id,message_id,kind,
    subject,text,status,version,created_at,updated_at) VALUES ('issue',?,?,?,?,'open_thread','Calibration','Check calibration uncertainty','active',1,?,?)`)
    .run(f.member, f.assistant, f.conversation, source.id, iso(at), iso(at))
  expect(f.schedule().next_at).toBe(0)
  f.defer(future)
  f.db.exec("UPDATE assistant_relationship_memories SET text='Check calibration against the new baseline',version=2 WHERE id='issue'")
  expect(f.schedule().next_at).toBe(0)

  const changed: AssistantProgressContext = { ...initial, evidence: [
    { ...initial.evidence[0]!, taskDelivery: { revision: 1, status: 'submitted', updatedAt: iso(at) } },
    { ...initial.evidence[1]!, status: 'ready', dependencyBlocked: false },
    { ...initial.evidence[2]!, text: 'Check calibration against the new baseline' },
  ] }
  const events = progressEvents(f.s, changed, f.conversation, at)
  expect(events.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'delivery', evidenceRef: 'upstream' }),
    expect.objectContaining({ kind: 'dependency_clear', evidenceRef: 'dependent' }),
    expect.objectContaining({ kind: 'issue_change', evidenceRef: 'issue' }),
  ]))
  settleProgressEvents(f.s, f.conversation, events, at)
  expect(progressEvents(f.s, changed, f.conversation, at).changes).toEqual([])
})

it.each(['before resume', 'after resume', 'after resume with access revoked'])(
  'evaluates an upstream-only acceptance %s using current permission and its actual time', async scenario => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let now = Date.now()
    const advance = () => { now += minute; vi.setSystemTime(now) }
    const f = await setup()
    const call = async (...args: Parameters<typeof f.call>) => {
      const response = await f.call(...args)
      expect(response.status, JSON.stringify(response.value)).toBeLessThan(300)
      return response.value.data
    }
    const labId = 'synthetic_followup_lab'
    f.db.prepare('INSERT INTO labs VALUES (?,?)').run(labId, 'Follow-up test lab')
    f.db.prepare("INSERT INTO lab_memberships(lab_id,member_id,status,joined_at) VALUES (?,?,'active',?)")
      .run(labId, f.member, iso(now))
    f.db.prepare(`INSERT INTO member_lab_contexts(member_id,lab_id) VALUES (?,?)
      ON CONFLICT(member_id) DO UPDATE SET lab_id=excluded.lab_id`).run(f.member, labId)
    const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
    const create = async (title: string) => {
      const plan = await call('createPlan', { labId, goal: title, proposedItems: [{ id: 'one', title,
        goal: title, deliverable: 'Synthetic comparison', acceptanceCriteria: 'Include all rows',
        allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }], unresolvedQuestions: [] })
      return (await call('confirmPlan', { expectedVersion: plan.version }, { id: plan.id })).taskIds[0] as string
    }
    const upstream = await create('Synthetic baseline'), downstream = await create('Synthetic comparison')
    const project = await call('createTeamTaskNode', { kind: 'project', title: 'Synthetic project', parentId: null }, { id: labId })
    await call('placeTeamTask', { taskId: downstream, parentId: project.id }, { id: labId })
    const { task } = await call('task', null, { id: downstream })
    await call('proposeChange', { expectedVersion: task.version, scope: 'Compare the baseline', goal: task.goal,
      acceptanceCriteria: task.acceptanceCriteria, schedule, proposedLeadId: task.leadId, reason: 'Compare accepted baseline',
      dependencies: [{ taskId: upstream, kind: 'accepted_deliverable', phase: 'before_start', requiredRevision: null }] }, { id: downstream })
    const started = await call('start', { expectedVersion: 1 }, { id: upstream })
    const submitted = await call('submit', { expectedVersion: started.version, summary: 'Synthetic baseline completed',
      artifactRefs: [], sources: [] }, { id: upstream })
    const accept = () => call('review', { expectedVersion: submitted.version, expectedTaskVersion: started.version + 1,
      revision: submitted.revision, decision: 'accepted', comment: '' }, { id: submitted.id })
    const target = assistantProgressEvidenceRef(f.member, 'team_task', downstream)
    const model = vi.fn<ModelCall>(async () => projectModelResult('{"kind":"silence"}'))
    const worker = new AssistantProgressWorker(f.db, f.config, () => now, model)
    advance()
    expect(await worker.tick()).toBe(true)
    expect(JSON.parse(model.mock.calls[0]![0].prompt).evidence)
      .toContainEqual(expect.objectContaining({ ref: target, dependencyBlocked: true }))
    const setReduced = (reduced: boolean, expectedVersion: number) =>
      call('saveAssistantProgressScope', { reduced, expectedVersion }, { kind: 'project', id: project.id })
    await setReduced(true, 0)
    advance()
    if (scenario === 'before resume') await accept()
    advance()
    await setReduced(false, 1)
    const resumedAt = now
    advance()
    if (scenario !== 'before resume') await accept()
    if (scenario === 'after resume with access revoked')
      f.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id=?").run(upstream, f.member)
    expect(Date.parse(f.read(now).evidence.find(item => item.ref === target)!.updatedAt)).toBeLessThan(resumedAt)
    expect(await worker.tick()).toBe(true)
    if (scenario === 'after resume') {
      expect(model).toHaveBeenCalledTimes(2)
      const { review } = JSON.parse(model.mock.calls[1]![0].prompt)
      expect(review.availableRefs).toContain(target)
      expect(review.changes).toContainEqual({ kind: 'dependency_clear', evidenceRef: target, occurredAt: iso(now) })
    } else expect(model).toHaveBeenCalledTimes(1)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_progress_deliveries').get()?.n).toBe(0)
  },
)

it('persists a wait for the owner to confirm a prerequisite across worker restarts and ignores attached material', async () => {
  const f = await setup()
  let now = Date.now() + minute
  const title = '等校内登记确认后核对样本清单'
  expect((await f.call('createPersonalTodo', { title })).status).toBe(201)
  const model = vi.fn<ModelCall>(async input => {
    const { evidence, review } = JSON.parse(input.prompt)
    const target = evidence.find((item: { title?: string }) => item.title === title)
    if (!review.waits.length) return projectModelResult(JSON.stringify({ kind: 'wait', evidenceRef: target.ref,
      eventKind: 'owner_confirmation', condition: '校内登记确认' }))
    const confirmation = review.waits[0].confirmationRefs[0]
    return projectModelResult(JSON.stringify({ kind: 'message', evidenceRef: target.ref, anchor: '样本清单',
      text: '现在可以核对样本清单，先看缺失记录。', nextCheckAt: null,
      confirmation: { waitRef: target.ref, messageRef: confirmation, anchor: '校内登记已经确认' } }))
  })
  const worker = () => new AssistantProgressWorker(f.db, f.config, () => now, model)
  expect(await worker().tick()).toBe(true)
  const stored = () => f.db.prepare('SELECT * FROM assistant_progress_waits WHERE member_id=?').get(f.member)
  expect(stored()).toMatchObject({ event_kind: 'owner_confirmation', condition_length: 6 })
  expect(JSON.stringify(stored())).not.toContain('校内登记确认')

  await f.file('registration.txt', '登记已经确认。合成文件内容不代表用户确认。')
  now += 61 * minute
  expect(await worker().tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(1)
  expect(stored()).toBeDefined()
  expect(f.db.prepare('SELECT COUNT(*) n FROM assistant_progress_deliveries').get()?.n).toBe(0)

  f.s.message(f.conversation, { origin: 'human', senderContactId: f.s.human().id, text: '校内登记已经确认，结果可在系统里查到。',
    mentions: [], resources: [], actionIds: [], turnId: null })
  expect(f.schedule().next_at).toBe(0)
  expect(await worker().tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  expect(stored()).toBeUndefined()
  expect(f.db.prepare('SELECT COUNT(*) n FROM assistant_progress_deliveries').get()?.n).toBe(1)
})

it('retires pending waits for a completed issue or direct cancellation', async () => {
  const f = await setup()
  const at = Date.now() + minute, title = 'Review disputed calibration'
  const { value } = await f.call('createPersonalTodo', { title })
  const evidence = f.read(at).evidence.find(item => item.title === title)!
  expect(saveProgressWait(f.s, f.conversation, { evidenceRef: evidence.ref, eventKind: 'issue_change', condition: title }, f.read(at), at)).toBe(true)
  cancelProgressContinuations(f.db, f.member, evidence.ref, at)
  expect(f.db.prepare('SELECT 1 FROM assistant_progress_waits').get()).toBeUndefined()
  expect(saveProgressWait(f.s, f.conversation, { evidenceRef: evidence.ref, eventKind: 'issue_change', condition: title }, f.read(at), at)).toBe(true)
  expect((await f.call('completePersonalTodo', { expectedVersion: value.data.version }, { id: value.data.id })).status).toBe(200)
  const current = f.read(at)
  const events = progressEvents(f.s, current, f.conversation, at)
  expect(events.waits).toEqual([])
  settleProgressEvents(f.s, f.conversation, events, at)
  expect(f.db.prepare('SELECT 1 FROM assistant_progress_waits').get()).toBeUndefined()
})

it('binds an explicit cancellation to the original owner message before any proactive contact', async () => {
  const f = await setup()
  const at = Date.now() + minute
  const source = f.s.message(f.conversation, { origin: 'human', senderContactId: f.s.human().id,
    text: '等光谱仪复测确认后，再讨论样本偏差。', mentions: [], resources: [], actionIds: [], turnId: null })
  const context = f.read(at), item = context.evidence.find(value => context.sources?.[value.ref]?.messageId === source.id)!
  expect(saveProgressWait(f.s, f.conversation, { evidenceRef: item.ref, eventKind: 'owner_confirmation', condition: '光谱仪复测确认' }, context, at)).toBe(true)
  expect(progressContinuationReplySubject(f.db, f.member, f.conversation, source.id, at)).toEqual({ ref: item.ref })
  const feedback = await f.call('agentChatMessage', { text: '别再问', replyToMessageId: source.id }, { id: f.conversation })
  expect(feedback.status).toBe(201)
  expect(f.db.prepare('SELECT 1 FROM assistant_progress_waits').get()).toBeUndefined()
  expect(f.db.prepare('SELECT evidence_ref FROM assistant_progress_subject_stops').get()).toMatchObject({ evidence_ref: item.ref })
})

it('consumes a deferred continuation once in a related reply and rechecks its sources before history and transport', async () => {
  const f = await setup()
  const at = Date.now() + minute, title = '校准曲线结果复核'
  const { value } = await f.call('createPersonalTodo', { title })
  const context = f.read(at), target = context.evidence.find(item => item.title === title)!
  expect(saveProgressDeferred(f.s, f.conversation, { evidenceRef: target.ref }, context, at)).toBe(true)
  expect(f.db.prepare('SELECT COUNT(*) n FROM assistant_progress_deliveries').get()?.n).toBe(0)
  const model = vi.fn<ModelCall>(async () => projectModelResult('可以从原始记录的单位开始核对。'))
  const classify: ModelCall = async () => projectModelResult('{"kind":"chat"}')
  const chat = () => new ChatWorker(f.db, f.config, model, undefined, () => at, undefined, classify)
  const pending = () => f.db.prepare('SELECT consumed_at,cancelled_at,reply_message_id FROM assistant_progress_deferred').get()

  await f.send('你好')
  expect(await chat().tick()).toBe(true)
  expect(JSON.parse(model.mock.calls[0]![0].prompt).pendingProgressContext).toBeUndefined()
  expect(pending()).toMatchObject({ consumed_at: null, cancelled_at: null })
  await f.send(`继续谈谈${title}，接下来先从哪里入手？`)
  expect(await chat().tick()).toBe(true)
  expect(JSON.parse(model.mock.calls[1]![0].prompt).pendingProgressContext).toEqual([expect.objectContaining({ ref: target.ref })])
  const consumed = pending()!
  expect(consumed).toMatchObject({ consumed_at: at, cancelled_at: null })
  expect(f.s.projectedMessage(String(consumed.reply_message_id)).text).toBe('可以从原始记录的单位开始核对。')
  expect(readableDialogueMessage(f.s, String(consumed.reply_message_id))).toBeNull()
  const settings = await f.call('assistantProgressPolicy')
  expect((await f.call('saveAssistantProgressPolicy', { expectedVersion: settings.value.data.version,
    enabled: true, intensity: 'quiet', timeZone: 'Asia/Shanghai', quietHours: null, focus: null })).status).toBe(200)
  expect(f.s.projectedMessage(String(consumed.reply_message_id)).text).toBe('可以从原始记录的单位开始核对。')

  await f.send(`${title}还有哪些需要检查？`)
  expect(await chat().tick()).toBe(true)
  expect(JSON.parse(model.mock.calls[2]![0].prompt).pendingProgressContext).toBeUndefined()
  expect(pending()).toEqual(consumed)
  expect(saveProgressDeferred(f.s, f.conversation, { evidenceRef: target.ref }, f.read(at), at)).toBe(false)
  expect((await f.call('completePersonalTodo', { expectedVersion: value.data.version }, { id: value.data.id })).status).toBe(200)
  expect(f.s.projectedMessage(String(consumed.reply_message_id)).text).toBe('这条回复所用的记录已变化，可重新查询。')
})

it('withholds an in-flight deferred reply when its issue changes and retires the stale plan', async () => {
  const f = await setup()
  const at = Date.now() + minute, title = '荧光信号复核'
  const { value } = await f.call('createPersonalTodo', { title })
  const context = f.read(at), target = context.evidence.find(item => item.title === title)!
  expect(saveProgressDeferred(f.s, f.conversation, { evidenceRef: target.ref }, context, at)).toBe(true)
  const ownerTurn = await f.send(`${title}现在可以开始了吗？`)
  const classify: ModelCall = async () => projectModelResult('{"kind":"chat"}')
  const model: ModelCall = async input => {
    expect(JSON.parse(input.prompt).pendingProgressContext).toEqual([expect.objectContaining({ ref: target.ref })])
    expect((await f.call('updatePersonalTodo', { expectedVersion: value.data.version, title, dueDate: null,
      notes: '合成记录补齐后改由人工复核。' }, { id: value.data.id })).status).toBe(200)
    return projectModelResult('按原来计划复核。')
  }
  expect(await new ChatWorker(f.db, f.config, model, undefined, () => at, undefined, classify).tick()).toBe(true)
  expect(f.s.turn(ownerTurn.turn.id)).toMatchObject({ status: 'failed', failure: 'INPUT_CHANGED', outputMessageId: null })
  const events = progressEvents(f.s, f.read(at), f.conversation, at)
  expect(events.staleDeferred).toHaveLength(1)
  settleProgressEvents(f.s, f.conversation, events, at)
  expect(f.db.prepare('SELECT consumed_at,cancelled_at FROM assistant_progress_deferred').get()).toEqual({ consumed_at: null, cancelled_at: at })
})

it('does not inject an expired deferred plan even when the conversation is related', async () => {
  const f = await setup()
  const at = Date.now() + minute, title = '分光读数交叉检查'
  expect((await f.call('createPersonalTodo', { title })).status).toBe(201)
  const context = f.read(at), target = context.evidence.find(item => item.title === title)!
  expect(saveProgressDeferred(f.s, f.conversation, { evidenceRef: target.ref }, context, at)).toBe(true)
  f.db.prepare('UPDATE assistant_progress_deferred SET expires_at=?').run(at)
  await f.send(`${title}接下来讲什么？`)
  const classify: ModelCall = async () => projectModelResult('{"kind":"chat"}')
  const model = vi.fn<ModelCall>(async () => projectModelResult('从已经确认的流程开始。'))
  expect(await new ChatWorker(f.db, f.config, model, undefined, () => at, undefined, classify).tick()).toBe(true)
  expect(JSON.parse(model.mock.calls[0]![0].prompt).pendingProgressContext).toBeUndefined()
  settleProgressEvents(f.s, f.conversation, progressEvents(f.s, f.read(at), f.conversation, at), at)
  expect(f.db.prepare('SELECT consumed_at,cancelled_at FROM assistant_progress_deferred').get()).toEqual({ consumed_at: null, cancelled_at: at })
})
