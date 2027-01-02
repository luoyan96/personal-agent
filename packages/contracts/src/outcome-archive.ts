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

export const OutcomeManuscriptRef = InputRef.extend({ kind: z.enum(['artifact', 'original']) })
const manuscript = OutcomeManuscriptRef.extend({ filename: Title, artifact: Artifact.optional() })
const experiment = z.union([InputRef.extend({ kind: z.enum(['data', 'code']) }), ObjectRef.extend({ kind: z.literal('outcome') })])
const visibleExperiment = z.union([experiment.options[0].extend({ title: Title }), experiment.options[1].extend({ title: Title })])
const submissionInput = z.strictObject({ manuscript: OutcomeManuscriptRef, sourceVersion: Version,
  venue: z.string().trim().min(1).max(200), submittedOn: z.iso.date(), confirm: z.literal(true) })
const submission = z.strictObject({ id: Id, venue: submissionInput.shape.venue, submittedOn: z.iso.date(), manuscript })
export const OutcomeFollowUpKind = z.enum(['peer_revision', 'resubmission', 'derivative'])
export type OutcomeFollowUpKind = z.infer<typeof OutcomeFollowUpKind>
const followUp = z.strictObject({ taskId: Id, kind: OutcomeFollowUpKind, title: Title, createdAt: Instant })
const continuation = z.strictObject({ manuscripts: z.array(manuscript).max(200), experiments: z.array(visibleExperiment).max(100),
  submissions: z.array(submission).max(100), followUps: z.array(followUp).max(100) })
const followUpSource = z.strictObject({ archiveId: Id, taskId: Id, taskKind, title: Title, sourceVersion: Version,
  manuscript, submission: submission.omit({ manuscript: true }).nullable(), experiments: z.array(visibleExperiment).max(25), unavailableExperiments: z.number().int().min(0),
  fileLengths: z.array(InputRef.extend({ byteLength: z.int().positive() })).max(26).optional() })
export const OutcomeFollowUpDetail = z.strictObject({ kind: OutcomeFollowUpKind, source: followUpSource.nullable() })
export type OutcomeFollowUpDetail = z.infer<typeof OutcomeFollowUpDetail>
export const outcomeFollowUpCapabilityHeader = 'X-AcceptCat-Outcome-Follow-Up'
export const outcomeFollowUpCapabilityVersion = 'execution-v1'

export function outcomeFollowUpMaterials(source: NonNullable<OutcomeFollowUpDetail['source']>) {
  const manuscript = { kind: source.manuscript.kind === 'artifact' ? 'outcome_artifact' as const : 'outcome_library' as const,
    id: source.manuscript.id, version: source.manuscript.version, sha256: source.manuscript.sha256, title: source.manuscript.filename }
  const materials = [manuscript, ...source.experiments.map(item => item.kind === 'outcome'
    ? { kind: 'outcome_summary' as const, id: item.id, version: item.version, title: item.title, sha256: undefined }
    : { kind: 'outcome_library' as const, id: item.id, version: item.version, title: item.title, sha256: item.sha256 })]
  return materials.filter((item, index) => materials.findIndex(ref => ref.kind === item.kind && ref.id === item.id && ref.version === item.version) === index)
}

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
  getOutcomeContinuation: route('GET', `${archivePath}/continuation`, id, empty, z.null(), data(continuation),
    'The archive owner reads eligible exact manuscripts, experiment inputs, recorded submissions and their private follow-up tasks.'),
  recordOutcomeSubmission: route('POST', `${archivePath}/submissions`, id, empty, submissionInput, data(submission),
    'The archive owner explicitly records an external submission already made, bound to one accepted manuscript file. No external sending.', keyed),
  createOutcomeFollowUp: route('POST', `${archivePath}/follow-ups`, id, empty, z.strictObject({
    kind: OutcomeFollowUpKind, sourceVersion: Version, submissionId: Id.optional(), manuscript: OutcomeManuscriptRef,
    experiments: z.array(experiment).max(25), title: Title.trim().min(1), instructions: Text.trim().min(1), confirm: z.literal(true),
  }).refine(item => item.kind === 'derivative' || !!item.submissionId), data(followUp),
    'Creates an owner-private task with frozen, currently authorized references. Peer revision and resubmission require a recorded external submission.', keyed),
  getOutcomeFollowUpSource: route('GET', '/outcome-archive/follow-up-tasks/{id}', id, z.strictObject({ execution: z.literal('v1').optional() }), z.null(), data(OutcomeFollowUpDetail.nullable()),
    'The follow-up owner reads frozen inputs after each original permission and version check, with withdrawn source details omitted.'),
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
