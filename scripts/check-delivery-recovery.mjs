import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const candidate = fileURLToPath(new URL('../', import.meta.url))
const [baselinePath, baselineSha, candidateSha, mode] = process.argv.slice(2)
assert.ok(process.argv.length === 5 || process.argv.length === 6 && mode === '--working-tree',
  'Usage: node scripts/check-delivery-recovery.mjs <built baseline checkout> <baseline SHA> <candidate SHA> [--working-tree]')
assert.match(baselineSha, /^[a-f0-9]{40}$/)
assert.match(candidateSha, /^[a-f0-9]{40}$/)
const baseline = resolve(baselinePath)
assert.notEqual(resolve(candidate), baseline, 'Use a separate checkout for the baseline build')
for (const [release, sha, allowDirty] of [[baseline, baselineSha, false], [candidate, candidateSha, mode === '--working-tree']]) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: release, encoding: 'utf8', windowsHide: true })
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  assert.equal(git('rev-parse', 'HEAD'), sha, `Declared SHA does not match ${release}`)
  if (!allowDirty) assert.equal(git('status', '--short'), '', `Use a clean checkout for ${release}`)
  for (const entry of ['main.js', 'manage.js', 'recover.js']) {
    assert.ok(existsSync(join(release, 'apps/api/dist', entry)), `Build ${release} first (${entry})`)
  }
}

mkdirSync(join(candidate, '.runtime'), { recursive: true, mode: 0o700 })
const root = mkdtempSync(join(candidate, '.runtime', 'delivery-recovery-'))
console.log(`Synthetic rehearsal directory ${root}`)
const origin = 'http://127.0.0.1:4423'
const config = directory => ({ DATABASE_PATH: join(directory, 'platform.sqlite'), BLOB_ROOT: join(directory, 'blobs') })
const source = config(join(root, 'before-upgrade'))
const base = {
  SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
  NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', APP_ORIGIN: origin, B3_AI_ENABLED: '0',
  OPERATOR_ID: 'synthetic_delivery_drill', ...source,
}
const workHeaders = {
  'x-acceptcat-task-files': 'files-v1', 'x-acceptcat-workbench-jobs': 'jobs-v1',
  'x-acceptcat-workbench-edit': 'html-v1', 'x-acceptcat-file-delegation': 'files-v1',
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = text => Buffer.from(text).toString('base64')
const json = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { integer: String(item) } : item)
const quote = identifier => `"${identifier.replaceAll('"', '""')}"`
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

function cli(release, entry, action, env = {}, expectedError) {
  const result = spawnSync(process.execPath, [join(release, 'apps/api/dist', entry), action], {
    cwd: release, env: { ...base, ...env }, encoding: 'utf8', windowsHide: true, timeout: 25_000,
  })
  if (result.error) throw result.error
  if (expectedError) {
    assert.equal(result.status, 1, `${entry} ${action} should reject the request`)
    assert.ok(result.stderr.includes(expectedError), result.stderr)
    return
  }
  assert.equal(result.status, 0, `${entry} ${action}: ${result.stderr}`)
  return result.stdout.trim()
}

async function withApi(release, storage, run) {
  const child = spawn(process.execPath, [join(release, 'apps/api/dist/main.js')], {
    cwd: release, env: { ...base, ...storage }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const closed = once(child, 'close')
  // `error` can precede `close` if the process fails to launch.
  void closed.catch(() => {})
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  try {
    const address = await new Promise((accept, reject) => {
      const timeout = setTimeout(() => reject(new Error(`API startup timed out: ${stderr}`)), 15_000)
      const fail = error => { clearTimeout(timeout); reject(error) }
      child.once('error', fail)
      child.once('exit', code => fail(new Error(`API exited with ${code}: ${stderr}`)))
      let stdout = ''
      child.stdout.on('data', chunk => {
        stdout += chunk
        const match = /API listening (http:\/\/127\.0\.0\.1:\d+);/.exec(stdout)
        if (match) { clearTimeout(timeout); accept(match[1]) }
      })
    })
    const call = (path, { body, session, method = body === undefined ? 'GET' : 'POST' } = {}) => fetch(`${address}/api/v1/${path}`, {
      method, signal: AbortSignal.timeout(10_000),
      headers: { origin, 'idempotency-key': randomUUID(), ...workHeaders, ...session,
        ...(path.startsWith('work/tasks/personal/') ? { 'x-acceptcat-task-execution': 'v1' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const status = async (path, expected, options) => {
      const response = await call(path, options)
      if (response.status !== expected) assert.equal(response.status, expected, `${path}: ${await response.text()}`)
      return response
    }
    const data = async (path, options, expected = 200) => (await (await status(path, expected, options)).json()).data
    return await run({ status, data })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
}

function databaseSnapshot(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all()
    const tables = {}
    for (const { type, name } of objects) {
      if (type !== 'table' || name === 'schema_migrations') continue
      const statement = db.prepare(`SELECT * FROM ${quote(name)}`)
      statement.setReadBigInts(true)
      const rows = statement.all().map(json).sort()
      tables[name] = { rowCount: rows.length, sha256: sha256(JSON.stringify(rows)) }
    }
    const migrations = db.prepare('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version').all().map(row => ({ ...row }))
    return { objects, tables, migrations }
  } finally { db.close() }
}

function blobSnapshot(directory) {
  return readdirSync(directory).filter(name => name.endsWith('.blob')).sort().map(name => {
    const bytes = readFileSync(join(directory, name))
    return { key: name, size: bytes.length, sha256: sha256(bytes) }
  })
}

function verifyRestore(backupPoint, restored, expected, releaseSha) {
  const history = databaseSnapshot(restored.DATABASE_PATH)
  assert.deepEqual(history.migrations, expected.migrations)
  assert.deepEqual(history.objects, expected.objects)
  const sanitized = new Set(['sessions', 'registration_invites', 'lab_ai_settings', 'personal_model_configurations',
    'personal_model_settings', 'assistant_progress_reviews', 'agent_connections', 'personal_memory_settings',
    'personal_followups', 'im_message_outbox', 'android_assistant_push_jobs', 'registration_work',
    'runtime_meta', 'execution_jobs', 'assistant_memory_compression_jobs', 'outbox', 'maintenance_audit'])
  for (const [table, contents] of Object.entries(expected.tables)) {
    if (!sanitized.has(table)) assert.deepEqual(history.tables[table], contents, `Restore changed ${table}`)
  }
  const manifest = readJson(join(backupPoint, 'manifest.json'))
  assert.deepEqual(manifest.migrations, expected.migrations)
  assert.deepEqual(blobSnapshot(restored.BLOB_ROOT), manifest.files)
  assert.equal(manifest.releaseSha, releaseSha)
  const receipt = readJson(join(restored.BLOB_ROOT, '..', 'restore-receipt.json'))
  assert.equal(receipt.releaseSha, releaseSha)
  assert.equal(receipt.completed, true)
  assert.equal(receipt.sessions, 'revoked')
  assert.equal(receipt.artifacts, manifest.files.length)
  return manifest
}

const accounts = ['owner', 'outsider'].map(actor => ({ username: `synthetic_${actor}`, password: randomBytes(24).toString('hex') }))
async function login(api) {
  return Promise.all(accounts.map(async body => {
    const response = await api.status('auth/login', 200, { body })
    const cookie = response.headers.get('set-cookie').split(';')[0]
    const current = await api.data('auth/session', { session: { cookie } })
    return { cookie, 'x-csrf-token': current.csrfToken }
  }))
}

const originalBytes = '<!doctype html><h1>合成演练原件</h1><p>原始文字。</p>'
const deliveredBytes = '<!doctype html><h1 style="color:purple">合成演练原件</h1><p>经确认的交付。</p>'
const drafts = ['Synthetic working draft v1.', 'Synthetic working draft v2.']
const withdrawnBytes = 'Synthetic withdrawn material.'

async function populate(api) {
  await api.status('health/ready', 200)
  for (const account of accounts) await api.status('auth/register', 201, { body: { ...account, displayName: account.username } })
  const sessions = await login(api)
  const [session] = sessions
  const owner = (path, body, code) => api.data(path, { body, session }, code)
  const conversation = (await owner('chat/personal-conversation', {})).conversation.id
  const messages = `chat/conversations/${conversation}`
  const upload = await owner(`${messages}/agent-files`, { filename: 'sample.html', mediaType: 'text/html',
    contentBase64: encode(originalBytes), text: '把这份网页的标题改成紫色，发回修订稿。' }, 201)
  const id = upload.turn.assistantReceipt.taskId
  const sourceMessage = upload.message.id
  const task = `work/tasks/${id}`
  const setup = `${task}/workbench-setup`
  const work = `work/tasks/personal/${id}/files`
  const first = (await owner(work, { name: 'notes/draft.md', base: null, contentBase64: encode(drafts[0]) })).file
  const second = (await owner(work, { name: first.name, base: { id: first.id, version: first.version }, contentBase64: encode(drafts[1]) })).file
  assert.equal(second.version, 2)
  const requestId = (await owner(task)).workbenchJob.requestId
  const deviceId = randomUUID()
  const lease = await owner(`${setup}?originals=chat-v2&edit=files-v1`, { action: 'claim', deviceId, requestId })
  await owner(`${setup}?originals=chat-v2&edit=files-v1`, { action: 'ready', deviceId, requestId, claimToken: lease.claimToken })
  const original = await api.status(`${setup}/chat-original`, 200, { session, body: { requestId, deviceId, claimToken: lease.claimToken } })
  assert.equal(await original.text(), originalBytes)
  await owner(`${setup}?originals=chat-v2&edit=files-v1`, { action: 'ready', deviceId, requestId,
    claimToken: lease.claimToken, sourceSha256: lease.chatSource.sha256 })
  const execution = `work-execution/personal/${id}`
  const { id: executionId } = await owner(`${execution}/claim`, { deviceId, requestId })
  await owner(`${execution}/report`, { deviceId, requestId, executionId, phase: 'finished' })
  const collection = await owner('research-library/collections', { name: 'Synthetic accepted delivery', scope: 'task_scoped', taskIds: [id] }, 201)
  const file = await owner(`research-library/collections/${collection.id}/files`, { filename: 'accepted.html', mediaType: 'text/html',
    expectedCollectionVersion: collection.version, contentBase64: encode(deliveredBytes) }, 201)
  const download = `research-library/files/${file.id}/content?version=${file.version}`
  const locator = `research-library:${file.id}:v${file.version}:${file.sha256}`
  const submitted = await owner(`${task}/result`, { expectedVersion: (await owner(task)).version, text: '合成执行已经保存文件。',
    workbenchRequestId: requestId, sources: [{ kind: 'note', locator, label: file.filename }] })
  const receiptMessage = submitted.result.messageId
  await owner(`${task}/review`, { expectedVersion: submitted.version, messageId: receiptMessage, decision: 'accept' })
  const privateCollection = await owner('research-library/collections', { name: 'Synthetic withdrawn material', scope: 'owner_private' }, 201)
  const withdrawn = await owner(`research-library/collections/${privateCollection.id}/files`, { filename: 'withdrawn.txt',
    mediaType: 'text/plain', expectedCollectionVersion: privateCollection.version, contentBase64: encode(withdrawnBytes) }, 201)
  await owner(`research-library/files/${withdrawn.id}/withdraw`, { expectedVersion: withdrawn.version })
  return { sessions, messages, task, setup, work, fileId: first.id, sourceMessage, receiptMessage, download, locator,
    withdrawn: `research-library/files/${withdrawn.id}/content?version=${withdrawn.version}` }
}

async function observe(api, fixture, sessions) {
  const [session, outsider] = sessions
  const { messages, task, setup, work, fileId, sourceMessage, receiptMessage, download, locator, withdrawn } = fixture
  const message = `${messages}/messages/${sourceMessage}/details`
  const receipt = `${messages}/messages/${receiptMessage}/details`
  const source = `${setup}/chat-original/${sourceMessage}?originals=chat-v2&edit=files-v1`
  for (const path of [message, receipt, source, task, work, `${work}/${fileId}?version=1`, download, withdrawn]) {
    await api.status(path, 404, { session: outsider })
  }
  await api.status(download, 401)
  await api.status(withdrawn, 404, { session })
  const current = await api.data(task, { session })
  const original = await api.data(source, { session })
  const working = await api.data(work, { session })
  const versions = await Promise.all([1, 2].map(version => api.data(`${work}/${fileId}?version=${version}`, { session })))
  assert.equal(original.sha256, sha256(Buffer.from(originalBytes)))
  assert.deepEqual(versions.map(version => Buffer.from(version.contentBase64, 'base64').toString()), drafts)
  assert.equal(current.result.accepted, true)
  assert.equal(current.result.sources[0].locator, locator)
  assert.equal(await (await api.status(download, 200, { session })).text(), deliveredBytes)
  return { message: await api.data(message, { session }), receipt: await api.data(receipt, { session }), original, working,
    versions, result: current.result }
}

cli(baseline, 'manage.js', 'migrate')
const beforeBackup = join(root, 'before-backup')
const baselineBackupEnv = { BACKUP_PATH: beforeBackup, RELEASE_SHA: baselineSha, CONFIG_REVISION: 'synthetic-baseline' }
const fixture = await withApi(baseline, source, async api => {
  const data = await populate(api)
  cli(baseline, 'recover.js', 'backup', baselineBackupEnv, 'STOP_API_WORKER_AND_MAINTENANCE_FIRST')
  return { ...data, originalProjection: await observe(api, data, data.sessions) }
})
const before = databaseSnapshot(source.DATABASE_PATH)
const beforeBlobs = blobSnapshot(source.BLOB_ROOT)
assert.equal(beforeBlobs.length, 5, 'Fixture must cover chat original, delivery, two working versions, and withdrawn material')
cli(baseline, 'recover.js', 'backup', baselineBackupEnv)
assert.deepEqual(databaseSnapshot(join(beforeBackup, 'database.sqlite')), before)
assert.deepEqual(blobSnapshot(join(beforeBackup, 'blobs')), beforeBlobs)

await withApi(candidate, source, api => api.status('health/ready', 503))
assert.deepEqual(databaseSnapshot(source.DATABASE_PATH), before, 'Startup must leave old schema alone')
cli(candidate, 'manage.js', 'migrate')
const upgraded = databaseSnapshot(source.DATABASE_PATH)
assert.ok(upgraded.migrations.length > before.migrations.length, 'The candidate must contain a migration beyond the baseline')
assert.deepEqual(upgraded.migrations.slice(0, before.migrations.length), before.migrations)
const previousNames = new Set(before.objects.map(object => object.name))
assert.deepEqual(upgraded.objects.filter(object => previousNames.has(object.name)), before.objects)
for (const [table, contents] of Object.entries(before.tables)) {
  assert.deepEqual(upgraded.tables[table], contents, `Migration changed ${table}`)
}
for (const table of ['archived_task_outcomes', 'archived_outcome_reuses']) {
  assert.equal(upgraded.tables[table].rowCount, 0, `Migration must not backfill ${table}`)
}
assert.deepEqual(blobSnapshot(source.BLOB_ROOT), beforeBlobs)
cli(candidate, 'manage.js', 'migrate')
assert.deepEqual(databaseSnapshot(source.DATABASE_PATH), upgraded, 'Second migrate must be a no-op')
await withApi(baseline, source, api => api.status('health/ready', 503))

const afterWrites = await withApi(candidate, source, async api => {
  const health = await api.data('health/ready')
  assert.deepEqual(await observe(api, fixture, fixture.sessions), fixture.originalProjection)
  const [session, outsider] = fixture.sessions
  const message = await api.data(`${fixture.messages}/agent-messages`, {
    session, body: { text: '合成演练升级后新写入的私聊消息。' },
  }, 201)
  const task = await api.data(fixture.task, { session })
  const entry = await api.data(`outcome-archive/tasks/personal/${task.id}`, { session, body: {
    expectedTaskVersion: task.version, source: { id: task.result.deliverableId ?? task.result.messageId, version: task.version },
    scope: 'owner_private', confirm: true,
  } })
  assert.equal(entry.originals[0].locator, fixture.locator)
  const archive = `outcome-archive/${entry.id}`
  await api.data(`${archive}/reuse`, { session, body: { kind: 'method', title: 'Synthetic method', content: 'Preserve the exact source.', confirm: true } })
  await api.status(archive, 404, { session: outsider })
  return { message: `${fixture.messages}/messages/${message.message.id}/details`, archive,
    projection: await api.data(archive, { session }), contractVersion: health.contractVersion }
})

const candidateBackup = join(root, 'candidate-backup')
const candidateSnapshot = databaseSnapshot(source.DATABASE_PATH)
cli(candidate, 'recover.js', 'backup', { BACKUP_PATH: candidateBackup, RELEASE_SHA: candidateSha, CONFIG_REVISION: 'synthetic-candidate' })
assert.deepEqual(databaseSnapshot(join(candidateBackup, 'database.sqlite')), candidateSnapshot)
const restoreRoot = join(root, 'candidate-restored')
cli(candidate, 'recover.js', 'restore', { BACKUP_PATH: candidateBackup, RESTORE_ROOT: restoreRoot })
const restored = config(restoreRoot)
const after = verifyRestore(candidateBackup, restored, candidateSnapshot, candidateSha)
await withApi(candidate, restored, async api => {
  await api.status('health/ready', 200)
  await api.status('auth/session', 401, { session: fixture.sessions[0] })
  const sessions = await login(api)
  assert.deepEqual(await observe(api, fixture, sessions), fixture.originalProjection)
  await api.status(afterWrites.message, 200, { session: sessions[0] })
  await api.status(afterWrites.message, 404, { session: sessions[1] })
  assert.deepEqual(await api.data(afterWrites.archive, { session: sessions[0] }), afterWrites.projection)
  await api.status(afterWrites.archive, 404, { session: sessions[1] })
})

const tampered = join(root, 'tampered-backup')
cpSync(candidateBackup, tampered, { recursive: true })
writeFileSync(join(tampered, 'blobs', after.files[0].key), 'Synthetic damaged attachment.')
const rejected = join(root, 'tampered-rejected')
cli(candidate, 'recover.js', 'restore', { BACKUP_PATH: tampered, RESTORE_ROOT: rejected }, 'BACKUP_INTEGRITY_FAILED')
assert.equal(existsSync(rejected), false)

const rollbackRoot = join(root, 'baseline-rollback')
cli(candidate, 'recover.js', 'restore', { BACKUP_PATH: beforeBackup, RESTORE_ROOT: rollbackRoot }, 'RESTORE_MATCHING_RELEASE_FIRST')
assert.equal(existsSync(rollbackRoot), false)
cli(baseline, 'recover.js', 'restore', { BACKUP_PATH: beforeBackup, RESTORE_ROOT: rollbackRoot })
const rollback = config(rollbackRoot)
verifyRestore(beforeBackup, rollback, before, baselineSha)
await withApi(baseline, rollback, async api => {
  await api.status('health/ready', 200)
  await api.status('auth/session', 401, { session: fixture.sessions[0] })
  const sessions = await login(api)
  assert.deepEqual(await observe(api, fixture, sessions), fixture.originalProjection)
  await api.status(afterWrites.message, 404, { session: sessions[0] })
})
assert.deepEqual(databaseSnapshot(source.DATABASE_PATH), candidateSnapshot, 'Rollback rehearsal must preserve the upgraded database and its new writes')
assert.deepEqual(blobSnapshot(source.BLOB_ROOT), beforeBlobs)

const report = {
  baselineSha, candidateSha, candidateWorkingTree: mode === '--working-tree', candidateContract: afterWrites.contractVersion,
  baselineMigration: before.migrations.at(-1).version, candidateMigration: upgraded.migrations.at(-1).version,
  candidateMigrationChecksum: upgraded.migrations.at(-1).checksum,
  originalTablesVerified: Object.keys(before.tables).length + 1,
  addedSchemaObjects: upgraded.objects.filter(object => !previousNames.has(object.name)).map(({ type, name }) => ({ type, name })),
  attachmentsVerified: beforeBlobs.length, migrationRepeat: 'identical', upgradedAndRestoredPermissions: 'verified',
  rollbackBaselinePermissions: 'verified', archivePermissionsAndReference: 'verified',
  activeBackupRejected: true, tamperedBackupRejected: true, mismatchedReleaseRejected: true, postUpgradeWritesPreserved: true,
}
writeFileSync(join(root, 'result.json'), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify(report, null, 2))
