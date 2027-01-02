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
  return db.prepare(`SELECT e.*,v.ordinal,v.body,v.source_ids,v.shared_refs,v.assignment_draft,v.created_at version_at,p.ordinal publication_ordinal
    FROM group_shared_entries e JOIN group_shared_versions v ON v.entry_id=e.id AND v.version=?
    JOIN group_shared_versions p ON p.entry_id=e.id AND p.version=e.publication_version WHERE e.id=?`).get(ref.version,ref.id)
}

/** The graph is append-only, with edges from new outputs to earlier evidence. A
 * withdrawn raw source or superseded dependency invalidates future reuse. */
function sourceGraphCurrent(db: DatabaseSync, groupId: string, roots: { messages: string[]; refs: GroupSharedReference[] },
  boundary: MemberBoundary, republished = false) {
  const stack = [{ ...roots, republished }]
  const visited = new Set<string>()
  while (stack.length) {
    const source = stack.pop()!
    for (const id of source.messages) {
      const key = `message:${id}:${source.republished}`
      if (visited.has(key)) continue
      visited.add(key)
      const row = db.prepare('SELECT * FROM group_derived_message_sources WHERE message_id=?').get(id)
      const floor = source.republished && !row ? undefined : boundary
      if (!groupSourceMessagesCurrent(db,groupId,[id],floor?.messageFloor,floor?.joinedAtMs)) return false
      if (row) {
        if (row.conversation_id!==groupId) return false
        stack.push({ ...unpack(row as Sources), republished:false })
      }
    }
    for (const ref of source.refs) {
      const key = `entry:${ref.id}:${ref.version}`
      if (visited.has(key)) continue
      visited.add(key)
      const row = groupVersionRow(db,ref)
      if (!row || !entryInScope(row,groupId,ref,boundary,true)) return false
      stack.push({ ...unpack(row as Sources), republished:isRepublication(row,ref) })
    }
  }
  return true
}

function unpack(row: Sources) {
  return { messages: JSON.parse(row.source_ids) as string[], refs: JSON.parse(row.shared_refs) as GroupSharedReference[] }
}

export function groupVersionCurrent(db: DatabaseSync, groupId: string, ref: GroupSharedReference, boundary: MemberBoundary, exact = true) {
  const row = groupVersionRow(db,ref)
  return !!row && entryInScope(row,groupId,ref,boundary,exact) && sourceGraphCurrent(db,groupId,unpack(row as Sources),boundary,isRepublication(row,ref))
}

function entryInScope(row: NonNullable<ReturnType<typeof groupVersionRow>>, groupId: string, ref: GroupSharedReference, boundary: MemberBoundary, exact: boolean) {
  return !row.withdrawn_at && row.conversation_id===groupId && (!exact || Number(row.version)===ref.version) &&
    boundary.publicationFloor<Number(row.publication_ordinal) && boundary.publicationFloor<Number(row.ordinal)
}

function isRepublication(row: NonNullable<ReturnType<typeof groupVersionRow>>, ref: GroupSharedReference) {
  return Number(row.publication_version)>1 && ref.version>=Number(row.publication_version)
}

export function groupDerivedMessageCurrent(db: DatabaseSync, messageId: string, memberId: string, audience = false) {
  const row = db.prepare('SELECT * FROM group_derived_message_sources WHERE message_id=?').get(messageId)
  if (!row) return true
  const groupId = String(row.conversation_id), sources = unpack(row as Sources)
  const boundary = audience ? groupAudience(db,groupId) : groupBoundary(db,groupId,memberId)
  return !!boundary && sourceGraphCurrent(db,groupId,sources,boundary)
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

/** Withdrawal keeps reference identities and removes the derived text they once exposed. */
export function clearWithdrawnGroupDerivations(db: DatabaseSync, groupId: string, root: { kind: 'message'|'entry'; id: string }, withdrawnAt: string) {
  const affected = db.prepare(`WITH RECURSIVE
    sources(kind,id,version,source_ids,shared_refs) AS MATERIALIZED (
      SELECT 'message',message_id,0,source_ids,shared_refs FROM group_derived_message_sources WHERE conversation_id=?
      UNION ALL
      SELECT 'entry',v.entry_id,v.version,v.source_ids,v.shared_refs FROM group_shared_versions v
      JOIN group_shared_entries e ON e.id=v.entry_id WHERE e.conversation_id=?
    ),
    affected(kind,id,version) AS (
      SELECT 'message',?,0 WHERE ?='message'
      UNION
      SELECT kind,id,version FROM sources WHERE ?='entry' AND kind='entry' AND id=?
      UNION
      SELECT s.kind,s.id,s.version FROM affected a JOIN sources s JOIN json_each(s.source_ids) j
        WHERE a.kind='message' AND j.value=a.id
      UNION
      SELECT s.kind,s.id,s.version FROM affected a JOIN sources s JOIN json_each(s.shared_refs) j
        WHERE a.kind='entry' AND json_extract(j.value,'$.id')=a.id AND json_extract(j.value,'$.version')=a.version
    ) SELECT * FROM affected`).all(groupId,groupId,root.id,root.kind,root.kind,root.id)
  const clearMessage = db.prepare(`UPDATE chat_messages SET document=json_set(document,'$.text',?,'$.mentions',json('[]'),
    '$.resources',json('[]'),'$.actionIds',json('[]'),'$.turnId',NULL) WHERE id=?`)
  const clearVersion = db.prepare('UPDATE group_shared_versions SET body=?,assignment_draft=NULL WHERE entry_id=? AND version=?')
  const clearEntry = db.prepare('UPDATE group_shared_entries SET withdrawn_at=coalesce(withdrawn_at,?) WHERE id=? AND version=?')
  const clearCorrection = db.prepare("UPDATE group_shared_corrections SET body=?,status='stale' WHERE entry_id=? AND target_version=?")
  const messageIds = []
  for (const row of affected) {
    if (row.kind==='message') {
      messageIds.push(row.id)
      if (root.kind!=='message'||row.id!==root.id) clearMessage.run('这条消息引用的群记录已不可读取。',row.id!)
    } else {
      clearVersion.run('群共享记录已撤回。',row.id!,row.version!)
      clearEntry.run(withdrawnAt,row.id!,row.version!)
      clearCorrection.run('群共享记录已撤回。',row.id!,row.version!)
    }
  }
  const preferences = db.prepare(`SELECT DISTINCT p.member_id FROM group_dialogue_preference_sources p
    JOIN json_each(p.source_ids) s JOIN json_each(?) affected ON affected.value=s.value WHERE p.conversation_id=?`)
    .all(JSON.stringify(messageIds),groupId)
  for (const {member_id} of preferences) {
    db.prepare('DELETE FROM group_dialogue_preferences WHERE member_id=? AND conversation_id=?').run(member_id!,groupId)
    db.prepare('DELETE FROM group_dialogue_preference_sources WHERE member_id=? AND conversation_id=?').run(member_id!,groupId)
  }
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
