import { z } from 'zod'
import { ModelReplyText, MODEL_REPLY_TEXT_LIMIT } from '@research-agent-platform/contracts'
import type { AgentTurnActivity } from '@research-agent-platform/contracts'
import { chatInputTokenBound } from './chat-model-input.js'
import type { ModelCall, ModelInput, ModelResult } from './execution-worker.js'
import { isOwnerTaskStatusQuery, OwnerReadRequest, ownerReadProgress, type OwnerReadResult } from './owner-chat-reads.js'
import { unquotedOwnerText } from './assistant-workbench-intent.js'
import { ownerReadCorrections, ownerReadProtocol, ownerReadProtocolOverhead, ownerReadSchema, ownerReadSchemaOverhead, usesNativeOwnerRead } from './owner-chat-protocol.js'
import { isDatabaseBusy } from './worker-database.js'
import type { OwnerSemanticRoute } from './owner-semantic-route.js'

export { ownerReadProtocolOverhead } from './owner-chat-protocol.js'

const maxReads = 3
const maxCalls = maxReads + 1
const minimumOutput = 128
const synthesisReserve = 1200
const readOutput = z.strictObject({ kind: z.literal('read'), request: OwnerReadRequest })
const answerOutput = z.strictObject({ kind: z.literal('answer'), answer: ModelReplyText })
const currentWorkInventory = /我(?:目前|现在|当前)?(?:还)?有(?:什么|哪些)(?:需要(?:执行|处理|完成)的?)?(?:个人)?(?:任务|待办)/u
const callNames = ['owner_read', ...OwnerReadRequest.options.map(option => option.shape.kind.value)]
const rawReadCall = new RegExp(`\\b(?:${callNames.join('|')})\\s*\\(\\s*(?:[{'\"]|(?:kind|id|query|scope)\\s*[=:])`, 'iu')

// Routing only. A question needs an identifiable record domain and a request
// for recall, status or details. Existing write/delivery routes take precedence.
export function wantsOwnerRead(text: string) {
  const current=unquotedOwnerText(text)
  const domain = /记忆|偏好|话题|任务|待办|待验收|待执行|未完成事项|四象限|计划|交付|成果|历史|记录|上次|上回|之前|昨天|昨日|聊过|讨论过|\b(?:memory|memories|preferences?|topics?|tasks?|todos?|to-do|checklist|plans?|deliver(?:y|ies|ables?)|history|records?|yesterday|last time)\b/iu
  const query = /查|找|回顾|回忆|回看|还记得|记不记得|看一下|进度|状态|哪些|什么|多少|几[条项个件]|哪里|哪[个些项份次一步]|到哪|啥|是否|有没有|怎么样|怎么了|列出|列一下|还剩|\b(?:search|find|look up|recall|read|show|list|count|status|progress|which|what|where|how many)\b/iu
  // Capability questions should be answered conversationally. A tool read does
  // not establish what the assistant can do across all domains.
  const capability = /(?:能|可以|能够)(?:直接)?(?:读|读取|看到|访问)(?:我|所有|全部|任何)|\bcan you (?:access|read|see) (?:all|every)\b/iu
  const genericQuestion=/^(?:请问|我想问\s*|我想知道\s*)?(?:如何|怎么|怎样)(?:在|用|通过|查|找|访问|使用)|^(?:请|帮我)?(?:解释|介绍|翻译|举例)\s*|^(?:假设|如果|比如|例如)\s*|^(?:别|不要|不需要|不用)\s*(?:查|找|读)|^(?:how (?:do|can) I|translate|explain|suppose|if|for example)\b/iu
  return domain.test(current) && query.test(current) && !capability.test(current) && !genericQuestion.test(current)
}

export function wantsOwnerTaskRead(text: string) {
  const current = unquotedOwnerText(text)
  if (!wantsOwnerRead(current) || !/任务|待办|待验收|待执行|未完成事项|四象限|\b(?:tasks?|todos?|to-do|checklist)\b/iu.test(current)) return false
  // A user's question about how to use the task interface, general planning
  // advice or earlier discussion should stay eligible for conversational routing.
  if (/(?:如何|怎么|怎样)(?:才能?|可以|能|去)?\s*(?:查|看|找|读|访问|使用|管理|创建|设置|添加|删除|安排|规划|分配)|(?:任务|待办)(?:的)?(?:管理|安排|规划|查看|分配)?(?:方式|方法|技巧|功能|流程)|\bhow (?:do|can|should) I\b|(?:上次|上回|昨天|之前)(?:我们)?(?:聊|讨论|说|提到)过?|\b(?:discussed|talked about) (?:yesterday|last time)\b/iu.test(current)) return false
  const target = /我(?:的|目前|现在|还有|手头|接下来|还需要|需要)|本人|自己(?:的|手头)|(?:当前|目前)(?:的|有)|这(?:个|项|条)|那(?:个|项|条)|\b(?:my|mine|our|current|this|that)\b/iu
  const lookup = /(?:请|帮我|给我|替我)\s*(?:查|找|看|列)|(?:查|找|看)一下|(?:列出|列一下)|^(?:查查|查询|找找|查我的|找我的)|\b(?:show|list|count|search|find|look up)\b/iu
  const inventory = /(?:还有|有没有|有哪些|剩下|还剩|多少|几[条项个件])(?:未完成的?|需要处理的?)?\s*(?:任务|待办|事项)|(?:任务|待办).{0,6}(?:还剩|剩下|多少|几[条项个件])|\b(?:pending|remaining|how many)\b/iu
  const facts = /进度|状态|详情|到哪(?:一步)?|已完成|未完成|完成了(?:吗|没)|待执行|待验收|还有什么|哪些任务|哪些待办|(?:任务|待办).{0,6}(?:有哪些|是什么|怎么样了|怎么了)|\b(?:status|progress|details|which|what are)\b/iu
  return lookup.test(current) || inventory.test(current) || currentWorkInventory.test(current) || target.test(current) && facts.test(current)
}

export function ownerReadLoopFits(initial: ModelInput, budget: {maxTokens:number}) {
  return budget.maxTokens-chatInputTokenBound(initial.system,initial.prompt)-ownerReadProtocolOverhead(initial)>=minimumOutput
}

function parseOutput(text: string) {
  const value = text.trim()
  const body = value.replace(/^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu, '$1').trim()
  if (!body.startsWith('{') && !body.startsWith('[')) return {kind:'text' as const, answer:value}
  let parsed: unknown
  try { parsed=JSON.parse(body) } catch { return null }
  const read=readOutput.safeParse(parsed)
  if(read.success)return read.data
  const answer=answerOutput.safeParse(parsed)
  return answer.success?answer.data:null
}

function validAnswer(answer: string) {
  // Protocol envelopes, including common malformed field names, must not be
  // published as assistant text when surrounded by a preamble or code fence.
  return answer.length > 0 && answer.length <= MODEL_REPLY_TEXT_LIMIT &&
    !/^\s*```/u.test(answer) &&
    !rawReadCall.test(answer) &&
    !/[{[]\s*["'](?:kind|request|actions|tool_calls|arguments|name|type|tool|method|(?:search|read)_[a-z_]+)["']\s*:/iu.test(answer)
}

function readProjection(results: OwnerReadResult[]) {
  // Keep the newest returned projection of duplicate search hits. Detail reads
  // supersede their matching search summaries. Independent projections such as
  // task status and delivery evidence retain their respective contents.
  const seen=new Set<string>()
  return [...results].reverse().map(({request,data,sources})=>{
    if(!data||typeof data!=='object')return {request,data}
    if('records' in data&&Array.isArray(data.records)){
      const records=data.records.filter((_,index)=>{
        const source=sources[index]
        if(!source)return true
        // The task search projection also records the current owner's actions,
        // which older task-detail receipts do not contain.
        const key=`${source.kind}:${source.id}:${source.version}${source.projection?`:${source.projection}`:''}`
        if(seen.has(key))return false
        seen.add(key);return true
      })
      const coveredByLaterResultsCount=data.records.length-records.length
      return {request,data:{
        ...data,records,
        ...(coveredByLaterResultsCount?{returnedCount:data.records.length,coveredByLaterResultsCount}:{})
      }}
    }
    if(request.kind==='read_topic'||request.kind==='read_task'||request.kind==='read_task_chain'||request.kind==='read_plan')
      for(const source of sources)seen.add(`${source.kind}:${source.id}:${source.version}`)
    return {request,data}
  }).reverse()
}

function taskEvidence(result: OwnerReadResult) {
  const {request, data} = result
  return !!data && typeof data === 'object' && 'state' in data && data.state === 'available' &&
    ['search_tasks', 'read_task', 'read_plan', 'search_task_chains', 'read_task_chain', 'read_deliveries'].includes(request.kind)
}

function taskInventoryEvidence(result: OwnerReadResult) {
  return taskEvidence(result) && result.request.kind === 'search_tasks' && (!result.request.query || isOwnerTaskStatusQuery(result.request.query))
}

// When a list only fits in pages, the server owns the inventory count and the
// page boundaries. Do not publish a model's potentially incorrect total.
function authoritativeInventoryAnswer(results: OwnerReadResult[], answer: string) {
  const inventories = results.filter(result => taskInventoryEvidence(result) && result.taskPageVersion === 1)
  // For the broad current inventory, do not combine a separate status search.
  const query = inventories.some(result => result.request.kind === 'search_tasks' && !result.request.query) ? '' :
    inventories[0]?.request.kind === 'search_tasks' ? inventories[0].request.query : undefined
  const pages = inventories.filter(result => result.request.kind === 'search_tasks' && result.request.query === query)
    .map(result => result.data as {totalCount:number; limited:boolean; records: {id:string; title:string; statusMeaning:string; quadrant:string|null; priorityDueDate:string|null}[]})
  const first = pages[0]
  if (!first) return undefined
  const claimsEmpty = /(?:没有|并无|暂无|无任何|零(?:条|项|个)|0\s*(?:条|项|个))(?:任何|未完成的?|待处理的?|需要执行的?|待验收的?)?\s*(?:任务|待办|事项)|\b(?:no|zero|0)\s+(?:pending\s+)?(?:tasks?|todos?|to-dos?)\b/iu.test(answer)
  if (!pages.some(page => page.limited) && !(first.totalCount > 0 && claimsEmpty)) return undefined
  const records = [...new Map(pages.flatMap(page => page.records).map(record => [record.id,record])).values()]
  const labels: Record<string,string> = {urgent_important:'重要且紧急', important_not_urgent:'重要但不紧急', urgent_not_important:'紧急但不重要', neither:'不重要且不紧急'}
  const lines = records.map(record => `- ${record.title}（${[record.statusMeaning,record.quadrant ? labels[record.quadrant] : '优先级待分类',record.priorityDueDate ? `截止 ${record.priorityDueDate}` : ''].filter(Boolean).join('，')}）`)
  const remaining = first.totalCount-records.length
  return [`你当前共有 ${first.totalCount} 项${query || '未结束'}任务。本次读取了其中 ${records.length} 项。`, ...lines,
    ...(remaining > 0 ? [`还有 ${remaining} 项未展开，可以继续查询后续事项。`] : [])].join('\n')
}

function approximateTaskAnswer(results: OwnerReadResult[]) {
  const taskResults = results.filter(taskEvidence)
  if (taskResults.length !== 1) return undefined
  const [result] = taskResults
  if (result!.request.kind !== 'search_tasks' || !result!.request.query || result!.taskPageVersion !== 1) return undefined
  const page = result!.data as {exactMatchCount:number; approximateMatchCount:number; records:{title?:string; goal?:string}[]}
  if (page.exactMatchCount !== 0 || !page.approximateMatchCount) return undefined
  const titles = page.records.map(record => record.title ?? record.goal).filter(Boolean)
  return `没有查到与“${result!.request.query}”完全匹配的任务。${titles.length ? '可能相关的候选：'+titles.join('、')+'，需要进一步核对。' : ''}`
}

export async function runOwnerReadLoop(opts: {
  initial: ModelInput; budget: {maxTokens:number;maxSeconds:number}; call: ModelCall; signal: AbortSignal; credential:{apiKey:string};
  taskSearchScope?: OwnerSemanticRoute['taskSearchScope'];
  requiredTaskRead?: boolean;
  authorize: ()=>void | Promise<void>; read: (request: z.infer<typeof OwnerReadRequest>, activity: AgentTurnActivity)=>OwnerReadResult | Promise<OwnerReadResult>;
  activity: (activity: AgentTurnActivity)=>void | Promise<void>;
}): Promise<ModelResult> {
  const started=Date.now(), {initial,budget,call,signal,credential}=opts
  const base=JSON.parse(initial.prompt) as Record<string,unknown>
  const results: OwnerReadResult[]=[]
  let usedInput=0, usedOutput=0, elapsed=0, finishReason:string|undefined
  const usage=()=>Math.max(elapsed,Date.now()-started)
  const complete=(text:string,failure:string|null=null,reason?:string):ModelResult=>({
    text,failure,inputTokens:usedInput,outputTokens:usedOutput,elapsedMs:usage(),finishReason,
    ownerReadOutcome:{status:failure?'incomplete':'answered',reads:results.length,...(reason?{reason}:{})}
  })
  const incomplete=(reason:string,failure='OWNER_READ_INCOMPLETE')=>complete('',failure,reason)
  const seen=new Set<string>()
  let correction:keyof typeof ownerReadCorrections|undefined
  let corrected=false
  let finalSynthesis=false
  let callPending=false
  let errorReason='authorization_failure'
  const taskReadRequired = opts.requiredTaskRead || !!opts.taskSearchScope
  const currentIds = base.currentRequest && typeof base.currentRequest==='object' && 'messageIds' in base.currentRequest && Array.isArray(base.currentRequest.messageIds)
    ? new Set(base.currentRequest.messageIds) : undefined
  const currentText = typeof base.currentRequest === 'string' ? base.currentRequest :
    Array.isArray(base.messages) ? base.messages.filter(message => message[1] === 'human' && (currentIds ? currentIds.has(message[0]) : message[0] !== null)).map(message => String(message[3])).join('\n') : ''
  const taskInventoryRequired = opts.taskSearchScope === 'inventory' ||
    !opts.taskSearchScope && !!opts.requiredTaskRead && (currentWorkInventory.test(currentText) || /(?:我的|我目前|我现在|我还有|目前|当前).{0,12}(?:待办|待执行|未完成)|(?:多少|几[条项个件]).{0,8}(?:待办|任务)/u.test(currentText))
  const hasTaskEvidence = () => {
    const broad = results.some(result => taskInventoryEvidence(result) && result.request.kind === 'search_tasks' &&
      (!result.request.query || currentText.includes(result.request.query)))
    if (taskInventoryRequired) return broad
    if (opts.taskSearchScope === 'mixed') return results.some(result => taskInventoryEvidence(result) && result.request.kind === 'search_tasks' && !result.request.query) &&
      results.some(result => taskEvidence(result) && !(result.request.kind === 'search_tasks' && !result.request.query))
    return results.some(taskEvidence)
  }
  try {
  for(let step=0;step<maxCalls;step++){
    errorReason='authorization_failure'
    signal.throwIfAborted()
    await opts.authorize()
    signal.throwIfAborted()
    let forceAnswer=finalSynthesis||step===maxCalls-1||results.length>=maxReads
    let nativeRead=usesNativeOwnerRead(initial)&&!forceAnswer
    const protocolSystem=()=>initial.system+'\n'+ownerReadProtocol(initial,forceAnswer)+(correction&&(!forceAnswer||correction!=='invalid_output')?'\n'+ownerReadCorrections[correction]:'')
    let system=protocolSystem()
    const prompt=JSON.stringify({...base,...(results.length?{readResults:readProjection(results)}:{})})
    const outputAllowance=()=>Math.min(4096,budget.maxTokens-usedInput-usedOutput-chatInputTokenBound(system,prompt)-(nativeRead?ownerReadSchemaOverhead:0))
    let maxTokens=outputAllowance()
    const tightSynthesis=results.length>0&&!forceAnswer&&(maxTokens<minimumOutput||results.length>1&&maxTokens<synthesisReserve)
    if(tightSynthesis){
      // Spending the remainder on another round of tool schema and reasoning
      // can leave no budget to answer from already acquired source evidence.
      forceAnswer=true;nativeRead=false;system=protocolSystem();maxTokens=outputAllowance()
    }
    let timeoutMs=budget.maxSeconds*1000-usage()
    if(maxTokens<minimumOutput||timeoutMs<=0){
      // No extra call if the conservative prompt bound cannot fit. Never
      // discard usage already spent in an attempt to produce another answer.
      return incomplete('budget','OUTPUT_LIMIT')
    }
    if(forceAnswer){
      await opts.activity('composing')
      signal.throwIfAborted()
      timeoutMs=budget.maxSeconds*1000-usage()
      if(timeoutMs<=0)return incomplete('budget','OUTPUT_LIMIT')
    }
    errorReason='model_failure'
    callPending=true
    const result=await call({...initial,system,prompt,maxTokens,timeoutMs,ownerReadSchema:nativeRead?ownerReadSchema:undefined,
      ...(forceAnswer&&usesNativeOwnerRead(initial)&&(tightSynthesis||maxTokens<synthesisReserve)?{reasoningEffort:'off' as const}:{})},signal,credential)
    callPending=false
    elapsed+=result.elapsedMs;finishReason=result.finishReason
    if(result.inputTokens===null||result.outputTokens===null)return {...incomplete('usage_missing',result.failure??'MODEL_FAILED'),inputTokens:null,outputTokens:null}
    usedInput+=result.inputTokens;usedOutput+=result.outputTokens
    if(usedInput+usedOutput>budget.maxTokens||result.outputTokens>maxTokens||usage()>budget.maxSeconds*1000)return incomplete('budget','OUTPUT_LIMIT')
    if(result.failure)return incomplete('model_failure',result.failure)
    errorReason='authorization_failure'
    signal.throwIfAborted();await opts.authorize();signal.throwIfAborted()
    if(usage()>budget.maxSeconds*1000)return incomplete('budget','OUTPUT_LIMIT')
    const parsed=parseOutput(result.text)
    const output=result.finishReason==='tool-calls'&&(!nativeRead||parsed?.kind!=='read')?null:parsed
    const answer=output&&output.kind!=='read'?output.answer.trim():null
    if(answer!==null&&validAnswer(answer)){
      if(taskReadRequired&&!hasTaskEvidence()){
        if(forceAnswer||corrected)return incomplete('missing_task_read')
        correction='missing_task_read'
        corrected=true
        continue
      }
      const inventoryAnswer = opts.taskSearchScope !== 'mixed' ? authoritativeInventoryAnswer(results, answer) : undefined
      return complete(inventoryAnswer ?? approximateTaskAnswer(results) ?? answer)
    }
    const key=output?.kind==='read'?JSON.stringify(output.request):null
    const invalid=!output||output.kind!=='read'
    const outsideTaskScope=opts.taskSearchScope==='specific'&&output?.kind==='read'
      &&(output.request.kind==='search_tasks'||output.request.kind==='search_task_chains')
      &&(!output.request.query||isOwnerTaskStatusQuery(output.request.query.trim()))
    if(invalid||outsideTaskScope||key!==null&&seen.has(key)){
      const reason=invalid?'invalid_output':outsideTaskScope?'specific_task_scope':'repeated_read'
      const failureReason=reason==='specific_task_scope'?'invalid_output':reason
      if(forceAnswer)return incomplete(failureReason)
      // Once any read has succeeded, let the model synthesize from those
      // authorized results without tools rather than retrying a duplicate
      // or spending another correction on malformed requests.
      const specificReadCompleted=outsideTaskScope&&results.some(({request})=>request.kind==='search_tasks'||request.kind==='search_task_chains'||request.kind==='read_task'||request.kind==='read_task_chain')
      if(results.length&&(corrected||reason==='repeated_read'||specificReadCompleted)){
        finalSynthesis=true
        correction=reason==='invalid_output'?undefined:reason
        corrected=true
        continue
      }
      if(corrected)return incomplete(failureReason)
      correction=reason
      corrected=true
      continue
    }
    if(forceAnswer)return incomplete('read_limit')
    if(!output||output.kind!=='read'||key===null)return incomplete('invalid_output')
    correction=undefined
    seen.add(key)
    errorReason='read_failure'
    const value=await opts.read(output.request,ownerReadProgress[output.request.kind])
    results.push(value)
    // Avoid presenting the same auto-injected topic/preference records twice.
    // Receipts for the original context remain attached to the owning turn.
    if(output.request.kind==='search_memories'&&Array.isArray(base.personalMemories)){
      const ids=new Set(value.sources.map(source=>source.id))
      base.personalMemories=base.personalMemories.filter(preference=>!ids.has(preference.id))
    }
    if(output.request.kind==='search_history'&&Array.isArray(base.messages)&&value.data&&typeof value.data==='object'&&'records' in value.data&&Array.isArray(value.data.records)){
      const excerpts=new Set(value.data.records.map(record=>record.text))
      base.messages=base.messages.filter(message=>message[0]!==null||message[1]!=='human'||!excerpts.has(message[3]))
    }
    const currentTopic=base.currentTopic
    if(output.request.kind==='read_topic'&&currentTopic&&typeof currentTopic==='object'&&'id' in currentTopic&&value.sources.some(source=>source.id===currentTopic.id))delete base.currentTopic
  }
  return incomplete('read_limit')
  } catch (error) {
    const result=incomplete(isDatabaseBusy(error)?'database_busy':errorReason,'MODEL_FAILED')
    return callPending?{...result,inputTokens:null,outputTokens:null}:result
  }
}
