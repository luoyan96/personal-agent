import { z } from 'zod'
import { DateValue, ErrorResponse, Id, Instant, Title, Version, data, errorStatus } from './models.js'

const empty = z.strictObject({})
const keyed = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const id = z.strictObject({ id: Id })
const project = id.extend({ projectId: Id })
const scope = empty.extend({ projectId: Id.optional() })
const snapshotToken = z.string().min(1).max(2048)
const target = z.strictObject({ id: Id, title: Title, linked: z.boolean(), canChange: z.boolean() })
const associationChange = z.strictObject({ targetId: Id, linked: z.boolean() })
export const TeamProjectTaskReference = z.strictObject({ taskId: Id, projectId: Id })
export type TeamProjectTaskReference = z.infer<typeof TeamProjectTaskReference>
export const TeamProjectChange = z.strictObject({
  kind: z.enum(['accepted_outcome', 'dependency', 'deadline', 'decision', 'progress']),
  taskId: Id,
  taskTitle: Title,
  projectIds: z.array(Id),
  detail: z.string().min(1).max(8000),
  source: z.strictObject({
    kind: z.enum(['delivery', 'task', 'change_proposal', 'progress_entry', 'task_event', 'research_record']),
    id: Id,
    version: Version,
    revision: Version.optional(),
    relatedTaskId: Id.optional(),
  }),
  at: Instant.nullable(),
  deadline: DateValue.optional(),
})
export type TeamProjectChange = z.infer<typeof TeamProjectChange>

function route<M extends 'GET' | 'POST', P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  method: M, path: string, params: P, query: Q, body: B, response: R, rule: string,
) {
  const headers = (method === 'POST' ? keyed : empty) as M extends 'POST' ? typeof keyed : typeof empty
  return { method, path: `/api/v1${path}`, stage: 'PROJECT2' as const, implemented: true, access: 'session',
    status: 200, rule, idempotent: method === 'POST', request: z.strictObject({ params, query, body, headers }),
    response, errors: ErrorResponse, errorStatuses: errorStatus }
}

const taskPath = '/tasks/{id}/research-references'
const projectPath = '/labs/{id}/projects/{projectId}/groups'
const changesPath = '/labs/{id}/project-changes'
const changed = data(z.strictObject({ saved: z.literal(true) }))
export const teamProjectCollaborationRoutes = {
  labProjectTaskReferences: route('GET', '/labs/{id}/project-task-references', id,
    empty.extend({ snapshot: snapshotToken }), z.null(),
    data(z.strictObject({ references: z.array(TeamProjectTaskReference).max(4000), truncated: z.boolean() })),
    'Read independent project associations for fully authorized tasks in the same team workspace snapshot.'),
  taskResearchReferences: route('GET', taskPath, id, empty, z.null(), data(z.strictObject({
    primaryProject: target.pick({ id: true, title: true }).nullable(), projects: z.array(target),
    outcomes: z.array(target.extend({ revision: Version })),
  })), 'Read the primary affiliation and project or archived outcome references. Recheck both sides on every read.'),
  changeTaskResearchReference: route('POST', taskPath, id, empty,
    associationChange.extend({ kind: z.enum(['project', 'outcome']) }), changed,
    'Authorized task initiator or lead. Add or remove a reference without moving or copying the source task.'),
  projectGroupReferences: route('GET', projectPath, project, empty, z.null(), data(z.array(target)),
    'A project reference reveals only groups the viewer still belongs to.'),
  changeProjectGroupReference: route('POST', projectPath, project, empty, associationChange, changed,
    'Authorization to manage the project and group is required. Association does not grant permission to read either side.'),
  groupProjectReferences: route('GET', '/chat/conversations/{id}/projects', id, empty, z.null(),
    data(z.array(target.pick({ id: true, title: true }))),
    'Current group and lab membership. Group contents and task permissions retain their original scope.'),
  teamProjectChanges: route('GET', changesPath, id, scope, z.null(), data(z.strictObject({
    since: Instant.nullable(), checkedAt: Instant, snapshot: snapshotToken,
    projects: z.array(z.strictObject({ id: Id, title: Title, progress: z.enum(['recorded', 'unknown']) })),
    changes: z.array(TeamProjectChange), truncated: z.boolean(),
  })), 'On-demand evidence on currently authorized tasks. Explicit provenance, no progress inferred from task counts.'),
  markTeamProjectChangesViewed: route('POST', `${changesPath}/viewed`, id, scope,
    empty.extend({ snapshot: snapshotToken }), changed, 'Advance the viewer’s own baseline for this project selection.'),
} as const
