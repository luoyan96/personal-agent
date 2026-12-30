import type { DatabaseSync } from 'node:sqlite'
import type { GroupSharedReference } from '@research-agent-platform/contracts'

type Sources = { source_ids: string; shared_refs: string }
type MemberBoundary = { messageFloor: number; publicationFloor: number; joinedAtMs: number }

export function groupBoundary(db: DatabaseSync, groupId: string, memberId: string): MemberBoundary | undefined {
  const row = db.prepare(`SELECT coalesce(b.message_floor,0) message_floor,coalesce(b.publication_floor,0) publication_floor,coalesce(b.joined_at_ms,0) joined_at_ms
    FROM chat_members m JOIN chat_contacts c ON c.id=m.contact_id AND c.kind='human'
    JOIN auth_accounts a ON a.member_id=c.owner_id AND a.disabled=0
    LEFT JOIN group_join_boundaries b ON b.conversation_id=m.conversation_id AND b.contact_id=m.contact_id
    WHERE m.conversation_id=? AND m.status='joined' AND c.owner_id=?`).get(groupId,memberId)
  return row && { messageFloor: Number(row.message_floor), publicationFloor: Number(row.publication_floor), joinedAtMs:Number(row.joined_at_ms) }
}

export function groupAudience(db: DatabaseSync, groupId: string): MemberBoundary {
  const row = db.prepare(`SELECT max(b.message_floor) message_floor,max(b.publication_floor) publication_floor,max(b.joined_at_ms) joined_at_ms
    FROM chat_members m JOIN chat_contacts c ON c.id=m.contact_id AND c.kind='human'
    JOIN auth_accounts a ON a.member_id=c.owner_id AND a.disabled=0
    LEFT JOIN group_join_boundaries b ON b.conversation_id=m.conversation_id AND b.contact_id=m.contact_id
    WHERE m.conversation_id=? AND m.status='joined'`).get(groupId)!
  return { messageFloor: Number(row.message_floor ?? 0), publicationFloor: Number(row.publication_floor ?? 0), joinedAtMs:Number(row.joined_at_ms??0) }
}

export function groupSourceMessagesCurrent(db: DatabaseSync, groupId: string, ids: string[], floor = 0, joinedAtMs = 0) {
  const query = db.prepare(`SELECT 1 FROM chat_messages m LEFT JOIN group_native_message_times t ON t.message_id=m.id
    WHERE m.id=? AND m.conversation_id=? AND m.sequence>? AND (t.sent_at_ms IS NULL OR t.sent_at_ms>?)
    AND NOT EXISTS(SELECT 1 FROM chat_message_retractions w WHERE w.message_id=m.id)`)
  return ids.every(id => !!query.get(id,groupId,floor,joinedAtMs))
}

export function groupMessageInScope(db: DatabaseSync, id: string, sequence: number, boundary: MemberBoundary|undefined) {
  if (!boundary || sequence<=boundary.messageFloor) return false
  const row = db.prepare('SELECT sent_at_ms FROM group_native_message_times WHERE message_id=?').get(id)
  return !row || Number(row.sent_at_ms)>boundary.joinedAtMs
}

export function groupVersionRow(db: DatabaseSync, ref: GroupSharedReference) {
  return db.prepare(`SELECT e.*,v.ordinal,v.body,v.source_ids,v.shared_refs,v.created_at version_at,p.ordinal publication_ordinal
    FROM group_shared_entries e JOIN group_shared_versions v ON v.entry_id=e.id AND v.version=?
    JOIN group_shared_versions p ON p.entry_id=e.id AND p.version=e.publication_version WHERE e.id=?`).get(ref.version,ref.id)
}

/** The graph is append-only, with edges from new outputs to earlier evidence. A
 * withdrawn raw source or superseded dependency invalidates future reuse. */
function sourceGraphCurrent(db: DatabaseSync, groupId: string, roots: { messages: string[]; refs: GroupSharedReference[] }) {
  const stack = [{ id: groupId, ...roots }]
  const visited = new Set<string>()
  while (stack.length) {
    const source = stack.pop()!
    for (const id of source.messages) {
      const key = `message:${id}`
      if (visited.has(key)) continue
      visited.add(key)
      if (!groupSourceMessagesCurrent(db,source.id,[id])) return false
      const row = db.prepare('SELECT * FROM group_derived_message_sources WHERE message_id=?').get(id)
      if (row) stack.push({ id: String(row.conversation_id), ...unpack(row as Sources) })
    }
    for (const ref of source.refs) {
      const key = `entry:${ref.id}:${ref.version}`
      if (visited.has(key)) continue
      visited.add(key)
      const row = groupVersionRow(db,ref)
      if (!row || row.conversation_id!==source.id || row.withdrawn_at || Number(row.version)!==ref.version) return false
      stack.push({ id: source.id, ...unpack(row as Sources) })
    }
  }
  return true
}

function unpack(row: Sources) {
  return { messages: JSON.parse(row.source_ids) as string[], refs: JSON.parse(row.shared_refs) as GroupSharedReference[] }
}

export function groupVersionCurrent(db: DatabaseSync, groupId: string, ref: GroupSharedReference, boundary: MemberBoundary, exact = true) {
  const row = groupVersionRow(db,ref)
  if (!row || row.withdrawn_at || row.conversation_id!==groupId || exact && Number(row.version)!==ref.version ||
    boundary.publicationFloor>=Number(row.publication_ordinal) || boundary.publicationFloor>=Number(row.ordinal)) return false
  return sourceGraphCurrent(db,groupId,unpack(row as Sources))
}

export function groupDerivedMessageCurrent(db: DatabaseSync, messageId: string, memberId: string, audience = false) {
  const row = db.prepare('SELECT * FROM group_derived_message_sources WHERE message_id=?').get(messageId)
  if (!row) return true
  const groupId = String(row.conversation_id), sources = unpack(row as Sources)
  const boundary = audience ? groupAudience(db,groupId) : groupBoundary(db,groupId,memberId)
  return !!boundary && groupSourceMessagesCurrent(db,groupId,sources.messages,boundary.messageFloor,boundary.joinedAtMs) &&
    sources.refs.every(ref => groupVersionCurrent(db,groupId,ref,boundary)) && sourceGraphCurrent(db,groupId,sources)
}

export function groupPlanSourceCurrent(db: DatabaseSync, planId: string, memberId: string) {
  const row = db.prepare(`SELECT s.entry_id,s.entry_version,e.conversation_id FROM group_shared_plan_sources s
    JOIN group_shared_entries e ON e.id=s.entry_id WHERE s.plan_id=?`).get(planId)
  if (!row) return true
  const groupId = String(row.conversation_id), boundary = groupBoundary(db,groupId,memberId)
  return !!boundary && groupVersionCurrent(db,groupId,{ id: String(row.entry_id), version: Number(row.entry_version) },boundary)
}

export function storeGroupMessageSources(db: DatabaseSync, messageId: string, groupId: string, messages: string[], refs: GroupSharedReference[]) {
  if (messages.length || refs.length) db.prepare('INSERT INTO group_derived_message_sources VALUES (?,?,?,?)')
    .run(messageId,groupId,JSON.stringify([...new Set(messages)]),JSON.stringify(refs))
}

export const personalGroupQuoteReceipt = '已引用一条群共享摘录。'

export function personalGroupQuote(db: DatabaseSync, messageId: string, personalId: string, memberId: string) {
  const row = db.prepare(`SELECT s.conversation_id,s.shared_refs FROM group_derived_message_sources s JOIN chat_messages m ON m.id=s.message_id
    JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=? AND c.id=? AND c.kind='personal' AND c.owner_id=?
    AND json_extract(m.document,'$.origin')='service' AND json_extract(m.document,'$.text')=?`).get(messageId,personalId,memberId,personalGroupQuoteReceipt)
  if(!row)return undefined
  const groupId=String(row.conversation_id), [ref]=JSON.parse(String(row.shared_refs)) as GroupSharedReference[]
  const selected=ref&&db.prepare('SELECT selected_version FROM group_personal_references WHERE entry_id=? AND member_id=?').get(ref.id,memberId)
  if(!ref || selected?.selected_version!==ref.version || !groupDerivedMessageCurrent(db,messageId,memberId) ||
    db.prepare('SELECT 1 FROM chat_message_retractions WHERE message_id=?').get(messageId))return {status:'unavailable' as const}
  return { status:'available' as const,ref,groupId,text:String(groupVersionRow(db,ref)!.body) }
}

export function isPersonalGroupDerivedMessage(db: DatabaseSync, messageId: string) {
  return !!db.prepare(`SELECT 1 FROM group_derived_message_sources s JOIN chat_messages m ON m.id=s.message_id
    WHERE s.message_id=? AND m.conversation_id<>s.conversation_id`).get(messageId)
}
