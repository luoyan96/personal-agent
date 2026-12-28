import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { PersonalModelId, ProviderModel, personalModelProviderPresets, type RequestFor, type ResponseFor } from '@research-agent-platform/contracts'
import { secureCustomModelFetch } from '@research-agent-platform/harness-runtime/model-transport'
import { signingKey, type Actor } from './auth.js'
import type { Config } from './config.js'
import { fail } from './errors.js'
import { personalModelProbeVersion, preparePersonalModelProbe, savePersonalModelCapabilities } from './personal-models.js'

type ProbeRequest = RequestFor<'probePersonalModel'>
type ProbeResponse = ResponseFor<'probePersonalModel'>
type Result = ProbeResponse['data']
type Status = Result['connection']
type Reason = NonNullable<Status['reason']>
type Feature = keyof Result['capabilities']
export type PersonalModelProbeTransport = (url: string, init: RequestInit) => Promise<Response>

const deadlineMs = 8_000
const command = 'probePersonalModel'
const toolName = 'deepchat_probe_echo'
const replyPrompt = 'Reply briefly with the word OK.'
const structurePrompt = 'Set the value of ok to true.'
const toolPrompt = `Call ${toolName} with ok set to true.`
const objectSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
const supported: Status = { status: 'supported' }
const unknown = (reason: Reason): Status => ({ status: 'unknown', reason })
const unsupported = (reason: Reason): Status => ({ status: 'unsupported', reason })
const blank = (): Result => ({
  connection: unknown('not_checked'), models: unknown('not_checked'), modelIds: [],
  capabilities: { streaming: unknown('not_checked'), structuredOutput: unknown('not_checked'), tools: unknown('not_checked') },
  persisted: false,
})

const chatMessage = z.object({ content: z.string().nullish(), tool_calls: z.array(z.object({
  id: z.string().min(1).max(256), type: z.literal('function'), function: z.object({ name: z.string(), arguments: z.string() }),
})).nullish() })
const chatAnswer = z.object({ choices: z.tuple([z.object({
  message: chatMessage, finish_reason: z.string().nullish(),
})]) })
const anthropicBlock = z.object({ type: z.string(), text: z.string().optional(), id: z.string().optional(), name: z.string().optional(), input: z.unknown().optional() })
const anthropicAnswer = z.object({ type: z.literal('message'), role: z.literal('assistant'), content: z.array(anthropicBlock), stop_reason: z.string().nullish() })
const probeValue = z.strictObject({ ok: z.literal(true) })
const modelList = z.object({ data: z.array(z.object({ id: z.string() })) })

type Job = { baseUrl: string; apiKey: string; saved?: string; body: ProbeRequest['body']; requestKey: string }

export function beginPersonalModelProbe(db: DatabaseSync, actor: Actor, config: Config, input: ProbeRequest): { cached: ProbeResponse } | { job: Job } {
  personalModelProbeVersion(db, actor, input.body)
  const requestKey = input.headers['Idempotency-Key']!
  const fingerprint = createHmac('sha256', signingKey(db)).update(JSON.stringify(input.body)).digest('hex')
  const row = db.prepare('SELECT request_hash,response_json,created_at FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(actor.id, command, actor.id, requestKey)
  if (row) {
    if (row.request_hash !== fingerprint) fail('IDEMPOTENCY_CONFLICT')
    const cached = JSON.parse(String(row.response_json)) as ProbeResponse
    if (cached.data.connection.reason === 'in_progress' && Date.now() - Date.parse(String(row.created_at)) > deadlineMs * 2 + 1_000) {
      return { cached: { data: { ...blank(), connection: unknown('timeout') } } }
    }
    return { cached }
  }
  const recent = db.prepare('SELECT count(*) n FROM idempotency_results WHERE actor_id=? AND command=? AND created_at>?')
    .get(actor.id, command, new Date(Date.now() - 60_000).toISOString())!
  if (Number(recent.n) >= 5) fail('RATE_LIMITED')
  const prepared = preparePersonalModelProbe(db, actor, config, input.body)
  const receipt = { data: { ...blank(), connection: unknown('in_progress') } }
  db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
    .run(actor.id, command, actor.id, requestKey, fingerprint, JSON.stringify(receipt), 200, new Date().toISOString())
  return { job: { ...prepared, requestKey, body: input.body } }
}

export function finishPersonalModelProbe(db: DatabaseSync, actor: Actor, job: Job, data: Result): ProbeResponse {
  personalModelProbeVersion(db, actor, job.body)
  if (job.saved && data.connection.status === 'supported') {
    savePersonalModelCapabilities(db, actor, job.saved, job.body.expectedVersion!, data)
    data = { ...data, persisted: true }
  }
  const response = { data }
  db.prepare('UPDATE idempotency_results SET response_json=? WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .run(JSON.stringify(response), actor.id, command, actor.id, job.requestKey)
  return response
}

async function readBounded(response: Response, maxBytes: number) {
  if (!response.body) return ''
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('PROVIDER_PROTOCOL_ERROR')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) }
  catch { return null }
}

function featureWasRejected(detail: string, feature?: Feature) {
  if (!feature) return false
  const key = { streaming: /stream(?:ing)?/i, structuredOutput: /response_format|json_schema|output_config|structured outputs?/i,
    tools: /tool_choice|tools?|function calling/i }[feature]
  return key.test(detail) && /not supported|unsupported|not implemented|unrecognized|unknown (?:field|parameter)/i.test(detail)
}

async function rejected(response: Response, listing: boolean, feature?: Feature): Promise<Status> {
  if (response.status === 401 || response.status === 403) return unknown('authentication')
  if (response.status === 429) return unknown('rate_limited')
  if (response.status >= 300 && response.status < 400) return unknown('unsafe_endpoint')
  if (listing && [404, 405, 501].includes(response.status)) return unsupported('endpoint_unsupported')
  if (response.status >= 500) return unknown('provider_unavailable')
  if (response.status === 400 || response.status === 422) {
    const error = z.object({ error: z.object({ code: z.string().nullish(), param: z.string().nullish(), message: z.string().nullish() }) })
      .safeParse(parseJson(await readBounded(response, 8_192)))
    const detail = error.success ? Object.values(error.data.error).filter(Boolean).join(' ') : ''
    if (featureWasRejected(detail, feature)) return unsupported('feature_rejected')
  }
  return unknown('provider_unavailable')
}

function probeBody(model: string, anthropic: boolean, feature?: Feature) {
  const text = feature === 'structuredOutput' ? structurePrompt : feature === 'tools' ? toolPrompt : replyPrompt
  const body = { model, max_tokens: 256, messages: [{ role: 'user', content: text }], stream: feature === 'streaming',
    ...(!anthropic && feature === 'streaming' ? { stream_options: { include_usage: true } } : {}) }
  if (feature === 'structuredOutput') {
    return anthropic
      ? { ...body, output_config: { format: { type: 'json_schema', schema: objectSchema } } }
      : { ...body, response_format: { type: 'json_schema', json_schema: { name: 'probe_status', strict: true, schema: objectSchema } } }
  }
  if (feature === 'tools') {
    const description = 'A synthetic capability check. Reports the given boolean.'
    return anthropic
      ? { ...body, tools: [{ name: toolName, description, input_schema: objectSchema }] }
      : { ...body, tools: [{ type: 'function', function: { name: toolName, description, parameters: objectSchema } }] }
  }
  return body
}

function validCompletion(text: string, anthropic: boolean, feature?: Feature) {
  const decoded = parseJson(text)
  if (anthropic) {
    const answer = anthropicAnswer.safeParse(decoded)
    if (!answer.success) return false
    const { content, stop_reason } = answer.data
    if (feature === 'tools') {
      const calls = content.filter(block => block.type === 'tool_use')
      return stop_reason === 'tool_use' && calls.length === 1 && !!calls[0]!.id && calls[0]!.name === toolName
        && probeValue.safeParse(calls[0]!.input).success
    }
    const reply = content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
    if (feature === 'structuredOutput') return stop_reason === 'end_turn' && probeValue.safeParse(parseJson(reply)).success
    return Boolean(reply.trim()) && (stop_reason === 'end_turn' || stop_reason === 'stop_sequence' || stop_reason === 'max_tokens')
  }
  const answer = chatAnswer.safeParse(decoded)
  if (!answer.success) return false
  const { message, finish_reason } = answer.data.choices[0]
  if (feature === 'tools') {
    const calls = message.tool_calls
    return finish_reason === 'tool_calls' && calls?.length === 1 && calls[0]!.function.name === toolName
      && probeValue.safeParse(parseJson(calls[0]!.function.arguments)).success
  }
  const reply = message.content ?? ''
  if (feature === 'structuredOutput') return finish_reason === 'stop' && probeValue.safeParse(parseJson(reply)).success
  return Boolean(reply.trim()) && (finish_reason === 'stop' || finish_reason === 'length')
}

function validStream(text: string, anthropic: boolean) {
  const streamEvent = z.object({ type: z.string().optional(), delta: z.object({ type: z.string().optional(), text: z.string().optional() }).optional(),
    choices: z.array(z.object({ delta: z.object({ content: z.string().nullish() }).optional(), finish_reason: z.string().nullish() })).optional(),
    error: z.unknown().optional(),
  })
  let hasDelta = false, terminal = false, done = false
  for (const event of text.split(/(?:\r?\n){2,}/)) {
    const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!payload) continue
    if (done) return false
    if (!anthropic && payload === '[DONE]') { done = true; continue }
    const parsed = streamEvent.safeParse(parseJson(payload))
    if (!parsed.success || parsed.data.error || parsed.data.type === 'error') return false
    if (anthropic) {
      if (parsed.data.type === 'content_block_delta' && parsed.data.delta?.type === 'text_delta' && parsed.data.delta.text?.trim()) hasDelta = true
      if (parsed.data.type === 'message_stop') done = true
    } else {
      if (parsed.data.choices?.some(choice => choice.delta?.content?.trim())) hasDelta = true
      if (parsed.data.choices?.some(choice => choice.finish_reason === 'stop' || choice.finish_reason === 'length')) terminal = true
    }
  }
  return hasDelta && (anthropic ? done : terminal)
}

export async function checkPersonalModel(
  job: Job, parentSignal: AbortSignal, override?: PersonalModelProbeTransport,
): Promise<Result> {
  const transport = override ?? (job.body.provider === 'custom' ? secureCustomModelFetch : fetch)
  const anthropic = personalModelProviderPresets[job.body.provider].protocol === 'anthropic-messages'
  const endpoint = anthropic ? `${job.baseUrl}/v1` : job.baseUrl
  const result = blank()
  const model = job.body.model
  async function request(listing: boolean, feature?: Feature): Promise<Status> {
    const deadline = AbortSignal.timeout(deadlineMs)
    const signal = AbortSignal.any([deadline, parentSignal])
    let response: Response | undefined
    try {
      const url = listing && anthropic ? 'https://api.deepseek.com/v1/models'
        : `${endpoint}${listing ? '/models' : anthropic ? '/messages' : '/chat/completions'}`
      const headers: Record<string, string> = anthropic && !listing
        ? { 'x-api-key': job.apiKey, 'anthropic-version': '2023-06-01' }
        : { Authorization: `Bearer ${job.apiKey}` }
      response = await transport(url, {
        method: listing ? 'GET' : 'POST', redirect: 'error', signal,
        headers: { ...headers, ...(listing ? {} : { 'Content-Type': 'application/json' }),
          Accept: feature === 'streaming' ? 'text/event-stream' : 'application/json' },
        ...(listing ? {} : { body: JSON.stringify(probeBody(model!, anthropic, feature)) }),
      })
      if (!response.ok) return await rejected(response, listing, feature)
      const responseType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (feature === 'streaming') {
        if (responseType !== 'text/event-stream') return unknown('invalid_response')
        return validStream(await readBounded(response, 96 * 1024), anthropic) ? supported : unknown('invalid_response')
      }
      if (responseType !== 'application/json') return unknown('invalid_response')
      const text = await readBounded(response, listing ? 256 * 1024 : 64 * 1024)
      if (!listing) return validCompletion(text, anthropic, feature) ? supported : unknown('invalid_response')
      const models = modelList.safeParse(parseJson(text))
      if (!models.success) return unknown('invalid_response')
      const modelId = job.body.provider === 'custom' ? PersonalModelId : ProviderModel
      result.modelIds = [...new Set(models.data.data.map(item => item.id).filter(id => !id.includes(job.apiKey) && modelId.safeParse(id).success
        && (job.body.provider !== 'deepseek' || personalModelProviderPresets.deepseek.models.some(supported => supported === id))))].slice(0, 100)
      return supported
    } catch (error) {
      if (deadline.aborted || parentSignal.aborted) return unknown('timeout')
      const code = (error as { code?: unknown } | null)?.code ?? (error as Error | null)?.message
      if (code === 'MODEL_ENDPOINT_UNSAFE' || code === 'MODEL_REDIRECT_BLOCKED') return unknown('unsafe_endpoint')
      return unknown(code === 'PROVIDER_PROTOCOL_ERROR' ? 'invalid_response' : 'network_error')
    } finally {
      void response?.body?.cancel().catch(() => {})
    }
  }
  if (job.body.check === 'models') {
    result.models = await request(true)
    return result
  }
  if (!model) {
    result.connection = unknown('model_required')
    return result
  }
  result.connection = await request(false)
  if (job.body.check === 'capabilities' && result.connection.status === 'supported') {
    const [streaming, structuredOutput, tools] = await Promise.all([request(false, 'streaming'), request(false, 'structuredOutput'), request(false, 'tools')])
    result.capabilities = { streaming, structuredOutput, tools }
  }
  return result
}
