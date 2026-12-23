import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnLive } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { turnProgress } from './continuous-chat.js'

// Use the authorized projection, including receipt and visibility changes, to
// detect changes even when the underlying turn version stays the same.
export function readLiveTurn(chat: ChatService, id: string): AgentTurnLive {
  const turn = chat.turn(id)
  const progress = turnProgress(chat, id, true, turn)
  const cursor = createHash('sha256').update(JSON.stringify({ turn, progress })).digest('hex')
  return { turn, progress, cursor }
}

export async function waitForLiveTurn(
  read: () => AgentTurnLive | Promise<AgentTurnLive>,
  databaseVersion: () => number,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<{ data: AgentTurnLive }> {
  const deadline = performance.now() + 5000
  const revalidateMs = 400
  let data: AgentTurnLive | undefined
  let version: number | undefined
  let lastReadAt = 0
  for (;;) {
    signal.throwIfAborted()
    const now = performance.now()
    // Sample before the authorized projection to avoid missing a concurrent
    // commit. A change by either the API writer or an external worker invalidates
    // the snapshot because this read-only connection never performs writes.
    const currentVersion = databaseVersion()
    if (!data || version !== currentVersion || now - lastReadAt >= revalidateMs || now >= deadline) {
      // Revalidate even without a database write, since sessions and worker leases
      // can expire with time alone. No transaction spans the following wait.
      data = await read()
      signal.throwIfAborted()
      version = currentVersion
      lastReadAt = performance.now()
      if (data.cursor !== cursor || lastReadAt >= deadline) return { data }
    }
    // Check committed updates more frequently while a turn can be producing text.
    // A cheap version check suffices between full snapshots when SQLite is idle.
    const pollMs = data.turn.status === 'queued' || data.turn.status === 'running' ? 100 : revalidateMs
    const beforeWait = performance.now()
    const waitMs = Math.max(1, Math.min(pollMs, deadline - beforeWait, revalidateMs - (beforeWait - lastReadAt)))
    await delay(waitMs, undefined, { signal })
  }
}
