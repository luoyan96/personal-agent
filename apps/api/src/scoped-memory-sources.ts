import type { DatabaseSync } from 'node:sqlite'
import { WorkRule } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import type { Config } from './config.js'
import { ApiError } from './errors.js'
import { isResearchDecision, relationshipSourcesCurrent, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import { preferenceSourceCurrent, readPersonalPreferences } from './personal-preferences.js'
import { appendMemoryEvents, readMemoryVersions, type MemoryEvent, type MemoryScope } from './scoped-memory-store.js'
import { activeTopicBody, topicEntries } from './topic-store.js'
import { topicSourceSuppressed } from './topic-control-state.js'

type LegacyKind = 'preference' | 'assistant_preference' | 'relationship' | 'topic' | 'note' | 'project'
const kinds = ['preference', 'assistant_preference', 'relationship', 'topic', 'note', 'project'] as const
type Entry = Pick<MemoryEvent, 'version' | 'kind' | 'status' | 'title' | 'text' | 'at'>

function bounded(value: string, length: number) {
  const text = Buffer.from(value).toString('utf8').replace(/\p{Cc}/gu, character => character === '\n' || character === '\t' ? character : ' ').trim()
  return Array.from(text).slice(0, length).join('')
}

function legacy(kind: LegacyKind, id: string, entry: Entry): MemoryEvent | undefined {
  const title = bounded(entry.title, 120), text = bounded(entry.text, 1600)
  if ((!title || !text) && entry.status !== 'revoked') return undefined
  return { ...entry, title, text, id: `${kind}_${hash(id).slice(0, 40)}`, source: { kind: 'legacy', id: `${kind}:${id}` } }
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
  const relationships = db.prepare('SELECT * FROM assistant_relationship_memories WHERE owner_id=?').all(owner)
    .map(row => {
      const subject = row.subject === null ? null : String(row.subject), text = row.text === null ? null : String(row.text)
      return legacy('relationship', String(row.id), {
        version: Number(row.version), kind: isResearchDecision({ kind: row.kind, subject, text }) ? 'decision' : row.kind === 'open_thread' ? 'thread' : 'note',
        status: row.status === 'active' ? 'active' : row.status === 'resolved' ? 'resolved' : 'revoked',
        title: subject ?? '', text: text ?? '', at: String(row.updated_at),
      })
    })
  const topics = db.prepare('SELECT * FROM assistant_topics WHERE owner_id=?').all(owner)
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
  const notes = db.prepare("SELECT * FROM assistant_memories WHERE owner_id=? AND scope='agent' AND type='note' AND origin IN ('explicit','feedback') AND status!='candidate'").all(owner)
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
  const existing = readMemoryVersions(config, scope)
  const source = scope.kind === 'personal' ? personalEvents(db, scope.id) : projectEvents(db, scope.id)
  const updates = source.filter(event => event.version > (existing.get(event.id)?.version ?? 0) &&
    (event.status !== 'revoked' || existing.has(event.id)))
  if (updates.length) appendMemoryEvents(config, scope, updates)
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
  if (kind === 'message' && topicSourceSuppressed(s, id)) return false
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

/** Validate the file's current revision against its source before exposing any revision. */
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
    privateSourceCurrent(s, row.source_kind, row.source_id)
}
