import { getEventListeners } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { expect, it, vi } from 'vitest'
import { provisionTestAccounts } from '../src/auth.js'
import { ChatService } from '../src/chat.js'
import { ChatWorker } from '../src/chat-worker.js'
import { readConfig } from '../src/config.js'
import { seed, transaction } from '../src/database.js'
import { serviceFor, type ModelInput, type ModelResult } from '../src/execution-worker.js'
import { runPersonalModel } from '../src/personal-models.js'
import { workerStep } from '../src/worker-database.js'
import { runWorkerStages, type WorkerStages } from '../src/worker-scheduler.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

function idleStages() {
  const idle = () => vi.fn(async () => false)
  return {
    catalog: idle(), memory: idle(), topic: idle(), scopedMemory: idle(),
    invitation: idle(), reminder: idle(), greeting: idle(), project: idle(),
    chat: idle(), execution: idle(), push: idle(), im: idle(), feedback: idle(),
  } satisfies WorkerStages
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

async function anotherOwner(f: Awaited<ReturnType<typeof setupAssistantProject>>) {
  seed(f.db, 'test')
  await provisionTestAccounts(f.db, 'test', [{ memberId: 'member_B', username: 'synthetic-b', password: 'SyntheticPassword123!' }])
  const service = new ChatService(serviceFor(f.db, 'member_B', f.config).c, f.config)
  transaction(f.db, () => runPersonalModel(f.db, service.c.actor, 'createPersonalModel', {
    body: { name: 'Synthetic second model', provider: 'deepseek', model: 'synthetic-model', enabled: true, apiKey: 'SYNTHETIC_API_KEY' },
    params: {}, query: {}, headers: { 'Idempotency-Key': randomUUID() },
  } as never, f.config))
  const call = (name: RouteName, body: unknown = null, id?: string) => transaction(f.db, () =>
    service.run(name as never, routes[name].request.parse({ body, params: id ? { id } : {}, query: {},
      headers: routes[name].method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() },
    }) as never)) as { data: any }
  const { conversation } = call('personalConversation', {}).data
  return { call, send: (text: string) => call('agentChatMessage', { text }, conversation.id).data }
}

it('a single direct chat lane keeps the next account queued until its current model call completes', async () => {
  const f = await setupAssistantProject()
  const b = await anotherOwner(f)
  const aTurn = await f.send('OWNER_A_SINGLE_LANE')
  const bTurn = b.send('OWNER_B_SINGLE_LANE')
  const first = deferred<ModelResult>()
  const model = vi.fn(async (input: ModelInput) => {
    if (input.prompt.includes('OWNER_A_SINGLE_LANE')) return first.promise
    expect(input.prompt).toContain('OWNER_B_SINGLE_LANE')
    return projectModelResult('第二账号的回答')
  })
  const worker = new ChatWorker(f.db, f.config, model)
  const controller = new AbortController()
  const running = runWorkerStages({ ...idleStages(), chat: () => worker.tick() }, controller, { idleDelayMs: 20 })
  try {
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1))
    expect(b.call('chatTurn', null, bTurn.turn.id).data.status).toBe('queued')
    first.resolve(projectModelResult('第一账号的回答'))
    await vi.waitFor(() => expect(b.call('chatTurn', null, bTurn.turn.id).data.status).toBe('succeeded'))
    expect((await f.call('chatTurn', null, { id: aTurn.turn.id })).value.data.status).toBe('succeeded')
  } finally {
    controller.abort()
    first.resolve(projectModelResult('第一账号的回答'))
    await running
  }
})

it('serves another account while a slow chat is running, and never overlaps an owner even after cancellation', async () => {
  const f = await setupAssistantProject()
  const b = await anotherOwner(f)
  const first = await f.send('OWNER_A_FIRST_REQUEST')
  const second = await f.send('OWNER_A_SECOND_REQUEST')
  const direct = (await f.call('createDirectConversation', { contactId: f.specialist.id })).value.data
  const third = (await f.call('agentChatMessage', { text: 'OWNER_A_OTHER_CONVERSATION' }, { id: direct.id })).value.data
  const other = b.send('OWNER_B_PARALLEL_REQUEST')
  const slow = deferred<ModelResult>()
  const ownerCalls: string[] = []
  const model = vi.fn(async (input: ModelInput) => {
    if (input.model === 'synthetic-model') {
      expect(input.prompt).toContain('OWNER_B_PARALLEL_REQUEST')
      expect(input.prompt).not.toContain('OWNER_A_')
      return projectModelResult('第二账号独立完成。')
    }
    expect(input.prompt).not.toContain('OWNER_B_')
    const running = f.db.prepare("SELECT id FROM chat_turns WHERE owner_id=? AND status='running'").all(f.s.c.actor.id)
    expect(running).toHaveLength(1)
    ownerCalls.push(String(running[0]!.id))
    if (ownerCalls.length === 1) {
      expect(input.prompt).toContain('OWNER_A_FIRST_REQUEST')
      return slow.promise
    }
    return projectModelResult('第一账号接续完成。')
  })
  const worker = new ChatWorker(f.db, f.config, model)
  const controller = new AbortController()
  const tick = vi.fn(() => worker.tick(true))
  const turn = async (id: string) => (await f.call('chatTurn', null, { id })).value.data
  const running = runWorkerStages({ ...idleStages(), chat: tick }, controller, { idleDelayMs: 20, chatConcurrency: 2 })
  try {
    await vi.waitFor(() => expect(b.call('chatTurn', null, other.turn.id).data.status).toBe('succeeded'))
    expect(await turn(first.turn.id)).toMatchObject({ status: 'running' })
    expect(await turn(second.turn.id)).toMatchObject({ status: 'queued' })
    expect(await turn(third.turn.id)).toMatchObject({ status: 'queued' })
    expect(model).toHaveBeenCalledTimes(2)
    const active = await turn(first.turn.id)
    const cancelled = await f.call('cancelChatTurn', { expectedVersion: active.version }, { id: active.id })
    expect(cancelled.value.data.status).toBe('cancelled')
    // The synthetic model ignores AbortSignal until explicitly released.
    // The other lane must keep the owner's queued requests waiting.
    const count = tick.mock.calls.length
    await vi.waitFor(() => expect(tick.mock.calls.length).toBeGreaterThan(count + 1))
    expect(await turn(second.turn.id)).toMatchObject({ status: 'queued' })
    expect(await turn(third.turn.id)).toMatchObject({ status: 'queued' })
    expect(model).toHaveBeenCalledTimes(2)
    slow.resolve(projectModelResult('迟到结果不会发布。'))
    // Resuming after cancellation completes two sequential persisted turns and
    // polls an HTTP read. Allow for their combined cost on slower CI machines.
    await vi.waitFor(async () => expect(await turn(third.turn.id)).toMatchObject({ status: 'succeeded' }), { timeout: 5000 })
    expect(await turn(first.turn.id)).toMatchObject({ status: 'cancelled', outputMessageId: null })
    expect(await turn(second.turn.id)).toMatchObject({ status: 'succeeded' })
    expect(ownerCalls).toEqual([first.turn.id, second.turn.id, third.turn.id])
    const attempts = f.db.prepare('SELECT turn_id FROM chat_attempts WHERE turn_id IN (?,?,?,?)').all(
      first.turn.id, second.turn.id, third.turn.id, other.turn.id)
    expect(attempts).toHaveLength(4)
    expect(model).toHaveBeenCalledTimes(4)
  } finally {
    controller.abort()
    slow.resolve(projectModelResult('结束合成调用。'))
    await running
  }
})

it('continues dispatching other stages during a slow chat model call and drains on stop', async () => {
  const f = await setupAssistantProject()
  const sent = await f.send('讨论这次合成实验的结果。')
  const response = deferred<ModelResult>()
  const model = vi.fn(async () => response.promise)
  const chat = new ChatWorker(f.db, f.config, model)
  const idle = idleStages()
  const tick = vi.fn(() => chat.tick())
  const controller = new AbortController()
  let exited = false
  const running = runWorkerStages({ ...idle, chat: tick }, controller, { idleDelayMs: 20 })
    .then(() => { exited = true })
  try {
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1))
    const others = Object.entries(idle).filter(([stage]) => stage !== 'chat')
    await vi.waitFor(() => {
      for (const [, operation] of others) expect(operation.mock.calls.length).toBeGreaterThan(1)
    })
    expect(tick).toHaveBeenCalledTimes(1)
    expect((await f.call('chatTurn', null, { id: sent.turn.id })).value.data.status).toBe('running')
    controller.abort()
    const calls = others.map(([, operation]) => operation.mock.calls.length)
    await delay(50)
    expect(exited).toBe(false)
    expect(others.map(([, operation]) => operation.mock.calls.length)).toEqual(calls)
    response.resolve(projectModelResult('收到，继续分析。'))
    await running
    expect((await f.call('chatTurn', null, { id: sent.turn.id })).value.data.status).toBe('succeeded')
    expect(tick).toHaveBeenCalledTimes(1)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  } finally {
    controller.abort()
    response.resolve(projectModelResult('结束合成调用。'))
    await running
  }
})

it('runs a single maintenance pass in the previous foreground order and waits for background completion', async () => {
  const idle = idleStages()
  const catalog = deferred<boolean>()
  const controller = new AbortController()
  const order: string[] = []
  const record = (stage: string) => vi.fn(async () => { order.push(stage); return true })
  const stages = {
    ...idle, catalog: vi.fn(() => catalog.promise),
    invitation: record('invitation'), reminder: record('reminder'),
    greeting: record('greeting'), project: record('project'), chat: record('chat'),
    execution: record('execution'), push: record('push'), im: record('im'), feedback: record('feedback'),
  }
  let exited = false
  const running = runWorkerStages(stages, controller, { once: true, chatConcurrency: 3 }).then(() => { exited = true })
  try {
    await vi.waitFor(() => expect(stages.feedback).toHaveBeenCalledTimes(1))
    expect(order).toEqual(['invitation', 'reminder', 'greeting', 'project', 'chat', 'execution', 'push', 'im', 'feedback'])
    for (const stage of Object.values(stages)) expect(stage).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(true)
    expect(exited).toBe(false)
  } finally {
    catalog.resolve(true)
    await running
  }
  expect(exited).toBe(true)
  for (const stage of Object.values(stages)) expect(stage).toHaveBeenCalledTimes(1)
})

it('backs off empty and busy stages, skips an unconfigured push stage, and releases idle timers on stop', async () => {
  const idle = idleStages()
  const busy = Object.assign(new Error('private SQL'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  const im = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(busy).mockResolvedValue(false)
  const controller = new AbortController()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const running = runWorkerStages({ ...idle, push: undefined, im: () => workerStep('IM', im) }, controller)
  try {
    await delay(30)
    expect(im).toHaveBeenCalledTimes(1)
    expect(idle.chat).toHaveBeenCalledTimes(1)
    expect(idle.push).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('WORKER_DATABASE_BUSY_IM')
    await vi.waitFor(() => expect(im).toHaveBeenCalledTimes(2), { timeout: 3000, interval: 25 })
  } finally {
    controller.abort()
    await running
    log.mockRestore()
  }
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

it('stops claiming work after a fatal stage error and waits for already in-flight work before rejecting', async () => {
  const idle = idleStages()
  const chat = deferred<boolean>()
  const error = new Error('WORKER_STAGE_EXECUTION')
  const controller = new AbortController()
  const stages = { ...idle, chat: vi.fn(() => chat.promise), execution: vi.fn(async () => { throw error }) }
  const failure = vi.fn()
  const running = runWorkerStages(stages, controller, { idleDelayMs: 20 }).catch(failure)
  try {
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true))
    expect(failure).not.toHaveBeenCalled()
    const calls = stages.reminder.mock.calls.length
    await delay(50)
    expect(stages.reminder).toHaveBeenCalledTimes(calls)
    expect(stages.chat).toHaveBeenCalledTimes(1)
  } finally {
    controller.abort()
    chat.resolve(true)
    await running
  }
  expect(failure).toHaveBeenCalledExactlyOnceWith(error)
})

it('handles a rejected background stage in the single-pass path and drains the running foreground stage', async () => {
  const idle = idleStages()
  const invitation = deferred<boolean>()
  const error = new Error('Background stage failed')
  const controller = new AbortController()
  const stages = { ...idle, catalog: vi.fn(async () => { throw error }), invitation: vi.fn(() => invitation.promise) }
  const failure = vi.fn()
  const running = runWorkerStages(stages, controller, { once: true }).catch(failure)
  try {
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true))
    expect(stages.invitation).toHaveBeenCalledTimes(1)
    expect(stages.chat).not.toHaveBeenCalled()
    expect(failure).not.toHaveBeenCalled()
  } finally {
    invitation.resolve(false)
    await running
  }
  expect(stages.reminder).not.toHaveBeenCalled()
  expect(failure).toHaveBeenCalledExactlyOnceWith(error)
})

it('starts the configured number of chat lanes and drains each on shutdown', async () => {
  const config = readConfig({ CHAT_WORKER_CONCURRENCY: '3' })
  const jobs = Array.from({ length: config.chatWorkerConcurrency }, () => deferred<boolean>())
  const controller = new AbortController()
  let index = 0
  const stages = { ...idleStages(), chat: vi.fn(() => jobs[index++]!.promise) }
  let exited = false
  const running = runWorkerStages(stages, controller, { idleDelayMs: 20, chatConcurrency: config.chatWorkerConcurrency }).then(() => { exited = true })
  try {
    expect(stages.chat).toHaveBeenCalledTimes(3)
    controller.abort()
    jobs[0]!.resolve(true)
    await delay(30)
    expect(exited).toBe(false)
  } finally {
    controller.abort()
    for (const job of jobs) job.resolve(true)
    await running
  }
  expect(stages.chat).toHaveBeenCalledTimes(3)
})

it('defaults to two chat lanes and rejects invalid concurrency', () => {
  expect(readConfig({}).chatWorkerConcurrency).toBe(2)
  expect(readConfig({ CHAT_WORKER_CONCURRENCY: '1' }).chatWorkerConcurrency).toBe(1)
  expect(readConfig({ CHAT_WORKER_CONCURRENCY: '8' }).chatWorkerConcurrency).toBe(8)
  for (const value of ['0', '-1', '9', '1.5', 'NaN', ''])
    expect(() => readConfig({ CHAT_WORKER_CONCURRENCY: value })).toThrow('CHAT_WORKER_CONCURRENCY')
})
