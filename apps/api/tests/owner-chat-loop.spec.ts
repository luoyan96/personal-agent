import { describe,it,expect,vi } from 'vitest'
import { ownerReadLoopFits,ownerReadProtocolOverhead,runOwnerReadLoop,wantsOwnerRead,wantsOwnerTaskRead } from '../src/owner-chat-loop.js'
import type { ModelCall, ModelInput, ModelResult } from '../src/execution-worker.js'
import { hash } from '../src/auth.js'
import { chatInputTokenBound } from '../src/chat-model-input.js'
import { OwnerReadRequest, type OwnerReadResult } from '../src/owner-chat-reads.js'
import { ownerReadProtocol } from '../src/owner-chat-protocol.js'
import { PERSONAL_ASSISTANT_PROMPTS } from '../src/generated/personal-assistant-prompts.js'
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
 it('ends tool calls after an unavailable scoped record and asks the final model to report the incomplete check', async () => {
  const read = vi.fn((request: OwnerReadRequest): OwnerReadResult => ({ request, data: { state: 'unavailable' }, sources: [], fingerprint: hash('unavailable') }))
  const call = vi.fn<ModelCall>().mockResolvedValueOnce({ ...output(JSON.stringify({ kind: 'read', request: { kind: 'read_topic', id: 'private-topic' } })), finishReason: 'tool-calls' })
    .mockImplementationOnce(async input => {
      expect(input.ownerReadSchema).toBeUndefined()
      expect(input.system).toContain('identify what could not be completed')
      expect(JSON.parse(input.prompt).toolStop).toEqual({ kind: 'read_topic', status: 'unavailable' })
      return output('当前无法读取这个话题，所以没有核实参数。')
    })
  const result = await runOwnerReadLoop({ initial: { ...initial, provider: 'deepseek' }, budget: { maxTokens: 16000, maxSeconds: 90 },
    call, signal: new AbortController().signal, credential: { apiKey: 'synthetic' }, authorize: () => {}, read, activity: () => {} })
  expect(read).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(2)
  expect(result).toMatchObject({ failure: null, text: '当前无法读取这个话题，所以没有核实参数。', ownerReadOutcome: { status: 'answered', reads: 1 } })
 })
 it('uses authorized roster facts when the model echoes directory fields', async () => {
  const records = [{displayName:'甲',hasPublishedCapability:false},{displayName:'乙',hasPublishedCapability:false}]
  const read = vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,
   data:{state:'available',labId:'lab_private_id',labName:'合成课题组',offset:0,nextOffset:2,totalCount:4,records},
   sources:[],fingerprint:hash('synthetic')}))
  const call = vi.fn<ModelCall>(async (input,_signal,_credential,onDelta) => {
   const {data} = JSON.parse(input.prompt).readResults[0]
   expect(data).toMatchObject({labName:'合成课题组',totalCount:4,nextOffset:2,records:[['甲','No published description'],['乙','No published description']]})
   expect(input.prompt).not.toMatch(/hasPublishedCapability|lab_private_id/u)
   expect(onDelta).toBeUndefined()
   return output('甲和乙还没有发布能力描述（hasPublishedCapability 都是 false）。')
  })
  const result = await runOwnerReadLoop({initial:{...initial,prompt:JSON.stringify({currentRequest:'我们组里有谁？'})},
   budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,credential:{apiKey:'synthetic'},authorize:()=>{},
   read,activity:()=>{},labDirectory:'roster'})
  expect(result).toMatchObject({failure:null,text:'合成课题组共有 4 名成员。本次查到 2 名：甲（暂无公开能力描述）、乙（暂无公开能力描述）。',
   ownerReadOutcome:{status:'answered',reads:1}})
  expect(call).toHaveBeenCalledTimes(1)
 })
 it.each([true,false])('keeps recommendations scoped to published skill evidence (%s)', async clean => {
  const records = [{displayName:'甲',capabilityDescription:'星图校对',isRequester:false},
   {displayName:'乙',capabilityDescription:null,isRequester:true}]
  const read = vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,
   data:{state:'available',labId:'lab_private_id',labName:'合成课题组',offset:0,nextOffset:null,totalCount:2,records},
   sources:[],fingerprint:hash('synthetic')}))
  const call = vi.fn<ModelCall>(async input => {
   expect(input.ownerReadSchema).toBeUndefined()
   expect(JSON.parse(input.prompt).readResults[0].data.records).toEqual([['甲','星图校对'],['乙','No published description','Requester']])
   expect(input.prompt).not.toMatch(/isRequester|capabilityDescription|lab_private_id/u)
   return output(clean ? '可以考虑甲，公开能力描述写有星图校对。' : '甲的 capabilityDescription 是星图校对，乙的 isRequester 是 true。')
  })
  const result = await runOwnerReadLoop({initial:{...initial,prompt:JSON.stringify({currentRequest:'谁适合校对星图？',suggestedSearchQuery:'校对星图'})},
   budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,credential:{apiKey:'synthetic'},authorize:()=>{},
   read,activity:()=>{},labDirectory:'capabilities'})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'read_lab_directory',view:'capabilities',query:'校对星图'},'tasks')
  expect(result).toMatchObject({failure:null,text:clean ? '可以考虑甲，公开能力描述写有星图校对。' : '这次没能根据已查阅的公开资料核实合适的人选。'})
  expect(call).toHaveBeenCalledTimes(1)
 })
 it.each([true, false])('uses the saved native tool capability for custom reads (%s)', async nativeTools => {
  const route = {...initial,provider:'custom' as const,baseUrl:'https://provider.example/v1',nativeTools}
  const read = vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[]},sources:[],fingerprint:hash('synthetic')}))
  const call = vi.fn<ModelCall>()
    .mockResolvedValueOnce({...output(nativeTools ? request('') : ['```json',request(''),'```'].join('\n')),finishReason:nativeTools?'tool-calls':'stop'})
    .mockResolvedValueOnce(output('未找到待办。'))
  const result = await runOwnerReadLoop({initial:route,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
    credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{}})
  expect(result).toMatchObject({failure:null,text:'未找到待办。',ownerReadOutcome:{status:'answered',reads:1}})
  const first = call.mock.calls[0]![0]
  expect(first).toMatchObject({provider:'custom',baseUrl:route.baseUrl})
  expect(first.reasoningEffort).toBeUndefined()
  expect(Boolean(first.ownerReadSchema)).toBe(nativeTools)
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:''},'tasks')
 })
 it.each(['上次定的标题是啥','昨天我们聊了啥','我的计划到哪一步了','查一下我的待办','Which tasks are pending?'])('recognizes natural recall and status questions: %s',text=>expect(wantsOwnerRead(text)).toBe(true))
 it.each(['你好','这组数据能说明因果吗？','你能读我所有记忆吗？','帮我记下这个待办'])('keeps other conversation routes eligible for their existing handlers: %s',text=>expect(wantsOwnerRead(text)).toBe(false))
 it.each(['查一下我的待办','我还有几条待办？','列出待验收事项','Which tasks are pending?','我目前有什么需要执行的任务','我目前有什么需要执行的个人任务'])('recognizes requests needing actual task data: %s',text=>expect(wantsOwnerTaskRead(text)).toBe(true))
 it.each(['帮我记下这个待办','为什么天空是蓝色的？','任务管理方法怎么使用？','如何查看任务列表？','我该如何查看任务？','任务有哪些管理方法？','What is a task?','How should I view my tasks?'])('does not require task data for general or write requests: %s',text=>expect(wantsOwnerTaskRead(text)).toBe(false))
 it.each(['none','unrelated','unavailable'] as const)('rejects an ungrounded task answer after bounded correction (%s)',async mode=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:mode==='unavailable'?{state:'unavailable'}:{state:'available',records:[]},sources:[],fingerprint:hash('synthetic')}))
  const call=vi.fn<ModelCall>(async input=>{
   if(mode!=='none'&&call.mock.calls.length===1)return output(mode==='unrelated'?JSON.stringify({kind:'read',request:{kind:'search_memories',query:''}}):request(''))
   return output('你目前没有待办。')
  })
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',text:'',ownerReadOutcome:{status:'incomplete',reads:mode==='none'?0:1,reason:'missing_task_read'}})
 })
 it('can recover a premature zero-read answer using authoritative inventory data',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[{id:'todo',title:'核对封面色样'}]},sources:[],fingerprint:hash('synthetic')}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output('你目前没有待办。')).mockResolvedValueOnce(output(request(''))).mockResolvedValueOnce(output('你有一项待办：核对封面色样。'))
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:null,text:'你有一项待办：核对封面色样。',ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:''},'tasks')
 })
 it('uses the full inventory count when a model incorrectly counts a truncated page',async()=>{
  const records=Array.from({length:8},(_,index)=>({id:`todo-${index}`,title:`待办${index}`,statusMeaning:'未完成',quadrant:'urgent_important',priorityDueDate:null}))
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',totalCount:12,limited:true,records},sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request(''))).mockResolvedValueOnce(output('共八条。'))
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result.text).toContain('共有 12 项')
  expect(result.text).toContain('还有 4 项未展开')
  expect(result.text).not.toContain('共八条')
  expect(result.ownerReadOutcome).toEqual({status:'answered',reads:1})
 })
 it.each([
  {totalCount:12,answer:'建议先做待办0。我今天只建议这一项。',coverage:true,expected:'建议先做待办0。我今天只建议这一项。'},
  {totalCount:12,answer:'其中今天没有任务到期。共有2项紧急任务，建议先做待办0。',coverage:true,expected:'其中今天没有任务到期。共有2项紧急任务，建议先做待办0。'},
  {totalCount:10,answer:'你当前共有10项任务。',coverage:true,expected:'你当前共有10项任务。'},
  {totalCount:3,answer:'你有两项任务。',coverage:false,expected:'你当前共有 3 项未结束任务。'},
 ])('uses authorized counts and preserves task advice for $answer',async ({totalCount,answer,coverage,expected})=>{
  const records=Array.from({length:Math.min(8,totalCount)},(_,index)=>({id:`todo-${index}`,title:`待办${index}`,statusMeaning:'未完成',quadrant:'urgent_important',priorityDueDate:null}))
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',totalCount,records},sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request(''))).mockResolvedValueOnce(output(answer))
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result.failure).toBeNull()
  expect(result.text).toContain(expected)
  if(coverage)expect(result.text).toBe(`${answer}\n\n本次读取了 8 项，当前共有 ${totalCount} 项未结束任务。`)
  if(!coverage)expect(result.text).not.toContain(answer)
 })
 it('keeps the personal count distinct from the combined inventory total',async()=>{
  const answer = '你目前有 1 项个人待办。课题组还有 2 项任务。'
  const records = [{ id:'personal',scope:'personal' },{ id:'lab1',scope:'lab' },{ id:'lab2',scope:'lab' }]
  const read = vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',totalCount:3,
   countsByScope:{personal:1,lab:2},records},sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const call = vi.fn<ModelCall>().mockResolvedValueOnce(output(request(''))).mockResolvedValueOnce(output(answer))
  const result = await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory',taskDomain:'all'})
  expect(result).toMatchObject({failure:null,text:answer})
 })
 it('carries the classified domain and participation onto an unscoped or differently scoped tool request',async()=>{
  const read = vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',totalCount:1,records:[{id:'personal'}]},
   sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const call = vi.fn<ModelCall>().mockResolvedValueOnce(output(JSON.stringify({kind:'read',
   request:{kind:'search_tasks',query:'',scope:'lab',participation:'mine'}}))).mockResolvedValueOnce(output('你有一项需要处理的个人待办。'))
  const result = await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory',taskDomain:'personal',taskParticipation:'actionable'})
  expect(result.failure).toBeNull()
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'',scope:'personal',participation:'actionable'},'tasks')
 })
 it('can use more than three reads for consecutive authorized pages without claiming omitted coverage',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>{
   const offset=request.kind==='search_tasks'?request.offset??0:0
   const records=[{id:`todo-${offset}`,title:`待办${offset}`,statusMeaning:'未完成'}]
   return {request,data:{state:'available',totalCount:5,records,offset,nextOffset:offset<4?offset+1:null},sources:[],fingerprint:hash(`page-${offset}`),taskPageVersion:1}
  })
  const call=vi.fn<ModelCall>(async input=>{
   const count=JSON.parse(input.prompt).readResults?.length??0
   if(count===5)return output('共有五项任务。')
   return output(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:'',offset:count}}))
  })
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:null,text:'共有五项任务。',ownerReadOutcome:{status:'answered',reads:5}})
  expect(call).toHaveBeenCalledTimes(6)
 })
 it('prefetches the authorized next inventory page before tight synthesis in a 16k turn',async()=>{
  const records=Array.from({length:12},(_,index)=>({
   id:`todo-${index}`,scope:'personal',title:`待执行的个人事项${index+1}`,status:'ready',myTask:true,myActions:['complete'],
   personalTodo:true,pendingExecution:true,quadrant:null,priorityDueDate:null,
  }))
  function page(request:OwnerReadRequest):OwnerReadResult{
   const offset=request.kind==='search_tasks'?request.offset??0:0
   const rows=records.slice(offset,offset+8)
   return {request,data:{state:'available',records:rows,totalCount:12,offset,returnedCount:rows.length,nextOffset:offset?null:8},
    sources:[],fingerprint:hash(`page-${offset}`),taskPageVersion:1}
  }
  const first=page({kind:'search_tasks',query:''})
  const firstPagePrompt=JSON.stringify({...JSON.parse(initial.prompt),readResults:[{request:first.request,data:first.data}]})
  const finalSystem=initial.system+'\n'+ownerReadProtocol(initial,true)
  const firstUsage=16000-chatInputTokenBound(finalSystem,firstPagePrompt)-100-3700
  const read=vi.fn(page)
  const authorize=vi.fn()
  const call=vi.fn<ModelCall>(async input=>{
   const reads=JSON.parse(input.prompt).readResults
   if(!reads)return output(request(''),firstUsage,100)
   expect(input.ownerReadSchema).toBeUndefined()
   expect(reads).toHaveLength(2)
   return output(reads.flatMap((page: {data:{records:typeof records}})=>page.data.records.map(record=>record.title)).join('\n'))
  })
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize,read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:null,text:records.map(record=>record.title).join('\n'),inputTokens:firstUsage+100,
   outputTokens:200,ownerReadOutcome:{status:'answered',reads:2}})
  expect(read).toHaveBeenNthCalledWith(2,{kind:'search_tasks',query:'',offset:8},'tasks')
  expect(authorize.mock.invocationCallOrder[3]).toBeLessThan(read.mock.invocationCallOrder[1]!)
  expect(call).toHaveBeenCalledTimes(2)
 })
 it.each([
  {provider:undefined,indexes:'[0]',text:'核对封面色样仍待执行。',failure:null},
  {provider:undefined,indexes:'[]',text:'在已查阅的任务中没有找到对应的事项。',failure:null},
  {provider:undefined,indexes:'[3]',text:'',failure:'OWNER_READ_INCOMPLETE'},
  ...(['qwen','doubao','custom'] as const).map(provider=>({provider,indexes:'[0]',text:'核对封面色样仍待执行。',failure:null})),
 ])('screens specific matches through a bounded selection call ($provider, $indexes)',async ({provider,indexes,text,failure})=>{
  const baseUrl = provider==='custom' ? 'https://provider.example/v1' : undefined
  const candidate={id:'cover',scope:'personal',title:'核对封面色样',status:'ready',myTask:true,pendingExecution:true}
  const unrelated={id:'unrelated',scope:'personal',title:'未选择的待办',status:'ready'}
  const weak={id:'weak',scope:'personal',title:'待办检查',status:'ready',match:'approximate'}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,
   data:{state:'available',records:[weak],totalCount:1,exactMatchCount:0,semanticCandidates:[candidate,unrelated],candidateNextOffset:12},
   sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const authorize=vi.fn()
  const call=vi.fn<ModelCall>(async input=>{
   const prompt=JSON.parse(input.prompt)
   if(prompt.candidateTitles){
    expect(prompt).toEqual({currentRequest:'检查书皮配色的任务还有吗？',query:'检查书皮配色',
     candidateTitles:[[0,weak.title],[1,candidate.title],[2,unrelated.title]]})
    expect(input.ownerReadSchema).toBeUndefined()
    expect(input.reasoningEffort).toBe(provider ? undefined : 'off')
    expect(input.provider).toBe(provider)
    expect(input.baseUrl).toBe(baseUrl)
    expect(input.maxTokens).toBe(128)
    return output(indexes==='[0]'?'[1]':indexes)
   }
   const reads=prompt.readResults
   if(!reads)return output(request('检查书皮配色'))
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.prompt).not.toContain(unrelated.title)
   expect(input.prompt).not.toContain(weak.title)
   const columns=reads[0].data.semanticCandidateColumns
   expect(reads[0].data).not.toHaveProperty('totalCount')
   expect(reads[0].data.candidateNextOffset).toBe(12)
   if(indexes==='[0]')expect(reads[0].data.semanticCandidates[0][columns.indexOf('pendingExecution')]).toBe(true)
   if(indexes==='[]')expect(reads[0].data.semanticCandidates).toEqual([])
   return output(text)
  })
  const result=await runOwnerReadLoop({initial:{...initial,provider,baseUrl,prompt:JSON.stringify({currentRequest:'检查书皮配色的任务还有吗？'})},
   budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize,read,activity:()=>{},taskSearchScope:'specific'})
  expect(read).toHaveBeenNthCalledWith(1,{kind:'search_tasks',query:'检查书皮配色',recall:true},'tasks')
  expect(result).toMatchObject({failure,text,inputTokens:failure?200:300,outputTokens:failure?200:300,ownerReadOutcome:{reads:1}})
  expect(authorize.mock.invocationCallOrder[2]).toBeLessThan(call.mock.invocationCallOrder[1]!)
  expect(call).toHaveBeenCalledTimes(failure?2:3)
 })
 it('screens candidate titles within budget after correcting an empty specific search',async()=>{
  const query='核对书皮配色'
  const currentRequest=`查查“${query}”这个任务`
  const projectedInitial={...initial,prompt:JSON.stringify({currentRequest})}
  const namedRequest={kind:'search_tasks' as const,query,recall:true as const}
  const candidates=Array.from({length:12},(_,index)=>({
   id:`todo-${index}`,scope:'personal',title:index===0?'核对封面色样':`其余候选事项${index}的描述`.repeat(8),status:'ready',myTask:true,pendingExecution:true,
  }))
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,
   data:{state:'available',records:[],totalCount:0,exactMatchCount:0,semanticCandidates:candidates},
   sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const selectorPrompt=JSON.stringify({currentRequest,query,candidateTitles:candidates.map(({title},index)=>[index,title])})
  const selectorBound=chatInputTokenBound(PERSONAL_ASSISTANT_PROMPTS.taskRecallSelection,selectorPrompt)+128
  const minimumFinalPrompt=JSON.stringify({currentRequest,readResults:[{request:namedRequest,data:{state:'available',semanticSelection:'evaluated',
   semanticCandidateColumns:['scope','id','title','status','myTask','pendingExecution','quadrant','dueDate','myActions'],semanticCandidates:[]}}]})
  const minimumFinalBound=chatInputTokenBound(initial.system+'\n'+ownerReadProtocol(initial,true),minimumFinalPrompt)+128
  const lookupUsage=16000-selectorBound-minimumFinalBound-256
  const initialInput=Math.floor((lookupUsage-200)/2)
  const call=vi.fn<ModelCall>(async input=>{
   const prompt=JSON.parse(input.prompt)
   if(call.mock.calls.length===1)return output(request(''),initialInput)
   if(call.mock.calls.length===2)return output(request(query),lookupUsage-initialInput-200)
   if(prompt.candidateTitles)return output('[0]')
   expect(prompt.readResults[0].data.semanticCandidates).toEqual([expect.arrayContaining([candidates[0]!.title])])
   expect(input.prompt).not.toContain(candidates[1]!.title)
   return output('核对封面色样仍待执行。')
  })
  const result=await runOwnerReadLoop({initial:projectedInitial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'specific'})
  expect(result).toMatchObject({text:'核对封面色样仍待执行。',failure:null,ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith(namedRequest,'tasks')
  expect(call).toHaveBeenCalledTimes(4)
 })
 it('does not accept an empty named search as evidence for the full current inventory',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[]},sources:[],fingerprint:hash('empty')}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request('无关任务'))).mockResolvedValue(output('没有待办。'))
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',text:'',ownerReadOutcome:{status:'incomplete',reads:1,reason:'missing_task_read'}})
 })
 it.each([
  {hint:'短视频插件',query:'短视频插件',expected:null},
  {hint:'短视频插件',query:'浏览器插件',expected:'OWNER_READ_INCOMPLETE'},
  {hint:'短视频插件',query:'',expected:'OWNER_READ_INCOMPLETE'},
  {hint:'浏览器插件',query:'浏览器插件',expected:'OWNER_READ_INCOMPLETE'},
 ])('requires the current keyword filter for an inventory lookup of $query (route hint $hint)',async({hint,query,expected})=>{
  const currentRequest='查一下标题含『短视频插件』的待执行任务。'
  const filteredInitial={...initial,prompt:JSON.stringify({currentRequest,suggestedSearchQuery:hint})}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[],totalCount:0},sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const answer='没查到标题含短视频插件的待执行任务。'
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request(query))).mockResolvedValue(output(answer))
  const result=await runOwnerReadLoop({initial:filteredInitial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'inventory'})
  expect(result).toMatchObject({failure:expected,text:expected?'':answer,ownerReadOutcome:{reads:1,...(expected?{reason:'missing_task_read'}:{})}})
 })
 it.each(['我目前有什么需要执行的任务','我目前有什么需要执行的个人任务'])('requires a real inventory lookup even without a classified task scope: %s',async currentRequest=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[]},sources:[],fingerprint:hash('empty')}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output('你目前没有待办。')).mockResolvedValueOnce(output(request('无关任务'))).mockResolvedValue(output('你目前没有待办。'))
  const result=await runOwnerReadLoop({initial:{...initial,prompt:JSON.stringify({currentRequest})},budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},requiredTaskRead:wantsOwnerTaskRead(currentRequest)})
  expect(result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',text:'',ownerReadOutcome:{status:'incomplete',reads:1,reason:'missing_task_read'}})
  expect(call).toHaveBeenCalledTimes(3)
 })
 it('does not treat a quoted historical inventory question as the current task query',async()=>{
  const prompt=JSON.stringify({currentRequest:{messageIds:['current']},replyToMessageIds:['quoted'],messages:[
   ['quoted','human',0,'我目前有什么需要执行的个人任务？'],
   ['current','human',0,'封面任务进展如何？'],
  ]})
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[{id:'cover',title:'封面任务'}]},sources:[],fingerprint:hash('synthetic')}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request('封面任务'))).mockResolvedValueOnce(output('封面任务仍需处理。'))
  const result=await runOwnerReadLoop({initial:{...initial,prompt},budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},requiredTaskRead:true})
  expect(result).toMatchObject({failure:null,text:'封面任务仍需处理。',ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'封面任务'},'tasks')
 })
 it('keeps approximate task matches explicitly unconfirmed even when the model asserts a match',async()=>{
  const records=[{id:'todo',title:'浏览器插件归档',match:'approximate'}]
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',exactMatchCount:0,approximateMatchCount:1,records},sources:[],fingerprint:hash('synthetic'),taskPageVersion:1}))
  const call=vi.fn<ModelCall>().mockResolvedValueOnce(output(request('短视频插件'))).mockResolvedValueOnce(output('找到了短视频插件，已经归档。'))
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'specific'})
  expect(result.text).toContain('没有查到与“短视频插件”完全匹配')
  expect(result.text).toContain('可能相关的候选：浏览器插件归档')
  expect(result.text).not.toContain('已经归档')
 })
 it('limits six provider calls and five distinct reads even when the model keeps requesting data',async()=>{
  let calls=0
  const value=run(async()=>output(request(`query ${++calls}`)))
  expect(await value.result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',inputTokens:600,outputTokens:600,text:'',ownerReadOutcome:{status:'incomplete',reads:5,reason:'read_limit'}})
  expect(calls).toBe(6)
  expect(value.read).toHaveBeenCalledTimes(5)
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
 it('keeps the native tool available but turns thinking off when a continued read has little output room',async()=>{
  let calls=0
  const budget=chatInputTokenBound(initial.system,initial.prompt)+ownerReadProtocolOverhead(initial)+4900
  const value=run(async input=>{
   if(++calls===1)return output(request('初始项目'),4200,100)
   if(calls===2){
    expect(input.maxTokens).toBeGreaterThanOrEqual(128)
    expect(input.maxTokens).toBeLessThan(1200)
    expect(input.reasoningEffort).toBe('off')
    expect(input.ownerReadSchema).toBeDefined()
    expect(JSON.parse(input.prompt).readResults).toHaveLength(1)
    return output(request('另一条线索'),100,100)
   }
   expect(JSON.parse(input.prompt).readResults).toHaveLength(2)
   return output('这两次查询均未找到匹配的任务。',100,40)
  },budget,new AbortController().signal,'deepseek')
  expect(await value.result).toMatchObject({failure:null,text:'这两次查询均未找到匹配的任务。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(calls).toBe(3)
 })
 it('answers confirmed habits even when routed to relationship recall and excludes them as original quotes',async()=>{
  const record={id:'confirmed',topic:'沟通习惯',type:'preference',detail:'优先中文图表标签'}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,sources:[],fingerprint:hash('confirmed'),
   data:{state:'available',records:request.kind==='search_memories'&&!request.exact?[record]:[]}}))
  const call=vi.fn<ModelCall>(async input=>{
   expect(JSON.parse(input.prompt).readResults[1].data.records).toEqual([record])
   expect(input.system).toContain('For preferences and habits, use confirmed personal memory')
   return output('你偏好使用中文图表标签。')
  })
  const recall=(memoryVerbatim=false)=>runOwnerReadLoop({initial:{...initial,prompt:JSON.stringify({currentRequest:'我的图表语言偏好是什么？'})},
   budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,credential:{apiKey:'synthetic'},
   authorize:()=>{},activity:()=>{},read,memorySearchScope:'relationship',memoryVerbatim})
  expect(await recall()).toMatchObject({failure:null,text:'你偏好使用中文图表标签。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(await recall(true)).toMatchObject({failure:null,text:'找不到原句。',ownerReadOutcome:{status:'answered',reads:2}})
  expect(call).toHaveBeenCalledTimes(1)
 })
 it('blocks a status-only inventory retry after a named lookup misses',async()=>{
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({request,data:{state:'available',records:[],limited:false},sources:[],fingerprint:hash('empty')}))
  let calls=0
  const call:ModelCall=async input=>{
   if(++calls===1)return output(request('短视频插件'))
   if(calls===2)return output(request('待执行'))
   expect(JSON.parse(input.prompt).readResults).toHaveLength(1)
   return output('未找到对应任务。')
  }
  const result=await runOwnerReadLoop({initial,budget:{maxTokens:16000,maxSeconds:90},call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},taskSearchScope:'specific'})
  expect(result).toMatchObject({failure:null,text:'未找到对应任务。',ownerReadOutcome:{status:'answered',reads:1}})
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'短视频插件',recall:true},'tasks')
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
  expect(read).toHaveBeenNthCalledWith(1,{kind:'search_tasks',query:'短视频插件',recall:true},'tasks')
  expect(read).toHaveBeenNthCalledWith(2,{kind:'search_tasks',query:'影片剪辑',recall:true},'tasks')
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
  expect(read).toHaveBeenCalledExactlyOnceWith({kind:'search_tasks',query:'合成任务',recall:true},'tasks')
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
  {totalCount:0,current:'我目前有什么需要执行的任务',query:'需要执行的任务'},
  {totalCount:3,current:'手头要我出力的还有啥？',query:'要我出力的'},
  {totalCount:3,current:'查一下标题含「核对合成文档」的待执行任务',query:'核对合成文档',literalTitle:true, taskSearchScope:'inventory' as const},
  {totalCount:3,current:'查一下标题含「核对合成文档」的待执行任务',query:'核对合成文档',literalTitle:true},
  {totalCount:3,current:'查一下标题含「核对合成文档」的待执行任务，也列出待办',query:'核对合成文档',literalTitle:true,taskSearchScope:'mixed' as const},
  {totalCount:3,current:'这件还要我做吗？',query:'',previousTitle:'核对合成文档'},
 ])('handles a repeated tool response during forced synthesis ($totalCount, $taskSearchScope, $current)',async ({totalCount,current,query,literalTitle,taskSearchScope,previousTitle})=>{
  const taskRequest={kind:'search_tasks' as const,query:'',scope:'all' as const,participation:'actionable' as const}
  const task={id:'todo',scope:'personal',title:'核对合成文档',status:'ready',myTask:true,myActions:['complete'],quadrant:null,priorityDueDate:null}
  const records=totalCount?[task]:[]
  const data={state:'available',records,totalCount,offset:0,returnedCount:records.length,nextOffset:totalCount?1:null}
  const read=vi.fn((request:OwnerReadRequest):OwnerReadResult=>({
   request,data,sources:[],fingerprint:hash('inventory'),taskPageVersion:1,
  }))
  const context={currentRequest:current,suggestedSearchQuery:query,
   ...(previousTitle&&{previousReadScope:[{kind:'search_tasks',query:previousTitle,taskDomain:'all',taskParticipation:'actionable'}]})}
  const input={...initial,prompt:JSON.stringify(context)}
  const finalPrompt=JSON.stringify({...context,taskSearchFilter:{scope:'all',participation:'actionable'},readResults:[{request:taskRequest,data}]})
  const budget={maxTokens:16000,maxSeconds:90}
  const firstUsage=budget.maxTokens-chatInputTokenBound(input.system+'\n'+ownerReadProtocol(input,true),finalPrompt)-900
  const duplicate={...output(JSON.stringify({kind:'read',request:taskRequest})),finishReason:'tool-calls'}
  const call=vi.fn<ModelCall>(async next=>{
   if(call.mock.calls.length===1)return {...duplicate,inputTokens:firstUsage}
   expect(next.ownerReadSchema).toBeUndefined()
   return duplicate
  })
  const result=await runOwnerReadLoop({initial:input,budget,call,signal:new AbortController().signal,
   credential:{apiKey:'synthetic'},authorize:()=>{},read,activity:()=>{},
   taskDomain:'all',taskParticipation:'actionable',taskSearchScope})
  expect(read).toHaveBeenCalledExactlyOnceWith(taskRequest,'tasks')
  expect(call).toHaveBeenCalledTimes(2)
  expect(result).toMatchObject({inputTokens:firstUsage+100,outputTokens:200,ownerReadOutcome:{reads:1}})
  if(literalTitle||previousTitle){
   expect(result).toMatchObject({failure:'OWNER_READ_INCOMPLETE',text:'',ownerReadOutcome:{reason:'invalid_output'}})
   return
  }
  expect(result).toMatchObject({failure:null,ownerReadOutcome:{status:'answered',reads:1}})
  expect(result.text).toContain(`共有 ${totalCount} 项`)
  if(totalCount){
   expect(result.text).toContain(task.title)
   expect(result.text).toContain('还有 2 项未展开')
  }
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
   if(++calls<6){
    expect(input.ownerReadSchema).toBeDefined()
    return output(request('query '+calls))
   }
   expect(input.ownerReadSchema).toBeUndefined()
   expect(input.system).toContain('No further read is permitted')
   return output('当前查询结果有限。')
  })
  expect(await value.result).toMatchObject({failure:null,ownerReadOutcome:{status:'answered',reads:5}})
  expect(value.read).toHaveBeenCalledTimes(5)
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
