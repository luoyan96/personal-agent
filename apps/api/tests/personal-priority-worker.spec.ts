import { expect, it, vi } from 'vitest'
import { PersonalPriorityWorker, authorizePriorityNotice } from '../src/personal-priority-worker.js'
import { ChatService } from '../src/chat.js'
import { serviceFor, type ModelInput } from '../src/execution-worker.js'
import { setupAssistantProject, projectModelResult } from './helpers/assistant-project-fixture.js'

const hour = 3_600_000
const date = (at: number) => new Date(at).toISOString().slice(0, 10)
const synthetic = (input: ModelInput) => projectModelResult(JSON.stringify(JSON.parse(input.prompt).items.map(({ index }: {index:number}) => ({
  index, quadrant: 'important_not_urgent', estimatedMinutes: 90, importance: 'goal', urgency: 'flexible',
}))))

it('shows suggestions separately from classification and keeps explicit manual placement in every mode',async()=>{
  const f=await setupAssistantProject({'x-acceptcat-task-execution':'v1'})
  const call=async(...args:Parameters<typeof f.call>)=>{
    const result=await f.call(...args)
    expect(result.status,JSON.stringify(result.value)).toBeLessThan(300)
    return result.value.data
  }
  const task=await call('createPersonalTodo',{title:'Synthetic suggested priority'})
  const setMode=(mode:string)=>call('updateTaskHomePreferences',{action:'classification',day:date(Date.now()),mode})
  const read=async()=>(await call('personalPriorities')).find((entry:{taskId:string})=>entry.taskId===task.id)
  const model=vi.fn(async (input:ModelInput)=>synthetic(input))
  await setMode('suggest')
  expect(await new PersonalPriorityWorker(f.db,f.config,Date.now,model).tick()).toBe(true)
  const suggested=await read()
  expect(suggested).toMatchObject({suggestedQuadrant:'important_not_urgent',quadrant:null,origin:'unclassified'})
  await call('updatePersonalPriority',{cardId:suggested.cardId,expectedVersion:suggested.version,quadrant:'neither'})
  await setMode('automatic')
  expect(await read()).toMatchObject({quadrant:'neither',origin:'manual'})
  await setMode('off')
  expect(await read()).toMatchObject({quadrant:'neither',origin:'manual',stale:false})
  expect((await read()).suggestedQuadrant).toBeUndefined()
  expect(model).toHaveBeenCalledTimes(1)
})

it('reviews changed deadlines without opening the workbench, respects quiet time and fences delayed delivery', async () => {
  const f = await setupAssistantProject()
  let now = Date.now()
  const call = async (...args: Parameters<typeof f.call>) => {
    const result = await f.call(...args)
    expect(result.status, JSON.stringify(result.value)).toBeLessThan(300)
    return result.value.data
  }
  // An active private model is available but the manually classified and
  // estimated task needs only the deterministic review.
  const todo = await call('createPersonalTodo', { title: 'Private synthetic deadline', quadrant: 'neither' })
  const priority = (await call('personalPriorities')).find((item: {taskId:string}) => item.taskId === todo.id)
  await call('updatePersonalPriority', { cardId: priority.cardId, expectedVersion: priority.version, estimatedMinutes: 60 })
  const settings = await call('personalMemorySettings')
  // A broad quiet window definitely contains the injected UTC time.
  now = Date.parse(`${date(now)}T12:00:00Z`)
  await call('updatePersonalMemorySettings', { expectedVersion: settings.version, candidateLearning: settings.candidateLearning, timeZone: 'UTC', quietHours: { start: '11:00', end: '13:00' } })
  const model = vi.fn(async (input: ModelInput) => synthetic(input))
  const worker = new PersonalPriorityWorker(f.db, f.config, () => now, model)
  await worker.tick()
  expect(f.db.prepare('SELECT count(*) n FROM personal_priority_notices').get()!.n).toBe(0)
  const edited = await call('updatePersonalTodo', { expectedVersion: todo.version, title: todo.title, dueDate: date(now-hour*24), notes: '' }, { id: todo.id })
  expect(await worker.tick()).toBe(true)
  expect(f.db.prepare('SELECT count(*) n FROM personal_priority_notices').get()!.n).toBe(0)
  now += hour
  // A newly instantiated worker uses durable schedule, risk state and dedup.
  const restarted = new PersonalPriorityWorker(f.db, f.config, () => now, model)
  const competing = new PersonalPriorityWorker(f.db, f.config, () => now, model)
  expect((await Promise.all([restarted.tick(), competing.tick()])).sort()).toEqual([false, true])
  const notice = f.db.prepare('SELECT * FROM personal_priority_notices').get()!
  expect(notice).toMatchObject({ card_id: priority.cardId, risk: 'overdue' })
  const chat = new ChatService(serviceFor(f.db, f.s.c.actor.id, f.config).c, f.config)
  const message = chat.projectedMessage(String(notice.message_id))
  expect(message.conversationId).toBe(f.own.conversation.id)
  expect(message.text).toContain('你手动设置的优先级仍保留')
  expect(authorizePriorityNotice(chat, message, now)).toBe(true)
  expect(await call('personalPriorities')).toContainEqual(expect.objectContaining({ cardId: priority.cardId, quadrant: 'neither', origin: 'manual' }))
  now += 3*hour
  await restarted.tick()
  expect(f.db.prepare('SELECT count(*) n FROM personal_priority_notices').get()!.n).toBe(1)
  const policy = await call('assistantProactiveSettings')
  await call('updateAssistantProactiveSettings', { expectedVersion: policy.version, mode: 'off' })
  expect(() => authorizePriorityNotice(chat, message, now)).toThrow()
  expect(f.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(message.id)?.status).toBe('denied')
  await call('completePersonalTodo', { expectedVersion: edited.version }, { id: todo.id })
  await restarted.tick()
  expect(f.db.prepare('SELECT count(*) n FROM personal_priority_notices').get()!.n).toBe(1)
  expect(model).not.toHaveBeenCalled()
})

it('rotates owner and team scopes, refreshes bounded batches using the private model and avoids repeating private tasks', async () => {
  const f = await setupAssistantProject()
  const owner = f.s.c.actor.id, home = f.s.c.actor.labId
  const call = async (...args: Parameters<typeof f.call>) => {
    const result = await f.call(...args)
    expect(result.status, JSON.stringify(result.value)).toBeLessThan(300)
    return result.value.data
  }
  const todo = await call('createPersonalTodo', { title: 'Private synthetic item' })
  const lab = await call('createLab', { name: 'Synthetic priority lab' })
  const schedule = { suggested: null, committed: null, checkpoint: null, estimatedHumanHours: null, hardDeadline: null }
  const plan = await call('createPlan', { labId: lab.id, goal: 'Synthetic priority evaluation', unresolvedQuestions: [], proposedItems: [{ id: 'item', title: 'Shared synthetic item', goal: 'Check data', deliverable: 'Table', acceptanceCriteria: 'Check values', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }] })
  const confirmation = await call('confirmPlan', { expectedVersion: plan.version }, { id: plan.id })
  expect(f.db.prepare('SELECT lab_id FROM personal_priority_review_jobs WHERE owner_id=? ORDER BY lab_id').all(owner).map(row=>row.lab_id)).toEqual([home,lab.id].sort())
  f.db.prepare('UPDATE personal_priority_review_jobs SET next_at=1 WHERE lab_id=?').run(lab.id)
  const model = vi.fn(async (input: ModelInput) => synthetic(input))
  const worker = new PersonalPriorityWorker(f.db, f.config, Date.now, model)
  expect(await worker.tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(1)
  expect(JSON.parse(model.mock.calls[0]![0].prompt).items).toEqual([expect.objectContaining({ title: todo.title })])
  // The API lease is shared across scopes; release its retry delay only for
  // the synthetic test so the next lab batch can run immediately.
  f.db.prepare('UPDATE personal_priority_refreshes SET retry_at=0').run()
  expect(await worker.tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  expect(JSON.parse(model.mock.calls[1]![0].prompt).items).toEqual([expect.objectContaining({ title: 'Shared synthetic item' })])
  expect(await worker.tick()).toBe(false)
  const taskId = confirmation.taskIds[0], task = (await call('task', null, { id: taskId })).task
  const revised = { ...schedule, hardDeadline: { value: { kind: 'date', date: date(Date.now()-48*hour), timezone: 'Asia/Shanghai' }, source: 'user', confirmed: true } }
  await call('proposeChange', { expectedVersion: task.version, scope: 'Check data', goal: task.goal, dependencies: task.dependencies,
    acceptanceCriteria: task.acceptanceCriteria, schedule: revised, proposedLeadId: task.leadId, reason: 'Synthetic date change' }, { id: taskId })
  expect((await call('task', null, { id: taskId })).task.schedule.hardDeadline).toEqual(revised.hardDeadline)
  // The date edit wakes only the relevant team job. No workbench or priority
  // route has been opened again and the shared model batch is still cooling down.
  expect(await worker.tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  const notice = f.db.prepare('SELECT * FROM personal_priority_notices').get()!
  expect(notice).toMatchObject({ owner_id: owner, lab_id: lab.id, risk: 'overdue' })
  const message = f.s.projectedMessage(String(notice.message_id))
  expect(message.conversationId).toBe(f.own.conversation.id)
  expect(authorizePriorityNotice(f.s, message, Date.now())).toBe(true)
  // Revocation after the genuine private message was written prevents the
  // pending transport from publishing a pointer to now-inaccessible work.
  f.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id=?").run(taskId, owner)
  expect(() => authorizePriorityNotice(f.s, message, Date.now())).toThrow()
  f.db.prepare("UPDATE lab_memberships SET status='removed' WHERE lab_id=? AND member_id=?").run(lab.id, owner)
  expect(f.db.prepare('SELECT lab_id FROM personal_priority_review_jobs WHERE owner_id=?').all(owner).map(row=>row.lab_id)).toEqual([home])
  expect(f.db.prepare('SELECT count(*) n FROM personal_task_priorities WHERE owner_id=? AND ai_quadrant IS NOT NULL').get(owner)!.n).toBe(2)
})

it('limits independent risk reminders to two per rolling day and retries unavailable model work with backoff', async () => {
  const f = await setupAssistantProject()
  let now = Date.now()
  const call = async (...args: Parameters<typeof f.call>) => {
    const result = await f.call(...args)
    expect(result.status, JSON.stringify(result.value)).toBeLessThan(300)
    return result.value.data
  }
  for (let i=0;i<3;i++) {
    const todo = await call('createPersonalTodo', { title: `Synthetic overdue ${i}`, quadrant: 'neither' })
    const priority = (await call('personalPriorities')).find((item: {taskId:string})=>item.taskId===todo.id)
    await call('updatePersonalPriority', { cardId: priority.cardId, expectedVersion: priority.version, estimatedMinutes: 30 })
    await call('updatePersonalTodo', { expectedVersion: todo.version, title: todo.title, dueDate: date(now-48*hour), notes: '' }, { id: todo.id })
  }
  await call('createPersonalTodo', { title: 'Synthetic unclassified item' })
  const model = vi.fn(async (input: ModelInput) => synthetic(input))
    .mockResolvedValueOnce({ text: '', failure: 'MODEL_UNAVAILABLE', inputTokens: null, outputTokens: null, elapsedMs: 1 })
  const worker = new PersonalPriorityWorker(f.db, f.config, () => now, model)
  const count = () => f.db.prepare('SELECT count(*) n FROM personal_priority_notices').get()!.n
  const schedule = () => f.db.prepare('SELECT next_at,next_ai_at,failures FROM personal_priority_review_jobs').get()!
  expect(await worker.tick()).toBe(true)
  expect(count()).toBe(1)
  expect(model).toHaveBeenCalledTimes(1)
  expect(schedule()).toMatchObject({ failures: 1, next_ai_at: now+hour })
  expect(await worker.tick()).toBe(false)
  f.db.prepare('UPDATE personal_priority_refreshes SET retry_at=0').run()
  now += hour
  expect(await worker.tick()).toBe(true)
  expect(count()).toBe(1)
  expect(model).toHaveBeenCalledTimes(2)
  expect(schedule().failures).toBe(0)
  now += hour
  expect(await worker.tick()).toBe(true)
  expect(count()).toBe(2)
  now += 3*hour
  expect(await worker.tick()).toBe(true)
  expect(count()).toBe(2)
  now += 19*hour
  expect(await worker.tick()).toBe(true)
  expect(count()).toBe(3)
})
