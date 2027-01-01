import { z } from 'zod'
import { Artifact, ErrorResponse, Id, InputRef, Instant, ObjectRef, Text, Title, Version, WorkResultSource, data, errorStatus, page } from './models.js'

const empty = z.strictObject({})
const id = z.strictObject({ id: Id })
const keyed = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const cursor = z.string().max(2048).optional()
const taskKind = z.enum(['personal', 'research'])
const task = id.extend({ kind: taskKind })
const scope = z.enum(['owner_private', 'task_scoped'])

const fileLink = InputRef.extend({ kind: z.enum(['data', 'code', 'result', 'revision']) })
const outcomeLink = ObjectRef.extend({ kind: z.literal('outcome') })
export const ArchivedOutcomeLinkInput = z.union([fileLink, outcomeLink])
export const ArchivedOutcomeLink = z.union([fileLink.extend({ title: Title }),
  outcomeLink.extend({ title: Title }), ObjectRef.extend({ kind: z.literal('project'), title: Title })])
export type ArchivedOutcomeLinkInput = z.infer<typeof ArchivedOutcomeLinkInput>
export type ArchivedOutcomeLink = z.infer<typeof ArchivedOutcomeLink>

const revisionQuote = InputRef.extend({
  pageNumber: z.int().positive(),
  quote: z.string().trim().min(2).max(450),
})
const revisionSources = z.strictObject({ before: revisionQuote, after: revisionQuote })
export const OutcomeRevisionDraft = z.strictObject({
  title: z.string().trim().min(2).max(100),
  appliesWhen: z.string().trim().min(2).max(120),
  method: z.string().trim().min(4).max(450),
})
const adoption = OutcomeRevisionDraft.extend({
  rationale: z.string().trim().min(4).max(800),
})
const revisionChange = z.enum(['human', 'model', 'mixed', 'unknown'])
export const OutcomeRevisionLearning = revisionSources.extend({
  id: Id, actorId: Id, actorName: Title.optional(), createdAt: Instant, origin: revisionChange,
  adoption: adoption.extend({ skillId: Id, adoptedBy: Id, adoptedAt: Instant }).nullable(),
})
export type OutcomeRevisionLearning = z.infer<typeof OutcomeRevisionLearning>
const revisionInput = revisionSources.extend({
  origin: revisionChange,
  personallyEdited: z.literal(true).optional(),
  confirm: z.literal(true),
}).refine(value => value.origin === 'human'
  ? value.personallyEdited === true : value.personallyEdited === undefined)

export const ArchivedOutcomeReuseInput = z.strictObject({
  kind: z.enum(['method', 'template']),
  title: Title.trim().min(1),
  content: Text.trim().min(1),
})
export const ArchivedOutcomeReuse = ArchivedOutcomeReuseInput.extend({
  id: Id, createdAt: Instant, canWithdraw: z.boolean(), appliesWhen: z.string().optional(),
})
export const ArchivedOutcome = z.strictObject({
  id: Id, taskId: Id, taskKind, scope, createdAt: Instant, canWithdraw: z.boolean(),
  title: Title,
  source: ObjectRef.extend({ revision: Version.nullable() }),
  summary: Text,
  artifacts: z.array(Artifact).max(100),
  originals: z.array(WorkResultSource).max(100),
  reuses: z.array(ArchivedOutcomeReuse).max(100),
  evidence: z.strictObject({
    links: z.array(ArchivedOutcomeLink).max(100),
    learningAllowed: z.boolean(),
    canAdopt: z.boolean(),
    revisions: z.array(OutcomeRevisionLearning).max(30).optional(),
  }).optional(),
})
export type ArchivedOutcome = z.infer<typeof ArchivedOutcome>
export type ArchivedOutcomeReuseInput = z.infer<typeof ArchivedOutcomeReuseInput>

function route<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType,
  H extends typeof empty | typeof keyed = typeof empty>(
  method: 'GET' | 'POST', path: string, params: P, query: Q, body: B, response: R, rule: string, headers?: H,
) {
  return { method, path: `/api/v1${path}`, stage: 'ARCHIVE1' as const, status: 200, access: 'session', implemented: true,
    idempotent: Boolean(headers), rule, request: z.strictObject({ params, query, body, headers: (headers ?? empty) as H }),
    response, errors: ErrorResponse, errorStatuses: errorStatus }
}

const receipt = data(z.strictObject({ id: Id, withdrawn: z.literal(true) }))
const archivePath = '/outcome-archive/{id}'

export const outcomeArchiveRoutes = {
  archivedOutcomes: route('GET', '/outcome-archive', empty, z.strictObject({
    cursor, limit: z.number().int().min(1).max(50).optional(), search: z.string().trim().max(200).optional(),
    kind: z.enum(['all', 'method', 'template']).optional(),
  }), z.null(), page(ArchivedOutcome), 'Find live authorized outcomes and human-authored methods or templates in the current space. No model context injection.'),
  archivedOutcome: route('GET', archivePath, id, z.strictObject({ evidence: z.literal('1').optional() }), z.null(), data(ArchivedOutcome),
    'Recheck both the archive scope and the original accepted result and materials on every read.'),
  archiveTaskOutcome: route('POST', '/outcome-archive/tasks/{kind}/{id}', task, empty, z.strictObject({
    expectedTaskVersion: Version, source: ObjectRef, scope, confirm: z.literal(true),
    links: z.array(ArchivedOutcomeLinkInput).max(25).optional(),
    allowRevisionLearning: z.boolean().optional(),
  }), data(ArchivedOutcome), 'Only the current team reviewer or personal task owner can explicitly archive the exact accepted output. Sharing is limited to already-authorized task readers.', keyed),
  recordOutcomeRevision: route('POST', `${archivePath}/revisions`, id, empty, revisionInput, data(OutcomeRevisionLearning),
    'An authorized archive reader may record a difference in two exact accessible versions after the archive owner opts in. Human authors must attest their own edit.', keyed),
  compareOutcomeRevisionVersions: route('POST', `${archivePath}/revisions/compare`, id, empty,
    z.strictObject({ before: InputRef, after: InputRef }), data(revisionSources.nullable()),
    'Suggest a changed passage from extracted text in two exact authorized archive versions. No model call, persistent result or learning action.'),
  previewOutcomeRevisionMethod: route('POST', `${archivePath}/revisions/{revisionId}/preview`, id.extend({ revisionId: Id }), empty,
    z.strictObject({ confirm: z.literal(true) }), data(z.strictObject({ draft: OutcomeRevisionDraft.nullable() })),
    'Archive owner only. Explicitly request a non-persisted method draft using the current verified human changes and the active personal model.'),
  adoptOutcomeRevisionMethod: route('POST', `${archivePath}/revisions/{revisionId}/adopt`, id.extend({ revisionId: Id }), empty,
    adoption.extend({ confirm: z.literal(true) }), data(OutcomeRevisionLearning),
    'Archive owner explicitly adopts an owner-private scoped method from current human evidence. No source excerpts or adoption rationale enter model guidance.', keyed),
  withdrawOutcomeRevision: route('POST', `${archivePath}/revisions/{revisionId}/withdraw`, id.extend({ revisionId: Id }), empty, empty, receipt,
    'Archive owner only. Retire this revision record and its derived method for future use.', keyed),
  withdrawArchivedOutcome: route('POST', `${archivePath}/withdraw`, id, empty, empty, receipt,
    'Archive author only. Immediately invalidate the entry and its derived material; the accepted source retains its original ACL.', keyed),
  createArchivedOutcomeReuse: route('POST', `${archivePath}/reuse`, id, empty,
    ArchivedOutcomeReuseInput.extend({
      confirm: z.literal(true), teamSkillAppliesWhen: z.string().trim().min(2).max(120).optional(),
    }), data(ArchivedOutcomeReuse),
    'An authorized reader manually authors a method or template. Only the archive owner may separately opt a task-scoped method into team use with a declared applicability.', keyed),
  withdrawArchivedOutcomeReuse: route('POST', `${archivePath}/reuse/{reuseId}/withdraw`, id.extend({ reuseId: Id }), empty, empty, receipt,
    'Reuse author only. Replays never redisclose the withdrawn content.', keyed),
} as const
