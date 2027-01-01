import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import type { PersonalAssistantProjectInput, AssistantPagePromptContext, WorkbenchJob } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { ApiError, fail } from './errors.js'
import { ResearchLibraryService } from './research-library.js'
import { sendProjectDecision } from './assistant-project-actions.js'
import { workbenchRequestedMaterials, workbenchRequiresGroupTemplate } from './assistant-workbench-intent.js'
import { assistantExecutionAwaitingApproval } from './assistant-workbench-authority.js'
import { publishedLearnedProvenance, recordedLearnedSkillUses, workbenchLearnedSkillsCurrent } from './learned-skill-context.js'

type Row = Record<string, SQLOutputValue>
type WorkbenchRun = Pick<WorkbenchJob,'requestId'|'sourceFiles'|'failure'> & {authorityMessageIds:string[];resultMessageId?:string;requiredSourceUnresolved?:boolean;boundAgentId?:string}
type ProjectDocument = PersonalAssistantProjectInput & {workbenchRun?:WorkbenchRun}

const decode = <T>(value:unknown):T => JSON.parse(String(value)) as T

export function initializeAssistantWorkbench(s:ChatService, input:PersonalAssistantProjectInput, ownerText:string, authorityMessageIds:string[], source:{coordinator:string;reference?:AssistantPagePromptContext['reference'];chatAttachment?:string;semanticRoute?:import('./owner-semantic-route.js').OwnerSemanticRoute}):ProjectDocument {
 if(!input.workbench)return input
 const workbenchRun:WorkbenchRun={requestId:randomUUID(),authorityMessageIds}
 // Resolve a selected authorized file, or a unique exact basename among this
 // owner's active assistant bindings. Never interpret input paths or excerpts.
 const {coordinator,reference,chatAttachment,semanticRoute}=source
 const material=semanticRoute?{groupTemplate:workbenchRequiresGroupTemplate(ownerText,semanticRoute),includesInputPath:/(?:[a-z]:[\\/]|\\\\)[^\s]/iu.test(ownerText),
  selectedFiles:semanticRoute.needsMultipleSources?'multiple':semanticRoute.sourceName||['attachment','prior_reply'].includes(semanticRoute.fileSource??'')?'one':undefined,
  namedFiles:semanticRoute.sourceName?[semanticRoute.sourceName]:undefined}:workbenchRequestedMaterials(ownerText)
 const hasChatAttachment=Boolean(chatAttachment||input.sourceFileMessageIds.length)
 const requiresSource=Boolean(material.selectedFiles||material.groupTemplate||material.includesInputPath||hasChatAttachment)
 if(!material.groupTemplate&&!material.includesInputPath&&material.selectedFiles==='one'&&!hasChatAttachment){
  const library=new ResearchLibraryService(s.db,s.c.actor,s.config.blobRoot),filename=material.namedFiles?.[0]
  if(reference?.kind==='research_file'){
   const {metadata}=library.pageSource(reference.id,reference.version!)
   const normalized=(name:string)=>name.normalize('NFC').toLowerCase()
   if(!filename||normalized(filename)===normalized(metadata.filename)){
    workbenchRun.sourceFiles=[{id:reference.id,version:metadata.version,sha256:metadata.sha256}]
   }
  }else if(!reference&&filename){
   const file=library.namedAgentOriginal(coordinator,filename)
   if(file){workbenchRun.sourceFiles=[file];workbenchRun.boundAgentId=coordinator}
  }
  try{for(const file of workbenchRun.sourceFiles??[])library.content(file.id,file.version)}catch(error){
   if(!(error instanceof ApiError))throw error
   delete workbenchRun.sourceFiles;delete workbenchRun.boundAgentId
  }
 }
 if(!workbenchRun.sourceFiles&&requiresSource){
  workbenchRun.failure='missing_input'
  workbenchRun.requiredSourceUnresolved=true
 }
 return {...input,workbench:{format:input.workbench.format,instructions:ownerText.trim().slice(0,8000),acceptanceCriteria:`交付一个可打开的 .${input.workbench.format} 文件，满足本人本次明确要求。`},workbenchRun}
}

function storedWorkbench(s:ChatService,taskId:string) {
 const row=s.db.prepare(`SELECT p.*,w.status work_status FROM assistant_projects p JOIN personal_work_tasks w ON w.id=p.work_task_id
  WHERE p.work_task_id=? AND json_type(p.document,'$.workbenchRun')='object'`).get(taskId)
 if(!row)return null
 const doc=decode<ProjectDocument>(row.document)
 if(!doc.workbench||!doc.workbenchRun)fail('INVALID_STATE')
 return {row,doc,run:doc.workbenchRun,definition:doc.workbench}
}

function checkSourceAuthority(s:ChatService,row:Row,doc:ProjectDocument) {
 const id=String(row.conversation_id),group=s.conversation(id,false)
 const source=s.projectedMessage(String(row.source_message_id))
 if(group.kind!=='personal'||group.ownerMemberId!==s.c.actor.id||source.conversationId!==id||source.origin!=='human'||source.senderContactId!==s.human().id||isMessageRetracted(s,source.id))fail('FORBIDDEN')
 for(const messageId of new Set([...doc.sourceMessageIds,...doc.sourceFileMessageIds,...doc.workbenchRun?.authorityMessageIds??[]])){
  if(s.projectedMessage(messageId).conversationId!==id||isMessageRetracted(s,messageId))fail('FORBIDDEN')
 }
 const library=new ResearchLibraryService(s.db,s.c.actor),agentId=doc.workbenchRun?.boundAgentId
 const bound=agentId?library.bindings(agentId).collectionIds:undefined
 for(const file of doc.workbenchRun?.sourceFiles??[]){
  const {row,metadata}=library.pageSource(file.id,file.version)
  if(metadata.sha256!==file.sha256||bound&&!bound.includes(String(row.collection_id)))fail('FORBIDDEN')
 }
}

export function assistantWorkbenchJob(s:ChatService,taskId:string):WorkbenchJob|undefined {
 const stored=storedWorkbench(s,taskId)
 if(!stored||stored.row.owner_id!==s.c.actor.id)return undefined
 const {row,doc,run,definition}=stored
 let status:WorkbenchJob['status']='pending_device',failure=run.failure
 if(row.work_status==='completed')status='completed'
 else if(row.work_status==='cancelled')status='cancelled'
 else if(row.status==='cancelled'){
  status='blocked';failure='authority_changed'
 }else{
  try{
   checkSourceAuthority(s,row,doc)
   const available=run.resultMessageId
    ? publishedLearnedProvenance(s.db,s.c.actor.id,recordedLearnedSkillUses(s.db,run.resultMessageId))
    : workbenchLearnedSkillsCurrent(s.db,s.c.actor.id,run.requestId)
   if(!available)fail('FORBIDDEN')
  }catch{status='blocked';failure='authority_changed'}
  if(failure)status='blocked'
  else if(run.resultMessageId)status='awaiting_review'
  else{
   const execution=s.db.prepare("SELECT phase FROM work_executions WHERE kind='personal' AND task_id=? AND actor_id=? AND request_id=?").get(taskId,s.c.actor.id,run.requestId)
   if(execution?.phase==='failed'||execution?.phase==='stopped'){
    status='blocked';failure=execution.phase==='failed'?'execution_failed':'execution_stopped'
   }else if(['claimed','running','uncertain'].includes(String(execution?.phase)))status='running'
  }
 }
 // Revoked inputs must never cross the tenant or material boundary again.
 return failure==='authority_changed'
  ? {requestId:run.requestId,status,format:definition.format,instructions:'原始授权或资料已撤回。',acceptanceCriteria:'需重新授权。',failure}
  : {...definition,requestId:run.requestId,status,...(run.sourceFiles?{sourceFiles:run.sourceFiles}:{}),...(failure?{failure}:{}),
    ...(s.c.taskExecutionV1&&status==='pending_device'&&assistantExecutionAwaitingApproval(s,taskId)?{authorizationRequired:true as const}:{})}
}

export function assistantWorkbenchJobs(s:ChatService) {
 const rows=s.db.prepare(`SELECT p.work_task_id FROM assistant_projects p JOIN personal_work_tasks w ON w.id=p.work_task_id
  WHERE p.owner_id=? AND p.status IN ('active','blocked','awaiting_review') AND w.status='active'
  AND json_type(p.document,'$.workbenchRun')='object' ORDER BY p.updated_at,p.id LIMIT 50`).all(s.c.actor.id)
 return rows.flatMap(row=>{
  const taskId=String(row.work_task_id), job=assistantWorkbenchJob(s,taskId)
  return job&&!assistantExecutionAwaitingApproval(s,taskId)&&['pending_device','running'].includes(job.status)?[{taskId,requestId:job.requestId}]:[]
 })
}

export function authorizeAssistantWorkbenchExecution(s:ChatService,taskId:string,requestId:string) {
 if(!storedWorkbench(s,taskId))return
 if(assistantExecutionAwaitingApproval(s,taskId))fail('FORBIDDEN')
 const job=assistantWorkbenchJob(s,taskId)
 if(!job||job.requestId!==requestId)fail('FORBIDDEN')
 if(job.status!=='pending_device'&&job.status!=='running')fail('INVALID_STATE')
 return job
}

function finishedWorkbench(s:ChatService,taskId:string,requestId:string) {
 const stored=storedWorkbench(s,taskId)
 if(!stored||stored.row.owner_id!==s.c.actor.id||stored.run.requestId!==requestId)fail('FORBIDDEN')
 authorizeAssistantWorkbenchExecution(s,taskId,requestId)
 const finished=s.db.prepare("SELECT 1 FROM work_executions WHERE kind='personal' AND task_id=? AND actor_id=? AND request_id=? AND phase='finished'").get(taskId,s.c.actor.id,requestId)
 if(!finished)fail('INVALID_STATE')
 return stored
}

function saveWorkbench(s:ChatService,row:Row,doc:ProjectDocument,at:string,activate=false) {
 s.db.prepare(`UPDATE assistant_projects SET document=?,next_at=?,updated_at=?,version=version+1${activate?",status='active'":''} WHERE id=?`).run(JSON.stringify(doc),at,at,row.id!)
}

export function recordAssistantWorkbenchResult(s:ChatService,taskId:string,requestId:string) {
 const {row,doc,run,definition}=finishedWorkbench(s,taskId,requestId)
 const messageId=sendProjectDecision(s,{
  id:String(row.id),title:doc.title,goal:doc.goal,conversationId:String(row.conversation_id),sourceMessageId:String(row.source_message_id),dueAt:row.due_at?String(row.due_at):null,
 },{key:`ready:workbench:${requestId}`,text:`「${doc.title}」的 ${definition.format.toUpperCase()} 做好了。文件已放到这项任务里，可以打开查看。`})
 run.resultMessageId=messageId
 saveWorkbench(s,row,doc,new Date(s.clock()).toISOString())
 return messageId
}

export function recordManualWorkbenchResult(s:ChatService,taskId:string,messageId:string) {
 const stored=storedWorkbench(s,taskId),job=assistantWorkbenchJob(s,taskId)
 if(!stored||!job||job.failure==='authority_changed'||!['pending_device','blocked'].includes(job.status))fail('INVALID_STATE')
 const {row,doc,run}=stored
 delete run.failure
 run.resultMessageId=messageId
 saveWorkbench(s,row,doc,new Date(s.clock()).toISOString())
}

export function blockAssistantWorkbenchJob(s:ChatService,taskId:string,requestId:string,reason:'missing_output'|'invalid_output') {
 const {row,doc,run}=finishedWorkbench(s,taskId,requestId)
 run.failure=reason
 saveWorkbench(s,row,doc,new Date(s.clock()).toISOString())
 return assistantWorkbenchJob(s,taskId)!
}

export function reviseAssistantWorkbench(s:ChatService,row:Row,messageId:string,comment:string,at:string) {
 const doc=decode<ProjectDocument>(row.document)
 if(!doc.workbench||!doc.workbenchRun)return false
 const {sourceFiles,authorityMessageIds,requiredSourceUnresolved,boundAgentId}=doc.workbenchRun
 doc.workbenchRun={requestId:randomUUID(),authorityMessageIds:[...new Set([...authorityMessageIds,messageId])],...(sourceFiles?{sourceFiles}:{}),...(boundAgentId?{boundAgentId}:{}),...(requiredSourceUnresolved?{requiredSourceUnresolved,failure:'missing_input' as const}:{})}
 const revision=`\n本次本人验收修改意见：${comment}`.slice(0,4000)
 doc.workbench.instructions=doc.workbench.instructions.split('\n本次本人验收修改意见：',1)[0]!.slice(0,8000-revision.length)+revision
 doc.sourceMessageIds=[...new Set([...doc.sourceMessageIds,messageId])].slice(-20)
 saveWorkbench(s,row,doc,at,true)
 return true
}
