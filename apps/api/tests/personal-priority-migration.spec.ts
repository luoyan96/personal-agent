import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { migrate, seed } from '../src/database.js'

it('upgrades populated 057 priorities with a migration-time progress clock and preserves owner isolation on replay', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const directory = new URL('../migrations/', import.meta.url)
    db.exec('PRAGMA foreign_keys=OFF; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT')
    for (const name of readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name) && Number(name.slice(0,3)) <= 57).sort()) {
      const sql = readFileSync(new URL(name, directory), 'utf8')
      db.exec(sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(Number(name.slice(0,3)), createHash('sha256').update(sql).digest('hex'), '2026-11-01T00:00:00Z')
    }
    db.exec('PRAGMA foreign_keys=ON')
    seed(db, 'test')
    db.prepare("INSERT INTO labs VALUES ('lab_priority_team','Synthetic priority team')").run()
    for (const member of ['member_A', 'member_B']) {
      db.prepare('INSERT INTO auth_accounts VALUES (?,?,?,0)').run(member, member, 'synthetic fixture only')
      db.prepare("INSERT INTO lab_memberships(lab_id,member_id,status,joined_at) VALUES ('lab_priority_team',?,'active','2026-11-01T00:00:00Z')").run(member)
    }
    db.prepare(`INSERT INTO personal_task_priorities(owner_id,card_id,manual_quadrant,manual_minutes,manual_progress,manual_at,version)
      VALUES ('member_A','same_card','neither',60,0,'2026-11-01T00:00:00Z',2),
             ('member_B','same_card','important_not_urgent',90,45,NULL,3),
             ('member_A','no_progress','urgent_important',120,NULL,'2026-11-01T00:00:00Z',1)`).run()
    const priorities = () => db.prepare('SELECT * FROM personal_task_priorities ORDER BY owner_id,card_id').all()
    // Use the same SQLite clock as migration 058. On Windows the SQLite and
    // JavaScript wall clocks can differ by a millisecond at a rounding boundary.
    const migrationClock = () => Date.parse(String(db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS at").get()!.at))
    const before = priorities(), startedAt = migrationClock()
    migrate(db)
    const finishedAt = migrationClock()
    expect(priorities()).toEqual(before)
    const progress = () => db.prepare('SELECT * FROM personal_priority_progress ORDER BY owner_id,card_id').all()
    const seeded = progress()
    expect(seeded).toEqual([
      { owner_id: 'member_A', card_id: 'same_card', updated_at: expect.any(String) },
      { owner_id: 'member_B', card_id: 'same_card', updated_at: expect.any(String) },
    ])
    for (const row of seeded) {
      expect(String(row.updated_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      expect(Date.parse(String(row.updated_at))).toBeGreaterThanOrEqual(startedAt)
      expect(Date.parse(String(row.updated_at))).toBeLessThanOrEqual(finishedAt)
    }
    const jobs = () => db.prepare('SELECT owner_id,lab_id,next_at,lease_until FROM personal_priority_review_jobs ORDER BY owner_id,lab_id').all()
    const enrolled = ['member_A','member_B'].flatMap(owner_id => ['lab_priority_team','lab_synthetic'].map(lab_id => ({ owner_id, lab_id, next_at: 0, lease_until: 0 })))
    expect(jobs()).toEqual(enrolled)
    migrate(db)
    expect(progress()).toEqual(seeded)
    expect(jobs()).toEqual(enrolled)
    expect(priorities()).toEqual(before)
    expect(db.prepare('SELECT max(version) version FROM schema_migrations').get()!.version).toBe(58)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { db.close() }
})
