import { z } from 'zod'
import { Id, Title, Version, Instant, ErrorResponse, errorStatus, data } from './models.js'

export const personalModelCapabilityHeader = 'X-AcceptCat-Personal-Models'
export const personalModelCapabilityVersion = 'custom-v1'
export const personalModelProviderPresets = {
  deepseek: { baseUrl: 'https://api.deepseek.com/anthropic', protocol: 'anthropic-messages', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai-chat-completions' },
  doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', protocol: 'openai-chat-completions' },
  custom: { baseUrl: null, protocol: 'openai-chat-completions' },
} as const

export const ModelProvider = z.enum(['deepseek', 'qwen', 'doubao', 'custom'])
export const ProviderModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
export const PersonalModelId = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]*)*$/)
export const PersonalModelBaseUrl = z.string().max(512).regex(/^https:\/\//i)
const ModelApiKey = z.string().regex(/^[\x21-\x7e]{8,512}$/)

function validProviderSelection(value: { provider: z.infer<typeof ModelProvider>; model?: string; baseUrl?: string }) {
  if (value.provider === 'custom') return !!value.baseUrl
  if (value.baseUrl !== undefined) return false
  if (value.model === undefined) return true
  if (value.provider === 'deepseek') return personalModelProviderPresets.deepseek.models.some(model => model === value.model)
  return ProviderModel.safeParse(value.model).success
}

export const PersonalModelInput = z.strictObject({
  name: Title, provider: ModelProvider, model: PersonalModelId, baseUrl: PersonalModelBaseUrl.optional(),
  enabled: z.boolean(), apiKey: ModelApiKey.optional(), removeApiKey: z.boolean().optional(),
}).refine(validProviderSelection, 'Unsupported provider model or base URL')

export const PersonalModelProbeStatus = z.strictObject({
  status: z.enum(['supported', 'unsupported', 'unknown']),
  reason: z.enum([
    'not_checked', 'model_required', 'in_progress', 'unsafe_endpoint', 'authentication', 'rate_limited',
    'provider_unavailable', 'timeout', 'network_error', 'invalid_response', 'endpoint_unsupported', 'feature_rejected',
  ]).optional(),
})
export const PersonalModelCapabilities = z.strictObject({
  streaming: PersonalModelProbeStatus, structuredOutput: PersonalModelProbeStatus, tools: PersonalModelProbeStatus,
})
export const PersonalModelConfiguration = z.strictObject({
  id: Id, name: Title, provider: ModelProvider, model: PersonalModelId, baseUrl: PersonalModelBaseUrl,
  enabled: z.boolean(), hasApiKey: z.boolean(), isDefault: z.boolean(), version: Version, createdAt: Instant, updatedAt: Instant,
  capabilities: PersonalModelCapabilities.safeExtend({ checkedAt: Instant }).optional(),
})
export const PersonalModelSettings = z.strictObject({
  configurations: z.array(PersonalModelConfiguration).max(20), version: z.number().int().nonnegative(), platformEnabled: z.boolean(),
  defaultConfigurationId: Id.nullable(), source: z.enum(['personal', 'legacy_lab', 'unconfigured']), legacyLabAvailable: z.boolean(),
})
export const PersonalModelKeyPreview = z.strictObject({
  configurationId: Id, version: Version, hasApiKey: z.boolean(),
  apiKeyPreview: z.string().regex(/^[\x21-\x7e]{2,4}•{8}[\x21-\x7e]{2,4}$/).nullable(),
})
export const PersonalModelProbeInput = z.strictObject({
  provider: ModelProvider, model: PersonalModelId.optional(), baseUrl: PersonalModelBaseUrl.optional(), apiKey: ModelApiKey.optional(),
  configurationId: Id.optional(), expectedVersion: Version.optional(),
  check: z.enum(['connection', 'models', 'capabilities']),
}).refine(validProviderSelection, 'Unsupported provider model or base URL')
  .refine(value => Boolean(value.configurationId) === (value.expectedVersion !== undefined), 'Configuration and version must be supplied together')
export const PersonalModelProbeResult = z.strictObject({
  connection: PersonalModelProbeStatus, models: PersonalModelProbeStatus, modelIds: z.array(PersonalModelId).max(100),
  capabilities: PersonalModelCapabilities, persisted: z.boolean(),
})

const empty = z.strictObject({}), id = z.strictObject({ id: Id })
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
function route<P extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  method: 'GET' | 'POST' | 'PATCH', path: string, params: P, body: B, response: R, status: number, rule: string,
) {
  return { method, path: `/api/v1${path}`, stage: 'B5b' as const, implemented: true, access: 'session', status, rule, idempotent: method !== 'GET',
    request: z.strictObject({ params, query: empty, headers: method === 'GET' ? empty : headers, body }), response, errors: ErrorResponse, errorStatuses: errorStatus }
}
export const personalModelRoutes = {
  personalModelKeyPreview: route('GET', '/me/model-configurations/{id}/key-preview', id, z.null(), data(PersonalModelKeyPreview), 200, 'Self-only masked identification for an owned configuration. Returns configuration version and 2+2 or 4+4 outer characters separated by eight masking bullets; never returns the full key or ciphertext. Missing key returns null. Authenticated no-store response; not shared with contacts or model context.'),
  personalModels: route('GET', '/me/model-configurations', empty, z.null(), data(PersonalModelSettings), 200, 'Self-only metadata. Clients opt in to custom configurations and capability evidence with X-AcceptCat-Personal-Models: custom-v1. Personal configurations take precedence over legacy laboratory configuration; isolated public accounts cannot use laboratory credentials.'),
  createPersonalModel: route('POST', '/me/model-configurations', empty, PersonalModelInput, data(PersonalModelConfiguration), 201, 'Self only, max 20. The first ever created configuration becomes default only if enabled with a key; later enabling or creating requires explicit default selection. Encrypted key bound to member, provider and configuration identity, including the canonical base URL for a custom provider. Key omitted means unset.'),
  updatePersonalModel: route('PATCH', '/me/model-configurations/{id}', id, PersonalModelInput.safeExtend({ expectedVersion: Version }), data(PersonalModelConfiguration), 200, 'Self only and exact configuration version. Omitted apiKey preserves the key at the same provider and canonical endpoint; a changed endpoint requires a new key or explicit removal while disabled. Configuration edits invalidate previous capability evidence and fence prior model turns.'),
  deletePersonalModel: route('POST', '/me/model-configurations/{id}/delete', id, z.strictObject({ expectedVersion: Version }), data(PersonalModelSettings), 200, 'Self only and exact version; delete encrypted key and configuration. Default deletion leaves no selected configuration; no automatic fallback to another user or laboratory credential while personal records remain.'),
  defaultPersonalModel: route('POST', '/me/model-configurations/default', empty, z.strictObject({ expectedVersion: z.number().int().nonnegative(), configurationId: Id.nullable() }), data(PersonalModelSettings), 200, 'Self only; expectedVersion is PersonalModelSettings.version. Select an existing enabled configuration with a usable key, or null to clear. Changes fence queued/running older selection, retaining actual usage; explicit personal selection never falls back to a laboratory secret.'),
  probePersonalModel: route('POST', '/me/model-configurations/probe', empty, PersonalModelProbeInput, data(PersonalModelProbeResult), 200, 'Self-only bounded model list or synthetic inference. Uses a draft key or an owned saved key for the same provider, endpoint and version. Capability evidence is persisted only when checked with the exact saved model and saved key.'),
} as const
