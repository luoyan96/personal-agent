import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { isDatabaseBusy } from './database.js'
export { isDatabaseBusy } from './database.js'

// The caller must supply a transaction or a read, never a model/network call.
// Each failed transaction has rolled back before this yields to lease timers.
export async function waitForWorkerDatabase<T>(operation: () => T, maxWaitMs = 10000): Promise<T> {
  const deadline = performance.now() + maxWaitMs
  for (;;) {
    try { return operation() } catch (error) {
      if (!isDatabaseBusy(error) || performance.now() >= deadline) throw error
      await delay(50)
    }
  }
}

export async function workerStep(stage: string, operation: () => Promise<boolean>): Promise<boolean> {
  try { return await operation() } catch (cause) {
    if (isDatabaseBusy(cause)) {
      console.error(`WORKER_DATABASE_BUSY_${stage}`)
      return false
    }
    throw new Error(`WORKER_STAGE_${stage}`, { cause })
  }
}
