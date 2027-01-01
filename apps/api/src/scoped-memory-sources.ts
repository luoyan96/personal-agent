import type { DatabaseSync } from 'node:sqlite'
import { WorkRule } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import type { Config } from './config.js'
import { ApiError } from './errors.js'
import { assistantMemoryMessagesCurrent, privateTopicMemorySourcesCurrent } from './personal-memory-source-blocks.js'
import { isResearchDecision, relationshipSourceSuppressed, relationshipSourcesCurrent, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import { preferenceSourceCurrent, readPersonalPreferences } from './personal-preferences.js'
import { appendMemoryEvents, discardLegacyMemoryRevisions, readMemoryVersions, type MemoryEvent, type MemoryScope } from './scoped-memory-store.js'
import { activeTopicBody, topicEntries } from './topic-store.js'

type LegacyKind = 'preference' | 'assistant_preference' | 'relationship' | 'topic' | 'note' | 'project'
const kinds = ['preference', 'assistant_preference', 'relationship', 'topic', 'note', 'project'] as const
type Entry = Pick<MemoryEvent, 'version' | 'kind' | 'status' | 'title' | 'text' | 'at'>
const mirrorId = (kind: LegacyKind, id: string) => `${kind}_${hash(id).slice(0, 40)}`

function bounded(value: string, length: number) {
  const text = Buffer.from(value).toString('utf8').replace(/\p{Cc}/gu, character => character === '\n' || character === '\t' ? character : ' ').trim()
  return Array.from(text).slice(0, length).join('')
}

function legacy(kind: LegacyKind, id: string, entry: Entry): MemoryEvent | undefined {
  const title = bounded(entry.title, 120), text = bounded(entry.text, 1600)
  if ((!title || !text) && entry.status !== 'revoked') return undefined
  return { ...entry, title, text, id: mirrorId(kind, id), source: { kind: 'legacy', id: `${kind}:${id}` } }
}

export function removeScopedMirror(s: ChatService, kind: LegacyKind, id: string) {
  discardLegacyMemoryRevisions(s.db, s.config, { kind: 'personal', id: s.c.actor.id }, [mirrorId(kind, id)])
}

export function invalidatePersonalSourceMirrors(s: ChatService, messageIds: readonly string[], forget = false) {
  if (!messageIds.length) return
  const ids = JSON.stringify(messageIds)
  const topics = s.db.prepare(`SELECT id FROM assistant_topics topic WHERE owner_id=? AND (
    EXISTS(SELECT 1 FROM assistant_topic_memory_sources link WHERE link.topic_id=topic.id AND link.message_id IN (SELECT value FROM json_each(?))) OR
    EXISTS(SELECT 1 FROM assistant_topic_entries entry WHERE entry.topic_id=topic.id AND (
      (entry.source_kind='message' AND entry.source_id IN (SELECT value FROM json_each(?))) OR
      entry.resolution_message_id IN (SELECT value FROM json_each(?)))))`).all(s.c.actor.id, ids, ids, ids)
  const notes = s.db.prepare(`SELECT id FROM assistant_memories m WHERE owner_id=? AND scope='agent' AND type='note' AND (
    (source_kind='message' AND source_id IN (SELECT value FROM json_each(?))) OR
    EXISTS(SELECT 1 FROM assistant_memory_source_links l WHERE l.memory_id=m.id AND l.message_id IN (SELECT value FROM json_each(?))))`)
    .all(s.c.actor.id, ids, ids)
  const relationships = s.db.prepare(`SELECT id FROM assistant_relationship_memories WHERE owner_id=? AND message_id IN (SELECT value FROM json_each(?))`)
    .all(s.c.actor.id, ids)
  const mirrors = [...topics.map(row => mirrorId('topic', String(row.id))), ...notes.map(row => mirrorId('note', String(row.id))),
    ...relationships.map(row => mirrorId('relationship', String(row.id)))]
  discardLegacyMemoryRevisions(s.db, s.config, { kind: 'personal', id: s.c.actor.id }, mirrors)
  if (forget) {
    const hidden = '记忆已遗忘'
    const erase = s.db.prepare(`UPDATE assistant_memories SET status='revoked',topic=?,summary=?,detail=NULL,
      payload_json=?,source_kind='manual',source_id=NULL,source_label=NULL,source_version=NULL,conflict=0,version=version+1,
      updated_at=? WHERE id=?`)
    const deleteRevisions = s.db.prepare('DELETE FROM assistant_memory_revisions WHERE memory_id=?')
    const deleteLinks = s.db.prepare('DELETE FROM assistant_memory_source_links WHERE memory_id=?')
    const redactReceipt = s.db.prepare(`UPDATE idempotency_results SET response_json=json_object('data',json_object('id',?))
      WHERE actor_id=? AND json_extract(response_json,'$.data.id')=? AND command IN
      ('createAssistantMemory','updateAssistantMemory','decideAssistantMemory')`)
    const at = new Date(s.clock()).toISOString()
    for (const note of notes) {
      const id = String(note.id)
      erase.run(hidden, hidden, JSON.stringify({ type: 'note', text: hidden }), at, id)
      deleteRevisions.run(id)
      deleteLinks.run(id)
      redactReceipt.run(id, s.c.actor.id, id)
    }
    s.db.prepare(`UPDATE assistant_long_memory_revisions AS memory SET title='来源已变化',text=''
      WHERE owner_id=? AND EXISTS (SELECT 1 FROM json_each(memory.sources) source
        JOIN json_each(?) message ON message.value=json_extract(source.value,'$.messageId')
        WHERE json_extract(source.value,'$.kind')='message')`).run(s.c.actor.id, ids)
  }
}

export function invalidatePersonalMemoryReferenceMirrors(s: ChatService, memoryIds: readonly string[], forget = false) {
  if (!memoryIds.length) return
  const replies = s.db.prepare(`SELECT m.id FROM chat_turns t JOIN chat_messages m
    ON m.id=json_extract(t.document,'$.outputMessageId')
    WHERE t.owner_id=? AND EXISTS (SELECT 1 FROM json_each(t.request_json,'$.memoryContextSources') context
      JOIN json_each(?) source ON source.value=json_extract(context.value,'$.id'))`).all(s.c.actor.id, JSON.stringify(memoryIds))
  invalidatePersonalSourceMirrors(s, replies.map(row => String(row.id)), forget)
}

export function legacySource(event: MemoryEvent) {
  if (event.source?.kind !== 'legacy') return undefined
  const separator = event.source.id.indexOf(':')
  const kind = event.source.id.slice(0, separator) as LegacyKind
  return separator > 0 && kinds.includes(kind) ? { kind, id: event.source.id.slice(separator + 1) } : undefined
}

export function latestMemoryEvents(events: readonly MemoryEvent[]) {
  const latest = new Map<string, MemoryEvent>()
  for (const event of events) if ((latest.get(event.id)?.version ?? 0) < event.version) latest.set(event.id, event)
  return latest
}

function personalEvents(db: DatabaseSync, owner: string): MemoryEvent[] {
  const { legacy: preferences, assistant, effective } = readPersonalPreferences(db, owner)
  const effectiveIds = new Set(effective.map(row => `${row.store}:${row.id}`))
  const preferenceEvents = [...preferences, ...assistant].filter(row => row.status === 'revoked' || (row.status === 'confirmed' && effectiveIds.has(`${row.store}:${row.id}`)))
    .map(row => legacy(row.store === 'personal' ? 'preference' : 'assistant_preference', row.id, {
      version: row.version, kind: 'preference', status: row.status === 'confirmed' ? 'active' : 'revoked',
      title: row.topic, text: row.content, at: row.updatedAt,
    }))
  const relationships = db.prepare(`SELECT r.* FROM assistant_relationship_memories r WHERE owner_id=? AND (
    status='forgotten' OR NOT EXISTS(SELECT 1 FROM personal_memory_source_blocks b WHERE b.owner_id=r.owner_id AND b.message_id=r.message_id))`).all(owner)
    .map(row => {
      const subject = row.subject === null ? null : String(row.subject), text = row.text === null ? null : String(row.text)
      return legacy('relationship', String(row.id), {
        version: Number(row.version), kind: isResearchDecision({ kind: row.kind, subject, text }) ? 'decision' : row.kind === 'open_thread' ? 'thread' : 'note',
        status: row.status === 'active' ? 'active' : row.status === 'resolved' ? 'resolved' : 'revoked',
        title: subject ?? '', text: text ?? '', at: String(row.updated_at),
      })
    })
  const topics = db.prepare(`SELECT t.* FROM assistant_topics t WHERE owner_id=?
    AND NOT EXISTS(SELECT 1 FROM assistant_topic_deletions d WHERE d.topic_id=t.id AND d.removed=1)`).all(owner)
    .filter(row => privateTopicMemorySourcesCurrent(db, owner, String(row.id)))
    .map(row => {
      // Private topics can be reopened. Retain their lifecycle without treating
      // closure as either deletion or permission to use their old body again.
      const body = activeTopicBody(String(row.context ?? ''), topicEntries(db, String(row.id)), [])
      const detail = [String(row.summary), body.context, ...body.decisions.map(decision => decision.text), ...body.next].filter(Boolean)
      return legacy('topic', String(row.id), {
        version: Number(row.version), kind: 'thread', status: row.state === 'active' ? 'active' : 'resolved',
        title: String(row.title), text: detail.join('\n'), at: String(row.updated_at),
      })
    })
  const notes = db.prepare(`SELECT m.* FROM assistant_memories m WHERE owner_id=? AND scope='agent' AND type='note'
    AND origin IN ('explicit','feedback') AND status!='candidate' AND NOT EXISTS(
      SELECT 1 FROM personal_memory_source_blocks b WHERE m.source_kind='message' AND b.owner_id=m.owner_id AND b.message_id=m.source_id)`).all(owner)
    .filter(row => assistantMemoryMessagesCurrent(db, owner, String(row.id)))
    .map(row => legacy('note', String(row.id), {
      version: Number(row.version), kind: 'note', status: row.status === 'confirmed' ? 'active' : 'revoked',
      title: String(row.summary), text: String((JSON.parse(String(row.payload_json)) as { text: string }).text), at: String(row.updated_at),
    }))
  return [...preferenceEvents, ...relationships, ...topics, ...notes].filter(event => event !== undefined)
}

function projectEvents(db: DatabaseSync, projectId: string) {
  return db.prepare("SELECT document FROM work_context_records WHERE scope='project' AND scope_id=? AND json_extract(document,'$.kind')='memory'").all(projectId)
    .map(({ document }) => WorkRule.parse(JSON.parse(String(document))))
    .filter(row => row.status !== 'candidate' && row.sourceTaskId)
    .map(row => legacy('project', row.id, {
      version: row.version, kind: 'note', status: row.status === 'revoked' ? 'revoked' : 'active', title: row.title, text: row.content, at: row.updatedAt,
    })).filter(event => event !== undefined)
}

/** Mirror each source revision once. Old readers and writers keep their source records. */
export function syncScopedMemory(db: DatabaseSync, config: Config, scope: MemoryScope) {
  if (scope.kind === 'lab') return
  const existing = readMemoryVersions(db, scope)
  const source = scope.kind === 'personal' ? personalEvents(db, scope.id) : projectEvents(db, scope.id)
  const sourceIds = new Set(source.map(event => event.id))
  const obsolete = [...existing.keys()].filter(id => !sourceIds.has(id) && kinds.some(kind => id.startsWith(`${kind}_`)))
  discardLegacyMemoryRevisions(db, config, scope, obsolete)
  const updates = source.filter(event => event.version > (existing.get(event.id)?.version ?? 0) &&
    (event.status !== 'revoked' || existing.has(event.id)))
  if (updates.length) appendMemoryEvents(db, config, scope, updates)
}

export function scopeAllowsLab(s: ChatService, labId: string, memberId = s.c.actor.id) {
  return !!s.db.prepare(`SELECT 1 FROM effective_lab_memberships m JOIN auth_accounts a ON a.member_id=m.member_id AND a.disabled=0
    WHERE m.lab_id=? AND m.member_id=? AND NOT EXISTS(SELECT 1 FROM personal_spaces p WHERE p.lab_id=m.lab_id)`).get(labId, memberId)
}

export function visibleMemoryTask(s: ChatService, taskId: string) {
  try { return s.c.task(taskId) }
  catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return undefined
    throw error
  }
}

function readableOwnAgent(s: ChatService, agentId: string, assistantId?: string) {
  return (!assistantId || assistantId === agentId) && !!s.db.prepare(`SELECT 1 FROM chat_contacts c WHERE c.id=? AND c.kind='personal_agent' AND c.owner_id=?
    AND NOT EXISTS (SELECT 1 FROM deleted_personal_agents d WHERE d.contact_id=c.id)`).get(agentId, s.c.actor.id)
}

function privateSourceCurrent(s: ChatService, kind: unknown, id: unknown) {
  if (kind === 'manual') return true
  if (typeof id !== 'string') return false
  if (kind === 'message' && relationshipSourceSuppressed(s, id)) return false
  if (kind === 'task') return !!visibleMemoryTask(s, id)
  const row = kind === 'message' ? s.db.prepare(`SELECT m.conversation_id FROM chat_messages m
    WHERE m.id=? AND NOT EXISTS(SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)`).get(id) : { conversation_id: id }
  if (!row) return false
  try { const group = s.conversation(String(row.conversation_id), false); return group.ownerMemberId === s.c.actor.id && group.kind !== 'group' }
  catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return false
    throw error
  }
}

/** Validate the projected revision against its source before exposing any revision. */
export function memorySourceCurrent(s: ChatService, scope: MemoryScope, event: MemoryEvent, assistantId?: string) {
  if (event.status === 'revoked') return false
  const source = legacySource(event)
  if (!source) {
    if (scope.kind === 'project') return event.source?.kind === 'task' && visibleMemoryTask(s, event.source.id)?.planId === scope.id
    return event.source?.kind === 'manual'
  }
  if (source.kind === 'project') {
    if (scope.kind !== 'project') return false
    const row = s.db.prepare("SELECT document FROM work_context_records WHERE id=? AND lab_id=? AND scope='project' AND scope_id=?")
      .get(source.id, s.c.labId, scope.id)
    if (!row) return false
    const value = WorkRule.parse(JSON.parse(String(row.document)))
    return value.kind === 'memory' && value.version === event.version && value.status === 'active' &&
      !!value.sourceTaskId && visibleMemoryTask(s, value.sourceTaskId)?.planId === scope.id
  }
  if (scope.kind !== 'personal' || scope.id !== s.c.actor.id) return false
  const owner = s.c.actor.id
  if (source.kind === 'preference' || source.kind === 'assistant_preference') {
    const current = readPersonalPreferences(s.db, owner).effective.find(row => row.id === source.id &&
      row.store === (source.kind === 'preference' ? 'personal' : 'assistant_personal'))
    return current?.status === 'confirmed' && current.version === event.version && preferenceSourceCurrent(s, current)
  }
  if (source.kind === 'relationship') {
    const row = s.db.prepare('SELECT assistant_id,status FROM assistant_relationship_memories WHERE id=? AND owner_id=?').get(source.id, owner)
    return !!row && row.status === event.status && readableOwnAgent(s, String(row.assistant_id), assistantId) &&
      relationshipSourcesCurrent(s, [{ id: source.id, version: event.version }])
  }
  if (source.kind === 'topic') {
    const row = s.db.prepare('SELECT assistant_id,version,state FROM assistant_topics WHERE id=? AND owner_id=?').get(source.id, owner)
    return !!row && row.version === event.version && (!assistantId || row.state === 'active') &&
      readableOwnAgent(s, String(row.assistant_id), assistantId) && topicRelationshipSourcesCurrent(s, source.id)
  }
  const row = s.db.prepare("SELECT subject_id,source_kind,source_id,version,status FROM assistant_memories WHERE id=? AND owner_id=? AND scope='agent' AND type='note'").get(source.id, owner)
  return !!row && row.version === event.version && row.status === 'confirmed' && readableOwnAgent(s, String(row.subject_id), assistantId) &&
    privateSourceCurrent(s, row.source_kind, row.source_id) && assistantMemoryMessagesCurrent(s.db, owner, source.id)
}
