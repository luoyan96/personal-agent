import { z } from 'zod'
import { Id, Title, Text, Version, Instant, ErrorResponse, errorStatus, data, type TaskStatus } from './models.js'
import { WorkTarget } from './work-context.js'

export const WorkExecutionPhase = z.enum([
  'claimed','running','uncertain','pause_requested','paused','waiting_input','stop_requested',
  'finished','failed','stopped','revoked',
])
export type WorkExecutionPhase = z.infer<typeof WorkExecutionPhase>
// The combined projection on TeamWorkItem remains an open string on the wire
// for compatibility with servers that add states. These are today's known values.
export type TeamWorkProjectedStatus = TaskStatus | WorkExecutionPhase | 'unavailable'
export const FrozenOutcomeMaterialKind = z.enum(['outcome_artifact','outcome_library','outcome_summary'])
export const ExecutionMaterial = z.strictObject({
  kind:z.enum(['artifact','library','local',...FrozenOutcomeMaterialKind.options]), id:Id,
  version:z.union([Version,z.string().regex(/^[a-f0-9]{64}$/)]),
})
export const TaskExecutionConfig = z.strictObject({
  modelId:z.string().min(1).max(200).optional(),
  agentId:Id.optional(),
  pluginIds:z.array(Id).max(2).refine(ids=>new Set(ids).size===ids.length).optional(),
  mode:z.enum(['autonomous','assisted','multi_agent']).optional(),
})
export type TaskExecutionConfig=z.infer<typeof TaskExecutionConfig>
export const ExecutionScope = z.strictObject({
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  goal:z.string().max(8000), taskVersion:Version,
  materials:z.array(ExecutionMaterial).max(100),
  writes:z.literal('task_workspace'),
  tools:z.array(z.string().min(1).max(120)).max(24),
  config:TaskExecutionConfig.optional(),
})
export type ExecutionScope = z.infer<typeof ExecutionScope>
export const ExecutionCheckpoint = z.strictObject({
  question:z.string().trim().min(1).max(800).optional(),
  progress:z.string().trim().min(1).max(2400),
  portable:z.boolean(),
})
export type ExecutionCheckpoint = z.infer<typeof ExecutionCheckpoint>
export const WorkExecution = z.strictObject({
  id: Id, requestId: Id, deviceId: Id, actorId: Id,
  phase: WorkExecutionPhase,
  startedAt: Instant, heartbeatAt: Instant, deadlineAt: Instant,
  rounds: z.number().int().nonnegative(), maxRounds: z.number().int().positive(),
  scope:ExecutionScope.optional(),
  expiresAt:Instant.optional(),
  revision:Version.optional(),
  turnId:Id.optional(),
  retries:z.number().int().nonnegative().max(2).optional(),
  retryable:z.boolean().optional(),
  checkpoint:ExecutionCheckpoint.optional(),
  continuation:z.strictObject({action:z.enum(['resume','answer','retry']),answer:z.string().trim().min(1).max(4000).optional()}).optional(),
  revokedAt:Instant.optional(),
})
export const TeamWorkItem = z.strictObject({
  id: Id, conversationId: Id, sourceMessageId: Id, taskId: Id,
  title: Title, agentContactId: Id, agentName: Title, ownerId: Id, ownerName: Title,
  status: z.string(), deviceOnline: z.boolean(), canOpen: z.boolean(),
  execution: WorkExecution.nullable(),
})
export type WorkExecution = z.infer<typeof WorkExecution>
export type TeamWorkItem = z.infer<typeof TeamWorkItem>
export const taskWorkingFileLimit=10*1024*1024
const workingDigest=z.string().regex(/^[a-f0-9]{64}$/)
export const TaskWorkingFile=z.strictObject({
  id:Id,name:z.string().min(1).max(220),version:Version,sha256:workingDigest,byteLength:z.number().int().positive().max(taskWorkingFileLimit),
  updatedAt:Instant,conflictOf:Id.nullable(),
})
export type TaskWorkingFile=z.infer<typeof TaskWorkingFile>
const workingContent=z.string().min(4).max(13981016).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value=>value.length%4===0)
const empty = z.strictObject({}), id = z.strictObject({id:Id})
const headers = z.strictObject({'Idempotency-Key':z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)})
function route<P extends z.ZodType,Q extends z.ZodType,B extends z.ZodType,R extends z.ZodType>(method:'GET'|'POST',path:string,params:P,query:Q,body:B,response:R,immediate=false) {
  return {method,path:'/api/v1'+path,stage:'TEAM1' as const,implemented:true,access:'session',status:200,
    rule:'Explicit group work, live task and group authority; one durable device execution at a time. Expiry never permits automatic takeover. Service receipts never trigger Agents.',
    idempotent:method==='POST'&&!immediate,request:z.strictObject({params,query,headers:method==='GET'||immediate?empty:headers,body}),response,errors:ErrorResponse,errorStatuses:errorStatus}
}
export const teamWorkRoutes = {
  teamWork:route('GET','/chat/conversations/{id}/team-work',id,empty,z.null(),data(z.array(TeamWorkItem).max(100))),
  createTeamWork:route('POST','/chat/conversations/{id}/team-work',id,empty,z.strictObject({
    sourceMessageId:Id,expectedConversationVersion:Version,
    assignments:z.array(z.strictObject({agentContactId:Id,title:Title,goal:Text})).min(1).max(5),
  }),data(z.array(TeamWorkItem).max(5))),
  workDevice:route('POST','/work/devices/heartbeat',empty,empty,z.strictObject({deviceId:Id}),data(z.strictObject({seenAt:Instant})),true),
  workExecution:route('GET','/work-execution/{kind}/{id}',WorkTarget,empty,z.null(),data(z.strictObject({execution:WorkExecution.nullable(),team:TeamWorkItem.nullable()}))),
  claimWorkExecution:route('POST','/work-execution/{kind}/{id}/claim',WorkTarget,empty,z.strictObject({
    deviceId:Id,requestId:Id,expectedVersion:Version.optional(),scope:ExecutionScope.optional(),expiresAt:Instant.optional(),
  }),data(WorkExecution)),
  reportWorkExecution:route('POST','/work-execution/{kind}/{id}/report',WorkTarget,empty,z.strictObject({
    executionId:Id,deviceId:Id,requestId:Id,phase:z.enum(['claimed','running','uncertain','finished','failed','stopped','paused','waiting_input']),
    turnId:Id.optional(), retryable:z.boolean().optional(), checkpoint:ExecutionCheckpoint.optional(),
  }),data(WorkExecution),true),
  controlWorkExecution:route('POST','/work-execution/{kind}/{id}/control',WorkTarget,empty,z.strictObject({
    executionId:Id,revision:Version,action:z.enum(['pause','resume','stop','revoke','renew','answer','retry']),
    deviceId:Id.optional(),expiresAt:Instant.optional(),answer:z.string().trim().min(1).max(4000).optional(),
  }),data(WorkExecution)),
  verifyExecutionOutput:route('POST','/work-execution/{kind}/{id}/output-access',WorkTarget,empty,z.strictObject({
    requestId:Id,deviceId:Id,
  }),data(z.strictObject({allowed:z.literal(true)})),true),
  taskWorkingFiles:route('GET','/work/tasks/{kind}/{id}/files',WorkTarget,empty,z.null(),
    data(z.strictObject({files:z.array(TaskWorkingFile).max(200),canWrite:z.boolean()}))),
  taskWorkingFileContent:route('GET','/work/tasks/{kind}/{id}/files/{fileId}',WorkTarget.extend({fileId:Id}),
    z.strictObject({version:z.coerce.number().int().positive()}),z.null(),data(z.strictObject({file:TaskWorkingFile,contentBase64:workingContent}))),
  saveTaskWorkingFile:route('POST','/work/tasks/{kind}/{id}/files',WorkTarget,empty,z.strictObject({
    name:z.string().min(1).max(220),base:z.strictObject({id:Id,version:Version}).nullable(),contentBase64:workingContent,
  }),data(z.strictObject({file:TaskWorkingFile,head:TaskWorkingFile}))),
} as const
