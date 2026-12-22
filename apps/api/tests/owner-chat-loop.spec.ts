import { describe,it,expect,vi } from 'vitest'
import { ownerReadLoopFits,ownerReadProtocolOverhead,runOwnerReadLoop,wantsOwnerRead } from '../src/owner-chat-loop.js'
import type { ModelCall, ModelInput, ModelResult } from '../src/execution-worker.js'
import { hash } from '../src/auth.js'
import { chatInputTokenBound } from '../src/chat-model-input.js'
import { OwnerReadRequest, type OwnerReadResult } from '../src/owner-chat-reads.js'
import { z } from 'zod'

const output=(text:string,inputTokens=100,outputTokens=100):ModelResult=>({text,inputTokens,outputTokens,elapsedMs:10,failure:null})
const request=(query:string)=>JSON.stringify({kind:'read',request:{kind:'search_tasks',query}})
const initial:ModelInput={system:'Owner chat',prompt:JSON.stringify({currentRequest:'查询我的任务'}),model:'synthetic',maxTokens:4096,timeoutMs:90000}
function run(call:ModelCall,maxTokens=16000,signal=new AbortController().signal,provider?:ModelInput['provider']){
 const activity=vi.fn(),read=vi.fn((request)=>({request,data:{state:'available',records:[]},sources:[],fingerprint:hash('empty')}))
 const result=runOwnerReadLoop({initial:{...initial,provider},budget:{maxTokens,maxSeconds:90},call,signal,credential:{apiKey:'synthetic'},authorize:()=>{},read,activity})
 return {result,read,activity}
}

describe('bounded owner read protocol',()=>{
 it.each(['上次定的标题是啥','昨天我们聊了啥','我的计划到哪一步了','查一下我的待办','Which tasks are pending?'])('recognizes natural recall and status questions: %s',text=>expect(wantsOwnerRead(text)).toBe(true))
 it.each(['你好','这组数据能说明因果吗？','你能读我所有记忆吗？','帮我记下这个待办'])('keeps other conversation routes eligible for their existing handlers: %s',text=>expect(wantsOwnerRead(text)).toBe(false))
 it('limits four provider calls and three distinct reads even when the model keeps requesting data',async()=>{
  let calls=0
  const value=run(async()=>output(request(`query ${++calls}`)))
  expect(await value.result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',inputTokens:400,outputTokens:400,text:'',ownerReadOutcome:{status:'incomplete',reads:3,reason:'read_limit'}})
  expect(calls).toBe(4)
  expect(value.read).toHaveBeenCalledTimes(3)
  expect(value.activity).toHaveBeenCalledWith('composing')
 })
 it('stops before another call if the remaining budget cannot accommodate the prompt',async()=>{
  let calls=0
  const value=run(async()=>{calls++;return output(request('one'),15800,100)})
  expect(await value.result).toMatchObject({failure:'OUTPUT_LIMIT',inputTokens:15800,outputTokens:100,text:'',ownerReadOutcome:{status:'incomplete',reads:1,reason:'budget'}})
  expect(calls).toBe(1)
 })
 it('synthesizes from the reads already completed when only a compact final call fits',async()=>{
  const bound=chatInputTokenBound(initial.system,initial.prompt)+ownerReadProtocolOverhead(initial)
  let calls=0
  const budget=bound+10600
  const value=run(async input=>{
   if(++calls<=2)return output(request(calls===1?'one':'two'),5000,100)
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.reasoningEffort).toBe('off')
   expect(input.system).toContain('No further read is permitted')
   expect(JSON.parse(input.prompt).readResults).toHaveLength(2)
   expect(chatInputTokenBound(input.system,input.prompt)+input.maxTokens+10200).toBeLessThanOrEqual(budget)
   return output('查询范围内未返回匹配项。')
  },budget)
  expect(await value.result).toMatchObject({failure:null,text:'查询范围内未返回匹配项。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(calls).toBe(3)
 })
 it('falls back to a compact final answer after one read if the native schema no longer fits',async()=>{
  const bound=chatInputTokenBound(initial.system,initial.prompt)+ownerReadProtocolOverhead(initial)
  const budget=bound+5100
  let calls=0
  const value=run(async input=>{
   if(++calls===1)return output(request('one'),5000,100)
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.reasoningEffort).toBe('off')
   expect(JSON.parse(input.prompt).readResults).toHaveLength(1)
   expect(chatInputTokenBound(input.system,input.prompt)+input.maxTokens+5100).toBeLessThanOrEqual(budget)
   return output('查询范围内未返回匹配项。')
  },budget)
  expect(await value.result).toMatchObject({failure:null,ownerReadOutcome:{status:'answered',reads:1}})
  expect(calls).toBe(2)
 })
 it.each([false,true])('keeps owner review and named-search relevance guidance when forced synthesis=%s',async forceAnswer=>{
  const ownedReview={id:'owned-review',title:'合成文档验收',scope:'personal',status:'awaiting_review',myTask:true,myActions:['review','cancel']}
  const otherReview={id:'other-review',title:'协作成果等待他人验收',scope:'personal',status:'awaiting_review',myTask:true,myActions:['submit']}
  const records=[ownedReview,otherReview]
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records,limited:false},
   sources:records.map(record=>({kind:'personal_task',id:record.id,version:1})),fingerprint:hash('reviews')}))
  let calls=0
  const answer='需要你处理一项合成文档验收。另一项协作成果正在等待对方验收。'
  const call:ModelCall=async input=>{
   expect(input.system).toContain('items awaiting their review or acceptance')
   expect(input.system).toContain('without that action, it is waiting for the reviewer')
   expect(input.system).toContain('never say there is nothing to do when the owner has items to review or accept')
   expect(input.system).toContain('omit unrelated tasks')
   if(++calls===1){
    expect(input.system).toContain('For current personal work (including awaiting review), use query=""')
    return output(request(''),forceAnswer?5000:100,100)
   }
   expect(Boolean(input.ownerReadSchema)).toBe(!forceAnswer)
   expect(JSON.parse(input.prompt).readResults[0].data.records).toEqual(records)
   return output(answer)
  }
  const maxTokens=forceAnswer?chatInputTokenBound(initial.system,initial.prompt)+ownerReadProtocolOverhead(initial)+5100:16000
  const result=await runOwnerReadLoop({initial,budget:{maxTokens,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{}})
  expect(result).toMatchObject({failure:null,text:answer,ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:''},'tasks')
  expect(calls).toBe(2)
 })
 it('keeps the specific no-match answer separate from unrelated current work',async()=>{
  let calls=0
  const answer='没有查到短视频插件相关任务。'
  const value=run(async input=>{
   expect(input.system).toContain('For a specific named task with no matching record, answer that the search found no match and omit unrelated tasks.')
   if(++calls===1)return output(request('短视频插件'))
   expect(JSON.parse(input.prompt).readResults[0].data.records).toEqual([])
   return output(answer)
  })
  expect(await value.result).toMatchObject({failure:null,text:answer,ownerReadOutcome:{status:'answered',reads:1}})
  expect(value.read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'短视频插件'},'tasks')
 })
 it('lets the model choose another distinguishing term or source when a specific search misses',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[],limited:false},sources:[],fingerprint:hash('empty')}))
  let calls=0
  const call:ModelCall=async input=>{
   expect(input.system).toContain('suggestedSearchQuery is a hint')
   expect(input.system).toContain('alternate distinguishing terms or a different record domain')
   if(++calls===1)return output(request('短视频插件'))
   if(calls===2)return output(request('影片剪辑'))
   return output('暂时没有查到对应的任务。')
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'specific'})
  expect(result).toMatchObject({failure:null,text:'暂时没有查到对应的任务。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(read).toHaveBeenNthCalledWith(1,{kind:'search_tasks',query:'短视频插件'},'tasks')
  expect(read).toHaveBeenNthCalledWith(2,{kind:'search_tasks',query:'影片剪辑'},'tasks')
 })
 it.each(['inventory','mixed',undefined] as const)('allows broad recovery from a non-empty task search for scope %s',async taskSearchScope=>{
  const current={id:'todo',title:'当前待办',myTask:true,status:'ready',myActions:['complete']}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,
   data:{state:'available',records:request.kind==='search_tasks'&&!request.query?[current]:[],limited:false},sources:[],fingerprint:hash('candidate')}))
  let calls=0
  const call:ModelCall=async input=>{
   if(++calls===1)return output(request('待执行'))
   if(calls===2)return output(request(''))
   expect(JSON.parse(input.prompt).readResults[1].data.records).toEqual([current])
   return output('当前待办')
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope})
  expect(result).toMatchObject({failure:null,text:'当前待办',ownerReadOutcome:{status:'answered',reads:2}})
  expect(read).toHaveBeenNthCalledWith(1,{kind:'search_tasks',query:'待执行'},'tasks')
  expect(read).toHaveBeenNthCalledWith(2,{kind:'search_tasks',query:''},'tasks')
 })
 it('corrects a first empty task search for a specific lookup before allowing a named search',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[],limited:false},sources:[],fingerprint:hash('empty')}))
  let calls=0
  const call:ModelCall=async input=>{
   if(++calls===1)return output(request('  '))
   if(calls===2){
    expect(input.system).toContain('The empty task search is outside the specific task request and was not executed')
    expect(JSON.parse(input.prompt)).not.toHaveProperty('readResults')
    return output(request('合成任务'))
   }
   return output('没有查到合成任务。')
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'specific'})
  expect(result).toMatchObject({failure:null,text:'没有查到合成任务。',ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'合成任务'},'tasks')
 })
 it('preserves reported usage and blocks further reads after cancellation',async()=>{
  const controller=new AbortController()
  const value=run(async()=>{controller.abort();return output(request('one'))},16000,controller.signal)
  expect(await value.result).toMatchObject({failure:'MODEL_FAILED',inputTokens:100,outputTokens:100,text:''})
  expect(value.read).not.toHaveBeenCalled()
 })
 it.each(['{"kind":"read","request":{"kind":"delete_task","id":"1"}}','{"kind":"read","request":','{"kind":"read","request":{"kind":"search_tasks","query":"x","ownerId":"someone"}}','{"kind":"answer","answer":"{\\"kind\\":\\"read\\"}"}'])('does not treat malformed or unlisted protocol as a read or final text: %s',async(text)=>{
  const call=vi.fn<ModelCall>(async()=>output(text)),value=run(call)
  expect(await value.result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',text:'',ownerReadOutcome:{status:'incomplete',reads:0,reason:'invalid_output'}})
  expect(call).toHaveBeenCalledTimes(2)
  expect(value.read).not.toHaveBeenCalled()
 })
 it.each(["我正在用 owner_read(kind='search_tasks')。", "已调用 search_tasks('合成任务')。"])('corrects accidentally printed tool calls without displaying or executing them: %s',async text=>{
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(text)).mockResolvedValueOnce(output('可以帮你查询，需要具体任务名称。'))
  const value=run(call)
  expect(await value.result).toMatchObject({failure:null,text:'可以帮你查询，需要具体任务名称。',ownerReadOutcome:{status:'answered',reads:0}})
  expect(call).toHaveBeenCalledTimes(2)
  expect(value.read).not.toHaveBeenCalled()
 })
 it.each([undefined,'deepseek'] as const)('supplies the strict schema derived from the authorized read validator for provider %s',async provider=>{
  let calls=0
  const value=run(async input=>{
   calls++
   const {$schema:_,...requestSchema}=z.toJSONSchema(OwnerReadRequest,{target:'draft-7'})
   expect(input.ownerReadSchema).toEqual({type:'object',...requestSchema})
   expect(input.system).toContain('Call the owner_read tool once per reading step')
   if(calls===1)return {...output(request('')),finishReason:'tool-calls'}
   expect(JSON.parse(input.prompt).readResults).toEqual([{request:{kind:'search_tasks',query:''},data:{state:'available',records:[]}}])
   return output('查询完成，暂未返回匹配的待办。')
  },16000,undefined,provider)
  expect(await value.result).toMatchObject({failure:null,text:'查询完成，暂未返回匹配的待办。',ownerReadOutcome:{status:'answered',reads:1}})
  expect(calls).toBe(2)
 })
 it.each([1,2])('preserves original search count when detail reads cover returned records (%s original)',async count=>{
  const records=[{id:'task-1',title:'合成任务一'},{id:'task-2',title:'合成任务二'}].slice(0,count)
  const sources=records.map(record=>({kind:'personal_task',id:record.id,version:1}))
  const detail={...records[0],status:'active'}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>request.kind==='search_tasks'
   ? {request,data:{state:'available',records,limited:false},sources,fingerprint:hash('search')}
   : {request,data:{state:'available',record:detail},sources:sources.slice(0,1),fingerprint:hash('detail')})
  let calls=0
  const call:ModelCall=async input=>{
   if(++calls===1)return output(request('合成任务'))
   const {readResults}=JSON.parse(input.prompt)
   if(calls===2){
    expect(readResults[0].data).toEqual({state:'available',records,limited:false})
    return output(JSON.stringify({kind:'read',request:{kind:'read_task',id:'task-1',scope:'personal'}}))
   }
   expect(input.system).toContain('coveredByLaterResultsCount counts matches represented in later results')
   expect(readResults[0].data).toEqual({state:'available',records:records.slice(1),limited:false,returnedCount:count,coveredByLaterResultsCount:1})
   expect(readResults[1].data).toEqual({state:'available',record:detail})
   return output('合成任务一正在进行。')
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{}})
  expect(result).toMatchObject({failure:null,text:'合成任务一正在进行。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(read).toHaveBeenCalledTimes(2)
 })
 it.each(['qwen','doubao'] as const)('retains the exact JSON fallback for provider %s',async provider=>{
  let calls=0
  const value=run(async input=>{
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.system).toContain('{"kind":"read","request":{"kind":"search_tasks","query":""}}')
   return output(++calls===1?request('合成任务'):'查到了相关记录。')
  },16000,undefined,provider)
  expect(await value.result).toMatchObject({failure:null,text:'查到了相关记录。',ownerReadOutcome:{status:'answered',reads:1}})
 })
 it.each(['search_tasks','name','type','tool','method'])('corrects a malformed operation field (%s) without executing it',async alias=>{
  let calls=0
  const value=run(async input=>{
   calls++
   if(calls===1)return output(JSON.stringify({kind:'read',request:{[alias]:'search_tasks',query:'合成任务'}}))
   if(calls===2){
    expect(input.system).toContain('Your last response did not match the read protocol')
    expect(JSON.parse(input.prompt)).not.toHaveProperty('readResults')
    return output(request('合成任务'))
   }
   return output('没有查到匹配的记录。')
  })
  expect(await value.result).toMatchObject({failure:null,text:'没有查到匹配的记录。',inputTokens:300,outputTokens:300,ownerReadOutcome:{status:'answered',reads:1}})
  expect(value.read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'合成任务'},'tasks')
 })
 it('corrects one repeated read and preserves actual read count and usage',async()=>{
  let calls=0
  const value=run(async input=>{
   if(++calls<3)return output(request(''))
   expect(input.system).toContain('That exact request was already executed')
   expect(input.system).toContain('No further read is permitted')
   expect(input.ownerReadSchema).toBeUndefined()
   expect(JSON.parse(input.prompt).readResults).toHaveLength(1)
   return output('暂未发现记录。')
  })
  expect(await value.result).toMatchObject({failure:null,inputTokens:300,outputTokens:300,ownerReadOutcome:{status:'answered',reads:1}})
  expect(value.read).toHaveBeenCalledTimes(1)
  expect(value.activity).toHaveBeenCalledWith('composing')
 })
 it.each([
  {retry:request('合成任务'),final:'查到合成任务正在进行。',failure:null},
  {retry:'{"kind":"invalid"}',final:'查到合成任务正在进行。',failure:null},
  {retry:request('合成任务'),final:'{"kind":"invalid"}',failure:'OWNER_READ_INCOMPLETE'},
 ])('allows one final synthesis of authorized results after an unsuccessful correction: $retry, $failure',async ({retry,final,failure})=>{
  const record={id:'task-1',title:'合成任务',status:'active'}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({
   request,data:{state:'available',records:[record]},sources:[{id:record.id,kind:'personal_task',version:1}],fingerprint:hash('synthetic')
  }))
  let calls=0
  const call:ModelCall=async input=>{
   calls++
   if(calls===1){
    expect(input.system).toContain('never make parallel tool calls')
    return {...output(request('合成任务')),finishReason:'tool-calls'}
   }
   const {readResults}=JSON.parse(input.prompt)
   expect(readResults).toHaveLength(1)
   expect(readResults[0].data.records).toEqual([record])
   if(calls===2)return {...output('{"kind":"invalid"}'),finishReason:'tool-calls'}
   if(calls===3){
    expect(input.ownerReadSchema).toBeDefined()
    expect(input.system).toContain('Your last response did not match the read protocol')
    return {...output(retry),finishReason:'tool-calls'}
   }
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.system).toContain('No further read is permitted')
   return output(final)
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{}})
  expect(result).toMatchObject({failure,text:failure?'':final,inputTokens:400,outputTokens:400,ownerReadOutcome:{status:failure?'incomplete':'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'合成任务'},'tasks')
  expect(calls).toBe(4)
 })
 it('removes the native tool schema on the forced final call',async()=>{
  let calls=0
  const value=run(async input=>{
   if(++calls<4){
    expect(input.ownerReadSchema).toBeDefined()
    return output(request('query '+calls))
   }
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.system).toContain('No further read is permitted')
   return output('当前查询结果有限。')
  })
  expect(await value.result).toMatchObject({failure:null,ownerReadOutcome:{status:'answered',reads:3}})
  expect(value.read).toHaveBeenCalledTimes(3)
 })
 it('includes the native tool declaration in the first-call admission bound and output budget',async()=>{
  const bound=chatInputTokenBound(initial.system,initial.prompt)+ownerReadProtocolOverhead(initial)
  expect(ownerReadLoopFits(initial,{maxTokens:bound+127})).toBe(false)
  expect(ownerReadLoopFits(initial,{maxTokens:bound+128})).toBe(true)
  const call=vi.fn<ModelCall>(async input=>{
   expect(input.maxTokens).toBe(128)
   return output('需要更具体的范围。',100,128)
  })
  expect(await run(call,bound+128).result).toMatchObject({failure:null,ownerReadOutcome:{status:'answered',reads:0}})
  expect(await run(call,bound+127).result).toMatchObject({failure:'OUTPUT_LIMIT',ownerReadOutcome:{status:'incomplete',reads:0,reason:'budget'}})
  expect(call).toHaveBeenCalledTimes(1)
 })
 it('rejects a tool finish without a valid call and abandons when usage is unknown',async()=>{
  const call=vi.fn<ModelCall>().mockResolvedValueOnce({...output('Natural-sounding tool output'),finishReason:'tool-calls'}).mockResolvedValueOnce({...output(''),failure:'MALFORMED_RESPONSE',inputTokens:null,outputTokens:null})
  const value=run(call)
  expect(await value.result).toMatchObject({failure:'MALFORMED_RESPONSE',text:'',inputTokens:null,outputTokens:null,ownerReadOutcome:{status:'incomplete',reads:0,reason:'usage_missing'}})
  expect(value.read).not.toHaveBeenCalled()
  expect(call).toHaveBeenCalledTimes(2)
 })
 it('checks live authorization again before a corrective call',async()=>{
  let checks=0
  const call=vi.fn<ModelCall>(async()=>output('{"name":"search_tasks","query":""}'))
  const read=vi.fn()
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{if(++checks===3)throw Error('scope changed')},read,activity:()=>{}})
  expect(result).toMatchObject({failure:'MODEL_FAILED',inputTokens:100,outputTokens:100,text:'',ownerReadOutcome:{status:'incomplete',reads:0,reason:'authorization_failure'}})
  expect(call).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
 })
 it.each(['authorize','read','activity'] as const)('distinguishes exhausted database contention in %s from an authorization change',async stage=>{
  const busy=Object.assign(new Error('private SQL'),{code:'ERR_SQLITE_ERROR',errcode:5})
  let checks=0
  const call=vi.fn<ModelCall>(async()=>output(request('one')))
  const read=vi.fn(async (request:OwnerReadRequest):Promise<OwnerReadResult>=>{
   if(stage==='read')throw busy
   return {request,data:{state:'available',records:[]},sources:[],fingerprint:hash('empty')}
  })
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:async()=>{if(++checks===2&&stage==='authorize')throw busy},read,
   activity:async()=>{if(stage==='activity')throw busy}})
  expect(result).toMatchObject({failure:'MODEL_FAILED',text:'',inputTokens:stage==='activity'?200:100,outputTokens:stage==='activity'?200:100,
   ownerReadOutcome:{status:'incomplete',reads:stage==='activity'?1:0,reason:'database_busy'}})
  expect(call).toHaveBeenCalledTimes(stage==='activity'?2:1)
  expect(read).toHaveBeenCalledTimes(stage==='authorize'?0:1)
 })
})
