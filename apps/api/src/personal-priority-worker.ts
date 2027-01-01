import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '@research-agent-platform/contracts'
import { authorizeProactiveDelivery, policyFor, privateConversation, recentAssistantProgressDelivery, recordAssistantProactiveDelivery } from './assistant-greetings.js'
import { authorizeAssistantProgressDelivery } from './assistant-progress-worker.js'
import { authorizeProjectFollowupDelivery } from './assistant-projects.js'
import { hash } from './auth.js'
import { ChatService } from './chat.js'
import type { Config } from './config.js'
import { transaction } from './database.js'
import { ApiError, fail } from './errors.js'
import { serviceFor, type ModelCall } from './execution-worker.js'
import { hasLabMembership } from './lab-access.js'
import { personalModelRuntime } from './personal-models.js'
import { outsideQuiet } from './personal-followups.js'
import { priorityReview, refreshPersonalPriorities } from './personal-priority.js'
import { followupReady, progressScope, savedProgressPolicy, taskProjectFollowupPaused } from './assistant-progress-policy.js'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const leaseMs = 2 * minute
const batchGap = 15 * minute
const reminderGap = 2 * hour
const severity = { none: 0, soon: 1, urgent: 2, overdue: 3 }
type Review = ReturnType<typeof priorityReview>[number]
type Job = { owner_id: string; lab_id: string; next_ai_at: number; failures: number; lease_id: string }

function scopedChat(db: DatabaseSync, config: Config, ownerId: string, labId: string) {
  const own = serviceFor(db, ownerId, config)
  const home = own.c.actor.labId
  if (labId !== home && !hasLabMembership(db, ownerId, labId)) fail('FORBIDDEN')
  return {
    chat: new ChatService(labId === home ? own.c : serviceFor(db, ownerId, config, labId).c, config),
    researchOnly: labId !== home,
  }
}

function privateTarget(chat: ChatService) {
  const owner = chat.c.actor.id
  const row = chat.db.prepare(`SELECT c.id conversation_id,a.id assistant_id FROM chat_conversations c
    JOIN chat_contacts a ON a.owner_id=c.owner_id AND a.kind='personal_agent' AND a.principal=a.owner_id
    AND a.lab_id=c.lab_id
    WHERE c.owner_id=? AND c.lab_id=? AND c.scope_key=? AND c.kind='personal'`)
    .get(owner, chat.c.actor.labId, `personal:${chat.c.actor.labId}:${owner}`)
  if (!row) return
  try {
    const assistant = chat.contact(String(row.assistant_id))
    if (assistant.identity.kind !== 'personal_agent' || assistant.identity.ownerMemberId !== owner) return
    const conversation = privateConversation(chat, String(row.conversation_id), assistant.id)
    return { conversation, assistant }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
  }
}

function evidence(item: Review) {
  return hash(JSON.stringify([item.title, item.dueDate, item.risk, item.reason, item.manual]))
}

function policy(chat: ChatService) {
  const deviceZone = chat.db.prepare('SELECT device_time_zone FROM assistant_greetings WHERE member_id=?')
    .get(chat.c.actor.id)?.device_time_zone
  return policyFor(chat.db, chat.c.actor.id, typeof deviceZone === 'string' ? deviceZone : null)
}

function pausedTask(chat: ChatService, item: Review, labId: string) {
  if (!item.taskId) return false
  const owner = chat.c.actor.id
  return item.source === 'research_task' ? progressScope(chat.db, owner, 'task', item.taskId).refused ||
    taskProjectFollowupPaused(chat.db, owner, item.taskId, labId)
    : progressScope(chat.db, owner, 'personal_task', item.taskId).refused ||
      progressScope(chat.db, owner, 'personal_project', item.taskId).reduced
}

/** Shared transport authorization. A team grant, deadline or private-chat policy
 * may have changed after the message was recorded and before it is published. */
export function authorizePriorityNotice(chat: ChatService, message: ChatMessage, at: number) {
  const row = chat.db.prepare('SELECT * FROM personal_priority_notices WHERE message_id=?').get(message.id)
  if (!row) return false
  const currentPolicy = policy(chat)
  if (row.owner_id !== chat.c.actor.id || !message.senderContactId || currentPolicy.settings.mode !== 'contextual' ||
    Date.parse(outsideQuiet(at, currentPolicy.timeZone, currentPolicy.quiet)) > at ||
    !followupReady(chat.db, chat.c.actor.id, at)) fail('FORBIDDEN')
  const target = privateTarget(chat)
  if (!target || message.conversationId !== target.conversation.id || message.senderContactId !== target.assistant.id) fail('FORBIDDEN')
  const scope = scopedChat(chat.db, chat.config, chat.c.actor.id, String(row.lab_id))
  const item = priorityReview(scope.chat, at, { researchOnly: scope.researchOnly }).find(value => value.cardId === row.card_id)
  if (!item || item.risk === 'none' || pausedTask(chat, item, String(row.lab_id)) || evidence(item) !== row.evidence) fail('FORBIDDEN')
  return true
}

export function authorizeAssistantProactiveDelivery(chat: ChatService, message: ChatMessage, at = chat.clock()) {
  if (!authorizeAssistantProgressDelivery(chat, message, at) && !authorizePriorityNotice(chat, message, at)) authorizeProactiveDelivery(chat, message, at)
  authorizeProjectFollowupDelivery(chat, message.id, at)
}

function alertText(item: Review) {
  const date = item.dueDate ? `（截止 ${item.dueDate}）` : ''
  return `“${item.title}”${date}：${item.reason}${item.manual ? '你手动设置的优先级仍保留。' : ''}有新进展时，可以更新个人进度或重新安排处理时间。`
}

function remind(chat: ChatService, labId: string, review: Review[], at: number) {
  const settings = policy(chat)
  if (settings.settings.mode !== 'contextual') return
  const progress = savedProgressPolicy(chat.db, chat.c.actor.id)
  if (progress && !progress.enabled) return
  const target = privateTarget(chat)
  if (!target) return
  const owner = chat.c.actor.id
  const candidates = review.filter(item => item.risk === 'urgent' || item.risk === 'overdue' || item.risk === 'soon' && item.stalled).sort((a, b) => severity[b.risk] - severity[a.risk] ||
    (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.cardId.localeCompare(b.cardId))
  const candidate = candidates.find(item => {
    if (pausedTask(chat, item, labId)) return false
    const sent = chat.db.prepare('SELECT risk FROM personal_priority_notices WHERE owner_id=? AND card_id=? AND due_date=?')
      .all(owner, item.cardId, item.dueDate ?? '')
    return !sent.some(row => severity[row.risk as keyof typeof severity] >= severity[item.risk])
  })
  if (!candidate) return
  if (recentAssistantProgressDelivery(chat.db, owner, at)) return at + hour
  const permitted = Math.max(Date.parse(outsideQuiet(at, settings.timeZone, settings.quiet)),
    progress ? Date.parse(outsideQuiet(at, progress.timeZone, progress.quietHours)) : at)
  if (permitted > at) return permitted
  const recent = chat.db.prepare('SELECT recorded_at FROM personal_priority_notices WHERE owner_id=? AND recorded_at>? ORDER BY recorded_at DESC LIMIT 2').all(owner, at - day)
  if (recent.length >= 2) return Number(recent[1]!.recorded_at) + day
  if (recent[0] && Number(recent[0].recorded_at) + reminderGap > at) return Number(recent[0].recorded_at) + reminderGap
  const message = chat.message(target.conversation.id, {
    senderContactId: target.assistant.id, origin: 'service', text: alertText(candidate), mentions: [], resources: [], actionIds: [], turnId: null,
  })
  chat.db.prepare('INSERT INTO personal_priority_notices VALUES (?,?,?,?,?,?,?,?)')
    .run(owner, candidate.cardId, labId, candidate.dueDate ?? '', candidate.risk, evidence(candidate), message.id, at)
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
  recordAssistantProactiveDelivery(chat.db, chat.config, owner, date, at, message.id)
  return
}

export class PersonalPriorityWorker {
  constructor(readonly db: DatabaseSync, readonly config: Config, readonly clock: () => number = Date.now,
    readonly model?: ModelCall) {}

  async tick(at = this.clock()) {
    const due = this.db.prepare(`SELECT owner_id,lab_id,next_ai_at,failures FROM personal_priority_review_jobs
      WHERE next_at<=? AND lease_until<=? ORDER BY next_at,owner_id,lab_id LIMIT 1`)
    if (!due.get(at, at)) return false
    const job = transaction(this.db, () => {
      const row = due.get(at, at)
      if (!row) return
      const lease = randomUUID()
      this.db.prepare('UPDATE personal_priority_review_jobs SET lease_id=?,lease_until=?,next_at=? WHERE owner_id=? AND lab_id=?')
        .run(lease, at + leaseMs, at + leaseMs, row.owner_id!, row.lab_id!)
      return { ...row, lease_id: lease } as Job
    })
    if (!job) return false
    let nextAt = at + day, nextAiAt = job.next_ai_at, failures = job.failures
    try {
      const { chat, researchOnly } = scopedChat(this.db, this.config, job.owner_id, job.lab_id)
      const review = priorityReview(chat, at, { researchOnly })
      const near = review.some(item => item.risk !== 'none')
      nextAt = at + (near ? hour : day)
      const runtime = personalModelRuntime(this.db, chat.c.actor, this.config)
      if (review.some(item => item.stale) && runtime.source === 'personal' && runtime.enabled) {
        if (nextAiAt <= at) {
          // The same existing API lease limits competing refreshes. The private
          // credential must remain enabled both before and after model I/O.
          const authorize = () => {
            const current = scopedChat(this.db, this.config, job.owner_id, job.lab_id).chat
            const model = personalModelRuntime(this.db, current.c.actor, this.config)
            if (model.source !== 'personal' || !model.enabled) fail('MODEL_UNAVAILABLE')
            if (!this.db.prepare('SELECT 1 FROM personal_priority_review_jobs WHERE owner_id=? AND lab_id=? AND lease_id=? AND lease_until>?')
              .get(job.owner_id, job.lab_id, job.lease_id, this.clock())) fail('INVALID_STATE')
            return current
          }
          const response = await refreshPersonalPriorities(this.db, null, authorize, AbortSignal.timeout(35_000), this.model, { researchOnly })
          failures = response.data.status === 'unavailable' ? Math.min(failures + 1, 5) : 0
          const finished = Math.max(at, this.clock())
          nextAiAt = finished + (failures ? Math.min(day, hour * 2 ** (failures - 1)) : batchGap)
          if (response.data.remaining) nextAt = Math.min(nextAt, nextAiAt)
        } else nextAt = Math.min(nextAt, nextAiAt)
      }
    } catch (error) {
      // Recover on the next bounded review. A disabled account or removed lab
      // has no remaining schedule; a transient model or database failure does.
      failures = Math.min(failures + 1, 5)
      nextAiAt = Math.max(at, this.clock()) + Math.min(day, hour * 2 ** (failures - 1))
      nextAt = Math.min(nextAt, nextAiAt)
      if (!(error instanceof ApiError) && !(error instanceof Error && error.message === 'AUTHORITY_REVOKED')) {
        console.error('Personal priority background review unavailable.')
      }
    }
    try {
      // The alert is based on current facts, even if model I/O was unavailable.
      // Recheck the lease, permissions and private policy in one transaction.
      const checkedAt = Math.max(at, this.clock())
      const refreshed = transaction(this.db, () => {
        if (!this.db.prepare('SELECT 1 FROM personal_priority_review_jobs WHERE owner_id=? AND lab_id=? AND lease_id=? AND lease_until>?')
          .get(job.owner_id, job.lab_id, job.lease_id, checkedAt)) return
        const current = scopedChat(this.db, this.config, job.owner_id, job.lab_id)
        const review = priorityReview(current.chat, checkedAt, { researchOnly: current.researchOnly })
        return { near: review.some(item => item.risk !== 'none'), later: remind(current.chat, job.lab_id, review, checkedAt) }
      })
      if (refreshed?.near) nextAt = Math.min(nextAt, checkedAt + hour)
      if (refreshed?.later) nextAt = Math.min(nextAt, refreshed.later)
    } catch (error) {
      if (!(error instanceof ApiError) && !(error instanceof Error && error.message === 'AUTHORITY_REVOKED')) {
        nextAt = Math.min(nextAt, Math.max(at, this.clock()) + hour)
        console.error('Personal priority reminder unavailable.')
      }
    } finally {
      const finished = Math.max(at, this.clock())
      this.db.prepare(`UPDATE personal_priority_review_jobs SET
        next_at=CASE WHEN next_at<lease_until THEN min(?,?) ELSE ? END,
        next_ai_at=?,failures=?,lease_id=NULL,lease_until=0
        WHERE owner_id=? AND lab_id=? AND lease_id=?`)
        .run(nextAt, finished + minute, nextAt, nextAiAt, failures, job.owner_id, job.lab_id, job.lease_id)
    }
    return true
  }
}
