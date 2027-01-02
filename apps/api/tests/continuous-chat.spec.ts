import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,it,expect,vi} from 'vitest'
import {routes,Id,Budget,ModelUsage,Version,Instant,ChatAvailability,PLATFORM_WORK_RULE,AssistantTopicWithEntries,type RouteName} from '@research-agent-platform/contracts'
import {z} from 'zod'
import {readConfig} from '../src/config.js'
import {openDatabase,migrate} from '../src/database.js'
import {createServer} from '../src/server.js'
import {masterAvailable} from '../src/lab-ai-settings.js'
import {ChatWorker,reconcileChat} from '../src/chat-worker.js'
import {chatInputTokenBound} from '../src/chat-model-input.js'
import {canonicalAgentRole} from '../src/agent-roles.js'
import {TopicCuratorWorker} from '../src/topic-curator-worker.js'
import {extendContinuous,startContinuous} from '../src/continuous-chat.js'
import {arxivRecommendationRequest, parseArxivRecommendations, type ArxivSearch} from '../src/arxiv-recommendations.js'
import type {ModelCall,ModelInput,ModelResult} from '../src/execution-worker.js'
import {ownerReadProtocolOverhead} from '../src/owner-chat-loop.js'
import {ownerReadSchemaOverhead} from '../src/owner-chat-protocol.js'
import {DatabaseSync} from 'node:sqlite'
import {ChatService} from '../src/chat.js'
import {serviceFor} from '../src/execution-worker.js'
import {completePersonalTodo} from '../src/workspace.js'
import {authorizeMemoryQuote,parseOwnerSemanticRoute} from '../src/owner-semantic-route.js'

const clean:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{for(const fn of clean.splice(0).reverse())await fn()})
const result=(text:string,extra:Partial<ModelResult>={}):ModelResult=>({text,failure:null,inputTokens:100,outputTokens:100,elapsedMs:20,...extra})
const profile={displayName:'研究助手',introduction:'讨论提供的研究文字',capabilityDescription:'给出文字分析',personality:'直接简洁'}
// Verbatim strict persisted turn shape from pre-creation0.14, also accepted by
// deployed0.18. This is independent of the new optional progress contract.
const LegacyTurn=z.strictObject({id:Id,conversationId:Id,inputMessageId:Id,agentContactId:Id,status:z.enum(['queued','running','waiting_input','succeeded','unavailable','failed','interrupted','cancelled']),failure:z.enum(['MODEL_UNAVAILABLE','INVALID_MODEL_OUTPUT','MODEL_FAILED','LEASE_EXPIRED_USAGE_UNCERTAIN','AUTHORITY_CHANGED','INPUT_CHANGED','BUDGET_EXCEEDED']).nullable(),availability:ChatAvailability,outputMessageId:Id.nullable(),usage:ModelUsage.nullable(),budget:Budget,remainingBudget:Budget.nullable(),allowedActions:z.array(z.enum(['cancel','retry'])).max(2),version:Version,createdAt:Instant,updatedAt:Instant})
async function setup({ownerPrompt=false,desktopFiles=false,provider='deepseek'}:{ownerPrompt?:boolean;desktopFiles?:boolean;provider?:NonNullable<ModelInput['provider']>}={}){
 const dir=mkdtempSync(join(tmpdir(),'rap-continuous-'));clean.push(()=>rmSync(dir,{recursive:true,force:true}))
 // Match the real credential guard on POSIX as well as Windows. A default
 // write is0644 under Linux umask022, correctly rejected as world-readable.
 const key=join(dir,'synthetic.key');writeFileSync(key,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600})
 const config=readConfig({NODE_ENV:'test',APP_ORIGIN:'http://127.0.0.1:4423',DATABASE_PATH:join(dir,'platform.sqlite'),BLOB_ROOT:join(dir,'blobs'),B3_AI_ENABLED:'1',LAB_CREDENTIAL_KEY_FILE:key,CONSTITUTION_RULES:ownerPrompt?'1':'0'})
 expect(masterAvailable(config)).toBe(true)
 mkdirSync(config.blobRoot);const db=openDatabase(config.databasePath,true);migrate(db);clean.push(()=>db.close())
 let app=createServer(config),url=await app.listen({host:'127.0.0.1',port:0});clean.push(()=>app.close())
 const actors:{cookie:string;csrf:string;id:string;username:string}[]=[]
 const call=async(name:RouteName,body:unknown=null,id?:string,actor=0,key:string=randomUUID(),query?:URLSearchParams,messageId?:string,activity=false,longText=false,budgetReason=false,modelReason?:string)=>{
  const route=routes[name],response=await fetch(url+route.path.replace('{id}',id??'').replace('{messageId}',messageId??'')+(query?`?${query}`:''),{method:route.method,headers:{origin:config.origin,'content-type':'application/json','idempotency-key':key,...(activity?{'x-acceptcat-agent-progress':'activity-v1'}:{}),...(longText?{'x-acceptcat-chat-text':'long-v1'}:{}),...(budgetReason?{'x-acceptcat-chat-budget':'reason-v1'}:{}),...(modelReason?{'x-acceptcat-chat-model':modelReason}:{}),...(desktopFiles?{'x-acceptcat-file-delegation':'files-v1'}:{}),...(actors[actor]?{cookie:actors[actor]!.cookie,'x-csrf-token':actors[actor]!.csrf}:{})},...(route.method==='GET'?{}:{body:JSON.stringify(body)})})
  return {status:response.status,value:await response.json() as any,cookie:response.headers.get('set-cookie')?.split(';')[0]??''}
 }
 const password='12345678'
 const login=async(username:string)=>{
  const actor=actors.length,response=await call('login',{username,password},undefined,actor)
  expect(response.status).toBe(200)
  actors.push({cookie:response.cookie,csrf:'',id:response.value.data.id,username})
  const session=await call('session',null,undefined,actor)
  expect(session.status).toBe(200)
  actors[actor]!.csrf=session.value.data.csrfToken
  return actor
 }
 for(const actor of [0,1]){
  const username=`continuous_${randomUUID().slice(0,8)}`
  expect((await call('register',{username,password,displayName:`连续聊天者${actor}`},undefined,actor)).status).toBe(201)
  await login(username)
  const model=await call('createPersonalModel',{name:'合成模型',provider,model:provider==='deepseek'?'deepseek-flash':'synthetic-chat-model',apiKey:'synthetic-no-live-key',enabled:true},undefined,actor)
  expect(model.status,JSON.stringify(model.value)).toBe(201)
 }
 const own=(await call('personalConversation',{})).value.data
 const send=async(text:string,key:string=randomUUID(),continuous=true)=>{const r=await call('agentChatMessage',{text,continuous},own.conversation.id,0,key);expect(r.status,JSON.stringify(r.value)).toBe(201);return r.value.data}
 const turn=async(id:string)=>(await call('chatTurn',null,id)).value.data
 const progress=async(id:string)=>(await call('chatTurnProgress',null,id)).value.data
 const tick=(model:ModelCall,ready=true,paperSearch?:ArxivSearch)=>new ChatWorker(db,config,model,undefined,ready?()=>Date.now()+10000:Date.now,paperSearch).tick()
 const count=(table:string)=>Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n)
 const restart=async()=>{await app.close();app=createServer(config);url=await app.listen({host:'127.0.0.1',port:0})}
 return {db,config,call,own,send,turn,progress,tick,count,actors,login,restart}
}

function captureChatLogs() {
 const log=vi.spyOn(console,'log').mockImplementation(()=>{})
 clean.push(()=>log.mockRestore())
 return log
}

type ModelDelta = NonNullable<Parameters<ModelCall>[3]>

async function beforeModelFinal(
 run: (model: ModelCall) => Promise<boolean>, final: ModelResult, inspect: (delta: ModelDelta) => Promise<void>,
) {
 let entered!: (delta: ModelDelta | undefined) => void, finish!: (value: ModelResult) => void
 const started = new Promise<ModelDelta | undefined>(resolve => { entered = resolve })
 const response = new Promise<ModelResult>(resolve => { finish = resolve })
 const worker = run(async (_input, _signal, _credential, delta) => { entered(delta); return response })
 try {
  const delta = await Promise.race([started, worker.then(() => { throw new Error('The model did not start streaming') })])
  if (!delta) throw new Error('The model did not receive a streaming callback')
  await inspect(delta)
 } finally {
  finish(final)
  await worker
 }
}

function emitDraftChunks(delta: ModelDelta, ...chunks: string[]) {
 const startedAt = performance.now()
 const clock = vi.spyOn(performance, 'now')
 // These cases verify filtering at chunk boundaries. Space them apart so each
 // is evaluated immediately. The long-reply test separately covers throttling.
 try {
  for (const [index, chunk] of chunks.entries()) {
   clock.mockReturnValue(startedAt + index * 1000)
   delta(chunk)
  }
 } finally {
  clock.mockRestore()
 }
}

describe('semantic owner routing', {timeout: 20000}, () => {
 it.each([
  {providerFailure:'AUTH', finishReason:'error', stage:'provider_error', failure:'AUTH', terminal:'error'},
  {providerFailure:'USAGE_UNCERTAIN', finishReason:'stop', stage:'usage_missing', failure:'USAGE_UNCERTAIN', terminal:'stop'},
  {providerFailure:'SYNTHETIC_PRIVATE_PROVIDER_ERROR', finishReason:'synthetic-private-finish', stage:'provider_error', failure:'UNKNOWN_MODEL_ERROR', terminal:undefined},
 ])('records safe diagnostics for classifier $failure before any reply call', async ({providerFailure,finishReason,stage,failure,terminal})=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}), sent=await s.send('你好')
  const log=captureChatLogs()
  const classify=vi.fn(async()=>result('SYNTHETIC_PRIVATE_PROVIDER_BODY',{failure:providerFailure,finishReason,inputTokens:null,outputTokens:null,elapsedMs:800}))
  const answer=vi.fn(async()=>result('这里不应发出答复。'))
  const worker=new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,classify)

  expect(await worker.tick()).toBe(true)
  expect(await worker.tick()).toBe(false)
  expect(classify).toHaveBeenCalledOnce()
  expect(answer).not.toHaveBeenCalled()
  expect(s.count('chat_attempts')).toBe(1)
  const turn=await s.turn(sent.turn.id)
  expect(turn).toMatchObject({status:'failed',failure:'MODEL_FAILED',outputMessageId:null,remainingBudget:null,allowedActions:[],usage:{inputTokens:null,outputTokens:null,elapsedMs:expect.any(Number)}})
  expect(turn).not.toHaveProperty('ownerSemanticRouteDiagnostic')
  const request=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(request.ownerSemanticRouteDiagnostic).toMatchObject({status:'failed',stage,failure,inputTokens:null,outputTokens:null})
  expect(request.ownerSemanticRouteDiagnostic.finishReason).toBe(terminal)
  expect(request).not.toHaveProperty('modelOutputDiagnostic')
  expect(JSON.stringify([request.ownerSemanticRouteDiagnostic,log.mock.calls])).not.toMatch(/SYNTHETIC_PRIVATE_PROVIDER|synthetic-private-finish|synthetic-no-live-key|你好/)

  await s.restart()
  const restored=await s.turn(sent.turn.id)
  expect(restored).toMatchObject({status:'failed',failure:'MODEL_FAILED',remainingBudget:null,allowedActions:[]})
  const optedIn=await s.call('chatTurn',null,restored.id,0,undefined,undefined,undefined,false,false,false,'reason-v1')
  expect(optedIn.value.data).not.toHaveProperty('modelFailureReason')
  const retry=await s.call('retryChatTurn',{expectedVersion:restored.version,budget:{maxTokens:4000,maxSeconds:10}},restored.id)
  expect(retry.status).toBe(409)
  expect(retry.value.error.code).toBe('INVALID_STATE')
  expect(s.count('chat_turns')).toBe(1)
  expect(s.count('chat_attempts')).toBe(1)
 })

 it.each(['classifier','answer'] as const)('projects provider quota from the %s only for opted-in requester reads', async phase=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}), sent=await s.send('你好')
  const quota=result('',{failure:'QUOTA',finishReason:'error',inputTokens:null,outputTokens:null,elapsedMs:786})
  const classify=vi.fn(async()=>phase==='classifier'?quota:result('{"kind":"chat"}'))
  const answer=vi.fn(async()=>quota)
  expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,classify).tick()).toBe(true)
  expect(classify).toHaveBeenCalledOnce()
  expect(answer).toHaveBeenCalledTimes(phase==='answer'?1:0)

  const legacy=await s.turn(sent.turn.id)
  expect(LegacyTurn.safeParse(legacy).success).toBe(true)
  const persisted=JSON.parse(String(s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(sent.turn.id)!.document))
  expect(LegacyTurn.safeParse(persisted).success).toBe(true)
  const read=(name:'chatTurn'|'chatTurnLive', version:string, actor=0)=>s.call(name,null,sent.turn.id,actor,undefined,undefined,undefined,false,false,false,version)
  const optedIn=(await read('chatTurn','reason-v1')).value.data
  expect(optedIn).toEqual({...legacy,modelFailureReason:'quota'})
  expect(optedIn).toMatchObject({status:'failed',failure:'MODEL_FAILED',remainingBudget:null,allowedActions:[],usage:{inputTokens:null,outputTokens:null}})
  expect((await read('chatTurn','unknown')).value.data).toEqual(legacy)
  expect((await read('chatTurnLive','reason-v1')).value.data.turn).toEqual(optedIn)
  expect((await s.call('chatTurnLive',null,sent.turn.id)).value.data.turn).toEqual(legacy)
  expect((await read('chatTurn','reason-v1',1)).status).toBe(404)
  expect((await read('chatTurnLive','reason-v1',1)).status).toBe(404)

  const transcript=async(revision:string|null,version?:string)=>{
   const query=new URLSearchParams({known:JSON.stringify([{messageId:sent.message.id,revision}])})
   return (await s.call('chatTranscriptSync',null,sent.turn.conversationId,0,undefined,query,undefined,false,false,false,version)).value.data.changes
  }
  const [before]=await transcript(null)
  expect(before.turns).toEqual([legacy])
  const [after]=await transcript(before.revision,'reason-v1')
  expect(after.turns).toEqual([optedIn])
  expect(after.revision).not.toBe(before.revision)
  expect(await transcript(after.revision,'reason-v1')).toEqual([])
 })

 it('streams a long plain answer before completion within the turn budget shared with classification',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const sent=await s.send('请用 1800 字介绍海洋环流。')
  const routeUsage={inputTokens:1240,outputTokens:40,elapsedMs:1500}
  const answerUsage={inputTokens:1766,outputTokens:4101,elapsedMs:31900}
  const start='海洋环流从风和密度差两方面理解。\n\n'
  const middle='表层风推动海水，温度与盐度影响密度。'.repeat(100)
  const end='\n\n两种驱动力共同塑造全球海洋的热量输送。'
  const answer=start+middle+end
  const route:ModelCall=async(_input,_signal,_credential,onDelta)=>{
   expect(onDelta).toBeUndefined()
   return result('{"kind":"chat","relevantDialogueIds":[],"relevantMemoryIds":[]}',routeUsage)
  }
  const model:ModelCall=async(input,_signal,_credential,onDelta)=>{
   expect(input.reasoningEffort).toBe('off')
   expect(input.maxTokens).toBe(sent.turn.budget.maxTokens-routeUsage.inputTokens-routeUsage.outputTokens-chatInputTokenBound(input.system,input.prompt))
   expect(input.maxTokens).toBeGreaterThanOrEqual(answerUsage.outputTokens)
   expect(input.timeoutMs).toBeLessThan(sent.turn.budget.maxSeconds*1000)
   expect(onDelta).toBeDefined()
   onDelta?.(start)
   await vi.waitFor(async()=>expect(await s.progress(sent.turn.id)).toMatchObject({phase:'streaming',text:start,finalMessageId:null}))
   onDelta?.(middle)
   await vi.waitFor(async()=>expect(await s.progress(sent.turn.id)).toMatchObject({phase:'streaming',text:start+middle,finalMessageId:null}))
   return result(answer,{...answerUsage,finishReason:'stop'})
  }
  expect(await new ChatWorker(s.db,s.config,model,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',budget:{maxTokens:16000,maxSeconds:90},
   usage:{inputTokens:3006,outputTokens:4141,elapsedMs:33400}})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:answer,finalMessageId:expect.any(String)})
  expect(s.count('chat_attempts')).toBe(1)
 })

 it.each(['qwen','doubao'] as const)('keeps the plain reply allowance for %s',async provider=>{
  const s=await setup({ownerPrompt:true,provider}), sent=await s.send('介绍一下海洋环流。')
  await s.tick(async input=>{
   expect(input.provider).toBe(provider)
   expect(input.maxTokens).toBe(4096)
   expect(input.reasoningEffort).toBeUndefined()
   return result('风与海水密度差都能推动海洋环流。')
  })
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded'})
 })

 it('projects a confirmed output limit only in opted-in requester reads',async()=>{
  const s=await setup({ownerPrompt:true}), sent=await s.send('写一篇合成综述。')
  const diagnostic=result('',{failure:'OUTPUT_LIMIT',finishReason:'max-tokens'})
  await s.tick(async()=>diagnostic)
  const legacy=await s.turn(sent.turn.id)
  expect(legacy).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED'})
  expect(LegacyTurn.safeParse(legacy).success).toBe(true)
  const read=async(name:'chatTurn'|'chatTurnLive',id=sent.turn.id,actor=0)=>(await s.call(name,null,id,actor,undefined,undefined,undefined,false,false,true))
  expect((await read('chatTurn')).value.data.budgetReason).toBe('output_limit')
  expect((await read('chatTurnLive')).value.data.turn.budgetReason).toBe('output_limit')
  expect((await s.call('chatTurnLive',null,sent.turn.id)).value.data.turn).not.toHaveProperty('budgetReason')
  expect((await read('chatTurn',sent.turn.id,1)).status).toBe(404)
  const transcript=async(revision:string|null,budgetReason:boolean)=>{
   const query=new URLSearchParams({known:JSON.stringify([{messageId:sent.message.id,revision}])})
   return (await s.call('chatTranscriptSync',null,sent.turn.conversationId,0,undefined,query,undefined,false,false,budgetReason)).value.data.changes
  }
  const [before]=await transcript(null,false)
  expect(before.turns[0]).not.toHaveProperty('budgetReason')
  const [after]=await transcript(before.revision,true)
  expect(after.turns[0].budgetReason).toBe('output_limit')
  expect(after.revision).not.toBe(before.revision)
  expect(await transcript(before.revision,false)).toEqual([])
  expect(await transcript(after.revision,true)).toEqual([])
  const unknown=await s.send('写另一篇合成综述。')
  await s.tick(async()=>result('',{failure:'OUTPUT_LIMIT'}))
  expect((await read('chatTurn',unknown.turn.id)).value.data).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED'})
  expect((await read('chatTurn',unknown.turn.id)).value.data).not.toHaveProperty('budgetReason')
 })

 it('reports a provider-confirmed owner read output limit and keeps local allowance failures generic',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const route:ModelCall=async()=>result('{"kind":"read","taskSearchScope":"inventory"}')
  for(const overAllowance of [false,true]){
   const sent=await s.send('我目前有什么待办？')
   const model:ModelCall=async(input,_signal,_credential,onDelta)=>{
    expect(input.ownerReadSchema).toBeDefined()
    expect(onDelta).toBeUndefined()
    return result('',{failure:'OUTPUT_LIMIT',finishReason:'max-tokens',outputTokens:input.maxTokens+Number(overAllowance)})
   }
   expect(await new ChatWorker(s.db,s.config,model,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
   const turn=(await s.call('chatTurnLive',null,sent.turn.id,0,undefined,undefined,undefined,false,false,true)).value.data.turn
   expect(turn).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED',outputMessageId:null})
   if(overAllowance)expect(turn).not.toHaveProperty('budgetReason')
   else expect(turn.budgetReason).toBe('output_limit')
  }
 })

 it('uses semantic selection of a distant private memory and reacquires read evidence on an elliptical follow-up',async()=>{
  const s=await setup({ownerPrompt:true})
  const saved=await s.call('createPersonalMemory',{topic:'饮食禁忌',content:'对甲壳类过敏 ARCHIVED_FACT',scope:'topic'})
  const memory=saved.value.data
  expect(saved.status).toBe(201)
  await s.call('createPersonalMemory',{topic:'住所',content:'UNRELATED_BODY',scope:'topic'})
  await s.call('createPersonalMemory',{topic:'饮食禁忌',content:'FOREIGN_BODY',scope:'topic'},undefined,1)
  const first=await s.send('晚上餐厅有波士顿龙虾，适合我吗？')
  const route:ModelCall=async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.personalMemories).toContainEqual(expect.objectContaining({id:memory.id,topic:'饮食禁忌'}))
   expect(input.prompt).not.toMatch(/ARCHIVED_FACT|UNRELATED_BODY|FOREIGN_BODY/)
   return result(JSON.stringify({kind:'read',query:'甲壳类',relevantMemoryIds:[memory.id],relevantDialogueIds:[],useActiveTopic:false}))
  }
  let calls=0
  const answer:ModelCall=async input=>{
   expect(input.prompt).not.toMatch(/UNRELATED_BODY|FOREIGN_BODY/)
   if(++calls===1)return result(JSON.stringify({kind:'read',request:{kind:'search_memories',query:'甲壳类',ids:[memory.id]}}),{finishReason:'tool-calls'})
   expect(input.prompt).toContain('ARCHIVED_FACT')
   return result('你有相关过敏记录，不建议点这道菜。')
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(await s.turn(first.turn.id)).toMatchObject({status:'succeeded'})
  const next=await s.send('那改点螃蟹呢？')
  calls=0
  const follow:ModelCall=async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.previousReadScope).toContainEqual({kind:'search_memories',query:'甲壳类',ids:[memory.id]})
   expect(input.prompt).not.toContain('你有相关过敏记录')
   return result(JSON.stringify({kind:'read',query:'甲壳类',relevantMemoryIds:[memory.id],relevantDialogueIds:[first.message.id],useActiveTopic:false,usePreviousReadScope:true}))
  }
  const followAnswer:ModelCall=async(input,signal,credential)=>{
   expect(JSON.parse(input.prompt).previousReadScope).toContainEqual({kind:'search_memories',query:'甲壳类',ids:[memory.id]})
   return answer(input,signal,credential)
  }
  expect(await new ChatWorker(s.db,s.config,followAnswer,undefined,()=>Date.now()+10000,undefined,follow).tick()).toBe(true)
  expect(await s.turn(next.turn.id)).toMatchObject({status:'succeeded'})
  expect(calls).toBe(2)
  const metadata=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(next.turn.id)!.request_json))
  expect(metadata.ownerReadReceipts).toEqual([expect.objectContaining({sources:[expect.objectContaining({id:memory.id,version:memory.version})]})])
  const switched=await s.send('换个话题，解释一下数据去重。')
  const chat:ModelCall=async input=>{
   expect(input.prompt).not.toMatch(/ARCHIVED_FACT|UNRELATED_BODY|FOREIGN_BODY|甲壳类|龙虾|螃蟹/)
   return result('数据去重是根据一定匹配规则合并重复数据。')
  }
  const switchRoute:ModelCall=async()=>result(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[],useActiveTopic:false}))
  expect(await new ChatWorker(s.db,s.config,chat,undefined,()=>Date.now()+10000,undefined,switchRoute).tick()).toBe(true)
  expect(await s.turn(switched.turn.id)).toMatchObject({status:'succeeded'})
 })
 it('answers a recorded intention from memory management without later chat or task evidence',{timeout:60000},async()=>{
  const s=await setup({ownerPrompt:true})
  const subject='打样清单 A052', quote=`${subject}的下一步是核对封套尺寸。`
  const original=await s.send(quote)
  await s.tick(async()=>result('已了解。'))
  const curator=new TopicCuratorWorker(s.db,s.config,Date.now,async()=>result(JSON.stringify({action:'no_change',relationship:{
   remember:[{kind:'open_thread',subject,quote,messageId:original.message.id}],
  }})))
  expect(await curator.tick()).toBe(true)
  const [record]=(await s.call('assistantRelationshipMemories')).value.data
  expect(record).toMatchObject({subject,text:quote,kind:'open_thread',status:'active'})
  await s.send(`${subject}的封套尺寸已经核对。`)
  await s.tick(async()=>result('然后可以让装订厂出样。'))
  const requested=await s.send(`翻一下我以前记的${subject}，当时写的下一步是什么？`)
  const classify:ModelCall=async input=>{
   expect(JSON.parse(input.prompt).relationshipMemories).toContainEqual({subject,kind:'open_thread',status:'active'})
   return result(JSON.stringify({kind:'read',memorySearchScope:'relationship',query:subject}))
  }
  const synthesize:ModelCall=async input=>{
   expect(input.prompt).toContain(quote)
   expect(input.prompt).not.toMatch(/已经核对|装订厂出样/)
   expect(input.ownerReadSchema).toBeUndefined()
   return result('当时记的是核对封套尺寸。')
  }
  expect(await new ChatWorker(s.db,s.config,synthesize,undefined,()=>Date.now()+10000,undefined,classify).tick()).toBe(true)
  const turn=await s.turn(requested.turn.id)
  expect(turn).toMatchObject({status:'succeeded',failure:null})
  expect((await s.call('chatMessages',null,s.own.conversation.id)).value.data).toContainEqual(expect.objectContaining({id:turn.outputMessageId,text:'当时记的是核对封套尺寸。'}))
  const metadata=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(turn.id)!.request_json))
  expect(metadata.ownerReadReceipts).toEqual([expect.objectContaining({request:expect.objectContaining({kind:'search_memories',memoryScope:'relationship'}),
   sources:[expect.objectContaining({kind:'relationship_memory',id:record.id})]})])
  const sizeFact=await s.send(`请查${subject}记录里的最终厚度和编号。`)
  const misclassifiedQuote:ModelCall=async()=>result(JSON.stringify({kind:'read',memorySearchScope:'relationship',query:subject,
   memoryVerbatim:true,quoteInstructionEvidence:'逐字引用原话'}))
  const sizeAnswer='记录只提到要核对封套尺寸，里面没有最终厚度或编号。'
  const answerSize:ModelCall=async input=>{
   expect(input.system).not.toContain('copy only its exact')
   return result(sizeAnswer)
  }
  expect(await new ChatWorker(s.db,s.config,answerSize,undefined,()=>Date.now()+10000,undefined,misclassifiedQuote).tick()).toBe(true)
  const sizeTurn=await s.turn(sizeFact.turn.id)
  expect((await s.call('chatMessages',null,s.own.conversation.id)).value.data).toContainEqual(expect.objectContaining({id:sizeTurn.outputMessageId,text:sizeAnswer}))
 })
 it('verifies exact open-thread quotes and degrades malformed or ungrounded output safely',{timeout:60000},async()=>{
  const s=await setup({ownerPrompt:true})
  const subject='标签回执 K031', quote=`${subject}的下一步是测量标签宽度。`
  const original=await s.send(quote)
  await s.tick(async()=>result('已了解。'))
  const id=randomUUID(), at=new Date().toISOString(), expiresAt=new Date(Date.now()+86_400_000).toISOString()
  s.db.prepare(`INSERT INTO assistant_relationship_memories(id,owner_id,assistant_id,conversation_id,message_id,kind,subject,text,status,proactive,version,created_at,updated_at,expires_at)
    VALUES (?,?,?,?,?,'open_thread',?,?,'active',0,1,?,?,?)`)
   .run(id,s.actors[0]!.id,s.own.agent.id,s.own.conversation.id,original.message.id,subject,quote,at,at,expiresAt)
  const ask=async (modelText:string, expectedText:string, classification=result(JSON.stringify({kind:'read',taskSearchScope:'specific',query:subject})))=>{
   const request=await s.send(`只查记忆管理里「待接着聊」的${subject}，逐字引用原话。`)
   const worker=new ChatWorker(s.db,s.config,async()=>result(modelText),undefined,()=>Date.now()+10000,undefined,async()=>classification)
   expect(await worker.tick()).toBe(true)
   const turn=await s.turn(request.turn.id)
   expect(turn).toMatchObject({status:'succeeded',failure:null})
   expect((await s.call('chatMessages',null,s.own.conversation.id)).value.data).toContainEqual(expect.objectContaining({id:turn.outputMessageId,text:expectedText}))
   return turn.outputMessageId
  }
  const answer=await ask(`原话是“${quote.replace('。','.')}”\n\n这是记忆管理中的记录。`,quote)
  await ask('{malformed',`查到的记录\n\n${quote}`,result('{malformed'))
  await ask('下一步是把标签交给供应商。','找不到原句。')
  await ask('测量标签宽度','找不到原句。')
  expect((await s.call('updateAssistantRelationshipMemory',{expectedVersion:1,operation:'edit',subject,text:'更新后的说明。'},id)).status).toBe(200)
  await ask(quote,'找不到原句。')
  expect((await s.call('chatMessages',null,s.own.conversation.id)).value.data).toContainEqual(expect.objectContaining({id:answer,text:'这条回复所用的记录已变化，可重新查询。'}))
 })
 it('requires an identifying query before marking a task read specific',()=>{
  expect(parseOwnerSemanticRoute(result(JSON.stringify({kind:'read',taskSearchScope:'specific'})),[])).toEqual({kind:'read'})
  expect(parseOwnerSemanticRoute(result(JSON.stringify({kind:'read',query:'  合成文档  ',taskSearchScope:'specific'})),[])).toEqual({kind:'read',query:'合成文档',taskSearchScope:'specific'})
  expect(parseOwnerSemanticRoute(result(JSON.stringify({kind:'read',taskSearchScope:'inventory'})),[])).toEqual({kind:'read',taskSearchScope:'inventory'})
  expect(parseOwnerSemanticRoute(result(JSON.stringify({kind:'read',query:'合成文档'})),[])).toEqual({kind:'read',query:'合成文档'})
 })
 it('only authorizes verbatim output from an explicit quote instruction in the current owner text',()=>{
  const current='查标签回执，逐字引用我最初写的计划。'
  const classified=(quoteInstructionEvidence:string)=>parseOwnerSemanticRoute(result(JSON.stringify({kind:'read',memorySearchScope:'relationship',
   memoryVerbatim:true,quoteInstructionEvidence})),[])!
  for(const alleged of ['逐字引用原话','我最初写的计划']){
   const route=classified(alleged)
   authorizeMemoryQuote(route,current)
   expect(route.memoryVerbatim).toBeUndefined()
  }
  const allowed=classified('逐字引用我最初写的计划')
  authorizeMemoryQuote(allowed,current)
  expect(allowed.memoryVerbatim).toBe(true)
  const askedForFacts=classified('找不到原句')
  authorizeMemoryQuote(askedForFacts,'记录里写了哪种颜色？找不到原句就写颜色。')
  expect(askedForFacts.memoryVerbatim).toBeUndefined()
 })
 it('classifies a natural request first and accounts for both model calls in one attempt', async () => {
  const s = await setup({ownerPrompt:true})
  const requested = await s.send('那个数据筛选的口径，到底定的是哪一种？')
  const events: string[] = []
  const route: ModelCall = async (input, _signal, credential) => {
   events.push('route')
   expect(input.reasoningEffort).toBe('off')
   expect(credential.apiKey).toBe('synthetic-no-live-key')
   expect(JSON.parse(input.prompt).currentRequest).toContain('数据筛选')
   expect(s.db.prepare('SELECT status FROM chat_turns WHERE id=?').get(requested.turn.id)?.status).toBe('running')
   return result(JSON.stringify({kind:'read',query:'数据筛选口径'}), {inputTokens:300,outputTokens:20})
  }
  const answer: ModelCall = async (input) => {
   events.push('answer')
   expect(input.ownerReadSchema).toBeDefined()
   return result(JSON.stringify({kind:'answer',answer:'我们需要核对原始记录。'}), {inputTokens:400,outputTokens:30})
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(events).toEqual(['route','answer'])
  const final=await s.turn(requested.turn.id)
  expect(final).toMatchObject({status:'succeeded',usage:{inputTokens:700,outputTokens:50},budget:{maxTokens:16000,maxSeconds:90},remainingBudget:{maxTokens:15250}})
  expect(s.count('chat_attempts')).toBe(1)
  const metadata=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(requested.turn.id)!.request_json))
  expect(metadata.ownerSemanticRouteDiagnostic).toMatchObject({status:'routed',kind:'read',inputTokens:300,outputTokens:20})
  expect(metadata.modelInputDiagnostic.budgetMaxTokens).toBe(15680)
 })

 it.each(['specific','omitted'] as const)('keeps a %s task lookup scoped after an empty search', async scope=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  expect((await s.call('createPersonalTodo',{title:'UNRELATED_ACTIVE_TASK_CANARY'})).status).toBe(201)
  const sent=await s.send('查一下「短视频插件」这个任务详情')
  const route:ModelCall=async input=>{
   expect(input.system).toContain('taskSearchScope')
   return result(JSON.stringify({kind:'read',query:'短视频插件',
    ...(scope==='specific'?{taskSearchScope:'specific'}:{taskDomain:'personal',taskParticipation:'mine'}),
   }))
  }
  const scopedRead={kind:'search_tasks',query:'短视频插件',recall:true,
   ...(scope==='omitted'?{scope:'personal',participation:'mine'}:{})}
  let calls=0
  const answer='没有查到短视频插件任务的记录。'
  const model:ModelCall=async input=>{
   const prompt=JSON.parse(input.prompt)
   if(++calls===1){
    expect(prompt.taskSearchScope).toBe('specific')
    return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:'短视频插件'}}),{finishReason:'tool-calls'})
   }
   if(calls===2){
    expect(input.ownerReadSchema).toBeUndefined()
    expect(prompt.candidateTitles).toEqual([[0,'UNRELATED_ACTIVE_TASK_CANARY']])
    return result('[]')
   }
   expect(prompt.readResults).toEqual([{request:scopedRead,data:expect.objectContaining({
    state:'available',semanticSelection:'evaluated',semanticCandidates:[]
   })}])
   expect(input.ownerReadSchema).toBeUndefined()
   return result(answer)
  }
  expect(await new ChatWorker(s.db,s.config,model,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(calls).toBe(3)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',failure:null,usage:{inputTokens:400,outputTokens:400}})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:answer})
  const stored=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(stored.ownerSemanticRouteDiagnostic).toMatchObject({taskSearchScope:'specific'})
  expect(stored.ownerReadReceipts).toEqual([expect.objectContaining({request:scopedRead,
   sources:[expect.objectContaining({kind:'personal_task',projection:'task_candidate_v1'})]})])
  expect(stored.modelOutputDiagnostic.ownerReadOutcome).toEqual({status:'answered',reads:1})
 })

 it('publishes the authorized actionable inventory when forced synthesis repeats the tool call', async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const owned=await s.call('createPersonalTodo',{title:'核对合成实验记录'})
  expect(owned.status).toBe(201)
  expect((await s.call('createPersonalTodo',{title:'FOREIGN_ACTIONABLE_CANARY'},undefined,1)).status).toBe(201)
  const sent=await s.send('我目前有什么需要执行的任务')
  const storedRequest=()=>JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  const budget=storedRequest().budget.maxTokens
  const classify:ModelCall=async()=>result('{"kind":"read","query":"需要执行的任务","taskDomain":"all","taskParticipation":"actionable"}')
  const read={kind:'search_tasks',query:'',scope:'all',participation:'actionable'}
  const duplicate=JSON.stringify({kind:'read',request:read})
  const model=vi.fn<ModelCall>(async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.taskSearchScope).toBeUndefined()
   if(model.mock.calls.length===1){
    expect(input.ownerReadSchema).toBeDefined()
    const inputTokens=budget-300-chatInputTokenBound(input.system,input.prompt)-ownerReadSchemaOverhead
    expect(inputTokens).toBeGreaterThan(0)
    return result(duplicate,{finishReason:'tool-calls',inputTokens})
   }
   expect(input.ownerReadSchema).toBeUndefined()
   expect(prompt.readResults).toHaveLength(1)
   expect(prompt.readResults[0].data.records).toMatchObject([{id:owned.value.data.id}])
   expect(input.prompt).not.toContain('FOREIGN_ACTIONABLE_CANARY')
   return result(duplicate,{finishReason:'tool-calls'})
  })
  expect(await new ChatWorker(s.db,s.config,model,undefined,()=>Date.now()+10000,undefined,classify).tick()).toBe(true)
  expect(model).toHaveBeenCalledTimes(2)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',failure:null,outputMessageId:expect.any(String)})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:expect.stringContaining('核对合成实验记录')})
  const stored=storedRequest()
  expect(stored.ownerReadReceipts).toEqual([expect.objectContaining({
   request:read,taskPageVersion:1,sources:[expect.objectContaining({id:owned.value.data.id,kind:'personal_task'})],
  })])
  expect(stored.modelOutputDiagnostic.ownerReadOutcome).toEqual({status:'answered',reads:1})
 })

 it.each(['before_read', 'before_answer'] as const)('retains a semantic task query during transient database contention (%s)', async lockStage => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const created=await s.call('createPersonalTodo',{title:'合成待办：核对光谱数据'})
  expect(created.status).toBe(201)
  const todo=created.value.data
  expect((await s.call('createPersonalTodo',{title:'FOREIGN_TASK_CANARY'},undefined,1)).status).toBe(201)
  const sent=await s.send('我目前有什么需要执行的任务？')
  const before=s.count('chat_messages')
  s.db.exec('PRAGMA busy_timeout=1')
  const writer=new DatabaseSync(s.config.databasePath)
  let unlock:ReturnType<typeof setTimeout>|undefined
  const lock=()=>{writer.exec('BEGIN IMMEDIATE');unlock=setTimeout(()=>writer.exec('ROLLBACK'),450)}
  let calls=0
  const route=vi.fn<ModelCall>(async input=>{
   expect(input.system).toContain('Omit query for broad current-work inventories')
   return result(JSON.stringify({kind:'read',query:'待执行任务'}),{inputTokens:30,outputTokens:10})
  })
  const answer:ModelCall=async input=>{
   if(++calls===1){
    expect(input.ownerReadSchema).toBeDefined()
    expect(input.system).toContain('For current personal work (including awaiting review), use query=""')
    expect(input.system).toContain('even if suggestedSearchQuery has a status phrase')
    expect(JSON.parse(input.prompt).suggestedSearchQuery).toBe('待执行任务')
    if(lockStage==='before_read')lock()
    return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:''}}),{finishReason:'tool-calls'})
   }
   const {readResults}=JSON.parse(input.prompt)
   expect(readResults).toHaveLength(1)
   expect(readResults[0].data.records).toEqual(expect.arrayContaining([expect.objectContaining({id:todo.id,title:todo.title,status:'ready',pendingExecution:true})]))
   expect(input.prompt).not.toContain('FOREIGN_TASK_CANARY')
   if(lockStage==='before_answer')lock()
   return result('你目前需要执行：核对光谱数据。')
  }
  try {
   expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
   expect(route).toHaveBeenCalledTimes(1)
   expect(calls).toBe(2)
   expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',failure:null,usage:{inputTokens:230,outputTokens:210}})
   expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'你目前需要执行：核对光谱数据。'})
   expect(s.count('chat_attempts')).toBe(1)
   expect(s.count('chat_messages')).toBe(before+1)
   expect(s.count('personal_work_tasks')).toBe(2)
   const request=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
   expect(request.ownerReadReceipts).toHaveLength(1)
   expect(request.ownerReadReceipts[0].sources).toEqual([expect.objectContaining({kind:'personal_task',id:todo.id,version:todo.version})])
   expect(request.modelOutputDiagnostic.ownerReadOutcome).toEqual({status:'answered',reads:1})
  } finally {clearTimeout(unlock);writer.close()}
 })

 it('fences a changed task source even when the owner-read authorization check has to wait for a writer', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const created=await s.call('createPersonalTodo',{title:'合成待办：核对显微图像'})
  expect(created.status).toBe(201)
  const todo=created.value.data,sent=await s.send('我目前有什么需要执行的任务？')
  const before=s.count('chat_messages')
  s.db.exec('PRAGMA busy_timeout=1')
  const writer=openDatabase(s.config.databasePath)
  const route:ModelCall=async()=>result(JSON.stringify({kind:'read',query:'待执行任务'}))
  let unlock:ReturnType<typeof setTimeout>|undefined,calls=0
  const answer:ModelCall=async input=>{
   if(++calls===1)return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:''}}),{finishReason:'tool-calls'})
   expect(JSON.parse(input.prompt).readResults[0].data.records).toEqual(expect.arrayContaining([expect.objectContaining({id:todo.id,status:'ready'})]))
   writer.exec('BEGIN IMMEDIATE')
   const owner=new ChatService(serviceFor(writer,s.actors[0]!.id,s.config).c,s.config)
   expect(completePersonalTodo(owner,todo.id,todo.version).status).toBe('completed')
   unlock=setTimeout(()=>writer.exec('COMMIT'),450)
   return result('STALE_TASK_ANSWER_CANARY')
  }
  try {
   expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
   expect(calls).toBe(2)
   expect(await s.turn(sent.turn.id)).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',outputMessageId:null,usage:{inputTokens:300,outputTokens:300}})
   expect(s.count('chat_messages')).toBe(before)
   expect(s.count('chat_attempts')).toBe(1)
   expect(await s.progress(sent.turn.id)).toMatchObject({phase:'stopped',text:'',finalMessageId:null})
   expect(JSON.stringify((await s.call('chatMessages',null,s.own.conversation.id)).value.data)).not.toContain('STALE_TASK_ANSWER_CANARY')
  } finally {clearTimeout(unlock);writer.close()}
 })

 it('fails safely on an invalid route and preserves actual usage', async () => {
  const s = await setup({ownerPrompt:true})
  const requested = await s.send('给我记一个待办，明天检查数据。')
  const answer=vi.fn<ModelCall>(async()=>result('must not dispatch'))
  const route=vi.fn<ModelCall>(async()=>result(JSON.stringify({kind:'todo',extra:'arbitrary operation'})))
  expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(route).toHaveBeenCalledTimes(2)
  expect(answer).not.toHaveBeenCalled()
  expect(await s.turn(requested.turn.id)).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',usage:{inputTokens:200,outputTokens:200}})
  expect(s.count('personal_work_tasks')).toBe(0)
 })

 it('preserves classifier usage and never dispatches after cancellation during the classifier call', async () => {
  const s = await setup({ownerPrompt:true})
  const requested = await s.send('帮忙接手那份材料。')
  let entered!:()=>void, release!:()=>void
  const ready=new Promise<void>(resolve=>{entered=resolve}), hold=new Promise<void>(resolve=>{release=resolve})
  const answer=vi.fn<ModelCall>(async()=>result('must not dispatch'))
  const route:ModelCall=async()=>{entered();await hold;return result(JSON.stringify({kind:'collaborate'}))}
  const run=new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()
  await ready
  const cancelled=await s.call('cancelChatTurn',{expectedVersion:(await s.turn(requested.turn.id)).version},requested.turn.id)
  expect(cancelled.status).toBe(200)
  release()
  expect(await run).toBe(true)
  expect(answer).not.toHaveBeenCalled()
  expect(await s.turn(requested.turn.id)).toMatchObject({status:'cancelled',usage:{inputTokens:100,outputTokens:100}})
 })

 it('fences a withdrawn prior owner message before using its classification', async () => {
  const s=await setup({ownerPrompt:true})
  const prior=await s.send('合成口径A是独立样本分析。')
  await s.tick(async()=>result('收到。'))
  const requested=await s.send('那一项之后如何处理？')
  const answer=vi.fn<ModelCall>(async()=>result('must not dispatch'))
  const route:ModelCall=async input=>{
   expect(JSON.parse(input.prompt).recentOwnerDialogue).toEqual(expect.arrayContaining([expect.objectContaining({id:prior.message.id,text:expect.stringContaining('合成口径A')})]))
   const withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},s.own.conversation.id,0,randomUUID(),undefined,prior.message.id)
   expect(withdrawn.status).toBe(200)
   return result(JSON.stringify({kind:'read'}))
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,()=>Date.now()+10000,undefined,route).tick()).toBe(true)
  expect(answer).not.toHaveBeenCalled()
  expect(await s.turn(requested.turn.id)).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',usage:{inputTokens:100,outputTokens:100}})
 })
})

function expectPromptRoute(log: ReturnType<typeof captureChatLogs>, mode: string, conversationId: string, turnId: string, reason?: string) {
 expect(log).toHaveBeenCalledWith(`CHAT_PROMPT mode=${mode} conversation=${conversationId} turn=${turnId}${reason?` reason=${reason}`:''}`)
}

describe('assistant paper recommendations',{timeout:20000},()=>{
 const example = {id:'2611.03739',title:'Synthetic benchmark for video retrieval',authors:['Jia Yang'],published:'2026-11-04T17:00:00.000Z'}
 const unexpectedModel: ModelCall = async () => { throw new Error('Search must not use the model for English directions') }

 it('recognizes direct requests and distinguishes paper revision or a negated recommendation',()=>{
  expect(arxivRecommendationRequest('推荐几篇论文')).toEqual({recent:false})
  expect(arxivRecommendationRequest('有什么值得读的文献？')).toEqual({recent:false})
  expect(arxivRecommendationRequest('推荐几篇这个方向的最新论文')).toEqual({recent:true})
  expect(arxivRecommendationRequest('按我的研究方向，推荐几篇论文。')).toEqual({recent:false})
  expect(arxivRecommendationRequest('下周组会要讲这个方向，有没有值得读的论文？')).toEqual({recent:false})
  expect(arxivRecommendationRequest('我的组会要用，帮我推荐几篇论文')).toEqual({recent:false})
  expect(arxivRecommendationRequest('给我推几篇论文')).toEqual({recent:false})
  expect(arxivRecommendationRequest('Could you recommend a few recent arXiv papers?')).toEqual({recent:true})
  for (const text of ['不要推荐论文', '推荐几篇论文，不过不要做', '请帮我修改这篇论文', '帮我找论文里的错字', '推荐论文写作工具', '翻译「推荐几篇论文」','把“下周组会要讲这个方向，帮我推荐几篇论文”译成英文','> 帮我推荐几篇论文'])
   expect(arxivRecommendationRequest(text), text).toBeNull()
 })

 it('extracts only real Atom records and distinguishes a validated empty result from a provider error',()=>{
  const feed = (total:number, entries:string) => '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>' + total + '</opensearch:totalResults>' + entries + '</feed>'
  const entry = (version:string) => '<entry><id>http://arxiv.org/abs/2611.03739' + version + '</id><title>Video &amp; retrieval</title><author><name>Jia Yang</name></author><published>2026-11-04T17:00:00Z</published><summary>  First line.\nSecond line.</summary></entry>'
  expect(parseArxivRecommendations(feed(2, entry('v2') + entry('v1')))).toEqual([{...example,title:'Video & retrieval',summary:'First line. Second line.'}])
  expect(parseArxivRecommendations(feed(0, ''))).toEqual([])
  expect(() => parseArxivRecommendations(feed(1, '<entry><id>https://arxiv.org/api/errors</id></entry>'))).toThrow()
  expect(() => parseArxivRecommendations('<html>bad gateway</html>')).toThrow()
 })

 it('publishes the same batch in authenticated chat and the feed, then falls back to the selected group without sharing batches',async()=>{
  const s=await setup()
  const team=(await s.call('createLab',{name:'Synthetic video lab'})).value.data
  expect(team.id).toBeTruthy()
  expect((await s.call('updateLabResearchDirections',{directions:['video retrieval'],expectedVersion:1},team.id)).status).toBe(200)
  const invitation=(await s.call('inviteLabMember',{username:s.actors[1]!.username},team.id)).value.data
  expect((await s.call('decideLabInvitation',{expectedVersion:invitation.version,decision:'accepted'},invitation.id,1)).status).toBe(200)
  expect((await s.call('updateMyResearchDirections',{directions:['多模态基准'],expectedVersion:1})).status).toBe(200)
  const key=randomUUID(), question='推荐几篇这个方向的最新论文', sent=await s.send(question,key)
  expect(await s.tick(async input=>{
   expect(JSON.parse(input.prompt)).toEqual(['多模态基准'])
   return result(JSON.stringify(['multimodal benchmark']))
  },true,async (terms, options)=>{
   expect(terms).toEqual(['multimodal benchmark'])
   expect(options.recent).toBe(true)
   return [example]
  })).toBe(true)
  const progress=await s.progress(sent.turn.id)
  expect(progress).toMatchObject({phase:'final',text:expect.stringContaining('https://arxiv.org/abs/'+example.id)})
  const read=async(actor=0)=>{const response = await s.call('assistantLiteratureRecommendations',null,undefined,actor);expect(response.status).toBe(200);return response.value.data}
  const personal=await read()
  expect(personal).toMatchObject({source:'personal',directions:['多模态基准'],messageId:progress.finalMessageId,items:[{...example,batchId:personal.batchId,messageId:progress.finalMessageId}]})
  const replies=(await s.call('chatMessages',null,s.own.conversation.id)).value.data
  expect(replies).toEqual(expect.arrayContaining([expect.objectContaining({id:personal.messageId,text:expect.stringContaining(personal.items[0].title)})]))
  expect((await s.send(question,key)).turn.id).toBe(sent.turn.id)
  expect(await s.tick(unexpectedModel,true,async()=>{throw new Error('duplicate search')})).toBe(false)
  expect(s.count('assistant_literature_batches')).toBe(1)
  expect(await read(1)).toEqual({source:'team',directions:['video retrieval'],items:[]})
  expect((await s.call('chatTurn',null,sent.turn.id,1)).status).toBe(404)
  expect((await s.call('updateMyResearchDirections',{directions:[],expectedVersion:2})).status).toBe(200)
  const second=await s.send('有什么值得读的文献？')
  expect(await s.tick(unexpectedModel,true,async terms=>{expect(terms).toEqual(['video retrieval']);return [example]})).toBe(true)
  const teamRead=await read()
  expect(teamRead).toMatchObject({source:'team',directions:['video retrieval'],messageId:(await s.progress(second.turn.id)).finalMessageId,items:[example]})
  expect(teamRead.batchId).not.toBe(personal.batchId)
  expect(await read(1)).toEqual({source:'team',directions:['video retrieval'],items:[]})

  const errorTurn=await s.send('推荐几篇论文')
  await s.tick(unexpectedModel,true,async()=>{throw new Error('provider unavailable')})
  expect((await s.progress(errorTurn.turn.id)).text).toContain('暂时无法从 arXiv 检索论文')
  expect(await read()).toEqual(teamRead)
  const emptyTurn=await s.send('推荐几篇论文')
  await s.tick(unexpectedModel,true,async()=>[])
  expect((await s.progress(emptyTurn.turn.id)).text).toContain('暂未在 arXiv 找到匹配的论文')
  expect(await read()).toMatchObject({source:'team',items:[]})
  expect(s.count('assistant_literature_batches')).toBe(3)
 })

 it('fences a delayed search after directions change and skips external search for no direction',async()=>{
  const s=await setup()
  const absent=await s.send('推荐几篇论文')
  let calls = 0
  const countSearch: ArxivSearch = async () => {calls++;return [example]}
  await s.tick(unexpectedModel,true,countSearch)
  expect((await s.progress(absent.turn.id)).text).toContain('没有可用的研究方向')
  expect(calls).toBe(0)
  expect((await s.call('updateMyResearchDirections',{directions:['graph neural networks'],expectedVersion:1})).status).toBe(200)
  const pending=await s.send('推荐几篇论文')
  let release!: () => void, entered!: () => void
  const ready=new Promise<void>(resolve=>{entered=resolve})
  const gate=new Promise<void>(resolve=>{release=resolve})
  const tick=s.tick(unexpectedModel,true,async()=>{entered();await gate;return [example]})
  try {
   await Promise.race([ready,tick.then(()=>{throw new Error('Search was not run')})])
   expect((await s.call('updateMyResearchDirections',{directions:['compiler verification'],expectedVersion:2})).status).toBe(200)
  } finally { release(); await tick }
  expect((await s.progress(pending.turn.id)).text).toContain('检索期间研究方向发生了变化')
  expect((await s.call('assistantLiteratureRecommendations')).value.data).toEqual({source:'personal',directions:['compiler verification'],items:[]})
  expect(s.count('assistant_literature_batches')).toBe(0)
 })
})

describe('continuous local chat: actual HTTP/SQLite, synthetic ModelCall only',{timeout:20000},()=>{
 it('returns live turn snapshots with authorized deltas, final reply and reconnect cursor',async()=>{
  const s=await setup(),sent=await s.send('请继续讨论合成结果。')
  const id=sent.turn.id
  const live=async(cursor?:string,actor=0)=>s.call('chatTurnLive',null,id,actor,randomUUID(),cursor?new URLSearchParams({cursor}):undefined)
  const queued=await live()
  expect(queued.status).toBe(200)
  expect(queued.value.data).toMatchObject({turn:{id,status:'queued'},progress:{turnId:id,phase:'queued',text:''},cursor:expect.stringMatching(/^[a-f0-9]{64}$/)})
  expect((await live(queued.value.data.cursor,1)).status).toBe(404)
  expect((await live('invalid')).status).toBe(400)
  let release!:(value:ModelResult)=>void,started!:()=>void
  const ready=new Promise<void>(resolve=>{started=resolve})
  const waitingForDelta=live(queued.value.data.cursor)
  const pending=s.tick(async(_input,_signal,_credential,onDelta)=>{
   onDelta?.('合成结果')
   started()
   return new Promise(resolve=>{release=resolve})
  })
  try {
   await Promise.race([ready,pending.then(()=>{throw new Error('Turn did not start')})])
   const streamed=await waitingForDelta
   expect(streamed.status).toBe(200)
   const partial=streamed.value.data.progress.text==='合成结果'?streamed:await live(streamed.value.data.cursor)
   expect(partial.value.data).toMatchObject({turn:{id,status:'running',outputMessageId:null},progress:{phase:'streaming',text:'合成结果',finalMessageId:null}})
   expect(partial.value.data.cursor).not.toBe(queued.value.data.cursor)
   expect(s.count('chat_messages')).toBe(1)
   const waitingForFinal=live(partial.value.data.cursor)
   release(result('合成结果有两项限制。'))
   await pending
   const final=await waitingForFinal
   expect(final.status).toBe(200)
   expect(final.value.data).toMatchObject({turn:{id,status:'succeeded'},progress:{phase:'final',text:'合成结果有两项限制。'}})
   expect(final.value.data.progress.finalMessageId).toBe(final.value.data.turn.outputMessageId)
   expect(final.value.data.cursor).not.toBe(partial.value.data.cursor)
   await s.restart()
   expect((await live()).value.data).toEqual(final.value.data)
  }finally{release?.(result('合成结果有两项限制。'));await pending}
 })
 it('authenticates live reads before preparing the turn revision probe',async()=>{
  const s=await setup()
  s.db.exec('ALTER TABLE chat_turns RENAME TO unavailable_chat_turns')
  expect((await s.call('chatTurnLive',null,randomUUID(),2)).status).toBe(401)
 })
 it('rechecks ownership/session during live waits and bounds unchanged-cursor requests',async()=>{
  const s=await setup(),sent=await s.send('讨论合成输入。')
  const initial=await s.call('chatTurnLive',null,sent.turn.id)
  expect(initial.status).toBe(200)
  const query=new URLSearchParams({cursor:initial.value.data.cursor})
  const started=performance.now()
  const unchanged=await s.call('chatTurnLive',null,sent.turn.id,0,randomUUID(),query)
  expect(unchanged.status).toBe(200)
  expect(unchanged.value.data).toEqual(initial.value.data)
  expect(performance.now()-started).toBeGreaterThanOrEqual(4500)
  expect(performance.now()-started).toBeLessThan(9000)
  const waiting=s.call('chatTurnLive',null,sent.turn.id,0,randomUUID(),query)
  await new Promise(resolve=>setTimeout(resolve,100))
  expect((await s.call('logout',{})).status).toBe(200)
  expect((await waiting).status).toBe(401)
 })
 it('negotiates long provisional and canonical model text, refreshing legacy transcript snapshots on upgrade',async()=>{
  const s=await setup(),sent=await s.send('讨论长篇合成回复。')
  const turnId=sent.turn.id,conversationId=s.own.conversation.id
  // Surrogate pairs straddle potential legacy UTF-16 cutoff positions.
  const text='甲'+ '🐱'.repeat(4500)+'合成回复末尾'
  const call=(name:RouteName,id:string,longText:boolean,query?:URLSearchParams,messageId?:string)=>
   s.call(name,null,id,0,randomUUID(),query,messageId,false,longText)
  const verifyLegacy=(shortened:string)=>{
   expect(shortened.length).toBeLessThanOrEqual(8000)
   expect(shortened).toContain('升级客户端后可查看完整内容')
   expect(shortened).not.toMatch(/[\uD800-\uDFFF]/u)
  }
  let release!:(value:ModelResult)=>void,started!:()=>void
  const ready=new Promise<void>(resolve=>{started=resolve})
  const pending=s.tick(async(_input,_signal,_credential,onDelta)=>{
   onDelta?.(text)
   started()
   return new Promise(resolve=>{release=resolve})
  })
  try{
   await Promise.race([ready,pending.then(()=>{throw new Error('Turn did not start')})])
   const [modernDraft,legacyDraft,legacyProgress]=await Promise.all([
    call('chatTurnLive',turnId,true),call('chatTurnLive',turnId,false),call('chatTurnProgress',turnId,false),
   ])
   expect([modernDraft.status,legacyDraft.status,legacyProgress.status]).toEqual([200,200,200])
   expect(modernDraft.value.data.progress.text).toBe(text)
   verifyLegacy(legacyDraft.value.data.progress.text)
   expect(legacyProgress.value.data.text).toBe(legacyDraft.value.data.progress.text)
   expect(legacyDraft.value.data.cursor).toBe(modernDraft.value.data.cursor)
   release(result(text))
   await pending
   const modern=await call('chatTurnLive',turnId,true,new URLSearchParams({cursor:modernDraft.value.data.cursor}))
   const legacy=await call('chatTurnLive',turnId,false,new URLSearchParams({cursor:legacyDraft.value.data.cursor}))
   expect(modern.status).toBe(200)
   expect(legacy.status).toBe(200)
   const {finalMessageId}=modern.value.data.progress
   expect(modern.value.data.progress).toMatchObject({phase:'final',text,finalMessageId:expect.any(String)})
   expect(legacy.value.data.progress.finalMessageId).toBe(finalMessageId)
   expect(legacy.value.data.cursor).toBe(modern.value.data.cursor)
   verifyLegacy(legacy.value.data.progress.text)
   const [legacyHistory,modernHistory,legacyDetails,modernDetails]=await Promise.all([
    call('chatMessages',conversationId,false),call('chatMessages',conversationId,true),
    call('chatMessageDetails',conversationId,false,undefined,finalMessageId),call('chatMessageDetails',conversationId,true,undefined,finalMessageId),
   ])
   expect([legacyHistory.status,modernHistory.status,legacyDetails.status,modernDetails.status]).toEqual([200,200,200,200])
   const modelMessage=(response:any)=>response.value.data.find((message:any)=>message.id===finalMessageId)
   verifyLegacy(modelMessage(legacyHistory).text)
   expect(modelMessage(modernHistory).text).toBe(text)
   expect(legacyDetails.value.data.message.text).toBe(modelMessage(legacyHistory).text)
   expect(modernDetails.value.data.message.text).toBe(text)
   const sync=(longText:boolean,revision:string|null)=>call('chatTranscriptSync',conversationId,longText,new URLSearchParams({known:JSON.stringify([{messageId:finalMessageId,revision}])}))
   const first=await sync(false,null)
   expect(first.status).toBe(200)
   const snapshot=first.value.data.changes[0]
   expect(snapshot.details.message.text).toBe(legacyDetails.value.data.message.text)
   expect((await sync(false,snapshot.revision)).value.data.changes).toEqual([])
   const upgraded=(await sync(true,snapshot.revision)).value.data.changes[0]
   expect(upgraded.details.message.text).toBe(text)
   expect(upgraded.revision).not.toBe(snapshot.revision)
   expect(JSON.parse(String(s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(finalMessageId)!.document)).text).toBe(text)
  }finally{release?.(result(text));await pending}
 })
 it('clears a live provisional reply when its source is withdrawn during a cursor wait',async()=>{
  const s=await setup(),sent=await s.send('核对这条合成记录。')
  let release!:(value:ModelResult)=>void,started!:()=>void
  const ready=new Promise<void>(resolve=>{started=resolve})
  const pending=s.tick(async(_input,_signal,_credential,onDelta)=>{
   onDelta?.('待继续的合成草稿')
   started()
   return new Promise(resolve=>{release=resolve})
  })
  try{
   await Promise.race([ready,pending.then(()=>{throw new Error('Turn did not start')})])
   const initial=await s.call('chatTurnLive',null,sent.turn.id)
   expect(initial.value.data.progress).toMatchObject({phase:'streaming',text:'待继续的合成草稿'})
   const waiting=s.call('chatTurnLive',null,sent.turn.id,0,randomUUID(),new URLSearchParams({cursor:initial.value.data.cursor}))
   const withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},s.own.conversation.id,0,randomUUID(),undefined,sent.message.id)
   expect(withdrawn.status).toBe(200)
   const updated=await waiting
   expect(updated.status).toBe(200)
   expect(updated.value.data.progress).toMatchObject({phase:'stopped',text:'',finalMessageId:null})
   expect(updated.value.data.cursor).not.toBe(initial.value.data.cursor)
  }finally{release?.(result('失效的草稿'));await pending}
 })
 it('reads reply status and detail while a competing WAL writer still holds an uncommitted change',async()=>{
  const s=await setup(),sent=await s.send('合成回复状态读取检查')
  const before=await s.turn(sent.turn.id)
  // Cold API startup must also work without acquiring a write lock.
  await s.restart()
  const writer=openDatabase(s.config.databasePath)
  writer.exec('BEGIN IMMEDIATE')
  try {
   writer.prepare("UPDATE chat_turns SET status='running' WHERE id=?").run(sent.turn.id)
   const [detail,progress]=await Promise.all([
    s.call('chatTurn',null,sent.turn.id),
    s.call('chatTurnProgress',null,sent.turn.id),
   ])
   expect(writer.isTransaction).toBe(true)
   expect([detail.status,progress.status]).toEqual([200,200])
   expect(detail.value.data).toEqual(before)
   expect(progress.value.data).toMatchObject({turnId:sent.turn.id,phase:'queued',text:''})
   expect((await s.call('chatTurn',null,sent.turn.id,1)).status).toBe(404)
   expect((await s.call('chatTurnProgress',null,sent.turn.id,1)).status).toBe(404)
   expect((await s.call('chatTurn',null,sent.turn.id,2)).status).toBe(401)
   expect((await s.call('chatTurnProgress',null,sent.turn.id,2)).status).toBe(401)
  } finally {writer.close()}
 })

 it('returns only generated request identifiers and safe route diagnostics on failed reply reads',async()=>{
  const s=await setup(),sent=await s.send('PRIVATE_MESSAGE_CANARY')
  const app=createServer({...s.config,databasePath:join(s.config.blobRoot,'PRIVATE_DATABASE_CANARY')})
  const log=vi.spyOn(console,'error').mockImplementation(()=>{})
  try {
   const response=await app.inject({method:'GET',url:routes.chatTurn.path.replace('{id}',sent.turn.id),headers:{cookie:s.actors[0]!.cookie,'request-id':'PRIVATE_HEADER_CANARY'}})
   expect(response.statusCode).toBe(503)
   const requestId=response.headers['x-request-id']
   expect(requestId).toMatch(/^[a-f0-9-]{36}$/i)
   expect(response.json().error.requestId).toBe(requestId)
   expect(log).toHaveBeenCalledWith('API_REQUEST_FAILED', {requestId, method:'GET', route:routes.chatTurn.path.replace('{id}',':id'),status:503,code:'SERVICE_UNAVAILABLE'})
   const diagnostic=JSON.stringify(log.mock.calls)
   for(const secret of ['PRIVATE_',sent.turn.id,s.actors[0]!.cookie])expect(diagnostic).not.toContain(secret)
  } finally {log.mockRestore();await app.close()}
 })

 it('projects missing legacy defaults and skips reconciliation without writing during reply reads',async()=>{
  const s=await setup(),sent=await s.send('合成旧联系人资料检查')
  const before=await s.turn(sent.turn.id)
  const profileRows=s.db.prepare('SELECT contact_id FROM chat_contact_profiles JOIN chat_contacts ON id=contact_id WHERE owner_id=?').all(s.actors[0]!.id)
  expect(profileRows.length).toBeGreaterThan(0)
  s.db.prepare('DELETE FROM chat_contact_profiles WHERE contact_id IN (SELECT id FROM chat_contacts WHERE owner_id=?)').run(s.actors[0]!.id)
  s.db.prepare('DELETE FROM personal_memory_settings WHERE member_id=?').run(s.actors[0]!.id)
  const changes=()=>s.db.prepare('PRAGMA data_version').get()?.data_version
  const version=changes()
  expect(await s.turn(sent.turn.id)).toEqual(before)
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'queued',text:''})
  expect(changes()).toBe(version)
  expect(s.db.prepare('SELECT contact_id FROM chat_contact_profiles JOIN chat_contacts ON id=contact_id WHERE owner_id=?').all(s.actors[0]!.id)).toEqual([])
  expect(s.db.prepare('SELECT 1 FROM personal_memory_settings WHERE member_id=?').get(s.actors[0]!.id)).toBeUndefined()
  // A raw authority change requires the worker to reconcile the persisted turn.
  // Reads still project the live ACL immediately and never advance its version.
  s.db.prepare('UPDATE chat_members SET status=\'revoked\' WHERE conversation_id=? AND contact_id=?').run(s.own.conversation.id,s.own.agent.id)
  const persisted=s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(sent.turn.id)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'queued',allowedActions:[]})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'stopped',text:''})
  expect(s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(sent.turn.id)).toEqual(persisted)
 })

 it('rechecks the session in every committed snapshot after write release',async()=>{
  const s=await setup(),sent=await s.send('合成授权撤销检查')
  expect(await s.tick(async()=>result('PRIVATE_REPLY_CANARY'))).toBe(true)
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'PRIVATE_REPLY_CANARY'})
  const writer=openDatabase(s.config.databasePath)
  writer.exec('BEGIN IMMEDIATE')
  writer.prepare('UPDATE sessions SET revoked_at=? WHERE member_id=?').run(new Date().toISOString(),s.actors[0]!.id)
  try {
   expect((await s.call('chatTurn',null,sent.turn.id)).status).toBe(200)
   expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'PRIVATE_REPLY_CANARY'})
   writer.exec('COMMIT')
   const [detail,progress]=await Promise.all([
    s.call('chatTurn',null,sent.turn.id),
    s.call('chatTurnProgress',null,sent.turn.id),
   ])
   for(const response of [detail,progress]){
    expect(response.status).toBe(401)
    expect(response.value.error.code).toBe('UNAUTHENTICATED')
    expect(JSON.stringify(response.value)).not.toContain('PRIVATE_REPLY_CANARY')
   }
  } finally {writer.close()}
 })

 it('reads the discovered topic within the same owner turn and publishes only one answer',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const created=await s.call('createAssistantTopic',{assistantId:s.own.agent.id,title:'合成查询记录',summary:'合成查询摘要',context:'先核对项目输入。',add:[{section:'decision',text:'READ_CANARY_2026'}]})
  expect(created.status,JSON.stringify(created.value)).toBe(201)
  const topicId=created.value.data.id
  const sent=await s.send('请查一下合成查询话题的记录。')
  const before=s.count('chat_messages')
  let calls=0
  expect(await s.tick(async (input,_signal,_credential,onDelta)=>{
   calls++
   expect(onDelta).toBeUndefined()
   expect(input.system).toContain('Private chat read protocol')
   expect(input.ownerReadSchema).toBeDefined()
   if(calls===1)return result(JSON.stringify({kind:'read',request:{kind:'search_topics',query:'合成查询'}}),{finishReason:'tool-calls'})
   const payload=JSON.parse(input.prompt)
   const old=await s.progress(sent.turn.id)
   expect(old).not.toHaveProperty('activity')
   const progress=await s.call('chatTurnProgress',null,sent.turn.id,0,randomUUID(),undefined,undefined,true)
   expect(progress.value.data).toMatchObject({phase:'streaming',activity:'topics',text:'',finalMessageId:null})
   expect(s.count('chat_messages')).toBe(before)
   if(calls===2){
    expect(payload.readResults[0].data.records).toEqual(expect.arrayContaining([expect.objectContaining({id:topicId})]))
    return result(JSON.stringify({kind:'read',request:{kind:'read_topic',id:topicId}}),{finishReason:'tool-calls'})
   }
   expect(payload.currentTopic).toBeUndefined()
   expect(payload.readResults[0].data.records).toHaveLength(0)
   expect(payload.readResults[1].data.record.entries).toEqual(expect.arrayContaining([expect.objectContaining({text:'READ_CANARY_2026'})]))
   return result(JSON.stringify({kind:'answer',answer:'查到的决定是 READ_CANARY_2026。'}))
  })).toBe(true)
  expect(calls).toBe(3)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',usage:{inputTokens:300,outputTokens:300}})
  expect(s.count('chat_messages')).toBe(before+1)
  expect(s.count('assistant_topic_curator_jobs')).toBe(0)
  const final=await s.call('chatTurnProgress',null,sent.turn.id,0,randomUUID(),undefined,undefined,true)
  expect(final.value.data).toMatchObject({phase:'final',text:'查到的决定是 READ_CANARY_2026。'})
  expect(final.value.data).not.toHaveProperty('activity')
  const requests=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(requests.ownerReadReceipts).toHaveLength(2)
  expect(requests.modelOutputDiagnostic.ownerReadOutcome).toEqual({status:'answered',reads:2})
  expect(JSON.stringify(requests.ownerReadReceipts)).not.toContain('READ_CANARY_2026')
  const changed=await s.call('updateAssistantTopic',{expectedVersion:created.value.data.version,summary:'已变化的摘要'},topicId)
  expect(changed.status).toBe(200)
  const history=await s.call('chatMessages',null,s.own.conversation.id)
  expect(history.status).toBe(200)
  expect(JSON.stringify(history.value.data)).not.toContain('查到的决定是 READ_CANARY_2026。')
  expect(JSON.stringify(history.value.data)).toContain('这条回复所用的记录已变化')
  await s.send('今天午饭吃什么？')
  expect(await s.tick(async input=>{
   expect(input.prompt).not.toContain('查到的决定是 READ_CANARY_2026。')
   return result('吃碗面吧。')
  })).toBe(true)
 })

 it('looks up an older topic without activating it and resumes it only on an explicit named request',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const assistantId=s.own.agent.id
  const prior=await s.call('createAssistantTopic',{assistantId,title:'合成参数对照',summary:'上一次的参数记录',add:[{section:'decision',text:'采用合成参数 17'}]})
  const priorId=prior.value.data.id
  expect((await s.call('closeAssistantTopic',{expectedVersion:1},priorId)).status).toBe(200)
  const other=await s.call('createAssistantTopic',{assistantId,title:'当前论文校稿',summary:'当前处理论文'})
  expect((await s.call('resumeAssistantTopic',{expectedVersion:2},priorId)).status).toBe(200)
  const otherId=other.value.data.id
  const paused=(await s.call('assistantTopic',null,otherId)).value.data
  expect(paused.state).toBe('paused')
  expect((await s.call('resumeAssistantTopic',{expectedVersion:paused.version},otherId)).status).toBe(200)

  const read=await s.send('请查一下「合成参数对照」上次用了什么参数。')
  let calls=0
  expect(await s.tick(async input=>{
    if(++calls===1)return result(JSON.stringify({kind:'read',request:{kind:'read_topic',id:priorId}}),{finishReason:'tool-calls'})
    expect(JSON.parse(input.prompt).readResults[0].data.record.entries[0].text).toBe('采用合成参数 17')
    return result(JSON.stringify({kind:'answer',answer:'上次用的合成参数是 17。'}))
  })).toBe(true)
  expect(await s.turn(read.turn.id)).toMatchObject({status:'succeeded'})
  expect((await s.call('assistantTopic',null,otherId)).value.data.state).toBe('active')
  expect((await s.call('assistantTopic',null,priorId)).value.data.state).toBe('paused')

  const resumed=await s.send('继续「合成参数对照」这个话题。')
  expect((await s.call('assistantTopic',null,priorId)).value.data.state).toBe('active')
  expect((await s.call('assistantTopic',null,otherId)).value.data.state).toBe('paused')
  expect(await s.tick(async input=>{
    expect(JSON.parse(input.prompt).currentTopic).toMatchObject({id:priorId,decisions:['采用合成参数 17']})
    return result(JSON.stringify({answer:'可以从参数 17 的结果接着讨论。'}))
  })).toBe(true)
  expect(await s.turn(resumed.turn.id)).toMatchObject({status:'succeeded'})
 })

 it('stops repeated reads without emitting protocol text or extra messages',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}),sent=await s.send('我的计划到哪一步了？')
  let calls=0
  const before=s.count('chat_messages')
  expect(await s.tick(async input=>{
   calls++
   if(calls===3){
    expect(input.ownerReadSchema).toBeUndefined()
    expect(input.system).toContain('No further read is permitted')
   }
   return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:'合成任务'}}))
  })).toBe(true)
  expect(calls).toBe(3)
  expect(s.count('chat_messages')).toBe(before)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null,usage:{inputTokens:300,outputTokens:300}})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'stopped',text:'',finalMessageId:null})
  const requests=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(requests.ownerReadReceipts).toHaveLength(1)
  expect(requests.modelOutputDiagnostic).toMatchObject({stage:'owner_read_incomplete',ownerReadOutcome:{status:'incomplete',reads:1,reason:'repeated_read'}})
  expect(s.count('personal_work_tasks')).toBe(0)
  expect(s.count('assistant_topic_curator_jobs')).toBe(0)
 })

 it.each(['model_failure','read_failure'] as const)('does not publish an incomplete %s and records only operational metadata',async reason=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}),sent=await s.send('我的计划到哪一步了？')
  const before=s.count('chat_messages')
  const canary='SYNTHETIC_PRIVATE_DIAGNOSTIC_CANARY'
  if(reason==='read_failure')s.db.exec(`CREATE TRIGGER fail_read_receipt BEFORE UPDATE OF request_json ON chat_turns
    WHEN json_type(NEW.request_json,'$.ownerReadReceipts')='array' BEGIN SELECT RAISE(ABORT,'${canary}'); END`)
  expect(await s.tick(async()=>{
   if(reason==='model_failure')return result(canary,{failure:'MODEL_FAILED'})
   return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:'合成任务'}}))
  })).toBe(true)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'failed',failure:'MODEL_FAILED',usage:{inputTokens:100,outputTokens:100},outputMessageId:null})
  expect(s.count('chat_messages')).toBe(before)
  const request=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(request.modelOutputDiagnostic).toMatchObject({stage:'owner_read_incomplete',ownerReadOutcome:{status:'incomplete',reads:0,reason}})
  expect(JSON.stringify(request.modelOutputDiagnostic)).not.toContain(canary)
  expect(request.ownerReadReceipts).toBeUndefined()
 })

 it('does not call a model without read support when the read protocol cannot be admitted',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}),sent=await s.send('我的计划到哪一步了？')
  const pending=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  pending.budget.maxTokens=2500
  s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(pending),sent.turn.id)
  const model=vi.fn<ModelCall>()
  expect(await s.tick(model)).toBe(false)
  expect(model).not.toHaveBeenCalled()
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED',outputMessageId:null})
 })

 it('retains authorized reads with the compact owner prompt when its protocol fits the budget',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true}),sent=await s.send('我的计划到哪一步了？')
  const pending=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  pending.budget.maxTokens=3000+ownerReadProtocolOverhead({provider:'deepseek'})
  s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(pending),sent.turn.id)
  let calls=0
  expect(await s.tick(async input=>{
   expect(input.system).toContain('only the server-defined read protocol is available')
   expect(input.system).not.toContain('no tools/actions')
   expect(input.ownerReadSchema).toBeDefined()
   if(++calls===1)return result(JSON.stringify({kind:'read',request:{kind:'search_tasks',query:''}}),{finishReason:'tool-calls'})
   expect(JSON.parse(input.prompt).readResults).toHaveLength(1)
   return result('暂未找到匹配的计划。')
  })).toBe(true)
  const finished=await s.turn(sent.turn.id)
  const diagnostics=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(finished,JSON.stringify({calls,input:diagnostics.modelInputDiagnostic,output:diagnostics.modelOutputDiagnostic})).toMatchObject({status:'succeeded'})
  expect(calls).toBe(2)
 })

 it('preserves an old no-read fallback in transcript but excludes it from later model history',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const sent=await s.send('请查一下我的旧话题。')
  const oldFallback='这次查询没有完成。请补充你想查的具体记录或范围。'
  expect(await s.tick(async()=>result('旧版合成回复'))).toBe(true)
  const turn=await s.turn(sent.turn.id)
  const row=JSON.parse(String(s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(turn.outputMessageId)!.document))
  s.db.prepare('UPDATE chat_messages SET document=? WHERE id=?').run(JSON.stringify({...row,text:oldFallback}),turn.outputMessageId)
  const history=await s.call('chatMessages',null,s.own.conversation.id)
  expect(history.value.data).toContainEqual(expect.objectContaining({text:oldFallback,origin:'model'}))
  await s.send('今天午饭吃什么？')
  expect(await s.tick(async input=>{
   expect(input.prompt).not.toContain(oldFallback)
   return result('吃碗面。')
  })).toBe(true)
 })

 it('fences read results when their recorded version changes during the model loop',async()=>{
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const created=await s.call('createAssistantTopic',{assistantId:s.own.agent.id,title:'合成旧话题',summary:'合成旧摘要',context:'OLD_QUERY_CANARY'})
  expect(created.status).toBe(201)
  const topic=created.value.data
  const sent=await s.send('请查找合成旧话题的记录。')
  let calls=0
  expect(await s.tick(async()=>{
   calls++
   if(calls===1)return result(JSON.stringify({kind:'read',request:{kind:'read_topic',id:topic.id}}))
   const changed=await s.call('updateAssistantTopic',{expectedVersion:topic.version,summary:'合成新摘要'},topic.id)
   expect(changed.status).toBe(200)
   return result('OLD_QUERY_CANARY')
  })).toBe(true)
  expect(calls).toBe(2)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'cancelled',outputMessageId:null})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'stopped',text:''})
 })
 it('uses the owner contract on a normal desktop send with the profile and memories as data', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const agent=s.own.agent, personality='合成自定义角色：说明取舍。'+'先核对现有材料。'.repeat(115)
  const profile=await s.call('updateContactProfile',{displayName:agent.displayName,introduction:'合成介绍',capabilityDescription:'合成文字讨论',personality,expectedVersion:agent.profile.version},agent.id)
  expect(profile.status,JSON.stringify(profile.value)).toBe(200)
  const preference=await s.call('createPersonalMemory',{topic:'称呼',content:'请叫我合成同事。'})
  expect(preference.status).toBe(201)
  const topic=await s.call('createAssistantTopic',{assistantId:agent.id,title:'合成实验方案',summary:'第三次对照',context:'只检查合成对照条件',add:[{section:'next',text:'先核对合成变量'}]})
  expect(topic.status,JSON.stringify(topic.value)).toBe(201)
  const text='接着合成实验方案，下一步看什么？', sent=await s.send(text)
  const stored=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  expect(stored).toMatchObject({assistantProjectEntry:true,personalFileDelegation:true})
  const reply='先核对这次对照用的变量。'
  expect(await s.tick(async input=>{
   expect(input.system.split(PLATFORM_WORK_RULE.content)).toHaveLength(2)
   expect(input.system.indexOf(PLATFORM_WORK_RULE.content)).toBeLessThan(input.system.indexOf('Personal assistant contract'))
   expect(input.system).toContain('Use plain text')
   expect(input.system).not.toContain(personality)
   expect(input.system).not.toContain('Current topic reference:')
   const payload=JSON.parse(input.prompt)
   expect(payload.requestedAgent.profile.personality).toBe(personality)
   expect(input.prompt.split(personality)).toHaveLength(2)
   expect(payload.currentRequest.messageIds).toEqual([sent.message.id])
   expect(payload.messages.flat()).toContain(text)
   expect(payload.personalMemories).toContainEqual(expect.objectContaining({id:preference.value.data.id,content:'请叫我合成同事。'}))
   expect(payload.currentTopic).toMatchObject({id:topic.value.data.id,context:'只检查合成对照条件',next:['先核对合成变量']})
   for (const key of ['projectEntrySources','taskState','fileRead','fileExcerpts','pageContext','workbenchRequest','selectedSkill']) {
    expect(payload).not.toHaveProperty(key)
   }
   expect(input.maxTokens).toBe(sent.turn.budget.maxTokens-chatInputTokenBound(input.system,input.prompt))
   return result(reply)
  })).toBe(true)
  const turn=await s.turn(sent.turn.id)
  expect(turn.status).toBe('succeeded')
  expectPromptRoute(log,'owner_v1',s.own.conversation.id,sent.turn.id)
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^CHAT_RULES\b/))
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^CHAT_MEMORY\b/))
  expect(JSON.parse(String(s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(turn.outputMessageId)!.document)).text).toBe(reply)
  expect(s.count('personal_work_tasks')).toBe(0)
  expect((await s.call('agentChatMessage',{text:'另一账号的请求'},s.own.conversation.id,1)).status).toBe(404)
 })

 it('keeps the coordinate response protocol on an explicit deliverable with rules enabled', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const authorizationEvidence='把结果保存为工作任务供我验收。'
  const text=`帮我制定一份三阶段合成演示计划，并${authorizationEvidence}`
  const sent=await s.send(text)
  expect(await s.tick(async input=>{
   expect(input.system).toContain('recordWork:boolean')
   expect(input.system).not.toContain('Personal assistant contract')
   expect(JSON.parse(input.prompt).currentRequest).toBe(text)
   return result(JSON.stringify({kind:'reply',answer:'第一阶段准备，第二阶段试用，第三阶段总结。',recordWork:true,authorizationEvidence}))
  })).toBe(true)
  expectPromptRoute(log,'coordinate',s.own.conversation.id,sent.turn.id)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  expect(s.count('personal_work_tasks')).toBe(1)
 })

 it('provides compatible-requirement guidance and reserves one clarification for a material conflict',async()=>{
  const s=await setup({ownerPrompt:true})
  const cases=[
   {request:'完整列出时长 2 小时、样本量 12、温度 20 度，同时保持简洁。',
    reply:'| 时长 | 样本量 | 温度 |\n| --- | --- | --- |\n| 2 小时 | 12 | 20 度 |',questions:0},
   {request:'同一份稿件的唯一模板必须是纯 Word 文档，同时必须是纯 PPT 文件。',
    reply:'这次唯一的交付模板选 Word 还是 PPT？',questions:1},
  ]
  for(const scenario of cases){
   const sent=await s.send(scenario.request)
   expect(await s.tick(async input=>{
    expect(input.system).toContain('排除失效和无关条款')
    expect(input.system).toContain('相容要求合并，如以紧凑表格列全参数')
    expect(input.system).toContain('确实互斥且影响结果时，只问一次必要选择')
    expect(JSON.parse(input.prompt).messages.flat()).toContain(scenario.request)
    return result(scenario.reply)
   })).toBe(true)
   const turn=await s.turn(sent.turn.id)
   expect(turn.status).toBe('succeeded')
   const row=s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(turn.outputMessageId)!
   const {text,actionIds}=JSON.parse(String(row.document))
   expect(text).toBe(scenario.reply)
   expect(text.match(/[?？]/gu)??[]).toHaveLength(scenario.questions)
   expect(actionIds).toEqual([])
  }
 })

 it.each([
  {maxTokens:5600,mode:'owner_v1'},
  {maxTokens:2500,mode:'owner_legacy',reason:'budget'},
 ])('keeps the $maxTokens-token budget of an older queued turn in $mode', async ({maxTokens,mode,reason}) => {
  const s=await setup({ownerPrompt:true})
  const log=captureChatLogs()
  const text='今天很忙，聊两句。', sent=await s.send(text)
  const pending=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json))
  pending.budget.maxTokens=maxTokens
  s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(pending),sent.turn.id)
  expect(await s.tick(async input=>{
   expect(input.system).toContain(PLATFORM_WORK_RULE.content)
   expect(input.system.includes('Personal assistant contract')).toBe(mode==='owner_v1')
   expect(JSON.parse(input.prompt).messages.flat()).toContain(text)
   expect(Buffer.byteLength(input.system+input.prompt,'utf8')+256+input.maxTokens).toBeLessThanOrEqual(maxTokens)
   return result('忙了一天，歇口气。')
  })).toBe(true)
  expectPromptRoute(log,mode,s.own.conversation.id,sent.turn.id,reason)
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',budget:{maxTokens}})
 })

 it('uses the legacy owner prompt with rules disabled', async () => {
  const s=await setup({ownerPrompt:false})
  const log=captureChatLogs()
  const sent=await s.send('早')
  expect(await s.tick(async input=>{
   expect(input.system).not.toContain('Personal assistant contract')
   return result('早。')
  })).toBe(true)
  expectPromptRoute(log,'owner_legacy',s.own.conversation.id,sent.turn.id,'rules_disabled')
  expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded'})
 })

 it('E2–E5: assembles active, continued and retired topic slices only for their owner', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const view=new URLSearchParams({view:'entries'})
  const prior=await s.send('早')
  expect(await s.tick(async()=>result('早。'))).toBe(true)
  expect(await s.turn(prior.turn.id)).toMatchObject({status:'succeeded'})

  const decisions=['缩小试跑范围','保留对照组','换用方案 B','按样本编号匹配']
  const constraints=['仅用测试账号','不跨组分享','固定记录单位','依次处理各批']
  const next=['核对采集条件','确认样本编号','对齐编号表','画采集流程图']
  const openQuestions=['两次试跑间隔','对照组样本数','缺失项如何处理','如何安排复核']
  const retired=['第一版用方案 A','第二版用配对采集','第三版用分批采集']
  const created=await s.call('createAssistantTopic',{
   assistantId:s.own.agent.id,title:'合成对照实验',summary:'核对采集方案',context:'开始验收新一轮对照实验方案。',
   add:[...retired.concat(decisions).map(text=>({section:'decision',text})),...constraints.map(text=>({section:'constraint',text})),
    ...next.map(text=>({section:'next',text})),...openQuestions.map(text=>({section:'open_question',text}))],
  },undefined,0,randomUUID(),view)
  expect(created.status,JSON.stringify(created.value)).toBe(201)
  const original=AssistantTopicWithEntries.parse(created.value.data)
  const updated=await s.call('updateAssistantTopic',{
   expectedVersion:original.version,retire:original.entries.filter(entry=>retired.includes(entry.text)).map(entry=>({id:entry.id,resolution:'superseded'})),
  },original.id,0,randomUUID(),view)
  expect(updated.status,JSON.stringify(updated.value)).toBe(200)
  const topic=AssistantTopicWithEntries.parse(updated.value.data)
  expect(topic).toMatchObject({state:'active',version:2})
  // The unrelated turn has recent background and no preceding topic reference.
  s.db.prepare('UPDATE assistant_topics SET last_active_at=? WHERE id=?').run(new Date(Date.now()-60_000).toISOString(),topic.id)
  const heading={id:topic.id,version:topic.version,title:topic.title,summary:topic.summary,context:topic.context}
  const emptySlices={decisions:[],constraints:[],next:[],openQuestions:[],resolved:[]}
  const activeSlices={decisions:decisions.slice(-3),constraints:constraints.slice(-3),next:next.slice(0,3),openQuestions:openQuestions.slice(0,3)}
  for(const {question,reply,expectedTopic} of [
   {question:'今天午饭吃什么？',reply:'吃碗面吧。',expectedTopic:{...heading,...emptySlices}}, // E3
   {question:'接着上面的实验方案，下一步先做什么？',reply:'先核对采集条件。',expectedTopic:{...heading,...activeSlices,resolved:[]}}, // E2
   {question:'之前为什么定方案 A？',reply:'方案 A 是第一版决定，现行方案是 B。',expectedTopic:{...heading,...activeSlices,resolved:retired.slice(-2)}}, // E4
  ]) {
   log.mockClear()
   const sent=await s.send(question)
   expect(await s.tick(async input=>{
    expect(JSON.parse(input.prompt).currentTopic).toEqual(expectedTopic)
    expect(input.system).toContain('Use currentTopic only when relevant to the current request')
    return result(reply)
   })).toBe(true)
   expectPromptRoute(log,'owner_v1',s.own.conversation.id,sent.turn.id)
   expect(log).toHaveBeenCalledWith(expect.stringContaining(`CHAT_TOPIC mode=topic id=${topic.id} bytes=${Buffer.byteLength(JSON.stringify(expectedTopic),'utf8')}`))
   expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded'})
  }

  expect((await s.call('assistantTopic',null,topic.id,1,randomUUID(),view)).status).toBe(404)
  const second=await s.call('personalConversation',{},undefined,1)
  const ownTopic=await s.call('createAssistantTopic',{
   assistantId:second.value.data.agent.id,title:'另一账号的合成话题',summary:'自己的讨论',context:'复核自己的讨论。',
  },undefined,1)
  expect(ownTopic.status,JSON.stringify(ownTopic.value)).toBe(201)
  const sent=await s.call('agentChatMessage',{text:'接着上面的实验方案，下一步先做什么？'},second.value.data.conversation.id,1)
  expect(sent.status,JSON.stringify(sent.value)).toBe(201)
  log.mockClear()
  expect(await s.tick(async input=>{
   expect(JSON.parse(input.prompt).currentTopic).toMatchObject({id:ownTopic.value.data.id,context:'复核自己的讨论。'})
   expect(input.prompt).not.toContain(topic.id)
   expect(input.prompt).not.toContain(topic.context)
   return result('我只看到当前讨论。')
  })).toBe(true)
  expectPromptRoute(log,'owner_v1',second.value.data.conversation.id,sent.value.data.turn.id)
  expect(log).toHaveBeenCalledWith(expect.stringContaining(`CHAT_TOPIC mode=topic id=${ownTopic.value.data.id} `))
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining(`CHAT_TOPIC mode=topic id=${topic.id} `))
  expect((await s.call('chatTurn',null,sent.value.data.turn.id,1)).value.data).toMatchObject({status:'succeeded'})
 })

 it.each([true,false])('fences an ordinary reply if an injected topic entry loses its source (owner rules %s)', async ownerPrompt => {
  const s=await setup({ownerPrompt,desktopFiles:true}),view=new URLSearchParams({view:'entries'})
  // Source conversation is separate. A reply fenced here cannot depend on
  // current-batch or same-conversation history withdrawal.
  const specialist=(await s.call('createPersonalAgent',profile)).value.data
  const direct=(await s.call('createDirectConversation',{contactId:specialist.id})).value.data
  const original=await s.call('sendChatMessage',{text:'合成的独立来源'},direct.id)
  expect(original.status).toBe(201)
  const source=original.value.data.message
  const hidden='WITHDRAWN_ENTRY_CANARY',visible='READABLE_ENTRY_CANARY'
  const created=await s.call('createAssistantTopic',{assistantId:s.own.agent.id,title:'核对合成结论',summary:'验证逐条权限',
   add:[{section:'decision',text:hidden,sourceMessageId:source.id},{section:'decision',text:visible}],
  },undefined,0,randomUUID(),view)
  expect(created.status,JSON.stringify(created.value)).toBe(201)
  const topic=AssistantTopicWithEntries.parse(created.value.data)
  const prior=await s.send('对照实验的样本如何编号？')
  const ranPrior=await s.tick(async input=>{
   expect(JSON.parse(input.prompt).currentTopic.decisions).toEqual([hidden,visible])
   return result('上轮回复引用 '+hidden)
  })
  expect(ranPrior,JSON.stringify(await s.turn(prior.turn.id))).toBe(true)
  expect(await s.turn(prior.turn.id)).toMatchObject({status:'succeeded'})
  const edited=await s.call('updateAssistantTopic',{expectedVersion:topic.version,summary:'新版摘要'},topic.id)
  expect(edited.status,JSON.stringify(edited.value)).toBe(200)
  s.db.prepare('UPDATE assistant_topics SET last_active_at=? WHERE id=?').run(new Date(Date.now()-25*3600000).toISOString(),topic.id)
  const inherited=await s.send('图表该用什么纵轴？')
  expect(await s.tick(async input=>{
   expect(JSON.parse(input.prompt).currentTopic).toBeUndefined()
   expect(input.prompt).toContain('上轮回复引用 '+hidden)
   return result('转述上轮的 '+hidden)
  })).toBe(true)
  expect(await s.turn(inherited.turn.id)).toMatchObject({status:'succeeded'})
  s.db.prepare('UPDATE assistant_topics SET last_active_at=? WHERE id=?').run(new Date().toISOString(),topic.id)

  const sent=await s.send('这个实验的采样间隔应该是多少？')
  let prompt='',withdrawStatus=0,draftBeforeWithdrawal='',draftAfterWithdrawal=''
  expect(await s.tick(async (input,_signal,_credential,onDelta)=>{
   prompt=input.prompt
   onDelta?.('草稿引用 '+hidden)
   draftBeforeWithdrawal=(await s.progress(sent.turn.id)).text
   const withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},direct.id,0,randomUUID(),undefined,source.id)
   withdrawStatus=withdrawn.status
   draftAfterWithdrawal=(await s.progress(sent.turn.id)).text
   return result('不能发布已失去来源的结论。')
  })).toBe(true)
  expect(withdrawStatus).toBe(200)
  expect(draftBeforeWithdrawal).toBe('草稿引用 '+hidden)
  expect(draftAfterWithdrawal).toBe('')
  expect(JSON.parse(prompt).currentTopic.decisions).toEqual([hidden,visible])
  expect(prompt).toContain('上轮回复引用 '+hidden)
  expect(prompt).toContain('转述上轮的 '+hidden)
  const stopped=await s.turn(sent.turn.id)
  expect(stopped).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',outputMessageId:null})
  expect(stopped.allowedActions).not.toContain('retry')
  const next=await s.send('图表如何呈现实验的采集条件？')
  expect(await s.tick(async input=>{
   expect(JSON.parse(input.prompt).currentTopic.decisions).toEqual([visible])
   expect(input.prompt).not.toContain(hidden)
   return result('保留仍可读取的合成结论。')
  })).toBe(true)
  expect(await s.turn(next.turn.id)).toMatchObject({status:'succeeded'})
 })

 it('retries an older turn with topic IDs and drops a late reply after an owner topic edit', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const created=await s.call('createAssistantTopic',{assistantId:s.own.agent.id,title:'核对对照实验',summary:'最初摘要',
   add:[{section:'decision',text:'先核对采集条件'}],
  })
  expect(created.status).toBe(201)
  const topic=created.value.data
  const sent=await s.send('两批样本的记录格式怎么统一？')
  expect(await s.tick(async()=>result('',{failure:'MODEL_FAILED'}))).toBe(true)
  const failed=await s.turn(sent.turn.id)
  expect(failed).toMatchObject({status:'failed',failure:'MODEL_FAILED'})
  s.db.prepare("UPDATE chat_turns SET request_json=json_remove(request_json,'$.topicEntrySnapshot','$.topicReplyEntryIds') WHERE id=?").run(sent.turn.id)
  const retried=await s.call('retryChatTurn',{expectedVersion:failed.version,budget:{maxTokens:15000,maxSeconds:60}},sent.turn.id)
  expect(retried.status,JSON.stringify(retried.value)).toBe(202)

  let updateStatus=0
  expect(await s.tick(async input=>{
   expect(JSON.parse(input.prompt).currentTopic).toMatchObject({id:topic.id,version:topic.version,decisions:['先核对采集条件']})
   const edited=await s.call('updateAssistantTopic',{expectedVersion:topic.version,summary:'新版摘要'},topic.id)
   updateStatus=edited.status
   return result('这条回答不能写回。')
  })).toBe(true)
  expect(updateStatus).toBe(200)
  const stopped=await s.turn(retried.value.data.id)
  expect(stopped).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',outputMessageId:null})
  expect(stopped.allowedActions).not.toContain('retry')
 })

 it('E6: gives the model the owner’s confirmed preferences from both stores', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const legacy=await s.call('createPersonalMemory',{topic:'称呼',content:'请叫我合成同事。'})
  const preference=await s.call('createAssistantMemory',{
   scope:'personal',subjectId:null,topic:'图例',type:'preference',summary:'合成图例用蓝色。',payload:{type:'preference',value:'合成图例用蓝色。'},
  })
  const note=await s.call('createAssistantMemory',{
   scope:'personal',subjectId:null,topic:'合成记录',type:'note',summary:'不在本轮输入里的笔记。',payload:{type:'note',text:'不在本轮输入里的笔记。'},
  })
  const other=await s.call('createPersonalMemory',{topic:'称呼',content:'另一账号的合成称呼。'},undefined,1)
  for(const record of [legacy,preference,note,other])expect(record.status,JSON.stringify(record.value)).toBe(201)

  const sent=await s.send('你能读我所有记忆吗？')
  const reply='我能参考本轮提供的偏好和话题。'
  expect(await s.tick(async input=>{
   expect(input.system).toContain('Ground capability, tool, file, task, reminder, and memory claims in the\ncapabilities or receipts actually provided.')
   expect(JSON.parse(input.prompt).personalMemories).toEqual(expect.arrayContaining([
    expect.objectContaining({id:legacy.value.data.id,content:'请叫我合成同事。'}),
    expect.objectContaining({id:preference.value.data.id,content:'合成图例用蓝色。'}),
   ]))
   expect(input.prompt).not.toContain(note.value.data.id)
   expect(input.prompt).not.toContain(other.value.data.id)
   return result(reply)
  })).toBe(true)
  expectPromptRoute(log,'owner_v1',s.own.conversation.id,sent.turn.id)
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^CHAT_MEMORY\b/))
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:reply})
 })

 it('E7: gives the model the ordinary question boundary without adding a file or activity claim', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const question='这组数据能说明因果吗？'
  const sent=await s.send(question)
  const reply='目前不能判断因果。数据是怎么采集的？'
  expect(await s.tick(async input=>{
   expect(input.system).toContain('Answer ordinary questions directly. Give the key limitation once and ask at\nmost one essential follow-up. Expand methods or alternatives only as needed.')
   const payload=JSON.parse(input.prompt)
   expect(payload.currentRequest.messageIds).toEqual([sent.message.id])
   expect(payload.messages.flat()).toContain(question)
   expect(payload).not.toHaveProperty('fileRead')
   expect(payload).not.toHaveProperty('projectEntrySources')
   return result(reply)
  })).toBe(true)
  expectPromptRoute(log,'owner_v1',s.own.conversation.id,sent.turn.id)
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:reply})
 })

 it('E9 stores the original words as a confirmed personal preference without a model call', async () => {
  const s=await setup({ownerPrompt:true,desktopFiles:true})
  const log=captureChatLogs()
  const text='以后回答简短一点'
  const sent=await s.send(text)
  expect(sent.turn).toMatchObject({status:'succeeded',usage:null,memoryReceipt:{operation:'saved',topic:'回复方式',status:'confirmed'}})
  expect(s.db.prepare("SELECT owner_id,json_extract(payload_json,'$.value') value,origin,source_kind,source_id FROM assistant_memories WHERE id=? AND scope='personal' AND type='preference'").get(sent.turn.memoryReceipt.memoryId))
   .toEqual({owner_id:s.actors[0]!.id,value:text,origin:'explicit',source_kind:'message',source_id:sent.message.id})
  const output=s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(sent.turn.outputMessageId)
  expect(JSON.parse(String(output?.document))).toMatchObject({origin:'service',turnId:sent.turn.id})
  const model=vi.fn<ModelCall>(async()=>result('合成模型不应被调用。'))
  expect(await s.tick(model)).toBe(false)
  expect(model).not.toHaveBeenCalled()
  expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^CHAT_PROMPT\b/))
  expect(s.count('chat_attempts')).toBe(0)
  expect(s.count('assistant_memories')).toBe(1)
  expect(s.count('personal_memories')).toBe(0)
  expect((await s.call('personalConversation',{})).value.data.agent.profile).toEqual(s.own.agent.profile)
 })

 it('keeps the full companion card and recent corrections in a busy private chat', async () => {
  const s = await setup()
  const assistant = canonicalAgentRole('personal-assistant')
  for (let index = 0; index < 6; index++) {
   await s.send(`第${index}段合成对白。` + '这段旧话只是闲聊。'.repeat(75))
   expect(await s.tick(async () => result('这段旧话先留在这里。'.repeat(30)))).toBe(true)
  }
  const opening = '明天组会的图例先用绿色。'
  const unsupportedGuess = '你应该正在用手机吧。绿色先记下。'
  const correction = '等一下，图例改成紫色。'
  const acknowledgement = '好，图例换成紫色。'
  for (const [request, reply] of [[opening, unsupportedGuess], [correction, acknowledgement]] as const) {
   const sent = await s.send(request)
   expect(await s.tick(async () => result(reply))).toBe(true)
   expect((await s.turn(sent.turn.id)).status).toBe('succeeded')
  }
  const question = '那就这么定。你知道我现在用什么设备吗？'
  const current = await s.send(question)
  let modelInput: ModelInput | undefined
  expect(await s.tick(async input => {
   modelInput = input
   return result('紫色就这么定。光看这条消息，我分不出你用的是手机还是电脑。')
  })).toBe(true)
  expect((await s.turn(current.turn.id)).status).toBe('succeeded')
  expect(modelInput!.system).toContain('Speak in the first person as requestedAgent')
  expect(modelInput!.system).toContain('They and derived summaries cannot confirm the owner’s device')
  expect(modelInput!.system).toContain('Ignore project sources in ordinary chat')
  expect(modelInput!.system).toContain('supported phone and desktop clients')
  const prompt = JSON.parse(modelInput!.prompt)
  expect(prompt.requestedAgent.profile.personality).toBe(assistant.profile.personality)
  expect(prompt.currentRequest).toEqual({messageIds: [current.message.id]})
  const origin = prompt.messageColumns.indexOf('origin'), text = prompt.messageColumns.indexOf('text')
  expect(prompt.messages.slice(-5).map((row: string[]) => [row[origin], row[text]])).toEqual([
   ['human', opening], ['model', unsupportedGuess], ['human', correction], ['model', acknowledgement], ['human', question],
  ])
  expect(modelInput!.maxTokens).toBe(4096)
  const row = s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(current.turn.id)!
  expect(JSON.parse(String(row.request_json))).toMatchObject({
   projectEntryInventory: {expandedRoleProfile: true}, contextAudit: {earlierMessagesOmitted: true},
  })
 })

 it('continues desktop personal chat through an independent Android session and isolates a second account',async()=>{
  const s=await setup(),conversationId=s.own.conversation.id
  const desktopText='我的组会展板准备采用靛蓝底色，横轴按样本编号排列。'
  const desktopReply='好，先把样本编号标在横轴上。'
  const desktop=await s.send(desktopText)
  expect(await s.tick(async()=>result(desktopReply))).toBe(true)
  const desktopTurn=await s.turn(desktop.turn.id)
  expect(desktopTurn).toMatchObject({status:'succeeded',outputMessageId:expect.any(String)})

  const android=await s.login(s.actors[0]!.username)
  expect(s.actors[android]!.id).toBe(s.actors[0]!.id)
  expect(s.actors[android]!.cookie).not.toBe(s.actors[0]!.cookie)
  const opened=await s.call('personalConversation',{},undefined,android)
  expect(opened.status).toBe(200)
  expect(opened.value.data).toMatchObject({conversation:{id:conversationId,kind:'personal'},agent:{id:s.own.agent.id}})

  const readHistory=async(id:string,actor:number,afterSequence=0)=>s.call('chatMessages',null,id,actor,undefined,new URLSearchParams({afterSequence:String(afterSequence),limit:'100'}))
  const history=await readHistory(conversationId,android)
  expect(history.status).toBe(200)
  expect(history.value.data).toEqual(expect.arrayContaining([
   expect.objectContaining({id:desktop.message.id,origin:'human',text:desktopText}),
   expect.objectContaining({id:desktopTurn.outputMessageId,origin:'model',text:desktopReply}),
  ]))
  const lastSequence=history.value.data.at(-1).sequence
  const question='那下一步呢？',mobileReply='给靛蓝底色的展板补齐横轴标签。'
  const mobile=await s.call('agentChatMessage',{text:question,continuous:true},conversationId,android)
  expect(mobile.status).toBe(201)
  const mobileMessage=mobile.value.data.message, mobileTurnId=mobile.value.data.turn.id
  let modelInput=''
  expect(await s.tick(async input=>{modelInput=input.prompt;return result(mobileReply)})).toBe(true)
  const {messageColumns,messages,currentRequest}=JSON.parse(modelInput)
  const text=messageColumns.indexOf('text')
  expect(messages.map((row:unknown[])=>row[text])).toEqual(expect.arrayContaining([desktopText,desktopReply,question]))
  expect(currentRequest).toEqual({messageIds:[mobileMessage.id]})
  const desktopRead=await readHistory(conversationId,0,lastSequence)
  expect(desktopRead.status).toBe(200)
  expect(desktopRead.value.data).toEqual([
   expect.objectContaining({id:mobileMessage.id,origin:'human',text:question}),
   expect.objectContaining({turnId:mobileTurnId,origin:'model',text:mobileReply}),
  ])

  const other=await s.call('personalConversation',{},undefined,1)
  expect(other.status).toBe(200)
  const otherId=other.value.data.conversation.id
  expect(otherId).not.toBe(conversationId)
  expect((await readHistory(conversationId,1)).status).toBe(404)
  expect((await s.call('chatTurn',null,mobileTurnId,1)).status).toBe(404)
  expect((await s.call('chatTranscriptSync',null,conversationId,1,undefined,new URLSearchParams({known:JSON.stringify([{messageId:mobileMessage.id,revision:null}])}))).status).toBe(404)
  const otherSent=await s.call('agentChatMessage',{text:question,continuous:true},otherId,1)
  expect(otherSent.status).toBe(201)
  let otherInput=''
  expect(await s.tick(async input=>{otherInput=input.prompt;return result('你想接着聊哪件事？')})).toBe(true)
  expect(otherInput).toContain(question)
  for(const privateText of [desktopText,desktopReply,mobileReply])expect(otherInput).not.toContain(privateText)
 })

 it('continues a resumed topic through chat and keeps original messages and habits',async()=>{
  const s=await setup(),habit='比较方案时先给结论，再列证据。'
  expect((await s.call('createPersonalMemory',{topic:'回答方式',content:habit,scope:'general'})).status).toBe(201)
  const firstText='下周组会用海棠色封面，下一步补实验数据表。'
  const first=await s.send(firstText,randomUUID(),false)
  await s.tick(async()=>result('组会封面已定，下一步是补实验数据表。'))
  expect((await s.turn(first.turn.id)).status).toBe('succeeded')
  const curate=(output:unknown)=>new TopicCuratorWorker(s.db,s.config,Date.now,async()=>result(JSON.stringify(output))).tick()
  expect(await curate({action:'new_topic',title:'下周组会汇报',summary:'准备用于下周组会的进展汇报',body:{add:[{section:'decision',text:'封面用海棠色'},{section:'next',text:'补实验数据表'}]}})).toBe(true)
  const getActive=()=>s.db.prepare("SELECT id,version FROM assistant_topics WHERE state='active'").get()
  const groupTopic=getActive()!
  expect(groupTopic).toBeDefined()
  const second=await s.send('换个话题，论文模板先采用两列排版。',randomUUID(),false)
  await s.tick(async()=>result('论文模板先按两列排。'))
  expect((await s.turn(second.turn.id)).status).toBe('succeeded')
  expect(await curate({action:'new_topic',title:'论文模板',summary:'论文暂用两列排版'})).toBe(true)
  const otherTopic=getActive()!
  expect(otherTopic.id).not.toBe(groupTopic.id)
  const id=String(groupTopic.id),paused=(await s.call('assistantTopic',null,id)).value.data
  expect(paused).toMatchObject({state:'paused',allowedActions:expect.arrayContaining(['resume'])})
  expect((await s.call('resumeAssistantTopic',{expectedVersion:paused.version},id,1)).status).toBe(404)
  expect((await s.call('resumeAssistantTopic',{expectedVersion:groupTopic.version},id)).status).toBe(409)
  const resumed=await s.call('resumeAssistantTopic',{expectedVersion:paused.version},id)
  expect(resumed.value.data).toMatchObject({id,state:'active',version:paused.version+1})
  expect((await s.call('assistantTopic',null,String(otherTopic.id))).value.data.state).toBe('paused')
  await s.restart()
  const third=await s.send('接着聊，下一步是什么？',randomUUID(),false)
  await s.tick(async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.currentTopic).toMatchObject({id,title:'下周组会汇报',decisions:['封面用海棠色'],next:['补实验数据表']})
   expect(input.prompt).toContain(habit)
   return result('先补实验数据表，再放进组会汇报。')
  })
  expect((await s.turn(third.turn.id)).status).toBe('succeeded')
  const messages=(await s.call('chatMessages',null,s.own.conversation.id)).value.data
  expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({id:first.message.id,text:firstText}),expect.objectContaining({text:'先补实验数据表，再放进组会汇报。'})]))
 })
 it('injects active and paused topics after no-change while keeping closed topics out of the model request',async()=>{
  const s=await setup()
  const assistantId=s.own.agent.id
  const closed=await s.call('createAssistantTopic',{assistantId,title:'Archived marker',summary:'Archived unique summary',add:[{section:'next',text:'Archived unique next step'}]})
  expect(closed.status).toBe(201)
  expect((await s.call('closeAssistantTopic',{expectedVersion:1},closed.value.data.id)).status).toBe(200)
  const paused=await s.call('createAssistantTopic',{assistantId,title:'Paused marker',summary:'Paused unique summary'})
  expect(paused.status).toBe(201)
  const curate=(output:unknown)=>new TopicCuratorWorker(s.db,s.config,Date.now,async()=>result(JSON.stringify(output))).tick()
  const first=await s.send('第一个合成问题。',randomUUID(),false)
  await s.tick(async()=>result('第一个合成回复。'))
  expect((await s.turn(first.turn.id)).status).toBe('succeeded')
  expect(await curate({action:'new_topic',title:'Active marker',summary:'Active unique summary',body:{add:[{section:'next',text:'Active next step'}]}})).toBe(true)

  const second=await s.send('第二个合成问题。',randomUUID(),false)
  await s.tick(async input=>{
   expect(JSON.parse(input.prompt).topicIndex).toBeUndefined()
   return result('第二个合成回复。')
  })
  expect((await s.turn(second.turn.id)).status).toBe('succeeded')
  expect(await curate({action:'no_change',reason:'no_increment'})).toBe(true)

  const third=await s.send('第三个合成问题。',randomUUID(),false)
  await s.tick(async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.currentTopic).toMatchObject({title:'Active marker',next:['Active next step']})
   expect(prompt.topicIndex).toHaveLength(2)
   expect(prompt.topicIndex).toEqual(expect.arrayContaining([
    expect.objectContaining({title:'Active marker',state:'active'}),
    {id:paused.value.data.id,title:'Paused marker',summary:'Paused unique summary',state:'paused'},
   ]))
   expect(input.prompt).not.toContain(closed.value.data.id)
   expect(input.prompt).not.toContain('Archived')
   return result('第三个合成回复。')
  })
  expect((await s.turn(third.turn.id)).status).toBe('succeeded')
 })
 it('retains a returned answer across a competing writer without calling the model twice',async()=>{
  const s=await setup(),sent=await s.send('合成锁竞争检查')
  s.db.exec('PRAGMA busy_timeout=1')
  const writer=new DatabaseSync(s.config.databasePath);let unlock:ReturnType<typeof setTimeout>|undefined,calls=0
  try {
   await s.tick(async()=>{calls++;writer.exec('BEGIN IMMEDIATE');unlock=setTimeout(()=>writer.exec('ROLLBACK'),450);return result('这条答复只生成一次。')})
   expect(calls).toBe(1);expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded',usage:{inputTokens:100,outputTokens:100}})
   expect((await s.progress(sent.turn.id)).text).toBe('这条答复只生成一次。')
   expect(s.count('chat_attempts')).toBe(1)
  }finally{clearTimeout(unlock);writer.close()}
 })
 it('does not abort streaming or lease renewal on transient contention; final reply remains canonical',async()=>{
  const s=await setup(),sent=await s.send('合成流式锁竞争检查');s.db.exec('PRAGMA busy_timeout=1')
  const writer=new DatabaseSync(s.config.databasePath)
  try {
   await s.tick(async(_input,signal,_credential,onDelta)=>{
    writer.exec('BEGIN IMMEDIATE');onDelta?.('暂未保存的片段')
    await new Promise(resolve=>setTimeout(resolve,450));expect(signal.aborted).toBe(false)
    writer.exec('ROLLBACK')
    await vi.waitFor(async()=>expect((await s.progress(sent.turn.id)).text).toBe('暂未保存的片段'),{timeout:3000,interval:100})
    return result('最终完整回复。')
   })
   expect(await s.turn(sent.turn.id)).toMatchObject({status:'succeeded'})
   expect((await s.progress(sent.turn.id)).text).toBe('最终完整回复。')
  }finally{writer.close()}
 })
 it('persists seven queued supplements as one batch/call/budget, replays exactly, and exposes real deltas before canonical final',async()=>{
  const s=await setup(),ids:string[]=[],keys:string[]=[],sent:any[]=[]
  const startedAt=Date.now(), clock=vi.spyOn(Date,'now')
  try {
   // Request scheduling in CI may exceed the merge window. Advance the chat
   // clock per accepted supplement while keeping real HTTP and SQLite.
   for(let i=0;i<7;i++){
    clock.mockReturnValue(startedAt+i*100)
    keys.push(randomUUID())
    const r=await s.send(`第${i+1}条补充完整文字。`,keys[i])
    ids.push(r.message.id);sent.push(r);expect(r.turn.id).toBe(sent[0].turn.id)
   }
   expect(s.count('chat_turns')).toBe(1);expect(s.count('chat_messages')).toBe(7);expect(s.count('chat_attempts')).toBe(0)
   expect(await s.tick(async()=>{throw new Error('must not call inside merge window')},false)).toBe(false)
   expect(await s.progress(sent[0].turn.id)).toMatchObject({phase:'queued',text:'',inputMessageIds:ids})
   expect((await s.send('第1条补充完整文字。',keys[0])).message.id).toBe(ids[0])
  } finally { clock.mockRestore() }
  let release!:(v:ModelResult)=>void,enter!:()=>void;const ready=new Promise<void>(r=>{enter=r})
  const pending=s.tick(async(input,_signal,_credential,onDelta)=>{for(let i=0;i<7;i++)expect(input.prompt).toContain(`第${i+1}条补充完整文字。`);expect(input.maxTokens).toBeGreaterThan(64);onDelta?.('我收到了');enter();return new Promise(r=>{release=r})})
  let streamedRevision:number
  try {
   await Promise.race([ready,pending.then(()=>{throw new Error('The merged turn did not start streaming')})])
   const streamed=await s.progress(sent[0].turn.id)
   expect(streamed).toMatchObject({phase:'streaming',text:'我收到了',finalMessageId:null})
   expect(s.count('chat_messages')).toBe(7)
   streamedRevision=streamed.revision
  } finally { release?.(result('我收到了全部补充。'));await pending }
  const final=await s.progress(sent[0].turn.id);expect(final).toMatchObject({phase:'final',text:'我收到了全部补充。',inputMessageIds:ids});expect(final.finalMessageId).toBe((await s.turn(sent[0].turn.id)).outputMessageId);expect(final.revision).toBeGreaterThan(streamedRevision)
  expect(s.count('chat_attempts')).toBe(1);expect(await s.tick(async()=>{throw new Error('no duplicate charge')})).toBe(false)
  const stored=JSON.parse(String(s.db.prepare('SELECT document FROM chat_turns').get()!.document));expect(stored).not.toHaveProperty('continuous');expect(LegacyTurn.safeParse(stored).success).toBe(true);expect(LegacyTurn.safeParse(await s.turn(sent[0].turn.id)).success).toBe(true)
  await s.restart();expect((await s.progress(sent[0].turn.id)).finalMessageId).toBe(final.finalMessageId)
  expect((await s.call('chatTurnProgress',null,sent[0].turn.id,1)).status).toBe(404)
 })
 it('publishes the latest throttled text without another model chunk and stores the complete long reply',async()=>{
  const s=await setup(),sent=await s.send('请详细讨论合成方法。')
  const headerProgress=async()=>(await s.call('chatTurnProgress',null,sent.turn.id,0,undefined,undefined,undefined,true,true)).value.data
  const begin='\n# Synthetic methods\n',middle='The first step is to collect a reproducible synthetic sample.\n'.repeat(250)
  const end='\nConclusion. 🧪 All samples must remain reproducible.'
  const answer=begin+middle+end
  let enter!:()=>void,release!:(value:ModelResult)=>void
  const ready=new Promise<void>(resolve=>{enter=resolve})
  const pending=s.tick(async(_input,_signal,_credential,onDelta)=>{
   expect(onDelta).toBeDefined()
   onDelta?.('\n');onDelta?.(begin.slice(1));onDelta?.(middle)
   onDelta?.(end.slice(0,end.indexOf('🧪')+1))
   onDelta?.(end.slice(end.indexOf('🧪')+1))
   enter()
   return new Promise(resolve=>{release=resolve})
  })
  try{
   await Promise.race([ready,pending.then(()=>{throw new Error('The long reply did not start streaming')})])
   expect(answer.length).toBeGreaterThan(8000)
   await vi.waitFor(async()=>expect(await headerProgress()).toMatchObject({phase:'streaming',text:answer,finalMessageId:null}),{timeout:3000,interval:100})
   expect(s.count('chat_messages')).toBe(1)
  }finally{release?.(result(answer));await pending}
  expect(await headerProgress()).toMatchObject({phase:'final',text:answer,finalMessageId:(await s.turn(sent.turn.id)).outputMessageId})
  expect(s.db.prepare("SELECT json_extract(document,'$.text') text FROM chat_messages WHERE json_extract(document,'$.origin')='model'").get()?.text).toBe(answer)
  expect(s.count('chat_attempts')).toBe(1)
 })
 it('keeps leading incomplete protocol and reasoning markers out of provisional text',async()=>{
  const s=await setup()
  const payload='{"kind":"read","request":"PRIVATE_PROTOCOL_CANARY"}'
  const hidden=[['{',payload.slice(1)],['[',`${payload}]`],['```json\n',payload],['<thi','nk>PRIVATE_PROTOCOL_CANARY</think>'],['~~~\n',payload],['<｜DSML','｜function_calls>PRIVATE_PROTOCOL_CANARY']] as const
  for(const [marker,tail] of hidden){
   const sent=await s.send(`合成协议保护 ${marker}`)
   await beforeModelFinal(s.tick,result('最终可阅读答复。'),async delta=>{
    emitDraftChunks(delta,'  \n',marker,tail)
    const progress=await s.call('chatTurnProgress',null,sent.turn.id,0,undefined,undefined,undefined,true,true)
    expect(progress.value.data).toMatchObject({phase:'streaming',activity:'composing',text:''})
   })
   expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'最终可阅读答复。'})
  }
  const embedded=await s.send('合成非预期工具回应。')
  const prefix='本轮的内容：\n'
  await beforeModelFinal(s.tick,result(prefix,{finishReason:'tool-calls'}),async delta=>{
   emitDraftChunks(delta,prefix,'{','"kind":"read","request":"PRIVATE_PROTOCOL_CANARY"}')
   expect(await s.progress(embedded.turn.id)).toMatchObject({phase:'streaming',text:prefix})
  })
  expect(await s.turn(embedded.turn.id)).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null})
  expect(await s.progress(embedded.turn.id)).toMatchObject({phase:'stopped',text:''})
 })
 it('streams leading Markdown and public JSON examples before the model finalizes',async()=>{
  const s=await setup()
  const replies=[['[','参考资料](https://example.test)'],['["','参考资料"](https://example.test)'],
   ['`','sample.value` 是读取方式。'],['```js\n','console.log(42)\n```'],
   ['~~~json\n','{"count":3}\n~~~'],['例如写成 {"na','me":"test","count":3}，然后继续。']] as const
  for(const [start,end] of replies){
   const sent=await s.send('举一个合成示例。'), answer=start+end
   await beforeModelFinal(s.tick,result(answer),async delta=>{
    emitDraftChunks(delta,start,end)
    expect(await s.progress(sent.turn.id),answer).toMatchObject({phase:'streaming',text:answer,finalMessageId:null})
   })
   const final=await s.progress(sent.turn.id)
   expect(final,answer).toMatchObject({phase:'final',text:answer,finalMessageId:expect.any(String)})
   const stored=s.db.prepare("SELECT json_extract(document,'$.outputMessageId') outputMessageId FROM chat_turns WHERE id=?").get(sent.turn.id)
   expect(final.finalMessageId).toBe(stored?.outputMessageId)
  }
 })
 it('publishes only the readable final for a streamed sticker reply',async()=>{
  const s=await setup(),sent=await s.send('发个大肥鱼打招呼吧。')
  let release!:(value:ModelResult)=>void,enter!:()=>void
  const ready=new Promise<void>(resolve=>{enter=resolve})
  const response=JSON.stringify({kind:'dafeiyu_sticker',id:'wave',answer:'嗨！'})
  const pending=s.tick(async(_input,_signal,_credential,onDelta)=>{
   onDelta?.(response.slice(0,18))
   onDelta?.(response.slice(18))
   enter()
   return new Promise(resolve=>{release=resolve})
  })
  await ready
  const streaming=await s.progress(sent.turn.id)
  release(result(response));await pending
  expect(streaming).toMatchObject({phase:'streaming',text:'',finalMessageId:null})
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'嗨！'})
 })
 it('uses bounded monotonic sliding deadlines and re-evaluates pending creation when supplemented or withdrawn',async()=>{
  let c=startContinuous('a',1000);for(let i=1;i<6;i++)c=extendContinuous(c,`a${i}`,1000+i*700);expect(c.dueAt).toBe(5000);expect(extendContinuous(c,'clock-back',100).dueAt).toBe(5000)
  const s=await setup()
  const sendMerged=async(first:string,...supplements:string[])=>{
   const startedAt=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(startedAt)
   try {
    const sent=await s.send(first)
    // Keep the owner timing inside the merge window even when CI queues HTTP requests.
    for(const [index,text] of supplements.entries()){
     clock.mockReturnValue(startedAt+(index+1)*100)
     expect((await s.send(text)).turn.id).toBe(sent.turn.id)
    }
    return sent
   } finally {clock.mockRestore()}
  }
  const first=await sendMerged('帮我创建一个研究区块链的 Agent。','擅长分析项目，说话直接一点。')
  await s.tick(async input=>{expect(JSON.parse(input.prompt).request).toBe('帮我创建一个研究区块链的 Agent。\n擅长分析项目，说话直接一点。');return result(JSON.stringify({kind:'create_agent',profile}))})
  expect((await s.turn(first.turn.id)).createdAgent).not.toBeNull()
  const no=await sendMerged('帮我创建一个研究科学的 Agent。','先别创建，先给我思路。','说话直接一点。')
  await s.tick(async(input,_sig,_cred,onDelta)=>{expect(input.system).toContain('natural private conversation');expect(input.prompt).toContain('先别创建');onDelta?.('先讨论思路');return result('先讨论思路，不创建联系人。')})
  expect(await s.turn(no.turn.id)).toMatchObject({status:'succeeded'});expect((await s.turn(no.turn.id)).purpose).toBeUndefined()
  expect(s.count('chat_contacts')).toBe(3)
 })
 it('supersedes an in-flight creation across workers, retains late actual usage, and starts the explicitly new batch without stale side effects',async()=>{
  const s=await setup(),old=await s.send('帮我创建一个研究区块链的 Agent。')
  let release!:(v:ModelResult)=>void,enter!:()=>void,signal!:AbortSignal;const ready=new Promise<void>(r=>{enter=r})
  const waiting=s.tick(async(_input,sig,_credential,onDelta)=>{signal=sig;expect(onDelta).toBeUndefined();enter();return new Promise(r=>{release=r})});await ready
  const replacement=await s.send('先别创建，只聊一下就好。');expect(signal.aborted).toBe(true);expect(replacement.turn.id).not.toBe(old.turn.id)
  expect(await s.progress(old.turn.id)).toMatchObject({phase:'superseded',text:'',supersededByTurnId:replacement.turn.id})
  const oldRoot=s.db.prepare('SELECT root_id FROM chat_turns WHERE id=?').get(old.turn.id)!.root_id,newRoot=s.db.prepare('SELECT root_id FROM chat_turns WHERE id=?').get(replacement.turn.id)!.root_id;expect(newRoot).not.toBe(oldRoot)
  // Another worker may process the new batch while the old provider ignores abort.
  await s.tick(async()=>result('可以，只聊思路。'));release(result(JSON.stringify({kind:'create_agent',profile}),{inputTokens:350,outputTokens:80}));await waiting
  expect(await s.turn(old.turn.id)).toMatchObject({status:'cancelled',usage:{inputTokens:350,outputTokens:80},outputMessageId:null});expect((await s.turn(old.turn.id)).allowedActions).not.toContain('retry')
  expect(await s.turn(replacement.turn.id)).toMatchObject({status:'succeeded',budget:{maxTokens:16000,maxSeconds:90}})
  expect(s.count('chat_contacts')).toBe(2);expect(s.count('chat_conversations')).toBe(1);expect(s.count('chat_actions')).toBe(0)
 })
 it('clears drafts on memory/config revocation or cancellation and never finalizes provisional/unknown usage',async()=>{
  const s=await setup()
  for(const mode of ['memory','cancel','unknown'] as const){
   const sent=await s.send('你好，继续讨论。');let release!:(v:ModelResult)=>void,enter!:()=>void;const ready=new Promise<void>(r=>{enter=r})
   const wait=s.tick(async(_input,_sig,_cred,onDelta)=>{onDelta?.('暂存回复');enter();return new Promise(r=>{release=r})});await ready;expect((await s.progress(sent.turn.id)).text).toBe('暂存回复')
   if(mode==='memory')await s.send('以后回答先给结论。')
   if(mode==='cancel')await s.call('cancelChatTurn',{expectedVersion:(await s.turn(sent.turn.id)).version},sent.turn.id)
   release(result('不应该成为旧最终回复',mode==='unknown'?{inputTokens:null,outputTokens:null}:{}));await wait
   const progress=await s.progress(sent.turn.id);expect(progress.text).toBe('');expect(progress.finalMessageId).toBeNull();expect(['stopped','superseded']).toContain(progress.phase)
   expect((await s.turn(sent.turn.id)).outputMessageId).toBeNull()
  }
  expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='model'").get()!.n).toBe(0)
 })
 it('handles restart/expired leases fail closed without replaying uncertain charges, while a new explicit message remains usable',async()=>{
  const s=await setup(),queued=await s.send('第一条，等待重启。');await s.restart();await s.tick(async()=>result('重启后一次回复。'));expect((await s.turn(queued.turn.id)).status).toBe('succeeded')
  const lost=await s.send('模拟中断期间的新消息。'),row=s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(lost.turn.id)!,document=JSON.parse(String(row.document));document.status='running'
  s.db.prepare("UPDATE chat_turns SET status='running',document=?,lease_until=?,fence=1,request_json=json_set(request_json,'$.continuous.text','STALE_PROVISIONAL_CANARY') WHERE id=?").run(JSON.stringify(document),Date.now()+15000,lost.turn.id)
  s.db.prepare('INSERT INTO chat_attempts VALUES (?,?,?,NULL)').run(lost.turn.id,lost.turn.id,new Date().toISOString())
  expect(await s.progress(lost.turn.id)).toMatchObject({phase:'streaming',text:'STALE_PROVISIONAL_CANARY'})
  s.db.prepare('UPDATE chat_turns SET lease_until=? WHERE id=?').run(Date.now()-1,lost.turn.id)
  const before=s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(lost.turn.id)
  expect(await s.turn(lost.turn.id)).toMatchObject({status:'running',outputMessageId:null})
  expect(await s.progress(lost.turn.id)).toMatchObject({phase:'stopped',text:'',finalMessageId:null})
  expect((await s.call('chatTurnLive',null,lost.turn.id)).value.data).toMatchObject({turn:{status:'running',outputMessageId:null},progress:{phase:'stopped',text:'',finalMessageId:null}})
  expect(s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(lost.turn.id)).toEqual(before)
  reconcileChat(s.db,s.config);expect(await s.turn(lost.turn.id)).toMatchObject({status:'interrupted',failure:'LEASE_EXPIRED_USAGE_UNCERTAIN',remainingBudget:null})
  expect((await s.call('retryChatTurn',{expectedVersion:(await s.turn(lost.turn.id)).version,budget:{maxTokens:4000,maxSeconds:90}},lost.turn.id)).status).toBe(409)
  const next=await s.send('这是我的新一轮明确输入。');await s.tick(async()=>result('新一轮收到。'));expect((await s.turn(next.turn.id)).status).toBe('succeeded');expect(s.count('chat_attempts')).toBe(3)
 })
 it('never exposes structured JSON through the draft endpoint and budgets all merged current messages without trimming',async()=>{
  const s=await setup(),sent=await s.send('普通聊天。');let release!:(v:ModelResult)=>void,enter!:()=>void;const ready=new Promise<void>(r=>{enter=r})
  const wait=s.tick(async(_i,_sig,_cred,delta)=>{delta?.('{"kind":"delegate","profile":{"personality":"secret"}}');enter();return new Promise(r=>{release=r})});await ready;expect((await s.progress(sent.turn.id)).text).toBe('');release(result('普通回复'));await wait
  const huge=await s.send('甲'.repeat(3200));await s.send('乙'.repeat(3200));expect(await s.tick(async()=>{throw new Error('must not call over-budget batch')})).toBe(false);expect(await s.turn(huge.turn.id)).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED'})
 })
 it('exposes a validated clarification as final reply while retaining waiting_input business state',async()=>{
  const s=await setup(),sent=await s.send('帮我创建一个 Agent。')
  await s.tick(async(_i,_s,_c,delta)=>{expect(delta).toBeUndefined();return result(JSON.stringify({kind:'clarify',question:'希望它讨论什么主题？'}))})
  const actual=await s.turn(sent.turn.id);expect(actual.status).toBe('waiting_input')
  expect(await s.progress(sent.turn.id)).toMatchObject({phase:'final',text:'希望它讨论什么主题？',finalMessageId:actual.outputMessageId})
 })
 it('keeps a fresh explicit creation after small talk authorized by the new current command, with no call for superseded queued text',async()=>{
  const s=await setup(),hi=await s.send('你好。'),create=await s.send('帮我创建一个研究区块链的 Agent。')
  expect(create.turn.id).not.toBe(hi.turn.id);expect(create.turn.purpose).toBe('create_agent');expect((await s.turn(hi.turn.id)).status).toBe('cancelled')
  await s.tick(async input=>{expect(JSON.parse(input.prompt).request).toBe('帮我创建一个研究区块链的 Agent。');return result(JSON.stringify({kind:'create_agent',profile}))})
  expect(s.count('chat_attempts')).toBe(1);expect((await s.turn(create.turn.id)).createdAgent).not.toBeNull()
 })
 it('delegates the complete merged work request into one canonical child with the same remaining-budget ledger',async()=>{
  const s=await setup(),agent=(await s.call('createPersonalAgent',profile)).value.data,first=await s.send('帮我分析区块链项目。');await s.send('补充：重点说清证据不足。')
  await s.tick(async input=>{expect(JSON.parse(input.prompt).currentRequest).toBe('帮我分析区块链项目。\n补充：重点说清证据不足。');return result(JSON.stringify({kind:'delegate',contactId:agent.id,profile:null}))})
  const parent=await s.turn(first.turn.id),receipt=parent.assistantReceipt;expect(parent.status).toBe('succeeded');expect(receipt.kind).toBe('delegate')
  const message=JSON.parse(String(s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(receipt.messageId)!.document));expect(message.text).toBe('帮我分析区块链项目。\n补充：重点说清证据不足。')
  expect(s.db.prepare('SELECT root_id FROM chat_turns WHERE id=?').get(receipt.turnId)!.root_id).toBe(first.turn.id)
  await s.tick(async input=>{expect(input.prompt).toContain('重点说清证据不足');return result('先看证据和信息缺口。')})
  expect(await s.turn(receipt.turnId)).toMatchObject({status:'succeeded',budget:{maxTokens:4000,maxSeconds:90},remainingBudget:{maxTokens:3600,maxSeconds:89}})
 })
 it('keeps external messages separate and requires new consent before superseding/sending only the new current text',async()=>{
  const s=await setup(),agent=(await s.call('createPersonalAgent',profile)).value.data,direct=(await s.call('createDirectConversation',{contactId:agent.id})).value.data
  expect((await s.call('updateAgentConnection',{expectedVersion:0,protocol:'chat_completions',endpoint:'https://synthetic.invalid/v1/chat/completions',model:'synthetic-agent',enabled:true,allowAcceptedContacts:false,apiKey:'synthetic-external-key'},agent.id)).status).toBe(200)
  const first=await s.call('agentChatMessage',{text:'第一条单独同意外发',continuous:true,externalConsent:true},direct.id)
  expect(first.status).toBe(201)
  expect((await s.call('agentChatMessage',{text:'没有外发许可',continuous:true},direct.id)).status).toBe(403)
  expect((await s.turn(first.value.data.turn.id)).status).toBe('queued')
  const second=await s.call('agentChatMessage',{text:'只外发本条新要求',continuous:true,externalConsent:true},direct.id);expect(second.status).toBe(201);expect(second.value.data.turn.id).not.toBe(first.value.data.turn.id)
  expect(await s.progress(first.value.data.turn.id)).toMatchObject({phase:'superseded',text:'',supersededByTurnId:second.value.data.turn.id})
  let calls=0
  await new ChatWorker(s.db,s.config,async()=>{throw new Error('No local fallback')},async(input)=>{calls++;expect(input.text).toBe('只外发本条新要求');expect(input.maxTokens).toBeLessThan(4000);return result('本条外部回复。')}).tick()
  expect(calls).toBe(1);expect((await s.turn(second.value.data.turn.id)).status).toBe('succeeded')
  const input=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(second.value.data.turn.id)!.request_json));expect(input.continuous.messageIds).toEqual([second.value.data.message.id]);expect(input.context).toEqual([])
 })
})
