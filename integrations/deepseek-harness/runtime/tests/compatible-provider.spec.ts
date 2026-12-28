import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { generate, type ModelInput } from '../src/index.js'
import { compatibleEndpoints, compatibleUsage } from '../src/compatible-provider.js'

vi.mock('../src/model-transport.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/model-transport.js')>(),
  secureCustomModelFetch: (url: string, init: RequestInit) => fetch(url, init),
}))

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
const usage = {prompt_tokens: 100, completion_tokens: 12, total_tokens: 112, prompt_tokens_details: {cached_tokens: 70}}
const data = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`
const textEvent = (content: string) => data({choices: [{index: 0, delta: {content}, finish_reason: null}]})
const finishEvent = (reason = 'stop') => data({choices: [{index: 0, delta: {}, finish_reason: reason}]})
const usageEvent = (value: unknown = usage) => data({choices: [], usage: value})
async function wire(handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void | Promise<void>, check: (requests: {url: string; body: Record<string,unknown>; headers: IncomingMessage['headers']}[]) => Promise<void>) {
  const requests: {url: string; body: Record<string,unknown>; headers: IncomingMessage['headers']}[] = []
  const server = createServer(async (req,res) => {
    let raw = ''; for await (const part of req) raw += String(part)
    const body = JSON.parse(raw); requests.push({url: String(req.headers['x-test-original-url']), body, headers: req.headers})
    await handler(req,res,body)
  })
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener')
  const nativeFetch = fetch
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => nativeFetch(`http://127.0.0.1:${address.port}/synthetic-wire`, {...init, headers: {...init?.headers, 'x-test-original-url': String(url)}}))
  vi.stubEnv('MODEL_API_KEY','synthetic-key-not-real')
  try { await check(requests) } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
}
const input = (provider: 'qwen' | 'doubao') => ({provider, model: provider === 'qwen' ? 'qwen-plus' : 'ep-synthetic', system: 'Reply naturally. No tools.', prompt: '合成测试文本。', maxTokens: 64, timeoutMs: 2000})

describe('official Harness seam with isolated synthetic Qwen/Doubao wire; no vendor credentials', () => {
  for (const provider of ['qwen','doubao'] as const) it(`${provider}: uses selected official route, text streaming and exact aggregate usage`, async () => {
    await wire((_req,res) => {
      res.writeHead(200, {'content-type':'text/event-stream'})
      // Fragment UTF-8, CRLF and SSE frames as a real network can.
      const payload = Buffer.from(textEvent('你好，') + textEvent('我在。') + finishEvent() + usageEvent() + 'data: [DONE]\r\n\r\n')
      for (let i=0;i<payload.length;i+=7) res.write(payload.subarray(i,i+7))
      res.end()
    }, async requests => {
      const result = await generate(input(provider))
      expect(result).toMatchObject({text:'你好，我在。',failure:null,inputTokens:100,outputTokens:12})
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toBe(compatibleEndpoints[provider])
      expect(requests[0]!.body).toMatchObject({model: input(provider).model, stream:true, stream_options:{include_usage:true}, max_tokens:64, messages:[{role:'system',content:'Reply naturally. No tools.'},{role:'user',content:'合成测试文本。'}]})
      expect(requests[0]!.body.tools).toBeUndefined()
      expect(requests[0]!.headers.authorization === 'Bearer synthetic-key-not-real').toBe(true)
      for (const [name,value] of Object.entries(attributionHeaders())) expect(requests[0]!.headers[name.toLowerCase()]).toBe(value)
    })
  })
  for (const provider of ['qwen','doubao'] as const) it(`${provider}: carries semantic routing and read envelopes as JSON text`, async()=>{
    const route={kind:'read',taskSearchScope:'inventory',relevantDialogueIds:[],relevantMemoryIds:[]}
    const read={kind:'read',request:{kind:'search_tasks',query:''}}
    const routing={...input(provider),system:'Classify the current owner request. Return a JSON object.',prompt:'{"currentRequest":"我的待办有哪些？"}',maxTokens:512}
    const lookup={...input(provider),system:'Use the bounded JSON read protocol. Return a read envelope.',prompt:'{"taskSearchScope":"inventory"}',maxTokens:512}
    await wire((_req,res,body)=>{
      const messages=body.messages as {role:string;content:string}[]
      const response=JSON.stringify(messages[0]!.content===routing.system?route:read)
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.end(textEvent(response.slice(0,10))+textEvent(response.slice(10))+finishEvent()+usageEvent()+'data: [DONE]\r\n\r\n')
    },async requests=>{
      const classified=await generate(routing)
      expect(classified).toMatchObject({failure:null,inputTokens:100,outputTokens:12})
      expect(JSON.parse(classified.text)).toEqual(route)
      const requested=await generate(lookup)
      expect(requested.failure).toBeNull()
      expect(JSON.parse(requested.text)).toEqual(read)
      expect(requests.map(request=>request.body.messages)).toEqual([routing,lookup].map(call=>[
        {role:'system',content:call.system},{role:'user',content:call.prompt},
      ]))
      for(const request of requests){
        expect(request.url).toBe(compatibleEndpoints[provider])
        expect(request.body.tools).toBeUndefined()
        expect(request.body.reasoning_effort).toBeUndefined()
      }
    })
  })
  it('normalizes aggregate cached prompt without double counting', () => {
    expect(compatibleUsage(usage)).toEqual({inputTokens:30,cacheReadTokens:70,outputTokens:12,totalTokens:112})
    expect(compatibleUsage({prompt_tokens:10,completion_tokens:2})).toEqual({inputTokens:10,cacheReadTokens:0,outputTokens:2,totalTokens:12})
  })
  for (const invalid of [{...usage,total_tokens:999},{...usage,prompt_tokens_details:{cached_tokens:101}},{...usage,completion_tokens:-1},{...usage,prompt_tokens:NaN}]) it('refuses inconsistent or illegal vendor usage', () => {
    expect(() => compatibleUsage(invalid)).toThrow('Invalid provider response')
  })
  it('refuses output with missing usage rather than claiming success', async () => {
    await wire((_req,res) => { res.writeHead(200, {'content-type':'text/event-stream'}); res.end(textEvent('uncounted text') + finishEvent() + 'data: [DONE]\n\n') }, async () => {
      const result = await generate(input('qwen')); expect(result).toMatchObject({failure:'USAGE_UNCERTAIN',text:'',inputTokens:null,outputTokens:null})
    })
  })
  it('redacts provider error bodies and credentials from returned diagnostics', async () => {
    await wire((_req,res) => {res.writeHead(401, {'content-type':'application/json'}); res.end(JSON.stringify({error:{message:'synthetic-key-not-real private-provider-detail'}}))}, async requests => {
      const result = await generate(input('doubao')); expect(result.failure).toBe('AUTH'); expect(result.text).toBe('')
      expect(JSON.stringify(result)).not.toMatch(/synthetic-key|private-provider-detail/); expect(requests).toHaveLength(1)
    })
  })
  it('does not follow credential redirects', async () => {
    await wire((_req,res) => {res.writeHead(302,{location:'http://127.0.0.1:1/private-target'});res.end()}, async requests => {
      const result = await generate(input('qwen')); expect(result.failure).not.toBeNull(); expect(result.text).toBe(''); expect(requests).toHaveLength(1)
    })
  })
  it('honors cancellation during a streaming response', async () => {
    await wire((_req,res) => {res.writeHead(200,{'content-type':'text/event-stream'});res.write(textEvent('not finished'))}, async () => {
      const signal = AbortSignal.timeout(50), result = await generate({...input('doubao'),timeoutMs:500},signal)
      expect(result.failure).not.toBeNull();expect(result.text).toBe('');expect(result.elapsedMs).toBeLessThan(1000)
    })
  })
  it('invalid provider never causes a fallback or network request', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch',fetcher)
    const result = await generate({...input('qwen'),provider:'unsupported'} as never)
    expect(result.failure).toBe('PROVIDER_UNAVAILABLE'); expect(fetcher).not.toHaveBeenCalled()
  })
})

const custom = { ...input('qwen'), provider: 'custom' as const, model: 'test/model', baseUrl: 'https://provider.example/v1' }
const ownerReadSchema = {type:'object', properties:{kind:{type:'string'}}, required:['kind']}
const toolFragment = (tool_calls: unknown[]) => data({choices:[{index:0,delta:{tool_calls},finish_reason:null}]})
const tool = (index: number, name: string, args: string) => ({index, id:`call_${index}`, type:'function', function:{name, arguments:args}})

describe('native tool negotiation and custom model protocol', () => {
  it('uses only the supported reasoning controls on documented Bailian endpoints', async () => {
    const workspace = { ...custom, baseUrl: 'https://llm-synthetic.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', model: 'deepseek-v4-pro' }
    const routing = { ownerSemanticRouting: true } as const
    const preview = { teamTaskPreview: true } as const
    const glm = { ...workspace, model: 'ZHIPU/GLM-5.3-Flash' }
    const calls: { input: ModelInput; enableThinking?: false; reasoningEffort?: 'low' }[] = [
      { input: { ...input('qwen'), model: 'qwen3.8-27b', ...routing }, enableThinking: false },
      { input: { ...workspace, ...routing }, enableThinking: false },
      { input: workspace },
      { input: { ...workspace, ...preview } },
      { input: { ...glm, ...routing }, reasoningEffort: 'low' },
      { input: { ...glm, ...preview }, reasoningEffort: 'low' },
      { input: { ...glm, ...preview, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }, reasoningEffort: 'low' },
      { input: glm },
      { input: { ...glm, ...preview, nativeTools: true, ownerReadSchema } },
      { input: { ...glm, ...preview, model: 'ZHIPU/GLM-5.3-FlashX' } },
      { input: { ...glm, ...preview, baseUrl: custom.baseUrl } },
      { input: { ...workspace, ...routing, model: 'qwen3.8-27b-thinking' } },
      { input: { ...input('doubao'), ...routing, model: 'qwen3.8-27b' } },
      { input: { ...workspace, ...routing, baseUrl: 'https://llm-synthetic.cn-beijing.maas.aliyuncs.com.example/compatible-mode/v1' } },
      { input: { ...workspace, ...routing, baseUrl: 'https://dashscope.aliyuncs.com:8443/compatible-mode/v1' } },
      { input: { ...workspace, ...routing, baseUrl: 'https://dashscope.aliyuncs.com/other/compatible-mode/v1' } },
    ]
    await wire((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(textEvent('{"kind":"chat"}') + finishEvent() + usageEvent() + 'data: [DONE]\n\n')
    }, async requests => {
      for (const [index, { input, enableThinking, reasoningEffort }] of calls.entries()) {
        const result = await generate(input)
        expect(result.failure).toBeNull()
        expect(requests[index]!.body.enable_thinking).toBe(enableThinking)
        expect(requests[index]!.body.reasoning_effort).toBe(reasoningEffort)
      }
      expect(requests).toHaveLength(calls.length)
    })
  })

  it.each(['qwen','doubao','custom'] as const)('assembles native read arguments for %s without publishing ancillary text', async provider => {
    const request = {kind:'search_tasks', query:'合成任务'}
    const args = JSON.stringify(request)
    await wire((_req,res) => {
      res.writeHead(200, {'content-type':'text/event-stream'})
      res.end(textEvent('intermediate text') + toolFragment([tool(0,'owner_read',args.slice(0,12))]) +
        toolFragment([{index:0,function:{arguments:args.slice(12)}}]) + finishEvent('tool_calls') + usageEvent() + 'data: [DONE]\n\n')
    }, async requests => {
      const configured = provider === 'custom' ? custom : input(provider)
      const callback = vi.fn()
      const result = await generate({...configured,nativeTools:true,ownerReadSchema}, undefined, callback)
      expect(result).toMatchObject({text:JSON.stringify({kind:'read',request}),failure:null,finishReason:'tool-calls',inputTokens:100,outputTokens:12})
      expect(callback).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toBe(provider === 'custom' ? `${custom.baseUrl}/chat/completions` : compatibleEndpoints[provider])
      expect(requests[0]!.body).toMatchObject({model:configured.model,tools:[{type:'function',function:{name:'owner_read',parameters:ownerReadSchema}}]})
    })
  })

  it('uses text mode without confirmed tools and accepts safe non-streaming gateway responses', async () => {
    const text = '{"kind":"read","request":{"kind":"search_tasks"}}'
    await wire((_req,res) => {
      res.writeHead(200, {'content-type':'application/json; charset=utf-8'})
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content:text,reasoning_content:'private reasoning'},finish_reason:'stop'}],usage}))
    }, async requests => {
      const result = await generate({...custom,streaming:false,ownerReadSchema})
      expect(result).toMatchObject({text,failure:null,finishReason:'stop',inputTokens:100,outputTokens:12})
      expect(requests[0]!.body.stream).toBe(false)
      expect(requests[0]!.body.stream_options).toBeUndefined()
      expect(requests[0]!.body.tools).toBeUndefined()
    })
  })

  it.each([
    ['malformed arguments', [tool(0,'owner_read','{"kind":')]],
    ['multiple calls', [tool(0,'owner_read','{}'),tool(1,'owner_read','{}')]],
    ['another tool', [tool(0,'other_tool','{}')]],
  ] as const)('charges known usage and refuses %s', async (_name, tools) => {
    await wire((_req,res) => {
      res.writeHead(200, {'content-type':'text/event-stream'})
      res.end(toolFragment([...tools]) + finishEvent('tool_calls') + usageEvent() + 'data: [DONE]\n\n')
    }, async requests => {
      const result = await generate({...custom,nativeTools:true,ownerReadSchema})
      expect(result).toMatchObject({text:'{"kind":"invalid"}',failure:null,inputTokens:100,outputTokens:12})
      expect(requests).toHaveLength(1)
    })
  })

  it('distinguishes reported quota codes without leaking vendor text or retrying', async () => {
    await wire((_req,res) => {
      res.writeHead(429, {'content-type':'application/json'})
      res.end(JSON.stringify({error:{code:'insufficient_quota',message:'private vendor detail'}}))
    }, async requests => {
      const result = await generate(custom)
      expect(result).toMatchObject({failure:'QUOTA',text:'',inputTokens:null,outputTokens:null})
      expect(JSON.stringify(result)).not.toContain('private vendor detail')
      expect(requests).toHaveLength(1)
    })
  })
})
