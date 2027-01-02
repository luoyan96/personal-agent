import {randomUUID} from 'node:crypto'
import type {SQLOutputValue} from 'node:sqlite'
import {PersonalWorkTask,WorkbenchCard,CapabilityPublication,workspaceRoutes,type Conversation,type Contact,type RequestFor,type TaskHomePreferences,type WorkbenchArtifactFormat} from '@research-agent-platform/contracts'
import type {ChatService,ChatRequest,TurnInput} from './chat.js'
import {legacyChatMessage} from './chat.js'
import {instant} from './ai.js'
import {fail} from './errors.js'
import {hash} from './auth.js'
import {followup} from './personal-followups.js'
import {ResearchLibraryService} from './research-library.js'
import {learnedArtifactCurrent, publishedLearnedProvenance, readLearnedSkills, recordedLearnedSkillUses, recordLearnedSkillUses, workbenchLearnedSkillUses} from './learned-skill-context.js'
import {abortChatCall} from './continuous-chat.js'
import {assistantProjectResultText,requestAssistantProjectRevision} from './assistant-projects.js'
import {assistantWorkbenchJob,assistantWorkbenchJobs,blockAssistantWorkbenchJob,recordAssistantWorkbenchResult,recordManualWorkbenchResult} from './assistant-workbench.js'
import {assistantWorkspaceChatSource,assistantWorkspaceSetupLabel,canDeliverAssistantWorkspace,pendingAssistantWorkspaceSetups,recordAssistantWorkspaceResult,updateAssistantWorkspaceSetup,type AssistantWorkspaceSetup} from './assistant-workspace-setup.js'
import {automaticEditJob,automaticEditJobs,recordAutomaticEditOutcome,recordAutomaticEditResult} from './assistant-automatic-edit.js'
import {recordPersonalTaskChainPoint} from './task-chain.js'
import {initializePersonalPriority,readPersonalPriorities,updatePersonalPriority,readPriorityCard,taskClassificationMode} from './personal-priority.js'
import {requiresAssistantExecutionApproval} from './assistant-workbench-authority.js'
import {personalTaskTime,quotedTaskTime} from './personal-time.js'
import {priorityCalendarDay} from './priority-ai.js'
import {PersonalCollaborationPlan} from '@research-agent-platform/contracts'
import {hasLabMembership} from './lab-access.js'
import {readWorkbenchExecution} from './team-work.js'
import {revokeTaskWorkExecutions} from './work-execution-revocation.js'
import {changeProgress,createProgress,personalProgressCommands,readProgress} from './task-progress.js'

export type StoredWork={title:string;goal:string;contactIds:string[];agentContactId:string|null;sourceConversationId:string|null;sourceMessageId:string|null;messageId:string|null;turnId:string|null;resultMessageId:string|null;acceptedMessageId:string|null;personalTodo?:true;personalWorkspace?:true;expandedTeamTaskId?:string;privateCollectionIds?:string[];dueDate?:string|null;timeWindow?:PersonalWorkTask['timeWindow'];firstExecution?:PersonalWorkTask['firstExecution'];assistantExecutionPending?:true;notes?:string;planItems?:PersonalWorkTask['planItems'];references?:PersonalWorkTask['references'];resultSources?:{messageId:string;sources:NonNullable<PersonalWorkTask['result']>['sources']};resultReview?:{messageId:string;comment:string;decision?:'accept'|'request_changes'};workspaceSetup?:AssistantWorkspaceSetup}
  & { deliveryId?: string; contents?: Record<string,TaskContent> }
type ResultSources=NonNullable<PersonalWorkTask['result']>['sources']
type TaskContent={kind:'deliverable';text:string;sources:ResultSources}|{kind:'review';text:string}
const decode=(value:unknown)=>JSON.parse(String(value))
const workbenchMediaTypes:Record<WorkbenchArtifactFormat|'html',string[]>={
 pptx:['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
 docx:['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
 xlsx:['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
 pdf:['application/pdf'],tex:['application/octet-stream','application/x-tex','text/x-tex','text/plain'],html:['application/octet-stream','text/html'],
}
export const workspaceCommands=Object.keys(workspaceRoutes)
export function isSocialGroup(s:ChatService,id:string){return !!s.db.prepare('SELECT 1 FROM social_groups WHERE conversation_id=?').get(id)}
export function socialContactAllowed(s:ChatService,ownerId:string,id:string){
 const c=s.db.prepare('SELECT c.owner_id,c.kind,a.disabled FROM chat_contacts c JOIN auth_accounts a ON a.member_id=c.owner_id WHERE c.id=?').get(id)
 if(!c||c.disabled!==0||c.kind==='public_agent')return false
 if(c.owner_id===ownerId)return true
 return !!s.db.prepare(`SELECT 1 FROM chat_contact_requests r JOIN chat_contacts t ON t.id=r.target_contact_id WHERE r.status='accepted' AND ((r.requester_id=? AND r.target_contact_id=?) OR (t.kind='human' AND r.decider_id=? AND r.requester_id=? AND ?='human'))`).get(ownerId,id,ownerId,c.owner_id!,c.kind!)
}
function person(s:ChatService,id:string,status:'invited'|'accepted'|'declined'|'revoked'='accepted'){
 const c=s.contact(id);return {contactId:id,displayName:c.displayName,kind:c.identity.kind==='human'?'human' as const:'agent' as const,status}
}
function workRow(s:ChatService,id:string){const row=s.db.prepare('SELECT * FROM personal_work_tasks WHERE id=?').get(id);if(!row)fail('NOT_FOUND');return row}
function viewerStatus(s:ChatService,row:Record<string,SQLOutputValue>){
 if(row.owner_id===s.c.actor.id)return 'owner'
 if(row.status==='proposed')fail('NOT_FOUND')
 const own=s.db.prepare('SELECT p.status FROM personal_work_participants p JOIN chat_contacts c ON c.id=p.contact_id WHERE p.task_id=? AND c.kind=\'human\' AND c.owner_id=?').get(row.id!,s.c.actor.id)
 if(!own||!socialContactAllowed(s,String(row.owner_id),s.human().id))fail('NOT_FOUND')
 if(row.conversation_id&&own.status==='accepted'){
  const member=s.db.prepare('SELECT status FROM chat_members WHERE conversation_id=? AND contact_id=?').get(String(row.conversation_id),s.human().id)
  if(member&&['revoked','declined'].includes(String(member.status)))fail('NOT_FOUND')
 }
 return String(own.status)
}
export function checkWorkTurn(s:ChatService,input:TurnInput,exact:boolean){
 if(!input.workTaskId)return
 const row=workRow(s,input.workTaskId),viewer=viewerStatus(s,row)
 if(!['owner','accepted'].includes(viewer))fail('FORBIDDEN')
 if(exact){if(row.status!=='active')fail('FORBIDDEN');s.c.checkVersion(Number(row.version),input.workTaskVersion!)}
}
export function socialWorkContext(s:ChatService,conversationId:string,agentContactId:string){
 const linked=s.db.prepare('SELECT task_id FROM social_groups WHERE conversation_id=?').get(conversationId);if(!linked?.task_id)return {}
 const row=workRow(s,String(linked.task_id)),viewer=viewerStatus(s,row)
 if(!['owner','accepted'].includes(viewer)||row.status!=='active')fail('FORBIDDEN')
 if(!s.db.prepare('SELECT 1 FROM personal_work_participants WHERE task_id=? AND contact_id=?').get(row.id!,agentContactId))fail('FORBIDDEN')
 const doc=decode(row.document) as StoredWork;doc.agentContactId=agentContactId;doc.resultMessageId=null;doc.acceptedMessageId=null;save(s,row,doc)
 return {workTaskId:String(row.id),workTaskVersion:Number(row.version)+1}
}
export function recordSocialWorkTurn(s:ChatService,taskId:string,messageId:string,turnId:string){
 const row=workRow(s,taskId),doc=decode(row.document) as StoredWork
 doc.messageId=messageId;doc.turnId=turnId;save(s,row,doc,false)
}
function save(s:ChatService,row:Record<string,SQLOutputValue>,doc:StoredWork,bump=true){
 s.db.prepare('UPDATE personal_work_tasks SET document=?,status=?,conversation_id=?,version=version+?,updated_at=? WHERE id=?').run(JSON.stringify(doc),row.status!,row.conversation_id??null,bump?1:0,instant(),row.id!)
}
function addTaskContent(doc:StoredWork,content:TaskContent){
 const id=randomUUID()
 const journal=doc.contents??={}
 journal[id]=content
 return id
}
export function personalWorkContent(s:ChatService,id:string,contentId:string){
 const row=workRow(s,id)
 if(!['owner','accepted'].includes(viewerStatus(s,row)))fail('NOT_FOUND')
 const doc=decode(row.document) as StoredWork
 const item=doc.contents?.[contentId]
 if(!item)fail('NOT_FOUND')
 return {id:contentId,kind:item.kind,text:item.text}
}
function latestTurn(s:ChatService,doc:StoredWork){
 const message=doc.messageId?s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(doc.messageId):null
 const id=message?decode(message.document).turnId:doc.turnId
 const row=id?s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(id):null
 return row?s.materializedTurn(row):null
}
function checkResultSources(s:ChatService,id:string,sources:ResultSources,format?:WorkbenchArtifactFormat|'html'){
 if(format&&sources.length!==1)fail('VALIDATION_ERROR')
 const library=new ResearchLibraryService(s.db,s.c.actor)
 for(const source of sources){
  const match=/^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/.exec(source.locator)
  if(!match)fail('VALIDATION_ERROR')
  if(!learnedArtifactCurrent(s.db,s.c.actor.id,match[1]!,Number(match[2])))fail('FORBIDDEN')
  const file=library.file(match[1]!),collection=library.collection(String(file.collection_id))
  if(collection.scope!=='task_scoped'||JSON.stringify(decode(collection.task_ids))!==JSON.stringify([id]))fail('FORBIDDEN')
  if(format&&collection.owner_id!==s.c.actor.id)fail('FORBIDDEN')
  const version=s.db.prepare('SELECT document FROM research_file_versions WHERE file_id=? AND version=?').get(match[1]!,Number(match[2]))
  if(!version)fail('VERSION_CONFLICT')
  const metadata=decode(version.document)
  if(metadata.sha256!==match[3])fail('VERSION_CONFLICT')
  const filename=String(metadata.filename).toLowerCase()
  if(format&&(!(filename.endsWith(`.${format}`)||format==='html'&&filename.endsWith('.htm'))||!workbenchMediaTypes[format].includes(metadata.mediaType)))fail('VALIDATION_ERROR')
 }
}
export function personalWork(s:ChatService,id:string):PersonalWorkTask{
 const row=workRow(s,id),viewer=viewerStatus(s,row),doc=decode(row.document) as StoredWork,full=['owner','accepted'].includes(viewer)
 const outcomeFollowUp=doc.personalTodo&&viewer==='owner'&&Boolean(s.db.prepare('SELECT 1 FROM outcome_follow_up_tasks WHERE task_id=? AND owner_id=?').get(id,s.c.actor.id))
 const personalWorkspace=doc.personalWorkspace||outcomeFollowUp?true as const:undefined
 const members=s.db.prepare('SELECT contact_id,status FROM personal_work_participants WHERE task_id=? ORDER BY contact_id').all(id).flatMap(p=>{
  try{let status=p.status as 'invited'|'accepted'|'declined'|'revoked';if(!socialContactAllowed(s,String(row.owner_id),String(p.contact_id)))status='revoked'
   const c=s.contact(String(p.contact_id));if(c.identity.kind!=='human'&&row.conversation_id){const m=s.db.prepare('SELECT status FROM chat_members WHERE conversation_id=? AND contact_id=?').get(row.conversation_id!,p.contact_id!);status=m?.status==='joined'?'accepted':m?.status==='declined'?'declined':status}
   return [person(s,String(p.contact_id),status)]
  }catch{return []}
 })
 const turn=full?latestTurn(s,doc):null
 let visibleConversationId:string|null=null,legacyAgentConversation=false
 if(full&&row.conversation_id){try{
  const existing=s.conversation(String(row.conversation_id),false)
  visibleConversationId=existing.id;legacyAgentConversation=existing.kind!=='group'
 }catch{/* Task participation does not authorize the conversation. */}}
 const delegatedBlocked=!!(turn?.outputMessageId&&s.db.prepare("SELECT 1 FROM chat_turns WHERE id=? AND json_extract(request_json,'$.delegatedBlockMessageId')=?").get(turn.id,turn.outputMessageId))
 let result:PersonalWorkTask['result']=null
 let ownerOnlyResult=false
 // Older feedback records cleared result/turn pointers after returning a result.
 // Recover only that detached review; any new message, run or submission wins.
 const returnedId=!doc.resultMessageId&&!doc.messageId&&!doc.turnId&&!doc.acceptedMessageId&&doc.resultReview&&!doc.resultReview.decision?doc.resultReview.messageId:null
 const resultId=doc.resultMessageId??(delegatedBlocked?null:turn?.outputMessageId)??returnedId
 const delivery=doc.deliveryId?doc.contents?.[doc.deliveryId]:undefined
 if(full&&doc.deliveryId&&delivery?.kind==='deliverable'){
  const review=doc.resultReview?.messageId===doc.deliveryId?doc.resultReview:undefined
  result={messageId:null,deliverableId:doc.deliveryId,summary:delivery.text,accepted:review?.decision==='accept',changesRequested:review?.decision==='request_changes',sources:delivery.sources,reviewComment:review?.comment??null}
 }else if(full&&resultId){try{
  const learned=recordedLearnedSkillUses(s.db,resultId)
  if(learned.length&&(viewer!=='owner'||!publishedLearnedProvenance(s.db,s.c.actor.id,learned)))fail('FORBIDDEN')
  const message=s.projectedMessage(resultId),projectText=viewer==='owner'?assistantProjectResultText(s,id,resultId):undefined
  const summary=projectText===undefined?message.text:projectText
  const privateTaskOutput=viewer==='owner'&&message.origin==='model'&&(turn?.outputMessageId===message.id||doc.resultMessageId===message.id)&&
   !!s.db.prepare("SELECT 1 FROM chat_conversations WHERE id=? AND scope_key LIKE ?").get(message.conversationId,`assistant-project-execution:personal-work:${id}:%`)
  ownerOnlyResult=privateTaskOutput
  if((message.conversationId===visibleConversationId||privateTaskOutput)&&summary)result={
   messageId:message.id,deliverableId:null,summary,accepted:doc.acceptedMessageId===message.id,
   changesRequested:doc.resultReview?.messageId===message.id&&(doc.resultReview.decision==='request_changes'||returnedId===message.id),
   sources:doc.resultSources?.messageId===message.id?doc.resultSources.sources:[],
   ...(viewer==='owner'&&message.learnedSources?{learnedSources:message.learnedSources}:{}),
   reviewComment:doc.resultReview?.messageId===message.id?doc.resultReview.comment:null,
  }
 }catch{/* revoke never discloses a cached result */}}
 const project=s.db.prepare('SELECT id,status,updated_at FROM assistant_projects WHERE work_task_id=? AND owner_id=?').get(id,row.owner_id!)
 const workbenchJob=viewer==='owner'?(doc.workspaceSetup?.automaticEdit?automaticEditJob(s,id):project?assistantWorkbenchJob(s,id):undefined):undefined
 const commitmentStates=project?s.db.prepare('SELECT status FROM assistant_project_commitments WHERE project_id=?').all(project.id!).map(c=>String(c.status)):[]
 let status:PersonalWorkTask['status']=row.status==='completed'?'completed':row.status==='cancelled'?'cancelled':row.status==='proposed'?'proposed':result?.changesRequested?'ready':result?'awaiting_review':turn&&['queued','running'].includes(turn.status)?'running':delegatedBlocked||turn&&['unavailable','failed','interrupted','cancelled'].includes(turn.status)?'blocked':'ready'
 if(project&&row.status==='active')status=project.status==='cancelled'?'cancelled':commitmentStates.includes('blocked')?'blocked':commitmentStates.some(state=>['pending','running'].includes(state))?'running':commitmentStates.includes('waiting')?'ready':result?'awaiting_review':'ready'
 if(workbenchJob&&row.status==='active'){
  if(workbenchJob.status==='blocked')status='blocked'
  else if(workbenchJob.status==='running')status='running'
  else if(workbenchJob.status==='pending_device'&&status!=='running')status='ready'
  else if(workbenchJob.status==='awaiting_review'&&status!=='running'&&result&&!result.changesRequested)status='awaiting_review'
 }
 const actions:PersonalWorkTask['allowedActions']=[]
 if(row.status==='proposed'&&viewer==='owner')actions.push('activate','cancel')
 if(doc.personalTodo && viewer==='owner' && !doc.expandedTeamTaskId){
  if(row.status==='active')actions.push('complete','cancel','edit')
  if(row.status==='active'&&personalWorkspace)actions.push('run')
  if(row.status==='completed')actions.push('reopen')
 }
 else if(row.status==='active' && !doc.expandedTeamTaskId){
  if(viewer==='invited')actions.push('accept','decline')
  if(full){
   if(doc.workspaceSetup?canDeliverAssistantWorkspace(s,row)&&(!doc.workspaceSetup.automaticEdit||workbenchJob?.status==='blocked'||result?.changesRequested):!workbenchJob||['pending_device','blocked'].includes(workbenchJob.status)&&workbenchJob.failure!=='authority_changed')actions.push('submit')
   if(status!=='running'&&!project&&!doc.workspaceSetup&&(legacyAgentConversation||viewer==='owner'&&members.some(member=>member.kind==='agent'&&member.status==='accepted')))actions.push('run')
   if(viewer==='owner'){
    if(!project&&!doc.workspaceSetup&&(!row.conversation_id||isSocialGroup(s,String(row.conversation_id))))actions.push('invite')
    actions.push('cancel')
    if(result&&!result.changesRequested&&(!workbenchJob||status==='awaiting_review')&&
      (!ownerOnlyResult||!members.some(member=>member.kind==='human'&&member.contactId!==s.human().id&&['invited','accepted'].includes(member.status))))actions.push('review')
   }
  }
 }
 return PersonalWorkTask.parse({id,title:doc.title,goal:full?doc.goal:null,owner:person(s,s.human(String(row.owner_id)).id),participants:members,status,summaryOnly:!full,...(doc.personalTodo&&viewer==='owner'?{
  personalTodo:true,todoSource:doc.sourceMessageId?'assistant':'manual',dueDate:doc.dueDate??null,notes:doc.notes??'',
  personalWorkspace,expandedTeamTaskId:doc.expandedTeamTaskId,...(outcomeFollowUp?{outcomeFollowUp:true}:{}),
  ...(s.c.taskExecutionV1&&doc.timeWindow?{timeWindow:doc.timeWindow}:{}),
  ...(s.c.taskExecutionV1&&!doc.expandedTeamTaskId&&doc.firstExecution?{firstExecution:doc.firstExecution}:{}),
 }:{}),fileDeliverySupported:!doc.personalTodo,...(workbenchJob?{workbenchJob}:{}),conversationId:visibleConversationId,sourceConversationId:viewer==='owner'?doc.sourceConversationId:null,sourceMessageId:viewer==='owner'?doc.sourceMessageId:null,agentContactId:full?doc.agentContactId:null,turnId:visibleConversationId||viewer==='owner'?turn?.id??null:null,result,version:row.version,createdAt:row.created_at,updatedAt:[String(row.updated_at),turn?.updatedAt??'',project?String(project.updated_at):''].sort().at(-1)!,allowedActions:actions})
}
function todoDetail(s:ChatService,id:string):PersonalWorkTask {
 const task=personalWork(s,id)
 if(!task.personalTodo)return task
 const row=workRow(s,id),doc=decode(row.document) as StoredWork
 return PersonalWorkTask.parse({...task,planItems:doc.planItems??[],references:doc.references??[],progressEntries:readProgress(s.db,'personal',id,s.c.actor.id,row.status==='active'&&!doc.expandedTeamTaskId)})
}
function recordPersonalTaskChain(s:ChatService,taskId:string,action:string,fromStatus:string|null,toStatus:string|null,detail:string,messageRef?:{id:string;label:string}){
 const row=workRow(s,taskId)
 recordPersonalTaskChainPoint(s.db,{ownerId:String(row.owner_id),actorId:s.c.actor.id,taskId,action,fromStatus,toStatus,sourceKind:'personal_task',sourceId:taskId,sourceVersion:Number(row.version),detail,unitSourceVersion:Number(row.version),messageRef})
}
export function recordPersonalTaskActivation(s:ChatService,taskId:string,detail='激活个人任务'){
 recordPersonalTaskChain(s,taskId,'activated','proposed',personalWork(s,taskId).status,detail)
}
function validateContacts(s:ChatService,ids:string[]){
 if(new Set(ids).size!==ids.length)fail('VALIDATION_ERROR')
 for(const id of ids){const c=s.contact(id);if(c.identity.kind==='public_agent'||!socialContactAllowed(s,s.c.actor.id,id))fail('FORBIDDEN')}
}
function taskInvitationContact(s:ChatService,id:string){
 const contact=s.contact(id)
 if(contact.identity.kind!=='human'&&(contact.identity.kind!=='personal_agent'||contact.identity.ownerMemberId!==s.c.actor.id||contact.agentRuntime))fail('FORBIDDEN')
 return contact
}
export function createWork(s:ChatService,body:RequestFor<'createPersonalWorkTask'>['body'],source?:{turnId:string;conversationId:string;messageId:string;personalTodo?:true;timeExpression?:string}|{personalTodo:true;turnId?:never;conversationId?:never;messageId?:never;timeExpression?:never},workspace?:NonNullable<RequestFor<'createPersonalTodo'>['body']['workspace']>&{notes?:string}){
 validateContacts(s,body.contactIds)
 if(body.agentContactId&&!body.contactIds.includes(body.agentContactId))fail('VALIDATION_ERROR')
 if(body.agentContactId&&s.contact(body.agentContactId).identity.kind==='human')fail('VALIDATION_ERROR')
 if(source?.turnId){const old=s.db.prepare('SELECT id FROM personal_work_tasks WHERE source_turn_id=? AND owner_id=?').get(source.turnId,s.c.actor.id);if(old)return personalWork(s,String(old.id))}
 const timeExpression=source?.personalTodo?source.timeExpression??quotedTaskTime(body.goal):undefined
 const now=s.clock()
 const timeWindow=timeExpression?personalTaskTime(timeExpression,priorityCalendarDay(s.db,s.c.actor.id,now).timeZone,now):undefined
 const id=randomUUID(),at=instant(),doc:StoredWork={title:body.title,goal:body.goal,contactIds:body.contactIds,agentContactId:body.agentContactId??null,sourceConversationId:source?.conversationId??null,sourceMessageId:source?.messageId??null,messageId:null,turnId:null,resultMessageId:null,acceptedMessageId:null,...(source?.personalTodo?{personalTodo:true,timeWindow}:{}),...(workspace?{personalWorkspace:true}:{}),
  ...(workspace?.notes?{notes:workspace.notes}:{}),...(workspace?.firstRequestId?{firstExecution:{requestId:workspace.firstRequestId,taskVersion:1}}:{})}
 s.db.prepare('INSERT INTO personal_work_tasks VALUES (?,?,?,?,?,?,?,?,?)').run(id,s.c.actor.id,source?.personalTodo?'active':'proposed',source?.turnId??null,null,1,at,at,JSON.stringify(doc))
 for(const contactId of new Set([s.human().id,...body.contactIds]))s.db.prepare('INSERT INTO personal_work_participants VALUES (?,?,?)').run(id,contactId,contactId===s.human().id?'accepted':'invited')
 if(source?.personalTodo)recordPersonalTaskChain(s,id,'created',null,'ready','创建待办')
 return personalWork(s,id)
}
export function completePersonalTodo(s:ChatService,id:string,expectedVersion:number){
 const row=workRow(s,id),doc=decode(row.document) as StoredWork
 if(viewerStatus(s,row)!=='owner')fail('FORBIDDEN')
 if(!doc.personalTodo||doc.expandedTeamTaskId)fail('INVALID_STATE')
 s.c.checkVersion(Number(row.version),expectedVersion)
 if(row.status==='completed')return personalWork(s,id)
 if(row.status!=='active')fail('INVALID_STATE')
 row.status='completed';save(s,row,doc)
 recordPersonalTaskChain(s,id,'completed','ready','completed','完成待办')
 return personalWork(s,id)
}
export function reopenPersonalTodo(s:ChatService,id:string,expectedVersion:number){
 const row=workRow(s,id),doc=decode(row.document) as StoredWork
 if(viewerStatus(s,row)!=='owner')fail('FORBIDDEN')
 if(!doc.personalTodo||doc.expandedTeamTaskId)fail('INVALID_STATE')
 s.c.checkVersion(Number(row.version),expectedVersion)
 if(row.status!=='completed')fail('INVALID_STATE')
 row.status='active';save(s,row,doc)
 recordPersonalTaskChain(s,id,'reopened','completed','ready','重新打开待办')
 return personalWork(s,id)
}
export function createActiveAssistantWork(s:ChatService,body:RequestFor<'createPersonalWorkTask'>['body'],
 source:{turnId:string;conversationId:string;messageId:string},workspaceSetup:AssistantWorkspaceSetup){
 const previous=s.db.prepare('SELECT id FROM personal_work_tasks WHERE source_turn_id=? AND owner_id=?')
  .get(source.turnId,s.c.actor.id)
 if(previous)return personalWork(s,String(previous.id))
 const edit=workspaceSetup.automaticEdit
 if(edit){
  const original=workspaceSetup.original
  const originalScope=original?JSON.stringify(original.resultTaskId?original:{...original,messageId:undefined}):null
  const same=s.db.prepare(`SELECT id FROM personal_work_tasks WHERE owner_id=? AND conversation_id=? AND status='active'
   AND json_extract(document,'$.agentContactId')=? AND json_extract(document,'$.goal')=?
   AND json_extract(document,'$.resultMessageId') IS NULL
   AND json_type(document,'$.workspaceSetup.automaticEdit')='object'
   AND json_extract(document,'$.workspaceSetup.chatOriginal') IS ?
   AND CASE WHEN json_extract(document,'$.workspaceSetup.original.resultTaskId') IS NULL
    THEN json_remove(json_extract(document,'$.workspaceSetup.original'),'$.messageId')
    ELSE json_extract(document,'$.workspaceSetup.original') END IS ?
   AND json_extract(document,'$.workspaceSetup.automaticEdit.delegation') IS ?
   ORDER BY updated_at DESC,id`).all(s.c.actor.id,source.conversationId,body.agentContactId??null,body.goal,
    workspaceSetup.chatOriginal ? JSON.stringify(workspaceSetup.chatOriginal) : null,
    originalScope,
    edit.delegation ? JSON.stringify(edit.delegation) : null)
  for(const match of same){
   const id=String(match.id)
   const job=automaticEditJob(s,id)
   if(job&&job.failure!=='authority_changed')return personalWork(s,id)
  }
 }
 const work=createWork(s,body,source),row=workRow(s,work.id),doc=decode(row.document) as StoredWork
 row.status='active';row.conversation_id=source.conversationId;doc.workspaceSetup=workspaceSetup
 if(edit&&edit.authorityMessageIds.some(id=>requiresAssistantExecutionApproval(s.projectedMessage(id).text??'')))doc.assistantExecutionPending=true
 save(s,row,doc)
 s.db.prepare("UPDATE personal_work_participants SET status='accepted' WHERE task_id=?").run(work.id)
 recordPersonalTaskActivation(s,work.id)
 return personalWork(s,work.id)
}
export function recordDelegateWork(s:ChatService,parentId:string,receipt:{contactId:string;conversationId:string;messageId:string;turnId:string},goal:string){
 const parent=s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(parentId)!,input=decode(parent.document)
 const work=createWork(s,{title:goal.slice(0,100),goal,contactIds:[receipt.contactId],agentContactId:receipt.contactId},{turnId:parentId,conversationId:input.conversationId,messageId:input.inputMessageId})
 const row=workRow(s,work.id),doc=decode(row.document) as StoredWork
 row.status='active';row.conversation_id=receipt.conversationId;doc.messageId=receipt.messageId;doc.turnId=receipt.turnId;save(s,row,doc)
 s.db.prepare("UPDATE personal_work_participants SET status='accepted' WHERE task_id=?").run(work.id)
 recordPersonalTaskActivation(s,work.id)
 const child=s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(receipt.turnId)!,request=decode(child.request_json);request.workTaskId=work.id;request.workTaskVersion=work.version+1;s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(request),receipt.turnId)
}
export function recordAssistantAnswerWork(s:ChatService,turnId:string,conversationId:string,agentContactId:string,goal:string,resultMessageId:string){
 const turn=s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(turnId)!,source=decode(turn.document)
 const work=createWork(s,{title:goal.slice(0,100),goal,contactIds:[agentContactId],agentContactId},{turnId,conversationId,messageId:source.inputMessageId})
 const row=workRow(s,work.id),doc=decode(row.document) as StoredWork;row.status='active';row.conversation_id=conversationId;doc.messageId=source.inputMessageId;doc.turnId=turnId;doc.resultMessageId=resultMessageId;save(s,row,doc)
 s.db.prepare("UPDATE personal_work_participants SET status='accepted' WHERE task_id=?").run(work.id)
 recordPersonalTaskActivation(s,work.id,'激活个人任务并生成结果')
 return {kind:'work_task' as const,taskId:work.id,conversationId,status:'ready' as const}
}
export function publication(s:ChatService,id:string){
 const row=s.db.prepare('SELECT * FROM capability_publications WHERE id=?').get(id);if(!row||row.status!=='published'&&row.owner_id!==s.c.actor.id)fail('NOT_FOUND')
 const contact=s.contact(String(row.contact_id)),doc=decode(row.document)
 // Explicit publication is a snapshot of public role facts; live identity,
 // relationship, runtime origin and actions never come from the stored snapshot.
 contact.displayName=doc.profile.displayName
 contact.profile={...contact.profile,...doc.profile,displayName:undefined} as Contact['profile']
 delete (contact.profile as unknown as {displayName?:unknown}).displayName
 return CapabilityPublication.parse({id,contactId:contact.id,status:row.status,contact,tags:doc.tags,version:row.version,createdAt:row.created_at,updatedAt:row.updated_at,allowedActions:row.owner_id===s.c.actor.id?row.status==='published'?['publish','withdraw']:['publish']:[]})
}
export function workspaceAuthorize(s:ChatService,name:string,req:ChatRequest){
 if(!workspaceCommands.includes(name))return false
 if(name==='capabilityPublication'||name==='withdrawCapability')publication(s,req.params.id!)
 else if(name==='personalCollaborationPlan'){
  if(s.c.access(req.params.id!)!=='full')fail('FORBIDDEN')
 }
 else if(req.params.id){
  const task=personalWork(s,req.params.id)
  if((personalProgressCommands as readonly string[]).includes(name)&&!task.personalTodo)fail('FORBIDDEN')
  if(name==='expandPersonalTodo'&&!task.personalTodo)fail('FORBIDDEN')
 }
 return true
}
export function workspaceReplay(s:ChatService,name:string,previous:{data:{id:string}},req:ChatRequest){
 if(!workspaceCommands.includes(name))return null
 if(name==='updateTaskHomePreferences')return {data:readTaskHomePreferences(s,(req.body as RequestFor<'updateTaskHomePreferences'>['body']).day)}
 if(name==='updatePersonalPriority')return {data:readPriorityCard(s,(req.body as RequestFor<'updatePersonalPriority'>['body']).cardId)}
 if(name==='updateAssistantWorkbenchSetup')return {data:updateAssistantWorkspaceSetup(s,req.params.id!,req.body as RequestFor<'updateAssistantWorkbenchSetup'>['body'],req.query.originals,true,req.query.edit)}
 if(name==='blockAssistantWorkbenchJob'){
  const job=automaticEditJob(s,req.params.id!)??assistantWorkbenchJob(s,req.params.id!);if(!job)fail('NOT_FOUND');return {data:job}
 }
 return {data:name==='publishCapability'||name==='withdrawCapability'?publication(s,previous.data.id):todoDetail(s,previous.data.id)}
}

function expandPersonalTodo(s:ChatService,id:string,input:RequestFor<'expandPersonalTodo'>['body']) {
 const row=workRow(s,id),doc=decode(row.document) as StoredWork
 if(viewerStatus(s,row)!=='owner')fail('FORBIDDEN')
 s.c.checkVersion(Number(row.version),input.expectedVersion)
 if(!doc.personalTodo||doc.expandedTeamTaskId||row.status!=='active')fail('INVALID_STATE')
 if(input.kind==='personal'){
  doc.goal=input.goal
  doc.personalWorkspace=true
  save(s,row,doc)
  recordPersonalTaskChain(s,id,'expanded','ready','ready','增加个人工作区与目标')
  return todoDetail(s,id)
 }
 s.c.teamTaskTree.authorizeLab(input.labId)
 const sharedPlan=input.share?selectCollaborationPlan(s,id,doc,input.share):null
 if(input.reviewerId){
  if(input.leadId===input.reviewerId&&input.leadId!==s.c.actor.id)fail('VALIDATION_ERROR')
  s.c.member(input.reviewerId)
 }
 if(s.db.prepare("SELECT 1 FROM work_executions WHERE kind='personal' AND task_id=? AND phase IN ('claimed','running','uncertain')").get(id))
  fail('INVALID_STATE')
 // Existing collection references contain only a bare task ID. Preserve those
 // private grants before creating a research task whose public ID is identical.
 doc.privateCollectionIds=s.db.prepare('SELECT c.id FROM research_collections c WHERE EXISTS(SELECT 1 FROM json_each(c.task_ids) ref WHERE ref.value=?)')
  .all(id).map(collection=>String(collection.id))
 const schedule={suggested:null,hardDeadline:input.deadline?{value:input.deadline,source:'user' as const,confirmed:true}:null,committed:null,estimatedHumanHours:null,checkpoint:null}
 const allocation=input.leadId&&input.leadId!==s.c.actor.id?{kind:'invitation' as const,memberId:input.leadId}:{kind:'self' as const}
 const plan=s.c.handlers.createPlan({params:{},headers:{},query:{},body:{
  labId:input.labId,goal:input.goal,unresolvedQuestions:[],proposedItems:[{
   id:'task',title:doc.title,goal:input.goal,deliverable:input.deliverable??input.goal,acceptanceCriteria:input.acceptanceCriteria??input.goal,
   allocation,completionMode:input.completionMode,dependencies:[],schedule,inputArtifactIds:[],budget:null,
  }],
 }}).data
 s.c.handlers.confirmPlan({params:{id:plan.id},query:{},headers:{},body:{expectedVersion:plan.version}}, {
  taskId:id,taskVersion:input.expectedVersion+1,createdAt:String(row.created_at),dependencies:input.dependencies??[],reviewerId:input.reviewerId,
 })
 if(sharedPlan)s.db.prepare('INSERT INTO personal_task_collaboration_plans(task_id,document) VALUES (?,?)').run(id,JSON.stringify(sharedPlan))
 doc.expandedTeamTaskId=id
 save(s,row,doc)
 s.db.prepare('UPDATE personal_task_priorities SET card_id=? WHERE owner_id=? AND card_id=?')
  .run(workbenchCardId('research:'+id),s.c.actor.id,workbenchCardId('work:'+id))
 s.db.prepare("UPDATE personal_task_home_plans SET task_key=? WHERE member_id=? AND task_key=?")
  .run('research_task:'+id,s.c.actor.id,'personal_task:'+id)
 recordPersonalTaskChain(s,id,'expanded','ready','ready','扩展为团队任务，保留私人记录')
 return todoDetail(s,id)
}

function selectCollaborationPlan(s:ChatService,id:string,doc:StoredWork,selection:NonNullable<Extract<RequestFor<'expandPersonalTodo'>['body'],{kind:'team'}>['share']>){
 const selectedSteps=new Set(selection.planIds),selectedReferences=new Set(selection.referenceIndices)
 const steps=(doc.planItems??[]).filter(item=>selectedSteps.has(item.id))
 const references=(doc.references??[]).filter((_,index)=>selectedReferences.has(index))
 const selectedProgress=new Map(selection.progress.map(entry=>[entry.id,entry.version]))
 const progress=readProgress(s.db,'personal',id,s.c.actor.id,true).filter(entry=>selectedProgress.get(entry.id)===entry.version)
  .map(({text,updatedAt})=>({text,updatedAt}))
 if(steps.length!==selection.planIds.length||references.length!==selection.referenceIndices.length||progress.length!==selection.progress.length||
   selection.includeTimeWindow&&!doc.timeWindow)fail('VERSION_CONFLICT')
 return PersonalCollaborationPlan.parse({steps,references,progress,...(selection.includeTimeWindow?{timeWindow:doc.timeWindow}:{})})
}

function readTaskHomePreferences(s:ChatService,day:string):TaskHomePreferences {
 const actor=s.c.actor.id
 const layout=s.db.prepare('SELECT layout FROM personal_task_home_defaults WHERE member_id=?').get(actor)
 const plans=s.db.prepare('SELECT task_key FROM personal_task_home_plans WHERE member_id=? AND day=? ORDER BY task_key LIMIT 1000')
  .all(actor,day).map(row=>String(row.task_key))
 return {defaultLayout:layout?.layout==='matrix'?'matrix':layout?.layout==='list'?'list':null,day,plans,
  ...(s.c.taskExecutionV1?{classificationMode:taskClassificationMode(s)}:{})}
}

function writeTaskHomePreferences(s:ChatService,input:RequestFor<'updateTaskHomePreferences'>['body']) {
 const actor=s.c.actor.id
 if(input.action==='default'){
  s.db.prepare('INSERT INTO personal_task_home_defaults VALUES (?,?) ON CONFLICT(member_id) DO UPDATE SET layout=excluded.layout').run(actor,input.layout)
 }else if(input.action==='classification'){
  s.db.prepare(`INSERT INTO personal_task_classification(member_id,mode) VALUES (?,?)
   ON CONFLICT(member_id) DO UPDATE SET mode=excluded.mode`).run(actor,input.mode)
 }else if(input.planned){
  const [source,id]=input.task.split(':') as [string,string]
  if(source==='research_task'){
   if(s.c.access(id)!=='full')fail('FORBIDDEN')
   const task=s.c.task(id)
   if(![task.leadId,...task.participantIds].includes(actor))fail('FORBIDDEN')
  }else if(personalWork(s,id).summaryOnly)fail('FORBIDDEN')
  if(Number(s.db.prepare('SELECT count(*) n FROM personal_task_home_plans WHERE member_id=? AND day=?').get(actor,input.day)!.n)>=1000&&
    !s.db.prepare('SELECT 1 FROM personal_task_home_plans WHERE member_id=? AND day=? AND task_key=?').get(actor,input.day,input.task))fail('RATE_LIMITED')
  s.db.prepare('INSERT OR IGNORE INTO personal_task_home_plans VALUES (?,?,?)').run(actor,input.day,input.task)
 }else{
  s.db.prepare('DELETE FROM personal_task_home_plans WHERE member_id=? AND day=? AND task_key=?').run(actor,input.day,input.task)
 }
 return readTaskHomePreferences(s,input.day)
}

export function workspaceHandle(s:ChatService,name:string,req:ChatRequest):unknown{
 const id=req.params.id!,body=req.body as Record<string,unknown>
 if(name==='personalCollaborationPlan'){
  const plan=s.db.prepare('SELECT document FROM personal_task_collaboration_plans WHERE task_id=?').get(id)
  return {data:plan?PersonalCollaborationPlan.parse(decode(plan.document)):null}
 }
 if(name==='personalPriorities')return readPersonalPriorities(s,req.query)
 if(name==='updatePersonalPriority')return {data:updatePersonalPriority(s,req.body as RequestFor<'updatePersonalPriority'>['body'])}
 if(name==='taskHomePreferences')return {data:readTaskHomePreferences(s,(req.query as RequestFor<'taskHomePreferences'>['query']).day)}
 if(name==='updateTaskHomePreferences')return {data:writeTaskHomePreferences(s,req.body as RequestFor<'updateTaskHomePreferences'>['body'])}
 if(name==='assistantWorkbenchJobs'){
  const jobs=assistantWorkbenchJobs(s)
  return {data:req.query.edit?[...automaticEditJobs(s,20,req.query.edit==='files-v1'),...jobs].slice(0,50):jobs}
 }
 if(name==='assistantWorkbenchSetups'){
  const {deviceId,originals}=req.query as RequestFor<'assistantWorkbenchSetups'>['query']
  return {data:pendingAssistantWorkspaceSetups(s,deviceId,originals)}
 }
 if(name==='updateAssistantWorkbenchSetup')return {data:updateAssistantWorkspaceSetup(s,id,body as RequestFor<'updateAssistantWorkbenchSetup'>['body'],req.query.originals,false,req.query.edit)}
 if(name==='assistantWorkbenchChatSource')return {data:assistantWorkspaceChatSource(s,id,req.params.messageId!,req.query.originals)}
 if(name==='blockAssistantWorkbenchJob'){
  const b=body as RequestFor<'blockAssistantWorkbenchJob'>['body']
  if(automaticEditJob(s,id))return {data:recordAutomaticEditOutcome(s,id,b.workbenchRequestId,b.reason)}
  if(b.reason==='unsupported_input')fail('VALIDATION_ERROR')
  return {data:blockAssistantWorkbenchJob(s,id,b.workbenchRequestId,b.reason)}
 }
 if(name==='workbench'){
  const ids=[...s.db.prepare('SELECT id FROM tasks WHERE lab_id=? ORDER BY created_at DESC').all(s.c.labId).map(r=>'research:'+r.id),...s.db.prepare(`SELECT DISTINCT t.id FROM personal_work_tasks t LEFT JOIN personal_work_participants p ON p.task_id=t.id LEFT JOIN chat_contacts c ON c.id=p.contact_id WHERE t.owner_id=? OR (c.kind='human' AND c.owner_id=?) ORDER BY t.updated_at DESC`).all(s.c.actor.id,s.c.actor.id).map(r=>'work:'+r.id),...s.db.prepare('SELECT id FROM personal_followups WHERE member_id=? ORDER BY updated_at DESC').all(s.c.actor.id).map(r=>'schedule:'+r.id)]
  const taskHome=req.query.taskHome==='v1'
  const projections = new Map<string,WorkbenchCard>()
  const project=(key:string)=>{const value=projections.get(key);if(!value)fail('NOT_FOUND');return value}
  for(const key of ids){
   try{
    const value=card(s,key,false,taskHome)
    if(!taskHome&&value.status==='cancelled'||value.summaryOnly&&!value.allowedActions.length)continue
    if(req.query.category&&req.query.category!=='all'&&value.category!==req.query.category)continue
    projections.set(key,value)
   }catch{/* Existing access filters omit unreadable cards. */}
  }
  const filtered=[...projections.keys()].sort((a,b)=>project(b).updatedAt.localeCompare(project(a).updatedAt)||a.localeCompare(b))
  return s.page(name,req.query,filtered,project)
 }
 if(name==='capabilityPublications'){
  const project=(key:string)=>{const p=publication(s,key),owner=s.db.prepare('SELECT owner_id FROM capability_publications WHERE id=?').get(key)!.owner_id;if(req.query.view==='mine'?owner!==s.c.actor.id:p.status!=='published')fail('NOT_FOUND');if(req.query.kind&&req.query.kind!=='all'&&(p.contact.identity.kind==='human'?'human':'agent')!==req.query.kind)fail('NOT_FOUND');if(![p.contact.displayName,p.contact.profile.introduction,p.contact.profile.capabilityDescription,...p.tags].join(' ').toLocaleLowerCase().includes((req.query.search??'').toLocaleLowerCase()))fail('NOT_FOUND');return p}
  const ids=(req.query.view==='mine'?s.db.prepare('SELECT id FROM capability_publications WHERE owner_id=? ORDER BY updated_at DESC').all(s.c.actor.id):s.db.prepare("SELECT id FROM capability_publications WHERE status='published' ORDER BY updated_at DESC").all()).map(r=>String(r.id)).filter(id=>{try{project(id);return true}catch{return false}})
  return s.page(name,req.query,ids,project)
 }
 if(name==='capabilityPublication')return {data:publication(s,id)}
 if(name==='publishCapability'){
  const contact=s.contact(String(body.contactId)),owner=contact.identity.kind==='human'?contact.identity.memberId:contact.identity.ownerMemberId
  if(owner!==s.c.actor.id||contact.identity.kind==='public_agent')fail('FORBIDDEN')
  const old=s.db.prepare('SELECT * FROM capability_publications WHERE contact_id=?').get(contact.id);s.c.checkVersion(Number(old?.version??0),Number(body.expectedVersion))
  const doc=JSON.stringify({profile:{displayName:contact.displayName,introduction:contact.profile.introduction,capabilityDescription:contact.profile.capabilityDescription,personality:contact.profile.personality},tags:body.tags}),at=instant(),key=old?String(old.id):randomUUID()
  if(old)s.db.prepare("UPDATE capability_publications SET status='published',version=version+1,updated_at=?,document=? WHERE id=?").run(at,doc,key)
  else s.db.prepare('INSERT INTO capability_publications VALUES (?,?,?,?,?,?,?,?)').run(key,contact.id,s.c.actor.id,'published',1,at,at,doc)
  return {data:publication(s,key)}
 }
 if(name==='withdrawCapability'){
  const row=s.db.prepare('SELECT * FROM capability_publications WHERE id=? AND owner_id=?').get(id,s.c.actor.id);if(!row)fail('NOT_FOUND');s.c.checkVersion(Number(row.version),Number(body.expectedVersion));s.db.prepare("UPDATE capability_publications SET status='withdrawn',version=version+1,updated_at=? WHERE id=?").run(instant(),id);return {data:publication(s,id)}
 }
 if(name==='createPersonalTodo'){
  const {title,quadrant,workspace}=req.body as RequestFor<'createPersonalTodo'>['body']
  if(workspace&&!s.c.taskExecutionV1)fail('NOT_IMPLEMENTED')
  const task=createWork(s,{title,goal:workspace?.goal??title,contactIds:[],agentContactId:null},{personalTodo:true},workspace)
  if(quadrant)initializePersonalPriority(s,task.id,quadrant)
  return {data:todoDetail(s,task.id)}
 }
 if(name==='createPersonalWorkTask'){
  const proposal=req.body as RequestFor<'createPersonalWorkTask'>['body']
  for(const contactId of proposal.contactIds)taskInvitationContact(s,contactId)
  return {data:createWork(s,proposal)}
 }
 if(name==='expandPersonalTodo')return {data:expandPersonalTodo(s,id,req.body as RequestFor<'expandPersonalTodo'>['body'])}
 if(name==='completePersonalTodo'){completePersonalTodo(s,id,Number(body.expectedVersion));return {data:todoDetail(s,id)}}
 if(name==='reopenPersonalTodo'){reopenPersonalTodo(s,id,Number(body.expectedVersion));return {data:todoDetail(s,id)}}
 if(name==='personalWorkTask')return {data:todoDetail(s,id)}
 const row=workRow(s,id),viewer=viewerStatus(s,row),doc=decode(row.document) as StoredWork
 if(doc.expandedTeamTaskId)fail('INVALID_STATE')
 if(name==='confirmAssistantWorkbenchJob'){
  if(!s.c.taskExecutionV1||viewer!=='owner')fail('FORBIDDEN')
  const confirmation=req.body as RequestFor<'confirmAssistantWorkbenchJob'>['body']
  s.c.checkVersion(Number(row.version),confirmation.expectedVersion)
  const job=doc.workspaceSetup?.automaticEdit?automaticEditJob(s,id):assistantWorkbenchJob(s,id)
  if(!job?.authorizationRequired||job.requestId!==confirmation.requestId||job.status!=='pending_device')fail('INVALID_STATE')
  delete doc.assistantExecutionPending
  save(s,row,doc)
  recordPersonalTaskChain(s,id,'started','ready','ready','授权工作台执行')
  return {data:todoDetail(s,id)}
 }
 if(name==='socialConversation'){if(!row.conversation_id)fail('NOT_FOUND');return {data:s.conversation(String(row.conversation_id))}}
 if(name==='personalWorkContent')return {data:personalWorkContent(s,id,(req.params as RequestFor<'personalWorkContent'>['params']).contentId)}
 if((personalProgressCommands as readonly string[]).includes(name)){
  if(viewer!=='owner'||!doc.personalTodo)fail('FORBIDDEN')
  if(row.status!=='active')fail('INVALID_STATE')
  if(name==='createPersonalTodoProgress')createProgress(s.db,'personal',id,s.c.actor.id,req.body as RequestFor<'createPersonalTodoProgress'>['body'])
  else changeProgress(s.db,'personal',id,s.c.actor.id,req.params.entryId!,Number(body.expectedVersion),name==='updatePersonalTodoProgress'?req.body as RequestFor<'updatePersonalTodoProgress'>['body']:undefined)
  return {data:todoDetail(s,id)}
 }
 s.c.checkVersion(Number(row.version),Number(body.expectedVersion))
 const owner=viewer==='owner',full=owner||viewer==='accepted'
 if(name==='updatePersonalTodo'){
  if(!owner)fail('FORBIDDEN')
  if(!doc.personalTodo)fail('INVALID_STATE')
  if(row.status!=='active')fail('INVALID_STATE')
  const {title,dueDate,notes,planItems,references,timeExpression}=req.body as RequestFor<'updatePersonalTodo'>['body']
  if(doc.goal===doc.title)doc.goal=title
  Object.assign(doc,{title,dueDate,notes})
  if(timeExpression!==undefined){
   const now=s.clock()
   doc.timeWindow=timeExpression===null?undefined:personalTaskTime(timeExpression,priorityCalendarDay(s.db,s.c.actor.id,now).timeZone,now)
  }
  if(planItems!==undefined)doc.planItems=planItems
  if(references!==undefined)doc.references=references
  save(s,row,doc)
  recordPersonalTaskChain(s,id,'edited','ready','ready','更新待办')
  return {data:todoDetail(s,id)}
 }
 if(['activatePersonalWorkTask','invitePersonalWorkContact','reviewPersonalWorkResult','cancelPersonalWorkTask'].includes(name)&&!owner)fail('FORBIDDEN')
 const chainNames=['activatePersonalWorkTask','decidePersonalWorkTask','invitePersonalWorkContact','runPersonalWorkTask','submitPersonalWorkResult','reviewPersonalWorkResult','cancelPersonalWorkTask']
 let chainBefore:string|null=null,chainEvent:{action:string;detail:string;messageRef?:{id:string;label:string}}|null=null
 if(chainNames.includes(name))chainBefore=personalWork(s,id).status
 if(name==='activatePersonalWorkTask'){
  if(row.status!=='proposed')fail('INVALID_STATE');validateContacts(s,doc.contactIds)
  row.status='active';save(s,row,doc)
  for(const contactId of doc.contactIds){const c=s.contact(contactId);if(c.identity.kind==='personal_agent'&&c.identity.ownerMemberId===s.c.actor.id)s.db.prepare("UPDATE personal_work_participants SET status='accepted' WHERE task_id=? AND contact_id=?").run(id,contactId)}
  chainEvent={action:'activated',detail:'激活个人任务'}
 }else if(name==='decidePersonalWorkTask'){
  if(row.status!=='active'||viewer!=='invited')fail('INVALID_STATE');s.db.prepare('UPDATE personal_work_participants SET status=? WHERE task_id=? AND contact_id=?').run(body.decision==='accept'?'accepted':'declined',id,s.human().id);save(s,row,doc)
  chainEvent={action:body.decision==='accept'?'accepted':'declined',detail:body.decision==='accept'?'接受邀请':'拒绝邀请'}
 }else if(name==='invitePersonalWorkContact'){
  if(!personalWork(s,id).allowedActions.includes('invite'))fail('INVALID_STATE')
  const contactId=String(body.contactId);validateContacts(s,[contactId]);if(s.db.prepare("SELECT 1 FROM personal_work_participants WHERE task_id=? AND contact_id=? AND status IN ('accepted','invited')").get(id,contactId))fail('INVALID_STATE')
  const contact=taskInvitationContact(s,contactId)
  const participation=contact.identity.kind==='human'?'invited':'accepted'
  s.db.prepare('INSERT INTO personal_work_participants VALUES (?,?,?) ON CONFLICT(task_id,contact_id) DO UPDATE SET status=excluded.status').run(id,contactId,participation)
  doc.contactIds=[...new Set([...doc.contactIds,contactId])];save(s,row,doc)
  chainEvent={action:'invited',detail:'邀请参与者'}
 }else if(name==='runPersonalWorkTask'){
  if(doc.workspaceSetup||s.db.prepare('SELECT 1 FROM assistant_projects WHERE work_task_id=?').get(id))fail('INVALID_STATE')
  if(!full||row.status!=='active')fail('FORBIDDEN')
  const contactId=String(body.agentContactId),contact=s.contact(contactId)
  if(contact.agentRuntime)fail('EXTERNAL_SCOPE_UNSUPPORTED')
  const membership=s.db.prepare('SELECT status FROM personal_work_participants WHERE task_id=? AND contact_id=?').get(id,contactId)
  if(contact.identity.kind!=='personal_agent'||!membership)fail('FORBIDDEN')
  const latest=latestTurn(s,doc);if(latest&&['queued','running'].includes(latest.status))fail('INVALID_STATE')
  let group:Conversation
  if(row.conversation_id&&s.rawConversation(String(row.conversation_id)).kind!=='group'){
   group=s.conversation(String(row.conversation_id),false)
   s.joinedAgent(group,contactId)
  }else{
   if(!owner||contact.identity.ownerMemberId!==s.c.actor.id||membership.status!=='accepted')fail('FORBIDDEN')
   group=s.newConversation('direct',doc.title,[contactId],`assistant-project-execution:personal-work:${id}:${contactId}`)
  }
  doc.agentContactId=contactId;doc.resultMessageId=null;doc.acceptedMessageId=null;delete doc.deliveryId;save(s,row,doc)
  const message=s.message(group.id,{senderContactId:s.human().id,origin:'human',text:`@${contact.displayName}\n${doc.goal}`,mentions:[{contactId,start:0,end:contact.displayName.length+1}],resources:[],actionIds:[],turnId:null})
  const turn=s.newTurn(group,message,contactId,{budget:{maxTokens:4000,maxSeconds:90},context:[],conversationVersion:group.version,inputSequence:message.sequence,dailyChat:true,workTaskId:id,workTaskVersion:Number(row.version)+1})
  message.turnId=turn.id;s.db.prepare('UPDATE chat_messages SET document=? WHERE id=?').run(JSON.stringify(legacyChatMessage(message)),message.id);doc.messageId=message.id;doc.turnId=turn.id;save(s,{...row,version:Number(row.version)+1},doc,false)
  chainEvent={action:'run_requested',detail:'发起执行'}
 }else if(name==='submitPersonalWorkResult'){
  if(!full||row.status!=='active'||doc.personalTodo)fail('FORBIDDEN')
  const sources=(body.sources??[]) as ResultSources,edit=doc.workspaceSetup?.automaticEdit,job=edit?automaticEditJob(s,id):assistantWorkbenchJob(s,id)
  if(body.workbenchRequestId!==undefined&&(!owner||!job))fail('FORBIDDEN')
  const learned=typeof body.workbenchRequestId==='string'?workbenchLearnedSkillUses(s.db,s.c.actor.id,body.workbenchRequestId):[]
  if(!learned||!readLearnedSkills(s.db,s.c.actor.id,learned))fail('FORBIDDEN')
  if(edit&&body.workbenchRequestId===undefined&&job?.status!=='blocked'&&!personalWork(s,id).result?.changesRequested)fail('INVALID_STATE')
  checkResultSources(s,id,sources,job?.format)
  let contentId:string
  if(doc.workspaceSetup||job){
   const messageId=typeof body.workbenchRequestId==='string'?(edit?recordAutomaticEditResult(s,id,body.workbenchRequestId,sources[0]!.locator,String(body.text)):recordAssistantWorkbenchResult(s,id,body.workbenchRequestId))
    :doc.workspaceSetup?recordAssistantWorkspaceResult(s,row,String(body.text))
    :s.message(s.conversation(String(row.conversation_id),false).id,{senderContactId:s.human().id,origin:'human',text:String(body.text),mentions:[],resources:[],actionIds:[],turnId:null}).id
   if(edit&&typeof body.workbenchRequestId==='string')edit.resultMessageId=messageId
   if(job&&!edit&&body.workbenchRequestId===undefined)recordManualWorkbenchResult(s,id,messageId)
   if(typeof body.workbenchRequestId==='string'){
    const markModelOutput=s.db.prepare('INSERT OR IGNORE INTO outcome_model_versions(owner_id,sha256) VALUES (?,?)')
    for(const source of sources)markModelOutput.run(s.c.actor.id,source.locator.split(':').at(-1)!)
   }
   if(learned.length){
    recordLearnedSkillUses(s.db,s.c.actor.id,messageId,learned)
    for(const source of sources){
     const [,fileId,version]=source.locator.split(':')
     const receipt=`workbench-file:${fileId}:${Number(version!.slice(1))}`
     const prior=recordedLearnedSkillUses(s.db,receipt)
     if(!prior.length)recordLearnedSkillUses(s.db,s.c.actor.id,receipt,learned)
     else if(prior.length!==learned.length||prior.some(left=>!learned.some(right=>right.id===left.id&&right.version===left.version)))fail('VERSION_CONFLICT')
    }
   }
   doc.resultMessageId=messageId;doc.resultSources={messageId,sources};delete doc.deliveryId
   contentId=messageId
  }else{
   contentId=addTaskContent(doc,{kind:'deliverable',text:String(body.text),sources})
   doc.deliveryId=contentId;doc.resultMessageId=null;delete doc.resultSources
  }
  doc.acceptedMessageId=null;save(s,row,doc)
  chainEvent={action:'submitted',detail:'提交结果',messageRef:{id:contentId,label:'个人任务结果'}}
 }else if(name==='reviewPersonalWorkResult'){
  if(row.status!=='active')fail('INVALID_STATE')
  const work=personalWork(s,id),current=work.result
  const delivery=typeof body.deliverableId==='string'
  const resultId=String(delivery?body.deliverableId:body.messageId)
  if(!current||(delivery?current.deliverableId:current.messageId)!==resultId)fail('VERSION_CONFLICT')
  if(current.changesRequested||!work.allowedActions.includes('review'))fail('INVALID_STATE')
  if(work.workbenchJob&&body.decision==='request_changes'&&!(typeof body.comment==='string'&&body.comment.trim()))fail('VALIDATION_ERROR')
  if(work.workbenchJob&&body.decision==='accept')checkResultSources(s,id,current.sources,work.workbenchJob.format)
  const comment=typeof body.comment==='string'?body.comment.trim():''
  doc.resultReview={messageId:resultId,comment,decision:body.decision as 'accept'|'request_changes'}
  let reviewMessageId:string|null=null
  if(comment){
   if(delivery||!row.conversation_id)reviewMessageId=addTaskContent(doc,{kind:'review',text:comment})
   else reviewMessageId=s.message(String(row.conversation_id),{senderContactId:s.human().id,origin:'human',text:(body.decision==='accept'?'验收意见：':'修改意见：')+comment,mentions:[],resources:[],actionIds:[],turnId:null}).id
  }
  if(body.decision==='accept'){row.status='completed';doc.acceptedMessageId=delivery?null:resultId}
  else if(!delivery){doc.resultMessageId=resultId;doc.acceptedMessageId=null;doc.messageId=null;doc.turnId=null}
  save(s,row,doc)
  if(body.decision==='request_changes'&&reviewMessageId){const project=s.db.prepare('SELECT id FROM assistant_projects WHERE work_task_id=? AND owner_id=?').get(id,s.c.actor.id);if(project)requestAssistantProjectRevision(s,String(project.id),reviewMessageId,comment)}
  chainEvent={action:'reviewed',detail:body.decision==='accept'?'验收通过':'退回修改',messageRef:{id:reviewMessageId??resultId,label:reviewMessageId?(body.decision==='accept'?'验收意见':'修改意见'):(body.decision==='accept'?'验收结果':'退回结果')}}
 }else if(name==='cancelPersonalWorkTask'){
  if(['completed','cancelled'].includes(String(row.status)))fail('INVALID_STATE');row.status='cancelled';save(s,row,doc)
  revokeTaskWorkExecutions(s.db,'personal',id)
  for(const t of s.db.prepare("SELECT id FROM chat_turns WHERE json_extract(request_json,'$.workTaskId')=? AND status IN ('queued','running','waiting_input')").all(id)){abortChatCall(String(t.id));const turn=s.materializedTurn(s.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(t.id!)!);turn.status='cancelled';turn.failure='AUTHORITY_CHANGED';turn.version++;turn.updatedAt=instant();s.saveTurn(turn);s.db.prepare('UPDATE chat_turns SET fence=fence+1,lease_owner=NULL,lease_until=NULL WHERE id=?').run(t.id!)}
  chainEvent={action:'cancelled',detail:doc.personalTodo?'取消待办':'取消个人任务'}
 }else fail('NOT_FOUND')
 const finalWork=personalWork(s,id)
 if(chainEvent&&chainBefore!==null)recordPersonalTaskChain(s,id,chainEvent.action,chainBefore,finalWork.status,chainEvent.detail,chainEvent.messageRef)
 return {data:finalWork}
}
export function workbenchCardId(key:string){return `workbench_${hash(key).slice(0,40)}`}
export function priorityCards(s:ChatService,targetCardId?:string){
 const own=s.c.visible('mine')
 const research=hasLabMembership(s.db,s.c.actor.id,s.c.labId)?s.db.prepare(`SELECT t.id ${own.sql}`).all(...own.values).map(r=>'research:'+r.id):[]
 const keys=[...research,...s.db.prepare(`SELECT DISTINCT t.id FROM personal_work_tasks t LEFT JOIN personal_work_participants p ON p.task_id=t.id LEFT JOIN chat_contacts c ON c.id=p.contact_id WHERE t.owner_id=? OR (c.kind='human' AND c.owner_id=?)`).all(s.c.actor.id,s.c.actor.id).map(r=>'work:'+r.id),...s.db.prepare('SELECT id FROM personal_followups WHERE member_id=?').all(s.c.actor.id).map(r=>'schedule:'+r.id)]
 return keys.flatMap(key=>{
  if(targetCardId&&workbenchCardId(key)!==targetCardId)return []
  try { const value=card(s,key,true);return value.status==='cancelled'||value.summaryOnly&&!value.allowedActions.length?[]:[{key,card:value}] }
  catch { return [] }
 }).sort((a,b)=>b.card.updatedAt.localeCompare(a.card.updatedAt)||a.key.localeCompare(b.key))
}
function homeExecution(s:ChatService,kind:'personal'|'research',id:string,personal?:PersonalWorkTask):
  Pick<WorkbenchCard,'homeExecution'|'homeExecutionMine'|'homeExecutionRequestId'> {
 const execution=readWorkbenchExecution(s,kind,id)
 const job=personal?.workbenchJob
 if(job?.authorizationRequired)return {homeExecution:'waiting_input',homeExecutionMine:true}
 if(execution&&(!job||job.requestId===execution.requestId)&&job?.status!=='blocked'){
  const mine=execution.actorId===s.c.actor.id
  const phase=execution.phase==='claimed'?'queued':execution.phase
  const modernOnly=['paused','pause_requested','stop_requested','revoked'].includes(phase)
  return {homeExecution:modernOnly&&!s.c.taskExecutionV1?'uncertain':phase,homeExecutionMine:mine,
   ...(mine&&execution.phase==='running'?{homeExecutionRequestId:execution.turnId??execution.requestId}:{})}
 }
 if(personal){
  if(job?.status==='pending_device'||job?.status==='blocked'){
   const phase=job.status==='pending_device'?'queued':job.failure==='missing_input'?'waiting_input':
     job.failure==='execution_stopped'?'stopped':'failed'
   return {homeExecution:phase,homeExecutionMine:personal.owner.contactId===s.human().id}
  }
  const turn=s.db.prepare("SELECT status FROM chat_turns WHERE json_extract(request_json,'$.workTaskId')=? ORDER BY rowid DESC LIMIT 1").get(id)
  if(turn?.status==='queued'||turn?.status==='running'||turn?.status==='waiting_input'||turn?.status==='failed')
   return {homeExecution:turn.status,homeExecutionMine:personal.owner.contactId===s.human().id}
  return {}
 }
 const latest=s.db.prepare("SELECT owner_id,status FROM execution_jobs WHERE kind='capability' AND task_id=? ORDER BY rowid DESC LIMIT 1").get(id)
 if(!latest)return {}
 switch(latest.status){
  case 'queued':case 'running':case 'waiting_input':case 'failed':
   return {homeExecution:latest.status,homeExecutionMine:latest.owner_id===s.c.actor.id}
  case 'interrupted': return {homeExecution:'uncertain',homeExecutionMine:latest.owner_id===s.c.actor.id}
  case 'cancelled': return {homeExecution:'stopped',homeExecutionMine:latest.owner_id===s.c.actor.id}
  case 'succeeded': return {homeExecution:'finished',homeExecutionMine:latest.owner_id===s.c.actor.id}
  default: return {}
 }
}
function card(s:ChatService,key:string,priorityOnly=false,taskHome=false):WorkbenchCard{
 const [source,id]=key.split(':') as [string,string]
 if(source==='work'){
  const w=personalWork(s,id),awaiting=w.allowedActions.includes('accept')||w.allowedActions.includes('activate')||w.allowedActions.includes('review')
  if(w.expandedTeamTaskId)fail('NOT_FOUND')
  const setupLabel=w.status==='ready'&&!w.result?assistantWorkspaceSetupLabel(s,workRow(s,id)):undefined
  const label=setupLabel??(!w.fileDeliverySupported?(w.status==='completed'?'已完成':'待完成'):w.workbenchJob?.status==='pending_device'?'等待桌面工作台':w.workbenchJob?.status==='running'?'桌面工作台已领取':w.workbenchJob?.failure==='missing_input'?'缺少已确认的原件':w.workbenchJob?.status==='blocked'?'文件交付受阻':w.result?.changesRequested?'待修改':w.status==='awaiting_review'?'结果待验收':w.status==='running'?'实际模型处理中':w.status==='completed'?'指定结果已验收':'尚未验收')
  const execution=taskHome&&!w.summaryOnly&&!['cancelled','completed','awaiting_review'].includes(w.status)?homeExecution(s,'personal',id,w):{}
  return WorkbenchCard.parse({id:workbenchCardId(key),source:'personal_task',...(w.personalTodo?{personalTodo:true,todoSource:w.todoSource,dueDate:w.dueDate,timeWindow:w.timeWindow}:{}),taskId:id,title:w.title,goal:w.goal,category:w.status==='completed'||taskHome&&w.status==='cancelled'?'completed':awaiting?'awaiting_me':'ongoing',status:w.status,owner:w.owner,participants:w.participants,summaryOnly:w.summaryOnly,progress:{completed:w.status==='completed'?1:0,total:1,label},result:w.result,conversationId:w.conversationId,version:w.version,updatedAt:w.updatedAt,allowedActions:w.allowedActions,...execution})
 }
 if(source==='schedule'){
  const f=followup(s,id),result=!priorityOnly&&f.lastRun?.outputMessageId?(()=>{try{const m=s.projectedMessage(f.lastRun!.outputMessageId!);return m.text?{messageId:m.id,deliverableId:null,summary:m.text,accepted:false}:null}catch{return null}})():null
  const row=s.db.prepare('SELECT conversation_id FROM personal_followups WHERE id=?').get(id)!
  return WorkbenchCard.parse({id:workbenchCardId(key),source:'followup',taskId:null,title:f.title,goal:f.body,category:f.status==='completed'?'completed':'scheduled',status:f.status,owner:person(s,s.human().id),participants:f.execution?[person(s,f.execution.contactId)]:[],summaryOnly:false,progress:{completed:f.lastRun?1:0,total:f.lastRun?1:0,label:f.delivery},result,conversationId:row.conversation_id,version:f.version,updatedAt:f.updatedAt,allowedActions:f.allowedActions})
 }
 const t=s.c.projection(id,false) as {projection?:string;id:string;title:string;summary?:string;goal?:string;status?:string;visibleStatus?:string;initiatorId:string;leadId?:string|null;reviewerId:string;participantIds?:string[];version:number;updatedAt?:string;allowedActions:string[]}
 const summaryOnly=t.projection==='claim_summary',status=t.status??t.visibleStatus??'awaiting_acceptance',pending=t.allowedActions.some(a=>['decide','claim','review'].includes(a))
 let result:WorkbenchCard['result']=null
 if(!priorityOnly&&!summaryOnly){const d=s.db.prepare('SELECT id FROM deliverables WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(id);if(d){const value=s.c.deliverable(String(d.id));result={messageId:null,deliverableId:value.id,summary:value.summary,accepted:value.review?.decision==='accepted',changesRequested:value.review?.decision==='changes_requested',sources:[],reviewComment:value.review?.comment??null}}}
 const conversation=priorityOnly?undefined:s.db.prepare('SELECT id FROM chat_conversations WHERE EXISTS(SELECT 1 FROM json_each(document,\'$.taskIds\') WHERE value=?) ORDER BY rowid DESC').all(id).find(r=>{try{s.conversation(String(r.id),false);return true}catch{return false}})
 const richTask=taskHome&&!summaryOnly?s.c.task(id):undefined
 const rich=richTask?{completionMode:richTask.completionMode,
  ...(s.db.prepare("SELECT 1 FROM personal_work_tasks WHERE owner_id=? AND json_extract(document,'$.expandedTeamTaskId')=?").get(s.c.actor.id,id)
    ?{hasPrivateHistory:true}:{}),
  ...(['ready','in_progress','changes_requested'].includes(status)?{
   ...homeExecution(s,'research',id),
   homeBlockedByDependency:!s.c.coordination.dependenciesReady(richTask),
  }:{})}:{}
 return WorkbenchCard.parse({id:workbenchCardId(key),source:'research_task',taskId:id,title:t.title,goal:summaryOnly?t.summary??null:t.goal??null,category:status==='completed'||taskHome&&status==='cancelled'?'completed':pending?'awaiting_me':'ongoing',status,owner:person(s,s.human(t.initiatorId).id),participants:[...new Set([t.leadId,...t.participantIds??[]].filter((v):v is string=>!!v))].map(member=>person(s,s.human(member).id)),summaryOnly,progress:{completed:status==='completed'?1:0,total:1,label:status},result,conversationId:conversation?.id??null,version:t.version,updatedAt:t.updatedAt??String(s.c.taskRow(id).created_at),allowedActions:t.allowedActions,...rich})
}
