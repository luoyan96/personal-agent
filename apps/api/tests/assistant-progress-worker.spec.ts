import { afterEach, expect, it, vi } from 'vitest'
import { AssistantProgressWorker, authorizeAssistantProgressDelivery } from '../src/assistant-progress-worker.js'
import { checkDatabase, migrate } from '../src/database.js'
import type { ModelCall, ModelInput } from '../src/execution-worker.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'
import { rewindAssistantProgressMigration } from './helpers/legacy-companion-migrations.js'

const hour = 3_600_000
const start = Date.parse('2026-12-29T14:00:00Z')
const stamp = (at: number) => new Date(at).toISOString()
const title = 'Synthetic calibration table'
const text = 'For the Synthetic calibration table, it may help to log the instrument settings beside each result.'
const evidence = (input: ModelInput) => JSON.parse(input.prompt).evidence.find((item: { title?: string }) => item.title === title)
const proposal = (input: ModelInput) => projectModelResult(JSON.stringify({
  kind: 'message', text, evidenceRef: evidence(input).ref, anchor: title, nextCheckAt: null,
}))

afterEach(() => vi.useRealTimers())

async function fixture(local = false) {
  const fixture = await setupAssistantProject()
  const call = async (...args: Parameters<typeof fixture.call>) => {
    const result = await fixture.call(...args)
    expect(result.status, JSON.stringify(result.value)).toBeLessThan(300)
    return result.value.data
  }
  const settings = await call('personalMemorySettings')
  await call('updatePersonalMemorySettings', { expectedVersion: settings.version, candidateLearning: settings.candidateLearning, timeZone: 'UTC', quietHours: null })
  const todo = await call('createPersonalTodo', { title })
  return {
    ...fixture, call, todo, config: local ? fixture.config : { ...fixture.config,
      openIm: { ...fixture.config.openIm, apiURL: 'http://127.0.0.1:15002' } },
    schedule: () => fixture.db.prepare('SELECT * FROM assistant_progress_reviews WHERE member_id=?').get(fixture.s.c.actor.id)!,
    deliveries: () => fixture.db.prepare('SELECT * FROM assistant_progress_deliveries ORDER BY created_at').all(),
  }
}

it('enrolls an existing private conversation and preserves its data across repeated migration', async () => {
  const f = await fixture()
  const existing = f.db.prepare('SELECT * FROM chat_conversations').all()
  f.db.exec(rewindAssistantProgressMigration)
  migrate(f.db)
  migrate(f.db)
  checkDatabase(f.db)
  expect(f.schedule()).toMatchObject({ next_at: 0, lease_until: 0 })
  expect(f.db.prepare('SELECT * FROM chat_conversations').all()).toEqual(existing)
  expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('follows a model-selected review time across restart and leaves user work unchanged', async () => {
  const f = await fixture()
  let now = start
  const nextCheckAt = stamp(now + 90 * 60_000)
  const model = vi.fn<ModelCall>(async input => proposal(input))
    .mockResolvedValueOnce(projectModelResult(JSON.stringify({ kind: 'defer', nextCheckAt })))
  const worker = () => new AssistantProgressWorker(f.db, f.config, () => now, model)
  const todoBefore = f.db.prepare('SELECT * FROM personal_work_tasks WHERE id=?').get(f.todo.id)
  expect(await worker().tick()).toBe(true)
  expect(f.schedule()).toMatchObject({ next_check_at: Date.parse(nextCheckAt), last_result: 'defer', last_result_at: start })
  expect(f.deliveries()).toEqual([])
  now += hour
  expect(await worker().tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(1)
  expect(f.schedule()).toMatchObject({ last_result: 'defer', last_skip: 'unchanged' })
  now = Date.parse(nextCheckAt)
  expect(await worker().tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  expect(JSON.parse(model.mock.calls[1]![0].prompt).timing.previousNextCheckAt).toBe(nextCheckAt)
  const [record] = f.deliveries()
  const message = f.s.projectedMessage(String(record?.message_id))
  expect(message).toMatchObject({ conversationId: f.own.conversation.id, senderContactId: f.own.agent.id, text,
    origin: 'service', mentions: [], actionIds: [], resources: [], turnId: null })
  expect(f.schedule()).toMatchObject({ last_result: 'queued', next_check_at: null })
  expect(authorizeAssistantProgressDelivery(f.s, message, now)).toBe(true)
  expect(f.db.prepare('SELECT * FROM personal_work_tasks WHERE id=?').get(f.todo.id)).toEqual(todoBefore)
  expect(f.db.prepare('SELECT count(*) n FROM personal_followups').get()?.n).toBe(0)
  now += 24 * hour
  expect(await worker().tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  expect(f.deliveries()).toHaveLength(1)
})

it('fences parallel review, task changes during inference, and task closure after enqueue', async () => {
  const f = await fixture()
  let now = start
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const model = vi.fn<ModelCall>(async input => {
    entered()
    await waiting
    return proposal(input)
  })
  const worker = () => new AssistantProgressWorker(f.db, f.config, () => now, model)
  const first = worker().tick()
  await started
  try {
    expect(f.db.isTransaction).toBe(false)
    expect(await worker().tick()).toBe(false)
    const changed = await f.call('updatePersonalTodo', { expectedVersion: f.todo.version, title, dueDate: null, notes: 'Updated calibration basis.' }, { id: f.todo.id })
    release()
    expect(await first).toBe(true)
    expect(f.deliveries()).toEqual([])
    expect(f.schedule()).toMatchObject({ last_skip: 'context_changed', lease_until: 0 })
    now += hour
    expect(await worker().tick()).toBe(true)
    const message = f.s.projectedMessage(String(f.deliveries()[0]!.message_id))
    expect(authorizeAssistantProgressDelivery(f.s, message, now)).toBe(true)
    await f.call('completePersonalTodo', { expectedVersion: changed.version }, { id: f.todo.id })
    expect(() => authorizeAssistantProgressDelivery(f.s, message, now)).toThrow()
  } finally { release(); await first }
})

it('honors quiet hours and resumes for new work with greetings and chat learning off', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let now = start - 8 * hour
  vi.setSystemTime(now)
  const f = await fixture()
  const model = vi.fn<ModelCall>(async () => projectModelResult('{"kind":"silence"}'))
  const worker = new AssistantProgressWorker(f.db, f.config, () => now, model)
  expect(await worker.tick()).toBe(true)
  expect(f.schedule()).toMatchObject({ last_skip: 'quiet' })
  expect(model).not.toHaveBeenCalled()
  now = start
  vi.setSystemTime(now)
  const settings = await f.call('assistantProactiveSettings')
  await f.call('updateAssistantProactiveSettings', { mode: 'off', learnFromChat: false, expectedVersion: settings.version })
  expect(await worker.tick()).toBe(false)
  const progress = await f.call('assistantProgressPolicy')
  await f.call('saveAssistantProgressPolicy', { enabled: true, intensity: 'quiet', focus: null, quietHours: null, timeZone: 'UTC',
    expectedVersion: progress.version })
  expect(await worker.tick()).toBe(true)
  expect(model).not.toHaveBeenCalled()
  now += hour
  vi.setSystemTime(now)
  await f.call('updatePersonalTodo', { expectedVersion: f.todo.version, title, dueDate: null, notes: 'New calibration results' }, { id: f.todo.id })
  expect(await worker.tick()).toBe(true)
  expect(f.schedule()).toMatchObject({ last_result: 'silence', next_check_at: null })
  expect(JSON.parse(model.mock.calls[0]![0].prompt).timing.intensity).toBe('quiet')
  now += hour
  expect(await worker.tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(1)
  expect(f.deliveries()).toEqual([])
})

it('rechecks saved follow-up policy during inference and again before sending a queued message', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  const f = await fixture()
  let now = start
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const model = vi.fn<ModelCall>().mockImplementationOnce(async input => {
    entered()
    await waiting
    return proposal(input)
  }).mockImplementation(async input => proposal(input))
  const worker = new AssistantProgressWorker(f.db, f.config, () => now, model)
  const first = worker.tick()
  await started
  try {
    const prefs = await f.call('assistantProgressPreferences')
    const disabled = await f.call('saveAssistantProgressPreferences', { enabled: false, quietHours: null, timeZone: 'UTC', expectedVersion: prefs.version })
    release()
    expect(await first).toBe(true)
    expect(f.deliveries()).toEqual([])
    expect(f.schedule().lease_until).toBe(0)
    const enabled = await f.call('saveAssistantProgressPreferences', { enabled: true, quietHours: null, timeZone: 'UTC', expectedVersion: disabled.version })
    now += hour
    vi.setSystemTime(now)
    await f.call('updatePersonalTodo', { expectedVersion: f.todo.version, title, dueDate: null, notes: 'New evidence after enable' }, { id: f.todo.id })
    expect(await worker.tick()).toBe(true)
    const message = f.s.projectedMessage(String(f.deliveries()[0]?.message_id))
    expect(authorizeAssistantProgressDelivery(f.s, message, now)).toBe(true)
    await f.call('saveAssistantProgressScope', { reduced: true, expectedVersion: 0 }, { kind: 'personal_task', id: f.todo.id })
    expect(() => authorizeAssistantProgressDelivery(f.s, message, now)).toThrow('FORBIDDEN')
    expect((await f.call('assistantProgressScope', null, { kind: 'personal_task', id: f.todo.id })).reduced).toBe(true)
    await f.call('saveAssistantProgressPreferences', { enabled: true, quietHours: { start: '22:00', end: '07:00' },
      timeZone: 'Asia/Shanghai', expectedVersion: enabled.version })
    now += hour
    vi.setSystemTime(now)
    expect(await worker.tick()).toBe(true)
    expect(f.schedule().last_skip).toBe('quiet')
    expect(model).toHaveBeenCalledTimes(2)
  } finally { release(); await first }
})

it('backs off failed model attempts and stops retrying the unchanged evidence', async () => {
  const f = await fixture()
  let now = start
  const invalid = vi.fn<ModelCall>(async () => projectModelResult('{"kind":"send","text":"Invalid protocol"}'))
  const worker = new AssistantProgressWorker(f.db, f.config, () => now, invalid)
  // Use daylight timestamps for each prescribed retry to avoid a quiet-hour deferral.
  for (let failures = 1; failures <= 5; failures++) {
    expect(await worker.tick()).toBe(true)
    expect(f.schedule()).toMatchObject({ failures, last_result: 'invalid_output', last_result_at: now })
    if (failures < 5) expect(f.schedule().next_at).toBe(now + hour * 2 ** (failures - 1))
    now += 24 * hour
  }
  expect(await worker.tick()).toBe(true)
  expect(f.schedule()).toMatchObject({ last_result: 'invalid_output', last_skip: 'unchanged' })
  expect(invalid).toHaveBeenCalledTimes(5)
  expect(f.deliveries()).toEqual([])
})

it('retries a model failure and suppresses rephrasing of delivered unchanged task evidence', async () => {
  const f=await fixture()
  let now=start
  const model=vi.fn<ModelCall>(async input=>proposal(input)).mockRejectedValueOnce(new DOMException('Synthetic timeout','TimeoutError'))
  const worker=new AssistantProgressWorker(f.db,f.config,()=>now,model)
  await worker.tick()
  expect(f.deliveries()).toEqual([])
  now+=hour
  await worker.tick()
  const [delivery]=f.deliveries()
  expect(delivery).toBeDefined()
  expect(f.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(delivery!.message_id!)?.status).toBe('pending')
  f.db.prepare("UPDATE im_message_outbox SET status='sent' WHERE message_id=?").run(delivery!.message_id!)
  now+=24*hour
  f.db.prepare('UPDATE personal_work_tasks SET updated_at=? WHERE id=?').run(stamp(now),f.todo.id)
  model.mockImplementationOnce(async input=>projectModelResult(JSON.stringify({kind:'message',
    text:'For the Synthetic calibration table, record available instrument settings alongside each measurement.',
    evidenceRef:evidence(input).ref,anchor:title,nextCheckAt:null})))
  await worker.tick()
  expect(model).toHaveBeenCalledTimes(3)
  expect(f.schedule()).toMatchObject({last_result:'silence'})
  const review = JSON.parse(model.mock.calls[2]![0].prompt).review
  expect(review.contactableRefs).not.toContain(evidence(model.mock.calls[2]![0]).ref)
  expect(f.deliveries()).toHaveLength(1)
})

it('delivers in local chat when OpenIM is not configured', async () => {
  const f = await fixture(true)
  expect(await new AssistantProgressWorker(f.db, f.config, () => start, async input => proposal(input)).tick()).toBe(true)
  const id = f.deliveries()[0]?.message_id
  expect(f.schedule().last_result).toBe('delivered')
  expect(f.db.prepare('SELECT status FROM assistant_progress_receipts WHERE message_id=?').get(id!)).toEqual({ status: 'delivered' })
  expect(await f.call('chatMessages', null, { id: f.own.conversation.id })).toContainEqual(expect.objectContaining({ id, text }))
})

it('preserves the denied receipt and can reconsider the same proposed text after a fresh authorized review',async()=>{
  const f=await fixture()
  let now=start
  const model=vi.fn<ModelCall>(async input=>proposal(input))
  const worker=new AssistantProgressWorker(f.db,f.config,()=>now,model)
  await worker.tick()
  const [denied]=f.deliveries()
  f.db.prepare("UPDATE im_message_outbox SET status='denied' WHERE message_id=?").run(denied!.message_id!)
  now+=24*hour
  f.db.prepare('UPDATE personal_work_tasks SET updated_at=? WHERE id=?').run(stamp(now),f.todo.id)
  await worker.tick()
  expect(model).toHaveBeenCalledTimes(2)
  const [,pending]=f.deliveries()
  expect(pending?.text_digest).toBe(denied?.text_digest)
  expect(pending?.message_id).not.toBe(denied?.message_id)
  expect(f.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(denied!.message_id!)?.status).toBe('denied')
  expect(f.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(pending!.message_id!)?.status).toBe('pending')
})
