import { randomUUID } from 'node:crypto'
import { FrozenOutcomeMaterialKind, TeamWorkItem, WorkExecution, outcomeFollowUpMaterials, type ExecutionScope, type RequestFor, type WorkbenchJob, type teamWorkRoutes } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { personalWork } from './workspace.js'
import { isMessageRetracted, linkMessageReply } from './chat-message-actions.js'
import { hash } from './auth.js'
import { fail } from './errors.js'
import { authorizeAssistantWorkbenchExecution } from './assistant-workbench.js'
import { authorizeAutomaticEditExecution, notifyAutomaticEditFailure } from './assistant-automatic-edit.js'
import { ResearchLibraryService } from './research-library.js'
import { runTaskWorkingFiles } from './task-working-files.js'
import { OutcomeArchive } from './outcome-archive.js'

type Command = keyof typeof teamWorkRoutes
type TeamRow = {id:string;conversation_id:string;source_message_id:string;task_id:string;agent_id:string;owner_id:string;document:string}
const decode = (v:unknown) => JSON.parse(String(v))
const active = (phase:string) => ['claimed','running','uncertain','pause_requested','paused','waiting_input','stop_requested'].includes(phase)
const defaultLeaseMs = 3 * 60_000
const managedWordLeaseMs = 12 * 60_000
const labels:Record<string,string> = {awaiting_acceptance:'待负责人承接',ready:'已承接，等待设备开始',in_progress:'任务进行中',in_review:'成果已提交，待验收',completed:'成果已验收',cancelled:'任务已取消',claimed:'设备已领取',running:'本机正在执行',uncertain:'设备中断，结果待核对',finished:'本轮结束，待核对并提交成果',failed:'本轮失败，待处理',stopped:'本轮已停止',pause_requested:'等待设备确认暂停',paused:'本轮已暂停',waiting_input:'等待执行人回答',stop_requested:'等待设备确认停止',revoked:'授权已撤销，等待设备核对',unavailable:'群成员或来源权限已变化'}

function saveExecution(s:ChatService,value:WorkExecution) {
  s.db.prepare('UPDATE work_executions SET device_id=?,phase=?,document=? WHERE id=?')
    .run(value.deviceId,value.phase,JSON.stringify(value),value.id)
  return value
}

function projectExecution(s:ChatService,value:WorkExecution|null,group=false):WorkExecution|null {
  if (!value) return null
  if (s.c.taskExecutionV1 && !group && value.actorId===s.c.actor.id) return value
  const {id,requestId,deviceId,actorId,phase,startedAt,heartbeatAt,deadlineAt,rounds,maxRounds}=value
  const projectedPhase=s.c.taskExecutionV1 ? phase : ['claimed','running','uncertain','finished','failed','stopped'].includes(phase) ? phase : 'uncertain'
  return {id,requestId,deviceId,actorId,phase:projectedPhase,startedAt,heartbeatAt,deadlineAt,rounds,maxRounds}
}

type WorkExecutionResponse = { data: WorkExecution | { execution: WorkExecution | null } }
export function frozenOutcomeExecutionProjection(s: ChatService, name: Command, result: unknown) {
  const body = result as WorkExecutionResponse
  const execution = name === 'workExecution' ? (body.data as { execution: WorkExecution | null }).execution : body.data as WorkExecution
  if (!execution?.scope?.materials.some(item => FrozenOutcomeMaterialKind.safeParse(item.kind).success)) return result
  const projected = projectExecution(s, execution, true)
  return { data: name === 'workExecution' ? { ...body.data, execution: projected } : projected }
}

function lastExecution(s:ChatService,kind:string,id:string,persist=true):WorkExecution|null {
  const row=s.db.prepare('SELECT document FROM work_executions WHERE kind=? AND task_id=? ORDER BY rowid DESC LIMIT 1').get(kind,id)
  if(!row)return null
  const value=WorkExecution.parse(decode(row.document)),now=s.clock()
  if(['claimed','running'].includes(value.phase)&&(now-Date.parse(value.heartbeatAt)>30000||now>Date.parse(value.deadlineAt))){
    value.phase='uncertain'
    if(persist)saveExecution(s,value)
  }
  return value
}
function teamAuthority(s:ChatService,row:TeamRow) {
  const group=s.conversation(row.conversation_id,false)
  if(group.kind!=='group'||isMessageRetracted(s,row.source_message_id))fail('FORBIDDEN')
  // Task authorization belongs to the joined human owner, independently from
  // whether their personal assistant is present in this group's chat roster.
  const agent=s.contact(row.agent_id)
  if(agent.identity.kind!=='personal_agent'||agent.agentRuntime||agent.identity.ownerMemberId!==row.owner_id)fail('FORBIDDEN')
  if(!group.members.some(m=>m.contactId===s.human(row.owner_id).id&&m.status==='joined'))fail('FORBIDDEN')
  s.c.member(row.owner_id)
  return {group,agent}
}
function teamItem(s:ChatService,row:TeamRow,notify=true):TeamWorkItem {
  const doc=decode(row.document),task=s.db.prepare('SELECT status,version FROM tasks WHERE id=?').get(row.task_id)!
  const last=lastExecution(s,'research',row.task_id)
  const execution=last?.actorId===row.owner_id ? last : null
  let status=String(task.status),canOpen=false
  try {s.c.taskRow(row.task_id);canOpen=true}catch{/* Group membership is not task access. */}
  try {teamAuthority(s,row)}catch{status='unavailable'}
  if(!['unavailable','in_review','completed','cancelled','awaiting_acceptance','changes_requested'].includes(status)&&execution)status=execution.phase
  const deviceOnline=!!s.db.prepare('SELECT 1 FROM work_devices WHERE actor_id=? AND seen_at>?').get(row.owner_id,new Date(s.clock()-45000).toISOString())
  if(notify&&doc.notified!==status){
    const message=s.message(row.conversation_id,{senderContactId:null,origin:'service',text:`${doc.agentName}（${doc.ownerName}的助手） · ${doc.title}：${labels[status]||status}。`,mentions:[],resources:status==='unavailable'?[]:[{kind:'task',ref:{id:row.task_id,version:Number(task.version)}}],actionIds:[],turnId:null})
    if(!isMessageRetracted(s,row.source_message_id))linkMessageReply(s,message.id,row.source_message_id)
    doc.notified=status;s.db.prepare('UPDATE team_work SET document=? WHERE id=?').run(JSON.stringify(doc),row.id)
  }
  return TeamWorkItem.parse({id:row.id,conversationId:row.conversation_id,sourceMessageId:row.source_message_id,taskId:row.task_id,title:doc.title,agentContactId:row.agent_id,agentName:doc.agentName,ownerId:row.owner_id,ownerName:doc.ownerName,status:s.c.taskExecutionV1?status:projectExecution(s,execution,true)?.phase==='uncertain'&&status===execution?.phase?'uncertain':status,deviceOnline,canOpen,execution:projectExecution(s,execution,true)})
}
function authorizeTask(s:ChatService,kind:string,id:string,write=false) {
  let team=kind==='research'?s.db.prepare('SELECT * FROM team_work WHERE task_id=?').get(id) as TeamRow|undefined:undefined
  if(kind==='research'){
    if(write){
      const task=s.c.task(id)
      if(s.c.taskExecutionV1?!s.c.canUseWorkbench(task):!s.c.actions(task).allowedActions.some(action=>action==='submit'||action==='complete'))
        fail('FORBIDDEN')
    }
    else if(s.c.access(id)!=='full')fail('NOT_FOUND')
    // A confirmed handoff grants task authority independently of the original
    // group assistant. Its former owner's assistant and conversation stay out.
    if(team&&s.c.taskExecutionV1&&team.owner_id!==s.c.actor.id&&s.c.teamCoordination.isLead(s.c.task(id)))team=undefined
  }else{
    const task=personalWork(s,id)
    if(task.summaryOnly||write&&!task.allowedActions.some(a=>a==='run'||a==='submit')&&task.workbenchJob?.status!=='running'&&
      !(task.workbenchJob?.status==='pending_device'&&(task.workbenchJob.format==='html'||task.workbenchJob.delegation)))fail('FORBIDDEN')
  }
  if(team){teamAuthority(s,team);if(write&&team.owner_id!==s.c.actor.id)fail('FORBIDDEN')}
  return team
}

function authorizeExecution(s:ChatService,kind:string,id:string,requestId:string,deviceId:string,scope?:ExecutionScope,bind=false) {
  const team=authorizeTask(s,kind,id,true)
  const frozenMaterials=scope?.materials.filter(item=>FrozenOutcomeMaterialKind.safeParse(item.kind).success)??[]
  let workbenchJob:WorkbenchJob|undefined
  if(kind==='personal'){
    const task=personalWork(s,id)
    if(task.outcomeFollowUp){
      const source=new OutcomeArchive(s).followUpSource(id)?.source
      if(!scope||!source||source.unavailableExperiments)fail('FORBIDDEN')
      const expected=outcomeFollowUpMaterials(source)
      if(frozenMaterials.length!==expected.length||!expected.every(ref=>frozenMaterials.some(item=>
          item.kind===ref.kind&&item.id===ref.id&&item.version===ref.version)))fail('FORBIDDEN')
    }else if(frozenMaterials.length)fail('FORBIDDEN')
    const saved=s.db.prepare("SELECT json_extract(document,'$.firstExecution') AS execution FROM personal_work_tasks WHERE id=?").get(id)?.execution
    const first=saved?decode(saved) as {requestId:string;taskVersion:number}:undefined
    if(first?.requestId===requestId){
      s.c.checkVersion(task.version,first.taskVersion)
      if(!scope||scope.taskVersion!==first.taskVersion||scope.goal!==task.goal||scope.materials.length)
        fail('FORBIDDEN')
    }
    const assistantJob=authorizeAssistantWorkbenchExecution(s,id,requestId)
    workbenchJob=authorizeAutomaticEditExecution(s,id,requestId,deviceId)??assistantJob
  }else{
    if(frozenMaterials.length)fail('FORBIDDEN')
    const task=s.c.task(id)
    s.c.coordination.runnable(task,bind)
  }
  if(scope){
    const task=kind==='research'?s.c.task(id):personalWork(s,id)
    s.c.checkVersion(task.version,scope.taskVersion)
    const library=new ResearchLibraryService(s.db,s.c.actor)
    for(const material of scope.materials){
      if(material.kind==='artifact'){
        const {model}=s.c.coordination.artifact(material.id)
        if(kind!=='research'||model.taskId!==id)fail('FORBIDDEN')
        if(model.version!==material.version)fail('VERSION_CONFLICT')
      }else if(material.kind==='library'){
        const file=library.file(material.id)
        const collection=library.collection(String(file.collection_id))
        if(!decode(collection.task_ids).includes(id))fail('FORBIDDEN')
        if(!s.db.prepare('SELECT 1 FROM research_file_versions WHERE file_id=? AND version=?').get(material.id,material.version))fail('VERSION_CONFLICT')
      }
    }
  }
  return {team,workbenchJob}
}

function freshExpiry(s:ChatService,expiresAt:string|undefined) {
  if(expiresAt!==undefined&&Date.parse(expiresAt)<=s.clock())fail('VALIDATION_ERROR')
}

function leaseDeadline(s:ChatService,expiresAt?:string,duration=defaultLeaseMs) {
  return new Date(Math.min(s.clock()+duration,expiresAt ? Date.parse(expiresAt) : Infinity)).toISOString()
}

function checkExpiration(s:ChatService,value:WorkExecution) {
  if(value.revokedAt || value.expiresAt && Date.parse(value.expiresAt)<=s.clock())fail('FORBIDDEN')
}

function publishExecution(s:ChatService,id:string){
  const team=s.db.prepare('SELECT * FROM team_work WHERE task_id=?').get(id) as TeamRow|undefined
  if(team){try{s.conversation(team.conversation_id,false);teamItem(s,team)}catch{/* The group may no longer be accessible. */}}
}

export function readWorkbenchExecution(s:ChatService,kind:'research'|'personal',id:string){
  try { authorizeTask(s,kind,id) } catch { return null }
  return lastExecution(s,kind,id,false)
}

export function runTeamWork(s:ChatService,name:Command,input:RequestFor<Command>):unknown {
  const req=input as any,actor=s.c.actor.id,now=new Date(s.clock()).toISOString()
  if(name==='taskWorkingFiles'||name==='taskWorkingFileContent'||name==='saveTaskWorkingFile')
    return runTaskWorkingFiles(s,name,req)
  if(name==='workDevice'){
    // A heartbeat conveys presence only. It grants no file or task authority.
    s.db.prepare('DELETE FROM work_devices WHERE seen_at<?').run(new Date(s.clock()-86400000).toISOString())
    s.db.prepare('INSERT INTO work_devices VALUES(?,?,?) ON CONFLICT(actor_id,device_id) DO UPDATE SET seen_at=excluded.seen_at').run(actor,req.body.deviceId,now)
    return {data:{seenAt:now}}
  }
  const {id,kind}=req.params
  if(name==='teamWork'||name==='createTeamWork'){
    const group=s.conversation(id,false);if(group.kind!=='group')fail('FORBIDDEN')
    if(name==='teamWork')return {data:s.db.prepare('SELECT * FROM team_work WHERE conversation_id=? ORDER BY rowid DESC LIMIT 100').all(id).map(row=>teamItem(s,row as TeamRow))}
    const b=req.body as RequestFor<'createTeamWork'>['body'],source=s.projectedMessage(b.sourceMessageId)
    if(source.conversationId!==id||source.origin==='service'||isMessageRetracted(s,source.id))fail('FORBIDDEN')
    const resource=id,key=req.headers['Idempotency-Key'],digest=hash(JSON.stringify(b))
    const cached=s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor,name,resource,key)
    if(cached){if(cached.request_hash!==digest)fail('IDEMPOTENCY_CONFLICT');return {data:decode(cached.response_json).ids.map((id:string)=>teamItem(s,s.db.prepare('SELECT * FROM team_work WHERE id=?').get(id) as TeamRow))}}
    s.c.checkVersion(group.version,b.expectedConversationVersion)
    if(new Set(b.assignments.map(a=>a.agentContactId)).size!==b.assignments.length)fail('VALIDATION_ERROR')
    if(Number(s.db.prepare('SELECT count(*) n FROM team_work WHERE conversation_id=?').get(id)!.n)+b.assignments.length>100)fail('RATE_LIMITED')
    const assignments=b.assignments.map(a=>{
      const agent=s.contact(a.agentContactId)
      if(agent.identity.kind!=='personal_agent'||agent.agentRuntime)fail('FORBIDDEN')
      const ownerId=agent.identity.ownerMemberId,owner=s.c.member(ownerId)
      if(!group.members.some(m=>m.contactId===s.human(ownerId).id&&m.status==='joined'))fail('FORBIDDEN')
      if(s.db.prepare('SELECT 1 FROM team_work WHERE conversation_id=? AND source_message_id=? AND agent_id=?').get(id,source.id,agent.id))fail('ALREADY_CLAIMED')
      return {...a,ownerId,ownerName:owner.displayName,agentName:agent.displayName}
    })
    const schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
    const plan=(s.c.handlers.createPlan({body:{labId:s.c.labId,goal:'群内文献整理协作',unresolvedQuestions:[],proposedItems:assignments.map((a,i)=>({id:'item_'+i,title:a.title,goal:a.goal,deliverable:'可核对来源的文献整理成果',acceptanceCriteria:'列明原始来源、证据及未核实事项，由发起人审阅后验收。',allocation:a.ownerId===actor?{kind:'self' as const}:{kind:'invitation' as const,memberId:a.ownerId},dependencies:[],schedule,inputArtifactIds:[],budget:null}))},params:{},query:{},headers:{}}) as any).data
    const taskIds=(s.c.handlers.confirmPlan({params:{id:plan.id},query:{},headers:{},body:{expectedVersion:plan.version}}) as any).data.taskIds as string[]
    const raw=s.rawConversation(id);raw.taskIds=[...raw.taskIds,...taskIds];if(raw.taskIds.length>100)fail('RATE_LIMITED');raw.version++;s.saveConversation(raw)
    const rows=assignments.map((a,i)=>{
      const row:TeamRow={id:randomUUID(),conversation_id:id,source_message_id:source.id,task_id:taskIds[i]!,agent_id:a.agentContactId,owner_id:a.ownerId,document:JSON.stringify({title:a.title,agentName:a.agentName,ownerName:a.ownerName})}
      s.db.prepare('INSERT INTO team_work VALUES(?,?,?,?,?,?,?)').run(row.id,id,source.id,row.task_id,row.agent_id,row.owner_id,row.document);return row
    })
    s.db.prepare('INSERT INTO idempotency_results(actor_id,command,resource_id,key,request_hash,response_json,http_status,created_at) VALUES(?,?,?,?,?,?,?,?)').run(actor,name,resource,key,digest,JSON.stringify({ids:rows.map(r=>r.id)}),200,now)
    return {data:rows.map(r=>teamItem(s,r))}
  }
  if(name==='reportWorkExecution'){
    const b=req.body as RequestFor<'reportWorkExecution'>['body']
    const row=s.db.prepare('SELECT document FROM work_executions WHERE id=? AND kind=? AND task_id=? AND actor_id=? AND device_id=? AND request_id=?').get(b.executionId,kind,id,actor,b.deviceId,b.requestId)
    if(!row)fail('NOT_FOUND')
    const value=WorkExecution.parse(decode(row.document))
    if (value.turnId!==b.turnId) fail('VERSION_CONFLICT')
    const stopped = b.phase==='stopped'
    const live = b.phase==='running'
    const hold = value.phase==='paused' || value.phase==='waiting_input'
    const closing = value.phase==='stop_requested' || value.phase==='revoked'
    const frozen=value.scope?.materials.some(item=>FrozenOutcomeMaterialKind.safeParse(item.kind).success)
    if(value.phase===b.phase&&!live&&b.phase!=='claimed'&&!value.revokedAt&&(!frozen||stopped))return {data:projectExecution(s,value)}
    // An old device may acknowledge stopping its own turn after revocation.
    if(!stopped&&b.phase!=='uncertain'){
      if(closing || value.revokedAt)fail('FORBIDDEN')
      authorizeExecution(s,kind,id,b.requestId,b.deviceId,value.scope)
      checkExpiration(s,value)
    }
    if(b.phase==='claimed'){
      if(!value.scope||!['claimed','running','uncertain'].includes(value.phase)||s.clock()>Date.parse(value.deadlineAt))fail('INVALID_STATE')
      return {data:projectExecution(s,value)}
    }
    if(value.scope&&b.phase==='uncertain'&&(closing||hold||value.phase==='pause_requested'))return {data:projectExecution(s,value)}
    if(value.phase===b.phase&&!live)return {data:projectExecution(s,value,true)}
    if(!active(value.phase)&&!(value.phase==='revoked'&&stopped))fail('INVALID_STATE')
    if((closing||hold)&&!stopped)fail('INVALID_STATE')
    if(value.phase==='pause_requested'&&b.phase!=='paused'&&!stopped)fail('INVALID_STATE')
    if(b.phase==='paused'&&(value.phase!=='pause_requested'||!value.scope))fail('INVALID_STATE')
    if(b.phase==='waiting_input'&&(!value.scope||!b.checkpoint?.question))fail('VALIDATION_ERROR')
    if(b.checkpoint?.portable&&value.scope?.materials.length)fail('VALIDATION_ERROR')
    if(live){
      if(s.clock()>Date.parse(value.deadlineAt))fail('INVALID_STATE')
      if(value.scope)value.deadlineAt=leaseDeadline(s,value.expiresAt)
    }
    if(value.revision!==undefined && value.phase!==b.phase) value.revision++
    value.phase=b.phase;value.heartbeatAt=now
    if(b.phase==='waiting_input'||b.phase==='paused')value.checkpoint=b.checkpoint
    if(b.phase==='failed'&&value.scope)value.retryable=b.retryable===true&&(value.retries??0)<2
    if(stopped)delete value.continuation
    saveExecution(s,value)
    if(kind==='personal'&&(b.phase==='failed'||b.phase==='stopped'))s.db.prepare("UPDATE assistant_projects SET next_at=? WHERE work_task_id=? AND owner_id=? AND json_extract(document,'$.workbenchRun.requestId')=? AND status IN ('active','blocked')").run(now,id,actor,b.requestId)
    if(kind==='personal'&&(b.phase==='failed'||b.phase==='stopped'))notifyAutomaticEditFailure(s,id,b.requestId)
    publishExecution(s,id)
    return {data:projectExecution(s,value)}
  }
  if(name==='workExecution'){
    const team=authorizeTask(s,kind,id)
    return {data:{execution:projectExecution(s,lastExecution(s,kind,id)),team:team?teamItem(s,team):null}}
  }
  if(name==='verifyExecutionOutput'){
    const b=req.body as RequestFor<'verifyExecutionOutput'>['body']
    const row=s.db.prepare('SELECT document FROM work_executions WHERE kind=? AND task_id=? AND request_id=? AND actor_id=? AND device_id=?')
      .get(kind,id,b.requestId,actor,b.deviceId)
    if(!row)fail('NOT_FOUND')
    const value=WorkExecution.parse(decode(row.document))
    if(!value.scope||!['finished','failed','stopped'].includes(value.phase))fail('INVALID_STATE')
    checkExpiration(s,value)
    authorizeExecution(s,kind,id,b.requestId,b.deviceId,value.scope)
    return {data:{allowed:true}}
  }
  if(name==='controlWorkExecution'){
    if(!s.c.taskExecutionV1)fail('NOT_IMPLEMENTED')
    const b=req.body as RequestFor<'controlWorkExecution'>['body']
    const value=lastExecution(s,kind,id)
    authorizeTask(s,kind,id)
    if(!value||value.id!==b.executionId||value.actorId!==actor||!value.scope)fail('NOT_FOUND')
    if(value.revision!==b.revision)fail('VERSION_CONFLICT')
    if(value.revokedAt)fail('FORBIDDEN')
    switch(b.action){
      case 'pause':
        if(!['claimed','running','uncertain'].includes(value.phase))fail('INVALID_STATE')
        value.phase='pause_requested'
        break
      case 'stop':
      case 'revoke': {
        if(b.action==='revoke'&&['finished','stopped'].includes(value.phase)){value.revokedAt=now;break}
        if(!active(value.phase)&&value.phase!=='failed')fail('INVALID_STATE')
        const quiescent=['paused','waiting_input','failed'].includes(value.phase)
        value.phase=quiescent?'stopped':b.action==='revoke'?'revoked':'stop_requested'
        if(b.action==='revoke')value.revokedAt=now
        delete value.continuation
        break
      }
      case 'renew':
        if(!active(value.phase)||value.phase==='stop_requested'||!b.expiresAt)fail('INVALID_STATE')
        authorizeExecution(s,kind,id,value.requestId,value.deviceId,value.scope)
        freshExpiry(s,b.expiresAt)
        if(value.expiresAt&&Date.parse(b.expiresAt)<=Date.parse(value.expiresAt))fail('VALIDATION_ERROR')
        value.expiresAt=b.expiresAt
        value.deadlineAt=leaseDeadline(s,b.expiresAt)
        break
      case 'resume':
      case 'answer':
      case 'retry': {
        if(!b.deviceId)fail('VALIDATION_ERROR')
        if(b.action==='resume'&&value.phase!=='paused'||
            b.action==='answer'&&(value.phase!=='waiting_input'||!b.answer)||
            b.action==='retry'&&(value.phase!=='failed'||!value.retryable||(value.retries??0)>=2))fail('INVALID_STATE')
        if(b.deviceId!==value.deviceId&&(!['answer','resume'].includes(b.action)||!value.checkpoint?.portable))fail('FORBIDDEN')
        if(b.deviceId!==value.deviceId&&!s.db.prepare('SELECT 1 FROM work_devices WHERE actor_id=? AND device_id=? AND seen_at>?')
            .get(actor,b.deviceId,new Date(s.clock()-45000).toISOString()))fail('FORBIDDEN')
        checkExpiration(s,value)
        authorizeExecution(s,kind,id,value.requestId,b.deviceId,value.scope,true)
        value.deviceId=b.deviceId
        value.phase='claimed'
        value.turnId=randomUUID()
        value.deadlineAt=leaseDeadline(s,value.expiresAt)
        value.heartbeatAt=now
        value.continuation={action:b.action,...(b.action==='answer'&&b.answer?{answer:b.answer}:{})}
        if(b.action==='retry')value.retries=(value.retries??0)+1
        delete value.retryable
        break
      }
    }
    value.revision++
    saveExecution(s,value)
    publishExecution(s,id)
    return {data:value}
  }
  const b=req.body as RequestFor<'claimWorkExecution'>['body']
  const {team}=authorizeExecution(s,kind,id,b.requestId,b.deviceId,b.scope)
  if(b.scope&&(!s.c.taskExecutionV1||b.scope.taskVersion!==b.expectedVersion))fail('VALIDATION_ERROR')
  if(b.expiresAt&&!b.scope)fail('VALIDATION_ERROR')
  if(b.expectedVersion!==undefined){
    const version=kind==='research'?s.c.task(id).version:personalWork(s,id).version
    s.c.checkVersion(version,b.expectedVersion)
  }
  const same=s.db.prepare('SELECT document FROM work_executions WHERE kind=? AND task_id=? AND request_id=?').get(kind,id,b.requestId)
  if(same){
    const value=WorkExecution.parse(decode(same.document))
    if(value.actorId!==actor||value.deviceId!==b.deviceId)fail('FORBIDDEN')
    if(value.scope?.fingerprint!==b.scope?.fingerprint)fail('IDEMPOTENCY_CONFLICT')
    checkExpiration(s,value)
    return {data:projectExecution(s,value)}
  }
  const latest=lastExecution(s,kind,id)
  if(latest&&active(latest.phase))fail('ALREADY_CLAIMED')
  const rounds=Number(s.db.prepare('SELECT count(*) n FROM work_executions WHERE kind=? AND task_id=?').get(kind,id)!.n)+1
  if(team&&rounds>3)fail('RATE_LIMITED')
  freshExpiry(s,b.expiresAt)
  const {workbenchJob}=authorizeExecution(s,kind,id,b.requestId,b.deviceId,b.scope,true)
  // Managed Word drafts have several writing and review calls in a single turn.
  const duration=!b.scope&&workbenchJob?.format==='docx'?managedWordLeaseMs:defaultLeaseMs
  const value:WorkExecution={id:randomUUID(),requestId:b.requestId,deviceId:b.deviceId,actorId:actor,phase:'claimed',startedAt:now,heartbeatAt:now,deadlineAt:leaseDeadline(s,b.expiresAt,duration),rounds,maxRounds:team?3:100,
    ...(b.scope?{scope:b.scope,...(b.expiresAt?{expiresAt:b.expiresAt}:{}),revision:1,turnId:b.requestId,retries:0}:{})}
  if(rounds>100)fail('RATE_LIMITED')
  s.db.prepare('INSERT INTO work_executions VALUES(?,?,?,?,?,?,?,?)').run(value.id,kind,id,b.requestId,actor,b.deviceId,value.phase,JSON.stringify(value))
  if(team)teamItem(s,team)
  return {data:projectExecution(s,value)}
}

/** Publish canonical human decisions immediately, even when nobody has the group page open. */
export function notifyTeamDecision(s:ChatService,result:unknown){
 const data=(result as {data?:{id?:string;taskId?:string}})?.data;
 const id=data?.taskId||data?.id;if(!id)return;
 const row=s.db.prepare('SELECT * FROM team_work WHERE task_id=?').get(id) as TeamRow|undefined;
 if(!row)return;
 try{s.conversation(row.conversation_id,false);}catch{return;}
 teamItem(s,row);
}
