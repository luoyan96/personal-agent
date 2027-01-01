import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { transaction } from './database.js'

export const scopedMemoryDirectoryName = 'scoped-memory'
export const memoryScopeKinds = ['personal', 'lab', 'project'] as const
export const memoryDocumentNames = ['memory_log.md', 'memory_current.md'] as const
export type MemoryScope = { kind: typeof memoryScopeKinds[number]; id: string }
type Storage = { blobRoot: string }

const utf8 = (value: string) => Buffer.from(value).toString('utf8') === value
const identifier = z.string().min(1).max(512).refine(utf8)
const statusSchema = z.enum(['active', 'resolved', 'revoked'])
const versionSchema = z.int().positive()
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const metadataSchema = z.strictObject({
  id: identifier,
  version: versionSchema,
  kind: z.enum(['preference', 'decision', 'progress', 'thread', 'note']),
  status: statusSchema,
  title: z.string().max(512).refine(utf8),
  at: z.iso.datetime({ offset: true }),
  source: z.strictObject({ kind: z.enum(['message', 'task', 'manual', 'legacy']), id: identifier }).optional(),
  operation: hashSchema.optional(),
})
const eventSchema = metadataSchema.extend({ text: z.string().max(32_768).refine(utf8) })
export type MemoryEvent = z.infer<typeof eventSchema>

export class MemoryVersionConflict extends Error {
  constructor() { super('MEMORY_VERSION_CONFLICT'); this.name = 'MemoryVersionConflict' }
}

type Revision = { version: number; status: MemoryEvent['status']; digest: string; active?: MemoryEvent }
type LedgerPosition = { offset: number; lastHash: string | null }

const logTitle = '# Memory revision log\n\n'
const currentTitle = '# Current memory\n\n'
const ledgerHeader = (epoch: string) => Buffer.from(`${logTitle}<!-- scoped-memory-ledger:1 ${epoch} -->\n\n`)
const ledgerHeaderLength = ledgerHeader('0'.repeat(36)).length
const commitMarker = (hash: string) => Buffer.from(`<!-- scoped-memory-commit:1 ${hash} -->\n\n`)
const commitMarkerLength = commitMarker('0'.repeat(64)).length
const recordHeader = /^<!-- scoped-memory-event:1 ([\w-]+) (\d+) -->$/
const batchHeader = /^<!-- scoped-memory-batch:1 (\d+) ([a-f0-9]{64}) -->$/

function sha(bytes: Buffer | string) { return createHash('sha256').update(bytes).digest('hex') }
function encoded(value: unknown) { return Buffer.from(JSON.stringify(value)).toString('base64url') }
function decoded(value: string): unknown { return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) }
function failLedger(): never { throw new Error('INVALID_SCOPED_MEMORY_LEDGER') }

function entry(path: string) {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function requireDirectory(path: string) {
  const info = entry(path)
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('INVALID_SCOPED_MEMORY_PATH')
  return info !== undefined
}

function syncDirectory(path: string) {
  // Windows does not allow opening a directory with node:fs. File data is still flushed before rename.
  if (process.platform === 'win32') return
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0))
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

type ScopeKey = { kind: MemoryScope['kind']; scopeHash: string }

function scopeKey(scope: MemoryScope): ScopeKey {
  if (!memoryScopeKinds.includes(scope.kind) || !identifier.safeParse(scope.id).success) throw new Error('INVALID_MEMORY_SCOPE')
  return { kind: scope.kind, scopeHash: sha(scope.id) }
}

function memoryDirectory(config: Storage, { kind, scopeHash }: ScopeKey, create: boolean) {
  if (!requireDirectory(config.blobRoot)) {
    if (!create) return
    mkdirSync(config.blobRoot, { recursive: true, mode: 0o700 })
    requireDirectory(config.blobRoot)
  }
  let parent = realpathSync(config.blobRoot)
  for (const name of [scopedMemoryDirectoryName, kind, scopeHash]) {
    const path = join(parent, name)
    if (!requireDirectory(path)) {
      if (!create) return
      mkdirSync(path, { mode: 0o700 })
      syncDirectory(parent)
    }
    parent = path
  }
  return parent
}

function regular(path: string) {
  const info = entry(path)
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) throw new Error('INVALID_SCOPED_MEMORY_PATH')
  return info
}

function checkedOpen(path: string, flags: number) {
  const previous = regular(path)
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || (previous && (previous.ino !== opened.ino || previous.dev !== opened.dev))) {
      throw new Error('INVALID_SCOPED_MEMORY_PATH')
    }
    return fd
  } catch (error) { closeSync(fd); throw error }
}

function writeAll(fd: number, bytes: Buffer, offset: number) {
  for (let written = 0; written < bytes.length;) {
    const count = writeSync(fd, bytes, written, bytes.length - written, offset + written)
    if (count === 0) throw new Error('SCOPED_MEMORY_SHORT_WRITE')
    written += count
  }
}

function replaceDocument(directory: string, name: typeof memoryDocumentNames[number], bytes: Buffer) {
  const path = join(directory, name)
  const temporary = `${path}.tmp`
  regular(path)
  const fd = checkedOpen(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)
  try { writeAll(fd, bytes, 0); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temporary, path)
  syncDirectory(directory)
}

function eventBody(text: string) { return `    ${text.replaceAll('\n', '\n    ')}` }

function eventHeading(event: Omit<MemoryEvent, 'text'>) {
  const title = event.title.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').replace(/[!-/:-@\[-`{-~]/g, '\\$&')
  return `### ${event.status === 'revoked' ? 'Revoked' : title}\n\n${event.at} · ${event.kind} · ${event.status} · v${event.version}\n\n`
}

function eventMarkdown(event: MemoryEvent) {
  const { text, ...metadata } = event
  const body = eventBody(text)
  return Buffer.from(`<!-- scoped-memory-event:1 ${encoded(metadata)} ${Buffer.byteLength(body)} -->\n\n${eventHeading(metadata)}${body}\n\n`)
}

function preparedEvent(input: MemoryEvent) {
  const event = eventSchema.parse(input)
  if (event.status !== 'revoked') return event
  const { source: _source, ...metadata } = event
  return { ...metadata, title: '', text: '' }
}

function splitRecords(payload: Buffer) {
  const result: MemoryEvent[] = []
  let start = 0
  while (start < payload.length) {
    const lineEnd = payload.indexOf(10, start)
    const header = lineEnd < 0 ? null : recordHeader.exec(payload.toString('ascii', start, lineEnd))
    if (!header) failLedger()
    let metadata: z.infer<typeof metadataSchema>
    try { metadata = metadataSchema.parse(decoded(header[1]!)) } catch { failLedger() }
    const title = Buffer.from(`\n${eventHeading(metadata)}`)
    const bodyStart = lineEnd + 1 + title.length
    const bodyEnd = bodyStart + Number(header[2])
    if (!Number.isSafeInteger(bodyEnd) || bodyEnd + 2 > payload.length || !payload.subarray(lineEnd + 1, bodyStart).equals(title)) failLedger()
    const body = payload.toString('utf8', bodyStart, bodyEnd)
    const lines = body.split('\n')
    if (lines.some(line => !line.startsWith('    ')) || payload[bodyEnd] !== 10 || payload[bodyEnd + 1] !== 10) failLedger()
    const event = preparedEvent({ ...metadata, text: lines.map(line => line.slice(4)).join('\n') })
    if (!eventMarkdown(event).equals(payload.subarray(start, bodyEnd + 2))) failLedger()
    result.push(event)
    start = bodyEnd + 2
  }
  return result
}

function readBytes(fd: number, offset: number, length: number) {
  const bytes = Buffer.alloc(length)
  for (let read = 0; read < length;) {
    const count = readSync(fd, bytes, read, length - read, offset + read)
    if (count === 0) failLedger()
    read += count
  }
  return bytes
}

function readTail(fd: number, size: number, from: LedgerPosition) {
  const bytes = readBytes(fd, from.offset, size - from.offset)
  const events: MemoryEvent[] = []
  let end = 0
  let lastHash = from.lastHash
  while (end < bytes.length) {
    const lineEnd = bytes.indexOf(10, end)
    if (lineEnd < 0) break
    const header = batchHeader.exec(bytes.toString('ascii', end, lineEnd))
    if (!header) failLedger()
    const payloadEnd = lineEnd + 1 + Number(header[1])
    const frameEnd = payloadEnd + commitMarkerLength
    if (!Number.isSafeInteger(frameEnd)) failLedger()
    if (frameEnd > bytes.length) break
    const payload = bytes.subarray(lineEnd + 1, payloadEnd)
    const hash = header[2]!
    if (sha(payload) !== hash || !bytes.subarray(payloadEnd, frameEnd).equals(commitMarker(hash))) failLedger()
    for (const event of splitRecords(payload)) events.push(event)
    end = frameEnd
    lastHash = hash
  }
  return { events, offset: from.offset + end, lastHash }
}

function revision(event: MemoryEvent): Revision {
  return { version: event.version, status: event.status, digest: sha(eventMarkdown(event)), ...(event.status === 'active' ? { active: event } : {}) }
}

function applyRevision(revisions: Map<string, Revision>, event: MemoryEvent) {
  const next = revision(event)
  const previous = revisions.get(event.id)
  if (previous) {
    if (event.version < previous.version) return false
    if (event.version === previous.version) {
      if (next.digest === previous.digest || (previous.status === 'revoked' && next.status !== 'revoked')) return false
      throw new MemoryVersionConflict()
    }
    if (previous.status === 'revoked') throw new MemoryVersionConflict()
  }
  revisions.delete(event.id)
  revisions.set(event.id, next)
  return true
}

function latestActive(revisions: Map<string, Revision>) {
  return [...revisions.values()].flatMap(item => item.active ? [item.active] : [])
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id, 'en'))
}

type RevisionRow = {
  id: string; version: number; kind: MemoryEvent['kind']; status: MemoryEvent['status']
  title: string; text: string; at: string; source_kind: NonNullable<MemoryEvent['source']>['kind'] | null
  source_id: string | null; operation: string | null
}

function fromRow(row: RevisionRow): MemoryEvent {
  const { source_kind, source_id, operation, ...event } = row
  return {
    ...event,
    ...(source_kind && source_id ? { source: { kind: source_kind, id: source_id } } : {}),
    ...(operation ? { operation } : {}),
  }
}

const eventColumns = 'id,version,kind,status,title,text,at,source_kind,source_id,operation'

function scopedEvents(db: DatabaseSync, key: ScopeKey, currentOnly: boolean) {
  const rows = db.prepare(
    currentOnly ? 'SELECT ' + eventColumns + ' FROM scoped_memory_revisions r ' +
      "WHERE scope_kind=? AND scope_hash=? AND status='active' AND NOT EXISTS (" +
      'SELECT 1 FROM scoped_memory_revisions newer WHERE newer.scope_kind=r.scope_kind AND newer.scope_hash=r.scope_hash ' +
      'AND newer.id=r.id AND newer.version>r.version) ORDER BY at DESC,id' :
      'SELECT ' + eventColumns + ' FROM scoped_memory_revisions WHERE scope_kind=? AND scope_hash=? ORDER BY position',
  ).all(key.kind, key.scopeHash) as RevisionRow[]
  const events = rows.map(fromRow)
  return currentOnly ? events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id, 'en')) : events
}

function ensureScope(db: DatabaseSync, key: ScopeKey) {
  db.prepare('INSERT INTO scoped_memory_scopes(kind,scope_hash) VALUES (?,?) ON CONFLICT DO NOTHING').run(key.kind, key.scopeHash)
}

function insertRevision(db: DatabaseSync, key: ScopeKey, event: MemoryEvent) {
  db.prepare('INSERT INTO scoped_memory_revisions(scope_kind,scope_hash,' + eventColumns + ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    key.kind, key.scopeHash, event.id, event.version, event.kind, event.status, event.title, event.text, event.at,
    event.source?.kind ?? null, event.source?.id ?? null, event.operation ?? null,
  )
}

function removeViews(config: Storage, key: ScopeKey) {
  const directory = memoryDirectory(config, key, false)
  if (!directory) return
  for (const name of memoryDocumentNames) {
    for (const path of [join(directory, name), join(directory, name + '.tmp')]) {
      if (regular(path)) unlinkSync(path)
    }
  }
  syncDirectory(directory)
}

export function appendMemoryEvents(db: DatabaseSync, config: Storage, scope: MemoryScope, events: readonly MemoryEvent[], expectedVersions?: ReadonlyMap<string, number>) {
  const inputs = events.map(preparedEvent)
  if (!inputs.length && !expectedVersions?.size) return
  const key = scopeKey(scope)
  const append = () => {
    const latest = db.prepare('SELECT ' + eventColumns + ' FROM scoped_memory_revisions WHERE scope_kind=? AND scope_hash=? AND id=? ORDER BY version DESC LIMIT 1')
    const previous = (id: string) => latest.get(key.kind, key.scopeHash, id) as RevisionRow | undefined
    for (const [id, expected] of expectedVersions ?? []) {
      if ((previous(id)?.version ?? 0) !== expected) throw new MemoryVersionConflict()
    }
    ensureScope(db, key)
    let changed = false
    for (const event of inputs) {
      const old = previous(event.id)
      const revisions = new Map<string, Revision>()
      if (old) revisions.set(event.id, revision(fromRow(old)))
      if (!applyRevision(revisions, event)) continue
      if (event.status === 'revoked') {
        db.prepare('DELETE FROM scoped_memory_revisions WHERE scope_kind=? AND scope_hash=? AND id=?').run(key.kind, key.scopeHash, event.id)
      }
      insertRevision(db, key, event)
      changed = true
    }
    if (changed) {
      // Discard stale copies before publishing a new state. A rollback can leave
      // views absent, and they can always be generated from the committed rows.
      removeViews(config, key)
      db.prepare('UPDATE scoped_memory_scopes SET view_pending=1 WHERE kind=? AND scope_hash=?').run(key.kind, key.scopeHash)
    }
  }
  if (db.isTransaction) append()
  else transaction(db, append)
}

/** Internal data. Callers apply scope and source authorization before use. */
export function readMemoryEvents(db: DatabaseSync, scope: MemoryScope) { return scopedEvents(db, scopeKey(scope), false) }

export function readMemoryCurrent(db: DatabaseSync, scope: MemoryScope) { return scopedEvents(db, scopeKey(scope), true) }

export function readMemoryVersions(db: DatabaseSync, scope: MemoryScope): ReadonlyMap<string, Pick<MemoryEvent, 'version' | 'status'>> {
  const { kind, scopeHash } = scopeKey(scope)
  const rows = db.prepare('SELECT id,max(version) version,status FROM scoped_memory_revisions WHERE scope_kind=? AND scope_hash=? GROUP BY id').all(kind, scopeHash)
  return new Map(rows.map(row => [String(row.id), { version: Number(row.version), status: statusSchema.parse(row.status) }]))
}

/** Drop obsolete projections. The canonical source may publish a corrected version. */
export function discardLegacyMemoryRevisions(db: DatabaseSync, config: Storage, scope: MemoryScope, ids: Iterable<string>) {
  const key = scopeKey(scope)
  const remove = db.prepare(`DELETE FROM scoped_memory_revisions WHERE scope_kind=? AND scope_hash=? AND id=? AND source_kind='legacy'`)
  let changed = false
  for (const id of ids) if (remove.run(key.kind, key.scopeHash, id).changes) changed = true
  if (changed) {
    removeViews(config, key)
    db.prepare('UPDATE scoped_memory_scopes SET view_pending=1 WHERE kind=? AND scope_hash=?').run(key.kind, key.scopeHash)
  }
}

function memoryDirectories(config: Storage) {
  const directories: (ScopeKey & { directory: string })[] = []
  if (!requireDirectory(config.blobRoot)) return directories
  const root = join(realpathSync(config.blobRoot), scopedMemoryDirectoryName)
  if (!requireDirectory(root)) return directories
  for (const kind of memoryScopeKinds) {
    const category = join(root, kind)
    if (!requireDirectory(category)) continue
    for (const scopeHash of readdirSync(category).sort()) {
      if (!hashSchema.safeParse(scopeHash).success) continue
      const directory = join(category, scopeHash)
      if (requireDirectory(directory)) directories.push({ kind, scopeHash, directory })
    }
  }
  return directories
}

function legacyEvents(directory: string) {
  const path = join(directory, 'memory_log.md')
  if (!regular(path)) {
    if (regular(join(directory, 'memory_current.md'))) failLedger()
    return
  }
  const fd = checkedOpen(path, constants.O_RDONLY)
  try {
    const size = fstatSync(fd).size
    if (size < ledgerHeaderLength) failLedger()
    const header = readBytes(fd, 0, ledgerHeaderLength)
    const epoch = header.toString('ascii').slice(logTitle.length + '<!-- scoped-memory-ledger:1 '.length, -6)
    if (!z.uuid().safeParse(epoch).success || !header.equals(ledgerHeader(epoch))) failLedger()
    const tail = readTail(fd, size, { offset: ledgerHeaderLength, lastHash: null })
    const latest = new Map<string, Revision>()
    const committed = tail.events.filter(event => applyRevision(latest, event))
    // A tombstone is final even if a retained legacy frame also contains its old wording.
    return committed.filter(event => latest.get(event.id)?.status !== 'revoked' || event.status === 'revoked')
  } finally { closeSync(fd) }
}

/** Maintenance only, under the exclusive service process guard and a write transaction. */
export function importLegacyMemoryDocuments(db: DatabaseSync, config: Storage) {
  const marker = 'scoped_memory_legacy_import'
  if (db.prepare('SELECT 1 FROM runtime_meta WHERE key=?').get(marker)) return
  const imported = db.prepare('SELECT 1 FROM scoped_memory_scopes WHERE kind=? AND scope_hash=?')
  for (const key of memoryDirectories(config)) {
    if (imported.get(key.kind, key.scopeHash)) continue
    const events = legacyEvents(key.directory)
    if (!events) continue
    ensureScope(db, key)
    for (const event of events) insertRevision(db, key, event)
  }
  db.prepare('INSERT INTO runtime_meta(key,value) VALUES (?,?)').run(marker, '1')
}

function exportScopeDocuments(db: DatabaseSync, config: Storage, key: ScopeKey) {
  const directory = memoryDirectory(config, key, true)!
  const views = renderMemoryEvents(scopedEvents(db, key, false))
  for (const [name, body] of [['memory_log.md', views.log], ['memory_current.md', views.current]] as const) {
    const temporary = join(directory, name + '.tmp')
    if (regular(temporary)) unlinkSync(temporary)
    replaceDocument(directory, name, Buffer.from(body))
  }
  db.prepare('UPDATE scoped_memory_scopes SET view_pending=0 WHERE kind=? AND scope_hash=?').run(key.kind, key.scopeHash)
}

/** Export from committed SQLite state under the database writer lock. */
export function refreshMemoryDocuments(db: DatabaseSync, config: Storage, limit?: number) {
  const query = limit === undefined ? 'SELECT kind,scope_hash FROM scoped_memory_scopes ORDER BY kind,scope_hash'
    : 'SELECT kind,scope_hash FROM scoped_memory_scopes WHERE view_pending=1 ORDER BY kind,scope_hash LIMIT ?'
  const candidates = db.prepare(query).all(...(limit === undefined ? [] : [limit]))
  for (const row of candidates) {
    const key = { kind: row.kind as MemoryScope['kind'], scopeHash: String(row.scope_hash) }
    transaction(db, () => exportScopeDocuments(db, config, key))
  }
  return candidates.length
}

/** A crash or rollback after invalidating a view can leave an already-exported scope without its files. */
export function queueMissingMemoryDocuments(db: DatabaseSync, config: Storage) {
  const update = db.prepare('UPDATE scoped_memory_scopes SET view_pending=1 WHERE kind=? AND scope_hash=?')
  const rows = db.prepare('SELECT kind,scope_hash FROM scoped_memory_scopes WHERE view_pending=0').all()
  for (const row of rows) {
    const key = { kind: row.kind as MemoryScope['kind'], scopeHash: String(row.scope_hash) }
    const directory = memoryDirectory(config, key, false)
    if (!directory || memoryDocumentNames.some(name => !regular(join(directory, name)))) update.run(key.kind, key.scopeHash)
  }
}

export function listMemoryDocuments(config: Storage) {
  return memoryDirectories(config).flatMap(({ kind, scopeHash, directory }) => memoryDocumentNames.flatMap(name => {
    const path = join(directory, name)
    return regular(path) ? [{ kind, scopeHash, name, path }] : []
  }))
}

/** Render after filtering source access by identity. Tombstones suppress every retained revision. */
export function renderMemoryEvents(events: readonly MemoryEvent[]) {
  const revisions = new Map<string, Revision>()
  const revoked = new Set(events.filter(event => event.status === 'revoked').map(event => event.id))
  for (const event of events) if (!revoked.has(event.id)) applyRevision(revisions, event)
  const current = latestActive(revisions)
  const log = events.filter(event => !revoked.has(event.id))
  const render = (event: MemoryEvent) => `${eventHeading(event)}${eventBody(event.text)}\n\n`
  return { current: currentTitle + current.map(render).join(''), log: logTitle + log.map(render).join('') }
}
