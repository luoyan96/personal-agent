import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentTurn } from '@research-agent-platform/contracts'
import { z } from 'zod'
import { hash } from './auth.js'
import { ChatService, type TurnInput } from './chat.js'
import { isMessageRetracted, linkMessageReply } from './chat-message-actions.js'
import { currentTurnText } from './continuous-chat.js'
import { modelAgentProfile } from './agent-roles.js'
import { ApiError, fail } from './errors.js'
import { serviceFor } from './execution-worker.js'
import type { Config } from './config.js'
import { projectBlockerText, projectInlineResult, projectReportLabel, projectResultConclusion } from './assistant-project-result.js'
import { researchConversationPolicy } from './conversation-policy.js'
import type { StoredWork } from './workspace.js'

const relayCommand = 'assistantDelegateRelay'
const relayPending = 202
const relaySettled = 200

export const delegatedAssistantSystem = PERSONAL_ASSISTANT_PROMPTS.delegated + ' ' + researchConversationPolicy

const blockedResponse = z.strictObject({ kind: z.literal('blocked'), question: z.string().trim().min(1).max(180) })

export function delegatedAssistantResponse(text: string) {
  const body = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/iu.exec(text)?.[1] ?? text
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    if (/^\s*\{[\s\S]*?"kind"\s*:\s*"blocked(?:"|$)/u.test(body)) throw new Error('INVALID_MODEL_OUTPUT')
  }
  if (typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'blocked') {
    const parsed = blockedResponse.parse(value)
    return { text: projectInlineResult(parsed.question) ?? '请补充本次工作需要的资料或执行条件。', blocked: true }
  }
  return { text, blocked: false }
}

export function recordDelegatedAssistantBlock(s: ChatService, turnId: string, messageId: string) {
  s.db.prepare("UPDATE chat_turns SET request_json=json_set(request_json,'$.delegatedBlockMessageId',?) WHERE id=? AND owner_id=?")
    .run(messageId, turnId, s.c.actor.id)
}

/** The delegated turn and the parent receipt must identify the same scoped work. */
export function checkDelegatedAssistantTurn(s: ChatService, turn: AgentTurn, input: TurnInput) {
  const parentId = input.delegatedByTurnId
  if (!parentId || !input.dailyChat || input.context.length || input.fileSource || input.skill || input.externalAgent || input.assistantMode || input.projectExecution) fail('FORBIDDEN')
  const parentRow = s.db.prepare("SELECT * FROM chat_turns WHERE id=? AND owner_id=? AND status='succeeded'").get(parentId, s.c.actor.id)
  const child = s.db.prepare('SELECT root_id,owner_id FROM chat_turns WHERE id=?').get(turn.id)
  if (!parentRow || !child || child.owner_id !== s.c.actor.id || child.root_id !== parentRow.root_id) fail('FORBIDDEN')
  const parent = s.materializedTurn(parentRow), receipt = parent.assistantReceipt
  const parentInput = JSON.parse(String(parentRow.request_json)) as TurnInput
  if (parentInput.assistantMode !== 'coordinate' || receipt?.kind !== 'delegate' || receipt.contactId !== turn.agentContactId ||
      receipt.messageId !== turn.inputMessageId || receipt.conversationId !== turn.conversationId || turn.agentContactId === parent.agentContactId) fail('FORBIDDEN')

  const group = s.conversation(parent.conversationId, false), direct = s.conversation(turn.conversationId, false)
  const specialist = s.joinedAgent(direct, turn.agentContactId), coordinator = s.joinedAgent(group, parent.agentContactId)
  if (group.kind !== 'personal' || direct.kind !== 'direct' || group.ownerMemberId !== s.c.actor.id || direct.ownerMemberId !== s.c.actor.id ||
      specialist.identity.kind !== 'personal_agent' || specialist.identity.ownerMemberId !== s.c.actor.id || specialist.profile.role !== 'specialist' ||
      specialist.agentRuntime || s.db.prepare('SELECT 1 FROM agent_connections WHERE contact_id=? AND configured=1').get(specialist.id) || coordinator.profile.role !== 'coordinator') fail('FORBIDDEN')

  const sourceIds = parentInput.continuous?.messageIds ?? [parent.inputMessageId]
  if ([...sourceIds, parent.inputMessageId, turn.inputMessageId].some(id => isMessageRetracted(s, id))) fail('FORBIDDEN')
  const request = currentTurnText(s, parent.id), message = s.projectedMessage(turn.inputMessageId)
  if (message.text !== request || message.conversationId !== direct.id || message.senderContactId !== s.human().id || message.origin !== 'human') fail('FORBIDDEN')
  const task = input.workTaskId && s.db.prepare('SELECT status, document FROM personal_work_tasks WHERE id=? AND owner_id=? AND source_turn_id=? AND conversation_id=?')
    .get(input.workTaskId, s.c.actor.id, parent.id, direct.id)
  if (!task) fail('FORBIDDEN')
  const work = JSON.parse(String(task.document)) as StoredWork
  if (work.messageId !== message.id || work.agentContactId !== specialist.id || work.sourceConversationId !== group.id ||
      work.sourceMessageId !== parent.inputMessageId || task.status === 'cancelled' && turn.status === 'succeeded') fail('FORBIDDEN')
  return { parent, group, specialist, request }
}

export function delegatedAssistantInput(s: ChatService, turn: AgentTurn, input: TurnInput) {
  const { specialist, request } = checkDelegatedAssistantTurn(s, turn, input)
  return { request, requestedAgent: { id: specialist.id, displayName: specialist.displayName, profile: modelAgentProfile(specialist, true) } }
}

/** Persist only newly dispatched work, so a worker upgrade cannot replay old replies. */
export function planDelegatedAssistantRelay(s: ChatService, childTurnId: string) {
  const row = s.db.prepare('SELECT request_json,document FROM chat_turns WHERE id=? AND owner_id=?').get(childTurnId, s.c.actor.id)
  if (!row) fail('FORBIDDEN')
  const input = JSON.parse(String(row.request_json)) as TurnInput, child = s.materializedTurn(row)
  if (!input.delegatedByTurnId) fail('FORBIDDEN')
  s.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
    .run(s.c.actor.id, relayCommand, input.delegatedByTurnId, child.id, hash(child.inputMessageId), '{}', relayPending, new Date(s.clock()).toISOString())
}

export function retryDelegatedAssistantRelay(s: ChatService, parentId: string, oldTurn: AgentTurn, retried: AgentTurn) {
  s.db.prepare('UPDATE idempotency_results SET http_status=204 WHERE actor_id=? AND command=? AND resource_id=? AND key=? AND http_status=?')
    .run(s.c.actor.id, relayCommand, parentId, oldTurn.id, relayPending)
  planDelegatedAssistantRelay(s, retried.id)
}

export function settleDelegatedAssistantTurn(s: ChatService, turnId: string) {
  const row = s.db.prepare("SELECT * FROM chat_turns WHERE id=? AND owner_id=? AND status NOT IN ('queued','running','waiting_input')").get(turnId, s.c.actor.id)
  if (!row) return false
  const input = JSON.parse(String(row.request_json)) as TurnInput & { delegatedBlockMessageId?: string }
  const turn = s.materializedTurn(row), parentId = input.delegatedByTurnId
  if (!parentId) return false
  const pending = s.db.prepare('SELECT 1 FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=? AND request_hash=? AND http_status=?')
    .get(s.c.actor.id, relayCommand, parentId, turn.id, hash(turn.inputMessageId), relayPending)
  if (!pending) return false
  let messageId: string | undefined
  try {
    const { parent, group, specialist } = checkDelegatedAssistantTurn(s, turn, input)
    const specialistName = projectReportLabel(specialist.displayName)
    const outputId = turn.status === 'succeeded' ? turn.outputMessageId : null
    let response: string
    if (outputId) {
      const output = s.projectedMessage(outputId)
      if (output.conversationId !== turn.conversationId || output.turnId !== turn.id || output.origin !== 'model' || output.senderContactId !== specialist.id || !output.text?.trim() || isMessageRetracted(s, output.id)) fail('FORBIDDEN')
      const result = projectInlineResult(output.text)
      if (input.delegatedBlockMessageId === output.id) response = result ?? '请补充本次工作需要的资料或执行条件。'
      else if (result) response = result
      else {
        const conclusion = projectResultConclusion(output.text)
        response = `${conclusion ? `${conclusion}\n\n` : ''}可以打开「${specialistName}」的专属聊天查看全文。`
      }
    } else {
      response = turn.failure === 'MODEL_UNAVAILABLE' || turn.failure === 'BUDGET_EXCEEDED'
        ? projectBlockerText(turn.failure)
        : `「${specialistName}」这次没有交回结果。可以打开专属聊天查看记录。`
    }
    const message = s.message(group.id, { senderContactId: parent.agentContactId, origin: 'service', text: response, mentions: [], resources: [], actionIds: [], turnId: null })
    linkMessageReply(s, message.id, parent.inputMessageId)
    messageId = message.id
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
  }
  s.db.prepare('UPDATE idempotency_results SET response_json=?,http_status=? WHERE actor_id=? AND command=? AND resource_id=? AND key=? AND http_status=?')
    .run(JSON.stringify({ messageId }), relaySettled, s.c.actor.id, relayCommand, parentId, turn.id, relayPending)
  return true
}

/** Settle terminals written by reconciliation or cancellation as well as model completion. */
export function reconcileDelegatedAssistantTurns(db: DatabaseSync, config: Config) {
  const next = db.prepare(`SELECT i.actor_id, t.id FROM idempotency_results i
    JOIN chat_turns t ON t.id=i.key AND t.owner_id=i.actor_id
    JOIN auth_accounts a ON a.member_id=i.actor_id AND a.disabled=0
    WHERE i.command=? AND i.http_status=? AND t.status NOT IN ('queued','running','waiting_input') ORDER BY i.created_at,i.resource_id LIMIT 1`)
    .get(relayCommand, relayPending)
  if (!next) return false
  const s = new ChatService(serviceFor(db, String(next.actor_id), config).c, config)
  return settleDelegatedAssistantTurn(s, String(next.id))
}
