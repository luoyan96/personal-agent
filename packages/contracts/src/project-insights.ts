import { z } from 'zod'
import { DateValue, ErrorResponse, Id, Instant, Text, Timezone, Title, Version, data, errorStatus, page } from './models.js'
import { QuietHours } from './personal-assistant.js'

const empty = z.strictObject({})
const keyed = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const id = z.strictObject({ id: Id })
const expected = z.number().int().nonnegative()
const project = z.strictObject({ id: Id, projectId: Id })
const scope = z.strictObject({ kind: z.enum(['project','personal_project','topic','task','personal_task']), id: Id })
const explorationInput = z.strictObject({
  question: z.string().trim().max(2000), boundary: z.string().trim().max(2000),
  nextStep: z.string().trim().max(2000), finding: z.string().trim().max(4000),
  findingKind: z.enum(['negative','inconclusive','observed']).nullable(),
})
const Exploration = z.strictObject({ ...explorationInput.shape, version: expected })
const ProgressSettingsInput = z.strictObject({ enabled: z.boolean(), timeZone: Timezone, quietHours: QuietHours.nullable() })
const ProgressScope = z.strictObject({ reduced: z.boolean(), version: expected })
const ProgressSettings = ProgressSettingsInput.extend({ version: expected })
const ProgressIntensity = z.enum(['quiet', 'balanced', 'active'])
const ProgressFocus = scope.extend({ until: Instant })
const ProgressPolicyInput = ProgressSettingsInput.extend({ intensity: ProgressIntensity, focus: ProgressFocus.nullable() })
const ProgressPolicy = ProgressPolicyInput.extend({
  version: expected,
  focusTitle: Title.nullable(),
  includeChat: z.boolean(),
  modelStatus: z.enum(['ready', 'service_disabled', 'model_missing', 'model_disabled', 'model_unavailable']),
})

export const InsightEvidence = z.strictObject({
  ref: z.string().regex(/^[a-z][1-9]\d{0,2}$/), title: Title, detail: z.string().min(1).max(2400),
  taskId: Id.optional(), revision: Version.optional(), deadline: DateValue.optional(),
  artifactId: Id.optional(), sourceKind: z.enum(['task','dependency','requirement','delivery','artifact','citation','prior_review']),
})
export const InsightNote = z.strictObject({
  text: z.string().trim().min(1).max(500), refs: z.array(InsightEvidence.shape.ref).min(1).max(8),
})
const insightState = z.enum(['ready','model_unavailable','invalid_model_response','no_evidence'])
export const ProjectAnalysis = z.strictObject({
  projectId: Id, title: Title, checkedAt: Instant, state: insightState,
  evidence: z.array(InsightEvidence).max(100), risks: z.array(InsightNote).max(8),
  suggestions: z.array(InsightNote).max(8), gaps: z.array(Text).max(12),
})
export const AssistedReview = z.strictObject({
  deliveryId: Id, taskVersion: Version, deliveryVersion: Version, revision: Version, state: insightState,
  evidence: z.array(InsightEvidence).max(100),
  checks: z.array(InsightNote.extend({
    status: z.enum(['supported','possible_gap','verify_manually']),
  })).max(12), gaps: z.array(Text).max(12),
})
export const LabDirectoryEntry = z.strictObject({ id: Id, displayName: Title, capabilityDescription: z.string().max(2000).nullable() })
export const ReviewBinding = z.strictObject({ taskVersion: Version, deliveryVersion: Version, revision: Version, reviewSessionId: Id })
export type ProgressScopeKind = z.infer<typeof scope>['kind']
export type ProgressFocus = z.infer<typeof ProgressFocus>
export type ProgressIntensity = z.infer<typeof ProgressIntensity>
export type InsightEvidence = z.infer<typeof InsightEvidence>
export type ReviewBinding = z.infer<typeof ReviewBinding>

function route<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType,
  H extends typeof empty | typeof keyed = typeof empty>(
  method: 'GET' | 'POST', path: string, params: P, query: Q, body: B, response: R, rule: string, headers?: H,
) {
  return { method, path: '/api/v1' + path, stage: 'B2a' as const, status: 200, access: 'session', implemented: true,
    idempotent: Boolean(headers), rule, request: z.strictObject({ params, query, body, headers: (headers ?? empty) as H }), response,
    errors: ErrorResponse, errorStatuses: errorStatus }
}
export const projectInsightRoutes = {
  analyzeTeamProject: route('POST', '/labs/{id}/projects/{projectId}/analysis', project, empty, z.strictObject({}), data(ProjectAnalysis),
    'Selected-lab project and current task ACLs; selected personal model; suggestions and facts only. Recheck model and all source versions after inference.'),
  assistTeamReview: route('POST', '/deliverables/{id}/assisted-review', id, empty, ReviewBinding, data(AssistedReview),
    'Current designated reviewer in the exact active review session and revision. Read-only; recheck all evidence and reviewer after inference.'),
  assistantProgressPreferences: route('GET', '/me/assistant-progress/preferences', empty, empty, z.null(), data(ProgressSettings),
    'Own project follow-up policy, or existing defaults if absent.'),
  saveAssistantProgressPreferences: route('POST', '/me/assistant-progress/preferences', empty, empty,
    ProgressSettingsInput.extend({ expectedVersion: expected }), data(ProgressSettings), 'Owner-only versioned autonomous follow-up policy.', keyed),
  assistantProgressPolicy: route('GET', '/me/assistant-progress/policy', empty, empty, z.null(), data(ProgressPolicy),
    'Own independent project follow-up switch, authorized temporary focus, and selected model availability.'),
  saveAssistantProgressPolicy: route('POST', '/me/assistant-progress/policy', empty, empty,
    ProgressPolicyInput.extend({ expectedVersion: expected }), data(ProgressPolicy),
    'Owner-only versioned project follow-up policy. Rechecks authorization and expiry of temporary focus.', keyed),
  assistantProgressScope: route('GET', '/me/assistant-progress/scopes/{kind}/{id}', scope, empty, z.null(), data(ProgressScope),
    'Current authorized target and own scoped autonomy policy.'),
  saveAssistantProgressScope: route('POST', '/me/assistant-progress/scopes/{kind}/{id}', scope, empty,
    z.strictObject({ reduced: z.boolean(), expectedVersion: expected }), data(ProgressScope),
    'Owner-specific pause for projects/topics or reduced frequency for a task. Rechecks current access.', keyed),
  taskExploration: route('GET', '/personal-work-tasks/{id}/exploration', id, empty, z.null(), data(Exploration),
    'Personal task owner only. Remains available after completing or cancelling the task.'),
  saveTaskExploration: route('POST', '/personal-work-tasks/{id}/exploration', id, empty,
    explorationInput.extend({ expectedVersion: expected }).refine(value => Boolean(value.finding) === Boolean(value.findingKind),
      { path: ['finding'], message: 'Finding and finding type must be provided together' }),
    data(Exploration), 'Owner-only exploration notes on the existing task, separate from task lifecycle and shared material.', keyed),
  publicLabDirectory: route('GET', '/labs/{id}/public-directory', id, z.strictObject({
    search: z.string().trim().max(200).optional(), limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(2048).optional(),
  }), z.null(), page(LabDirectoryEntry), 'Active members of the selected lab only. Search and page active member names and published expertise; omit private account and task fields.'),
} as const
