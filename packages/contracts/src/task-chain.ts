import { TeamHandoffOptions, TeamTreePreview } from './team-task-tree.js'
import { z } from 'zod'
import { Id, Instant, Text, Title, Version, ErrorResponse, errorStatus, data } from './models.js'
import { TaskProgressEntry } from './task-progress.js'

/**
 * Task chains are short execution records for a plan or personal work task.
 * They reference task facts and do not hold a second task-status authority.
 */
export const TaskChainScope = z.enum(['personal', 'lab'])
export type TaskChainScope = z.infer<typeof TaskChainScope>

export const TaskChain = z.strictObject({
  id: Id,
  scope: TaskChainScope,
  ownerId: Id,
  labId: Id.nullable(),
  unitId: Id,
  sourceVersion: Version,
  version: Version,
  createdAt: Instant,
  updatedAt: Instant,
})
export type TaskChain = z.infer<typeof TaskChain>

/** Display categories derived from source task status. Source status stays in nodes. */
export const TaskChainDisplayStatus = z.enum([
  'pending',
  'active',
  'blocked',
  'in_review',
  'changes_requested',
  'completed',
  'cancelled',
])
export type TaskChainDisplayStatus = z.infer<typeof TaskChainDisplayStatus>

export const TaskChainContentRefKind = z.enum(['deliverable', 'artifact', 'review', 'task_event', 'change_proposal', 'message'])
export const TaskChainContentRef = z.strictObject({
  kind: TaskChainContentRefKind,
  id: Id,
  version: Version.nullable(),
  label: Title.nullable(),
})
export type TaskChainContentRef = z.infer<typeof TaskChainContentRef>

export const TaskChainPoint = z.strictObject({
  id: Id,
  chainId: Id,
  seq: z.number().int().positive(),
  occurredAt: Instant,
  actorId: Id.nullable(),
  action: z.string().trim().min(1).max(80),
  nodeRef: Id.nullable(),
  fromStatus: z.string().trim().min(1).max(80).nullable(),
  toStatus: z.string().trim().min(1).max(80).nullable(),
  sourceKind: z.string().trim().min(1).max(64),
  sourceId: Id.nullable(),
  sourceVersion: Version.nullable(),
  detail: z.string().trim().min(1).max(2000),
  contentRefs: z.array(TaskChainContentRef).max(101).optional(),
  progress: TaskProgressEntry.optional(),
})
export type TaskChainPoint = z.infer<typeof TaskChainPoint>

export const TaskChainNode = z.strictObject({
  id: Id,
  title: Title,
  status: z.string().trim().min(1).max(80),
  displayStatus: TaskChainDisplayStatus,
  ownerId: Id.nullable(),
  dependsOn: z.array(Id).max(100),
  summaryOnly: z.boolean(),
})
export type TaskChainNode = z.infer<typeof TaskChainNode>

export const TaskChainEdgeKind = z.enum(['decomposes', 'depends_on', 'produces', 'supersedes'])
export const TaskChainEdge = z.strictObject({
  from: Id,
  to: Id,
  kind: TaskChainEdgeKind,
})
export type TaskChainEdge = z.infer<typeof TaskChainEdge>

export const TaskChainStatusCounts = z.strictObject({
  pending: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  inReview: z.number().int().nonnegative(),
  changesRequested: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
})
export type TaskChainStatusCounts = z.infer<typeof TaskChainStatusCounts>

export const TaskChainHeader = z.strictObject({
  title: Title.nullable(),
  goal: Text.nullable(),
  memberIds: z.array(Id).max(100),
  statusCounts: TaskChainStatusCounts,
  updatedAt: Instant,
  teamSummary: z.strictObject({
    visibleTaskCount: z.number().int().nonnegative(),
    summaryOnlyCount: z.number().int().nonnegative(),
    acceptedTaskCount: z.number().int().nonnegative(),
    progressCount: z.number().int().nonnegative(),
    latestProgressAt: Instant.nullable(),
  }).optional(),
})
export type TaskChainHeader = z.infer<typeof TaskChainHeader>

export const maxTaskChainNodes = 100
export const TaskChainRoute = z.strictObject({
  nodes: z.array(TaskChainNode).max(maxTaskChainNodes),
  edges: z.array(TaskChainEdge).max(10000),
  nodesTruncated: z.literal(true).optional(),
  points: z.array(TaskChainPoint).max(200),
  nextBeforeSeq: z.number().int().positive().nullable(),
  nextBeforePoint: z.string().max(200).nullable().optional(),
})
export type TaskChainRoute = z.infer<typeof TaskChainRoute>

export const TaskChainIndex = z.strictObject({
  id: Id,
  scope: TaskChainScope,
  unitId: Id,
  version: Version,
  header: TaskChainHeader,
})
export type TaskChainIndex = z.infer<typeof TaskChainIndex>

export const TaskChainDetail = TaskChainIndex.extend({
  route: TaskChainRoute,
  teamDraft: TeamTreePreview.optional(),
  teamHandoff: TeamHandoffOptions.optional(),
  assistantSteps: z.array(z.strictObject({
    id: Id,
    title: Title,
    status: z.string(),
    linkedTask: z.strictObject({id: Id, scope: TaskChainScope}).optional(),
  })).optional(),
})
export type TaskChainDetail = z.infer<typeof TaskChainDetail>

const empty = z.strictObject({})
const taskChainParams = z.strictObject({ id: Id })
const taskChainListQuery = z.strictObject({
  scope: TaskChainScope.optional(),
  limit: z.number().int().min(1).max(100).default(30),
  teamHistory: z.literal('v2').optional(),
})
const taskChainDetailQuery = z.strictObject({
  taskScope: TaskChainScope.optional(),
  view: z.literal('chain').optional(),
  prepareTeamDraft: z.literal('1').optional(),
  teamDraftMode: z.literal('handoff').optional(),
  beforeSeq: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).default(200),
  teamHistory: z.literal('v2').optional(),
  beforePoint: z.string().max(200).refine(value => {
    const [at, id, ...rest] = value.split('|')
    return !rest.length && Instant.safeParse(at).success && Id.safeParse(id).success
  }).optional(),
}).refine(query => !query.prepareTeamDraft || query.taskScope === 'personal' && query.view === 'chain')
  .refine(query => !query.teamDraftMode || query.prepareTeamDraft === '1')
  .refine(query => (!query.beforePoint || ((query.teamHistory === 'v2' || query.view === 'chain') && query.taskScope !== 'personal')) && !(query.beforePoint && query.beforeSeq))
export type TaskChainDetailQuery = z.input<typeof taskChainDetailQuery>

export const taskChainRoutes = {
  taskChains: {
    method: 'GET' as const,
    path: '/api/v1/task-chains',
    stage: 'TASKCHAIN1' as const,
    status: 200,
    access: 'session',
    implemented: true,
    idempotent: false,
    rule: 'Current session only. Return only chains with a visible unit: plan owner or current task ACL; personal owner or current participant visibility. Personal to-dos, including those without older chain records, appear only for their owner. Summary-only members receive limited nodes without private fields or history. With teamHistory=v2, include visible confirmed plans even if their v1 chain was never recorded and report authorized team summary counts.',
    request: z.strictObject({ params: empty, query: taskChainListQuery, headers: empty, body: z.null() }),
    response: data(z.array(TaskChainIndex).max(100)),
    errors: ErrorResponse,
    errorStatuses: errorStatus,
  },
  taskChain: {
    method: 'GET' as const,
    path: '/api/v1/task-chains/{id}',
    stage: 'TASKCHAIN1' as const,
    status: 200,
    access: 'session',
    implemented: true,
    idempotent: false,
    rule: 'Current session and current source authority. With taskScope, id identifies a task and history defaults to that task. With view=chain, eligible team tasks include the original plan and visible tasks under the same team project, with nodesTruncated if additional project tasks are available. Points are paged newest first and returned in ascending order. Team plan title and goal are plan-owner-only; task ACL filters nodes, edges, points and referenced content before pagination. For teamHistory=v2 or team view=chain, authoritative progress, actions, proposals, submissions and decisions share a stable beforePoint cursor. Progress remains restricted to current full-access participants. Personal goals and results are hidden for summary-only participation, and owner-authorized assistant steps may appear with personal view=chain. With taskScope=personal and view=chain, prepareTeamDraft=1 may return a signed title-only team-tree draft requiring explicit confirmation. Opt-in teamDraftMode=handoff includes current lab members and step suggestions based on published capability matches. Missing visibility is NOT_FOUND.',
    request: z.strictObject({ params: taskChainParams, query: taskChainDetailQuery, headers: empty, body: z.null() }),
    response: data(TaskChainDetail),
    errors: ErrorResponse,
    errorStatuses: errorStatus,
  },
} as const
