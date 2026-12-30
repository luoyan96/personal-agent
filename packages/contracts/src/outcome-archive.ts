import { z } from 'zod'
import { Artifact, ErrorResponse, Id, Instant, ObjectRef, Text, Title, Version, WorkResultSource, data, errorStatus, page } from './models.js'

const empty = z.strictObject({})
const id = z.strictObject({ id: Id })
const keyed = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const cursor = z.string().max(2048).optional()
const taskKind = z.enum(['personal', 'research'])
const task = id.extend({ kind: taskKind })
const scope = z.enum(['owner_private', 'task_scoped'])

export const ArchivedOutcomeReuseInput = z.strictObject({
  kind: z.enum(['method', 'template']),
  title: Title.trim().min(1),
  content: Text.trim().min(1),
})
export const ArchivedOutcomeReuse = ArchivedOutcomeReuseInput.extend({ id: Id, createdAt: Instant, canWithdraw: z.boolean() })
export const ArchivedOutcome = z.strictObject({
  id: Id, taskId: Id, taskKind, scope, createdAt: Instant, canWithdraw: z.boolean(),
  title: Title,
  source: ObjectRef.extend({ revision: Version.nullable() }),
  summary: Text,
  artifacts: z.array(Artifact).max(100),
  originals: z.array(WorkResultSource).max(100),
  reuses: z.array(ArchivedOutcomeReuse).max(100),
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
  archivedOutcome: route('GET', archivePath, id, empty, z.null(), data(ArchivedOutcome),
    'Recheck both the archive scope and the original accepted result and materials on every read.'),
  archiveTaskOutcome: route('POST', '/outcome-archive/tasks/{kind}/{id}', task, empty, z.strictObject({
    expectedTaskVersion: Version, source: ObjectRef, scope, confirm: z.literal(true),
  }), data(ArchivedOutcome), 'Only the current team reviewer or personal task owner can explicitly archive the exact accepted output. Sharing is limited to already-authorized task readers.', keyed),
  withdrawArchivedOutcome: route('POST', `${archivePath}/withdraw`, id, empty, empty, receipt,
    'Archive author only. Immediately invalidate the entry and its derived material; the accepted source retains its original ACL.', keyed),
  createArchivedOutcomeReuse: route('POST', `${archivePath}/reuse`, id, empty,
    ArchivedOutcomeReuseInput.extend({ confirm: z.literal(true) }), data(ArchivedOutcomeReuse),
    'An authorized reader manually authors a method or template. Visibility inherits archive scope and live source authorization.', keyed),
  withdrawArchivedOutcomeReuse: route('POST', `${archivePath}/reuse/{reuseId}/withdraw`, id.extend({ reuseId: Id }), empty, empty, receipt,
    'Reuse author only. Replays never redisclose the withdrawn content.', keyed),
} as const
