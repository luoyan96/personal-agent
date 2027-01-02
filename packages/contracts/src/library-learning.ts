import { z } from 'zod'
import { data, ErrorResponse, errorStatus, Instant, Version } from './models.js'

export const learningTextLimit = 24_000
export const learningUpsertLimit = 20
export const learningRemovalLimit = 200
export const learningListLimit = 100
export const learningFolderFileLimit = 200

const id = z.uuidv4()
const fileId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const pathSegment = /^[^\\/:\u0000-\u001f\u007f]+$/u
const isPathSegment = (value: string) => pathSegment.test(value) && !/^\.{1,2}$/.test(value.trim()) && !!value.trim()
const name = z.string().trim().min(1).max(200).refine(isPathSegment)
const relativePath = z.string().min(1).max(512).refine(value => value.split('/').every(isPathSegment))
const count = z.int().nonnegative()

export const LearningFileInput = z.strictObject({
  id: fileId,
  revision,
  originalDigest: revision.optional(),
  relativePath,
  text: z.string().min(1).max(learningTextLimit).refine(value => !!value.trim()),
  truncated: z.boolean().optional(),
})
export const LearningSourceSync = z.strictObject({
  expectedVersion: count,
  name,
  upserts: z.array(LearningFileInput).max(learningUpsertLimit),
  removeIds: z.array(fileId).max(learningRemovalLimit),
}).refine(value => {
  const ids = [...value.upserts.map(file => file.id), ...value.removeIds]
  return new Set(ids).size === ids.length
})

export const LearningSource = z.strictObject({
  id,
  name,
  version: Version,
  status: z.enum(['active','revoked']),
  learningStatus: z.enum(['pending','learning','ready','blocked','failed','revoked']),
  failureReason: z.enum(['model_unavailable','model_failed']).nullable(),
  fileCount: count,
  pendingCount: count,
  processedCount: count,
  failedCount: count,
  skillCount: count,
  updatedAt: Instant,
})
export type LearningSource = z.infer<typeof LearningSource>
export type LearningSourceSync = z.infer<typeof LearningSourceSync>

export const LearningDocumentPurpose = z.enum(['facts','template','example','requirements','method','unclassified'])
export const LearningDocumentDesignation = z.enum(['unconfirmed','formal','reference'])
const LearningDocumentReference = z.strictObject({
  sourceId:id, sourceName:name, fileId, revision, relativePath, uploadedAt:Instant,
  latest:z.boolean(), designation:LearningDocumentDesignation,
})
export const LearningDocument = z.strictObject({
  id, purpose:LearningDocumentPurpose, truncated:z.boolean(),
  liveSourceCount:count,
  references:z.array(LearningDocumentReference).min(1).max(40),
  related:z.array(z.strictObject({ id, relativePath })).max(5),
})
export type LearningDocument = z.infer<typeof LearningDocument>
export type LearningDocumentPurpose = z.infer<typeof LearningDocumentPurpose>
export type LearningDocumentDesignation = z.infer<typeof LearningDocumentDesignation>

export const LearnedSkillSummary = z.strictObject({
  id,
  sourceId: id,
  sourceIds: z.array(id).min(2).optional(),
  reviewedRevision: z.literal(true).optional(),
  version: Version,
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(300),
  appliesWhen: z.string().trim().min(1).max(300),
  enabled: z.boolean(),
  updatedAt: Instant,
})
export type LearnedSkillSummary = z.infer<typeof LearnedSkillSummary>

export const LearnedSkillSource = z.strictObject({
  fileId, revision, relativePath,
  sourceId: id.optional().describe('Source directory for this anchor when it differs from the primary directory.'),
  start: count.max(learningTextLimit - 1),
  end: z.int().positive().max(learningTextLimit),
})
const LearnedSourceLocation = LearnedSkillSource.pick({ revision:true, start:true, end:true })
  .refine(location => location.end > location.start)
export const LearnedSourceFile = LearnedSkillSource.pick({ fileId:true, relativePath:true }).extend({
  sourceId:id,
  locations:z.array(LearnedSourceLocation).min(1),
})
export type LearnedSourceFile = z.infer<typeof LearnedSourceFile>
export const LearnedSourceFiles = z.array(LearnedSourceFile).min(1)
  .describe('Owner-only reference files recorded by the server. Available with X-AcceptCat-Learned-Sources: files-v1.')
const LearnedSkillExample = z.strictObject({
  input: z.string().trim().min(1).max(500),
  output: z.string().trim().min(1).max(800),
})
const LearnedSkillReference = z.strictObject({
  title: z.string().trim().min(1).max(100),
  text: z.string().trim().min(1).max(500),
})
export const LearnedSkillCorrection = LearnedSkillSummary.pick({ title:true, description:true, appliesWhen:true }).extend({
  guidelines: z.array(z.string().trim().min(1).max(450)).min(1).max(16),
})
export type LearnedSkillCorrection = z.infer<typeof LearnedSkillCorrection>
export const LearnedSkillRevision = z.strictObject({ version:Version, updatedAt:Instant, corrected:z.boolean() })
export const LearnedSkill = LearnedSkillSummary.extend({
  guidelines: z.array(z.string().trim().min(1).max(450)).min(1).max(16),
  examples: z.array(LearnedSkillExample).max(8),
  references: z.array(LearnedSkillReference.extend({ sourceIndexes: z.array(count).min(1).max(8) })).max(8),
  sources: z.array(LearnedSkillSource.refine(ref => ref.end > ref.start)).min(1).max(8),
}).refine(skill => skill.references.every(ref => ref.sourceIndexes.every(index => index < skill.sources.length)))
export type LearnedSkill = z.infer<typeof LearnedSkill>

const empty = z.strictObject({})
const params = z.strictObject({ id })
const pagination = z.strictObject({ after: id.optional(), limit: z.int().min(1).max(learningListLimit).optional() })
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
function route<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  method: 'GET' | 'POST', path: string, params: P, query: Q, body: B, response: R, rule: string,
) {
  return {
    method, path: `/api/v1/library-learning${path}`, stage: 'LEARNING1' as const, implemented: true,
    access: 'session', status: 200, rule, idempotent: method === 'POST',
    request: z.strictObject({ params, query, headers: method === 'POST' ? headers : empty, body }),
    response, errors: ErrorResponse, errorStatuses: errorStatus,
  }
}

export const libraryLearningRoutes = {
  learningSources: route('GET', '/sources', empty, pagination, z.null(), data(z.array(LearningSource).max(learningListLimit)),
    'Current owner only. Sorted by opaque ID; use after for the next page.'),
  learningSource: route('GET', '/sources/{id}', params, empty, z.null(), data(LearningSource),
    'Current owner only. A revoked source reports status without former file or skill content.'),
  learningDocuments: route('GET', '/sources/{id}/documents', params,
    pagination.extend({ query:z.string().trim().min(1).max(200).optional() }), z.null(),
    data(z.array(LearningDocument).max(learningListLimit)),
    'Search an owner-authorized folder by relative path, purpose and indexed extract terms. One indexed document per identical original with independently authorized references and version metadata.'),
  setLearningDocumentDesignation: route('POST', '/sources/{id}/documents/designation', params, empty,
    z.strictObject({ expectedVersion:Version, fileId, revision, designation:LearningDocumentDesignation }), data(LearningSource),
    'Record the owner-confirmed purpose of a particular version as formal, reference or unconfirmed. This designation never follows later uploads automatically.'),
  syncLearningSource: route('POST', '/sources/{id}/sync', params, empty, LearningSourceSync, data(LearningSource),
    'Explicit owner authorization on expectedVersion 0. Resend only changed extracts and removed file IDs. Changes are versioned and learning is asynchronous through the owner model. Reject absolute paths, originals and stale writes. Exact idempotent replay returns current status.'),
  revokeLearningSource: route('POST', '/sources/{id}/revoke', params, empty, z.strictObject({ expectedVersion: count }), data(LearningSource),
    'Current owner only. Permanently retire this source ID and immediately invalidate dependent skills and in-flight results. Version 0 retires an unseen ID before any delayed sync.'),
  retryLearningSource: route('POST', '/sources/{id}/retry', params, empty, z.strictObject({ expectedVersion: Version }), data(LearningSource),
    'Current owner only. Requeue pending, blocked and failed extracts for the current source version.'),
  learnedSkills: route('GET', '/skills', empty, pagination, z.null(), data(z.array(LearnedSkillSummary).max(learningListLimit)),
    'Current owner only. Includes disabled skills with current sources. Sorted by opaque ID; use after for the next page.'),
  learnedSkill: route('GET', '/skills/{id}', params, empty, z.null(), data(LearnedSkill),
    'Current owner only. Read guidance and precise relative source locations from current file revisions.'),
  setLearnedSkillEnabled: route('POST', '/skills/{id}/enabled', params, empty,
    z.strictObject({ expectedVersion: Version, enabled: z.boolean() }), data(LearnedSkillSummary),
    'Current owner only; version checked. Disabling prevents automatic use and invalidates older bindings.'),
  learnedSkillRevisions: route('GET', '/skills/{id}/revisions', params, empty, z.null(), data(z.array(LearnedSkillRevision).max(40)),
    'Current owner only. Lists up to 40 prior versions whose exact evidence remains authorized.'),
  correctLearnedSkill: route('POST', '/skills/{id}/correct', params, empty,
    z.strictObject({ expectedVersion:Version, correction:LearnedSkillCorrection }), data(LearnedSkillSummary),
    'Current owner only. Correct the method against its existing authorized evidence; increment the version and keep the prior valid state.'),
  restoreLearnedSkill: route('POST', '/skills/{id}/restore', params, empty,
    z.strictObject({ expectedVersion:Version, revision:Version }), data(LearnedSkillSummary),
    'Current owner only. Restore the selected method wording and evidence when all original evidence is still current; preserve enabled state.'),
} as const
