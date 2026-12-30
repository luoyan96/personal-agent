import { z } from 'zod'
import { ModelReplyText, MODEL_REPLY_TEXT_LIMIT } from '@research-agent-platform/contracts'
import type { AgentTurnActivity } from '@research-agent-platform/contracts'
import { chatInputTokenBound } from './chat-model-input.js'
import type { ModelCall, ModelInput, ModelResult } from './execution-worker.js'
import { isOwnerTaskStatusQuery, OwnerReadRequest, ownerReadPageSize, ownerReadProgress, relationshipRecallRequest, type OwnerReadResult, type RelationshipReadRecord } from './owner-chat-reads.js'
import { unquotedOwnerText } from './assistant-workbench-intent.js'
import { ownerReadCorrections, ownerReadProtocol, ownerReadProtocolOverhead, ownerReadSchema, ownerReadSchemaOverhead, usesNativeOwnerRead } from './owner-chat-protocol.js'
import { isDatabaseBusy } from './worker-database.js'
import type { OwnerSemanticRoute } from './owner-semantic-route.js'
import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { directModelReasoning } from './model-route.js'
import { modelJsonBody, parseModelJson } from './model-json.js'

export { ownerReadProtocolOverhead } from './owner-chat-protocol.js'

const maxReads = 5
const maxPagedReads = 6
const maxCalls = maxPagedReads + 2
const minimumOutput = 128
const synthesisReserve = 1200
const inventoryRowBytes = 430
const inventoryPageFramingBytes = 320
const readOutput = z.strictObject({ kind: z.literal('read'), request: OwnerReadRequest })
const answerOutput = z.strictObject({ kind: z.literal('answer'), answer: ModelReplyText })
const readOnlyAnswer = z.strictObject({ kind: z.literal('reply').optional(), answer: ModelReplyText })
const taskSelectionOutput = z.array(z.number().int().nonnegative()).max(20)
const currentWorkInventory = /我(?:目前|现在|当前)?(?:还)?有(?:什么|哪些)(?:需要(?:执行|处理|完成)的?)?(?:个人)?(?:任务|待办)/u
const normalizedQuery = (text:string) => text.normalize('NFKC').trim().toLocaleLowerCase()
export function quotedOwnerTaskQuery(text: string, query: string) {
  const subject = normalizedQuery(query), current = normalizedQuery(text)
  return !!subject && [['「','」'],['『','』'],['“','”'],['‘','’'],['"','"'],["'","'"]]
    .some(([left,right])=>current.includes(`${left}${subject}${right}`))
}
const callNames = ['owner_read', ...OwnerReadRequest.options.map(option => option.shape.kind.value)]
const rawReadCall = new RegExp(`\\b(?:${callNames.join('|')})\\s*\\(\\s*(?:[{'\"]|(?:kind|id|query|scope)\\s*[=:])`, 'iu')
const directoryProtocolField = /\b(?:read_lab_directory|has_?published_?capability|capability_?description|is_?requester|display_?name|lab_?id|lab_?name|total_?count|next_?offset|covered_?by_?later_?results_?count|returned_?count)\b/iu
const directoryProtocolValue = /\b(?:records["'`]?\s*[:=]\s*[\[{]|state["'`]?\s*[:=]\s*["'`]?(?:un)?available\b|offset["'`]?\s*[:=]\s*\d)/iu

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
  const body = modelJsonBody(value)
  if (!body.startsWith('{') && !body.startsWith('[')) return {kind:'text' as const, answer:value}
  let parsed: unknown
  try { parsed=JSON.parse(body) } catch { return null }
  const read=readOutput.safeParse(parsed)
  if(read.success)return read.data
  const answer=answerOutput.safeParse(parsed)
  if(answer.success)return answer.data
  // Some providers use the ordinary reply envelope even when this is the
  // final, read-only synthesis. Accept only the exact answer-only equivalent.
  const reply=readOnlyAnswer.safeParse(parsed)
  return reply.success ? {kind:'answer' as const,answer:reply.data.answer} : null
}

function validAnswer(answer: string) {
  // Protocol envelopes, including common malformed field names, must not be
  // published as assistant text when surrounded by a preamble or code fence.
  return answer.length > 0 && answer.length <= MODEL_REPLY_TEXT_LIMIT &&
    !/^\s*```/u.test(answer) &&
    !rawReadCall.test(answer) &&
    !/[{[]\s*["'](?:kind|request|actions|tool_calls|arguments|name|type|tool|method|(?:search|read)_[a-z_]+)["']\s*:/iu.test(answer)
}

export function readOnlyReplyProse(value: string) {
  const text = value.trim()
  return !/^[{[]/u.test(text) && validAnswer(text) ? text : undefined
}

const comparableQuote = (text: string) => text.normalize('NFC').replace(/\r\n/gu, '\n')
  .replace(/[“”]/gu, '"').replace(/[‘’]/gu, "'").replace(/。/gu, '.')
  .replace(/[，！？：；（）]/gu, punctuation => punctuation.normalize('NFKC'))

function verifiedMemoryQuote(answer: string, records: RelationshipReadRecord[]) {
  const candidate = comparableQuote(answer)
  const matches = records.filter(record => record.originalQuote && candidate.includes(comparableQuote(record.originalQuote)))
  return matches.length === 1 ? matches[0]!.originalQuote : null
}

type TaskCandidate = {scope:string;id:string;title:string;status:string;myTask:boolean;pendingExecution?:boolean;quadrant?:string|null;priorityDueDate?:string|null;myActions?:string[];dependenciesReady?:boolean}

function candidateProjection(candidates: TaskCandidate[]) {
  const showDependencies = candidates.some(candidate => candidate.dependenciesReady !== undefined)
  return {
    semanticCandidateColumns:['scope','id','title','status','myTask','pendingExecution','quadrant','dueDate','myActions',...(showDependencies?['dependenciesReady']:[])],
    semanticCandidates:candidates.map(({scope,id,title,status,myTask,pendingExecution,quadrant,priorityDueDate,myActions,dependenciesReady})=>
      [scope,id,title,status,myTask,pendingExecution===true,quadrant,priorityDueDate,myActions,...(showDependencies?[dependenciesReady]:[])]),
  }
}

type DirectoryRecord = {displayName:string;hasPublishedCapability?:boolean;capabilityDescription?:string|null;isRequester?:boolean}
type DirectoryPage = {state:'available';labId:string;labName:string;totalCount:number;offset:number;nextOffset:number|null;records:DirectoryRecord[]}
type DirectoryResult = DirectoryPage | {state:'unavailable'}

function directoryProjection({labId: _id, ...page}: DirectoryPage, records: DirectoryRecord[]) {
  return {...page,records:records.map(record => {
    const {displayName, hasPublishedCapability, capabilityDescription, isRequester} = record
    if (hasPublishedCapability !== undefined) return [displayName, hasPublishedCapability ? 'Description published' : 'No published description']
    return [displayName, capabilityDescription ?? 'No published description', ...(isRequester ? ['Requester'] : [])]
  })}
}

function directoryFallback(results: OwnerReadResult[], chinese: boolean) {
  // A directory summary cannot stand in for another requested read domain.
  const first = results.find(result => result.request.kind === 'read_lab_directory' && result.request.view === 'capabilities') ?? results[0]
  if (!first || first.request.kind !== 'read_lab_directory' || results.some(result => result.request.kind !== 'read_lab_directory')) return
  const firstPage = first.data as DirectoryResult
  if (firstPage.state === 'unavailable') return chinese ? '暂时无法读取当前课题组的成员目录。' : 'I couldn’t read the selected lab’s member directory.'
  const {view, query} = first.request
  const {labName, totalCount} = firstPage
  const covered = new Map<number, DirectoryRecord>()
  for (const {request,data} of results) {
    if (request.kind !== 'read_lab_directory' || request.view !== view || request.query !== query) continue
    const page = data as DirectoryResult
    if (page.state === 'available' && page.labId === firstPage.labId) page.records.forEach((record,index) => covered.set(page.offset+index,record))
  }
  const records = [...covered.values()]
  if (view === 'capabilities') {
    const coverage = records.length < totalCount ? (chinese ? `本次只查阅了 ${totalCount} 名成员中的 ${records.length} 名。` :
      `I checked ${records.length} of ${totalCount} members. `) : ''
    if (!records.some(record => record.capabilityDescription)) return coverage + (chinese ?
      '已查阅的成员还没有发布能力描述。' : 'The members I checked haven’t published capability descriptions.')
    return coverage + (chinese ? '这次没能根据已查阅的公开资料核实合适的人选。' : 'I couldn’t verify a suitable match from the published information I checked.')
  }
  const names = records.map(({displayName,hasPublishedCapability}) => chinese ?
    `${displayName}（${hasPublishedCapability ? '已发布能力描述' : '暂无公开能力描述'}）` :
    `${displayName} (${hasPublishedCapability ? 'description published' : 'no published description'})`)
  if (chinese) return `${labName}共有 ${totalCount} 名成员。` + (names.length ? `本次查到 ${names.length} 名：${names.join('、')}。` : '')
  return `${labName} has ${totalCount} members.` + (names.length ? ` I read ${names.length} entries: ${names.join(', ')}.` : '')
}

function readProjection(results: OwnerReadResult[], selected: ReadonlyMap<OwnerReadResult,TaskCandidate[]>) {
  // Keep the newest returned projection of duplicate search hits. Detail reads
  // supersede their matching search summaries. Independent projections such as
  // task status and delivery evidence retain their respective contents.
  const seen=new Set<string>()
  const verifiedTasks=new Set(results.filter(result=>result.request.kind==='read_task'&&taskEvidence(result))
    .map(({request})=>request.kind==='read_task'?`${request.scope}:${request.id}`:''))
  return [...results].reverse().map(result=>{
    const {request,data,sources}=result
    if(!data||typeof data!=='object')return {request,data}
    if('records' in data&&Array.isArray(data.records)){
      const records=data.records.filter((_,index)=>{
        const source=sources[index]
        if(!source)return true
        // The task search projection also records the current owner's actions,
        // which older task-detail receipts do not contain.
        const key=`${source.kind}:${source.id}:${source.version}${source.projection?`:${source.projection}`:''}${request.kind==='read_lab_directory'?`:${request.view}`:''}`
        if(seen.has(key))return false
        seen.add(key);return true
      })
      const coveredByLaterResultsCount=data.records.length-records.length
      const covered=coveredByLaterResultsCount?{returnedCount:data.records.length,coveredByLaterResultsCount}:{}
      if (request.kind === 'read_lab_directory') return {request,data:{...directoryProjection(data as DirectoryPage, records), ...covered}}
      const candidates='semanticCandidates' in data&&Array.isArray(data.semanticCandidates) ? data.semanticCandidates : undefined
      const selection=selected.get(result)
      if(selection){
        const {candidateNextOffset,candidateLimited}=data as {candidateNextOffset?:number|null;candidateLimited?:boolean}
        return {request,data:{state:'available',candidateNextOffset,candidateLimited,semanticSelection:'evaluated',
          ...candidateProjection(selection),
        }}
      }
      const verifiedCandidates=candidates?.filter(record=>verifiedTasks.has(`${record.scope}:${record.id}`))
      const projectedCandidates=verifiedCandidates?.length ? verifiedCandidates : candidates
      const compactRecords = result.taskPageVersion===1&&taskInventoryEvidence(result) ? records.map(compactInventoryRecord) : records
      if(projectedCandidates?.length){
        const {records:_,semanticCandidates:__,totalCount,exactMatchCount,approximateMatchCount,returnedCount,limited,offset,nextOffset,...candidateData}=data as Record<string,unknown>
        return {request,data:{
          ...candidateData,
          ...candidateProjection(projectedCandidates),
          lexicalMatches:{records:compactRecords,totalCount,exactMatchCount,approximateMatchCount,returnedCount,limited,offset,nextOffset,...covered},
        }}
      }
      return {request,data:{...data,records:compactRecords,...covered}}
    }
    if(request.kind==='read_topic'||request.kind==='read_task'||request.kind==='read_task_chain'||request.kind==='read_plan')
      for(const source of sources)seen.add(`${source.kind}:${source.id}:${source.version}`)
    return {request,data}
  }).reverse()
}

function taskSelectionCandidates(result:OwnerReadResult) {
  if(result.request.kind!=='search_tasks'||!result.request.recall||!taskEvidence(result))return []
  const {exactMatchCount,semanticCandidates,records}=result.data as {exactMatchCount:number;semanticCandidates?:TaskCandidate[];records?:TaskCandidate[]}
  if(exactMatchCount!==0||!semanticCandidates)return []
  return [...(records??[]),...semanticCandidates].filter(record=>typeof record.title==='string'&&record.title.trim()).slice(0,20)
}

function selectedIndexes(text:string, candidates:number) {
  try {
    const selected=taskSelectionOutput.safeParse(parseModelJson(text))
    if(selected.success&&selected.data.every(index=>index<candidates)&&new Set(selected.data).size===selected.data.length)return selected.data
  } catch { /* A malformed selector result supplies no usable evidence. */ }
  return undefined
}

function taskEvidence(result: OwnerReadResult) {
  const {request, data} = result
  return !!data && typeof data === 'object' && 'state' in data && data.state === 'available' &&
    ['search_tasks', 'read_task', 'read_plan', 'search_task_chains', 'read_task_chain', 'read_deliveries'].includes(request.kind)
}

function taskInventoryEvidence(result: OwnerReadResult) {
  return taskEvidence(result) && result.request.kind === 'search_tasks' && (!result.request.query || isOwnerTaskStatusQuery(result.request.query))
}

type InventoryRecord = {id:string; scope?:string; title:string; statusMeaning:string; quadrant:string|null; priorityDueDate:string|null}
type InventoryPage = {totalCount:number; records:InventoryRecord[]; offset?:number; returnedCount?:number; nextOffset?:number|null}

const executionActions = new Set(['accept','activate','claim','complete','decide','review','run','start','submit'])
function compactInventoryRecord({id,scope,title='',status,myTask,myActions,personalTodo,pendingExecution,quadrant,priorityDueDate,dependenciesReady}:InventoryRecord & {
  status?:string; myTask?:boolean; myActions?:string[]; personalTodo?:boolean; pendingExecution?:boolean; dependenciesReady?:boolean
}) {
  const index={id,scope,title,status,myTask,myActions,personalTodo,pendingExecution,quadrant,priorityDueDate,dependenciesReady}
  if(Buffer.byteLength(JSON.stringify(index),'utf8')<=inventoryRowBytes)return index
  index.title=''
  index.myActions=myActions?.filter(action=>executionActions.has(action))
  const titleBytes=inventoryRowBytes-Buffer.byteLength(JSON.stringify(index),'utf8')
  if(Buffer.byteLength(JSON.stringify(title),'utf8')-2<=titleBytes)return {...index,title}
  let shortened=''
  let remaining=titleBytes-3
  for(const char of title){
    remaining-=Buffer.byteLength(JSON.stringify(char),'utf8')-2
    if(remaining<0)break
    shortened+=char
  }
  return {...index,title:shortened+'…'}
}

function inventoryContinuation(result:OwnerReadResult|undefined) {
  if(!result || result.taskPageVersion!==1 || !taskInventoryEvidence(result) || result.request.kind!=='search_tasks')return undefined
  const page=result.data as InventoryPage
  const offset=result.request.offset??0
  const next=page.nextOffset
  if(typeof next!=='number'||!Number.isSafeInteger(next)||!Number.isSafeInteger(page.totalCount)||
    page.offset!==offset||page.returnedCount!==page.records.length||next!==offset+page.returnedCount||next<=offset||next>=page.totalCount)return undefined
  const request={...result.request,offset:next}
  const extraBytes=Buffer.byteLength(JSON.stringify(request),'utf8')+inventoryPageFramingBytes+
    Math.min(ownerReadPageSize,page.totalCount-next)*(inventoryRowBytes+1)
  return {request,extraBytes}
}

function inventoryPages(results: OwnerReadResult[]) {
  const inventories = results.flatMap(result => taskInventoryEvidence(result) && result.taskPageVersion === 1 && result.request.kind === 'search_tasks'
    ? [{ request: result.request, data: result.data as InventoryPage }] : [])
  const anchor = inventories.find(result => !result.request.query) ?? inventories[0]
  if (!anchor) return undefined
  const { query, scope, participation } = anchor.request
  const pages = inventories.filter(result => result.request.query === query && result.request.scope === scope && result.request.participation === participation)
    .map(result => result.data)
    .sort((a,b)=>(a.offset??0)-(b.offset??0))
  const first = pages[0]
  if (!first) return undefined
  const records = [...new Map(pages.flatMap(page => page.records).map(record => [`${record.scope??''}:${record.id}`,record])).values()]
  const nextOffset = pages.at(-1)?.nextOffset
  return { query, scope, participation, totalCount:first.totalCount, records, nextOffset }
}

// Server counts describe the whole selected scope. Coverage describes distinct
// rows actually read, including when the last page was reached from an offset.
function authoritativeInventoryAnswer(inventory: NonNullable<ReturnType<typeof inventoryPages>>, answer?: string) {
  const {query,scope,participation,totalCount,records} = inventory
  const remaining = Math.max(0,totalCount-records.length)
  const domain = scope === 'personal' ? '个人' : scope === 'lab' ? '课题组' : ''
  const category = participation === 'actionable' ? '需要你处理的' : ''
  const label = `${domain}${query || '未结束'}${category}任务`
  const count = `你当前共有 ${totalCount} 项${label}。`
  // An answer that consists only of an unqualified count can be rendered
  // directly from inventory data. Never change counts inside model prose.
  const emptyClaim = /^(?:你)?(?:目前|当前|现在)?(?:没有|并无|暂无|无任何)(?:任何|未结束的?)?\s*(?:任务|待办|事项)[。！？]?$|^(?:you have )?(?:no|zero|0)\s+(?:pending\s+)?(?:tasks?|todos?|to-dos?)[.!?]?$/iu.test(answer ?? '')
  const countClaim = /^(?:(?:你)?(?:目前|当前|现在)?(?:还)?有|(?:你)?(?:目前|当前|现在)?(?:共有|共计|总计|一共|总共|共))\s*([0-9０-９]+|[零一二两三四五六七八九十]+)\s*[条项个件](?:\s*(?:未结束|当前)?(?:任务|待办|事项))?\s*[。！？]?$/iu.exec(answer ?? '')
  const numeral = countClaim?.[1]?.normalize('NFKC') ?? ''
  const digit = (text:string) => '零一二三四五六七八九'.indexOf(text === '两' ? '二' : text)
  const [tens,ones] = numeral.split('十')
  const claimedCount = !numeral ? undefined : /^\d+$/u.test(numeral) ? Number(numeral) :
    ones===undefined ? digit(tens!) : (tens ? digit(tens) : 1)*10+(ones ? digit(ones) : 0)
  const inaccurateCount = totalCount>0&&emptyClaim || claimedCount!==undefined&&claimedCount>=0&&claimedCount!==totalCount
  const coverage = remaining ? `本次读取了 ${records.length} 项，当前共有 ${totalCount} 项${label}。` : ''
  if (answer !== undefined && !inaccurateCount) return coverage ? `${answer}\n\n${coverage}` : undefined
  if (totalCount === 0) return count
  const labels: Record<string,string> = {urgent_important:'重要且紧急', important_not_urgent:'重要但不紧急', urgent_not_important:'紧急但不重要', neither:'不重要且不紧急'}
  const lines = records.map(record => `- ${record.title}（${[record.statusMeaning,record.quadrant ? labels[record.quadrant] : '优先级待分类',record.priorityDueDate ? `截止 ${record.priorityDueDate}` : ''].filter(Boolean).join('，')}）`)
  return [`${count}本次读取了其中 ${records.length} 项。`, ...lines,
    ...(remaining > 0 ? [`还有 ${remaining} 项未展开，可以继续查询后续事项。`] : [])].join('\n')
}

function approximateTaskAnswer(results: OwnerReadResult[]) {
  const taskResults = results.filter(taskEvidence)
  if (taskResults.length !== 1) return undefined
  const [result] = taskResults
  if (result!.request.kind !== 'search_tasks' || !result!.request.query || result!.taskPageVersion !== 1) return undefined
  const page = result!.data as {exactMatchCount:number; approximateMatchCount:number; records:{title?:string; goal?:string}[]; semanticCandidates?:unknown[]}
  if (page.semanticCandidates) return undefined
  if (page.exactMatchCount !== 0 || !page.approximateMatchCount) return undefined
  const titles = page.records.map(record => record.title ?? record.goal).filter(Boolean)
  return `没有查到与“${result!.request.query}”完全匹配的任务。${titles.length ? '可能相关的候选：'+titles.join('、')+'，需要进一步核对。' : ''}`
}

function continuesPage(result:OwnerReadResult|undefined, request?:OwnerReadRequest) {
  if (!result || !(result.request.kind.startsWith('search_') || result.request.kind === 'read_lab_directory') || !result.data || typeof result.data!=='object') return false
  const page = result.data as {nextOffset?:number|null; candidateNextOffset?:number|null}
  const next = 'candidateNextOffset' in page ? page.candidateNextOffset : page.nextOffset
  if (typeof next!=='number') return false
  if (!request) return true
  if (!('offset' in request)||request.offset!==next) return false
  const {offset:_,...previous}=result.request as OwnerReadRequest & {offset?:number}
  const {offset:__,...current}=request
  return JSON.stringify(current)===JSON.stringify(previous)
}

export async function runOwnerReadLoop(opts: {
  initial: ModelInput; budget: {maxTokens:number;maxSeconds:number}; call: ModelCall; signal: AbortSignal; credential:{apiKey:string};
  taskSearchScope?: OwnerSemanticRoute['taskSearchScope'];
  taskDomain?: OwnerSemanticRoute['taskDomain']; taskParticipation?: OwnerSemanticRoute['taskParticipation'];
  requiredTaskRead?: boolean;
  labDirectory?: OwnerSemanticRoute['labDirectory'];
  memorySearchScope?: OwnerSemanticRoute['memorySearchScope']; memoryVerbatim?: boolean;
  authorize: ()=>void | Promise<void>; read: (request: z.infer<typeof OwnerReadRequest>, activity: AgentTurnActivity)=>OwnerReadResult | Promise<OwnerReadResult>;
  activity: (activity: AgentTurnActivity)=>void | Promise<void>;
}): Promise<ModelResult> {
  const started=Date.now(), {initial,budget,call,signal,credential}=opts
  const base=JSON.parse(initial.prompt) as Record<string,unknown>
  const results: OwnerReadResult[]=[]
  const selected=new Map<OwnerReadResult,TaskCandidate[]>()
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
  const previousTaskScopes = Array.isArray(base.previousReadScope) ? base.previousReadScope.filter(scope => scope.kind === 'search_tasks') : []
  const commonPreviousValue = (key: 'taskDomain' | 'taskParticipation') => {
    const first = previousTaskScopes[0]?.[key]
    return previousTaskScopes.every(scope => scope[key] === first) ? first : undefined
  }
  const taskDomain = opts.taskDomain ?? commonPreviousValue('taskDomain')
  const taskParticipation = opts.taskParticipation ?? commonPreviousValue('taskParticipation')
  const taskSearchFilter = { ...(taskDomain ? { scope: taskDomain } : {}), ...(taskParticipation ? { participation: taskParticipation } : {}) }
  if (Object.keys(taskSearchFilter).length) base.taskSearchFilter = taskSearchFilter
  const currentIds = base.currentRequest && typeof base.currentRequest==='object' && 'messageIds' in base.currentRequest && Array.isArray(base.currentRequest.messageIds)
    ? new Set(base.currentRequest.messageIds) : undefined
  const currentText = typeof base.currentRequest === 'string' ? base.currentRequest :
    Array.isArray(base.messages) ? base.messages.filter(message => message[1] === 'human' && (currentIds ? currentIds.has(message[0]) : message[0] !== null)).map(message => String(message[3])).join('\n') : ''
  const memoryRows = () => results.flatMap(({request,data}) => request.kind === 'search_memories' && request.memoryScope
    ? (data as { records: (RelationshipReadRecord | { recordType?: never })[] }).records : [])
  const memoryEvidence = () => memoryRows().filter((record): record is RelationshipReadRecord => record.recordType === 'relationship_memory')
  const chinese = /\p{Script=Han}/u.test(currentText)
  const noQuote = chinese ? '找不到原句。' : 'I couldn’t find the original wording.'
  const memoryFallback = () => {
    const records = memoryEvidence()
    const exact = results.at(-1)?.request
    const record = exact?.kind === 'search_memories' && exact.exact && records.length === 1 ? records[0] : undefined
    const text = opts.memoryVerbatim ? record?.originalQuote : record?.text
    if (text && validAnswer(text)) return `${chinese ? '查到的记录' : 'Matching record'}\n\n${text}`
    return opts.memoryVerbatim ? noQuote : chinese ? '这次没有找到能核实问题的记忆记录。' : 'I couldn’t verify the answer from the saved memories.'
  }
  const taskInventoryRequired = opts.taskSearchScope === 'inventory' ||
    !opts.taskSearchScope && !!opts.requiredTaskRead && (currentWorkInventory.test(currentText) || /(?:我的|我目前|我现在|我还有|目前|当前).{0,12}(?:待办|待执行|未完成)|(?:多少|几[条项个件]).{0,8}(?:待办|任务)/u.test(currentText))
  const suggestedQuery = typeof base.suggestedSearchQuery === 'string' ? normalizedQuery(base.suggestedSearchQuery) : ''
  const capabilityQuery = (typeof base.suggestedSearchQuery === 'string' ? base.suggestedSearchQuery : currentText).slice(0, 200)
  const routedInventoryQuery = opts.taskSearchScope === 'inventory' ? suggestedQuery : ''
  // Ground a routed keyword filter in the current request before using it as
  // evidence. An arbitrary keyword search cannot establish the whole list.
  const normalizedCurrent = normalizedQuery(currentText)
  const keywordInventoryQuery = routedInventoryQuery&&!isOwnerTaskStatusQuery(routedInventoryQuery)&&normalizedCurrent.includes(routedInventoryQuery)
    ? routedInventoryQuery : undefined
  const explicitInventoryLiteral = keywordInventoryQuery && quotedOwnerTaskQuery(currentText, keywordInventoryQuery)
  const hasTaskEvidence = () => {
    const keywordRead = keywordInventoryQuery&&results.some(result=>taskEvidence(result)&&result.request.kind==='search_tasks'&&
      normalizedQuery(result.request.query)===keywordInventoryQuery)
    if(keywordRead || explicitInventoryLiteral)return !!keywordRead
    const broad = results.some(result => taskInventoryEvidence(result) && result.request.kind === 'search_tasks' &&
      (!result.request.query || currentText.includes(result.request.query) || result.request.query === routedInventoryQuery))
    if (taskInventoryRequired) return broad
    if (opts.taskSearchScope === 'mixed') return results.some(result => taskInventoryEvidence(result) && result.request.kind === 'search_tasks' && !result.request.query) &&
      results.some(result => taskEvidence(result) && !(result.request.kind === 'search_tasks' && !result.request.query))
    return results.some(taskEvidence)
  }
  const invoke=async (input:ModelInput):Promise<{result:ModelResult}|{failure:ModelResult}>=>{
    errorReason='model_failure'
    callPending=true
    const result=await call(input,signal,credential)
    callPending=false
    elapsed+=result.elapsedMs;finishReason=result.finishReason
    if(result.inputTokens===null||result.outputTokens===null)return {failure:{...incomplete('usage_missing',result.failure??'MODEL_FAILED'),inputTokens:null,outputTokens:null}}
    usedInput+=result.inputTokens;usedOutput+=result.outputTokens
    if(usedInput+usedOutput>budget.maxTokens||result.outputTokens>input.maxTokens||usage()>budget.maxSeconds*1000)return {failure:incomplete('budget','OUTPUT_LIMIT')}
    if(result.failure)return {failure:incomplete('model_failure',result.failure)}
    errorReason='authorization_failure'
    signal.throwIfAborted();await opts.authorize();signal.throwIfAborted()
    if(usage()>budget.maxSeconds*1000)return {failure:incomplete('budget','OUTPUT_LIMIT')}
    return {result}
  }
  try {
  if (opts.labDirectory) {
    const request = { kind: 'read_lab_directory' as const, view: opts.labDirectory, ...(opts.labDirectory === 'capabilities' ?
      {query: capabilityQuery} : {}) }
    signal.throwIfAborted(); await opts.authorize(); signal.throwIfAborted()
    errorReason='read_failure'
    const directory = await opts.read(request, ownerReadProgress[request.kind])
    results.push(directory)
    seen.add(JSON.stringify(request))
    finalSynthesis = !taskReadRequired && !opts.memorySearchScope && !continuesPage(directory)
  }
  if (opts.memorySearchScope) {
    const { kind, memoryScope, exact, semantic } = relationshipRecallRequest(currentText, opts.memorySearchScope,
      typeof base.suggestedSearchQuery === 'string' ? base.suggestedSearchQuery : undefined)
    signal.throwIfAborted(); await opts.authorize(); signal.throwIfAborted()
    errorReason='read_failure'
    results.push(await opts.read({kind,memoryScope,...exact}, 'memory'))
    if (!memoryEvidence().length) results.push(await opts.read({kind,memoryScope,...semantic}, 'memory'))
    if (!memoryRows().length || opts.memoryVerbatim && !memoryEvidence().some(record => record.originalQuote)) return complete(memoryFallback())
    finalSynthesis=true
  }
  for(let step=0;step<maxCalls;step++){
    errorReason='authorization_failure'
    signal.throwIfAborted()
    await opts.authorize()
    signal.throwIfAborted()
    const directory = results.at(-1)
    if (!taskReadRequired && !opts.memorySearchScope && directory?.request.kind === 'read_lab_directory' &&
        directory.request.view === 'capabilities' && !directory.request.offset) {
      const page = directory.data as DirectoryResult
      if (page.state === 'unavailable' || page.nextOffset === null && page.records.every(record => !record.capabilityDescription)) {
        const fallback = directoryFallback(results, chinese)
        if (fallback) return complete(fallback)
      }
    }
    const extraRead=results.length>=maxReads
    const mayExtend=results.length<maxPagedReads&&continuesPage(results.at(-1))
    let forceAnswer=finalSynthesis||step===maxCalls-1||extraRead&&!mayExtend
    let nativeRead=usesNativeOwnerRead(initial)&&!forceAnswer
    const memoryInstructions = !opts.memorySearchScope ? '' : opts.memoryVerbatim ?
      '\nUse only readResults from memory management. If an originalQuote answers the request, copy only its exact relevant wording, with no comments. If the requested words are absent or ambiguous, say they could not be found. Never quote text when originalQuote is null.' :
      '\nUse only the returned saved records. For preferences and habits, use confirmed personal memory. An earlier plan describes what the owner planned at the time of the record. If the records do not answer the question, say so. Do not substitute later chat or recommend a next step.'
    const hasDirectoryRead = results.some(result=>result.request.kind==='read_lab_directory')
    // A classifier can return a roster for a question about suitability. Give
    // synthesis one chance to obtain the published evidence without opening
    // other reads once the ordinary read loop is otherwise complete.
    const canReadCapabilities = !base.toolStop && opts.labDirectory === 'roster' && !extraRead && step < maxCalls - 1 &&
      !results.some(result => result.request.kind === 'read_lab_directory' && result.request.view === 'capabilities')
    const directoryInstructions = hasDirectoryRead ?
      '\nUse readResults for current lab facts. Rows give names and publication status (roster), or published skills and any requester label (capabilities). For a recommendation, name the matching peer and cite the specific published skill that supports the choice. If the published descriptions give no basis for a match, say so. Explain missing descriptions, partial pages and an unavailable lab plainly. Never infer skills from a name or publication status. Omit field labels, flags and IDs. Availability and agreement are unknown. Give suggestions in text; no invitations, assignments or tasks are created.' : ''
    const toolBudget = Math.max(0, (mayExtend ? maxPagedReads : maxReads) - results.length)
    const protocolSystem=()=>initial.system+'\n'+ownerReadProtocol(initial,forceAnswer,canReadCapabilities)+memoryInstructions+directoryInstructions+
      (!forceAnswer && (toolBudget <= 1 || step === maxCalls - 2) ? '\nThis is the final tool opportunity unless continuing the same authorized paginated query. Use it for the most important missing evidence.' : '')+
      (correction&&(!forceAnswer||correction!=='invalid_output')?'\n'+ownerReadCorrections[correction]:'')
    let system=protocolSystem()
    const renderPrompt=()=>JSON.stringify({...base,...(results.length?{readResults:readProjection(results,selected)}:{})})
    let prompt=renderPrompt()
    const remainingAllowance=()=>budget.maxTokens-usedInput-usedOutput-chatInputTokenBound(system,prompt)-(nativeRead?ownerReadSchemaOverhead:0)
    const outputAllowance=()=>Math.min(4096,remainingAllowance())
    let maxTokens=outputAllowance()
    const tightSynthesis=results.length>0&&!forceAnswer&&(maxTokens<minimumOutput||results.length>1&&maxTokens<synthesisReserve)
    if(tightSynthesis){
      // Spending the remainder on another round of tool schema and reasoning
      // can leave no budget to answer from already acquired source evidence.
      forceAnswer=true;nativeRead=false;system=protocolSystem();maxTokens=outputAllowance()
      if(opts.taskSearchScope==='inventory'&&results.length<maxReads){
        const continuation=inventoryContinuation(results.at(-1))
        const key=continuation&&JSON.stringify(continuation.request)
        if(continuation&&key&&!seen.has(key)&&remainingAllowance()>=synthesisReserve+continuation.extraBytes&&usage()<budget.maxSeconds*1000){
          await opts.authorize()
          signal.throwIfAborted()
          if(usage()<budget.maxSeconds*1000){
            seen.add(key)
            errorReason='read_failure'
            results.push(await opts.read(continuation.request,'tasks'))
            signal.throwIfAborted()
            prompt=renderPrompt()
            maxTokens=outputAllowance()
          }
        }
      }
    }
    let timeoutMs=budget.maxSeconds*1000-usage()
    if(maxTokens<minimumOutput||timeoutMs<=0){
      // No extra call if the conservative prompt bound cannot fit. Never
      // discard usage already spent in an attempt to produce another answer.
      return opts.memorySearchScope&&timeoutMs>0 ? complete(memoryFallback()) : incomplete('budget','OUTPUT_LIMIT')
    }
    if(forceAnswer){
      await opts.activity('composing')
      signal.throwIfAborted()
      timeoutMs=budget.maxSeconds*1000-usage()
      if(timeoutMs<=0)return incomplete('budget','OUTPUT_LIMIT')
    }
    const answered=await invoke({...initial,system,prompt,maxTokens,timeoutMs,ownerReadSchema:nativeRead?ownerReadSchema:undefined,
      ...(maxTokens<synthesisReserve||forceAnswer&&(opts.memorySearchScope||opts.labDirectory||tightSynthesis)?directModelReasoning(initial.provider):{})})
    if('failure' in answered)return answered.failure
    const {result}=answered
    const parsed=parseOutput(result.text)
    const output=result.finishReason==='tool-calls'&&(!nativeRead||parsed?.kind!=='read')?null:parsed
    const upgradeRequest = output?.kind === 'read' && output.request.kind === 'read_lab_directory' &&
      output.request.view === 'capabilities' && output.request.offset === undefined && canReadCapabilities ? output.request : undefined
    const answer=output&&output.kind!=='read'?output.answer.trim():null
    const directoryText = hasDirectoryRead && parsed?.kind !== 'read' ? (answer ?? result.text).normalize('NFKC') : ''
    const leaksDirectoryFields = directoryProtocolField.test(directoryText) || directoryProtocolValue.test(directoryText)
    if(answer!==null&&validAnswer(answer)&&!leaksDirectoryFields){
      if (opts.memoryVerbatim) {
        return complete(verifiedMemoryQuote(answer, memoryEvidence()) ?? noQuote)
      }
      if(taskReadRequired&&!hasTaskEvidence()){
        if(forceAnswer||corrected)return incomplete('missing_task_read')
        correction='missing_task_read'
        corrected=true
        continue
      }
      const inventory = opts.taskSearchScope !== 'mixed' ? inventoryPages(results) : undefined
      const inventoryAnswer = inventory ? authoritativeInventoryAnswer(inventory,answer) : undefined
      return complete(inventoryAnswer ?? approximateTaskAnswer(results) ?? answer)
    }
    if (opts.memorySearchScope) return complete(memoryFallback())
    if (hasDirectoryRead && !taskReadRequired && !upgradeRequest && (leaksDirectoryFields || forceAnswer)) {
      const fallback = directoryFallback(results, chinese)
      if (fallback) return complete(fallback)
    }
    // Keep a rejected tool call available for comparison only. Forced
    // synthesis still disallows executing any request.
    const originalRequest=parsed?.kind==='read'?parsed.request:null
    // The server can supply a small semantic candidate page on the first
    // specific search, saving a second tool declaration and model round.
    let request = upgradeRequest ? {...upgradeRequest, query: upgradeRequest.query || capabilityQuery} : originalRequest
    if (originalRequest?.kind === 'search_tasks') {
      const { scope, participation, ...search } = originalRequest
      const filter = opts.taskSearchScope === 'inventory' ? taskSearchFilter : {
        ...(scope ? { scope } : {}), ...(participation ? { participation } : {}), ...taskSearchFilter,
      }
      request = { ...search, ...filter, ...(opts.taskSearchScope === 'specific' && search.query && !isOwnerTaskStatusQuery(search.query) ? { recall: true as const } : {}) }
    }
    if (request && (request.kind === 'search_task_chains' || request.kind === 'read_task_chain') && (taskDomain === 'personal' || taskDomain === 'lab'))
      request = { ...request, scope: taskDomain }
    const key=request?JSON.stringify(request):null
    const invalid=!output||output.kind!=='read'
    const outsideSpecificScope=opts.taskSearchScope==='specific'&&output?.kind==='read'
      &&(output.request.kind==='search_tasks'||output.request.kind==='search_task_chains')
      &&(!output.request.query||isOwnerTaskStatusQuery(output.request.query.trim()))
    const outsideTaskScope = outsideSpecificScope || !!(taskDomain && taskDomain !== 'all' && request &&
      ((request.kind === 'read_task' || request.kind === 'read_deliveries') && request.scope !== taskDomain ||
        request.kind === 'read_plan' && taskDomain === 'personal'))
    const repeatedRead = key !== null && seen.has(key)
    if(invalid||outsideTaskScope||repeatedRead){
      const reason=invalid?'invalid_output':outsideTaskScope?'specific_task_scope':'repeated_read'
      const failureReason=reason==='specific_task_scope'?'invalid_output':reason
      if(forceAnswer) {
        const inventoryRoute = opts.taskSearchScope === 'inventory' ||
          !opts.taskSearchScope && (taskDomain || taskParticipation)
        const previousInventory = previousTaskScopes.every(scope => !scope.query)
        if (repeatedRead && inventoryRoute && !routedInventoryQuery && !quotedOwnerTaskQuery(currentText, suggestedQuery) &&
            previousInventory && request?.kind === 'search_tasks' && !request.query) {
          // A provider can repeat its previous call after tools are disabled.
          // Render only the pages already read with that exact scope and filter.
          const sameInventory = results.every(({request: previous}) => previous.kind === 'search_tasks' &&
            !previous.query && previous.scope === request.scope && previous.participation === request.participation)
          const inventory = sameInventory && inventoryPages(results)
          if (inventory && Number.isSafeInteger(inventory.totalCount) && inventory.totalCount >= inventory.records.length) {
            const fallback = authoritativeInventoryAnswer(inventory)
            if (fallback) return complete(fallback)
          }
        }
        return incomplete(failureReason)
      }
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
    if(forceAnswer&&!upgradeRequest)return incomplete('read_limit')
    if(!request||key===null)return incomplete('invalid_output')
    if(extraRead&&!continuesPage(results.at(-1),request)){
      finalSynthesis=true
      continue
    }
    correction=undefined
    seen.add(key)
    errorReason='read_failure'
    const value=await opts.read(request,ownerReadProgress[request.kind])
    results.push(value)
    if ('id' in request && value.data && typeof value.data === 'object' && 'state' in value.data && value.data.state === 'unavailable') {
      base.toolStop = { kind: request.kind, status: 'unavailable' }
      finalSynthesis = true
      continue
    }
    if (upgradeRequest) finalSynthesis = !taskReadRequired && !opts.memorySearchScope && !continuesPage(value)
    if(opts.taskSearchScope==='specific'&&request.kind==='search_tasks'){
      const candidates=taskSelectionCandidates(value)
      if(candidates.length){
        const selectionSystem=PERSONAL_ASSISTANT_PROMPTS.taskRecallSelection
        const selectionPrompt=JSON.stringify({currentRequest:currentText,query:request.query,candidateTitles:candidates.map(({title},index)=>[index,title])})
        const selectionBound=chatInputTokenBound(selectionSystem,selectionPrompt)+minimumOutput
        // Rejected titles will not reach synthesis. Reserve room for the
        // minimum selected projection, then check the actual one before use.
        selected.set(value,[])
        const finalBound=chatInputTokenBound(initial.system+'\n'+ownerReadProtocol(initial,true),renderPrompt())+minimumOutput
        if(budget.maxTokens-usedInput-usedOutput<selectionBound+finalBound)return incomplete('budget','OUTPUT_LIMIT')
        errorReason='authorization_failure'
        signal.throwIfAborted();await opts.authorize();signal.throwIfAborted()
        const timeoutMs=budget.maxSeconds*1000-usage()
        if(timeoutMs<=0)return incomplete('budget','OUTPUT_LIMIT')
        const selection=await invoke({...initial,system:selectionSystem,prompt:selectionPrompt,maxTokens:minimumOutput,timeoutMs,ownerReadSchema:undefined,...directModelReasoning(initial.provider)})
        if('failure' in selection)return selection.failure
        const indexes=selectedIndexes(selection.result.text,candidates.length)
        if(!indexes||selection.result.finishReason==='tool-calls')return incomplete('invalid_output')
        selected.set(value,indexes.map(index=>candidates[index]!))
        finalSynthesis=true
      }
    }
    // Avoid presenting the same auto-injected topic/preference records twice.
    // Receipts for the original context remain attached to the owning turn.
    if(request.kind==='search_memories'&&Array.isArray(base.personalMemories)){
      const ids=new Set(value.sources.map(source=>source.id))
      base.personalMemories=base.personalMemories.filter(preference=>!ids.has(preference.id))
    }
    if(request.kind==='search_history'&&Array.isArray(base.messages)&&value.data&&typeof value.data==='object'&&'records' in value.data&&Array.isArray(value.data.records)){
      const excerpts=new Set(value.data.records.map(record=>record.text))
      base.messages=base.messages.filter(message=>message[0]!==null||message[1]!=='human'||!excerpts.has(message[3]))
    }
    const currentTopic=base.currentTopic
    if(request.kind==='read_topic'&&currentTopic&&typeof currentTopic==='object'&&'id' in currentTopic&&value.sources.some(source=>source.id===currentTopic.id))delete base.currentTopic
  }
  return incomplete('read_limit')
  } catch (error) {
    const result=incomplete(isDatabaseBusy(error)?'database_busy':errorReason,'MODEL_FAILED')
    return callPending?{...result,inputTokens:null,outputTokens:null}:result
  }
}
