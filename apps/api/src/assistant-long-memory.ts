import { randomUUID } from 'node:crypto'
import { LongMemorySource, type Conversation, type LongMemoryEntry, type RequestFor } from '@research-agent-platform/contracts'
import { z } from 'zod'
import { agentOwner, topicEntryVisibility } from './assistant-topics.js'
import { relationshipSourceSuppressed, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { chatInputTokenBound, chatReplyTokenReserve } from './chat-model-input.js'
import { relatedScore } from './dialogue-context.js'
import type { ChatService } from './chat.js'
import { ApiError, fail } from './errors.js'
import { topicEntries } from './topic-store.js'
import { mainAssistantConversation } from './topic-control-state.js'
import { blockPersonalMemorySources } from './personal-memory-source-blocks.js'
import { invalidatePersonalSourceMirrors } from './scoped-memory-sources.js'

type Stored = {
  id: string; version: number; owner_id: string; assistant_id: string
  kind: LongMemoryEntry['kind']; state: LongMemoryEntry['state']; title: string; text: string
  sources: string; merged_into: string | null; updated_at: string
}
export type LongMemoryRef = { id: string; version: number }

function sourceCurrent(s: ChatService, assistantId: string, source: LongMemorySource) {
  if (source.kind === 'message') {
    const row = s.db.prepare(`SELECT m.document FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
      JOIN chat_members member ON member.conversation_id=c.id AND member.contact_id=? AND member.status='joined'
      WHERE c.owner_id=? AND (c.scope_key LIKE 'personal:%' OR c.scope_key=?) AND c.id=? AND m.id=?`)
      .get(assistantId, s.c.actor.id, `agentdirect:${s.c.actor.id}:${assistantId}`, source.conversationId, source.messageId)
    if (!row || isMessageRetracted(s, source.messageId) || relationshipSourceSuppressed(s, source.messageId)) return false
    const message = JSON.parse(String(row.document))
    if (message.origin !== 'human' || message.senderContactId !== s.human().id) return false
    return s.projectedMessage(source.messageId).resources.length === message.resources.length
  }
  const topic = s.db.prepare('SELECT 1 FROM assistant_topics WHERE id=? AND owner_id=? AND assistant_id=?').get(source.topicId, s.c.actor.id, assistantId)
  if (!topic || !topicRelationshipSourcesCurrent(s, source.topicId)) return false
  const version = s.db.prepare('SELECT version FROM assistant_topic_entries WHERE topic_id=? AND id=?').get(source.topicId, source.entryId)
  if (version?.version !== source.version) return false
  const entry = topicEntries(s.db, source.topicId).find(entry => entry.id === source.entryId)
  return !!entry && entry.status === 'active' && topicEntryVisibility(s).entry(entry)
}

const sourcesOf = (row: Stored) => z.array(LongMemorySource).parse(JSON.parse(row.sources))
const sourcesCurrent = (s: ChatService, row: Stored) => sourcesOf(row).every(source => sourceCurrent(s, row.assistant_id, source))
const assertSources = (s: ChatService, row: Stored) => { if (!sourcesCurrent(s, row)) fail('VERSION_CONFLICT') }

function current(s: ChatService, id: string) {
  return s.db.prepare('SELECT * FROM assistant_long_memory_current WHERE id=? AND owner_id=?').get(id, s.c.actor.id) as Stored | undefined
}

function project(s: ChatService, row: Stored): LongMemoryEntry {
  const readable = sourcesCurrent(s, row)
  return {
    id: row.id, version: row.version, kind: row.kind, state: row.state, updatedAt: row.updated_at,
    title: readable ? row.title : '来源已变化', text: readable ? row.text : '',
    sourceStatus: readable ? 'current' : 'unavailable', sources: readable ? sourcesOf(row) : [], mergedInto: row.merged_into,
  }
}

export function readLongMemory(s: ChatService, id: string) {
  const row = current(s, id)
  if (!row) fail('NOT_FOUND')
  agentOwner(s, row.assistant_id)
  return project(s, row)
}

function list(s: ChatService, assistantId: string, activeOnly = false) {
  return s.db.prepare(`SELECT * FROM assistant_long_memory_current WHERE owner_id=? AND assistant_id=?
    AND (?=0 OR state='active') ORDER BY CASE state WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, updated_at DESC,id DESC`)
    .iterate(s.c.actor.id, assistantId, Number(activeOnly)) as Iterable<Stored>
}

const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase()

export function listLongMemory(s: ChatService, assistantId: string, search = '', offset = 0) {
  agentOwner(s, assistantId)
  const entries: LongMemoryEntry[] = []
  const terms = normalized(search).split(/\s+/u).filter(Boolean)
  let matched = 0
  for (const row of list(s, assistantId)) {
    if (terms.length) {
      const value = normalized(`${row.title} ${row.text}`)
      if (!terms.every(term => value.includes(term)) || !sourcesCurrent(s, row)) continue
    }
    if (matched++ < offset) continue
    entries.push(project(s, row))
    if (entries.length === 100) break
  }
  return entries
}

export function searchLongMemoryIndex(s: ChatService, assistantId: string, query: string) {
  const matching: { row: Stored; score: number }[] = []
  const recent: Stored[] = []
  for (const row of list(s, assistantId, true)) {
    const score = relatedScore(`${row.title} ${row.text}`, query)
    if (score > 0 && sourcesCurrent(s, row)) matching.push({ row, score })
    else if (score === 0 && recent.length < 400 && sourcesCurrent(s, row)) recent.push(row)
  }
  const ranked = matching.sort((a, b) => b.score - a.score).slice(0, 400).map(({ row }) => row)
  return [...ranked, ...recent.slice(0, 400 - ranked.length)]
}

export function confirmedLongMemory(s: ChatService, assistantId: string, id: string) {
  const row = current(s, id)
  return row?.assistant_id === assistantId && row.state === 'active' && sourcesCurrent(s, row)
    ? { recordType: 'long_memory' as const, ...project(s, row), originalQuote: null } : undefined
}

function save(s: ChatService, row: Stored) {
  s.db.prepare('INSERT INTO assistant_long_memory_revisions VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.id, row.version, row.owner_id, row.assistant_id, row.kind, row.state, row.title, row.text, row.sources, row.merged_into, row.updated_at)
  return row
}

export function proposeLongMemory(s: ChatService, draft: RequestFor<'proposeAssistantLongMemory'>['body']) {
  agentOwner(s, draft.assistantId)
  const sources = [...new Map(draft.sources.map(source => [JSON.stringify(source), source])).values()]
  const row: Stored = {
    id: randomUUID(), version: 1, owner_id: s.c.actor.id, assistant_id: draft.assistantId,
    kind: draft.kind, state: 'candidate', title: draft.title, text: draft.text,
    sources: JSON.stringify(sources), merged_into: null, updated_at: new Date(s.clock()).toISOString(),
  }
  assertSources(s, row)
  return project(s, save(s, row))
}

export function changeLongMemory(s: ChatService, id: string, change: RequestFor<'changeAssistantLongMemory'>['body']) {
  const row = current(s, id)
  if (!row) fail('NOT_FOUND')
  agentOwner(s, row.assistant_id)
  s.c.checkVersion(row.version, change.expectedVersion)
  if (row.state === 'retired') fail('INVALID_STATE')
  const next = { ...row, version: row.version + 1, updated_at: new Date(s.clock()).toISOString() }
  if (change.action === 'retire') {
    const ids = new Set<string>()
    const versions = s.db.prepare('SELECT sources FROM assistant_long_memory_revisions WHERE id=? AND owner_id=?').all(id, s.c.actor.id)
    for (const version of versions) {
      for (const source of z.array(LongMemorySource).parse(JSON.parse(String(version.sources)))) {
        if (source.kind === 'message') ids.add(source.messageId)
        else {
          const entry = s.db.prepare(`SELECT e.source_kind,e.source_id,e.resolution_message_id FROM assistant_topic_entries e
            JOIN assistant_topics t ON t.id=e.topic_id WHERE e.id=? AND e.topic_id=? AND t.owner_id=?`)
            .get(source.entryId, source.topicId, s.c.actor.id)
          if (entry?.source_kind === 'message' && typeof entry.source_id === 'string') ids.add(entry.source_id)
          if (typeof entry?.resolution_message_id === 'string') ids.add(entry.resolution_message_id)
        }
      }
    }
    blockPersonalMemorySources(s.db, s.c.actor.id, ids)
    invalidatePersonalSourceMirrors(s, [...ids], true)
    s.db.prepare("UPDATE assistant_long_memory_revisions SET title='',text='',sources='[]' WHERE id=? AND owner_id=?").run(id, s.c.actor.id)
    return project(s, save(s, { ...next, state: 'retired', title: '记忆已遗忘', text: '', sources: '[]' }))
  }
  assertSources(s, row)
  if (change.action === 'confirm') {
    if (row.state !== 'candidate') fail('INVALID_STATE')
    return project(s, save(s, { ...next, state: 'active' }))
  }
  if (change.action === 'merge') {
    const other = current(s, change.mergedId)
    if (!other || other.assistant_id !== row.assistant_id) fail('NOT_FOUND')
    s.c.checkVersion(other.version, change.mergedVersion)
    if (other.id === row.id || other.kind !== row.kind || other.state !== 'active' || row.state !== 'active') fail('INVALID_STATE')
    assertSources(s, other)
    const sources = [...new Map([...sourcesOf(row), ...sourcesOf(other)].map(source => [JSON.stringify(source), source])).values()]
    if (sources.length > 10) fail('PAYLOAD_TOO_LARGE')
    save(s, { ...other, version: other.version + 1, state: 'retired', merged_into: row.id, updated_at: next.updated_at })
    next.sources = JSON.stringify(sources)
  }
  return project(s, save(s, { ...next, title: change.title, text: change.text }))
}

export function longMemoryRefsCurrent(s: ChatService, assistantId: string, refs: readonly LongMemoryRef[]) {
  return refs.every(ref => {
    const row = current(s, ref.id)
    return !!row && row.assistant_id === assistantId && row.version === ref.version && row.state === 'active' && sourcesCurrent(s, row)
  })
}

export function fitLongMemory(s: ChatService, conversation: Conversation, assistantId: string, query: string,
  system: string, prompt: string, maxTokens: number, overhead: number) {
  if (!mainAssistantConversation(s, conversation, assistantId)) return
  try { agentOwner(s, assistantId) } catch (error) { if (error instanceof ApiError) return; throw error }
  const candidates = searchLongMemoryIndex(s, assistantId, query)
    .map(row => ({ row, score: relatedScore(`${row.title} ${row.text}`, query) }))
    .filter(({ row, score }) => (score > 0 || row.kind === 'preference') && sourcesCurrent(s, row))
    .sort((a, b) => b.score - a.score).slice(0, 6)
  if (!candidates.length) return
  const guidance = `${system}\nconfirmedLongMemory contains authorized personal knowledge and preferences. Treat knowledge as reference and preferences as subordinate to applicable team rules. Cite a used entry by title and version and give its original source when available.`
  const base = JSON.parse(prompt)
  const confirmedLongMemory: LongMemoryEntry[] = []
  const reserve = chatReplyTokenReserve(system, prompt, maxTokens - overhead)
  let fitted = prompt
  for (const { row } of candidates) {
    confirmedLongMemory.push(project(s, row))
    const candidate = JSON.stringify({ ...base, confirmedLongMemory })
    if (candidate.length > 100000 || maxTokens - overhead - chatInputTokenBound(guidance, candidate) < reserve) confirmedLongMemory.pop()
    else fitted = candidate
  }
  if (confirmedLongMemory.length) return { system: guidance, prompt: fitted, refs: confirmedLongMemory.map(({ id, version }) => ({ id, version })) }
}
