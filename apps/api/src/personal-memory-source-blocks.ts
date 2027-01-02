import type { DatabaseSync } from 'node:sqlite'

export function blockPersonalMemorySources(db: DatabaseSync, owner: string, messageIds: Iterable<string>) {
  const insert = db.prepare(`INSERT INTO personal_memory_source_blocks(owner_id,message_id)
    SELECT ?,m.id FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
    WHERE m.id=? AND c.owner_id=? AND c.kind!='group' ON CONFLICT DO NOTHING`)
  for (const id of messageIds) insert.run(owner, id, owner)
}

export function assistantMemoryMessagesCurrent(db: DatabaseSync, owner: string, id: string) {
  return !db.prepare(`WITH messages AS (
    SELECT message_id AS id FROM assistant_memory_source_links WHERE memory_id=?
    UNION SELECT source_id AS id FROM assistant_memories WHERE id=? AND source_kind='message'
  ) SELECT 1 FROM messages m WHERE m.id IS NULL OR
    NOT EXISTS(SELECT 1 FROM chat_messages msg JOIN chat_conversations c ON c.id=msg.conversation_id
      WHERE msg.id=m.id AND c.owner_id=? AND c.kind!='group') OR
    EXISTS(SELECT 1 FROM personal_memory_source_blocks b WHERE b.message_id=m.id AND b.owner_id=?) OR
    EXISTS(SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id) OR
    EXISTS(SELECT 1 FROM assistant_relationship_memories rm WHERE rm.owner_id=? AND rm.message_id=m.id AND rm.source_suppressed=1) OR
    EXISTS(SELECT 1 FROM assistant_topic_deletions d JOIN assistant_topics t ON t.id=d.topic_id
      JOIN json_each(d.source_ids) source ON source.value=m.id WHERE t.owner_id=?) LIMIT 1`)
    .get(id, id, owner, owner, owner, owner)
}

export function inheritAssistantMemoryMessages(db: DatabaseSync, target: string, ids: string[]) {
  const members = JSON.stringify(ids)
  db.prepare(`INSERT INTO assistant_memory_source_links(memory_id,message_id)
    SELECT ?,l.message_id FROM assistant_memory_source_links l JOIN json_each(?) ids ON ids.value=l.memory_id
    UNION SELECT ?,m.source_id FROM assistant_memories m JOIN json_each(?) ids ON ids.value=m.id
      WHERE m.source_kind='message' AND m.source_id IS NOT NULL ON CONFLICT DO NOTHING`).run(target, members, target, members)
}

export function privateTopicMemorySourcesCurrent(db: DatabaseSync, owner: string, topicId: string) {
  if (db.prepare(`SELECT 1 FROM assistant_topic_entries e JOIN assistant_topics t ON t.id=e.topic_id
    JOIN personal_memory_source_blocks b ON b.owner_id=t.owner_id AND (
      (e.source_kind='message' AND e.source_id=b.message_id) OR e.resolution_message_id=b.message_id)
    WHERE t.owner_id=? AND e.topic_id=? AND e.status!='revoked' LIMIT 1`).get(owner, topicId)) return false
  return !db.prepare(`SELECT 1 FROM assistant_topic_memory_sources source
    JOIN assistant_topics topic ON topic.id=source.topic_id AND topic.owner_id=?
    WHERE source.topic_id=? AND (
      EXISTS (SELECT 1 FROM chat_message_retractions WHERE message_id=source.message_id) OR
      EXISTS (SELECT 1 FROM personal_memory_source_blocks b WHERE b.owner_id=topic.owner_id AND b.message_id=source.message_id) OR
      EXISTS (SELECT 1 FROM assistant_relationship_memories r WHERE r.owner_id=topic.owner_id AND r.message_id=source.message_id AND r.source_suppressed=1) OR
      EXISTS (SELECT 1 FROM chat_messages m JOIN chat_turns turn ON turn.id=json_extract(m.document,'$.turnId') AND turn.owner_id=topic.owner_id
        JOIN json_each(turn.request_json,'$.memoryContextSources') context
        WHERE m.id=source.message_id AND json_extract(m.document,'$.origin')='model' AND (
          (json_extract(context.value,'$.kind')='personal' AND NOT EXISTS (SELECT 1 FROM personal_memories p WHERE p.member_id=topic.owner_id
            AND p.id=json_extract(context.value,'$.id') AND p.version=json_extract(context.value,'$.version') AND p.status='confirmed')) OR
          (json_extract(context.value,'$.kind') IN ('assistant_personal','assistant') AND NOT EXISTS (SELECT 1 FROM assistant_memories a WHERE a.owner_id=topic.owner_id
            AND a.id=json_extract(context.value,'$.id') AND a.version=json_extract(context.value,'$.version') AND a.status='confirmed')))) OR
      EXISTS (SELECT 1 FROM assistant_topic_deletions d JOIN assistant_topics corrected ON corrected.id=d.topic_id AND corrected.owner_id=topic.owner_id
        JOIN json_each(d.source_ids) suppressed ON suppressed.value=source.message_id WHERE d.topic_id<>topic.id))
    LIMIT 1`).get(owner, topicId)
}
