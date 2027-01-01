import { randomUUID } from 'node:crypto'
import type { ChatMessage, Conversation } from '@research-agent-platform/contracts'
import { ChatService } from './chat.js'
import { abortChatCall } from './continuous-chat.js'
import { ApiError, fail } from './errors.js'
import { serviceFor } from './execution-worker.js'
import { groupAudience, groupBoundary, groupDerivedMessageCurrent, groupSourceMessagesCurrent } from './group-sharing-sources.js'
import { hasLabMembership } from './lab-access.js'

export function activeGroupOrganization(s: ChatService, group: Conversation) {
  const row = s.db.prepare(`SELECT * FROM group_organization_sessions WHERE conversation_id=? AND authorized_by=? AND ends_at_ms>?`)
    .get(group.id, group.ownerMemberId, s.clock())
  if (!row || (group.labId && group.labId!==row.lab_id) || !groupBoundary(s.db, group.id, group.ownerMemberId) ||
      !hasLabMembership(s.db, group.ownerMemberId, String(row.lab_id))) return null
  return { id: String(row.id), labId: String(row.lab_id), floor: Number(row.sequence_floor),
    startedAtMs: Number(row.started_at_ms), endsAtMs: Number(row.ends_at_ms) }
}

export function groupOrganizationState(s: ChatService, group: Conversation) {
  const current = activeGroupOrganization(s, group)
  return { canManage: group.ownerMemberId===s.c.actor.id, session: current && { id: current.id,
    startedAt: new Date(current.startedAtMs).toISOString(), endsAt: new Date(current.endsAtMs).toISOString() } }
}

export function startGroupOrganization(s: ChatService, group: Conversation, minutes: number) {
  if (group.ownerMemberId!==s.c.actor.id || (group.labId && group.labId!==s.c.labId)) fail('FORBIDDEN')
  if (activeGroupOrganization(s, group)) fail('INVALID_STATE')
  const agent = s.joinedAgent(group, `group_assistant_${group.id}`)
  if (agent.availability.status!=='available') fail('MODEL_UNAVAILABLE')
  const id = randomUUID(), startedAt = s.clock()
  s.db.prepare('INSERT OR REPLACE INTO group_organization_sessions VALUES (?,?,?,?,?,?,?)')
    .run(group.id, id, s.c.actor.id, s.c.labId, group.lastSequence, startedAt, startedAt + minutes*60000)
  return { id }
}

export function stopGroupOrganization(s: ChatService, groupId: string, sessionId?: string) {
  const session = s.db.prepare('SELECT id FROM group_organization_sessions WHERE conversation_id=?').get(groupId)
  if (sessionId && session?.id!==sessionId) fail('VERSION_CONFLICT')
  if (!session) return
  s.db.prepare('DELETE FROM group_organization_sessions WHERE conversation_id=?').run(groupId)
  const turns = s.db.prepare(`SELECT * FROM chat_turns WHERE conversation_id=? AND status IN ('queued','running')
    AND json_extract(request_json,'$.groupOrganizationSessionId')=?`).all(groupId, String(session.id))
  for (const row of turns) {
    const turn = s.materializedTurn(row)
    turn.status = 'cancelled'; turn.failure = 'AUTHORITY_CHANGED'; turn.version++; turn.updatedAt = new Date(s.clock()).toISOString()
    s.saveTurn(turn)
    s.db.prepare('UPDATE chat_turns SET fence=fence+1,lease_owner=NULL,lease_until=NULL WHERE id=?').run(turn.id)
    abortChatCall(turn.id)
  }
}

/** Ordinary sends remain ordinary. A quiet turn is owned by the account that opted in. */
export function queueGroupOrganization(s: ChatService, group: Conversation, message: ChatMessage) {
  const session = activeGroupOrganization(s, group)
  if (!session || !message.text?.trim() || message.origin!=='human') return
  const boundary = groupAudience(s.db, group.id)
  if (!groupSourceMessagesCurrent(s.db, group.id, [message.id], Math.max(boundary.messageFloor, session.floor),
      Math.max(boundary.joinedAtMs, session.startedAtMs))) return
  if (s.db.prepare(`SELECT 1 FROM chat_turns WHERE conversation_id=? AND status='queued'
      AND json_extract(request_json,'$.groupOrganizationSessionId')=?`).get(group.id, session.id)) return
  s.db.exec('SAVEPOINT queue_group_organization')
  try {
    const runner = new ChatService(serviceFor(s.db, group.ownerMemberId, s.config, session.labId).c, s.config, s.clock)
    const agent = runner.joinedAgent(group, `group_assistant_${group.id}`)
    if (agent.availability.status==='available') runner.newTurn(group, message, agent.id, { groupOrganizationSessionId: session.id, dailyChat: true, context: [],
      inputSequence: message.sequence, conversationVersion: group.version, budget: { maxTokens: 16000, maxSeconds: 45 } })
    s.db.exec('RELEASE queue_group_organization')
  } catch (error) {
    s.db.exec('ROLLBACK TO queue_group_organization; RELEASE queue_group_organization')
    if (!(error instanceof ApiError) || !['NOT_FOUND','FORBIDDEN','INVALID_STATE','RATE_LIMITED','MODEL_UNAVAILABLE','VERSION_CONFLICT'].includes(error.code)) throw error
  }
}

export function groupOrganizationEvidence(s: ChatService, group: Conversation, sessionId: string) {
  const session = activeGroupOrganization(s, group)
  if (!session || session.id!==sessionId) fail('VERSION_CONFLICT')
  const boundary = groupAudience(s.db, group.id)
  const floor = Math.max(boundary.messageFloor, session.floor)
  const timeFloor = Math.max(boundary.joinedAtMs, session.startedAtMs)
  // The callback marks imported messages as mirrored, even without a usable
  // send time. Only locally authored messages may rely on sequence alone.
  return s.db.prepare(`SELECT m.id FROM chat_messages m LEFT JOIN group_native_message_times t ON t.message_id=m.id
    LEFT JOIN im_message_outbox o ON o.message_id=m.id AND o.status='mirrored'
    WHERE m.conversation_id=? AND m.sequence>?
      AND ((t.sent_at_ms>? AND t.sent_at_ms<?) OR (t.message_id IS NULL AND o.message_id IS NULL))
      AND json_extract(m.document,'$.origin')='human' AND json_type(m.document,'$.text')='text'
      AND NOT EXISTS(SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)
    ORDER BY m.sequence DESC LIMIT 12`).all(group.id, floor, timeFloor, session.endsAtMs).reverse().flatMap(row => {
    const id = String(row.id)
    if (!groupDerivedMessageCurrent(s.db, id, s.c.actor.id, true)) return []
    const message = s.projectedMessage(id)
    return message.text?.trim() ? [{ id, sequence: message.sequence, text: message.text.slice(0, 700), senderContactId: message.senderContactId }] : []
  })
}
