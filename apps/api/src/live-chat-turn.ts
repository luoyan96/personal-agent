import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { DatabaseSync } from 'node:sqlite'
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

export function prepareLiveTurnRevision(db: DatabaseSync) {
  // Lease renewal alone does not change the projection. A lease that expires
  // without a write is covered by the periodic authorized read.
  const statement = db.prepare(`SELECT json_array(status, fence, json_extract(document, '$.version'),
    json_extract(request_json, '$.continuous.revision'),
    json_extract(request_json, '$.ownerReadProgress.revision')) AS revision FROM chat_turns WHERE id=?`)
  return (id: string) => String(statement.get(id)?.revision ?? '')
}

export async function waitForLiveTurn(
  read: () => { data: AgentTurnLive; revision: string },
  turnRevision: () => string,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<{ data: AgentTurnLive }> {
  const deadline = performance.now() + 5000
  const revalidateMs = 400
  let snapshot: ReturnType<typeof read> | undefined
  let lastReadAt = 0
  for (;;) {
    signal.throwIfAborted()
    const now = performance.now()
    if (!snapshot || now - lastReadAt >= revalidateMs || now >= deadline || snapshot.revision !== turnRevision()) {
      // Permissions, source receipts and lease expiry can change independently
      // of the turn revision. Check them periodically and before every response.
      snapshot = read()
      signal.throwIfAborted()
      lastReadAt = performance.now()
      if (snapshot.data.cursor !== cursor || lastReadAt >= deadline) return { data: snapshot.data }
    }
    // Check committed updates more frequently while a turn can be producing text.
    // Other writers and lease renewals leave this turn's probe unchanged.
    const { status } = snapshot.data.turn
    const pollMs = status === 'queued' || status === 'running' ? 100 : revalidateMs
    const beforeWait = performance.now()
    const waitMs = Math.max(1, Math.min(pollMs, deadline - beforeWait, revalidateMs - (beforeWait - lastReadAt)))
    await delay(waitMs, undefined, { signal })
  }
}
