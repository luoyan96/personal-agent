import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentTurnLive } from '@research-agent-platform/contracts'
import { prepareLiveTurnRevision, waitForLiveTurn } from '../src/live-chat-turn.js'

const timing = vi.hoisted(() => ({ now: 0, afterDelay: (_ms: number) => {} }))
vi.mock('node:perf_hooks', () => ({ performance: { now: () => timing.now } }))
vi.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number, _value: unknown, options: { signal: AbortSignal }) => {
    options.signal.throwIfAborted()
    timing.now += ms
    timing.afterDelay(ms)
    options.signal.throwIfAborted()
  },
}))

// Only the cursor and state are consumed by the waiter; full authorized HTTP
// projections (including deltas and receipts) are covered in continuous-chat.
const snapshot = (cursor: string, status: 'running' | 'queued' | 'succeeded' = 'running', revision = '1') => ({
  data: { turn: { status }, cursor } as AgentTurnLive, revision,
})

beforeEach(() => { timing.now = 0; timing.afterDelay = () => {} })

describe('live snapshot waiting', () => {
  it('probes active turns every 100ms and projects on a turn revision change', async () => {
    const checkedAt: number[] = []
    let version = 1
    const read = () => { checkedAt.push(timing.now); return snapshot(version === 1 ? 'old' : 'new', 'running', String(version)) }
    timing.afterDelay = () => { if (timing.now === 200) version++ }
    const result = await waitForLiveTurn(read, () => String(version), 'old', new AbortController().signal)
    expect(result.data.cursor).toBe('new')
    expect(checkedAt).toEqual([0, 200])
  })

  it('skips full projections on unrelated commits and lease renewals during a live wait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-turn-revision-'))
    const writer = new DatabaseSync(join(dir, 'db.sqlite'))
    try {
      writer.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE chat_turns(id TEXT PRIMARY KEY, status TEXT, fence INTEGER, lease_until INTEGER, document TEXT, request_json TEXT);
        INSERT INTO chat_turns VALUES ('observed','running',1,15000,'{"version":2}','{"continuous":{"revision":1}}');
        INSERT INTO chat_turns VALUES ('other','running',1,15000,'{"version":2}','{"continuous":{"revision":1}}');`)
      const reader = new DatabaseSync(join(dir, 'db.sqlite'), { readOnly: true })
      try {
        const revision = prepareLiveTurnRevision(reader)
        const globalVersion = reader.prepare('PRAGMA data_version')
        const startVersion = Number(globalVersion.get()!.data_version)
        const checkedAt: number[] = []
        const read = () => {
          checkedAt.push(timing.now)
          return snapshot(timing.now < 700 ? 'old' : 'new', 'running', revision('observed'))
        }
        timing.afterDelay = () => {
          writer.exec(`UPDATE chat_turns SET request_json=json_set(request_json,'$.continuous.revision',
            json_extract(request_json,'$.continuous.revision')+1) WHERE id='other';
            UPDATE chat_turns SET lease_until=lease_until+100 WHERE id='observed';`)
          if (timing.now === 700)
            writer.exec("UPDATE chat_turns SET request_json=json_set(request_json,'$.continuous.revision',2) WHERE id='observed'")
        }
        const result = await waitForLiveTurn(read, () => revision('observed'), 'old', new AbortController().signal)
        expect(Number(globalVersion.get()!.data_version)).toBeGreaterThan(startVersion)
        expect(result.data.cursor).toBe('new')
        expect(checkedAt).toEqual([0, 400, 700])
      } finally { reader.close() }
    } finally {
      writer.close()
      rmSync(dir, { recursive: true })
    }
  })

  it('checks time-dependent permission even if the turn revision stays constant', async () => {
    const checkedAt: number[] = []
    const read = () => { checkedAt.push(timing.now); return snapshot(timing.now < 400 ? 'old' : 'expired') }
    const result = await waitForLiveTurn(read, () => '1', 'old', new AbortController().signal)
    expect(result.data.cursor).toBe('expired')
    expect(checkedAt).toEqual([0, 400])
  })

  it('keeps terminal turns at the idle cadence and revalidates before the five-second heartbeat', async () => {
    const checkedAt: number[] = []
    const read = () => { checkedAt.push(timing.now); return snapshot('same', 'succeeded') }
    const result = await waitForLiveTurn(read, () => '1', 'same', new AbortController().signal)
    expect(result.data.cursor).toBe('same')
    expect(checkedAt).toEqual([0, 400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600, 4000, 4400, 4800, 5000])
  })

  it('aborts an unchanged cursor wait without reading again', async () => {
    const controller = new AbortController()
    const read = vi.fn(() => snapshot('same'))
    timing.afterDelay = () => controller.abort()
    await expect(waitForLiveTurn(read, () => '1', 'same', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a negative timer when a revision probe crosses a revalidation deadline', async () => {
    const waits: number[] = []
    timing.afterDelay = ms => { waits.push(ms) }
    let probes = 0
    const version = () => { if (++probes === 1) timing.now += 400; return '1' }
    const read = () => snapshot(timing.now < 400 ? 'old' : 'new')
    await waitForLiveTurn(read, version, 'old', new AbortController().signal)
    expect(waits).toEqual([100, 1])
  })
})
