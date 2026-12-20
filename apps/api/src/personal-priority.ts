import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {PersonalPriority, type PriorityQuadrant, type PriorityRefresh, type RequestFor, type ScheduleModel} from '@research-agent-platform/contracts'
import type {ChatService, ChatRequest} from './chat.js'
import {hash} from './auth.js'
import {transaction} from './database.js'
import {fail} from './errors.js'
import type {ModelCall} from './execution-worker.js'
import {followup} from './personal-followups.js'
import {planningModelRuntime} from './planning-model.js'
import {preparePriorityAI, priorityAIBatchLimit, priorityCalendarDay, suggestPriorities, type PriorityAIFeedback, type PriorityAIItem} from './priority-ai.js'
import {personalWork, priorityCards, workbenchCardId} from './workspace.js'

type PriorityRow={card_id:string;manual_quadrant:PriorityQuadrant|null;manual_minutes:number|null;manual_progress:number|null;manual_at:string|null;
 ai_quadrant:PriorityQuadrant|null;ai_minutes:number|null;ai_reason:string|null;ai_fingerprint:string|null;ai_at:number|null;version:number}
type Entry=ReturnType<typeof priorityCards>[number]
const feedbackLimit=12
const cacheLifetime=6*60*60*1000
const retryInterval=10_000
const leaseDuration=40_000
const activeLimit=8

function localDate(instant:string,timeZone:string){return new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(instant))}
function confirmedDate(schedule:ScheduleModel,timeZone:string){
 const dates=[schedule.hardDeadline,schedule.committed].flatMap(value=>value?.confirmed&&value.source!=='suggestion'?[value.value.kind==='date'?value.value.date:localDate(value.value.at,timeZone)]:[])
 return dates.sort()[0]??null
}

function aiItem(s:ChatService,{card,key}:Entry,timeZone:string,row?:PriorityRow):PriorityAIItem{
 let dueDate=card.dueDate??null,notes:string|null=null,estimatedMinutes=row?.manual_minutes??null
 if(card.source==='personal_task'&&card.personalTodo)notes=personalWork(s,card.taskId!).notes??null
 else if(card.source==='research_task'){
  const task=s.c.projection(card.taskId!,false) as {schedule:ScheduleModel}
  dueDate=confirmedDate(task.schedule,timeZone)
  if(!card.summaryOnly&&estimatedMinutes===null&&task.schedule.estimatedHumanHours!==null&&task.schedule.estimatedHumanHours>0)estimatedMinutes=Math.max(1,Math.round(task.schedule.estimatedHumanHours*60))
 }else if(card.source==='followup')dueDate=localDate(followup(s,key.slice('schedule:'.length)).nextDeliveryAt,timeZone)
 return {cardId:card.id,taskId:card.taskId,source:card.source,title:card.title,goal:card.goal,dueDate,status:card.status,version:card.version,notes,estimatedMinutes,
  progressLabel:row?.manual_progress!=null?`${card.progress.label}；个人进度 ${row.manual_progress}%`:card.progress.label}
}

function state(s:ChatService,targetCardId?:string){
 const rows=new Map((s.db.prepare('SELECT * FROM personal_task_priorities WHERE owner_id=? AND (? IS NULL OR card_id=?)').all(s.c.actor.id,targetCardId??null,targetCardId??null) as unknown as PriorityRow[]).map(row=>[row.card_id,row]))
 const calendar=priorityCalendarDay(s.db,s.c.actor.id)
 const entries=priorityCards(s,targetCardId).map(entry=>({entry,row:rows.get(entry.card.id),item:aiItem(s,entry,calendar.timeZone,rows.get(entry.card.id))}))
 const feedback:PriorityAIFeedback[]=entries.filter(({row})=>row&&row.manual_at&&(row.manual_quadrant!==null||row.manual_minutes!==null))
  .sort((a,b)=>b.row!.manual_at!.localeCompare(a.row!.manual_at!)||a.item.cardId.localeCompare(b.item.cardId)).slice(0,feedbackLimit)
  .map(({item,row})=>({...item,quadrant:row!.manual_quadrant,estimatedMinutes:row!.manual_minutes}))
 const runtime=planningModelRuntime(s.db,s.c.actor,s.config)
 const context=hash(JSON.stringify({calendar,runtime:{fingerprint:runtime.fingerprint,enabled:runtime.enabled,provider:runtime.provider,model:runtime.model}}))
 const now=Date.now()
 const indexed=new Map(entries.map(({entry,row,item})=>{
  const fingerprint=hash(JSON.stringify({item,context,summaryOnly:entry.card.summaryOnly}))
  const aiCurrent=!!row?.ai_quadrant&&row.ai_fingerprint===fingerprint&&row.ai_at!==null&&row.ai_at+cacheLifetime>now
  const stale=entry.card.category!=='completed'&&!aiCurrent&&(row?.manual_quadrant==null||row?.manual_minutes==null)
  const priority=PersonalPriority.parse({cardId:entry.card.id,taskId:entry.card.taskId,source:entry.card.source,quadrant:row?.manual_quadrant??(aiCurrent?row!.ai_quadrant:null),
   estimatedMinutes:row?.manual_minutes??(aiCurrent?row!.ai_minutes:null),progressPercent:row?.manual_progress??null,origin:row?.manual_quadrant?'manual':aiCurrent?'ai':'unclassified',
   estimatedMinutesOrigin:row?.manual_minutes!=null?'manual':aiCurrent&&row!.ai_minutes!==null?'ai':'unclassified',reason:row?.manual_quadrant?null:aiCurrent?row!.ai_reason:null,stale,version:row?.version??0})
  return [item.cardId,{item,fingerprint,priority,row}] as const
 }))
 return {indexed,feedback}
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
 return readPriorityCard(s,body.cardId)
}

/** Model I/O runs outside a transaction. Current account, task grants, model selection,
 * feedback and task facts must still agree before a cached suggestion is written. */
export async function refreshPersonalPriorities(db:DatabaseSync,key:string,authorize:()=>ChatService,requestSignal:AbortSignal,model?:ModelCall):Promise<{data:PriorityRefresh}>{
 const count=(current:ReturnType<typeof state>)=>[...current.indexed.values()].filter(record=>record.priority.stale).length
 const result=(status:PriorityRefresh['status'],current:ReturnType<typeof state>)=>({data:{status,remaining:count(current)}})
 const command='refreshPersonalPriorities'
 const job=transaction(db,()=>{
  const s=authorize(),actor=s.c.actor,current=state(s),pending=[...current.indexed.values()].filter(record=>record.priority.stale)
  if(requestSignal.aborted)fail('INVALID_STATE')
  if(db.prepare('SELECT 1 FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor.id,command,'*',key))return result('current',current)
  if(!pending.length)return result('current',current)
  const now=Date.now(),gate=db.prepare('SELECT lease_until,retry_at FROM personal_priority_refreshes WHERE owner_id=?').get(actor.id)
  if(gate&&Math.max(Number(gate.lease_until),Number(gate.retry_at))>now)return result('busy',current)
  if(Number(db.prepare('SELECT count(*) n FROM personal_priority_refreshes WHERE lease_until>?').get(now)?.n)>=activeLimit)return result('busy',current)
  const selected=pending.slice(0,priorityAIBatchLimit),snapshot=preparePriorityAI(db,actor,s.config,selected.map(record=>record.item),current.feedback)
  const lease=randomUUID()
  db.prepare(`INSERT INTO personal_priority_refreshes VALUES (?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET
   lease_id=excluded.lease_id,lease_until=excluded.lease_until,retry_at=excluded.retry_at`).run(actor.id,lease,now+leaseDuration,now+retryInterval)
  return {actorId:actor.id,lease,snapshot,selected}
 })
 if('data' in job)return {data:job.data!}
 try{
  const suggested=await suggestPriorities(job.snapshot,requestSignal,model)
  return transaction(db,()=>{
   const s=authorize(),current=state(s)
   if(s.c.actor.id!==job.actorId)fail('FORBIDDEN')
   if(requestSignal.aborted)fail('INVALID_STATE')
   const active=db.prepare('SELECT lease_id,lease_until FROM personal_priority_refreshes WHERE owner_id=?').get(job.actorId)
   if(active?.lease_id!==job.lease||Number(active.lease_until)<=Date.now())return result('busy',current)
   if(suggested.status==='unavailable')return result('unavailable',current)
   const records=job.selected.map(record=>current.indexed.get(record.item.cardId))
   if(records.some((record,index)=>!record||record.fingerprint!==job.selected[index]!.fingerprint||record.priority.version!==job.selected[index]!.priority.version))return result('busy',current)
   const fresh=preparePriorityAI(db,s.c.actor,s.config,records.map(record=>record!.item),current.feedback)
   if(fresh.fingerprint!==job.snapshot.fingerprint)return result('busy',current)
   for(const suggestion of suggested.suggestions){
    const record=current.indexed.get(suggestion.cardId)!
    db.prepare(`INSERT INTO personal_task_priorities(owner_id,card_id,ai_quadrant,ai_minutes,ai_reason,ai_fingerprint,ai_at,version) VALUES (?,?,?,?,?,?,?,1)
    ON CONFLICT(owner_id,card_id) DO UPDATE SET ai_quadrant=excluded.ai_quadrant,ai_minutes=excluded.ai_minutes,
    ai_reason=excluded.ai_reason,ai_fingerprint=excluded.ai_fingerprint,ai_at=excluded.ai_at,version=version+1`)
     .run(job.actorId,suggestion.cardId,suggestion.quadrant,suggestion.estimatedMinutes,suggestion.reason,record.fingerprint,Date.now())
   }
   db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)').run(job.actorId,command,'*',key,hash('{}'),'{}',200,new Date().toISOString())
   return result('updated',state(s))
  })
 }finally{db.prepare('UPDATE personal_priority_refreshes SET lease_until=0 WHERE owner_id=? AND lease_id=?').run(job.actorId,job.lease)}
}
