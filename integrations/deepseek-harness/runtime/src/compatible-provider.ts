import { attributionHeaders, LlmAdapter, LlmError, ToolCallId, type GenerateOptions, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'

export type CompatibleProvider = 'qwen' | 'doubao' | 'custom'
export const compatibleEndpoints = {
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
} as const

type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const protocolError = () => new LlmError('Invalid provider response', 'PROVIDER_PROTOCOL_ERROR')
const outputLimit = () => new LlmError('Model output limit exceeded', 'OUTPUT_LIMIT')
const outputMax = 100_000
const responseMax = 2_000_000

function parseRecord(payload: string) {
  let value: unknown
  try { value = JSON.parse(payload) } catch { throw protocolError() }
  const record = object(value)
  if (!record) throw protocolError()
  return record
}

// The prompt count includes cached input. Harness expects disjoint counters.
export function compatibleUsage(value: unknown): TokenUsage {
  const usage = object(value)
  if (!usage || !count(usage.prompt_tokens) || !count(usage.completion_tokens)) throw protocolError()
  const cached = object(usage.prompt_tokens_details)?.cached_tokens ?? 0
  const total = usage.total_tokens ?? usage.prompt_tokens + usage.completion_tokens
  if (!count(cached) || cached > usage.prompt_tokens || !count(total) || total !== usage.prompt_tokens + usage.completion_tokens) throw protocolError()
  return { inputTokens: usage.prompt_tokens - cached, cacheReadTokens: cached, outputTokens: usage.completion_tokens, totalTokens: total }
}

const quotaCodes = new Set(['insufficient_quota', 'insufficient_balance', 'account_quota', 'accountoverdue'])
function providerFailure(status: number | undefined, error: unknown) {
  const details = object(error)
  const rawCode = typeof details?.code === 'string' ? details.code : ''
  const rawType = typeof details?.type === 'string' ? details.type : ''
  const code = [rawCode, rawType].some(value => quotaCodes.has(value.toLowerCase())) || status === 402 ? 'QUOTA'
    : status === 401 || status === 403 ? 'AUTH'
    : status === 429 ? 'RATE_LIMIT'
    : status === undefined ? 'PROVIDER_PROTOCOL_ERROR' : 'PROVIDER_HTTP_ERROR'
  return new LlmError('Model provider refused the request', code, { status })
}

async function readBody(response: Response, maxBytes: number) {
  if (!response.body) throw protocolError()
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let text = '', bytes = 0
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      bytes += next.value.byteLength
      if (bytes > maxBytes) throw outputLimit()
      text += decoder.decode(next.value, { stream: true })
    }
    return text + decoder.decode()
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}

type Terminal = 'stop' | 'max-tokens' | 'tool-calls' | 'content-filter'
type Tool = { id?: string; name?: string; arguments: string }
type AdapterOptions = { endpoint?: string; fetcher: (input: string, init: RequestInit) => Promise<Response>; streaming: boolean; ownerSemanticRouting?: boolean; teamTaskPreview?: boolean }

const bailianHybridRouteModels = new Set(['qwen3.8-27b', 'deepseek-v4-pro'])
const bailianHosts = new Set(['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com', 'cn-hongkong.dashscope.aliyuncs.com'])
const bailianWorkspaceHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:cn-beijing|ap-southeast-1|eu-central-1|ap-northeast-1|cn-hongkong|us-east-1)\.maas\.aliyuncs\.com$/u

function bailianEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  return url.origin === `https://${url.hostname}` &&
    url.href === `${url.origin}/compatible-mode/v1/chat/completions` &&
    (bailianHosts.has(url.hostname) || bailianWorkspaceHost.test(url.hostname))
}

// This adapter declares only the API's bounded owner_read tool. The service
// validates the returned arguments and owns all local reads and permissions.
export class CompatibleChatAdapter extends LlmAdapter {
  constructor(readonly provider: CompatibleProvider, private readonly apiKey: string, private readonly connection: AdapterOptions) { super() }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!this.apiKey || !/^[\x21-\x7e]{5,512}$/.test(this.apiKey)) throw new LlmError('Model credential is missing', 'MISSING_CREDENTIAL')
    const tools = options.tools ?? []
    if (options.provider !== this.provider || options.reasoningEffort || options.toolHistory || tools.length > 1 || tools.some(tool => tool.name !== 'owner_read'))
      throw new LlmError('Unsupported model request', 'UNSUPPORTED_REQUEST')
    const endpoint = this.provider === 'custom' ? this.connection.endpoint : compatibleEndpoints[this.provider]
    if (!endpoint) throw new LlmError('Model address is missing', 'MODEL_ENDPOINT_UNSAFE')
    const semanticRouting = this.connection.ownerSemanticRouting === true
    const teamTaskPreview = this.connection.teamTaskPreview === true
    const boundedBailianRequest = (semanticRouting || teamTaskPreview) && tools.length === 0 && bailianEndpoint(endpoint)
    const nonThinkingRoute = boundedBailianRequest && semanticRouting && bailianHybridRouteModels.has(options.model)
    // GLM-5.3-Flash always reasons on Bailian. Select its documented shallow
    // setting for classification and validated previews; leave other calls alone.
    const shallowReasoning = boundedBailianRequest && options.model === 'ZHIPU/GLM-5.3-Flash'
    const messages: {role: string; content: string}[] = []
    if (options.system) messages.push({ role: 'system', content: options.system })
    for (const message of options.messages) {
      if (!['system','user','assistant'].includes(message.role) || message.content.some(block => block.type !== 'text'))
        throw new LlmError('Only text messages are supported', 'UNSUPPORTED_REQUEST')
      messages.push({role: message.role, content: message.content.map(block => block.type === 'text' ? block.text : '').join('')})
    }
    let response: Response
    try {
      response = await this.connection.fetcher(endpoint, {
        method: 'POST', redirect: 'error', signal: options.signal,
        headers: {'content-type': 'application/json', authorization: `Bearer ${this.apiKey}`, ...attributionHeaders()},
        body: JSON.stringify({model: options.model, messages, stream: this.connection.streaming, max_tokens: options.maxTokens,
          ...(nonThinkingRoute ? {enable_thinking: false} : {}),
          ...(shallowReasoning ? {reasoning_effort: 'low'} : {}),
          ...(this.connection.streaming ? {stream_options: {include_usage: true}} : {}),
          ...(tools.length ? {tools: tools.map(tool => ({type:'function', function:{name:tool.name, description:tool.description, parameters:tool.parameters}}))} : {}),
          ...(options.temperature === undefined ? {} : {temperature: options.temperature}), ...(options.stop ? {stop: options.stop} : {})}),
      })
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      throw new LlmError('Model connection failed', code === 'MODEL_ENDPOINT_UNSAFE' || code === 'MODEL_REDIRECT_BLOCKED' || code === 'PROVIDER_PROTOCOL_ERROR' ? code : 'TRANSPORT')
    }
    if (!response.ok) {
      // Inspect only bounded codes. Vendor messages may contain inputs or keys.
      let error: unknown
      try { error = parseRecord(await readBody(response, 8192)).error } catch { /* Status is still authoritative. */ }
      throw providerFailure(response.status, error)
    }

    let text = '', terminal: Terminal | undefined, usage: TokenUsage | undefined, done = false, toolCharacters = 0
    const calls = new Map<number, Tool>()
    const appendTools = (value: unknown, json: boolean) => {
      if (!Array.isArray(value) || value.length > 16 || (value.length && !tools.length)) throw protocolError()
      for (const [position, raw] of value.entries()) {
        const tool = object(raw), fn = object(tool?.function)
        if (!tool || tool.type !== undefined && tool.type !== 'function') throw protocolError()
        const index = json ? position : tool.index
        if (!count(index) || index >= 16) throw protocolError()
        const prior = calls.get(index) ?? { arguments: '' }
        if (tool.id !== undefined) {
          if (typeof tool.id !== 'string' || !tool.id || tool.id.length > 256 || prior.id && tool.id !== prior.id) throw protocolError()
          prior.id = tool.id
        }
        const name = fn?.name, args = fn?.arguments
        if (name != null) {
          if (typeof name !== 'string' || (prior.name?.length ?? 0) + name.length > 128) throw protocolError()
          prior.name = (prior.name ?? '') + name
        }
        if (args != null) {
          if (typeof args !== 'string') throw protocolError()
          toolCharacters += args.length
          if (toolCharacters + text.length > outputMax) throw outputLimit()
          prior.arguments += args
        }
        calls.set(index, prior)
      }
    }
    const processRecord = function* (record: ObjectValue, json: boolean): Generator<StreamChunk> {
      if (record.usage != null) {
        const current = compatibleUsage(record.usage)
        if (usage && JSON.stringify(usage) !== JSON.stringify(current)) throw protocolError()
        if (!usage) { usage = current; yield {type:'usage', usage} }
      }
      if (record.error) throw providerFailure(undefined, record.error)
      if (!Array.isArray(record.choices) || record.choices.length > 1) throw protocolError()
      if (!record.choices.length) return
      const choice = object(record.choices[0])
      if (!choice || (choice.index !== undefined && choice.index !== 0) || terminal) throw protocolError()
      const delta = object(json ? choice.message : choice.delta)
      if (delta?.function_call != null) throw protocolError()
      if (delta?.tool_calls != null) appendTools(delta.tool_calls, json)
      const content = delta?.content
      if (content != null) {
        if (typeof content !== 'string') throw protocolError()
        if (content) {
          if (text.length + content.length + toolCharacters > outputMax) throw outputLimit()
          if (!text) yield {type: 'block-start', index: 0, blockType: 'text'}
          text += content
          yield {type: 'text-delta', index: 0, text: content}
        }
      }
      if (choice.finish_reason != null) {
        switch (choice.finish_reason) {
          case 'stop': terminal = 'stop'; break
          case 'length': terminal = 'max-tokens'; break
          case 'tool_calls': terminal = 'tool-calls'; break
          case 'content_filter': terminal = 'content-filter'; break
          default: throw protocolError()
        }
      }
    }

    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (contentType === 'application/json') yield* processRecord(parseRecord(await readBody(response, responseMax)), true)
    else if (contentType === 'text/event-stream' && response.body) {
      const reader = response.body.getReader(), decoder = new TextDecoder()
      let buffer = '', bytes = 0
      const processEvent = function* (event: string): Generator<StreamChunk> {
        const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trimEnd()
        if (!payload) return
        if (done) throw protocolError()
        if (payload === '[DONE]') { done = true; return }
        yield* processRecord(parseRecord(payload), false)
      }
      try {
        while (!done) {
          const part = await reader.read()
          if (part.done) break
          bytes += part.value.byteLength
          if (bytes > responseMax) throw outputLimit()
          buffer += decoder.decode(part.value, {stream: true})
          let match: RegExpExecArray | null
          while ((match = /\r?\n\r?\n/u.exec(buffer))) {
            if (match.index > 250_000) throw outputLimit()
            const event = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            yield* processEvent(event)
          }
          if (buffer.length > 250_000) throw outputLimit()
        }
        buffer += decoder.decode()
        if (buffer.trim()) yield* processEvent(buffer)
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    } else { await response.body?.cancel(); throw protocolError() }

    if (!terminal) throw protocolError()
    if (terminal === 'content-filter') throw new LlmError('Model output was filtered', 'UNSUPPORTED_CONTENT')
    if (terminal === 'tool-calls' && !tools.length) throw protocolError()
    if (terminal === 'stop' && !text && !calls.size) throw new LlmError('Model response was empty', 'EMPTY_RESPONSE')
    if (!usage && terminal !== 'max-tokens') throw new LlmError('Model usage unavailable', 'USAGE_UNCERTAIN')
    if (text) yield {type: 'block-end', index: 0, block: {type: 'text', text}}
    if (terminal !== 'max-tokens') for (const [index, call] of calls) {
      const id = ToolCallId(call.id ?? `invalid-${index}`), name = call.id && call.name ? call.name : 'invalid'
      yield {type:'block-start', index:index+1, blockType:'tool-call'}
      yield {type:'tool-call-delta', index:index+1, id, name, argumentsDelta:call.arguments}
      yield {type:'block-end', index:index+1, block:{type:'tool-call', id, name, arguments:call.arguments}}
    }
    yield {type: 'finish', reason: {kind: terminal}}
  }
}
