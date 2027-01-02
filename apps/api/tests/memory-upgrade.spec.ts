import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { checkDatabase, migrate, openDatabase, seed, transaction } from '../src/database.js'
import { currentHabit, preferenceTopic } from '../src/feedback-queue.js'
import { assistantProactiveSettings } from '../src/assistant-greetings.js'

function buildHistoricalSchema(db: ReturnType<typeof openDatabase>, version: number) {
  const migrationRoot = new URL('../migrations/', import.meta.url)
  const oldFiles = readdirSync(migrationRoot).filter(name => /^\d{3}-/.test(name) && Number(name.slice(0, 3)) <= version).sort()
  expect(oldFiles).toHaveLength(version)
  db.exec('PRAGMA foreign_keys=OFF')
  try {
    transaction(db, () => {
      db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT')
      const insertMigration = db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)')
      for (const name of oldFiles) {
        const sql = readFileSync(new URL(name, migrationRoot), 'utf8')
        const checksum = createHash('sha256').update(sql).digest('hex')
        db.exec(sql)
        insertMigration.run(Number(name.slice(0, 3)), checksum, '2026-11-14T01:07:26Z')
      }
    })
  } finally {
    db.exec('PRAGMA foreign_keys=ON')
  }
  seed(db, 'test')
}

it('upgrades the deployed 036 schema twice without losing habits, revocations, owners, learning settings or queued feedback', () => {
  const folder = mkdtempSync(join(tmpdir(), 'assistant-upgrade-036-'))
  const filename = join(folder, 'research.sqlite')
  let db = openDatabase(filename, true)
  try {
    buildHistoricalSchema(db, 36)
    expect(db.prepare('SELECT checksum FROM schema_migrations WHERE version=36').get()!.checksum).toBe('d79a7e934d65e7ee3f32c547e8c5d0886f6f331b72a582abbe912af310a73eda')
    const at = '2026-11-14T02:00:00Z'
    db.prepare('INSERT INTO runtime_meta VALUES (?,?)').run('signing_key', Buffer.alloc(32, 7).toString('hex'))
    db.prepare('INSERT INTO personal_memory_settings VALUES(?,?,?,?,?)').run('member_A', 1, 'Asia/Shanghai', '{"start":"23:00","end":"07:00"}', 7)
    db.prepare('INSERT INTO personal_memory_settings VALUES(?,?,?,?,?)').run('member_B', 0, 'UTC', null, 3)
    for (const [id, owner, status, content] of [['habit_A', 'member_A', 'confirmed', '先列证据，再讲判断。'], ['habit_B', 'member_B', 'revoked', '已撤回的习惯不能重新生成。']] as const) {
      db.prepare('INSERT INTO personal_memories VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, owner, preferenceTopic, 'general', status, 'feedback', null, content, 4, at, at)
      db.prepare('INSERT INTO personal_memory_revisions VALUES(?,?,?,?)').run(id, 4, JSON.stringify({ id, owner, status, content, version: 4 }), at)
    }
    db.prepare('INSERT INTO chat_contacts VALUES(?,?,?,?,?)').run('agent_old', 'lab_synthetic', 'personal_agent', 'member_A', 'old_assistant')
    for (const [id, status, content] of [['agent_active', 'active', '本助理回复先给结论。'], ['agent_revoked', 'revoked', '这条私人习惯已被撤回。']] as const) {
      db.prepare('INSERT INTO chat_memories VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, 'lab_synthetic', 'private_agent', 'agent_old', 'member_A', status, 3, content, '聊天中形成的习惯：合成证据', at, at)
      db.prepare('INSERT INTO chat_memory_revisions VALUES(?,?,?)').run(id, 3, JSON.stringify({ id, scopeId: 'agent_old', status, content, version: 3 }))
    }
    db.prepare('INSERT INTO chat_conversations VALUES(?,?,?,?,?,?)').run('group_old', 'lab_synthetic', 'member_A', 'group', null, '{"id":"group_old"}')
    db.prepare('INSERT INTO group_dialogue_preferences VALUES(?,?,?)').run('member_A', 'group_old', '组内讨论先列取舍。')
    db.prepare('INSERT INTO assistant_feedback(member_id,lab_id,scope,kind,source_id,available_at,attempts) VALUES(?,?,?,?,?,?,?)').run('member_A', 'lab_synthetic', '', 'planning', 'planning_old', 123456, 2)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_migrations') AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name))
    const snapshot = () => Object.fromEntries(tables.map(name => {
      const columns = name === 'assistant_feedback' ? 'seq,member_id,lab_id,scope,kind,source_id,available_at,attempts' : '*'
      return [name, createHash('sha256').update(JSON.stringify(db.prepare(`SELECT ${columns} FROM "${name}" ORDER BY rowid`).all())).digest('hex')]
    }))
    const before = snapshot()
    const history = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    migrate(db)
    migrate(db)
    checkDatabase(db)
    expect(snapshot()).toEqual(before)
    expect(db.prepare('SELECT * FROM schema_migrations WHERE version<=36 ORDER BY version').all()).toEqual(history)
    expect(db.prepare('SELECT max(version) version FROM schema_migrations').get()!.version).toBe(84)
    expect(db.prepare('SELECT count(*) n FROM assistant_memories').get()!.n).toBe(0)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='assistant_memory_settings'").get()).toBeUndefined()
    expect(db.prepare('SELECT learning_version FROM assistant_feedback').get()?.learning_version).toBeNull()
    expect(currentHabit(db, 'member_A')).toMatchObject({ content: '先列证据，再讲判断。', revoked: false, version: 4, writable: false })
    expect(currentHabit(db, 'member_B')).toMatchObject({ content: '', revoked: true, version: 4 })
    expect(db.prepare("SELECT content FROM group_dialogue_preferences WHERE member_id='member_A' AND conversation_id='group_old'").get()?.content).toBe('组内讨论先列取舍。')
    // Preserve legacy data without sharing a preference with unverifiable sources.
    expect(currentHabit(db, 'member_A', 'group_old')).toMatchObject({content:'',sourceIds:[]})
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1)
    db.close()
    db = openDatabase(filename)
    expect(snapshot()).toEqual(before)
    checkDatabase(db)
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
}, 20000)

it('preserves candidate settings and the greeting schedule independently of the new default', () => {
  const folder = mkdtempSync(join(tmpdir(), 'assistant-upgrade-043-'))
  const db = openDatabase(join(folder, 'research.sqlite'), true)
  try {
    buildHistoricalSchema(db, 43)
    db.prepare('INSERT INTO personal_memory_settings(member_id,candidate_learning,version) VALUES (?,?,?)').run('member_A', 1, 6)
    const conversation = { id: 'personal_old' }
    db.prepare('INSERT INTO chat_conversations VALUES (?,?,?,?,?,?)').run(conversation.id, 'lab_synthetic', 'member_A', 'personal', null, JSON.stringify(conversation))
    const welcome = { id: 'greeting_old', sequence: 1, text: '合成问候证据。' }
    db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run(welcome.id, conversation.id, welcome.sequence, JSON.stringify(welcome))
    const next = '2026-11-28T01:00:00.000Z'
    db.prepare('INSERT INTO assistant_greetings VALUES (?,?,?,?,?)').run('member_A', welcome.id, 'Asia/Shanghai', '2026-11-27', next)
    const history = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    migrate(db); migrate(db); checkDatabase(db)
    expect(db.prepare('SELECT * FROM schema_migrations WHERE version<=43 ORDER BY version').all()).toEqual(history)
    expect(db.prepare('SELECT max(version) version FROM schema_migrations').get()!.version).toBe(84)
    expect(db.prepare('SELECT * FROM assistant_proactive_settings').all()).toEqual([])
    expect(assistantProactiveSettings(db, 'member_A').learnFromChat).toBe(true)
    expect(db.prepare('SELECT candidate_learning,version FROM personal_memory_settings').get()).toEqual({ candidate_learning: 1, version: 6 })
    expect(db.prepare('SELECT welcome_message_id,next_daily_at,last_daily_at,last_morning_attempt_at FROM assistant_greetings').get()).toEqual({ welcome_message_id: welcome.id, next_daily_at: next, last_daily_at: null, last_morning_attempt_at: null })
    expect(db.prepare('SELECT document FROM chat_messages WHERE id=?').get(welcome.id)?.document).toBe(JSON.stringify(welcome))
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
}, 20000)

it('upgrades schema 046 without changing stored learning choices or shortening existing experience retention', () => {
  const folder = mkdtempSync(join(tmpdir(), 'assistant-upgrade-046-'))
  const db = openDatabase(join(folder, 'research.sqlite'), true)
  try {
    buildHistoricalSchema(db, 46)
    const at = '2026-11-29T02:00:00.000Z'
    db.prepare('INSERT INTO assistant_proactive_settings VALUES (?,?,?,?)').run('member_A', 'contextual', 0, 4)
    db.prepare('INSERT INTO assistant_proactive_settings VALUES (?,?,?,?)').run('member_B', 'greeting', 1, 7)
    db.prepare('INSERT INTO chat_contacts VALUES (?,?,?,?,?)').run('agent_old', 'lab_synthetic', 'personal_agent', 'member_A', 'old_assistant')
    db.prepare('INSERT INTO chat_conversations VALUES (?,?,?,?,?,?)').run('personal_old', 'lab_synthetic', 'member_A', 'personal', null, '{"id":"personal_old"}')
    db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('message_old', 'personal_old', 1, '{"id":"message_old"}')
    db.prepare('INSERT INTO assistant_relationship_memories VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('experience_old', 'member_A', 'agent_old', 'personal_old', 'message_old', 'experience', '合成经历', '合成经历的正文', 'active', 0, 0, 2, at, at, '2027-03-29T02:00:00.000Z')
    const before = db.prepare('SELECT * FROM assistant_relationship_memories').all()
    migrate(db); migrate(db); checkDatabase(db)
    expect(db.prepare('SELECT * FROM assistant_relationship_memories').all()).toEqual(before.map(row => ({ ...row, followup_paused: 0 })))
    expect(assistantProactiveSettings(db, 'member_A')).toEqual({ mode: 'contextual', learnFromChat: false, version: 4 })
    expect(assistantProactiveSettings(db, 'member_B')).toEqual({ mode: 'greeting', learnFromChat: true, version: 7 })
    expect(assistantProactiveSettings(db, 'member_C').learnFromChat).toBe(true)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
}, 20000)

it('upgrades schema 073 without reopening expired questions or losing their follow-up pause and withdrawal triggers', () => {
  const folder = mkdtempSync(join(tmpdir(), 'assistant-upgrade-073-'))
  const db = openDatabase(join(folder, 'research.sqlite'), true)
  try {
    buildHistoricalSchema(db, 73)
    db.prepare('INSERT INTO chat_contacts VALUES (?,?,?,?,?)').run('agent_old', 'lab_synthetic', 'personal_agent', 'member_A', 'old_assistant')
    db.prepare('INSERT INTO chat_conversations VALUES (?,?,?,?,?,?)').run('personal_old', 'lab_synthetic', 'member_A', 'personal', null, '{"id":"personal_old"}')
    const day = 86_400_000, future = new Date(Date.now() + day).toISOString(), past = new Date(Date.now() - day).toISOString()
    for (const [index, expires] of [future, past].entries()) {
      const message = `legacy_message_${index}`
      db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run(message, 'personal_old', index + 1, JSON.stringify({ id: message }))
      db.prepare('INSERT INTO assistant_relationship_memories VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(`question_${index}`, 'member_A', 'agent_old', 'personal_old', message, 'open_thread', 'Synthetic question', 'Synthetic evidence',
          'active', 0, 0, 2, past, past, expires, index === 0 ? 1 : 0)
    }
    migrate(db); migrate(db); checkDatabase(db)
    expect(db.prepare('SELECT id,version,expires_at,followup_paused FROM assistant_relationship_memories ORDER BY id').all()).toEqual([
      { id: 'question_0', version: 2, expires_at: null, followup_paused: 1 },
      { id: 'question_1', version: 2, expires_at: past, followup_paused: 0 },
    ])
    db.prepare('INSERT INTO chat_message_retractions VALUES (?,?,?)').run('legacy_message_0', 'member_A', future)
    expect(db.prepare("SELECT status, text, version FROM assistant_relationship_memories WHERE id='question_0'").get())
      .toEqual({ status: 'forgotten', text: null, version: 3 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
