import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

const migrations = ['001-foundation.sql', '002-collaboration.sql', '003-invitation-decisions.sql', '004-discovery.sql', '005-coordination.sql', '006-execution.sql', '007-authorized-reuse.sql', '008-pilot-operations.sql', '009-invite-registration.sql', '010-lab-invite-management.sql', '011-lab-ai-settings.sql', '012-research-chat.sql', '013-chat-viewer-state.sql', '014-agent-contacts.sql', '015-openim-bridge.sql', '016-personal-accounts-models.sql', '017-agent-connections.sql', '018-personal-assistant.sql', '019-recurring-agent-tasks.sql', '020-social-workspace.sql', '021-private-skills.sql', '022-research-library.sql', '023-feishu-readonly.sql', '024-feishu-library.sql', '025-lab-membership.sql', '026-peer-library.sql', '027-deleted-personal-agents.sql', '028-chat-message-relations.sql', '029-work-context.sql', '030-team-work.sql', '031-task-handoffs.sql', '032-library-index.sql', '033-team-library-repository.sql', '034-personal-work-rules.sql', '035-group-assistant.sql', '036-assistant-feedback.sql', '037-assistant-memories.sql', '038-assistant-memory-topic.sql', '039-assistant-memory-compression-jobs.sql', '040-assistant-projects.sql', '041-assistant-topics.sql', '042-assistant-greetings.sql', '043-agent-consultations.sql', '044-assistant-relationship-memories.sql', '045-assistant-proactive-messages.sql', '046-assistant-literature.sql', '047-assistant-personal-learning.sql', '048-assistant-outreach.sql', '049-assistant-morning-attempt.sql', '050-android-push-devices.sql', '051-android-assistant-push.sql', '052-workbench-literature.sql', '053-assistant-chat-originals.sql', '054-assistant-topic-entries.sql', '055-team-task-tree.sql', '056-task-chain.sql', '057-personal-priorities.sql', '058-dynamic-personal-priorities.sql'].map((name, index) => {
  const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')
  return { version: index + 1, sql, checksum: createHash('sha256').update(sql).digest('hex') }
})
export function openDatabase(path: string, create = false) {
  if (create) mkdirSync(dirname(path), { recursive: true })
  if (!create && !existsSync(path)) throw new Error('Database missing')
  // Startup must not silently create a missing database or apply migrations.
  const db = new DatabaseSync(path, { open: false })
  db.open()
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;')
  return db
}
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  return finishTransaction(db, fn)
}
function finishTransaction<T>(db: DatabaseSync, fn: () => T): T {
  try { const result = fn(); db.exec('COMMIT'); return result } catch (error) { db.exec('ROLLBACK'); throw error }
}
// node:sqlite reports BUSY through ERR_SQLITE_ERROR plus the SQLite result code.
// Do not treat arbitrary errors (or LOCKED/schema/corruption errors) as retryable.
export function isDatabaseBusy(error: unknown): boolean {
  const value = error as { code?: unknown; errcode?: unknown } | null
  return value?.code === 'ERR_SQLITE_ERROR' && typeof value.errcode === 'number' &&
    (value.errcode & 0xff) === 5
}
// Reply reads run reconciliation and lazy contact writes. Keep their existing
// write transaction, but yield the API event loop while another writer holds it.
// Retry only acquisition, before running any authorization or business logic.
export async function waitForReplyTransaction<T>(db: DatabaseSync, fn: () => T, signal: AbortSignal, maxWaitMs = 4000): Promise<T> {
  const deadline = performance.now() + maxWaitMs
  let lastBusy: unknown
  for (;;) {
    signal.throwIfAborted()
    // Readiness may close a busy connection while this request is waiting.
    if (lastBusy && (!db.isOpen || performance.now() >= deadline)) throw lastBusy
    const timeout = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout)
    let acquired = false
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.min(50, Math.floor(deadline - performance.now())))}`)
    try {
      db.exec('BEGIN IMMEDIATE')
      acquired = true
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error
      lastBusy = error
    } finally {
      db.exec(`PRAGMA busy_timeout=${timeout}`)
    }
    if (acquired) return finishTransaction(db, fn)
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw lastBusy
    await delay(Math.min(50, remaining), undefined, { signal })
  }
}
export function migrate(db: DatabaseSync) {
  db.exec('PRAGMA journal_mode=WAL')
  // Rebuilding referenced parent tables requires FK OFF outside the transaction.
  // Validate the complete database before committing and always restore enforcement.
  db.exec('PRAGMA foreign_keys=OFF')
  try { transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT')
    const rows = db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
    if (rows.some((row, index) => row.version !== migrations[index]?.version || row.checksum !== migrations[index]?.checksum)) throw new Error('Unknown migration or checksum mismatch')
    for (const migration of migrations.slice(rows.length)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(migration.version, migration.checksum, new Date().toISOString())
    }
    db.prepare("INSERT INTO runtime_meta VALUES ('signing_key',?) ON CONFLICT(key) DO NOTHING").run(randomBytes(32).toString('hex'))
    if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Migration foreign key check failed')
  }) } finally { db.exec('PRAGMA foreign_keys=ON') }
}
export function checkMigrationHistory(db: DatabaseSync, current = true) {
  const rows = db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
  if (!rows.length || (current && rows.length !== migrations.length) || rows.some((row, index) => row.version !== migrations[index]?.version || row.checksum !== migrations[index]?.checksum)) throw new Error('Migration required')
  return rows
}
export function checkDatabase(db: DatabaseSync) {
  checkMigrationHistory(db)
  if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') throw new Error('WAL required')
  transaction(db, () => {
    db.prepare('INSERT INTO health_probe VALUES (?, ?)').run('readiness', new Date().toISOString())
    if (!db.prepare('SELECT id FROM health_probe WHERE id = ?').get('readiness')) throw new Error('Read failed')
    db.prepare('DELETE FROM health_probe WHERE id = ?').run('readiness')
  })
}
export function seed(db: DatabaseSync, mode: string) {
  if (!['development', 'test'].includes(mode)) throw new Error('Seed forbidden outside development/test')
  transaction(db, () => {
    db.prepare('INSERT INTO labs VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run('lab_synthetic', 'Synthetic lab')
    for (const actor of ['A', 'B', 'C']) db.prepare('INSERT INTO members (id,lab_id,display_name,is_synthetic) VALUES (?,?,?,1) ON CONFLICT(id) DO NOTHING').run(`member_${actor}`, 'lab_synthetic', `Synthetic ${actor}`)
  })
  // No password, login bypass or session is generated.
}
