import { z } from 'zod'
import { data, ErrorResponse, errorStatus, Id, Instant, page, Version } from './models.js'

export const AssistantRelationshipMemoryKind = z.enum(['open_thread', 'experience', 'personal_fact'])
const subject = z.string().trim().min(2).max(80)
const text = z.string().trim().min(2).max(600)
const activeStatus = z.enum(['active', 'resolved'])

export const AssistantRelationshipMemory = z.strictObject({
  id: Id,
  kind: AssistantRelationshipMemoryKind,
  subject,
  text,
  status: activeStatus,
  version: Version,
  source: z.strictObject({ conversationId: Id, messageId: Id }),
  createdAt: Instant,
  updatedAt: Instant,
  expiresAt: Instant.nullable(),
})

export type AssistantRelationshipMemory = z.infer<typeof AssistantRelationshipMemory>

export const AssistantRelationshipMemoryUpdate = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('edit'), expectedVersion: Version, subject, text }),
  z.strictObject({ operation: z.enum(['pause', 'resume', 'resolve', 'forget']), expectedVersion: Version }),
])

export const AssistantRelationshipMemoryReceipt = z.strictObject({
  id: Id,
  version: Version,
  status: z.enum(['active', 'resolved', 'forgotten', 'expired']),
})

const empty = z.strictObject({})
const common = { stage: 'CHAT1', implemented: true, access: 'session', status: 200, errors: ErrorResponse, errorStatuses: errorStatus } as const

export const assistantRelationshipMemoryRoutes = {
  assistantRelationshipMemories: {
    ...common, method: 'GET', path: '/api/v1/me/assistant-relationship-memories', idempotent: false,
    rule: 'Current owner only. Lists sourced relationship memories. Use memoryKinds=all to include persistent personal facts. Older clients receive episodes and open threads.',
    request: z.strictObject({ params: empty, headers: empty, body: z.null(),
      query: z.strictObject({ cursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(100).default(30), memoryKinds: z.literal('all').optional() }) }),
    response: page(AssistantRelationshipMemory),
  },
  updateAssistantRelationshipMemory: {
    ...common, method: 'POST', path: '/api/v1/me/assistant-relationship-memories/{id}', idempotent: true,
    rule: 'Current owner and exact version. Pause or resume proactive follow-up, resolve, edit, or forget the memory and prevent source relearning.',
    request: z.strictObject({ params: z.strictObject({ id: Id }), query: empty,
      headers: z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) }), body: AssistantRelationshipMemoryUpdate }),
    response: data(AssistantRelationshipMemoryReceipt),
  },
} as const
