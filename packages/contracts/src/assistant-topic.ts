import { z } from 'zod'
import { Id, Version, Instant, ErrorResponse, errorStatus, data, page } from './models.js'

/**
 * Assistant topics are the personal-assistant domain's topic sub-item. They are
 * owner and agent scoped, not conversation scoped: one personal assistant has one
 * conversation. Preferences stay in personal_memories and assistant notes stay in
 * assistant_memories; a topic body never becomes either of them automatically.
 */
export const AssistantTopicState = z.enum(['active', 'paused', 'closed'])
export const AssistantTopicTitleStatus = z.enum(['provisional', 'final'])
export const AssistantTopicOrigin = z.enum(['curator', 'owner'])

export const AssistantTopicDecision = z.strictObject({
  text: z.string().trim().min(1).max(300),
  status: z.enum(['confirmed', 'superseded']).default('confirmed'),
})

export const AssistantTopicNote = z.strictObject({
  kind: z.enum(['observation', 'idea', 'risk', 'reference', 'other']).default('observation'),
  text: z.string().trim().min(1).max(300),
  importance: z.enum(['low', 'medium', 'high']).default('medium'),
  status: z.enum(['observed', 'confirmed', 'obsolete']).default('observed'),
  sourceRefs: z.array(Id).max(5).default([]),
})

/** Fixed six sections; notes stays semi-open. Byte limits are enforced by the service. */
export const AssistantTopicBody = z.strictObject({
  context: z.string().trim().max(1000).default(''),
  decisions: z.array(AssistantTopicDecision).max(20).default([]),
  openQuestions: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  next: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  constraints: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  notes: z.array(AssistantTopicNote).max(10).default([]),
})
export const emptyAssistantTopicBody = AssistantTopicBody.parse({})

/** One topic assertion. Its stable id targets active entries in public updates. */
export const AssistantTopicEntry = z.strictObject({
  id: Id,
  section: z.enum(['decision', 'open_question', 'next', 'constraint']),
  text: z.string().trim().min(1).max(300),
  status: z.enum(['active', 'resolved', 'revoked']),
  resolution: z.enum(['superseded', 'done', 'obsolete']).nullable(),
  position: z.number().int().nonnegative(),
  decisionOption: z.enum(['considering', 'rejected']).optional(),
  resolutionEvidence: z.strictObject({ reason: z.string().min(1).max(300), messageId: Id, conversationId: Id }).optional(),
})

export const AssistantTopic = z.strictObject({
  id: Id,
  assistantId: Id,
  title: z.string().trim().min(1).max(60),
  titleStatus: AssistantTopicTitleStatus,
  summary: z.string().trim().min(1).max(300),
  body: AssistantTopicBody,
  state: AssistantTopicState,
  origin: AssistantTopicOrigin,
  version: Version,
  lastActiveAt: Instant,
  createdAt: Instant,
  updatedAt: Instant,
  allowedActions: z.array(z.enum(['edit', 'close', 'resume'])).max(3),
})

export const AssistantTopicWithEntries = AssistantTopic.omit({ body: true }).extend({
  context: AssistantTopicBody.shape.context.removeDefault(),
  entries: z.array(AssistantTopicEntry).max(100),
})
export type AssistantTopicWithEntries = z.infer<typeof AssistantTopicWithEntries>

/** Retrieval projection: title and summary only; detail is fetched by id. */
export const AssistantTopicIndex = z.strictObject({
  id: Id,
  assistantId: Id,
  title: z.string().min(1).max(60),
  titleStatus: AssistantTopicTitleStatus,
  summary: z.string().min(1).max(300),
  state: AssistantTopicState,
  origin: AssistantTopicOrigin,
  version: Version,
  lastActiveAt: Instant,
  updatedAt: Instant,
})

export const AssistantTopicAdd = z.strictObject({
  section: z.enum(['decision', 'open_question', 'next', 'constraint']),
  text: z.string().trim().min(1).max(300),
  sourceMessageId: z.string().trim().min(1).max(128).optional(),
})
export const AssistantTopicReplace = z.strictObject({
  id: Id,
  text: z.string().trim().min(1).max(300),
})
export const AssistantTopicRetire = z.strictObject({
  id: Id,
  resolution: z.enum(['superseded', 'done', 'obsolete']),
})

const createFields = z.strictObject({
  assistantId: Id,
  title: z.string().trim().min(1).max(60),
  summary: z.string().trim().min(1).max(300),
})
export const AssistantTopicInput = z.union([
  createFields.extend({ body: AssistantTopicBody.default(emptyAssistantTopicBody) }),
  createFields.extend({
    context: z.string().trim().max(400).optional(),
    add: z.array(AssistantTopicAdd).max(50).optional(),
  }),
])

export const AssistantTopicUpdate = z.strictObject({
  expectedVersion: Version,
  title: z.string().trim().min(1).max(60).optional(),
  summary: z.string().trim().min(1).max(300).optional(),
  body: AssistantTopicBody.optional(),
  context: z.string().trim().max(400).optional(),
  add: z.array(AssistantTopicAdd).max(3).optional(),
  replace: z.array(AssistantTopicReplace).max(3).optional(),
  retire: z.array(AssistantTopicRetire).max(3).optional(),
}).refine(value => (value.replace?.length ?? 0) + (value.retire?.length ?? 0) <= 3, {
  message: 'replace 与 retire 合计不超过 3 条',
}).refine(value => value.body === undefined || (
  value.context === undefined && value.add === undefined && value.replace === undefined && value.retire === undefined
), {
  message: 'body 不能与条目操作同时提交',
})

export const AssistantTopicHistory = z.strictObject({
  topic: AssistantTopic,
  revisions: z.array(AssistantTopic).max(100),
})

const AssistantTopicEntryHistory = z.strictObject({
  topic: AssistantTopicWithEntries,
  revisions: z.array(AssistantTopicWithEntries).max(100),
})

export const TopicCuratorAction = z.enum(['new_topic', 'update_topic', 'no_change', 'stale', 'relationship_only', 'over_limit'])
export const TopicCuratorFailure = z.enum(['MODEL_UNAVAILABLE', 'INVALID_MODEL_OUTPUT', 'CURATOR_APPLY_FAILED', 'PAYLOAD_TOO_LARGE', 'LEASE_EXPIRED', 'UNKNOWN'])
export const TopicCuratorJob = z.strictObject({
  id: Id,
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  action: TopicCuratorAction.nullable(),
  topicId: Id.nullable(),
  failure: TopicCuratorFailure.nullable(),
  modelSource: z.literal('personal').nullable(),
  createdAt: Instant,
  updatedAt: Instant,
})
export const AssistantTopicInspection = z.strictObject({
  assistantId: Id,
  topics: z.array(AssistantTopicWithEntries.omit({ allowedActions: true })).max(20),
  jobs: z.array(TopicCuratorJob).max(30),
  health: z.strictObject({
    pendingCount: z.number().int().nonnegative(),
    lastSucceededAt: Instant.nullable(),
    lastFailedAt: Instant.nullable(),
  }),
})

export type AssistantTopicState = z.infer<typeof AssistantTopicState>
export type AssistantTopicEntry = z.infer<typeof AssistantTopicEntry>
export type AssistantTopicBody = z.infer<typeof AssistantTopicBody>
export type AssistantTopic = z.infer<typeof AssistantTopic>
export type AssistantTopicIndex = z.infer<typeof AssistantTopicIndex>
export type AssistantTopicInput = z.infer<typeof AssistantTopicInput>
export type AssistantTopicUpdate = z.infer<typeof AssistantTopicUpdate>
export type AssistantTopicHistory = z.infer<typeof AssistantTopicHistory>
export type TopicCuratorJob = z.infer<typeof TopicCuratorJob>
export type AssistantTopicInspection = z.infer<typeof AssistantTopicInspection>

const empty = z.strictObject({})
const topicView = z.strictObject({ view: z.enum(['entries', 'decisions']).optional() })
const topicResponse = data(z.union([AssistantTopic, AssistantTopicWithEntries]))
const id = z.strictObject({ id: Id })
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const pagination = z.strictObject({ cursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(100).default(30) })
function route<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  method: 'GET' | 'POST',
  path: string,
  params: P,
  query: Q,
  body: B,
  response: R,
  status: number,
  rule: string,
) {
  return {
    method,
    path: `/api/v1${path}`,
    stage: 'CHAT1' as const,
    implemented: true,
    access: 'session' as const,
    status,
    rule,
    idempotent: method !== 'GET',
    request: z.strictObject({ params, query, headers: method === 'GET' ? empty : headers, body }),
    response,
    errors: ErrorResponse,
    errorStatuses: errorStatus,
  }
}

export const assistantTopicRoutes = {
  assistantTopics: route('GET', '/me/assistant-topics', empty, pagination.extend({ assistantId: Id, state: z.enum(['active', 'paused', 'closed', 'all']).default('all') }), z.null(), page(AssistantTopicIndex), 200, 'Current owner only. Lists own agent topics by state; index fields only, no body.'),
  assistantTopic: route('GET', '/me/assistant-topics/{id}', id, topicView, z.null(), topicResponse, 200, 'Current owner only. Returns the six-section body by default. Use view=entries for context and stable entry ids. Closed topics stay readable.'),
  createAssistantTopic: route('POST', '/me/assistant-topics', empty, topicView, AssistantTopicInput, topicResponse, 201, 'Owner manual creation for an owned personal_agent. Accepts body or entry fields. Use view=entries for the entry response. Joins the single active topic slot.'),
  updateAssistantTopic: route('POST', '/me/assistant-topics/{id}', id, topicView, AssistantTopicUpdate, topicResponse, 200, 'Current owner only; exact version. Accepts body or entry operations. Replace and retire target active entry ids returned by view=entries.'),
  closeAssistantTopic: route('POST', '/me/assistant-topics/{id}/close', id, topicView, z.strictObject({ expectedVersion: Version }), topicResponse, 200, 'Current owner only; exact version. Use view=entries for the entry response. Closed topics stay readable and resumable.'),
  resumeAssistantTopic: route('POST', '/me/assistant-topics/{id}/resume', id, topicView, z.strictObject({ expectedVersion: Version }), topicResponse, 200, 'Current owner only; exact version. Resumes a paused or closed topic and pauses the previous active topic for this assistant. Use view=entries for the entry response.'),
  assistantTopicHistory: route('GET', '/me/assistant-topics/{id}/history', id, topicView, z.null(), data(z.union([AssistantTopicHistory, AssistantTopicEntryHistory])), 200, 'Current owner only. At most 100 revisions in version order. Use view=entries for the entry response; use current topic ids for edits.'),
  assistantTopicInspection: route('GET', '/me/assistant-topic-inspection', empty, z.strictObject({ assistantId: Id }), z.null(), data(AssistantTopicInspection), 200, 'Current owner only. Read-only snapshots of up to 20 topics with visible entries, 30 recent curator jobs, and scoped queue health. Model source is null when not recorded.'),
} as const
