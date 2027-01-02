import {z} from 'zod'
import {Id,Title,Text,Version,Instant,ErrorResponse,errorStatus,data,page,WorkbenchArtifactFormat,WorkResultSource,DateValue,Dependency,TaskCompletionMode} from './models.js'
import {Contact,Conversation} from './chat.js'
import {LearnedSourceFiles} from './library-learning.js'
import { PersonalTodoPlan, TaskProgressEntry, TaskProgressInput, TaskReference } from './task-progress.js'
import {WorkbenchSetupGrant,WorkspaceSetupOriginal,WorkspaceSetupChatOriginal} from './workbench-setup.js'
export {WorkbenchSetupGrant,WorkspaceSetupChatOriginal,workbenchHtmlEditMaxBytes} from './workbench-setup.js'
export {WorkResultSource} from './models.js'

export const WorkspacePerson=z.strictObject({contactId:Id,displayName:Title,kind:z.enum(['human','agent']),status:z.enum(['invited','accepted','declined','revoked'])})
export const WorkbenchJobFailure=z.enum(['missing_input','missing_output','invalid_output','execution_failed','execution_stopped','authority_changed','unsupported_input'])
export const WorkbenchJob=z.strictObject({
 requestId:Id,status:z.enum(['pending_device','running','awaiting_review','completed','cancelled','blocked']),
 format:WorkbenchArtifactFormat.or(z.literal('html')),instructions:Text,acceptanceCriteria:z.string().trim().min(1).max(1000),
 delegation:z.literal(true).optional(),
 authorizationRequired:z.literal(true).optional(),
 outputFilename:z.string().min(1).max(180).refine(value=>!/[<>:"/\\|?*\x00-\x1f]/u.test(value)).optional(),
 chatSource:WorkspaceSetupChatOriginal.optional(),
 sourcePdfPages:z.array(z.number().int().min(1).max(200)).max(200).optional(),
 chatSourceExcerpts:z.array(z.strictObject({pageNumber:z.number().int().min(1).max(200),text:z.string().min(1).max(2000)})).max(3).optional(),
 sourceFiles:z.array(z.strictObject({id:Id,version:Version,sha256:z.string().regex(/^[a-f0-9]{64}$/)})).max(5).optional(),
 failure:WorkbenchJobFailure.optional(),
})
export type WorkbenchJob=z.infer<typeof WorkbenchJob>
export const WorkResult=z.strictObject({messageId:Id.nullable(),deliverableId:Id.nullable(),summary:Text,accepted:z.boolean(),changesRequested:z.boolean().default(false),sources:z.array(WorkResultSource).max(5).default([]),learnedSources:LearnedSourceFiles.optional(),reviewComment:z.string().max(8000).nullable().default(null)})
export const PersonalTaskTime = z.strictObject({
 text: z.string().trim().min(1).max(120),
 range: z.strictObject({start: z.iso.date(), end: z.iso.date()}).refine(value=>value.start<=value.end).nullable(),
})
export type PersonalTaskTime=z.infer<typeof PersonalTaskTime>
const todoFields = {
  personalTodo: z.literal(true).optional(),
  todoSource: z.enum(['manual','assistant']).optional(),
  dueDate: z.iso.date().nullable().optional(),
  personalWorkspace: z.literal(true).optional(),
  timeWindow: PersonalTaskTime.optional(),
}
export const FirstPersonalExecution=z.strictObject({requestId:Id,taskVersion:Version})
const todoTitle = Title.trim().min(1)
const todoNotes = z.string().max(8000)
export const PersonalWorkStatus=z.enum(['proposed','ready','running','blocked','awaiting_review','completed','cancelled'])
export type PersonalWorkStatus=z.infer<typeof PersonalWorkStatus>
export const PersonalWorkTask=z.strictObject({id:Id,title:Title,goal:Text.nullable(),owner:WorkspacePerson,participants:z.array(WorkspacePerson).max(100),status:PersonalWorkStatus,summaryOnly:z.boolean(),...todoFields,outcomeFollowUp:z.literal(true).optional(),firstExecution:FirstPersonalExecution.optional(),expandedTeamTaskId:Id.optional(),notes:todoNotes.optional(),progressEntries:z.array(TaskProgressEntry).max(200).optional(),planItems:PersonalTodoPlan.optional(),references:z.array(TaskReference).max(20).optional(),fileDeliverySupported:z.boolean().default(false),workbenchJob:WorkbenchJob.optional(),conversationId:Id.nullable(),sourceConversationId:Id.nullable(),sourceMessageId:Id.nullable(),agentContactId:Id.nullable(),turnId:Id.nullable(),result:WorkResult.nullable(),version:Version,createdAt:Instant,updatedAt:Instant,allowedActions:z.array(z.enum(['activate','accept','decline','run','submit','review','cancel','invite','complete','edit','reopen'])).max(8)})
export const WorkbenchCard=z.strictObject({id:Id,...todoFields,source:z.enum(['research_task','personal_task','followup']),taskId:Id.nullable(),title:Title,goal:Text.nullable(),category:z.enum(['ongoing','awaiting_me','completed','scheduled']),status:z.string().max(80),owner:WorkspacePerson,participants:z.array(WorkspacePerson).max(100),summaryOnly:z.boolean(),progress:z.strictObject({completed:z.number().int().nonnegative(),total:z.number().int().nonnegative(),label:z.string().max(200)}),result:WorkResult.nullable(),conversationId:Id.nullable(),version:Version,updatedAt:Instant,allowedActions:z.array(z.string().max(80)).max(20),
 homeExecution:z.enum(['queued','running','uncertain','waiting_input','failed','finished','stopped','paused','pause_requested','stop_requested','revoked']).optional(),
 homeExecutionMine:z.boolean().optional(),
 homeExecutionRequestId:Id.optional(),
 homeBlockedByDependency:z.boolean().optional(),
 hasPrivateHistory:z.literal(true).optional(),
 completionMode:TaskCompletionMode.optional(),
})
export const TaskHomeLayout=z.enum(['list','matrix'])
export const TaskClassificationMode=z.enum(['automatic','suggest','off'])
export type TaskClassificationMode=z.infer<typeof TaskClassificationMode>
const TaskHomePlanKey=z.string().regex(/^(personal_task|research_task):[A-Za-z0-9_-]{1,96}$/)
const TaskHomeDay=z.iso.date()
export const TaskHomePreferences=z.strictObject({defaultLayout:TaskHomeLayout.nullable(),day:TaskHomeDay,plans:z.array(TaskHomePlanKey).max(1000),classificationMode:TaskClassificationMode.optional()})
export type TaskHomePreferences=z.infer<typeof TaskHomePreferences>
const expandWork=z.string().trim().min(1).max(8000)
const CollaborationSelection=z.strictObject({
 planIds:z.array(Id).max(100),
 referenceIndices:z.array(z.number().int().min(0).max(19)).max(20),
 progress:z.array(z.strictObject({id:Id,version:Version})).max(20),
 includeTimeWindow:z.boolean(),
})
export const PersonalCollaborationPlan=z.strictObject({
 steps:PersonalTodoPlan,
 references:z.array(TaskReference).max(20),
 progress:z.array(z.strictObject({text:TaskProgressInput.shape.text,updatedAt:Instant})).max(20),
 timeWindow:PersonalTaskTime.optional(),
})
export type PersonalCollaborationPlan=z.infer<typeof PersonalCollaborationPlan>
export const ExpandPersonalTodo=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('personal'),expectedVersion:Version,goal:expandWork}),
 z.strictObject({kind:z.literal('team'),expectedVersion:Version,labId:Id,goal:expandWork,leadId:Id.optional(),reviewerId:Id.optional(),deadline:DateValue.optional(),completionMode:TaskCompletionMode,deliverable:expandWork.optional(),acceptanceCriteria:expandWork.optional(),dependencies:z.array(Dependency).max(20).optional(),share:CollaborationSelection.optional()})
  .refine(input=>input.completionMode==='direct' ? !input.deliverable&&!input.acceptanceCriteria&&!input.reviewerId : !!input.deliverable&&!!input.acceptanceCriteria,'Provide delivery and review criteria only for formal review'),
])
export const PriorityQuadrant=z.enum(['urgent_important','important_not_urgent','urgent_not_important','neither'])
export type PriorityQuadrant=z.infer<typeof PriorityQuadrant>
export const PriorityEstimate=z.number().int().min(1).max(600000)
const priorityOrigin=z.enum(['manual','ai','unclassified'])
export const PersonalPriority=z.strictObject({
 cardId:Id,taskId:Id.nullable(),source:WorkbenchCard.shape.source,quadrant:PriorityQuadrant.nullable(),
 estimatedMinutes:PriorityEstimate.nullable(),progressPercent:z.number().int().min(0).max(100).nullable(),
 origin:priorityOrigin,estimatedMinutesOrigin:priorityOrigin,reason:z.string().min(1).max(200).nullable(),stale:z.boolean(),version:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
 suggestedQuadrant:PriorityQuadrant.optional(),
})
export type PersonalPriority=z.infer<typeof PersonalPriority>
export const PriorityRefresh=z.strictObject({status:z.enum(['updated','current','unavailable','busy']),remaining:z.number().int().nonnegative()})
export type PriorityRefresh=z.infer<typeof PriorityRefresh>
export const CapabilityPublication=z.strictObject({id:Id,contactId:Id,status:z.enum(['published','withdrawn']),contact:Contact,tags:z.array(z.string().trim().min(1).max(40)).max(8),version:Version,createdAt:Instant,updatedAt:Instant,allowedActions:z.array(z.enum(['publish','withdraw'])).max(2)})
export type PersonalWorkTask=z.infer<typeof PersonalWorkTask>
export type WorkbenchCard=z.infer<typeof WorkbenchCard>
export type CapabilityPublication=z.infer<typeof CapabilityPublication>
const empty=z.strictObject({}),id=z.strictObject({id:Id}),headers=z.strictObject({'Idempotency-Key':z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)}),pagination=z.strictObject({cursor:z.string().max(2048).optional(),limit:z.number().int().min(1).max(100).default(30)})
const fileEditProtocol=z.strictObject({edit:z.enum(['html-v1','files-v1']).optional()})
const workbenchSetupProtocol=fileEditProtocol.extend({originals:z.enum(['chat-v1','chat-v2']).optional()})
const workbenchLearnedGuidance = data(z.string().max(25000).nullable())
const workbenchResearchGuidance = z.array(z.strictObject({
 selection:z.strictObject({groupId:Id,skillId:Id,moduleId:Id.optional()}),
 documents:z.array(z.strictObject({kind:z.enum(['skill','module','reference']),path:z.string().min(1).max(256),content:z.string().max(14000)})).min(1).max(8),
 truncated:z.boolean(),
})).max(2)
function route<P extends z.ZodType,Q extends z.ZodType,B extends z.ZodType,R extends z.ZodType>(method:'GET'|'POST',path:string,params:P,query:Q,body:B,response:R,status:number,rule:string,idempotent=method!=='GET'){return {method,path:'/api/v1'+path,stage:'CHAT1' as const,implemented:true,access:'session',status,rule,idempotent,request:z.strictObject({params,query,headers:idempotent?headers:empty,body}),response,errors:ErrorResponse,errorStatuses:errorStatus}}
export const workspaceRoutes={
 workbench:route('GET','/me/workbench',empty,pagination.extend({category:z.enum(['all','ongoing','awaiting_me','completed','scheduled']).default('all'),taskHome:z.literal('v1').optional()}),z.null(),page(WorkbenchCard),200,'Aggregate authorized research tasks, durable personal work and actual schedules. taskHome=v1 also reads cancelled tasks and current authorized execution/dependency facts.'),
 taskHomePreferences:route('GET','/me/task-home',empty,z.strictObject({day:TaskHomeDay}),z.null(),data(TaskHomePreferences),200,'Read current account task landing view and personal plans for one calendar date.'),
 updateTaskHomePreferences:route('POST','/me/task-home',empty,empty,z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('default'),day:TaskHomeDay,layout:TaskHomeLayout}),
  z.strictObject({action:z.literal('classification'),day:TaskHomeDay,mode:TaskClassificationMode}),
  z.strictObject({action:z.literal('plan'),day:TaskHomeDay,task:TaskHomePlanKey,planned:z.boolean()}),
 ]),data(TaskHomePreferences),200,'Update one current-account preference or personal plan without changing task status or deadlines.'),
 personalPriorities:route('GET','/me/priorities',empty,pagination.extend({limit:z.number().int().min(1).max(100).default(100)}),z.null(),page(PersonalPriority),200,'Current account personal priority overlay for its authorized workbench tasks and schedules. Includes unclassified cards and rechecks access on every page.'),
 updatePersonalPriority:route('POST','/me/priorities',empty,empty,z.strictObject({cardId:Id,expectedVersion:PersonalPriority.shape.version,quadrant:PriorityQuadrant.nullable().optional(),estimatedMinutes:PriorityEstimate.nullable().optional(),progressPercent:PersonalPriority.shape.progressPercent.optional()}).refine(value=>value.quadrant!==undefined||value.estimatedMinutes!==undefined||value.progressPercent!==undefined,'At least one priority field is required'),data(PersonalPriority),200,'Versioned owner-only overlay. Omission preserves a field, null clears that manual override. Never changes task execution, shared status or acceptance.'),
 refreshPersonalPriorities:route('POST','/me/priorities/refresh',empty,empty,empty,data(PriorityRefresh),200,'Refresh a bounded batch of stale private priority suggestions using the authorized account model. No task actions. Missing model returns unavailable.'),
 assistantWorkbenchJobs:route('GET','/me/workbench-jobs',empty,fileEditProtocol,z.null(),data(z.array(z.strictObject({taskId:Id,requestId:Id})).max(50)),200,'Owner-only bounded list of pending or recoverable desktop jobs. Personal file delegations require edit=files-v1. Existing HTML edits also support edit=html-v1.'),
 assistantWorkbenchSetups:route('GET','/me/workbench-setups',empty,workbenchSetupProtocol.extend({deviceId:Id}),z.null(),data(z.array(z.strictObject({taskId:Id,requestId:Id})).max(20)),200,'Current owner and installation only. Queues task workspace creation and the transfer of a specifically identified, authorized original. Does not execute a model or accept a result.'),
 updateAssistantWorkbenchSetup:route('POST','/work/tasks/{id}/workbench-setup',id,workbenchSetupProtocol,z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('claim'),requestId:Id,deviceId:Id}),
  z.strictObject({action:z.literal('ready'),requestId:Id,deviceId:Id,claimToken:Id,sourceSha256:WorkspaceSetupOriginal.shape.sha256.optional()}),
 ]),data(WorkbenchSetupGrant),200,'Reauthorize the task, original, request generation and desktop lease. A workspace receipt means the local workspace was prepared, never a file delivery or task completion.'),
 assistantWorkbenchChatSource:route('GET','/work/tasks/{id}/workbench-setup/chat-original/{messageId}',z.strictObject({id:Id,messageId:Id}),workbenchSetupProtocol,z.null(),data(WorkspaceSetupChatOriginal),200,'Recheck the current task authorization of an identified owner chat original without returning file contents. HTML sources require originals=chat-v2.'),
 assistantWorkbenchChatSourceContent:route('POST','/work/tasks/{id}/workbench-setup/chat-original',id,empty,z.strictObject({requestId:Id,deviceId:Id,claimToken:Id}),z.instanceof(Uint8Array),200,'Return the original bytes for one authorized owner chat upload after checking the active task and setup lease.',false),
 assistantWorkbenchLearnedGuidance:route('POST','/work/tasks/{id}/workbench-learned-guidance',id,empty,z.strictObject({requestId:Id,deviceId:Id,researchSkills:z.literal('catalog-v1').optional()}),workbenchLearnedGuidance.extend({researchGuidance:workbenchResearchGuidance.optional()}),200,'Select private learned guidance and opt-in bundled research methods for an active owner-authorized desktop execution. Recheck task, device and source revisions before returning.',false),
 standaloneWorkbenchLearnedGuidance:route('POST','/me/workbench-learned-guidance',empty,empty,z.union([
  z.strictObject({request:z.string().trim().min(1).max(4000),selection:z.literal('live-v1').optional()}),
  z.strictObject({selectionId:z.uuidv4()}),
 ]),workbenchLearnedGuidance.extend({selectionId:z.uuidv4().optional(),
  availability:z.enum(['no_match','model_unavailable','authorization_changed']).optional(),
 }),200,'Select applicable authorized team and private methods for the standalone workbench. live-v1 issues an opaque single-use decision. Redeeming it rechecks account, model selection and source revisions before returning guidance.',false),
 personalWorkTask:route('GET','/work/tasks/{id}',id,empty,z.null(),data(PersonalWorkTask),200,'Owner or invited participant only; invitation exposes title and participation summary, not goal/results until accepted.'),
 confirmAssistantWorkbenchJob:route('POST','/work/tasks/{id}/workbench-authorization',id,empty,z.strictObject({expectedVersion:Version,requestId:Id}),data(PersonalWorkTask),200,'Confirm the exact owner-only assistant workbench goal and input selection before this request can be claimed by the desktop.'),
 createPersonalTodo:route('POST','/work/todos',empty,empty,z.strictObject({title:todoTitle,quadrant:PriorityQuadrant.optional(),workspace:z.strictObject({goal:expandWork,firstRequestId:Id.optional()}).optional()}),data(PersonalWorkTask),201,'Create a private to-do. An optional workspace goal and confirmed first request are saved with creation. The desktop device claims the confirmed request separately.'),
 expandPersonalTodo:route('POST','/work/tasks/{id}/expand',id,empty,ExpandPersonalTodo,data(PersonalWorkTask),200,'Owner expands a private active task in place. Team expansion uses the same task ID, sharing only title and supplied fields and preserving private history under its original ACL.'),
 personalCollaborationPlan:route('GET','/work/team-tasks/{id}/shared-plan',id,empty,z.null(),data(PersonalCollaborationPlan.nullable()),200,'Read selected snapshots from personal task conversion after a full team-task access check. Private notes, original file rights and chat history are excluded.'),
 updatePersonalTodo:route('POST','/work/tasks/{id}/todo',id,empty,z.strictObject({expectedVersion:Version,title:todoTitle,dueDate:z.iso.date().nullable(),notes:todoNotes,planItems:PersonalTodoPlan.optional(),references:z.array(TaskReference).max(20).optional(),timeExpression:PersonalTaskTime.shape.text.nullable().optional()}),data(PersonalWorkTask),200,'Owner edits a versioned active to-do. Calendar ranges preserve the supplied words and do not schedule reminders. Omitted fields are preserved.'),
 createPersonalTodoProgress:route('POST','/work/tasks/{id}/todo/progress',id,empty,TaskProgressInput,data(PersonalWorkTask),201,'Owner records independent progress on an active private to-do.'),
 updatePersonalTodoProgress:route('POST','/work/tasks/{id}/todo/progress/{entryId}',id.extend({entryId:Id}),empty,TaskProgressInput.extend({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner edits their own active private to-do progress entry at the exact entry version.'),
 deletePersonalTodoProgress:route('POST','/work/tasks/{id}/todo/progress/{entryId}/delete',id.extend({entryId:Id}),empty,z.strictObject({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner removes their own private to-do progress entry at the exact entry version.'),
 reopenPersonalTodo:route('POST','/work/tasks/{id}/reopen',id,empty,z.strictObject({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner reopens a completed personal to-do without changing its source.'),
 completePersonalTodo:route('POST','/work/tasks/{id}/complete',id,empty,z.strictObject({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner marks an active personal to-do complete at its exact version. Does not accept or create a deliverable.'),
 createPersonalWorkTask:route('POST','/work/tasks',empty,empty,z.strictObject({title:Title,goal:Text,contactIds:z.array(Id).max(99),agentContactId:Id.nullable().default(null)}),data(PersonalWorkTask),201,'Create an owned proposal with accepted human contacts or owned local Agents. Creates no model call, chat membership or research-material grant.'),
 activatePersonalWorkTask:route('POST','/work/tasks/{id}/activate',id,empty,z.strictObject({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner confirms task and activates its pending participation requests. Creates no conversation or group membership.'),
 decidePersonalWorkTask:route('POST','/work/tasks/{id}/participation',id,empty,z.strictObject({expectedVersion:Version,decision:z.enum(['accept','decline'])}),data(PersonalWorkTask),200,'Current human accepts only their own task participation. Task participation carries no chat membership.'),
 invitePersonalWorkContact:route('POST','/work/tasks/{id}/invite',id,empty,z.strictObject({expectedVersion:Version,contactId:Id}),data(PersonalWorkTask),200,'Owner invites an accepted human contact into the task or adds an owned local Agent. This action does not alter chat memberships.'),
 runPersonalWorkTask:route('POST','/work/tasks/{id}/run',id,empty,z.strictObject({expectedVersion:Version,agentContactId:Id}),data(PersonalWorkTask),200,'Explicit local Agent run with a bounded 4000/90 budget. New tasks use an owned Agent in a private execution context. Historical tasks with an authorized direct Agent conversation can reuse it.'),
 submitPersonalWorkResult:route('POST','/work/tasks/{id}/result',id,empty,z.strictObject({expectedVersion:Version,text:Text,sources:z.array(WorkResultSource).max(5).optional(),workbenchRequestId:Id.optional()}),data(PersonalWorkTask),200,'Submit an immutable task result for owner review. A desktop request must match the current owner job, a finished execution, and its linked task-scoped output.'),
 blockAssistantWorkbenchJob:route('POST','/work/tasks/{id}/workbench-job/blocked',id,empty,z.strictObject({workbenchRequestId:Id,reason:z.enum(['missing_output','invalid_output','unsupported_input'])}),data(WorkbenchJob),200,'Owner records an unsupported HTML original or a terminal desktop run with missing or invalid output. No result or completion is created.'),
 reviewPersonalWorkResult:route('POST','/work/tasks/{id}/review',id,empty,z.union([
   z.strictObject({expectedVersion:Version,messageId:Id,decision:z.enum(['accept','request_changes']),comment:z.string().trim().max(8000).optional()}),
   z.strictObject({expectedVersion:Version,deliverableId:Id,decision:z.enum(['accept','request_changes']),comment:z.string().trim().max(8000).optional()}),
 ]),data(PersonalWorkTask),200,'Owner reviews the current exact task delivery or authorized historical message result. Acceptance marks the task completed.'),
 personalWorkContent:route('GET','/work/tasks/{id}/content/{contentId}',id.extend({contentId:Id}),empty,z.null(),data(z.strictObject({id:Id,kind:z.enum(['deliverable','review']),text:Text})),200,
  'The task owner or a currently authorized participant can read this immutable task submission or review.'),
 cancelPersonalWorkTask:route('POST','/work/tasks/{id}/cancel',id,empty,z.strictObject({expectedVersion:Version}),data(PersonalWorkTask),200,'Owner cancellation fences active associated turns and preserves messages, usage and results.'),
 capabilityPublications:route('GET','/capability-square',empty,pagination.extend({view:z.enum(['public','mine']).default('public'),kind:z.enum(['all','human','agent']).default('all'),search:z.string().max(100).default('')}),z.null(),page(CapabilityPublication),200,'Only explicitly published, currently active owner capability profiles across spaces. No private memories, conversations or connection credentials. Current relationship actions are reprojected.'),
 capabilityPublication:route('GET','/capability-square/{id}',id,empty,z.null(),data(CapabilityPublication),200,'Published public profile; withdrawn is owner-only. Adding and chatting reuse actual contact request/accept/direct routes.'),
 publishCapability:route('POST','/capability-square',empty,empty,z.strictObject({contactId:Id,expectedVersion:z.number().int().nonnegative(),tags:z.array(z.string().trim().min(1).max(40)).max(8)}),data(CapabilityPublication),200,'Owner explicitly publishes current own human or personal Agent profile; expectedVersion0 creates, otherwise updates/re-publishes. No implicit publication on registration/import.'),
 withdrawCapability:route('POST','/capability-square/{id}/withdraw',id,empty,z.strictObject({expectedVersion:Version}),data(CapabilityPublication),200,'Owner withdraws discovery immediately including old cursors; existing accepted relationships remain independently managed.'),
 socialConversation:route('GET','/work/tasks/{id}/conversation',id,empty,z.null(),data(Conversation),200,'Current joined human only; pending task/group invitation cannot read history. Social membership does not expand research task or material ACL.'),
} as const
