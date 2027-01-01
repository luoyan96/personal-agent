import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '@research-agent-platform/contracts'
import { explicitReminderNearby, hasMatchingReminder, policyFor, privateConversation,
  recordAssistantProactiveDelivery, waitUntilIdle } from './assistant-greetings.js'
import { loadAssistantProgressContext } from './assistant-progress-context.js'
import { defaultProgressQuietHours, savedProgressPolicy } from './assistant-progress-policy.js'
import type { AssistantProgressEvidence } from './assistant-progress-context.js'
import { decideAssistantProgress, type AssistantProgressDecision } from './assistant-progress-decision.js'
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
const iso = (at: number) => new Date(at).toISOString()
const normalizedText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

function stableEvidence(evidence:AssistantProgressEvidence){
  const {updatedAt: _updatedAt, progress, ...facts}=evidence
  return hash(JSON.stringify({...facts,progress:progress?.map(entry=>entry.text)}))
}

type Review = {
  member_id: string; next_check_at: number | null; reviewed_fingerprint: string | null;
  attempt_fingerprint: string | null; failures: number; lease_id: string;
}
type Settlement = {
  reason: string; nextAt: number; nextCheckAt?: number | null; reviewed?: string;
  attempt?: string; failures?: number; resultAt?: number;
}

function scope(chat: ChatService) {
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
  if (policy.settings.mode !== 'contextual' || !policy.settings.learnFromChat) return
  const preferences = savedProgressPolicy(chat.db, memberId)
  if (preferences && !preferences.enabled) return
  const scopes = chat.db.prepare('SELECT kind,target_id,version FROM assistant_progress_scopes WHERE member_id=? ORDER BY kind,target_id').all(memberId)
  const model = personalModelRuntime(chat.db, chat.c.actor, chat.config)
  if (model.source !== 'personal' || !model.enabled) return
  const assistant = chat.contact(String(row.assistant_id))
  if (assistant.identity.kind !== 'personal_agent' || assistant.identity.ownerMemberId !== memberId) return
  const conversation = privateConversation(chat, String(row.conversation_id), assistant.id)
  const timing = preferences ? { timeZone: preferences.timeZone, quietHours: preferences.quietHours }
    : { timeZone: policy.timeZone, quietHours: policy.quiet ?? defaultProgressQuietHours }
  const authority = hash(JSON.stringify([memberId, conversation.id, conversation.version, assistant.id,
    assistant.profile.version, row.account_version, policy.settings.version, timing, preferences?.version, scopes, model.fingerprint]))
  return { conversation, assistant, authority, timing }
}
type Scope = NonNullable<ReturnType<typeof scope>>

function checkOpportunity(chat: ChatService, target: Scope, at: number, excludedId = ''): Settlement | undefined {
  const owner = chat.c.actor.id
  const { timeZone, quietHours } = target.timing
  const quietUntil = Date.parse(outsideQuiet(at, timeZone, quietHours))
  if (quietUntil > at) return { reason: 'quiet', nextAt: Math.min(quietUntil, at + scanInterval) }
  const idleAt = waitUntilIdle(chat, target.conversation.id, at)
  if (idleAt > at) return { reason: 'active_conversation', nextAt: Math.min(idleAt, at + scanInterval) }
  if (explicitReminderNearby(chat.db, owner, at)) return { reason: 'near_reminder', nextAt: at + scanInterval }
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
  const recent = chat.db.prepare(`SELECT 1 FROM assistant_proactive_deliveries d
    LEFT JOIN assistant_progress_deliveries p ON p.message_id=d.message_id
    LEFT JOIN im_message_outbox outbound ON outbound.message_id=d.message_id
    WHERE d.member_id=? AND d.message_id<>? AND COALESCE(outbound.status,'pending')<>'denied' AND (
      d.recorded_at>? OR ((p.message_id IS NOT NULL OR d.context_key IS NOT NULL) AND (d.local_date=? OR d.recorded_at>?))
    )
    UNION ALL SELECT 1 FROM assistant_greetings g JOIN chat_messages m ON m.id=g.welcome_message_id
      WHERE g.member_id=? AND json_extract(m.document,'$.createdAt')>?
    UNION ALL SELECT 1 FROM assistant_projects p JOIN assistant_project_events e ON e.project_id=p.id
      WHERE p.owner_id=? AND e.message_id IS NOT NULL AND e.kind='decision' AND e.created_at>?
      AND (e.event_key='deadline' OR e.event_key LIKE 'advance-check:%' OR json_extract(e.document,'$.timedFollowup')=1)
    LIMIT 1`).get(owner, excludedId, iso(at - 3 * hour), date, iso(at - 20 * hour), owner, iso(at - 3 * hour), owner, iso(at - 3 * hour))
  if (recent) return { reason: 'near_outreach', nextAt: at + scanInterval }
}

/** Transport checks the entire model input again because the final text can draw on more than its cited item. */
export function authorizeAssistantProgressDelivery(chat: ChatService, message: ChatMessage, at: number) {
  const stored = chat.db.prepare('SELECT * FROM assistant_progress_deliveries WHERE message_id=?').get(message.id)
  if (!stored) return false
  if (stored.member_id !== chat.c.actor.id || stored.conversation_id !== message.conversationId ||
    stored.assistant_id !== message.senderContactId || at >= Number(stored.reviewed_at) + deliveryLifetime ||
    !message.text || hash(normalizedText(message.text)) !== (stored.text_digest??stored.text_fingerprint)) fail('FORBIDDEN')
  const target = scope(chat)
  if (!target || target.authority !== stored.authority_fingerprint || checkOpportunity(chat, target, at, message.id)) fail('FORBIDDEN')
  const current = loadAssistantProgressContext(chat, target.conversation.id, target.assistant.id, at, { excludeMessageId: message.id })
  const [reference] = JSON.parse(String(stored.evidence_refs)) as string[]
  const evidence = current.evidence.find(item => item.ref === reference)
  if (!evidence || current.fingerprint !== stored.context_fingerprint ||
    (evidence.title && hasMatchingReminder(chat.db, chat.c.actor.id, evidence.title))) fail('FORBIDDEN')
  return true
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
      WHERE r.next_at<=? AND r.lease_until<=? AND COALESCE(p.mode,'contextual')='contextual' AND COALESCE(p.learn_from_chat,1)=1
        AND COALESCE(preferences.enabled,1)=1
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
      next_at=?, next_check_at=?, reviewed_fingerprint=?, attempt_fingerprint=?, failures=?,
      last_result=COALESCE(?,last_result), last_result_at=COALESCE(?,last_result_at), last_skip=?,
      lease_id=NULL, lease_until=0 WHERE member_id=? AND lease_id=?`).run(result.nextAt,
      result.nextCheckAt !== undefined ? result.nextCheckAt : job.next_check_at, result.reviewed ?? job.reviewed_fingerprint,
      result.attempt ?? job.attempt_fingerprint, result.failures ?? job.failures,
      result.resultAt === undefined ? null : result.reason, result.resultAt ?? null,
      result.resultAt === undefined ? result.reason : null, job.member_id, job.lease_id)
    const later = (reason: string, now = at): Settlement => ({ reason, nextAt: now + scanInterval })
    const chat = () => new ChatService(serviceFor(this.db, job.member_id, this.config).c, this.config, this.clock, { readOnly: true })

    try {
      const prepared = await waitForWorkerDatabase(() => readTransaction(this.db, () => {
        const ownerChat = chat()
        const target = scope(ownerChat)
        if (!target) return { skip: later('authority_unavailable') }
        const blocked = checkOpportunity(ownerChat, target, at)
        if (blocked) return { skip: blocked }
        const context = loadAssistantProgressContext(ownerChat, target.conversation.id, target.assistant.id, at)
        if (!context.evidence.some(item => item.kind !== 'outreach')) return { skip: later('no_context') }
        const key = hash(JSON.stringify([target.authority, context.evidence.filter(item => item.kind !== 'outreach'),context.rules?.versions]))
        if (job.reviewed_fingerprint === key && (job.next_check_at === null || job.next_check_at > at)) {
          return { skip: { reason: 'unchanged', nextAt: Math.min(at + scanInterval, job.next_check_at ?? Infinity) } }
        }
        return { ownerChat, target, context, key }
      }))
      if ('skip' in prepared) {
        await write(() => settle(prepared.skip!))
        return true
      }
      const { ownerChat, target, context, key } = prepared
      console.log(`ASSISTANT_PROGRESS_RULES conversation=${target.conversation.id} rules=${context.rules?.versions.join(';')??''}`)
      const timing = { ...target.timing, previousNextCheckAt: job.next_check_at === null ? undefined : iso(job.next_check_at) }
      const decision = await decideAssistantProgress(this.db, this.config, ownerChat.c.actor, context, this.model, this.signal, timing)
      await write(() => {
        const now = Math.max(at, this.clock())
        const owned = this.db.prepare('SELECT 1 FROM assistant_progress_reviews WHERE member_id=? AND lease_id=? AND lease_until>?')
          .get(job.member_id, job.lease_id, now)
        if (!owned) return
        if (this.signal?.aborted) return settle(later('worker_interrupted', now))
        const current = chat()
        const currentTarget = scope(current)
        if (!currentTarget || currentTarget.authority !== target.authority) return settle(later('authority_changed', now))
        const blocked = checkOpportunity(current, currentTarget, now)
        if (blocked) return settle(blocked)
        const refreshed = loadAssistantProgressContext(current, currentTarget.conversation.id, currentTarget.assistant.id, now)
        if (refreshed.fingerprint !== context.fingerprint) return settle({ reason: 'context_changed', nextAt: now + minimumReviewGap })
        if (decision.kind === 'unavailable') {
          const failures = Math.min((job.attempt_fingerprint === key ? job.failures : 0) + 1, maxFailures)
          const retry = { ...later(decision.reason, now), resultAt: now }
          return settle(failures === maxFailures
            ? { ...retry, reviewed: key, attempt: key, failures, nextCheckAt: null }
            : { ...retry, nextAt: now + hour * 2 ** (failures - 1), attempt: key, failures })
        }
        const reason = decision.kind === 'message' ? this.publish(current, currentTarget, refreshed, decision, at, now) : decision.kind
        const requested = decision.kind === 'silence' || decision.nextCheckAt === null ? null : Date.parse(decision.nextCheckAt)
        const nextCheckAt = requested === null ? null : Math.max(now + minimumReviewGap, requested)
        return settle({ reason, nextAt: Math.min(now + scanInterval, nextCheckAt ?? Infinity), nextCheckAt,
          reviewed: key, attempt: key, failures: 0, resultAt: now })
      })
    } catch (error) {
      const authorityGone = error instanceof ApiError || (error instanceof Error && error.message === 'AUTHORITY_REVOKED')
      await write(() => settle(later(authorityGone ? 'authority_changed' : 'review_error', Math.max(at, this.clock()))))
      if (!authorityGone) throw error
    }
    return true
  }

  private publish(chat: ChatService, target: Scope, context: ReturnType<typeof loadAssistantProgressContext>,
    decision: Extract<AssistantProgressDecision, { kind: 'message' }>, reviewedAt: number, at: number) {
    const evidence = context.evidence.find(item => item.ref === decision.evidenceRef && item.kind !== 'outreach')
    if (!evidence) return 'context_changed'
    const memberId = chat.c.actor.id
    if (evidence.title && hasMatchingReminder(this.db, memberId, evidence.title)) return 'matching_reminder'
    const textFingerprint = hash(normalizedText(decision.text))
    const evidenceFingerprint = stableEvidence(evidence)
    if (this.db.prepare(`SELECT 1 FROM assistant_progress_deliveries d
      LEFT JOIN im_message_outbox outbound ON outbound.message_id=d.message_id
      WHERE d.member_id=? AND COALESCE(outbound.status,'pending')<>'denied'
        AND (COALESCE(d.text_digest,d.text_fingerprint)=? OR d.evidence_fingerprint=?)`)
      .get(memberId, textFingerprint, evidenceFingerprint)) return 'duplicate'
    const message = chat.message(target.conversation.id, {
      senderContactId: target.assistant.id, origin: 'service', text: decision.text, mentions: [], resources: [], actionIds: [], turnId: null,
    })
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: target.timing.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
    recordAssistantProactiveDelivery(this.db, this.config, memberId, date, at, message.id)
    this.db.prepare(`INSERT INTO assistant_progress_deliveries
      (message_id,member_id,conversation_id,assistant_id,evidence_refs,context_fingerprint,authority_fingerprint,text_fingerprint,reviewed_at,created_at,evidence_fingerprint,text_digest)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(message.id, memberId, message.conversationId, target.assistant.id,
      JSON.stringify([evidence.ref]), context.fingerprint, target.authority, hash(JSON.stringify([message.id,textFingerprint])),
      reviewedAt, iso(at), evidenceFingerprint, textFingerprint)
    return 'queued'
  }
}
