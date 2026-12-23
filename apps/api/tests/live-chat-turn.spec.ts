import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTurnLive } from '@research-agent-platform/contracts'
import { waitForLiveTurn } from '../src/live-chat-turn.js'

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
const snapshot = (cursor: string, status: 'running' | 'queued' | 'succeeded' = 'running') => ({
  turn: { status }, cursor,
}) as AgentTurnLive

beforeEach(() => { timing.now = 0; timing.afterDelay = () => {} })

describe('live snapshot waiting', () => {
  it('probes active turns every 100ms and projects only on a commit or repeated authorization check', async () => {
    const checkedAt: number[] = []
    let version = 1
    const read = () => { checkedAt.push(timing.now); return snapshot(version === 1 ? 'old' : 'new') }
    timing.afterDelay = () => { if (timing.now === 200) version++ }
    const result = await waitForLiveTurn(read, () => version, 'old', new AbortController().signal)
    expect(result.data.cursor).toBe('new')
    expect(checkedAt).toEqual([0, 200])
  })

  it('checks time-dependent permission even if the database version stays constant', async () => {
    const checkedAt: number[] = []
    const read = () => { checkedAt.push(timing.now); return snapshot(timing.now < 400 ? 'old' : 'expired') }
    const result = await waitForLiveTurn(read, () => 1, 'old', new AbortController().signal)
    expect(result.data.cursor).toBe('expired')
    expect(checkedAt).toEqual([0, 400])
  })

  it('keeps terminal turns at the idle cadence and revalidates before the five-second heartbeat', async () => {
    const checkedAt: number[] = []
    const read = () => { checkedAt.push(timing.now); return snapshot('same', 'succeeded') }
    const result = await waitForLiveTurn(read, () => 1, 'same', new AbortController().signal)
    expect(result.data.cursor).toBe('same')
    expect(checkedAt).toEqual([0, 400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600, 4000, 4400, 4800, 5000])
  })

  it('aborts an unchanged cursor wait without reading again', async () => {
    const controller = new AbortController()
    const read = vi.fn(() => snapshot('same'))
    timing.afterDelay = () => controller.abort()
    await expect(waitForLiveTurn(read, () => 1, 'same', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a negative timer when a version probe crosses a revalidation deadline', async () => {
    const waits: number[] = []
    timing.afterDelay = ms => { waits.push(ms) }
    let probes = 0
    const version = () => { if (++probes === 2) timing.now += 400; return 1 }
    const read = () => snapshot(timing.now < 400 ? 'old' : 'new')
    await waitForLiveTurn(read, version, 'old', new AbortController().signal)
    expect(waits).toEqual([100, 1])
  })
})
