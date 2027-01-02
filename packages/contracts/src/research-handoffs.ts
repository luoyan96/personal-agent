import { z } from 'zod'
import { ErrorResponse, Id, Instant, Title, Version, data, errorStatus, page } from './models.js'

const empty = z.strictObject({})
const keyed = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const task = z.strictObject({ id: Id })
const project = z.strictObject({ id: Id, projectId: Id })
const expected = z.number().int().nonnegative()
const note = z.string().trim().max(2000)
const materialRef = z.strictObject({ id: Id, version: Version })
const material = materialRef.extend({ filename: z.string().min(1).max(200) })

export const TeamResearchNotes = z.strictObject({
  question: note,
  conditions: note,
  findingKind: z.enum(['observed', 'negative', 'inconclusive']).nullable(),
  finding: note,
  decisions: note,
  openQuestions: note,
  nextStep: note,
  materials: z.array(materialRef).max(30),
})
const researchRecord = TeamResearchNotes.omit({ materials: true }).extend({
  materials: z.array(material).max(30),
  version: expected,
  paused: z.boolean(),
  pauseReason: note,
})
const researchView = researchRecord.extend({ canEdit: z.boolean(), canPause: z.boolean() })
const transferTask = z.strictObject({ taskId: Id, taskVersion: Version, researchVersion: expected })
const handoffTask = transferTask.extend({
  title: Title,
  leadId: Id,
  research: researchRecord.nullable(),
  canOpen: z.boolean(),
})
const handoff = z.strictObject({
  id: Id,
  version: Version,
  createdBy: Id,
  receiverId: Id,
  state: z.enum(['pending', 'accepted', 'declined', 'cancelled', 'expired']),
  note,
  expiresAt: Instant,
  tasks: z.array(handoffTask).max(30),
  canDecide: z.boolean(),
  canCancel: z.boolean(),
})
const receipt = z.strictObject({ id: Id, version: Version })
const pendingProjectHandoff = z.strictObject({
  id: Id, projectId: Id, projectTitle: Title, createdBy: Id, expiresAt: Instant,
})

export type TeamResearchNotes = z.infer<typeof TeamResearchNotes>
export type TeamResearchRecord = z.infer<typeof researchRecord>
export type ProjectHandoffTask = z.infer<typeof handoffTask>
export type ProjectHandoffModel = z.infer<typeof handoff>
export type PendingProjectHandoff = z.infer<typeof pendingProjectHandoff>

function route<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType,
  H extends typeof empty | typeof keyed = typeof empty>(
  method: 'GET' | 'POST', path: string, params: P, query: Q, body: B, response: R, rule: string, headers?: H,
) {
  return { method, path: '/api/v1' + path, stage: 'B3' as const, status: 200, access: 'session', implemented: true,
    idempotent: Boolean(headers), rule, request: z.strictObject({ params, query, body, headers: (headers ?? empty) as H }), response,
    errors: ErrorResponse, errorStatuses: errorStatus }
}

export const researchHandoffRoutes = {
  teamTaskResearch: route('GET', '/tasks/{id}/research', task, empty, z.null(), data(researchView),
    'Current full task access. Material references require current source access.'),
  saveTeamTaskResearch: route('POST', '/tasks/{id}/research', task, empty,
    TeamResearchNotes.extend({ expectedVersion: expected }).refine(value => Boolean(value.finding) === Boolean(value.findingKind), { path: ['finding'] }),
    data(receipt), 'Task initiator or current lead edits the shared exploration notes at the expected version.', keyed),
  setTeamTaskResearchPause: route('POST', '/tasks/{id}/research/pause', task, empty, z.strictObject({
    action: z.enum(['pause', 'resume']), reason: note, expectedVersion: expected, expectedTaskVersion: Version,
  }).refine(value => value.action === 'resume' || Boolean(value.reason), { path: ['reason'] }),
  data(receipt), 'Task initiator or current lead pauses or resumes research and records the decision at both expected versions.', keyed),
  pendingProjectHandoffs: route('GET', '/labs/{id}/pending-project-handoffs', task, z.strictObject({
    cursor: z.string().min(1).max(2048).optional(), limit: z.number().int().min(1).max(100).default(30),
  }), z.null(), page(pendingProjectHandoff),
  'Current lab member and recipient only. Lists unexpired offers by creation time and ID. Details use the existing project handoff route.'),
  projectHandoffs: route('GET', '/labs/{id}/projects/{projectId}/handoffs', project, z.strictObject({
    receiverId: Id.optional(), handoffId: Id.optional(),
  }), z.null(), data(z.strictObject({ candidates: z.array(handoffTask).max(100), offers: z.array(handoff).max(30) })),
  'Current project lab member. Offers are visible to recipients and issuers. Candidate research requires both parties to have source access.'),
  createProjectHandoff: route('POST', '/labs/{id}/projects/{projectId}/handoffs', project, empty, z.strictObject({
    receiverId: Id, tasks: z.array(transferTask).min(1).max(30), note, expiresInDays: z.number().int().min(1).max(30),
  }), data(receipt), 'An authorized project or task owner explicitly approves selected primary tasks for an active lab member.', keyed),
  decideProjectHandoff: route('POST', '/labs/{id}/projects/{projectId}/handoffs/{handoffId}/decision',
    project.extend({ handoffId: Id }), empty, z.strictObject({
      expectedVersion: Version, action: z.enum(['accept', 'decline', 'cancel']),
    }), data(receipt), 'The active recipient may accept or decline before expiry. The issuer may cancel. Acceptance changes all selected assignments atomically.', keyed),
} as const
