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
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<{ data: AgentTurnLive }> {
  const deadline = performance.now() + 5000
  for (;;) {
    signal.throwIfAborted()
    // The caller authenticates and opens/closes a read snapshot on each call.
    // No transaction spans a wait; workers can commit in another process.
    const data = await read()
    signal.throwIfAborted()
    const remaining = deadline - performance.now()
    if (data.cursor !== cursor || remaining <= 0) return { data }
    await delay(Math.min(400, remaining), undefined, { signal })
  }
}
