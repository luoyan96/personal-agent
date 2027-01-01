import type { ChatService } from './chat.js'
import type { Conversation } from '@research-agent-platform/contracts'

export function topicDeleted(s: ChatService, topicId: string) {
  return !!s.db.prepare('SELECT 1 FROM assistant_topic_deletions WHERE topic_id=? AND removed=1').get(topicId)
}

export function topicCorrectionVersion(s: ChatService, topicId: string) {
  const row = s.db.prepare('SELECT max(version) version FROM assistant_topic_deletions WHERE topic_id=?').get(topicId)
  return Number(row?.version ?? 0)
}

export function topicCuratorCutoff(s: ChatService, conversationId: string) {
  const row = s.db.prepare('SELECT max(cutoff_sequence) sequence FROM assistant_topic_deletions WHERE conversation_id=?').get(conversationId)
  return Number(row?.sequence ?? 0)
}

export function topicSourceSuppressed(s: ChatService, messageId: string) {
  return topicSourcesSuppressed(s, [messageId])
}

export function topicSourcesSuppressed(s: ChatService, messageIds: readonly string[]) {
  if (!messageIds.length) return false
  return !!s.db.prepare(`WITH message AS (SELECT value AS id FROM json_each(?))
    SELECT 1 FROM personal_memory_source_blocks block JOIN message ON message.id=block.message_id WHERE block.owner_id=?
    UNION ALL
    SELECT 1 FROM assistant_topic_deletions d JOIN assistant_topics t ON t.id=d.topic_id
    JOIN json_each(d.source_ids) source JOIN message ON source.value=message.id WHERE t.owner_id=? LIMIT 1`)
    .get(JSON.stringify(messageIds), s.c.actor.id, s.c.actor.id)
}

export function topicReplySurvivesCorrections(s: ChatService, topicIds: readonly string[], inputSequence: number, entryIds: readonly string[] = []) {
  if (!topicIds.length && !entryIds.length) return true
  return !s.db.prepare(`SELECT 1 FROM assistant_topic_deletions d JOIN assistant_topics t ON t.id=d.topic_id
    WHERE t.owner_id=? AND (d.removed=1 OR d.cutoff_sequence>=?) AND (
      d.topic_id IN (SELECT value FROM json_each(?)) OR
      d.topic_id IN (SELECT e.topic_id FROM json_each(?) i JOIN assistant_topic_entries e ON e.id=i.value)) LIMIT 1`)
    .get(s.c.actor.id, inputSequence, JSON.stringify(topicIds), JSON.stringify(entryIds))
}

export function mainAssistantConversation(s: ChatService, conversation: Pick<Conversation, 'id' | 'kind' | 'ownerMemberId'>, assistantId: string) {
  if (conversation.kind === 'group' || conversation.ownerMemberId !== s.c.actor.id) return false
  return !!s.db.prepare(`SELECT 1 FROM chat_conversations c JOIN chat_members m ON m.conversation_id=c.id AND m.contact_id=? AND m.status='joined'
    JOIN chat_contacts a ON a.id=m.contact_id AND a.owner_id=c.owner_id AND a.kind='personal_agent'
    WHERE c.id=? AND (c.scope_key LIKE 'personal:%' OR c.scope_key=?)`)
    .get(assistantId, conversation.id, `agentdirect:${s.c.actor.id}:${assistantId}`)
}
