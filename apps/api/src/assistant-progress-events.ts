import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ProgressScopeKind } from '@research-agent-platform/contracts'
import { loadAssistantProgressContext, type AssistantProgressContext, type AssistantProgressEvidence } from './assistant-progress-context.js'
import { assistantProgressPolicy } from './assistant-progress-policy.js'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { ApiError } from './errors.js'

export const progressEventKinds = ['delivery', 'dependency_clear', 'issue_change', 'owner_confirmation'] as const
export type ProgressEventKind = typeof progressEventKinds[number]
export type ProgressConfirmation = { waitRef: string; messageRef: string; anchor: string }
export type ProgressSourceHint = { taskId?: string; topicId?: string; messageId?: string; projectId?: string; recordId?: string }
type Change = { kind: Exclude<ProgressEventKind, 'owner_confirmation'>; evidenceRef: string; key: string; occurredAt: string }
type Wait = { evidenceRef: string; eventKind: ProgressEventKind; condition: string; confirmationRefs?: string[] }
type Observation = { ref: string; delivery: string | null; blocked: number | null; issue: string }
type WaitRow = { evidence_ref: string; event_evidence_ref: string; event_kind: ProgressEventKind; condition_field: 'text' | 'title' | null;
  condition_start: number | null; condition_length: number | null; condition_digest: string | null; created_at: number; message_sequence: number }
type DeferredRow = { id: string; evidence_ref: string; basis_key: string; source_hints: string; expires_at: number }

const deferredLifetime = 30 * 86_400_000
const maxPending = 12
const eventLabels = { delivery: '新交付', dependency_clear: '依赖解除', issue_change: '问题变化' }
const digest = (value: unknown) => hash(JSON.stringify(value))

function canTrack(item: AssistantProgressEvidence) {
  return item.kind !== 'outreach' && item.status !== 'context' && item.status !== 'preference' &&
    item.status !== 'completed' && item.status !== 'cancelled' && item.assignment !== 'invited' &&
    (item.kind !== 'private_chat' || item.speaker === 'owner')
}

function observation(item: AssistantProgressEvidence, context: AssistantProgressContext): Observation {
  const source = context.sources?.[item.ref]
  return { ref: item.ref, delivery: item.taskDelivery ? digest([item.ref, item.taskDelivery.revision]) : null,
    blocked: item.dependencyBlocked === undefined ? null : Number(item.dependencyBlocked),
    issue: digest([item.status, item.title, item.text, item.assignment, item.progress?.map(entry => entry.text),
      item.relatedTaskRefs, source?.taskId, source?.topicId, source?.messageId, source?.projectId, source?.recordId]) }
}

function deferredRows(db: DatabaseSync, memberId: string, conversationId: string, at: number) {
  return db.prepare(`SELECT id,evidence_ref,basis_key,source_hints,expires_at FROM assistant_progress_deferred WHERE member_id=? AND conversation_id=?
    AND cancelled_at IS NULL AND consumed_at IS NULL AND expires_at>? ORDER BY expires_at,id`).all(memberId, conversationId, at) as DeferredRow[]
}

export function progressContinuationRefs(db: DatabaseSync, memberId: string, conversationId: string, at: number) {
  const waiting = db.prepare(`SELECT evidence_ref,event_evidence_ref FROM assistant_progress_waits
    WHERE member_id=? AND conversation_id=? ORDER BY created_at,evidence_ref`).all(memberId, conversationId)
  return [...new Set([...waiting.flatMap(row => [String(row.evidence_ref), String(row.event_evidence_ref)]),
    ...deferredRows(db, memberId, conversationId, at).map(row => row.evidence_ref)])]
}

export function progressContinuationSources(db: DatabaseSync, memberId: string, conversationId: string, at: number): ProgressSourceHint[] {
  const waiting = db.prepare('SELECT source_hints FROM assistant_progress_waits WHERE member_id=? AND conversation_id=? ORDER BY created_at,evidence_ref')
    .all(memberId, conversationId)
  return [...waiting, ...deferredRows(db, memberId, conversationId, at)].flatMap(row => JSON.parse(String(row.source_hints)) as ProgressSourceHint[])
}

function sourceHints(item: AssistantProgressEvidence, context: AssistantProgressContext) {
  return JSON.stringify(deferredEvidence(item, context).flatMap(value => {
    const source = context.sources?.[value.ref]
    if (!source) return []
    const { taskId, topicId, messageId, projectId, recordId } = source
    return [{ taskId, topicId, messageId, projectId, recordId }]
  }))
}

function currentCondition(row: WaitRow, item: AssistantProgressEvidence) {
  if (!row.condition_field) return row.event_kind === 'owner_confirmation' ? undefined : eventLabels[row.event_kind]
  const excerpt = item[row.condition_field]?.substring(row.condition_start!, row.condition_start! + row.condition_length!)
  if (excerpt && hash(excerpt) === row.condition_digest) return excerpt
}

/** A source wake is a scheduling hint. Compare authorized current facts, so old
 * deliveries, nonsemantic edits and writes replayed by a client are harmless. */
export function progressEvents(chat: ChatService, context: AssistantProgressContext, conversationId: string, at: number, resumedAt = 0) {
  const { db, c: { actor } } = chat
  const items = new Map(context.evidence.map(item => [item.ref, item]))
  const previous = new Map(db.prepare(`SELECT evidence_ref,delivery_key,dependency_blocked,issue_key FROM assistant_progress_event_observations
    WHERE member_id=? AND conversation_id=?`).all(actor.id, conversationId).map(row => [String(row.evidence_ref), row]))
  const observations = context.evidence.filter(item => canTrack(item) || item.kind === 'team_task' && item.assignment !== 'invited')
    .map(item => observation(item, context))
  const changes: Change[] = []
  for (const next of observations) {
    const before = previous.get(next.ref)
    const item = items.get(next.ref)!
    if (next.delivery && next.delivery !== before?.delivery_key) changes.push({ kind: 'delivery', evidenceRef: next.ref,
      key: next.delivery, occurredAt: item.taskDelivery!.updatedAt })
    if (next.blocked === 0 && before?.dependency_blocked === 1) {
      const source = context.sources?.[next.ref]
      const occurredAt = source?.dependencyAcceptedAt ?? item.updatedAt
      const resumed = Math.max(resumedAt, source?.resumedAt ?? 0)
      if (!resumed || Date.parse(occurredAt) > resumed) changes.push({ kind: 'dependency_clear', evidenceRef: next.ref,
        key: digest(['dependency_clear', next.ref, next.issue, item.projectFacts]), occurredAt })
    }
    if (canTrack(item) && item.kind !== 'private_chat' && (before ? before.issue_key !== next.issue : item.status === 'open_thread'))
      changes.push({ kind: 'issue_change', evidenceRef: next.ref, key: digest(['issue_change', next.ref, next.issue]), occurredAt: item.updatedAt })
  }

  const stored = db.prepare('SELECT * FROM assistant_progress_waits WHERE member_id=? AND conversation_id=? ORDER BY evidence_ref')
    .all(actor.id, conversationId) as WaitRow[]
  const deferred = deferredRows(db, actor.id, conversationId, at)
  const answers = new Map<string, { sequence: number; text: string }>()
  const learnsFromChat = !stored.some(wait => wait.event_kind === 'owner_confirmation') || assistantProgressPolicy(db, actor.id, at).includeChat
  if (learnsFromChat && stored.some(wait => wait.event_kind === 'owner_confirmation')) {
    const allowed = new Map(context.evidence.filter(item => item.kind === 'private_chat' && item.speaker === 'owner' && item.text && !clearSmallTalk.test(item.text))
      .flatMap(item => {
        const messageId = context.sources?.[item.ref]?.messageId
        return messageId ? [[messageId, item] as const] : []
      }))
    const rows = db.prepare(`SELECT id,sequence FROM chat_messages WHERE conversation_id=? AND id IN
     (SELECT value FROM json_each(?)) ORDER BY sequence DESC`).all(conversationId, JSON.stringify([...allowed.keys()]))
    for (const row of rows) {
      const item = allowed.get(String(row.id))!
      answers.set(item.ref, { sequence: Number(row.sequence), text: item.text! })
    }
  }
  const waits: Wait[] = []
  const dormant = new Set<string>()
  const staleWaits: string[] = []
  for (const row of stored) {
    const item = items.get(row.evidence_ref)
    const condition = item && canTrack(item) && currentCondition(row, item)
    if (!condition || !items.has(row.event_evidence_ref) || row.event_kind === 'owner_confirmation' && !learnsFromChat) {
      staleWaits.push(row.evidence_ref)
      continue
    }
    const base = { evidenceRef: row.evidence_ref, eventKind: row.event_kind, condition }
    if (row.event_kind === 'owner_confirmation') {
      const confirmationRefs = [...answers].filter(([, answer]) => answer.sequence > row.message_sequence).slice(0, 6).map(([ref]) => ref)
      if (confirmationRefs.length) { waits.push({ ...base, confirmationRefs }); continue }
    } else if (changes.some(change => change.kind === row.event_kind && change.evidenceRef === row.event_evidence_ref)) {
      waits.push(base)
      continue
    }
    dormant.add(row.evidence_ref)
    dormant.add(row.event_evidence_ref)
  }
  const staleDeferred: string[] = []
  for (const row of deferred) {
    const item = items.get(row.evidence_ref)
    if (!item || !canTrack(item) || deferredBasis(item, context) !== row.basis_key) staleDeferred.push(row.id)
    else dormant.add(row.evidence_ref)
  }
  const eventKey = digest([changes.map(({ kind, evidenceRef, key }) => [kind, evidenceRef, key]), waits, [...dormant], staleWaits, staleDeferred])
  return { eventKey, changes, waits, dormantRefs: [...dormant], observations, answers, staleWaits, staleDeferred }
}

export function progressConfirmationCurrent(events: ReturnType<typeof progressEvents>, confirmation: ProgressConfirmation) {
  const wait = events.waits.find(value => value.evidenceRef === confirmation.waitRef && value.eventKind === 'owner_confirmation')
  const anchor = confirmation.anchor.trim()
  return !!wait?.confirmationRefs?.includes(confirmation.messageRef) && /[\p{L}\p{N}]/u.test(anchor) &&
    anchor.length >= 2 && (events.answers.get(confirmation.messageRef)?.text.includes(anchor) ?? false)
}

export function pruneStaleProgressEvents(chat: ChatService, conversationId: string, events: ReturnType<typeof progressEvents>, at: number) {
  const { db, c: { actor } } = chat
  const remove = db.prepare('DELETE FROM assistant_progress_waits WHERE member_id=? AND conversation_id=? AND evidence_ref=?')
  for (const ref of events.staleWaits) remove.run(actor.id, conversationId, ref)
  db.prepare(`UPDATE assistant_progress_deferred SET cancelled_at=? WHERE member_id=? AND conversation_id=?
    AND consumed_at IS NULL AND cancelled_at IS NULL AND (expires_at<=? OR id IN (SELECT value FROM json_each(?)))`)
    .run(at, actor.id, conversationId, at, JSON.stringify(events.staleDeferred))
}

/** Call inside the review transaction after checking that the snapshot is current. */
export function settleProgressEvents(chat: ChatService, conversationId: string, events: ReturnType<typeof progressEvents>, at: number,
  confirmation?: ProgressConfirmation) {
  const { db, c: { actor } } = chat
  const observe = db.prepare(`INSERT INTO assistant_progress_event_observations VALUES (?,?,?,?,?,?)
    ON CONFLICT(member_id,conversation_id,evidence_ref) DO UPDATE SET delivery_key=excluded.delivery_key,
    dependency_blocked=excluded.dependency_blocked,issue_key=excluded.issue_key
    WHERE delivery_key IS NOT excluded.delivery_key OR dependency_blocked IS NOT excluded.dependency_blocked OR issue_key IS NOT excluded.issue_key`)
  for (const row of events.observations) observe.run(actor.id, conversationId, row.ref, row.delivery, row.blocked, row.issue)

  pruneStaleProgressEvents(chat, conversationId, events, at)
  const remove = db.prepare('DELETE FROM assistant_progress_waits WHERE member_id=? AND conversation_id=? AND evidence_ref=?')
  const advance = db.prepare('UPDATE assistant_progress_waits SET message_sequence=? WHERE member_id=? AND conversation_id=? AND evidence_ref=?')
  for (const wait of events.waits) {
    if (!wait.confirmationRefs || confirmation?.waitRef === wait.evidenceRef && progressConfirmationCurrent(events, confirmation)) {
      remove.run(actor.id, conversationId, wait.evidenceRef)
    } else {
      const sequence = Math.max(...wait.confirmationRefs.map(ref => events.answers.get(ref)!.sequence))
      advance.run(sequence, actor.id, conversationId, wait.evidenceRef)
    }
  }
}

export function saveProgressWait(chat: ChatService, conversationId: string, decision: {
  evidenceRef: string; eventKind: ProgressEventKind; condition: string; eventEvidenceRef?: string
}, context: AssistantProgressContext, at: number) {
  const { db, c: { actor } } = chat
  const item = context.evidence.find(value => value.ref === decision.evidenceRef && canTrack(value))
  if (!item) return false
  const eventRef = decision.eventEvidenceRef ?? item.ref
  const eventSource = context.evidence.find(value => value.ref === eventRef)
  if (!eventSource || eventRef !== item.ref && !item.relatedTaskRefs?.includes(eventRef)) return false
  if (decision.eventKind === 'delivery' && (eventSource.kind !== 'team_task' || eventSource.status === 'draft') ||
      decision.eventKind === 'dependency_clear' && eventSource.dependencyBlocked !== true ||
      decision.eventKind === 'issue_change' && eventSource.kind === 'private_chat') return false
  const quote = decision.condition.trim()
  const field = (['text', 'title'] as const).find(key => quote && quote.length <= 180 && item[key]?.includes(quote))
  if (decision.eventKind === 'owner_confirmation' && (!field || !assistantProgressPolicy(db, actor.id, at).includeChat)) return false
  const count = db.prepare(`SELECT COUNT(*) AS count FROM assistant_progress_waits WHERE member_id=? AND conversation_id=? AND evidence_ref<>?`)
    .get(actor.id, conversationId, item.ref)
  if (Number(count?.count) >= maxPending) return false
  const sequence = Number(db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM chat_messages WHERE conversation_id=?').get(conversationId)?.sequence)
  db.prepare(`INSERT INTO assistant_progress_waits (member_id,conversation_id,evidence_ref,event_evidence_ref,event_kind,
    condition_field,condition_start,condition_length,condition_digest,source_hints,created_at,message_sequence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(member_id,conversation_id,evidence_ref) DO UPDATE SET event_evidence_ref=excluded.event_evidence_ref,
    event_kind=excluded.event_kind,condition_field=excluded.condition_field,condition_start=excluded.condition_start,
    condition_length=excluded.condition_length,condition_digest=excluded.condition_digest,source_hints=excluded.source_hints,created_at=excluded.created_at,
    message_sequence=excluded.message_sequence`).run(actor.id, conversationId, item.ref, eventRef, decision.eventKind,
    field ?? null, field ? item[field]!.indexOf(quote) : null, field ? quote.length : null, field ? hash(quote) : null,
    sourceHints(item, context), at, sequence)
  return true
}

function deferredBasis(item: AssistantProgressEvidence, context: AssistantProgressContext) {
  return digest(deferredEvidence(item, context).map(value => [observation(value, context), value.taskDelivery?.status, value.taskDelivery?.summary,
    value.dueAt, value.dueDate, value.projectFacts]))
}

export function saveProgressDeferred(chat: ChatService, conversationId: string, decision: { evidenceRef: string },
  context: AssistantProgressContext, at: number) {
  const { db, c: { actor } } = chat
  const item = context.evidence.find(value => value.ref === decision.evidenceRef && canTrack(value))
  if (!item) return false
  const active = deferredRows(db, actor.id, conversationId, at)
  if (active.some(row => row.evidence_ref === item.ref) || active.length >= maxPending) return false
  const result = db.prepare(`INSERT INTO assistant_progress_deferred (id,member_id,conversation_id,evidence_ref,basis_key,source_hints,expires_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(member_id,conversation_id,evidence_ref,basis_key) DO NOTHING`)
    .run(randomUUID(), actor.id, conversationId, item.ref, deferredBasis(item, context), sourceHints(item, context), at + deferredLifetime)
  return result.changes === 1
}

export function cancelProgressContinuations(db: DatabaseSync, memberId: string, evidenceRef?: string, at = Date.now()) {
  const ref = evidenceRef ?? null
  db.prepare(`DELETE FROM assistant_progress_waits WHERE member_id=? AND (? IS NULL OR evidence_ref=? OR event_evidence_ref=?)`)
    .run(memberId, ref, ref, ref)
  db.prepare(`UPDATE assistant_progress_deferred SET cancelled_at=? WHERE member_id=? AND (? IS NULL OR evidence_ref=?)
    AND consumed_at IS NULL AND cancelled_at IS NULL`).run(at, memberId, ref, ref)
}

export function cancelProgressScopeContinuations(db: DatabaseSync, memberId: string, kind: ProgressScopeKind, id: string, at: number) {
  const path = { task: '$.taskId', personal_task: '$.taskId', project: '$.projectId', personal_project: '$.projectId', topic: '$.topicId' }[kind]
  const matches = 'EXISTS (SELECT 1 FROM json_each(source_hints) hint WHERE json_extract(hint.value,?)=?)'
  db.prepare(`DELETE FROM assistant_progress_waits WHERE member_id=? AND ${matches}`).run(memberId, path, id)
  db.prepare(`UPDATE assistant_progress_deferred SET cancelled_at=? WHERE member_id=? AND consumed_at IS NULL AND cancelled_at IS NULL AND ${matches}`)
    .run(at, memberId, path, id)
}

export function progressContinuationReplySubject(db: DatabaseSync, memberId: string, conversationId: string, replyId: string, at: number):
  { ref: string; subject?: string } | undefined {
  const source = db.prepare(`SELECT 1 FROM chat_messages m JOIN chat_contacts c ON c.id=json_extract(m.document,'$.senderContactId')
    WHERE m.id=? AND m.conversation_id=? AND c.kind='human' AND c.owner_id=? AND json_extract(m.document,'$.origin')='human'
    AND NOT EXISTS (SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)`).get(replyId, conversationId, memberId)
  if (!source) return
  const refs = db.prepare(`SELECT evidence_ref,json_extract(source_hints,'$[0].topicId') topic_id FROM assistant_progress_waits WHERE member_id=? AND conversation_id=?
    AND json_extract(source_hints,'$[0].messageId')=?
    UNION SELECT evidence_ref,json_extract(source_hints,'$[0].topicId') topic_id FROM assistant_progress_deferred WHERE member_id=? AND conversation_id=?
    AND expires_at>? AND consumed_at IS NULL AND cancelled_at IS NULL AND json_extract(source_hints,'$[0].messageId')=?
    LIMIT 2`).all(memberId, conversationId, replyId, memberId, conversationId, at, replyId)
  if (refs.length === 1) {
    const row = refs[0]!
    return { ref: String(row.evidence_ref), ...(row.topic_id ? { subject: `topic:${row.topic_id}` } : {}) }
  }
}

type RelatedTurn = { text: string; messageIds: readonly string[]; memoryIds?: readonly string[]; topicId?: string }
type ConversationContinuation = { id: string; fingerprint: string; replyFingerprint: string; evidence: AssistantProgressEvidence[] }
const clearSmallTalk = /^(?:你好|您好|嗨|哈喽|早(?:上好|安)?|午安|晚上好|晚安|在吗|谢谢(?:你)?|多谢|好的|好吧|收到|hello|hi|hey|good (?:morning|night|evening)|thanks|thank you|ok(?:ay)?)[\s\p{P}\p{S}]*$/iu
const matchText = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

function deferredEvidence(item: AssistantProgressEvidence, context: AssistantProgressContext) {
  return [item, ...context.evidence.filter(value => item.relatedTaskRefs?.includes(value.ref)).sort((a, b) => a.ref.localeCompare(b.ref))]
}

function relatedEvidence(context: AssistantProgressContext, item: AssistantProgressEvidence, turn: RelatedTurn) {
  const turnText = matchText(turn.text)
  return deferredEvidence(item, context).some(value => {
    const source = context.sources?.[value.ref]
    if (source?.messageId && turn.messageIds.includes(source.messageId) || source?.topicId && turn.topicId === source.topicId ||
        source?.recordId && turn.memoryIds?.includes(source.recordId)) return true
    const title = matchText(value.title ?? '')
    return title.length >= 4 && turnText.includes(title)
  })
}

function deferredContext(chat: ChatService, conversationId: string, assistantId: string, at: number,
  preferredRefs: string[], preferredSources: ProgressSourceHint[], published = false) {
  const { db, c: { actor } } = chat
  const policy = assistantProgressPolicy(db, actor.id, at)
  if (!policy.enabled) return
  try {
    const context = loadAssistantProgressContext(chat, conversationId, assistantId, at, { includeChat: policy.includeChat, focus: published ? null : policy.focus,
      preferredRefs, preferredSources })
    return { policy, context }
  }
  catch (error) { if (error instanceof ApiError && ['FORBIDDEN', 'NOT_FOUND', 'VERSION_CONFLICT'].includes(error.code)) return; throw error }
}

function deferredFingerprint(id: string, item: AssistantProgressEvidence, snapshot: NonNullable<ReturnType<typeof deferredContext>>) {
  const { policy, context } = snapshot
  return digest([id, policy.version, policy.focus, policy.includeChat, [...(context.rules?.versions ?? [])].sort(), deferredBasis(item, context)])
}

function readDeferred(chat: ChatService, conversationId: string, assistantId: string, at: number, select: (item: AssistantProgressEvidence,
  context: AssistantProgressContext, row: DeferredRow) => boolean): ConversationContinuation | undefined {
  const { db, c: { actor } } = chat
  const rows = deferredRows(db, actor.id, conversationId, at)
  if (!rows.length) return
  const snapshot = deferredContext(chat, conversationId, assistantId, at, rows.map(row => row.evidence_ref),
    rows.flatMap(row => JSON.parse(row.source_hints) as ProgressSourceHint[]))
  if (!snapshot) return
  const { context } = snapshot
  for (const entry of rows) {
    const item = context.evidence.find(value => value.ref === entry.evidence_ref && canTrack(value))
    if (!item || deferredBasis(item, context) !== entry.basis_key || !select(item, context, entry)) continue
    return { id: entry.id, fingerprint: deferredFingerprint(entry.id, item, snapshot), replyFingerprint: entry.basis_key,
      evidence: deferredEvidence(item, context) }
  }
}

export function relatedProgressDeferred(chat: ChatService, conversationId: string, assistantId: string, turn: RelatedTurn, at: number) {
  if (!turn.text.trim() || clearSmallTalk.test(turn.text.trim())) return
  return readDeferred(chat, conversationId, assistantId, at, (item, context) => relatedEvidence(context, item, turn))
}

export function progressDeferredCurrent(chat: ChatService, conversationId: string, assistantId: string,
  continuation: ConversationContinuation, at: number) {
  const current = readDeferred(chat, conversationId, assistantId, at, (_item, _context, row) => row.id === continuation.id)
  return current?.fingerprint === continuation.fingerprint
}

/** Called within the same transaction and savepoint as the related reply. */
export function consumeProgressDeferred(chat: ChatService, conversationId: string, continuation: ConversationContinuation, replyMessageId: string, at: number) {
  return chat.db.prepare(`UPDATE assistant_progress_deferred SET consumed_at=?,reply_message_id=?,reply_fingerprint=? WHERE id=? AND member_id=? AND conversation_id=?
    AND consumed_at IS NULL AND cancelled_at IS NULL AND expires_at>?`)
    .run(at, replyMessageId, continuation.replyFingerprint, continuation.id, chat.c.actor.id, conversationId, at).changes === 1
}

export function progressDeferredReplyCurrent(chat: ChatService, conversationId: string, assistantId: string, replyMessageId: string, at: number) {
  const row = chat.db.prepare('SELECT * FROM assistant_progress_deferred WHERE reply_message_id=?').get(replyMessageId)
  if (!row) return true
  if (row.member_id !== chat.c.actor.id || row.conversation_id !== conversationId) return false
  const snapshot = deferredContext(chat, conversationId, assistantId, at, [String(row.evidence_ref)], JSON.parse(String(row.source_hints)) as ProgressSourceHint[], true)
  const item = snapshot?.context.evidence.find(value => value.ref === row.evidence_ref && canTrack(value))
  return !!item && deferredBasis(item, snapshot!.context) === row.reply_fingerprint
}
