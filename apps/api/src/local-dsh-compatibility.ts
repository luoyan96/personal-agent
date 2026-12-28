import { z } from 'zod'

const tokenCount = z.number().int().nonnegative()
const completion = z.object({
  id: z.string().max(256).optional(),
  created: z.number().int().nonnegative().optional(),
  choices: z.tuple([z.object({
    index: z.literal(0).optional(),
    finish_reason: z.enum(['stop', 'length', 'tool_calls', 'content_filter']),
    message: z.object({
      role: z.literal('assistant'),
      content: z.string().nullish(),
      function_call: z.null().optional(),
      tool_calls: z.array(z.object({
        id: z.string().min(1).max(256), type: z.literal('function'),
        function: z.object({ name: z.string().min(1).max(128), arguments: z.string() }),
      })).max(128).nullish(),
    }),
  })]),
  usage: z.object({
    prompt_tokens: tokenCount, completion_tokens: tokenCount, total_tokens: tokenCount.optional(),
    prompt_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).nullish(),
  }).nullish(),
})

// Workbench's OpenAI adapter expects SSE. A gateway may return one complete
// JSON message. Translate that response into standard chunks on the same call.
export function localDshCompletionEvents(text: string, model: string) {
  const response = completion.parse(JSON.parse(text))
  const [choice] = response.choices
  const { role, content, tool_calls: tools } = choice.message
  if (choice.finish_reason === 'tool_calls' && !tools?.length || tools?.length && choice.finish_reason !== 'tool_calls' && choice.finish_reason !== 'length')
    throw Error('Unexpected model response')
  const common = { id: response.id ?? 'chatcmpl-deepchat', created: response.created ?? 0, object: 'chat.completion.chunk', model }
  const event = (choices: unknown[], usage?: unknown) => `data: ${JSON.stringify({ ...common, choices, ...(usage ? { usage } : {}) })}\n\n`
  const delta = { role, content: content ?? null, ...(tools?.length ? { tool_calls: tools.map((tool, index) => ({ ...tool, index })) } : {}) }
  return event([{ index: 0, delta, finish_reason: null }]) +
    event([{ index: 0, delta: {}, finish_reason: choice.finish_reason }]) +
    (response.usage ? event([], response.usage) : '') + 'data: [DONE]\n\n'
}
