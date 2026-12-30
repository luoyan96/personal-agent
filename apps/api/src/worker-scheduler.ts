import { setTimeout as delay } from 'node:timers/promises'

type Stage = () => Promise<boolean | void>

export type WorkerStages = {
  catalog: Stage
  memory: Stage
  topic: Stage
  scopedMemory: Stage
  libraryLearning?: Stage
  priority?: Stage
  invitation: Stage
  reminder: Stage
  greeting: Stage
  project: Stage
  progress?: Stage
  chat: Stage
  execution: Stage
  push?: Stage
  im: Stage
  feedback: Stage
}

async function runOnce(stages: WorkerStages, controller: AbortController) {
  const flights: Promise<boolean | void>[] = []
  const start = (stage?: Stage) => {
    if (!stage || controller.signal.aborted) return Promise.resolve()
    const flight = (async () => stage())()
    flights.push(flight)
    void flight.catch(() => controller.abort())
    return flight
  }
  try {
    // Keep the single-pass maintenance order, including IM publication
    // after chat/execution and the final best-effort background work.
    void start(stages.catalog)
    void start(stages.memory)
    void start(stages.topic)
    void start(stages.scopedMemory)
    const libraryLearning = start(stages.libraryLearning)
    void start(stages.priority)
    await start(stages.invitation)
    await start(stages.reminder)
    const greeting = start(stages.greeting)
    await start(stages.project)
    const progress = start(stages.progress)
    await start(stages.chat)
    await start(stages.execution)
    await greeting
    await progress
    await start(stages.push)
    await start(stages.im)
    void start(stages.feedback)
    await libraryLearning
  } finally {
    controller.abort()
    // Workers may still own a lease or be finalizing a result. Leave their
    // database open until every operation has settled, even after a failure.
    const results = await Promise.allSettled(flights)
    const rejected = results.find(result => result.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
  }
}

export async function runWorkerStages(stages: WorkerStages, controller: AbortController,
  { once = false, idleDelayMs = 1000, chatConcurrency = 1 } = {}) {
  if (once) return runOnce(stages, controller)
  const { signal } = controller
  const run = async (stage: Stage) => {
    // Each lane has one in-flight tick. An awaiting model or network
    // operation never holds up the other services.
    while (!signal.aborted) {
      const worked = await stage()
      if (signal.aborted) break
      try {
        // Yield even after productive ticks. Idle and contended stages
        // poll independently at the normal idle interval.
        await delay(worked ? 0 : idleDelayMs, undefined, { signal })
      } catch (error) {
        if (!signal.aborted) throw error
      }
    }
  }
  const lanes = Object.entries(stages).flatMap(([name, stage]) => stage
    ? Array.from({ length: name === 'chat' ? chatConcurrency : 1 }, () => run(stage))
    : [])
  try {
    await Promise.all(lanes)
  } catch (error) {
    controller.abort()
    await Promise.allSettled(lanes)
    throw error
  }
}
