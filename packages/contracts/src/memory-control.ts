import { z } from 'zod'
import { data, ErrorResponse, errorStatus, Id, Instant, Version } from './models.js'
import { AssistantTopicEntry } from './assistant-topic.js'

const empty = z.strictObject({})
const params = z.strictObject({ id: Id })
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
const topicEntryText = z.string().trim().min(1).max(300)
const topicTitle = z.string().trim().min(1).max(60)

export const LongMemorySource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('topic_entry'), topicId: Id, entryId: Id, version: Version }),
  z.strictObject({ kind: z.literal('message'), conversationId: Id, messageId: Id }),
])
export type LongMemorySource = z.infer<typeof LongMemorySource>

const taskRef = z.strictObject({ id: Id, version: Version, title: z.string() })
const topicSource = z.strictObject({
  entryId: Id,
  version: Version,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('message'), id: Id, conversationId: Id, sequence: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('task'), id: Id }),
    z.strictObject({ kind: z.literal('material'), id: Id }),
    z.strictObject({ kind: z.literal('manual') }),
  ]).nullable(),
  tasks: z.array(taskRef).max(20),
})
export const AssistantTopicSources = z.strictObject({ id: Id, version: Version, entries: z.array(topicSource).max(100) })
export type AssistantTopicSources = z.infer<typeof AssistantTopicSources>
export const AssistantTopicCorrection = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rename'), expectedVersion: Version, title: topicTitle }),
  z.strictObject({ action: z.literal('replace_entry'), expectedVersion: Version, entryId: Id, text: topicEntryText, section: AssistantTopicEntry.shape.section.optional() }),
  z.strictObject({ action: z.literal('delete_entry'), expectedVersion: Version, entryId: Id }),
  z.strictObject({ action: z.literal('delete_topic'), expectedVersion: Version }),
])
export type AssistantTopicCorrection = z.infer<typeof AssistantTopicCorrection>

const fields = { title: z.string().trim().min(1).max(120), text: z.string().trim().min(1).max(1600) }
const memoryKind = z.enum(['knowledge', 'preference'])
export const LongMemoryDraft = z.strictObject({ ...fields, assistantId: Id, kind: memoryKind, sources: z.array(LongMemorySource).max(10) })
export const LongMemoryChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('confirm'), expectedVersion: Version }),
  z.strictObject({ action: z.literal('replace'), expectedVersion: Version, ...fields }),
  z.strictObject({ action: z.literal('retire'), expectedVersion: Version }),
  z.strictObject({ action: z.literal('merge'), expectedVersion: Version, mergedId: Id, mergedVersion: Version, ...fields }),
])
export const LongMemoryEntry = z.strictObject({
  id: Id,
  kind: memoryKind,
  title: z.string(),
  text: z.string(),
  state: z.enum(['candidate','active','retired']),
  version: Version,
  updatedAt: Instant,
  sources: z.array(LongMemorySource).max(10),
  sourceStatus: z.enum(['current','unavailable']),
  mergedInto: Id.nullable(),
})
export type LongMemoryEntry = z.infer<typeof LongMemoryEntry>

function route<M extends 'GET' | 'POST' | 'PATCH', P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  method: M, path: string, pathParams: P, query: Q, body: B, result: R, rule: string,
) {
  return {
    method, path: '/api/v1' + path, stage: 'MEMORY1' as const, implemented: true,
    access: 'session', status: 200, rule, idempotent: method !== 'GET',
    request: z.strictObject({ params: pathParams, query, headers: (method === 'GET' ? empty : headers) as M extends 'GET' ? typeof empty : typeof headers, body }),
    response: data(result), errors: ErrorResponse, errorStatuses: errorStatus,
  }
}

export const memoryControlRoutes = {
  assistantTopicSources: route('GET', '/me/memory-topics/{id}/sources', params, empty, z.null(), AssistantTopicSources, 'Read a personal topic’s authorized source references.'),
  correctAssistantTopic: route('PATCH', '/me/memory-topics/{id}', params, empty, AssistantTopicCorrection, z.strictObject({ id: Id, version: Version, deleted: z.boolean() }), 'Correct or delete a personal topic or entry at the expected version.'),
  listAssistantLongMemory: route('GET', '/me/assistant-long-memory', empty, z.strictObject({
    assistantId: Id, search: z.string().trim().max(160).optional(), offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  }), z.null(), z.array(LongMemoryEntry).max(100), 'Read structured personal memory and currently authorized sources. Offset follows source visibility and keyword filtering.'),
  proposeAssistantLongMemory: route('POST', '/me/assistant-long-memory', empty, empty, LongMemoryDraft, LongMemoryEntry, 'Create a candidate for owner confirmation.'),
  changeAssistantLongMemory: route('PATCH', '/me/assistant-long-memory/{id}', params, empty, LongMemoryChange, LongMemoryEntry, 'Confirm, replace, merge, or retire a personal memory at the expected version.'),
} as const
