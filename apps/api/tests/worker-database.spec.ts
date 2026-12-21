import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { transaction, waitForReplyTransaction } from '../src/database.js'
import { isDatabaseBusy, waitForWorkerDatabase, workerStep } from '../src/worker-database.js'

describe('worker database contention', () => {
  it('waits for another connection without blocking timers, duplicates or partial writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rap-worker-lock-'))
    const db = new DatabaseSync(join(dir, 'db')), other = new DatabaseSync(join(dir, 'db'))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1; CREATE TABLE receipts(id TEXT PRIMARY KEY)')
      other.exec('BEGIN IMMEDIATE')
      timer = setTimeout(() => other.exec('ROLLBACK'), 150)
      let writes = 0
      await waitForWorkerDatabase(() => transaction(db, () => { writes++; db.prepare('INSERT INTO receipts VALUES (?)').run('one') }))
      expect(writes).toBe(1)
      expect(db.prepare('SELECT count(*) n FROM receipts').get()?.n).toBe(1)
    } finally { clearTimeout(timer); other.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
  it('bounds retries and never masks unrelated failures or retries a model operation', async () => {
    const busy = Object.assign(new Error('private SQL'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
    await expect(waitForWorkerDatabase(() => { throw busy }, 0)).rejects.toBe(busy)
    for (const error of [new Error('database is locked'), Object.assign(new Error('constraint'), { code: 'ERR_SQLITE_ERROR', errcode: 19 })]) {
      expect(isDatabaseBusy(error)).toBe(false)
      const operation = vi.fn(() => { throw error })
      await expect(waitForWorkerDatabase(operation)).rejects.toBe(error)
      expect(operation).toHaveBeenCalledTimes(1)
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await workerStep('IM', async () => { throw busy })).toBe(false)
      expect(log).toHaveBeenCalledWith('WORKER_DATABASE_BUSY_IM')
      await expect(workerStep('CHAT', async () => { throw new TypeError('private data') })).rejects.toMatchObject({ message: 'WORKER_STAGE_CHAT' })
    } finally { log.mockRestore() }
  })
})

describe('reply read transaction acquisition', () => {
  it('restores the shared busy timeout during waits, and never executes an aborted or expired request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rap-reply-lock-'))
    const db = new DatabaseSync(join(dir, 'db')), other = new DatabaseSync(join(dir, 'db'))
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=137; CREATE TABLE receipts(id TEXT PRIMARY KEY)')
      const timeout = () => db.prepare('PRAGMA busy_timeout').get()?.timeout
      const operation = vi.fn(() => db.prepare('INSERT INTO receipts VALUES (?)').run('one'))
      other.exec('BEGIN IMMEDIATE')
      const controller = new AbortController()
      const cancelled = waitForReplyTransaction(db, operation, controller.signal)
      expect(timeout()).toBe(137)
      controller.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      expect(timeout()).toBe(137)
      const expired = waitForReplyTransaction(db, operation, new AbortController().signal, 75)
      expect(timeout()).toBe(137)
      await expect(expired).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 5 })
      expect(timeout()).toBe(137)
      other.exec('ROLLBACK')
      expect(operation).not.toHaveBeenCalled()
      await waitForReplyTransaction(db, operation, new AbortController().signal)
      expect(operation).toHaveBeenCalledTimes(1)
      expect(timeout()).toBe(137)
      expect(db.prepare('SELECT count(*) n FROM receipts').get()?.n).toBe(1)
    } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('rolls back and propagates a busy error in the transaction without retrying its body', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA busy_timeout=137; CREATE TABLE receipts(id TEXT PRIMARY KEY)')
      const busy = Object.assign(new Error('database is busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      const operation = vi.fn(() => {
        db.prepare('INSERT INTO receipts VALUES (?)').run('one')
        throw busy
      })
      await expect(waitForReplyTransaction(db, operation, new AbortController().signal)).rejects.toBe(busy)
      expect(operation).toHaveBeenCalledTimes(1)
      expect(db.prepare('SELECT count(*) n FROM receipts').get()?.n).toBe(0)
      expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(137)
    } finally { db.close() }
  })
})
