import { Context } from '@deepseek-ai/cordis'
import Llm, { type ToolCallBlock, type ToolSchema } from '@deepseek-ai/dsh-llm'
import * as DeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import { normalizeUsage } from './usage.js'
import { CompatibleChatAdapter } from './compatible-provider.js'
import { customModelCompletionsUrl, secureCustomModelFetch } from './model-transport.js'

export const harnessVersion = '0.2.1-rc.2'
export interface ModelInput { system: string; prompt: string; model: string; maxTokens: number; timeoutMs: number; provider?: 'deepseek' | 'qwen' | 'doubao' | 'custom'; baseUrl?: string; nativeTools?: boolean; streaming?: boolean; reasoningEffort?: 'off'; ownerReadSchema?: Record<string, unknown>; ownerSemanticRouting?: true; teamTaskPreview?: true }
export interface ModelResult { text: string; failure: string | null; inputTokens: number | null; outputTokens: number | null; elapsedMs: number; finishReason?:string }

// A bounded official Harness composition. No shell, filesystem, discovery,
// session-upload, credentials-store or local ArtifactStore plugins are mounted.
export async function generate(input: ModelInput, signal?: AbortSignal, onTextDelta?: (text:string)=>void): Promise<ModelResult> {
  const ctx = new Context(), started = Date.now()
  const result: ModelResult = { text: '', failure: null, inputTokens: null, outputTokens: null, elapsedMs: 0 }
  let requestSignal: AbortSignal | undefined
  try {
    const timeout = AbortSignal.timeout(input.timeoutMs)
    requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    await ctx.plugin(Llm)
    const provider = input.provider ?? 'deepseek'
    if(input.reasoningEffort!==undefined&&(input.reasoningEffort!=='off'||provider!=='deepseek'))throw Object.assign(new Error('Unsupported reasoning policy'),{code:'UNSUPPORTED_REQUEST'})
    if (provider === 'deepseek') await ctx.plugin(DeepSeek, { apiKeyEnv: 'DEEPSEEK_API_KEY', ...(input.reasoningEffort==='off'?{reasoningEffort:'off' as const}:{}), ...(process.env.DEEPSEEK_BASE_URL ? { baseURL: process.env.DEEPSEEK_BASE_URL } : {}) })
    else if (provider === 'qwen' || provider === 'doubao' || provider === 'custom') {
      if (provider === 'custom' && !input.baseUrl) throw Object.assign(new Error('Model address is missing'), {code: 'MODEL_ENDPOINT_UNSAFE'})
      const endpoint = provider === 'custom' ? customModelCompletionsUrl(input.baseUrl!) : undefined
      ctx.llm.registerAdapter([provider], new CompatibleChatAdapter(provider, process.env.MODEL_API_KEY ?? '', {
        endpoint, fetcher: provider === 'custom' ? secureCustomModelFetch : fetch, streaming: input.streaming !== false,
        ownerSemanticRouting: input.ownerSemanticRouting === true,
        teamTaskPreview: input.teamTaskPreview === true,
      }))
    }
    else throw Object.assign(new Error('Unsupported provider'), {code: 'PROVIDER_UNAVAILABLE'})
    const tools: ToolSchema[] = (provider === 'deepseek' || input.nativeTools === true) && input.ownerReadSchema ? [{
      name: 'owner_read', description: 'Request one read-only lookup of authorized owner records.', parameters: input.ownerReadSchema,
    }] : []
    let toolCalls = 0, toolCall: ToolCallBlock | undefined, toolCharacters = 0
    for await (const chunk of ctx.llm.stream({ provider: provider === 'deepseek' ? 'deepseek-official' : provider, model: input.model, system: input.system, messages: [{role:'user',content:[{type:'text',text:input.prompt}]}], tools, maxTokens: input.maxTokens, signal: requestSignal })) {
      if (chunk.type === 'text-delta') {result.text += chunk.text;if(!tools.length&&result.text.length<=100000)onTextDelta?.(chunk.text)}
      if (tools.length && chunk.type === 'tool-call-delta') toolCharacters += chunk.argumentsDelta.length
      if (tools.length && chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        toolCalls++
        toolCall = chunk.block
      }
      if (chunk.type === 'usage') { Object.assign(result,normalizeUsage(chunk.usage)); if(result.inputTokens===null||result.outputTokens===null)result.failure='USAGE_UNCERTAIN' }
      if(chunk.type==='finish'){result.finishReason=chunk.reason.kind;if(chunk.reason.kind==='max-tokens')result.failure='OUTPUT_LIMIT'}
      if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) result.failure = chunk.reason.failure.code
      if (result.text.length + toolCharacters > 100000) { result.failure = 'OUTPUT_LIMIT'; break }
    }
    // No tool is executed here. The server validates the request's schema and
    // authority using the same read envelope as text-only providers. Discard
    // ancillary text and treat multiple or unexpected invocations as invalid.
    if (tools.length && !result.failure && (toolCalls || result.finishReason === 'tool-calls')) {
      result.text = '{"kind":"invalid"}'
      if (toolCalls === 1 && result.finishReason === 'tool-calls' && toolCall?.name === 'owner_read') {
        try {
          const request: unknown = JSON.parse(toolCall.arguments)
          if (request && typeof request === 'object' && !Array.isArray(request)) {
            const envelope = JSON.stringify({kind:'read',request})
            if (envelope.length <= 100000) result.text = envelope
          }
        } catch { /* Invalid model arguments are never forwarded as an answer. */ }
      }
    }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    result.failure = typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'HARNESS_ERROR'
  } finally { await ctx.fiber.dispose(); result.elapsedMs = Date.now()-started }
  if (requestSignal?.aborted) result.failure = signal?.aborted ? 'INTERRUPTED' : 'TIMEOUT'
  if(!result.failure&&(result.inputTokens===null||result.outputTokens===null))result.failure='USAGE_UNCERTAIN'
  if (result.failure) result.text = ''
  return result
}
