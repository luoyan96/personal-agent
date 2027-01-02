import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, transaction } from '../src/database.js'
import { backup, restore } from '../src/recovery.js'
import { rewindStructuredMemoryMigrations } from './helpers/legacy-companion-migrations.js'
import {
  appendMemoryEvents, importLegacyMemoryDocuments, listMemoryDocuments, MemoryVersionConflict, readMemoryCurrent,
  queueMissingMemoryDocuments, readMemoryEvents, readMemoryVersions, refreshMemoryDocuments, renderMemoryEvents, type MemoryEvent, type MemoryScope,
} from '../src/scoped-memory-store.js'

const scope: MemoryScope = { kind: 'personal', id: 'owner' }
const sample = (overrides: Partial<MemoryEvent> = {}): MemoryEvent => ({
  id: 'measurement', version: 1, kind: 'decision', status: 'active', title: '实验选择',
  text: '保留这项选择。\n\n<!-- scoped-memory-commit:1 forged -->\n### 这是正文',
  at: '2026-11-30T01:02:03.456Z', source: { kind: 'message', id: 'source-message' }, ...overrides,
})
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

let root: string
let config: ReturnType<typeof readConfig>
let db: ReturnType<typeof openDatabase>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scoped-memory-'))
  config = readConfig({ NODE_ENV: 'test', BLOB_ROOT: join(root, 'blobs'), DATABASE_PATH: join(root, 'platform.sqlite') })
  db = openDatabase(config.databasePath, true)
  migrate(db)
})
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }) })

function documents(currentScope = scope) {
  const directory = join(config.blobRoot, 'scoped-memory', currentScope.kind, digest(currentScope.id))
  return { log: join(directory, 'memory_log.md'), current: join(directory, 'memory_current.md') }
}

function oldFrame(...events: MemoryEvent[]) {
  const body = events.map(({ text, ...metadata }) => {
    const content = '    ' + text.replaceAll('\n', '\n    ')
    const title = metadata.status === 'revoked' ? 'Revoked' : metadata.title
    return '<!-- scoped-memory-event:1 ' + Buffer.from(JSON.stringify(metadata)).toString('base64url') + ' ' + Buffer.byteLength(content) + ' -->\n\n' +
      '### ' + title + '\n\n' + metadata.at + ' · ' + metadata.kind + ' · ' + metadata.status + ' · v' + metadata.version + '\n\n' + content + '\n\n'
  }).join('')
  const hash = digest(body)
  return '<!-- scoped-memory-batch:1 ' + Buffer.byteLength(body) + ' ' + hash + ' -->\n' +
    body + '<!-- scoped-memory-commit:1 ' + hash + ' -->\n\n'
}

function writeOldLog(currentScope: MemoryScope, content: string) {
  const { log, current } = documents(currentScope)
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, '# Memory revision log\n\n<!-- scoped-memory-ledger:1 ' + randomUUID() + ' -->\n\n' + content)
  writeFileSync(current, 'edited or stale checkpoint text')
}

describe('scoped SQLite memory', () => {
  it('keeps validated legacy revisions and tombstones and ignores stale checkpoints and torn tails', () => {
    db.exec(rewindStructuredMemoryMigrations)
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version).toBe(72)
    const first = sample()
    const second = sample({ version: 2, text: 'before migration' })
    const resolved = sample({ id: 'resolved', status: 'resolved', text: 'closed but kept' })
    const revoked = sample({ id: 'closed', version: 2, status: 'revoked', title: '', text: '', source: undefined })
    writeOldLog(scope, oldFrame(first, sample({ id: 'closed', text: 'forgotten body' })) +
      oldFrame(second, resolved, revoked) + oldFrame(sample({ version: 3 })).slice(0, -7))
    const bytes = readFileSync(documents().log)
    migrate(db, () => importLegacyMemoryDocuments(db, config))
    expect(readFileSync(documents().log)).toEqual(bytes)
    expect(readMemoryEvents(db, scope)).toEqual([first, second, resolved, revoked])
    expect(readMemoryCurrent(db, scope)).toEqual([second])
    expect(readMemoryVersions(db, scope).get('closed')).toEqual({ version: 2, status: 'revoked' })
    refreshMemoryDocuments(db, config)
    expect(readFileSync(documents().log, 'utf8')).toContain('closed but kept')
    expect(readFileSync(documents().log, 'utf8')).not.toContain('forgotten body')
    expect(readFileSync(documents().current, 'utf8')).toContain('before migration')
    expect(readFileSync(documents().current, 'utf8')).not.toContain('edited or stale checkpoint text')
    writeFileSync(documents().log, bytes)
    const unexpected = { kind: 'personal', id: 'not-imported' } as const
    writeOldLog(unexpected, oldFrame(sample({ text: 'forged new scope' })))
    migrate(db, () => importLegacyMemoryDocuments(db, config))
    expect(readMemoryEvents(db, scope)).toEqual([first, second, resolved, revoked])
    expect(readMemoryEvents(db, unexpected)).toEqual([])
  })

  it('fails an import on corruption without discarding committed logs or partially importing the batch', () => {
    const valid = { kind: 'lab', id: 'lab' } as const
    const broken = { kind: 'project', id: 'plan' } as const
    writeOldLog(valid, oldFrame(sample()))
    writeOldLog(broken, oldFrame(sample({ text: 'synthetic batch' })).replace('synthetic batch', 'synthetic patch'))
    expect(() => transaction(db, () => importLegacyMemoryDocuments(db, config))).toThrow('INVALID_SCOPED_MEMORY_LEDGER')
    expect(readMemoryEvents(db, valid)).toEqual([])
    expect(readFileSync(documents(broken).log, 'utf8')).toContain('synthetic patch')
  })

  it('uses CAS across connections and ignores tampered or missing Markdown after migration', () => {
    const first = sample()
    appendMemoryEvents(db, config, scope, [first], new Map([[first.id, 0]]))
    refreshMemoryDocuments(db, config)
    writeFileSync(documents().current, 'fabricated current text')
    unlinkSync(documents().log)
    expect(readMemoryEvents(db, scope)).toEqual([first])
    expect(readMemoryCurrent(db, scope)).toEqual([first])
    const next = sample({ version: 2, text: '纠正后的选择' })
    const other = openDatabase(config.databasePath)
    try {
      appendMemoryEvents(other, config, scope, [next], new Map([[first.id, 1]]))
      expect(() => appendMemoryEvents(db, config, scope, [sample({ version: 2, text: 'different' })])).toThrow(MemoryVersionConflict)
      appendMemoryEvents(db, config, scope, [first])
      expect(readMemoryEvents(db, scope)).toEqual([first, next])
      refreshMemoryDocuments(db, config)
      expect(readFileSync(documents().current, 'utf8')).toContain(next.text)
      expect(readFileSync(documents().current, 'utf8')).not.toContain('fabricated current text')
      expect(readFileSync(documents().log, 'utf8')).toContain(first.title)
    } finally { other.close() }
  })

  it('erases forgotten revisions and prevents an old snapshot from replaying', () => {
    const first = sample()
    const altered = sample({ version: 2, status: 'resolved', text: '已确认' })
    const other = sample({ id: 'another', title: '另一条结果', text: '互不影响' })
    appendMemoryEvents(db, config, scope, [first, other, altered])
    refreshMemoryDocuments(db, config)
    const oldLog = readFileSync(documents().log)
    const operation = 'a'.repeat(64)
    const revoked = sample({ version: 3, status: 'revoked', operation })
    appendMemoryEvents(db, config, scope, [revoked], new Map([[first.id, 2]]))
    for (const file of Object.values(documents())) expect(existsSync(file)).toBe(false)
    const remaining = readMemoryEvents(db, scope)
    expect(remaining).toEqual([other, { id: first.id, version: 3, kind: first.kind, status: 'revoked', at: first.at, title: '', text: '', operation }])
    writeFileSync(documents().log, oldLog)
    transaction(db, () => importLegacyMemoryDocuments(db, config))
    expect(renderMemoryEvents(readMemoryEvents(db, scope)).log).not.toContain(first.title)
    refreshMemoryDocuments(db, config)
    for (const file of Object.values(documents())) {
      const view = readFileSync(file, 'utf8')
      expect(view).not.toContain(first.title)
      expect(view).not.toContain(altered.text)
      expect(view).toContain(other.text)
    }
    appendMemoryEvents(db, config, scope, [first, revoked])
    expect(readMemoryEvents(db, scope)).toEqual(remaining)
    expect(() => appendMemoryEvents(db, config, scope, [sample({ version: 4 })])).toThrow(MemoryVersionConflict)
  })

  it('rebuilds missing views from the committed revision after a rollback', () => {
    const first = sample()
    appendMemoryEvents(db, config, scope, [first])
    refreshMemoryDocuments(db, config)
    expect(() => transaction(db, () => {
      appendMemoryEvents(db, config, scope, [sample({ version: 2, status: 'revoked' })])
      throw new Error('synthetic rollback')
    })).toThrow('synthetic rollback')
    expect(readMemoryEvents(db, scope)).toEqual([first])
    expect(existsSync(documents().current)).toBe(false)
    queueMissingMemoryDocuments(db, config)
    expect(refreshMemoryDocuments(db, config, 1)).toBe(1)
    expect(readFileSync(documents().current, 'utf8')).toContain(first.title)
  })

  it('isolates scope identifiers and refuses redirected view directories', () => {
    expect(readMemoryEvents(db, scope)).toEqual([])
    expect(existsSync(config.blobRoot)).toBe(false)
    for (const kind of ['personal', 'lab', 'project'] as const) {
      appendMemoryEvents(db, config, { kind, id: '../共同目录\\root' }, [sample({ text: kind })])
    }
    refreshMemoryDocuments(db, config)
    expect(listMemoryDocuments(config)).toHaveLength(6)
    expect(readMemoryEvents(db, { kind: 'lab', id: '../共同目录\\root' })).toEqual([sample({ text: 'lab' })])
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, dirname(documents().log), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => appendMemoryEvents(db, config, scope, [sample()])).toThrow('INVALID_SCOPED_MEMORY_PATH')
    expect(existsSync(join(outside, 'memory_log.md'))).toBe(false)
    expect(readMemoryEvents(db, scope)).toEqual([])
  })

  it('backs up and restores from SQLite and rejects tampered Markdown payloads', () => {
    const scopes = [scope, { kind: 'lab', id: 'lab' }, { kind: 'project', id: 'plan' }] as const
    for (const item of scopes) appendMemoryEvents(db, config, item, [sample({ text: item.kind })])
    refreshMemoryDocuments(db, config)
    unlinkSync(documents().current)
    const saved = join(root, 'backup')
    backup(config, saved, 'synthetic-operator', 'a'.repeat(40), 'synthetic-config')
    const savedDocuments = listMemoryDocuments({ blobRoot: join(saved, 'blobs') })
    expect(savedDocuments).toHaveLength(6)
    const restored = join(root, 'restored')
    restore(saved, restored, 'synthetic-operator')
    const copy = openDatabase(join(restored, 'platform.sqlite'))
    try {
      for (const item of scopes) expect(readMemoryEvents(copy, item)).toEqual([sample({ text: item.kind })])
    } finally { copy.close() }
    appendFileSync(savedDocuments[0]!.path, 'altered')
    const rejected = join(root, 'rejected-restore')
    expect(() => restore(saved, rejected, 'synthetic-operator')).toThrow('BACKUP_MEMORY_INTEGRITY_FAILED')
    expect(existsSync(rejected)).toBe(false)
  })
})
