import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {PersonalPriority, TaskClassificationMode, type PriorityQuadrant, type PriorityRefresh, type RequestFor, type TaskModel} from '@research-agent-platform/contracts'
import type {ChatService, ChatRequest} from './chat.js'
import {hash} from './auth.js'
import {transaction} from './database.js'
import {fail} from './errors.js'
import type {ModelCall} from './execution-worker.js'
import {followup} from './personal-followups.js'
import {preparePriorityAI, priorityAIBatchLimit, priorityAIContexts, priorityCalendarDay, suggestPriorities, type PriorityAIFeedback, type PriorityAIItem} from './priority-ai.js'
import {personalWork, priorityCards, workbenchCardId} from './workspace.js'
import {dateDeadline, instantDeadline, pressureFor, pressureQuadrant, remainingEffort, scheduleDeadline, type PriorityDeadline, type PriorityPressure} from './priority-pressure.js'

type PriorityRow={card_id:string;manual_quadrant:PriorityQuadrant|null;manual_minutes:number|null;manual_progress:number|null;manual_at:string|null;
 ai_quadrant:PriorityQuadrant|null;ai_minutes:number|null;ai_reason:string|null;ai_fingerprint:string|null;ai_at:number|null;version:number;progress_at:string|null}
type Entry=ReturnType<typeof priorityCards>[number]
const feedbackLimit=100
const cacheLifetime=6*60*60*1000
const retryInterval=10_000
const leaseDuration=40_000
const activeLimit=8

export function taskClassificationMode(s:ChatService):TaskClassificationMode{
 const row=s.db.prepare('SELECT mode FROM personal_task_classification WHERE member_id=?').get(s.c.actor.id)
 return row?TaskClassificationMode.parse(row.mode):'automatic'
}

type AICache={importance:string;suggestion:string;progress:number;hadDeadline:boolean}
function aiCache(row?:PriorityRow):AICache|null{
 if(!row?.ai_quadrant||!row.ai_fingerprint)return null
 try{
  const value=JSON.parse(row.ai_fingerprint) as AICache
  if(typeof value.importance==='string'&&typeof value.suggestion==='string'&&Number.isInteger(value.progress)&&value.progress>=0&&value.progress<=100&&typeof value.hadDeadline==='boolean')return value
 }catch{/* Legacy suggestions have no provenance fingerprint. */}
 return null
}

function facts(s:ChatService,{card,key}:Entry,timeZone:string,row?:PriorityRow){
 let deadline:PriorityDeadline|null=card.dueDate?dateDeadline(card.dueDate,timeZone):null,notes:string|null=null,estimatedMinutes=row?.manual_minutes??null
 let dependencies:string[]=[],blocked=card.status==='blocked'
 if(card.source==='personal_task'&&card.personalTodo&&!card.summaryOnly)notes=personalWork(s,card.taskId!).notes??null
 else if(card.source==='research_task'){
  const task=s.c.projection(card.taskId!,false) as TaskModel
  deadline=scheduleDeadline(task.schedule,timeZone)
  if(!card.summaryOnly){
   if(estimatedMinutes===null&&task.schedule.estimatedHumanHours!==null&&task.schedule.estimatedHumanHours>0)estimatedMinutes=Math.max(1,Math.round(task.schedule.estimatedHumanHours*60))
   dependencies=task.dependencies.flatMap(dependency=>{
    try{
     const upstream=s.c.task(dependency.taskId)
     if(upstream.status==='cancelled')blocked=true
     return upstream.status!=='completed'&&upstream.status!=='cancelled'?[workbenchCardId(`research:${upstream.id}`)]:[]
    }catch{return []}
   })
   blocked ||= task.blocker!==null||dependencies.length>0
  }
 }else if(card.source==='followup')deadline=instantDeadline(followup(s,key.slice('schedule:'.length)).nextDeliveryAt,timeZone)
 const item:PriorityAIItem={cardId:card.id,taskId:card.taskId,source:card.source,title:card.title,goal:card.goal,dueDate:deadline?.date??null,status:card.status,version:card.version,notes,estimatedMinutes,
  progressLabel:row?.manual_progress!=null?`${card.progress.label}；个人进度 ${row.manual_progress}%`:card.progress.label}
 const active=card.category!=='completed'&&card.status!=='cancelled'&&card.status!=='paused'
 return {item,deadline,dependencies,blocked,active}
}

const suggestionFingerprint=(item:PriorityAIItem,context:string,summaryOnly:boolean)=>hash(JSON.stringify({item,context,summaryOnly}))

function state(s:ChatService,targetCardId?:string,now=Date.now()){
 const mode=taskClassificationMode(s)
 const rows=new Map((s.db.prepare(`SELECT p.*,t.updated_at progress_at FROM personal_task_priorities p LEFT JOIN personal_priority_progress t
 ON t.owner_id=p.owner_id AND t.card_id=p.card_id WHERE p.owner_id=?`).all(s.c.actor.id) as unknown as PriorityRow[]).map(row=>[row.card_id,row]))
 const calendar=priorityCalendarDay(s.db,s.c.actor.id,now)
 const entries=priorityCards(s).map(entry=>{
  const row=rows.get(entry.card.id)
  return {entry,row,...facts(s,entry,calendar.timeZone,row)}
 })
 const corrected=entries.filter(({entry,row})=>!entry.card.summaryOnly&&row?.manual_at&&(row.manual_quadrant!==null||row.manual_minutes!==null))
  .sort((a,b)=>b.row!.manual_at!.localeCompare(a.row!.manual_at!)||a.item.cardId.localeCompare(b.item.cardId))
 const feedback:PriorityAIFeedback[]=[
  ...corrected.filter(({item})=>item.source!=='research_task').slice(0,feedbackLimit),
  ...corrected.filter(({item})=>item.source==='research_task').slice(0,feedbackLimit),
 ].map(({item,row})=>({...item,quadrant:row!.manual_quadrant,estimatedMinutes:row!.manual_minutes,correctedAt:row!.manual_at!}))
 const cached=mode==='off'?[]:entries.filter(({row})=>aiCache(row)!==null).map(({item})=>item)
 const contexts=cached.length?priorityAIContexts(s.db,s.c.actor,s.config,cached,feedback,now):null
 const evaluated=entries.map(record=>{
  const {entry,row,item}=record,cache=aiCache(row)
  const importance=contexts?.itemImportanceFingerprints.get(item.cardId),context=contexts?.itemContextFingerprints.get(item.cardId)
  const authorizedAI=!!cache&&importance!==undefined&&cache.importance===importance
  const fingerprint=context===undefined?null:suggestionFingerprint(item,context,entry.card.summaryOnly)
  const aiCurrent=authorizedAI&&cache.suggestion===fingerprint&&row!.ai_at!==null&&row!.ai_at+cacheLifetime>now
  const remaining=remainingEffort(item.estimatedMinutes??(authorizedAI?row!.ai_minutes:null),row?.manual_progress??null,item.estimatedMinutes===null&&authorizedAI?cache.progress:0)
  return {...record,cache,authorizedAI,aiCurrent,remaining}
 })
 const pressures=pressureFor(evaluated.map(({entry,row,item,deadline,dependencies,blocked,active,remaining})=>({
  id:item.cardId,deadline,dependencies,blocked,active:active&&!entry.card.summaryOnly,
  remainingMinutes:entry.card.source==='followup'?null:remaining,progress:row?.manual_progress??null,
  updatedAt:Math.max(Date.parse(entry.card.updatedAt),row?.progress_at?Date.parse(row.progress_at):row?.manual_progress!=null?now:0)
 })),now)
 const indexed=new Map(evaluated.filter(({entry})=>!targetCardId||entry.card.id===targetCardId).map(({entry,row,item,deadline,cache,authorizedAI,aiCurrent,active})=>{
  const pressure:PriorityPressure=pressures.get(item.cardId)??{risk:'none',reason:'',urgent:false,stalled:false}
  const stale=mode!=='off'&&active&&!aiCurrent&&(row?.manual_quadrant==null||row?.manual_minutes==null)
  // Dated work uses current time pressure; undated work can also retain a
  // current model judgment of urgency when no independent pressure is known.
  const dynamic=active&&(deadline!==null&&!entry.card.summaryOnly||pressure.urgent)
  const aiQuadrant=authorizedAI?dynamic?pressureQuadrant(row!.ai_quadrant!,pressure.urgent):
   aiCurrent||!active||!cache!.hadDeadline?row!.ai_quadrant:pressureQuadrant(row!.ai_quadrant!,false):null
  const reason=row?.manual_quadrant?null:pressure.reason&&(dynamic||pressure.risk!=='none')?
   `${pressure.reason}${authorizedAI?' 重要性参考助理判断。':' 重要性待助理判断。'}`:authorizedAI?aiCurrent?row!.ai_reason:'参考此前助理判断，建议待刷新。':pressure.reason||null
  const automatic=mode==='automatic'
  const priority=PersonalPriority.parse({cardId:entry.card.id,taskId:entry.card.taskId,source:entry.card.source,quadrant:row?.manual_quadrant??(automatic?aiQuadrant:null),
   ...(s.c.taskExecutionV1&&mode==='suggest'&&!row?.manual_quadrant&&aiCurrent&&aiQuadrant?{suggestedQuadrant:aiQuadrant}:{}),
   estimatedMinutes:row?.manual_minutes??(automatic&&authorizedAI?row!.ai_minutes:null),progressPercent:row?.manual_progress??null,origin:row?.manual_quadrant?'manual':automatic&&authorizedAI?'ai':'unclassified',
   estimatedMinutesOrigin:row?.manual_minutes!=null?'manual':automatic&&authorizedAI&&row!.ai_minutes!==null?'ai':'unclassified',reason,stale,version:row?.version??0})
  return [item.cardId,{item,priority,row,pressure,entry,active,deadline}] as const
 }))
 return {indexed,feedback,mode}
}

export function priorityReview(s:ChatService,now=Date.now(),options:{researchOnly?:boolean}={}){
 const {indexed}=state(s,undefined,now)
 return [...indexed.values()].filter(({entry,active})=>active&&(!options.researchOnly||entry.card.source==='research_task')).map(({entry,item,pressure,priority,deadline})=>{
  const notify=!entry.card.summaryOnly&&entry.card.source!=='followup'
  return {cardId:item.cardId,taskId:item.taskId,source:entry.card.source,title:entry.card.title,dueDate:item.dueDate,deadlineAt:deadline?.at??null,risk:notify?pressure.risk:'none' as const,reason:notify?pressure.reason:'',stalled:notify&&pressure.stalled,
   manual:priority.origin==='manual',quadrant:priority.quadrant,stale:priority.stale}
 })
}

export function readPersonalPriorities(s:ChatService,query:ChatRequest['query']){
 const {indexed}=state(s)
 return s.page('personalPriorities',query,[...indexed.keys()],id=>{const row=indexed.get(id);if(!row)fail('NOT_FOUND');return row.priority})
}

export function readPriorityCard(s:ChatService,cardId:string){
 const record=state(s,cardId).indexed.get(cardId);if(!record)fail('NOT_FOUND');return record.priority
}

export function initializePersonalPriority(s:ChatService,taskId:string,quadrant:PriorityQuadrant){
 s.db.prepare('INSERT INTO personal_task_priorities(owner_id,card_id,manual_quadrant,manual_at,version) VALUES (?,?,?,?,1)')
  .run(s.c.actor.id,workbenchCardId(`work:${taskId}`),quadrant,new Date().toISOString())
}

export function updatePersonalPriority(s:ChatService,body:RequestFor<'updatePersonalPriority'>['body']){
 const record=state(s,body.cardId).indexed.get(body.cardId);if(!record)fail('NOT_FOUND')
 s.c.checkVersion(record.priority.version,body.expectedVersion)
 const previous=record.row
 const quadrant=body.quadrant===undefined?previous?.manual_quadrant??null:body.quadrant
 const minutes=body.estimatedMinutes===undefined?previous?.manual_minutes??null:body.estimatedMinutes
 const progress=body.progressPercent===undefined?previous?.manual_progress??null:body.progressPercent
 const at=body.quadrant!==undefined||body.estimatedMinutes!==undefined?new Date().toISOString():previous?.manual_at??null
 s.db.prepare(`INSERT INTO personal_task_priorities(owner_id,card_id,manual_quadrant,manual_minutes,manual_progress,manual_at,version) VALUES (?,?,?,?,?,?,1)
 ON CONFLICT(owner_id,card_id) DO UPDATE SET manual_quadrant=excluded.manual_quadrant,manual_minutes=excluded.manual_minutes,
 manual_progress=excluded.manual_progress,manual_at=excluded.manual_at,version=version+1`).run(s.c.actor.id,body.cardId,quadrant,minutes,progress,at)
 if(body.progressPercent!==undefined&&body.progressPercent!==(previous?.manual_progress??null)){
  if(progress===null)s.db.prepare('DELETE FROM personal_priority_progress WHERE owner_id=? AND card_id=?').run(s.c.actor.id,body.cardId)
  else s.db.prepare(`INSERT INTO personal_priority_progress VALUES (?,?,?) ON CONFLICT(owner_id,card_id) DO UPDATE SET updated_at=excluded.updated_at`).run(s.c.actor.id,body.cardId,new Date().toISOString())
 }
 return readPriorityCard(s,body.cardId)
}

/** Model I/O runs outside a transaction. Current account, task grants, model selection,
 * feedback and task facts must still agree before a cached suggestion is written. */
export async function refreshPersonalPriorities(db:DatabaseSync,key:string|null,authorize:()=>ChatService,requestSignal:AbortSignal,model?:ModelCall,options:{researchOnly?:boolean}={}):Promise<{data:PriorityRefresh}>{
 const pendingRecords=(current:ReturnType<typeof state>)=>[...current.indexed.values()].filter(record=>record.priority.stale&&(!options.researchOnly||record.entry.card.source==='research_task'))
  .sort((a,b)=>Number(a.row?.ai_at!=null)-Number(b.row?.ai_at!=null))
 const count=(current:ReturnType<typeof state>)=>pendingRecords(current).length
 const result=(status:PriorityRefresh['status'],current:ReturnType<typeof state>)=>({data:{status,remaining:count(current)}})
 const command='refreshPersonalPriorities'
 const job=transaction(db,()=>{
  const s=authorize(),actor=s.c.actor,current=state(s),pending=pendingRecords(current)
  if(requestSignal.aborted)fail('INVALID_STATE')
  if(key!==null&&db.prepare('SELECT 1 FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor.id,command,'*',key))return result('current',current)
  if(!pending.length)return result('current',current)
  const now=Date.now(),gate=db.prepare('SELECT lease_until,retry_at FROM personal_priority_refreshes WHERE owner_id=?').get(actor.id)
  if(gate&&Math.max(Number(gate.lease_until),Number(gate.retry_at))>now)return result('busy',current)
  if(Number(db.prepare('SELECT count(*) n FROM personal_priority_refreshes WHERE lease_until>?').get(now)?.n)>=activeLimit)return result('busy',current)
  const batch=pending.slice(0,priorityAIBatchLimit),snapshot=preparePriorityAI(db,actor,s.config,batch.map(record=>record.item),current.feedback)
  const selected=snapshot.selected.map(item=>current.indexed.get(item.cardId)!)
  const lease=randomUUID()
  db.prepare(`INSERT INTO personal_priority_refreshes VALUES (?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET
   lease_id=excluded.lease_id,lease_until=excluded.lease_until,retry_at=excluded.retry_at`).run(actor.id,lease,now+leaseDuration,now+retryInterval)
  return {actorId:actor.id,lease,snapshot,selected,mode:current.mode}
 })
 if('data' in job)return {data:job.data!}
 try{
  const suggested=await suggestPriorities(job.snapshot,requestSignal,model)
  return transaction(db,()=>{
   const s=authorize(),current=state(s)
   if(s.c.actor.id!==job.actorId)fail('FORBIDDEN')
   if(requestSignal.aborted)fail('INVALID_STATE')
   const active=db.prepare('SELECT lease_id,lease_until FROM personal_priority_refreshes WHERE owner_id=?').get(job.actorId)
   if(active?.lease_id!==job.lease||Number(active.lease_until)<=Date.now()||current.mode!==job.mode)return result('busy',current)
   if(suggested.status==='unavailable')return result('unavailable',current)
   const records=job.selected.map(record=>current.indexed.get(record.item.cardId))
   if(records.some((record,index)=>!record||JSON.stringify(record.item)!==JSON.stringify(job.selected[index]!.item)||record.priority.version!==job.selected[index]!.priority.version))return result('busy',current)
   const fresh=preparePriorityAI(db,s.c.actor,s.config,records.map(record=>record!.item),current.feedback)
   if(fresh.fingerprint!==job.snapshot.fingerprint)return result('busy',current)
   for(const suggestion of suggested.suggestions){
    const record=current.indexed.get(suggestion.cardId)!
    const importance=fresh.itemImportanceFingerprints.get(suggestion.cardId),context=fresh.itemContextFingerprints.get(suggestion.cardId)
    if(!importance||!context)continue
    const cache:AICache={importance,suggestion:suggestionFingerprint(record.item,context,record.entry.card.summaryOnly),progress:record.row?.manual_progress??0,hadDeadline:record.item.dueDate!==null}
    db.prepare(`INSERT INTO personal_task_priorities(owner_id,card_id,ai_quadrant,ai_minutes,ai_reason,ai_fingerprint,ai_at,version) VALUES (?,?,?,?,?,?,?,1)
    ON CONFLICT(owner_id,card_id) DO UPDATE SET ai_quadrant=excluded.ai_quadrant,ai_minutes=excluded.ai_minutes,
    ai_reason=excluded.ai_reason,ai_fingerprint=excluded.ai_fingerprint,ai_at=excluded.ai_at,version=version+1`)
     .run(job.actorId,suggestion.cardId,suggestion.quadrant,suggestion.estimatedMinutes,suggestion.reason,JSON.stringify(cache),Date.now())
   }
   if(key!==null)db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)').run(job.actorId,command,'*',key,hash('{}'),'{}',200,new Date().toISOString())
   return result('updated',state(s))
  })
 }finally{db.prepare('UPDATE personal_priority_refreshes SET lease_until=0 WHERE owner_id=? AND lease_id=?').run(job.actorId,job.lease)}
}
