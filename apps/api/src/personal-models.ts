import { createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  PersonalModelBaseUrl, PersonalModelConfiguration, PersonalModelSettings, PersonalModelKeyPreview, personalModelProviderPresets,
  type ModelProvider, type RequestFor, type ResponseFor,
} from '@research-agent-platform/contracts'
import { validateCustomModelBaseUrl } from '@research-agent-platform/harness-runtime/model-transport'
import type { z } from 'zod'
import type { Actor } from './auth.js'
import { signingKey } from './auth.js'
import { encrypt, decrypt, masterAvailable, labAiRuntime, labApiKey } from './lab-ai-settings.js'
import type { Config } from './config.js'
import { fail } from './errors.js'
import { hasLabMembership } from './lab-access.js'

type Provider = z.infer<typeof ModelProvider>
type Configuration = z.infer<typeof PersonalModelConfiguration>
type Row = {
  id: string; member_id: string; name: string; provider: Provider; model: string; enabled: number;
  encrypted_api_key: string | null; version: number; created_at: string; updated_at: string;
  base_url: string | null; capabilities_json: string | null;
}
type Draft = RequestFor<'createPersonalModel'>['body'] | RequestFor<'probePersonalModel'>['body']

export const personalModelCommands = ['personalModels', 'personalModelKeyPreview', 'createPersonalModel', 'updatePersonalModel', 'deletePersonalModel', 'defaultPersonalModel'] as const
type Command = typeof personalModelCommands[number]
const state = (db: DatabaseSync, actor: Actor) => db.prepare('SELECT * FROM personal_model_settings WHERE member_id=?').get(actor.id)

function owned(db: DatabaseSync, actor: Actor, id: string, modern = true) {
  const row = db.prepare('SELECT * FROM personal_model_configurations WHERE id=? AND member_id=?').get(id, actor.id) as Row | undefined
  if (!row || (!modern && row.provider === 'custom')) fail('NOT_FOUND')
  return row
}

function secretScope(actor: Actor, id: string, provider: Provider, baseUrl: string | null) {
  const scope = `personal-model:${actor.id}:${id}:${provider}`
  return provider === 'custom' ? `${scope}:${baseUrl}` : scope
}

function rowBaseUrl(row: Row) {
  return row.base_url ?? personalModelProviderPresets[row.provider].baseUrl!
}

function draftBaseUrl(body: Draft) {
  if (body.provider !== 'custom') return personalModelProviderPresets[body.provider].baseUrl
  try {
    return PersonalModelBaseUrl.parse(validateCustomModelBaseUrl(body.baseUrl!))
  }
  catch { fail('EXTERNAL_ENDPOINT_UNSAFE') }
}

function rowKey(actor: Actor, row: Row, config: Config) {
  if (!row.encrypted_api_key) fail('MODEL_UNAVAILABLE')
  return decrypt(config, secretScope(actor, row.id, row.provider, row.base_url), row.encrypted_api_key)
}

function capabilities(row: Row): Configuration['capabilities'] {
  return row.capabilities_json ? JSON.parse(row.capabilities_json) : undefined
}

function view(db: DatabaseSync, actor: Actor, row: Row, modern: boolean) {
  return PersonalModelConfiguration.parse({
    id: row.id, name: row.name, provider: row.provider, model: row.model, baseUrl: rowBaseUrl(row), enabled: row.enabled === 1,
    hasApiKey: !!row.encrypted_api_key, isDefault: state(db, actor)?.default_configuration_id === row.id,
    version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
    ...(modern && row.capabilities_json ? { capabilities: capabilities(row) } : {}),
  })
}

export function personalModels(db: DatabaseSync, actor: Actor, config: Config, modern = true) {
  const current = state(db, actor)
  const legacy = hasLabMembership(db, actor.id, actor.labId) && !db.prepare('SELECT 1 FROM personal_spaces WHERE lab_id=?').get(actor.labId)
    && labAiRuntime(db, actor.labId, config).enabled
  const rows = db.prepare('SELECT * FROM personal_model_configurations WHERE member_id=? ORDER BY created_at,id').all(actor.id) as Row[]
  const configurations = rows.filter(row => modern || row.provider !== 'custom').map(row => view(db, actor, row, modern))
  return PersonalModelSettings.parse({
    configurations, version: current?.version ?? 0, platformEnabled: config.aiEnabled && masterAvailable(config),
    defaultConfigurationId: configurations.find(configuration => configuration.isDefault)?.id ?? null,
    source: current ? 'personal' : legacy ? 'legacy_lab' : 'unconfigured', legacyLabAvailable: legacy,
  })
}

export function personalModelRuntime(db: DatabaseSync, actor: Actor, config: Config) {
  const current = state(db, actor)
  if (current) {
    const row = current.default_configuration_id ? owned(db, actor, String(current.default_configuration_id)) : null
    const preset = personalModelProviderPresets.deepseek
    const detected = row && row.provider !== 'deepseek' ? capabilities(row) : undefined
    const nativeTools = row && row.provider !== 'deepseek' ? detected?.tools.status === 'supported' : undefined
    const streaming = detected?.streaming.status === 'supported' ? true : detected?.streaming.status === 'unsupported' ? false : undefined
    return {
      source: 'personal' as const, enabled: config.aiEnabled && masterAvailable(config) && row?.enabled === 1 && !!row.encrypted_api_key,
      disabled: row?.enabled === 0, provider: row?.provider ?? 'deepseek' as Provider, model: row?.model ?? config.model,
      baseUrl: row ? rowBaseUrl(row) : preset.baseUrl, nativeTools, streaming,
      fingerprint: `personal:${current.version}:${row?.id ?? ''}:${row?.version ?? 0}${nativeTools ? ':native-tools' : ''}${streaming === false ? ':nonstream' : ''}`,
      configurationId: row?.id ?? null,
    }
  }
  const legacy = labAiRuntime(db, actor.labId, config)
  const isolated = !!db.prepare('SELECT 1 FROM personal_spaces WHERE lab_id=?').get(actor.labId)
  const version = db.prepare('SELECT version FROM lab_ai_settings WHERE lab_id=?').get(actor.labId)?.version ?? 0
  return {
    source: 'legacy_lab' as const, enabled: !isolated && hasLabMembership(db, actor.id, actor.labId) && legacy.enabled,
    disabled: false, provider: 'deepseek' as Provider, model: legacy.model, baseUrl: personalModelProviderPresets.deepseek.baseUrl,
    nativeTools: undefined, streaming: undefined, fingerprint: `lab:${actor.labId}:${version}:${isolated}`, configurationId: null,
  }
}

export function personalModelKey(db: DatabaseSync, actor: Actor, config: Config) {
  const runtime = personalModelRuntime(db, actor, config)
  if (!runtime.enabled) fail('MODEL_UNAVAILABLE')
  if (runtime.source === 'legacy_lab') return labApiKey(db, actor.labId, config)
  return rowKey(actor, owned(db, actor, runtime.configurationId!), config)
}

function bump(db: DatabaseSync, actor: Actor) {
  db.prepare('INSERT INTO personal_model_settings VALUES (?,NULL,1) ON CONFLICT(member_id) DO UPDATE SET version=version+1').run(actor.id)
}

function saveConfiguration(
  db: DatabaseSync, actor: Actor, config: Config, input: RequestFor<'createPersonalModel' | 'updatePersonalModel'>,
) {
  const id = 'id' in input.params ? input.params.id : undefined
  const body = input.body
  const old = id ? owned(db, actor, id) : undefined
  if (old && (!('expectedVersion' in body) || old.version !== body.expectedVersion)) fail('VERSION_CONFLICT')
  if (!old && Number(db.prepare('SELECT count(*) n FROM personal_model_configurations WHERE member_id=?').get(actor.id)!.n) >= 20) fail('RATE_LIMITED')
  if (body.removeApiKey && (body.apiKey || body.enabled)) fail('VALIDATION_ERROR')
  const baseUrl = draftBaseUrl(body)
  const storedUrl = body.provider === 'custom' ? baseUrl : null
  if (old?.encrypted_api_key && (old.provider !== body.provider || old.base_url !== storedUrl) && !body.apiKey && !body.removeApiKey) fail('VALIDATION_ERROR')
  if (body.enabled && !config.aiEnabled) fail('MODEL_UNAVAILABLE')
  const configurationId = old?.id ?? randomUUID()
  const scope = secretScope(actor, configurationId, body.provider, storedUrl)
  const cipher = body.removeApiKey ? null : body.apiKey ? encrypt(config, scope, body.apiKey) : old?.encrypted_api_key ?? null
  if (body.enabled && !cipher) fail('MODEL_UNAVAILABLE')
  if (body.enabled) decrypt(config, scope, cipher!)
  const at = new Date().toISOString(), first = !state(db, actor)
  if (old) {
    db.prepare(`UPDATE personal_model_configurations SET name=?,provider=?,model=?,enabled=?,encrypted_api_key=?,
      version=version+1,updated_at=?,base_url=?,capabilities_json=NULL WHERE id=?`)
      .run(body.name, body.provider, body.model, body.enabled ? 1 : 0, cipher, at, storedUrl, configurationId)
  } else {
    db.prepare(`INSERT INTO personal_model_configurations
      (id,member_id,name,provider,model,enabled,encrypted_api_key,version,created_at,updated_at,base_url) VALUES (?,?,?,?,?,?,?,1,?,?,?)`)
      .run(configurationId, actor.id, body.name, body.provider, body.model, body.enabled ? 1 : 0, cipher, at, at, storedUrl)
  }
  bump(db, actor)
  if (first && body.enabled && cipher) db.prepare('UPDATE personal_model_settings SET default_configuration_id=? WHERE member_id=?').run(configurationId, actor.id)
  return owned(db, actor, configurationId)
}

export function runPersonalModel(db: DatabaseSync, actor: Actor, name: Command, input: RequestFor<Command>, config: Config, modern = true): unknown {
  if (name === 'personalModels') return { data: personalModels(db, actor, config, modern) }
  const id = 'id' in input.params ? input.params.id : undefined
  if (name === 'personalModelKeyPreview') {
    const row = owned(db, actor, id!, modern)
    let preview: string | null = null
    if (row.encrypted_api_key) {
      const key = rowKey(actor, row, config), outer = key.length >= 16 ? 4 : 2
      preview = key.slice(0, outer) + '•'.repeat(8) + key.slice(-outer)
    }
    return { data: PersonalModelKeyPreview.parse({ configurationId: row.id, version: row.version, hasApiKey: !!row.encrypted_api_key, apiKeyPreview: preview }) }
  }
  const configuring = name === 'createPersonalModel' || name === 'updatePersonalModel'
  const body = input.body
  const key = (input as RequestFor<'createPersonalModel'>).headers['Idempotency-Key']!
  const resource = id ?? actor.id
  const fingerprint = createHmac('sha256', signingKey(db)).update(JSON.stringify({ actor: actor.id, name, id, body })).digest('hex')
  const prior = db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor.id, name, resource, key)
  if (prior) {
    if (prior.request_hash !== fingerprint) fail('IDEMPOTENCY_CONFLICT')
    if (!configuring) return { data: personalModels(db, actor, config, modern) }
    const old = JSON.parse(String(prior.response_json))
    return { data: view(db, actor, owned(db, actor, old.data.id, modern), modern) }
  }
  if (id) owned(db, actor, id, modern)
  if (configuring && !modern && 'provider' in body! && body.provider === 'custom') fail('VALIDATION_ERROR')

  let response: { data: unknown }
  if (configuring) {
    response = { data: view(db, actor, saveConfiguration(db, actor, config, input as RequestFor<'createPersonalModel' | 'updatePersonalModel'>), modern) }
  } else if (name === 'defaultPersonalModel') {
    const body = (input as RequestFor<'defaultPersonalModel'>).body
    if (Number(state(db, actor)?.version ?? 0) !== body.expectedVersion) fail('VERSION_CONFLICT')
    if (body.configurationId) {
      const row = owned(db, actor, body.configurationId, modern)
      if (!config.aiEnabled || row.enabled !== 1) fail('MODEL_UNAVAILABLE')
      rowKey(actor, row, config)
    } else if (!modern) {
      const currentDefault = state(db, actor)?.default_configuration_id
      if (typeof currentDefault === 'string') owned(db, actor, currentDefault, false)
    }
    bump(db, actor)
    db.prepare('UPDATE personal_model_settings SET default_configuration_id=? WHERE member_id=?').run(body.configurationId, actor.id)
    response = { data: personalModels(db, actor, config, modern) }
  } else {
    const row = owned(db, actor, id!, modern)
    if (row.version !== (input as RequestFor<'deletePersonalModel'>).body.expectedVersion) fail('VERSION_CONFLICT')
    db.prepare('UPDATE personal_model_settings SET default_configuration_id=NULL WHERE member_id=? AND default_configuration_id=?').run(actor.id, row.id)
    db.prepare('DELETE FROM personal_model_configurations WHERE id=? AND member_id=?').run(row.id, actor.id)
    bump(db, actor)
    response = { data: personalModels(db, actor, config, modern) }
  }
  const receipt = configuring ? { data: { id: (response.data as Configuration).id } } : { data: {} }
  db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)').run(actor.id, name, resource, key, fingerprint, JSON.stringify(receipt), name === 'createPersonalModel' ? 201 : 200, new Date().toISOString())
  return response
}

export function personalModelProbeVersion(db: DatabaseSync, actor: Actor, body: RequestFor<'probePersonalModel'>['body']) {
  const row = body.configurationId ? owned(db, actor, body.configurationId) : undefined
  if (row && row.version !== body.expectedVersion) fail('VERSION_CONFLICT')
  return row
}

export function preparePersonalModelProbe(db: DatabaseSync, actor: Actor, config: Config, body: RequestFor<'probePersonalModel'>['body']) {
  const baseUrl = draftBaseUrl(body)
  const row = personalModelProbeVersion(db, actor, body)
  const sameEndpoint = row?.provider === body.provider && rowBaseUrl(row) === baseUrl
  if (!body.apiKey && row && !sameEndpoint) fail('VALIDATION_ERROR')
  if (!config.aiEnabled || (!body.apiKey && !row)) fail('MODEL_UNAVAILABLE')
  const apiKey = body.apiKey ?? rowKey(actor, row!, config)
  const saved = row && !body.apiKey && body.model === row.model && body.check === 'capabilities' ? row.id : undefined
  return { baseUrl, apiKey, saved }
}

export function savePersonalModelCapabilities(
  db: DatabaseSync, actor: Actor, configurationId: string, version: number, result: ResponseFor<'probePersonalModel'>['data'],
) {
  const row = owned(db, actor, configurationId)
  if (row.version !== version) fail('VERSION_CONFLICT')
  const capabilityResult = { ...result.capabilities, checkedAt: new Date().toISOString() }
  db.prepare('UPDATE personal_model_configurations SET capabilities_json=? WHERE id=? AND version=?')
    .run(JSON.stringify(capabilityResult), configurationId, version)
}
