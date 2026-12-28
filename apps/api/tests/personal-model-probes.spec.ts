import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { personalModelCapabilityHeader, personalModelCapabilityVersion, routes, type RouteName } from '@research-agent-platform/contracts'
import { authenticate, csrfToken, hash } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { checkDatabase, migrate, openDatabase, seed } from '../src/database.js'
import { encrypt } from '../src/lab-ai-settings.js'
import { personalModelKey, personalModelRuntime } from '../src/personal-models.js'
import type { PersonalModelProbeTransport } from '../src/personal-model-probes.js'
import { backup, restore } from '../src/recovery.js'
import { createServer } from '../src/server.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
const baseUrl = 'https://models.example.test/openai/v1'
const apiKey = 'synthetic-personal-probe-key'
const custom = { name: 'Synthetic personal configuration', provider: 'custom', model: 'labs/probe-model', baseUrl, enabled: true, apiKey }
const complete = () => Response.json({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] })
const requestBody = (init: RequestInit) => JSON.parse(String(init.body))
const stream = (valid = true) => new Response(
  'data: {"choices":[{"delta":{"content":"O"}}]}\n\ndata: {"choices":[{"delta":{"content":"K"}}]}\n\n' +
    (valid ? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : ''),
  { headers: { 'Content-Type': 'text/event-stream' } },
)
const success = { status: 'supported' }
const supportedCapabilities = { streaming: success, structuredOutput: success, tools: success }

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'rap-model-probes-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const keyPath = join(dir, 'master.key')
  writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(dir, 'db.sqlite'), BLOB_ROOT: join(dir, 'blobs'),
    APP_ORIGIN: 'http://127.0.0.1:4317', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: keyPath })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  return { dir, config, db }
}

function setup(transport?: PersonalModelProbeTransport) {
  const { dir, db, config } = directory()
  migrate(db)
  seed(db, 'test')
  const at = new Date().toISOString(), expires = new Date(Date.now() + 60_000).toISOString()
  const sessions = ['member_A', 'member_B'].map(id => {
    const token = randomBytes(32).toString('hex'), csrf = csrfToken(db, token)
    db.prepare('INSERT INTO auth_accounts VALUES (?,?,?,0)').run(id, id, 'synthetic-test-session')
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,NULL)').run(hash(token), id, hash(csrf), at, expires)
    return { token, csrf }
  })
  const app = createServer(config, { personalModelProbeTransport: transport })
  cleanup.push(() => app.close())
  const call = (name: RouteName, body?: object, options: { id?: string; actor?: number; modern?: boolean; key?: string; csrf?: string } = {}) => {
    const route = routes[name]
    const session = sessions[options.actor ?? 0]
    return app.inject({ method: route.method, url: route.path.replace('{id}', options.id ?? ''),
      headers: { origin: config.origin, ...(session ? { cookie: `rap_session=${session.token}`, 'X-CSRF-Token': options.csrf ?? session.csrf } : {}),
        'Idempotency-Key': options.key ?? randomUUID(), ...(options.modern === false ? {} : { [personalModelCapabilityHeader]: personalModelCapabilityVersion }) },
      payload: body,
    })
  }
  return { dir, db, config, call, actor: () => authenticate(db, sessions[0]!.token) }
}

it('binds the credential to the canonical custom endpoint and projects fixed configurations for old clients', async () => {
  const s = setup()
  const requestUrl = 'https://MODELS.example.test:443/openai/v1/chat/completions/'
  const created = await s.call('createPersonalModel', { ...custom, baseUrl: requestUrl })
  expect(created.statusCode, created.body).toBe(201)
  expect(created.headers[personalModelCapabilityHeader.toLowerCase()]).toBe(personalModelCapabilityVersion)
  const configuration = created.json().data
  expect(configuration).toMatchObject({ baseUrl, hasApiKey: true, isDefault: true, version: 1 })
  expect(created.body).not.toContain(apiKey)
  expect(personalModelKey(s.db, s.actor(), s.config)).toBe(apiKey)
  const settings = (await s.call('personalModels', undefined, { modern: false })).json().data
  expect(settings).toMatchObject({ source: 'personal', configurations: [], defaultConfigurationId: null })
  expect((await s.call('defaultPersonalModel', { configurationId: null, expectedVersion: settings.version }, { modern: false })).statusCode).toBe(404)
  expect((await s.call('personalModelKeyPreview', undefined, { id: configuration.id, modern: false })).statusCode).toBe(404)
  expect((await s.call('createPersonalModel', custom, { modern: false })).statusCode).toBe(400)

  const { apiKey: _, ...keepKey } = custom
  const id = configuration.id
  const changed = 'https://models.example.test/alternate/v1'
  expect((await s.call('updatePersonalModel', { ...keepKey, baseUrl: changed, expectedVersion: 1 }, { id })).statusCode).toBe(400)
  expect((await s.call('updatePersonalModel', { ...keepKey, baseUrl: requestUrl, expectedVersion: 1 }, { id })).statusCode).toBe(200)
  const cipher = s.db.prepare('SELECT encrypted_api_key AS cipher FROM personal_model_configurations WHERE id=?').get(id)!.cipher
  expect(String(cipher)).not.toContain(apiKey)
  s.db.prepare('UPDATE personal_model_configurations SET base_url=? WHERE id=?').run(changed, id)
  expect(() => personalModelKey(s.db, s.actor(), s.config)).toThrow('SERVICE_UNAVAILABLE')
  s.db.prepare('UPDATE personal_model_configurations SET base_url=? WHERE id=?').run(baseUrl, id)
  expect((await s.call('updatePersonalModel', { ...keepKey, baseUrl: changed, expectedVersion: 2, apiKey: 'synthetic-replacement-key' }, { id })).statusCode).toBe(200)
  expect(personalModelKey(s.db, s.actor(), s.config)).toBe('synthetic-replacement-key')
  expect((await s.call('updatePersonalModel', { ...keepKey, enabled: false, removeApiKey: true, expectedVersion: 3, baseUrl }, { id })).json().data).toMatchObject({ baseUrl, hasApiKey: false })
  const key = randomUUID()
  expect((await s.call('deletePersonalModel', { expectedVersion: 4 }, { id, key })).statusCode).toBe(200)
  expect((await s.call('deletePersonalModel', { expectedVersion: 4 }, { id, key })).statusCode).toBe(200)
})

it('requires session, CSRF, ownership, supported URL and same-endpoint key before dispatch; results are sanitized and replayed', async () => {
  const outbound: string[] = []
  const s = setup(async (url, init) => {
    outbound.push(url)
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
    return Response.json({ data: [{ id: 'labs/probe-model' }, { id: 'labs/probe-model' }, { id: 'private name' }, { id: apiKey }] })
  })
  const checks = { check: 'models', provider: 'custom', baseUrl }
  const id = (await s.call('createPersonalModel', custom)).json().data.id
  expect((await s.call('probePersonalModel', { ...checks, apiKey }, { actor: 9 })).statusCode).toBe(401)
  expect((await s.call('probePersonalModel', { ...checks, apiKey }, { csrf: '0'.repeat(64) })).statusCode).toBe(403)
  expect((await s.call('probePersonalModel', { ...checks, configurationId: id, expectedVersion: 1 }, { actor: 1 })).statusCode).toBe(404)
  expect((await s.call('probePersonalModel', { ...checks, configurationId: id, expectedVersion: 2 })).statusCode).toBe(409)
  expect((await s.call('probePersonalModel', { ...checks, configurationId: id, expectedVersion: 1, baseUrl: `${baseUrl}/alternate` })).statusCode).toBe(400)
  for (const baseUrl of ['https://127.0.0.1/v1', 'https://[::ffff:7f00:1]/v1', 'https://foo.local/v1', 'https://models.example.test/v1?a=x', 'https://user:pass@models.example.test/v1']) {
    expect((await s.call('probePersonalModel', { ...checks, apiKey, baseUrl })).json().error.code).toBe('EXTERNAL_ENDPOINT_UNSAFE')
  }
  expect(outbound).toEqual([])
  const key = randomUUID(), payload = { ...checks, configurationId: id, expectedVersion: 1 }
  const listed = await s.call('probePersonalModel', payload, { key })
  expect(listed.statusCode, listed.body).toBe(200)
  expect(listed.json().data).toMatchObject({ models: success, modelIds: ['labs/probe-model'], persisted: false })
  expect(listed.body).not.toContain(apiKey)
  expect((await s.call('probePersonalModel', payload, { key })).json()).toEqual(listed.json())
  expect((await s.call('probePersonalModel', { ...payload, check: 'connection' }, { key })).json().error.code).toBe('IDEMPOTENCY_CONFLICT')
  expect(outbound).toEqual([`${baseUrl}/models`])
})

it('records exact saved native capability from completed synthetic wire probes and clears evidence on edit', async () => {
  const s = setup(async (url, init) => {
    expect(url).toBe(`${baseUrl}/chat/completions`)
    const body = requestBody(init)
    expect(body.model).toBe(custom.model)
    expect(body.messages).toHaveLength(1)
    expect(JSON.stringify(body)).not.toContain(custom.name)
    expect(JSON.stringify(body)).not.toContain(apiKey)
    if (body.stream) {
      expect(body.stream_options).toEqual({ include_usage: true })
      return stream()
    }
    if (body.response_format?.json_schema?.strict === true) return Response.json({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    })
    if (body.tools) return Response.json({ choices: [{ message: { tool_calls: [{
      id: 'synthetic-call', type: 'function', function: { name: 'deepchat_probe_echo', arguments: '{"ok":true}' },
    }] }, finish_reason: 'tool_calls' }] })
    return complete()
  })
  const configuration = (await s.call('createPersonalModel', custom)).json().data
  const probe = { provider: custom.provider, model: custom.model, baseUrl, configurationId: configuration.id, expectedVersion: 1, check: 'capabilities' }
  const initial = personalModelRuntime(s.db, s.actor(), s.config)
  const draft = await s.call('probePersonalModel', { ...probe, apiKey })
  expect(draft.statusCode, draft.body).toBe(200)
  expect(draft.json().data).toMatchObject({ persisted: false, connection: success, capabilities: supportedCapabilities })
  expect(personalModelRuntime(s.db, s.actor(), s.config)).toEqual(initial)
  const saved = await s.call('probePersonalModel', probe)
  expect(saved.json().data).toMatchObject({ persisted: true, connection: success, capabilities: supportedCapabilities })
  expect(personalModelRuntime(s.db, s.actor(), s.config)).toMatchObject({ nativeTools: true, baseUrl })
  expect(personalModelRuntime(s.db, s.actor(), s.config).fingerprint).not.toBe(initial.fingerprint)
  expect((await s.call('personalModels')).json().data.configurations[0]).toMatchObject({ capabilities: { ...supportedCapabilities, checkedAt: expect.any(String) }, version: 1 })
  const source = join(s.dir, 'custom-backup'), target = join(s.dir, 'custom-restored')
  const ciphertext = s.db.prepare('SELECT encrypted_api_key AS cipher FROM personal_model_configurations WHERE id=?').get(configuration.id)!.cipher
  backup(s.config, source, 'synthetic-operator', '0'.repeat(40), 'synthetic')
  expect(restore(source, target, 'synthetic-operator').completed).toBe(true)
  const restored = openDatabase(join(target, 'platform.sqlite'))
  cleanup.push(() => restored.close())
  expect(restored.prepare('SELECT * FROM personal_model_configurations WHERE id=?').get(configuration.id)).toMatchObject({
    base_url: baseUrl, enabled: 0, encrypted_api_key: ciphertext, capabilities_json: null, version: 2,
  })
  const { apiKey: _apiKey, ...keepKey } = custom
  const changed = await s.call('updatePersonalModel', { ...keepKey, name: 'Renamed', expectedVersion: 1 }, { id: configuration.id })
  expect(changed.statusCode, changed.body).toBe(200)
  expect(changed.json().data).not.toHaveProperty('capabilities')
  expect(personalModelRuntime(s.db, s.actor(), s.config).nativeTools).toBe(false)
})

it('distinguishes explicit feature rejection, malformed wire responses, failed authentication and unavailable model lists', async () => {
  let unauthorized = false
  const s = setup(async (url, init) => {
    if (unauthorized) return Response.json({ error: { message: apiKey } }, { status: 401 })
    if (url.endsWith('/models')) return Response.json({ error: { message: apiKey } }, { status: 404 })
    const body = requestBody(init)
    if (body.stream) return stream(false)
    if (body.response_format) return Response.json({ error: { message: 'response_format json_schema is not supported' } }, { status: 400 })
    return complete()
  })
  const connection = { provider: custom.provider, baseUrl, apiKey, model: custom.model }
  const capabilities = await s.call('probePersonalModel', { ...connection, check: 'capabilities' })
  expect(capabilities.json().data).toMatchObject({
    connection: success, capabilities: {
      streaming: { status: 'unknown', reason: 'invalid_response' }, structuredOutput: { status: 'unsupported', reason: 'feature_rejected' },
      tools: { status: 'unknown', reason: 'invalid_response' },
    },
  })
  const models = await s.call('probePersonalModel', { ...connection, check: 'models' })
  expect(models.json().data).toMatchObject({ connection: { status: 'unknown', reason: 'not_checked' }, models: { status: 'unsupported', reason: 'endpoint_unsupported' }, modelIds: [] })
  expect(models.body).not.toContain(apiKey)
  unauthorized = true
  const denied = await s.call('probePersonalModel', { ...connection, check: 'connection' })
  expect(denied.json().data.connection).toEqual({ status: 'unknown', reason: 'authentication' })
  expect(denied.body).not.toContain(apiKey)
})

it('uses fixed endpoints for presets and refuses to attach capabilities when the saved version changes during the probe', async () => {
  let signalStarted = () => {}, release = () => {}
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  let block = true
  const endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  const s = setup(async (url, init) => {
    expect(url).toBe(`${endpoint}/chat/completions`)
    const body = requestBody(init)
    if (body.stream) return Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
    if (body.tools) return Response.json({ choices: [{ message: { tool_calls: [{
      id: 'synthetic-call', type: 'function', function: { name: 'deepchat_probe_echo', arguments: '{"ok":true}' },
    }] }, finish_reason: 'tool_calls' }] })
    if (block && !body.response_format) {
      signalStarted()
      await paused
    }
    return complete()
  })
  const fixed = { name: 'Synthetic Qwen', provider: 'qwen', model: 'qwen-synthetic', enabled: true }
  const id = (await s.call('createPersonalModel', { ...fixed, apiKey })).json().data.id
  const probe = { provider: fixed.provider, model: fixed.model, configurationId: id, check: 'capabilities' }
  const pending = s.call('probePersonalModel', { ...probe, expectedVersion: 1 }).then(result => result)
  await started
  try {
    expect((await s.call('updatePersonalModel', { ...fixed, name: 'Qwen renamed', expectedVersion: 1 }, { id })).statusCode).toBe(200)
  } finally {
    block = false
    release()
  }
  expect((await pending).statusCode).toBe(409)
  expect(personalModelRuntime(s.db, s.actor(), s.config)).toMatchObject({ nativeTools: false, streaming: undefined })
  const checked = await s.call('probePersonalModel', { ...probe, expectedVersion: 2 })
  expect(checked.json().data).toMatchObject({
    persisted: true, capabilities: { streaming: { status: 'unsupported', reason: 'feature_rejected' }, tools: success },
  })
  expect(personalModelRuntime(s.db, s.actor(), s.config)).toMatchObject({ nativeTools: true, streaming: false })
  const visible = (await s.call('personalModels', undefined, { modern: false })).json().data.configurations[0]
  expect(visible).toMatchObject({ provider: 'qwen', baseUrl: endpoint })
  expect(visible).not.toHaveProperty('capabilities')
})

it('upgrades a populated 059 database and restores its credential disabled while preserving its default selection', () => {
  const s = directory()
  const migrationDirectory = new URL('../migrations/', import.meta.url)
  s.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT')
  const at = new Date().toISOString()
  for (const filename of readdirSync(migrationDirectory).filter(name => /^\d{3}-.+\.sql$/.test(name) && Number(name.slice(0, 3)) <= 59).sort()) {
    const sql = readFileSync(new URL(filename, migrationDirectory), 'utf8')
    s.db.exec(sql)
    s.db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(Number(filename.slice(0, 3)), createHash('sha256').update(sql).digest('hex'), at)
  }
  s.db.exec('PRAGMA foreign_keys=ON')
  seed(s.db, 'test')
  const actor = { id: 'member_A', labId: 'lab_synthetic', expiresAt: at, csrfHash: '' }
  const id = 'legacy-config'
  const ciphertext = encrypt(s.config, `personal-model:${actor.id}:${id}:qwen`, apiKey)
  s.db.prepare('INSERT INTO personal_model_configurations VALUES (?,?,?,?,?,1,?,2,?,?)').run(id, actor.id, 'Legacy synthetic', 'qwen', 'qwen-synthetic', ciphertext, at, at)
  s.db.prepare('INSERT INTO personal_model_settings VALUES (?,?,3)').run(actor.id, id)
  migrate(s.db)
  migrate(s.db)
  checkDatabase(s.db)
  expect(s.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(personalModelKey(s.db, actor, s.config)).toBe(apiKey)
  expect(personalModelRuntime(s.db, actor, s.config)).toMatchObject({ configurationId: id, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', nativeTools: false })
  const source = join(s.dir, 'backup'), target = join(s.dir, 'restored')
  backup(s.config, source, 'synthetic-operator', '0'.repeat(40), 'synthetic')
  expect(restore(source, target, 'synthetic-operator').completed).toBe(true)
  const restored = openDatabase(join(target, 'platform.sqlite'))
  cleanup.push(() => restored.close())
  checkDatabase(restored)
  expect(restored.prepare('SELECT enabled,encrypted_api_key,version FROM personal_model_configurations WHERE id=?').get(id)).toMatchObject({
    enabled: 0, encrypted_api_key: ciphertext, version: 3,
  })
  expect(restored.prepare('SELECT default_configuration_id,version FROM personal_model_settings WHERE member_id=?').get(actor.id)).toMatchObject({
    default_configuration_id: id, version: 4,
  })
  expect(() => personalModelKey(restored, actor, s.config)).toThrow('MODEL_UNAVAILABLE')
})
