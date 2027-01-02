import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '@research-agent-platform/contracts'
import { explicitReminderNearby, hasMatchingReminder, policyFor, privateConversation,
  recordAssistantProactiveDelivery } from './assistant-greetings.js'
import { loadAssistantProgressContext, type AssistantProgressContext, type AssistantProgressEvidence } from './assistant-progress-context.js'
import { assistantProgressPolicy, defaultProgressQuietHours, savedProgressPolicy } from './assistant-progress-policy.js'
import { canGroundProgressMessage, decideAssistantProgress, type AssistantProgressDecision,
  type AssistantProgressReviewInput } from './assistant-progress-decision.js'
import { progressConfirmationCurrent, progressContinuationRefs, progressContinuationSources, progressEvents,
  pruneStaleProgressEvents, saveProgressDeferred, saveProgressWait, settleProgressEvents,
  type ProgressSourceHint } from './assistant-progress-events.js'
import { hash } from './auth.js'
import { ChatService } from './chat.js'
import type { Config } from './config.js'
import { readTransaction, transaction } from './database.js'
import { ApiError, fail } from './errors.js'
import { serviceFor, type ModelCall } from './execution-worker.js'
import { personalModelRuntime } from './personal-models.js'
import { outsideQuiet } from './personal-followups.js'
import { waitForWorkerDatabase } from './worker-database.js'

const minute = 60_000
const hour = 60 * minute
const leaseMs = 2 * minute
const scanInterval = hour
const minimumReviewGap = 15 * minute
const deliveryLifetime = 2 * hour
const maxFailures = 5
const breachWindow = 30 * minute
const maxBurst = 3
const iso = (at: number) => new Date(at).toISOString()
const normalizedText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

function stableEvidence(evidence:AssistantProgressEvidence){
  const {updatedAt: _updatedAt, progress, reducedFollowup: _reduced, focused: _focused, taskDelivery, ...facts}=evidence
  const delivery = taskDelivery && { revision: taskDelivery.revision, status: taskDelivery.status, summary: taskDelivery.summary }
  return hash(JSON.stringify({...facts, progress:progress?.map(entry=>entry.text), taskDelivery: delivery}))
}

function eventKey(evidence: AssistantProgressEvidence, context: AssistantProgressContext) {
  const related = context.evidence.filter(item => evidence.relatedTaskRefs?.includes(item.ref)).map(stableEvidence).sort()
  return hash(JSON.stringify([stableEvidence(evidence), related]))
}

function legacyEventKey(evidence: AssistantProgressEvidence) {
  const { updatedAt: _updatedAt, progress, ...facts } = evidence
  return `legacy:${hash(JSON.stringify({ ...facts, progress: progress?.map(entry => entry.text) }))}`
}

function recordedEvent(db: DatabaseSync, memberId: string, key: string, aliases?: { legacy: string; confirmationPattern: string }) {
  return db.prepare(`SELECT 1 FROM assistant_progress_receipts WHERE member_id=? AND (event_key IN (?,?) OR event_key GLOB ?)
    AND status<>'abandoned' LIMIT 1`).get(memberId, key, aliases?.legacy ?? null, aliases?.confirmationPattern ?? null)
}

function eventAliases(evidence: AssistantProgressEvidence, key: string) {
  return { legacy: legacyEventKey(evidence), confirmationPattern: `confirmed:${key}:*` }
}

function confirmedEventKey(key: string, source: AssistantProgressEvidence) {
  return `confirmed:${key}:${stableEvidence(source)}`
}

function localChatOnly(config: Config) {
  const im = config.openIm
  return !im.apiURL && !im.publicApiURL && !im.publicWsURL && !im.secretFile && !im.callbackKeyFile && !im.policyEnforced
}

type Review = {
  member_id: string; next_check_at: number | null; reviewed_fingerprint: string | null;
  attempt_fingerprint: string | null; failures: number; lease_id: string; wake_version: number;
}
type Settlement = {
  reason: string; nextAt: number; nextCheckAt?: number | null; reviewed?: string;
  attempt?: string; failures?: number; resultAt?: number;
}

function scope(chat: ChatService, at: number) {
  const { id: memberId, labId } = chat.c.actor
  const row = chat.db.prepare(`SELECT c.id conversation_id,a.id assistant_id,g.device_time_zone,ctl.version account_version
    FROM chat_conversations c
    JOIN auth_accounts account ON account.member_id=c.owner_id AND account.disabled=0
    JOIN chat_contacts a ON a.owner_id=c.owner_id AND a.lab_id=c.lab_id AND a.kind='personal_agent' AND a.principal=a.owner_id
    LEFT JOIN account_controls ctl ON ctl.member_id=c.owner_id
    LEFT JOIN assistant_greetings g ON g.member_id=c.owner_id
    WHERE c.owner_id=? AND c.lab_id=? AND c.kind='personal' AND c.scope_key=?`)
    .get(memberId, labId, `personal:${labId}:${memberId}`)
  if (!row) return
  const policy = policyFor(chat.db, memberId, row.device_time_zone as string | null)
  const preferences = savedProgressPolicy(chat.db, memberId)
  const progress = assistantProgressPolicy(chat.db, memberId, at)
  if (!progress.enabled) return
  const scopes = chat.db.prepare('SELECT kind,target_id,version FROM assistant_progress_scopes WHERE member_id=? ORDER BY kind,target_id').all(memberId)
  const model = personalModelRuntime(chat.db, chat.c.actor, chat.config)
  if (model.source !== 'personal' || !model.enabled) return
  const assistant = chat.contact(String(row.assistant_id))
  if (assistant.identity.kind !== 'personal_agent' || assistant.identity.ownerMemberId !== memberId) return
  const conversation = privateConversation(chat, String(row.conversation_id), assistant.id)
  const timing = { ...(preferences ? { timeZone: preferences.timeZone, quietHours: preferences.quietHours }
    : { timeZone: policy.timeZone, quietHours: policy.quiet ?? defaultProgressQuietHours }), intensity: progress.intensity }
  const authority = hash(JSON.stringify([memberId, conversation.id, conversation.version, assistant.id,
    assistant.profile.version, row.account_version, timing, progress.version, progress.includeChat, progress.focus,
    progress.resumedAt, scopes, model.fingerprint]))
  return { conversation, assistant, authority, timing, progress }
}
type Scope = NonNullable<ReturnType<typeof scope>>
type ReviewHints = { preferredRefs?: string[]; preferredSources?: ProgressSourceHint[] }
type DeliveryHints = ReviewHints & { confirmation?: { waitRef: string; messageRef: string } }

function contextFor(chat: ChatService, target: Scope, at: number, hints: ReviewHints, excludeMessageId?: string) {
  return loadAssistantProgressContext(chat, target.conversation.id, target.assistant.id, at, {
    includeChat: target.progress.includeChat, focus: target.progress.focus, ...hints, excludeMessageId,
  })
}

function reviewHints(chat: ChatService, target: Scope, at: number): ReviewHints {
  const owner = chat.c.actor.id, id = target.conversation.id
  return { preferredRefs: progressContinuationRefs(chat.db, owner, id, at),
    preferredSources: progressContinuationSources(chat.db, owner, id, at) }
}

function recentOutreach(chat: ChatService, at: number) {
  const owner = chat.c.actor.id
  const recentGreetingAt = chat.db.prepare(`SELECT max(created_at) at FROM (
    SELECT d.recorded_at created_at FROM assistant_proactive_deliveries d
    JOIN im_message_outbox o ON o.message_id=d.message_id AND o.status IN ('sent','mirrored')
    WHERE d.member_id=? AND d.context_key IS NULL
      AND NOT EXISTS (SELECT 1 FROM assistant_progress_deliveries p WHERE p.message_id=d.message_id)
      AND NOT EXISTS (SELECT 1 FROM personal_priority_notices n WHERE n.message_id=d.message_id)
    UNION ALL SELECT json_extract(m.document,'$.createdAt') FROM assistant_greetings g
    JOIN chat_messages m ON m.id=g.welcome_message_id
    JOIN im_message_outbox o ON o.message_id=m.id AND o.status IN ('sent','mirrored') WHERE g.member_id=?
  ) WHERE created_at>?`).get(owner, owner, iso(at - 3 * hour))?.at
  const recentContactAt = chat.db.prepare(`SELECT max(created_at) at FROM (
    SELECT coalesce(o.updated_at,d.recorded_at) created_at FROM assistant_proactive_deliveries d
    JOIN im_message_outbox o ON o.message_id=d.message_id AND o.status IN ('sent','mirrored') WHERE d.member_id=?
    UNION ALL SELECT e.created_at FROM assistant_projects p JOIN assistant_project_events e ON e.project_id=p.id
    JOIN im_message_outbox o ON o.message_id=e.message_id AND o.status IN ('sent','mirrored')
    WHERE p.owner_id=? AND e.kind='decision'
      AND (e.event_key='deadline' OR e.event_key LIKE 'advance-check:%' OR json_extract(e.document,'$.timedFollowup')=1)
  ) WHERE created_at>?`).get(owner, owner, iso(at - 20 * hour))?.at
  return { recentGreetingAt: typeof recentGreetingAt === 'string' ? recentGreetingAt : undefined,
    recentContactAt: typeof recentContactAt === 'string' ? recentContactAt : undefined }
}

function checkOpportunity(chat: ChatService, target: Scope, at: number, excludedId = ''): Settlement | undefined {
  const owner = chat.c.actor.id
  const { timeZone, quietHours } = target.timing
  const quietUntil = Date.parse(outsideQuiet(at, timeZone, quietHours))
  if (quietUntil > at) return { reason: 'quiet', nextAt: Math.min(quietUntil, at + scanInterval) }
  const active = chat.db.prepare(`SELECT 1 FROM chat_turns WHERE conversation_id=? AND owner_id=?
    AND status IN ('queued','running') LIMIT 1`).get(target.conversation.id, owner)
  if (active) return { reason: 'active_conversation', nextAt: at + minimumReviewGap }
  if (explicitReminderNearby(chat.db, owner, at)) return { reason: 'near_reminder', nextAt: at + scanInterval }
  const recent = chat.db.prepare(`SELECT count(*) total FROM assistant_progress_deliveries d
    JOIN im_message_outbox o ON o.message_id=d.message_id AND o.status<>'denied'
    WHERE d.member_id=? AND d.message_id<>? AND d.created_at>?`).get(owner, excludedId, iso(at - breachWindow))
  if (Number(recent?.total) >= maxBurst) return { reason: 'outreach_burst', nextAt: at + breachWindow }
}

/** Transport checks the entire model input again because the final text can draw on more than its cited item. */
export function authorizeAssistantProgressDelivery(chat: ChatService, message: ChatMessage, at: number) {
  const stored = chat.db.prepare('SELECT * FROM assistant_progress_deliveries WHERE message_id=?').get(message.id)
  if (!stored) return false
  if (stored.member_id !== chat.c.actor.id || stored.conversation_id !== message.conversationId ||
    stored.assistant_id !== message.senderContactId || at >= Number(stored.reviewed_at) + deliveryLifetime ||
    !message.text || hash(normalizedText(message.text)) !== (stored.text_digest??stored.text_fingerprint)) fail('FORBIDDEN')
  const target = scope(chat, at)
  if (!target || target.authority !== stored.authority_fingerprint || checkOpportunity(chat, target, at, message.id)) fail('FORBIDDEN')
  const hints = stored.review_hints === null ? {} : JSON.parse(String(stored.review_hints)) as DeliveryHints
  const current = contextFor(chat, target, at, hints, message.id)
  const references = chat.db.prepare('SELECT event_key,evidence_ref FROM assistant_progress_receipts WHERE message_id=?').all(message.id)
  if (!references.length || current.fingerprint !== stored.context_fingerprint) fail('FORBIDDEN')
  for (const reference of references) {
    const evidence = current.evidence.find(item => item.ref === reference.evidence_ref)
    if (!evidence || (evidence.title && hasMatchingReminder(chat.db, chat.c.actor.id, evidence.title))) fail('FORBIDDEN')
    const key = eventKey(evidence, current)
    const confirmation = hints.confirmation?.waitRef === evidence.ref && current.evidence.find(item => item.ref === hints.confirmation?.messageRef)
    if (!String(reference.event_key).startsWith('legacy:') && reference.event_key !== (confirmation ? confirmedEventKey(key, confirmation) : key))
      fail('FORBIDDEN')
    const duplicate = chat.db.prepare(`SELECT 1 FROM assistant_progress_receipts WHERE member_id=? AND event_key=? AND message_id<>?
      AND status IN ('unknown','delivered') LIMIT 1`).get(chat.c.actor.id, reference.event_key!, message.id)
    if (duplicate) fail('FORBIDDEN')
  }
  return true
}

function reviewKey(target: Scope, context: AssistantProgressContext, events: ReturnType<typeof progressEvents>) {
  return hash(JSON.stringify([target.authority, context.evidence.filter(item => item.kind !== 'outreach'),
    context.rules?.versions, events.eventKey]))
}

function availableEvidence(context: AssistantProgressContext, target: Scope, events: ReturnType<typeof progressEvents>) {
  const dormant = new Set(events.dormantRefs)
  return context.evidence.filter(evidence => {
    if (!canGroundProgressMessage(evidence) || dormant.has(evidence.ref)) return false
    const resumed = Math.max(target.progress.resumedAt ?? 0, context.sources?.[evidence.ref]?.resumedAt ?? 0)
    return !resumed || Date.parse(evidence.updatedAt) > resumed || events.changes.some(event =>
      event.evidenceRef === evidence.ref && Date.parse(event.occurredAt) > resumed)
  }).map(evidence => evidence.ref)
}

export class AssistantProgressWorker {
  constructor(readonly db: DatabaseSync, readonly config: Config, readonly clock: () => number = Date.now,
    readonly model?: ModelCall, readonly signal?: AbortSignal) {}

  async tick(at = this.clock()) {
    if (!this.config.aiEnabled || this.signal?.aborted) return false
    const due = this.db.prepare(`SELECT r.* FROM assistant_progress_reviews r
      JOIN auth_accounts a ON a.member_id=r.member_id AND a.disabled=0
      JOIN personal_model_settings m ON m.member_id=r.member_id AND m.default_configuration_id IS NOT NULL
      JOIN personal_model_configurations c ON c.id=m.default_configuration_id AND c.member_id=r.member_id AND c.enabled=1
      LEFT JOIN assistant_proactive_settings p ON p.member_id=r.member_id
      LEFT JOIN assistant_progress_preferences preferences ON preferences.member_id=r.member_id
      WHERE r.next_at<=? AND r.lease_until<=? AND COALESCE(preferences.project_enabled,
        COALESCE(preferences.enabled,1)=1 AND COALESCE(p.mode,'contextual')='contextual' AND COALESCE(p.learn_from_chat,1)=1
        AND NOT EXISTS (SELECT 1 FROM assistant_progress_legacy_optouts legacy WHERE legacy.member_id=r.member_id))=1
      ORDER BY r.next_at,r.member_id LIMIT 1`)
    if (!due.get(at, at)) return false
    const write = <T>(operation: () => T) => waitForWorkerDatabase(() => transaction(this.db, operation))
    const job = await write(() => {
      const row = due.get(at, at)
      if (!row) return
      const lease = randomUUID()
      this.db.prepare('UPDATE assistant_progress_reviews SET lease_id=?,lease_until=? WHERE member_id=?')
        .run(lease, Math.max(at, this.clock()) + leaseMs, row.member_id!)
      return { ...row, lease_id: lease } as Review
    })
    if (!job) return false

    const settle = (result: Settlement) => this.db.prepare(`UPDATE assistant_progress_reviews SET
      next_at=CASE WHEN wake_version=? THEN ? ELSE 0 END, next_check_at=?, reviewed_fingerprint=?, attempt_fingerprint=?, failures=?,
      last_result=COALESCE(?,last_result), last_result_at=COALESCE(?,last_result_at), last_skip=?,
      lease_id=NULL, lease_until=0 WHERE member_id=? AND lease_id=?`).run(job.wake_version, result.nextAt,
      result.nextCheckAt !== undefined ? result.nextCheckAt : job.next_check_at, result.reviewed ?? job.reviewed_fingerprint,
      result.attempt ?? job.attempt_fingerprint, result.failures ?? job.failures,
      result.resultAt === undefined ? null : result.reason, result.resultAt ?? null,
      result.resultAt === undefined ? result.reason : null, job.member_id, job.lease_id)
    const later = (reason: string, now = at): Settlement => ({ reason, nextAt: now + scanInterval })
    const chat = () => new ChatService(serviceFor(this.db, job.member_id, this.config).c, this.config, this.clock, { readOnly: true })

    try {
      const prepared = await waitForWorkerDatabase(() => readTransaction(this.db, () => {
        const ownerChat = chat()
        const target = scope(ownerChat, at)
        if (!target) return { skip: later('authority_unavailable') }
        const blocked = checkOpportunity(ownerChat, target, at)
        if (blocked) return { skip: blocked }
        const hints = reviewHints(ownerChat, target, at)
        const context = contextFor(ownerChat, target, at, hints)
        const events = progressEvents(ownerChat, context, target.conversation.id, at, target.progress.resumedAt ?? 0)
        const activeRefs = availableEvidence(context, target, events)
        if (!activeRefs.length) return { skip: later('no_context'), prune: true }
        const key = reviewKey(target, context, events)
        const scheduled = job.next_check_at !== null && job.next_check_at <= at
        if (job.reviewed_fingerprint === key && !scheduled) {
          return { skip: { reason: 'unchanged', nextAt: Math.min(at + scanInterval, job.next_check_at ?? Infinity) }, prune: true }
        }
        const confirmationRefs = new Set(events.waits.flatMap(wait => wait.confirmationRefs ?? []))
        const contactableRefs = context.evidence.filter(item => {
          if (!activeRefs.includes(item.ref) || confirmationRefs.has(item.ref)) return false
          const key = eventKey(item, context)
          const wait = events.waits.find(wait => wait.evidenceRef === item.ref && wait.confirmationRefs)
          if (wait) return context.evidence.some(source => wait.confirmationRefs!.includes(source.ref) &&
            !recordedEvent(this.db, job.member_id, confirmedEventKey(key, source)))
          return !recordedEvent(this.db, job.member_id, key, eventAliases(item, key))
        }).map(item => item.ref)
        const review: AssistantProgressReviewInput = {
          cause: events.changes.length || events.waits.length ? 'change' : scheduled ? 'scheduled' : 'periodic',
          changes: events.changes.filter(item => activeRefs.includes(item.evidenceRef)).slice(0, 10)
            .map(({kind, evidenceRef, occurredAt}) => ({ kind, evidenceRef, occurredAt })),
          waits: events.waits.filter(item => activeRefs.includes(item.evidenceRef)),
          availableRefs: activeRefs,
          contactableRefs,
        }
        return { ownerChat, target, context, hints, key, events, review, outreach: recentOutreach(ownerChat, at) }
      }))
      if ('skip' in prepared) {
        await write(() => {
          if (prepared.prune && this.db.prepare('SELECT 1 FROM assistant_progress_reviews WHERE member_id=? AND lease_id=?')
            .get(job.member_id, job.lease_id)) {
            const now = Math.max(at, this.clock()), current = chat(), target = scope(current, now)
            if (target) {
              const context = contextFor(current, target, now, reviewHints(current, target, now))
              const events = progressEvents(current, context, target.conversation.id, now, target.progress.resumedAt ?? 0)
              pruneStaleProgressEvents(current, target.conversation.id, events, now)
            }
          }
          settle(prepared.skip!)
        })
        return true
      }
      const { ownerChat, target, context, hints, key, events, review, outreach } = prepared
      console.log(`ASSISTANT_PROGRESS_RULES conversation=${target.conversation.id} rules=${context.rules?.versions.join(';')??''}`)
      const recentOwnerActivityAt = context.evidence.filter(item => item.kind === 'private_chat' && item.speaker === 'owner')
        .map(item => item.updatedAt).sort().at(-1)
      const timing = { ...target.timing, ...outreach, recentOwnerActivityAt,
        previousNextCheckAt: job.next_check_at === null ? undefined : iso(job.next_check_at) }
      const decision = await decideAssistantProgress(this.db, this.config, ownerChat.c.actor, context, this.model, this.signal, timing, review)
      await write(() => {
        const now = Math.max(at, this.clock())
        const owned = this.db.prepare('SELECT 1 FROM assistant_progress_reviews WHERE member_id=? AND lease_id=? AND lease_until>?')
          .get(job.member_id, job.lease_id, now)
        if (!owned) return
        if (this.signal?.aborted) return settle(later('worker_interrupted', now))
        const current = chat()
        const currentTarget = scope(current, now)
        if (!currentTarget || currentTarget.authority !== target.authority) return settle(later('authority_changed', now))
        const blocked = checkOpportunity(current, currentTarget, now)
        if (blocked) return settle(blocked)
        const refreshed = contextFor(current, currentTarget, now, reviewHints(current, currentTarget, now))
        const refreshedEvents = progressEvents(current, refreshed, currentTarget.conversation.id, now, currentTarget.progress.resumedAt ?? 0)
        if (refreshed.fingerprint !== context.fingerprint || refreshedEvents.eventKey !== events.eventKey)
          return settle({ reason: 'context_changed', nextAt: now + minimumReviewGap })
        if (decision.kind === 'unavailable') {
          const failures = Math.min((job.attempt_fingerprint === key ? job.failures : 0) + 1, maxFailures)
          const retry = { ...later(decision.reason, now), resultAt: now }
          if (failures === maxFailures) settleProgressEvents(current, currentTarget.conversation.id, refreshedEvents, now)
          const observed = failures === maxFailures
            ? reviewKey(currentTarget, refreshed, progressEvents(current, refreshed, currentTarget.conversation.id, now, currentTarget.progress.resumedAt ?? 0)) : key
          return settle(failures === maxFailures
            ? { ...retry, reviewed: observed, attempt: key, failures, nextCheckAt: null }
            : { ...retry, nextAt: now + hour * 2 ** (failures - 1), attempt: key, failures })
        }
        const reason = this.applyDecision(current, currentTarget, refreshed, refreshedEvents, decision, hints, at, now)
        const observedContext = contextFor(current, currentTarget, now, reviewHints(current, currentTarget, now))
        const observed = reviewKey(currentTarget, observedContext,
          progressEvents(current, observedContext, currentTarget.conversation.id, now, currentTarget.progress.resumedAt ?? 0))
        const requested = (decision.kind === 'message' || decision.kind === 'defer') && decision.nextCheckAt !== null
          ? Date.parse(decision.nextCheckAt) : null
        const nextCheckAt = requested === null ? null : Math.max(now + minimumReviewGap, requested)
        return settle({ reason, nextAt: Math.min(now + scanInterval, nextCheckAt ?? Infinity), nextCheckAt,
          reviewed: observed, attempt: key, failures: 0, resultAt: now })
      })
    } catch (error) {
      const authorityGone = error instanceof ApiError || (error instanceof Error && error.message === 'AUTHORITY_REVOKED')
      await write(() => settle(later(authorityGone ? 'authority_changed' : 'review_error', Math.max(at, this.clock()))))
      if (!authorityGone) throw error
    }
    return true
  }

  private applyDecision(chat: ChatService, target: Scope, context: AssistantProgressContext, events: ReturnType<typeof progressEvents>,
    decision: Exclude<AssistantProgressDecision, { kind: 'unavailable' }>, hints: ReviewHints, reviewedAt: number, at: number) {
    const id = target.conversation.id
    const confirmation = 'confirmation' in decision ? decision.confirmation : undefined
    if (confirmation && !progressConfirmationCurrent(events, confirmation)) return 'context_changed'
    settleProgressEvents(chat, id, events, at, confirmation)
    if (decision.kind === 'wait') return saveProgressWait(chat, id, decision, context, at) ? decision.kind : 'context_changed'
    if (decision.kind === 'conversation') return saveProgressDeferred(chat, id, decision, context, at) ? decision.kind : 'context_changed'
    if (decision.kind === 'message') return this.publish(chat, target, context, decision, hints, reviewedAt, at)
    return decision.kind
  }

  private publish(chat: ChatService, target: Scope, context: ReturnType<typeof loadAssistantProgressContext>,
    decision: Extract<AssistantProgressDecision, { kind: 'message' }>, hints: ReviewHints, reviewedAt: number, at: number) {
    const refs = [decision.evidenceRef, ...(decision.relatedEvidence?.map(item => item.evidenceRef) ?? [])]
    const evidence = context.evidence.filter(item => refs.includes(item.ref) && canGroundProgressMessage(item))
    if (evidence.length !== refs.length) return 'context_changed'
    const memberId = chat.c.actor.id
    if (evidence.some(item => item.title && hasMatchingReminder(this.db, memberId, item.title))) return 'matching_reminder'
    const textFingerprint = hash(normalizedText(decision.text))
    const primary = evidence.find(item => item.ref === decision.evidenceRef)!
    const evidenceFingerprint = stableEvidence(primary)
    const confirmation = decision.confirmation && context.evidence.find(item => item.ref === decision.confirmation?.messageRef)
    const receipts = evidence.map(item => {
      const key = eventKey(item, context)
      return confirmation && decision.confirmation?.waitRef === item.ref
        ? { ref: item.ref, key: confirmedEventKey(key, confirmation) }
        : { ref: item.ref, key, aliases: eventAliases(item, key) }
    })
    if (receipts.some(receipt => recordedEvent(this.db, memberId, receipt.key, receipt.aliases))) return 'duplicate'
    const message = chat.message(target.conversation.id, {
      senderContactId: target.assistant.id, origin: 'service', text: decision.text, mentions: [], resources: [], actionIds: [], turnId: null,
    })
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: target.timing.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
    recordAssistantProactiveDelivery(this.db, this.config, memberId, date, at, message.id)
    this.db.prepare(`INSERT INTO assistant_progress_deliveries
      (message_id,member_id,conversation_id,assistant_id,evidence_refs,context_fingerprint,authority_fingerprint,text_fingerprint,
       reviewed_at,created_at,evidence_fingerprint,text_digest,subject_key,review_hints)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(message.id, memberId, message.conversationId, target.assistant.id,
      JSON.stringify([primary.ref]), context.fingerprint, target.authority, hash(JSON.stringify([message.id,textFingerprint])),
      reviewedAt, iso(at), evidenceFingerprint, textFingerprint, context.sources?.[primary.ref]?.subject ?? null,
      JSON.stringify({ ...hints, ...(decision.confirmation ? { confirmation: {
        waitRef: decision.confirmation.waitRef, messageRef: decision.confirmation.messageRef,
      } } : {}) } satisfies DeliveryHints))
    const record = this.db.prepare(`INSERT INTO assistant_progress_receipts(message_id,member_id,event_key,evidence_ref,status,updated_at)
      VALUES (?,?,?,?,'queued',?)`)
    for (const receipt of receipts) record.run(message.id, memberId, receipt.key, receipt.ref, iso(at))
    if (!localChatOnly(this.config)) return 'queued'
    this.db.prepare("UPDATE im_message_outbox SET status='mirrored',updated_at=? WHERE message_id=?").run(iso(at), message.id)
    return 'delivered'
  }
}
