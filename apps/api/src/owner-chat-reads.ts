import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { AssistantMemory, AssistantTopicWithEntries, type AgentTurn, type AgentTurnActivity, type ResearchCitation, type TaskStatus } from '@research-agent-platform/contracts'
import { z } from 'zod'
import type { ChatService, TurnInput } from './chat.js'
import { hash } from './auth.js'
import { ApiError, fail } from './errors.js'
import { contextTerms, legacyOwnerReadFallback, readableDialogueMessage, relatedScore } from './dialogue-context.js'
import { assistantPreferenceView, listPersonalPreferences, preferenceSourceCurrent } from './personal-preferences.js'
import { readRelationshipMemory, relationshipMemoryReadIndex, relationshipSourceSuppressed, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import { confirmedOwnerMemoryIndex, handleAssistantMemory } from './assistant-memories.js'
import { handleAssistantTopic, topicEntryVisibility } from './assistant-topics.js'
import { legacyTopicNotes, topicEntries } from './topic-store.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { personalWork, workbenchCardId } from './workspace.js'
import { priorityReview } from './personal-priority.js'
import { listTaskChains, readTaskChain } from './task-chain-read.js'
import { ResearchLibraryService } from './research-library.js'
import { interleaveCandidates, spreadByRecency } from './retrieval-candidates.js'
import { assistantLabDirectory } from './assistant-lab-directory.js'
import { confirmedLongMemory, searchLongMemoryIndex } from './assistant-long-memory.js'

const query = z.string().trim().max(200)
const id = z.string().trim().min(1).max(128)
const scope = z.enum(['personal', 'lab'])
export const OwnerTaskDomain = z.enum(['personal', 'lab', 'all'])
export const OwnerTaskParticipation = z.enum(['mine', 'actionable'])
type OwnerTaskDomain = z.infer<typeof OwnerTaskDomain>
type OwnerTaskParticipation = z.infer<typeof OwnerTaskParticipation>
const memoryScope = z.enum(['relationship', 'open_thread'])
export type RelationshipReadScope = z.infer<typeof memoryScope>
const memoryRead = z.strictObject({ kind: z.literal('search_memories'), query, ids: z.array(id).min(1).max(8).optional(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), memoryScope: memoryScope.optional(), exact: z.literal(true).optional() })
export const LabDirectoryView = z.enum(['roster', 'capabilities'])
export const OwnerReadRequest = z.discriminatedUnion('kind', [
  memoryRead,
  z.strictObject({ kind: z.literal('read_lab_directory'), view: LabDirectoryView, query: query.optional(), offset: z.number().int().nonnegative().max(500).optional() }),
  z.strictObject({ kind: z.literal('search_topics'), query }),
  z.strictObject({ kind: z.literal('search_history'), query, offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }),
  z.strictObject({ kind: z.literal('search_library'), query, offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }),
  z.strictObject({ kind: z.literal('read_topic'), id }),
  z.strictObject({ kind: z.literal('search_tasks'), query, offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), recall: z.literal(true).optional(),
    scope: OwnerTaskDomain.optional(), participation: OwnerTaskParticipation.optional() }),
  z.strictObject({ kind: z.literal('read_task'), id, scope }),
  z.strictObject({ kind: z.literal('read_plan'), id }),
  z.strictObject({ kind: z.literal('search_task_chains'), query, scope: scope.optional() }),
  z.strictObject({ kind: z.literal('read_task_chain'), id, beforeSeq: z.number().int().positive().optional(), scope: scope.optional() }),
  z.strictObject({ kind: z.literal('read_deliveries'), id, scope }),
])
export type OwnerReadRequest = z.infer<typeof OwnerReadRequest>
export type OwnerReadSource = { kind: string; id: string; version: number | null; fingerprint?: string; citation?: ResearchCitation; bindingVersion?: number; projection?: 'task_search_v2' | 'task_search_v3' | 'task_candidate_v1' | 'task_candidate_v2' | 'memory_full_v2' | 'history_full_v2' }
export type OwnerReadReceipt = { request: OwnerReadRequest; sources: OwnerReadSource[]; fingerprint: string; taskPageVersion?: 1; scopeCountFingerprint?: string }
export type OwnerReadResult = OwnerReadReceipt & { data: unknown }

export const ownerReadCatalog = PERSONAL_ASSISTANT_PROMPTS.readCatalog
export const ownerReadProgress: Record<OwnerReadRequest['kind'], AgentTurnActivity> = {
  search_memories: 'memory', search_topics: 'topics', read_topic: 'topics',
  search_history: 'history', search_tasks: 'tasks', read_task: 'tasks',
  search_library: 'memory',
  read_lab_directory: 'tasks',
  read_plan: 'tasks', search_task_chains: 'tasks', read_task_chain: 'tasks',
  read_deliveries: 'delivery',
}

const scanLimit = 400
export const ownerReadPageSize = 8
const itemLimit = ownerReadPageSize
const resultBytes = 8500
// Search before bounding the candidate window so a named older record can be
// retrieved without loading every intervening record into the worker.
const queryTerms = (query: string) => JSON.stringify(contextTerms(query))
const clip = (text: string | null | undefined, limit = 600) => {
  if (text == null) return null
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text
}
type RecordRead = { value: object; source: OwnerReadSource }
type ReadData = { data: unknown; sources: OwnerReadSource[]; countsByScope?: { personal: number; lab: number } }
const source = (kind: string, record: { id: string; version: number | null }): OwnerReadSource => ({ kind, id: record.id, version: record.version })
const unavailable = (): ReadData => ({ data: { state: 'unavailable' }, sources: [] })
function visible<T>(read: () => T): T | undefined {
  try { return read() } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'VERSION_CONFLICT', 'INVALID_STATE'].includes(error.code)) return undefined
    throw error
  }
}
function one(value: object, ...sources: OwnerReadSource[]): ReadData {
  return { data: { state: 'available', record: value }, sources }
}
function fitRecords<T>(values: readonly T[], maxBytes: number, maxItems: number): T[] {
  const selected: T[] = []
  let bytes = 0
  for (const value of values) {
    const size = Buffer.byteLength(JSON.stringify(value), 'utf8')
    if (selected.length >= maxItems || bytes + size > maxBytes) break
    selected.push(value)
    bytes += size
  }
  return selected
}
function ranked(records: RecordRead[], query: string, scanOmitted = false, semantic = false): ReadData {
  const scored = records.map(record => {
    const value = record.value as { topic?: string; summary?: string; detail?: string; payload?: unknown; title?: string; text?: string }
    const text = record.source.kind === 'memory' ? [value.topic, value.summary, value.detail, JSON.stringify(value.payload)].join(' ') :
      record.source.kind === 'topic' ? [value.title, value.summary].join(' ') :
      record.source.kind === 'message' ? value.text ?? '' : JSON.stringify(record.value)
    return { record, score: query ? relatedScore(text, query) : 1 }
  })
  const matches = scored.filter(match => match.score > 0).sort((a, b) => b.score - a.score)
  // Keep a few nonlexical candidates even when the query contains generic words
  // that happen to match other records. The answer model screens all candidates
  // for semantic relevance, using the actual request and surrounding dialogue.
  const unrelated = semantic ? scored.filter(match => match.score === 0) : []
  const lexicalLimit = itemLimit - Math.min(4, unrelated.length)
  const spread = unrelated.length > 4 ? [unrelated[0]!, unrelated[1]!, unrelated[Math.floor(unrelated.length/2)]!, unrelated.at(-1)!, ...unrelated] : unrelated
  const diverse = [...new Set(spread)]
  const candidates = [...matches.slice(0, lexicalLimit), ...diverse.slice(0,4), ...matches.slice(lexicalLimit), ...diverse.slice(4)].map(match => match.record)
  return boundedRecords(candidates, scanOmitted, semantic && !!query)
}

const recordSize = (value: object) => Buffer.byteLength(JSON.stringify(value), 'utf8')
function candidatePage<T extends object>(count: number, offset: number, load: (index: number) => { record: T; source: OwnerReadSource } | undefined) {
  const records: T[] = [], sources: OwnerReadSource[] = []
  let bytes = 0, index = offset
  for (; index < count && index - offset < 128 && records.length < itemLimit; index++) {
    const value = load(index)
    if (!value) continue
    const size = recordSize(value.record)
    if (size > resultBytes) continue
    if (bytes + size > resultBytes) break
    records.push(value.record)
    sources.push(value.source)
    bytes += size
  }
  return { records, sources, nextOffset: index < count ? index : null }
}

function compactMemory(value: ReturnType<typeof memoryValue>) {
  if (recordSize(value) <= resultBytes) return value
  // The canonical payload takes precedence over duplicated detail text.
  const { detail: _detail, ...withoutDetail } = value
  const compact = { ...withoutDetail, detailOmitted: true }
  if (recordSize(compact) <= resultBytes) return compact
  const { payload: _payload, ...index } = compact
  const summary = { ...index, payloadOmitted: true }
  if (recordSize(summary) <= resultBytes) return summary
  return { ...summary, source: { ...summary.source, label: null }, sourceLabelOmitted: true }
}

function boundedRecords(candidates: RecordRead[], scanOmitted: boolean, semantic = false): ReadData {
  const selected: RecordRead[] = []
  let bytes = 0
  for (const record of candidates) {
    const size = Buffer.byteLength(JSON.stringify(record.value), 'utf8')
    if (selected.length >= itemLimit || bytes + size > resultBytes) continue
    selected.push(record)
    bytes += size
  }
  return { data: { state: 'available', records: selected.map(record => record.value), limited: scanOmitted || selected.length < candidates.length, ...(semantic ? { selection: 'semantic_candidates' } : {}) }, sources: selected.map(record => ({ ...record.source, fingerprint: hash(JSON.stringify(record.value)) })) }
}

function ownerScope(s: ChatService, turn: AgentTurn, input: TurnInput) {
  const group = s.conversation(turn.conversationId, false), agent = s.joinedAgent(group, turn.agentContactId)
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id || group.members.filter(member => member.status === 'joined').length !== 2 || agent.identity.kind !== 'personal_agent' ||
      agent.identity.ownerMemberId !== s.c.actor.id || agent.agentRuntime || !input.dailyChat || !input.ordinaryOwnerPrompt ||
      input.externalAgent || input.externalConsent || input.consultationVersion !== undefined || input.delegatedByTurnId ||
      input.fileSource || input.fileDocument || input.context?.length || input.skill || input.purpose || input.scheduledFollowupId ||
      input.assistantMode || input.workTaskId || input.projectExecution || input.assistantTopicResume || input.pageContext || input.librarySnapshot ||
      input.memoryReceipt || input.followupReceipt || input.personalTodos || input.personalFileDelegation || input.assistantProjectEntry) fail('FORBIDDEN')
}

function messageCurrent(s: ChatService, messageId: string) {
  if (isMessageRetracted(s, messageId) || relationshipSourceSuppressed(s, messageId)) return false
  // Do not traverse model answers from other multi-step turns as original sources.
  const row = s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(messageId)
  if (!row) return false
  const message = JSON.parse(String(row.document))
  if (legacyOwnerReadFallback(message) || (message.origin === 'model' && !readableDialogueMessage(s, messageId))) return false
  return visible(() => s.projectedMessage(messageId)) !== undefined
}

function memoryValue(s: ChatService, value: AssistantMemory, full = false) {
  const observedVersion = value.source.kind === 'task' ? s.c.task(value.source.id!).version :
    value.source.kind === 'conversation' ? s.conversation(value.source.id!, false).version : value.source.kind === 'message' ? 1 : null
  return { id: value.id, version: value.version, type: value.type, topic: value.topic, summary: full ? value.summary : clip(value.summary), detail: full ? value.detail : clip(value.detail), payload: value.payload, updatedAt: value.updatedAt, source: { ...value.source, observedVersion } }
}

function memoryCurrent(s: ChatService, value: AssistantMemory) {
  return value.status === 'confirmed' && value.scope === 'personal' && !value.conflict && preferenceSourceCurrent(s, value) &&
    (value.source.kind !== 'message' || !!value.source.id && messageCurrent(s, value.source.id))
}

function memory(s: ChatService, id: string, full = false) {
  const value = visible(() => AssistantMemory.parse((handleAssistantMemory(s, 'assistantMemory', { params: { id }, query: {}, headers: {}, body: null }) as { data: unknown }).data))
  if (!value || !memoryCurrent(s, value)) return undefined
  if (value.type === 'preference' && !listPersonalPreferences(s, 'confirmed').some(preference => preference.id === id)) return undefined
  return memoryValue(s, value, full)
}

function ownerTextScore(text: string, terms: readonly string[]) {
  const normalized = text.normalize('NFKC').toLowerCase()
  return terms.reduce((score, term) => score + (normalized.includes(term) ? term.length > 2 ? 3 : 1 : 0), 0)
}

const normalizedMemoryText = (text: string) => text.normalize('NFKC').toLowerCase()
function subjectPositions(normalizedQuery: string, subject: string) {
  const normalized = normalizedMemoryText(subject)
  if (!normalized) return []
  const exact = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const before = /^[a-z0-9_-]/u.test(normalized) ? '(?<![a-z0-9_-])' : ''
  const after = /[a-z0-9_-]$/u.test(normalized) ? '(?![a-z0-9_-])' : ''
  return [...normalizedQuery.matchAll(new RegExp(`${before}${exact}${after}`, 'gu'))].map(match => ({ start: match.index, end: match.index + normalized.length }))
}

function exactRelationshipCandidates<T extends { subject: string | null }>(records: T[], query: string) {
  const normalized = normalizedMemoryText(query)
  const mentions = records.flatMap(record => subjectPositions(normalized, record.subject ?? '').map(span => ({record,...span})))
    .sort((left, right) => left.start - right.start || right.end - left.end)
  // A name contained in a longer one is a separate match only if mentioned separately.
  const matches = new Set<T>()
  let widestStart = -1, widestEnd = -1
  for (const {record, start, end} of mentions) {
    if (end > widestEnd) { widestStart = start; widestEnd = end }
    if (start === widestStart && end === widestEnd) matches.add(record)
  }
  return records.filter(record => matches.has(record))
}

export function relationshipRecallRequest(text: string, scope: RelationshipReadScope, suggestedQuery?: string) {
  // The exact record must be named in the current request. An inferred query
  // is useful for semantic candidates, but cannot turn into a literal match.
  const query = text.trim().slice(0, 200)
  return { kind: 'search_memories' as const, memoryScope: scope, exact: { query, exact: true as const },
    semantic: { query: suggestedQuery?.trim().slice(0, 200) || query } }
}

export type RelationshipReadRecord = NonNullable<ReturnType<typeof readRelationshipMemory>>

export function relationshipRecallLabels(s: ChatService, assistantId: string, text: string) {
  return exactRelationshipCandidates(relationshipMemoryReadIndex(s, assistantId, false), text.slice(0, 2000)).slice(0, 8).flatMap(({id}) => {
    const record = readRelationshipMemory(s, assistantId, id, false)
    return record ? [{ subject: record.subject, kind: record.kind, status: record.status }] : []
  })
}

function memories(s: ChatService, assistantId: string, request: z.infer<typeof memoryRead>): ReadData {
  const { query, ids, offset = 0, memoryScope: scope, exact } = request
  type Candidate = { id: string; updatedAt: string; score: number; preference?: AssistantMemory; relationship?: true; longTerm?: true }
  const terms = contextTerms(query)
  const score = (topic: string, body: string) => 2 * ownerTextScore(topic, terms) + ownerTextScore(body, terms)
  const relationshipOnly = scope === 'open_thread' || scope === 'relationship' && exact
  let candidates: Candidate[]
  if (ids) candidates = [...new Set(ids)].map(id => ({ id, updatedAt: '', score: 0 }))
  else {
    const prefs = relationshipOnly ? [] : listPersonalPreferences(s, 'confirmed').map(assistantPreferenceView)
    candidates = prefs.map(preference => ({ id: preference.id, updatedAt: preference.updatedAt, preference,
      score: terms.length ? score(preference.topic, [preference.summary, preference.detail, JSON.stringify(preference.payload)].join(' ')) : 0 }))
    for (const note of relationshipOnly ? [] : confirmedOwnerMemoryIndex(s, terms.length > 0)) {
      candidates.push({ id: String(note.id), updatedAt: String(note.updated_at),
        score: terms.length ? score(String(note.topic), [note.summary, note.detail, note.payload_json].join(' ')) : 0 })
    }
    for (const memory of relationshipOnly ? [] : searchLongMemoryIndex(s, assistantId, query)) {
      candidates.push({ id: memory.id, updatedAt: memory.updated_at, score: score(memory.title, memory.text), longTerm: true })
    }
    const relationship = scope ? relationshipMemoryReadIndex(s, assistantId, scope === 'open_thread') : []
    for (const record of exact ? exactRelationshipCandidates(relationship, query) : relationship) {
      candidates.push({ id: record.id, updatedAt: record.updated_at, relationship: true,
        score: terms.length ? score(record.subject ?? '', record.text ?? '') : 0 })
    }
    candidates.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    if (query && !exact) {
      const lexical = candidates.filter(candidate => candidate.score > 0).sort((a,b) => b.score - a.score)
      const broad = spreadByRecency(candidates.filter(candidate => candidate.score === 0))
      candidates = interleaveCandidates(lexical, broad, 2)
    }
  }
  let unavailable = false
  const { records, sources, nextOffset } = candidatePage<RelationshipReadRecord | ReturnType<typeof compactMemory> | NonNullable<ReturnType<typeof confirmedLongMemory>>>(candidates.length, offset, index => {
    const {id, preference, relationship, longTerm} = candidates[index]!
    if (relationship || scope && ids) {
      const record = readRelationshipMemory(s, assistantId, id, scope === 'open_thread')
      if (record && (!exact || subjectPositions(normalizedMemoryText(query), record.subject).length))
        return { record, source: { ...source('relationship_memory', record), fingerprint: hash(JSON.stringify(record)) } }
      if (relationship || relationshipOnly) { unavailable = true; return undefined }
    }
    if (!relationshipOnly && (longTerm || ids)) {
      const record = confirmedLongMemory(s, assistantId, id)
      if (record) return { record, source: { ...source('long_memory', record), fingerprint: hash(JSON.stringify(record)) } }
      if (longTerm) { unavailable = true; return undefined }
    }
    const value = preference ? (memoryCurrent(s, preference) ? memoryValue(s, preference, true) : undefined) : memory(s, id, true)
    if (!value) { unavailable = true; return undefined }
    return { record: compactMemory(value), source: { ...source('memory', value), projection: 'memory_full_v2', fingerprint: hash(JSON.stringify(value)) } }
  })
  return { data: { state: 'available', records, limited: nextOffset !== null || records.some(record => 'detailOmitted' in record) || !!ids && unavailable,
    ...(!exact && (query || ids) ? { selection: 'semantic_candidates' } : {}), offset, nextOffset }, sources }
}

function topicCurrent(s: ChatService, assistantId: string, id: string) {
  const topic = s.db.prepare('SELECT id,version,title,summary,state,last_active_at,body_json FROM assistant_topics WHERE owner_id=? AND assistant_id=? AND id=?')
    .get(s.c.actor.id, assistantId, id)
  if (!topic || !topicRelationshipSourcesCurrent(s, id)) return undefined
  // A title or summary can contain an assertion copied from an entry; do not
  // expose it when that entry loses source authority, even if the UI can show a partial topic.
  const entries = topicEntries(s.db, id).filter(entry => entry.status !== 'revoked')
  if (!entries.every(topicEntryVisibility(s).entry) || entries.some(entry => entry.source_kind === 'message' && !messageCurrent(s, entry.source_id!))) return undefined
  const refs = s.db.prepare('SELECT message_id FROM assistant_topic_memory_sources WHERE topic_id=?').all(id)
  if (!refs.every(ref => messageCurrent(s, String(ref.message_id)))) return undefined
  const authorityVersions: OwnerReadSource[] = []
  const taskRef = (id: string) => visible(() => s.c.task(id))
  const materialRef = (id: string) => visible(() => new ResearchLibraryService(s.db, s.c.actor).file(id))
  for (const entry of entries) {
    if (entry.source_kind === 'task' || entry.source_kind === 'material') {
      if (!entry.source_id) return undefined
      const ref = entry.source_kind === 'task' ? taskRef(entry.source_id) : materialRef(entry.source_id)
      if (!ref) return undefined
      authorityVersions.push(source(entry.source_kind, { id: entry.source_id, version: Number(ref.version) }))
    }
  }
  // The legacy note schema stores untyped IDs. Fail closed when a reference
  // cannot be resolved through a current source authority.
  for (const ref of legacyTopicNotes(String(topic.body_json)).flatMap(note => note.sourceRefs)) {
    if (s.db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(ref)) {
      if (!messageCurrent(s, ref)) return undefined
    } else {
      const task = taskRef(ref), material = task ? undefined : materialRef(ref)
      if (!task && !material) return undefined
      authorityVersions.push(source(task ? 'task' : 'material', { id: ref, version: Number(task?.version ?? material?.version) }))
    }
  }
  return { id, version: Number(topic.version), title: String(topic.title), summary: String(topic.summary), state: String(topic.state), lastActiveAt: String(topic.last_active_at), authorityVersions }
}

function topics(s: ChatService, assistantId: string, query: string): ReadData {
  const rows = s.db.prepare(`SELECT id FROM assistant_topics WHERE owner_id=? AND assistant_id=?
    AND (?='' OR EXISTS(SELECT 1 FROM json_each(?) term WHERE instr(lower(title||' '||summary),term.value)>0
      OR EXISTS(SELECT 1 FROM assistant_topic_entries entry WHERE entry.topic_id=assistant_topics.id AND entry.status<>'revoked'
        AND instr(lower(entry.text||' '||COALESCE(entry.resolution_reason,'')),term.value)>0)))
    ORDER BY last_active_at DESC,id DESC LIMIT ?`).all(s.c.actor.id, assistantId, query, queryTerms(query), scanLimit + 1)
  const recent = query ? s.db.prepare(`SELECT id FROM assistant_topics WHERE owner_id=? AND assistant_id=? ORDER BY last_active_at DESC,id DESC LIMIT ?`).all(s.c.actor.id, assistantId, scanLimit + 1) : []
  const ids = new Set([...rows.slice(0, scanLimit), ...recent.slice(0, scanLimit)].map(row => String(row.id)))
  const records = [...ids].flatMap(id => {
    const value = topicCurrent(s, assistantId, id)
    return value ? [{ value, source: source('topic', value) }] : []
  })
  return ranked(records, query, rows.length > scanLimit || recent.length > scanLimit, true)
}

function topic(s: ChatService, assistantId: string, id: string): ReadData {
  const index = topicCurrent(s, assistantId, id)
  if (!index) return unavailable()
  const { data } = handleAssistantTopic(s, 'assistantTopic', { params: { id }, query: { view: 'decisions' }, headers: {}, body: null }) as { data: z.infer<typeof AssistantTopicWithEntries> }
  const historical = data.entries.filter(entry => entry.section === 'decision' && entry.status === 'resolved').slice(-5).reverse()
  const selected = [...data.entries.filter(entry => entry.status === 'active').slice(0, 7), ...historical]
  const entries = fitRecords([...new Set([...selected, ...data.entries])], 4000, 12)
  return one({ ...index, context: data.context, entries, limited: entries.length < data.entries.length }, source('topic', index))
}

function history(s: ChatService, turn: AgentTurn, input: TurnInput, query: string, offset = 0): ReadData {
  const terms = contextTerms(query).slice(0, 24)
  const window = 24, bands = 8, lexicalLimit = 192
  const archive = `FROM chat_messages m WHERE conversation_id=? AND sequence<? AND json_extract(document,'$.origin')='human'
    AND json_extract(document,'$.senderContactId')=? AND json_extract(document,'$.text')<>''
    AND id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)`
  const args = [turn.conversationId, input.inputSequence, s.human().id, JSON.stringify(input.continuous?.messageIds ?? [turn.inputMessageId])] as const
  // Rank on full stored text. Only the chosen candidates pass through the
  // dialogue authority and excerpt projection, with a fixed per-read ceiling.
  const relevance = terms.map(term => `CASE WHEN instr(lower(json_extract(document,'$.text')),?)>0 THEN ${term.length > 2 ? 3 : 1} ELSE 0 END`).join('+')
  const hits = terms.length ? s.db.prepare(`SELECT id,(${relevance}) relevance ${archive} AND relevance>0
    ORDER BY relevance DESC,sequence DESC LIMIT ?`).all(...terms, ...args, lexicalLimit) : []
  const samples = s.db.prepare(`WITH timeline AS (SELECT id,sequence,ntile(?) OVER (ORDER BY sequence DESC) band,count(*) OVER () total ${archive}),
    samples AS (SELECT id,band,total,row_number() OVER (PARTITION BY band ORDER BY CASE WHEN band=? THEN -sequence ELSE sequence END DESC) position FROM timeline)
    SELECT id,band,total,position FROM samples WHERE position<=? ORDER BY band,position`).all(bands, ...args, bands, window)
  const count = Number(samples[0]?.total ?? 0)
  const hitIds = new Set(hits.map(hit => String(hit.id)))
  const windows: string[][] = Array.from({ length: bands }, () => [])
  for (const row of samples) windows[Number(row.band) - 1]!.push(String(row.id))
  const distributed = spreadByRecency(windows.filter(group => group.length))
  const broad = new Set<string>()
  for (let index = 0; index < window; index++) {
    for (const records of distributed) {
      const id = records[index]
      if (id && !hitIds.has(id)) broad.add(id)
    }
  }
  const candidates = interleaveCandidates([...hitIds], [...broad], 2)
  const { records, sources, nextOffset } = candidatePage(candidates.length, offset, index => {
    const message = historyMessage(s, turn, input, candidates[index]!)
    if (!message) return undefined
    return { record: historyExcerpt(message, terms), source: { ...source('message', { id: message.id, version: 1 }),
      projection: 'history_full_v2', fingerprint: hash(JSON.stringify(message)) } }
  })
  return { data: { state: 'available', records, limited: count > candidates.length || nextOffset !== null || records.some(record => 'partial' in record),
    ...(query ? { selection: 'semantic_candidates' } : {}), offset, nextOffset,
    ...(count > candidates.length ? { limitation: 'Candidate window is bounded. Refine the query to search another part of the conversation.' } : {}) }, sources }
}

function historyMessage(s: ChatService, turn: AgentTurn, input: TurnInput, id: string) {
  if ((input.continuous?.messageIds ?? [turn.inputMessageId]).includes(id)) return undefined
  if (!messageCurrent(s, id)) return undefined
  if (!readableDialogueMessage(s, id)) return undefined
  const message = s.projectedMessage(id)
  if (message.conversationId !== turn.conversationId || message.sequence >= input.inputSequence || message.origin !== 'human' || message.senderContactId !== s.human().id || !message.text) return undefined
  return { id, sequence: message.sequence, createdAt: message.createdAt, text: message.text }
}

function historyExcerpt(message: NonNullable<ReturnType<typeof historyMessage>>, terms: string[]) {
  const { text } = message
  const limit = 900
  if (text.length <= limit) return message
  const lower = text.toLowerCase()
  let start = 0, best = 0
  for (const term of terms) {
    for (const hit of new Set([lower.indexOf(term), lower.lastIndexOf(term)])) {
      if (hit < 0) continue
      const candidate = Math.min(text.length - limit, Math.max(0, hit - 120))
      const score = ownerTextScore(text.slice(candidate, candidate + limit), terms)
      if (score > best) { start = candidate; best = score }
    }
  }
  const excerpt = (from: number, to: number) => {
    if (from > 0 && /[\uDC00-\uDFFF]/.test(text[from]!)) from--
    if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1]!)) to--
    return { text: text.slice(from, to), start: from, end: to }
  }
  const primary = excerpt(start, start + limit)
  const additionalExcerpt = text.length - primary.end >= 260 ? excerpt(text.length - 260, text.length) :
    primary.start >= 260 ? excerpt(0, 260) : undefined
  return { ...message, ...primary, characterCount: text.length, partial: true, ...(additionalExcerpt ? { additionalExcerpt } : {}) }
}

function librarySearch(s: ChatService, turn: AgentTurn, query: string, offset = 0): ReadData {
  const library = new ResearchLibraryService(s.db, s.c.actor)
  const { bindingVersion, excerpts, candidateCount, scanOmitted } = library.semanticAgentCandidates(turn.agentContactId, query, offset, itemLimit)
  const records = fitRecords(excerpts, resultBytes, itemLimit)
  const nextOffset = records.length && offset + records.length < candidateCount ? offset + records.length : null
  return {
    data: { state: 'available', records, selection: 'semantic_candidates', limited: true,
      limitation: 'Bounded extracted passages only. Cite the actual filename and page when relying on a passage. Original-only assets and whole documents have not been read.',
      offset, nextOffset, ...(scanOmitted ? { candidateWindowLimited: true } : {}) },
    sources: records.map(record => {
      const { citation } = record
      return { kind: 'library_excerpt', id: `${citation.sourceId}:${citation.pageNumber}:${citation.start}:${citation.end}`, version: citation.version, citation, bindingVersion, fingerprint: hash(JSON.stringify(record)) }
    }),
  }
}

function personalTask(s: ChatService, id: string, detail = false, search = false) {
  const task = visible(() => personalWork(s, id))
  if (!task) return undefined
  if (task.sourceMessageId && !messageCurrent(s, task.sourceMessageId)) return undefined
  const common = { id, scope: 'personal', title: task.title, status: task.status, version: task.version, summaryOnly: task.summaryOnly, updatedAt: task.updatedAt }
  const value = detail && !task.summaryOnly ? { ...common, goal: clip(task.goal), notes: clip(task.notes), dueDate: task.dueDate, personalTodo: task.personalTodo, owner: task.owner.displayName } : common
  return search ? { ...value, myTask: !task.summaryOnly || task.allowedActions.includes('accept'), myActions: task.allowedActions } : value
}

const personalTaskStatus = {
  proposed: '草稿，等待确认', ready: '已确认，未完成，等待执行', running: '正在执行，未完成',
  blocked: '未完成，当前受阻', awaiting_review: '已提交，等待验收', completed: '已完成', cancelled: '已取消',
}
const teamTaskStatus = {
  unassigned: '尚未分配', awaiting_acceptance: '等待负责人接受', ready: '已分配，未完成，等待开始',
  in_progress: '正在执行，未完成', blocked: '未完成，当前受阻', in_review: '已提交，等待评审',
  changes_requested: '未完成，等待修改', completed: '已完成', cancelled: '已取消',
}

export function teamTaskStatusMeaning(status: TaskStatus, claimable = false) {
  return claimable && (status === 'awaiting_acceptance' || status === 'unassigned') ? '开放认领，尚未分配' : teamTaskStatus[status]
}

function taskStatusMeaning(record: object) {
  if (!('scope' in record) || !('status' in record)) return record
  if (record.scope === 'personal') {
    const status = record.status as keyof typeof personalTaskStatus
    const activeTodo = 'personalTodo' in record && record.personalTodo === true && status === 'ready'
    return { ...record, statusMeaning: activeTodo ? '本人未完成的待办，等待执行，仍在待执行清单中。' : personalTaskStatus[status], ...(activeTodo ? { pendingExecution: true } : {}) }
  }
  const waiting = 'dependenciesReady' in record && record.dependenciesReady === false && record.status === 'ready'
  return record.scope === 'lab' ? { ...record, statusMeaning: waiting ? '已分配，前置事项尚未满足' : teamTaskStatusMeaning(record.status as TaskStatus) } : record
}

function labTask(s: ChatService, id: string, detail = false, search = false, mine?: boolean, includeReadiness = false) {
  const access = visible(() => s.c.access(id))
  if (!access) return undefined
  if (access === 'summary') {
    const task = s.c.summary(id)
    const value = { id, scope: 'lab', title: task.title, status: task.visibleStatus, version: task.version, summaryOnly: true, ...(detail ? { summary: clip(task.summary), deliverable: clip(task.deliverable), acceptanceCriteria: clip(task.acceptanceCriteria), schedule: task.schedule } : {}) }
    return search ? { ...value, myTask: (mine ?? mineLabTask(s, id)) && task.allowedActions.length > 0, myActions: task.allowedActions } : value
  }
  const task = s.c.task(id)
  const common = { id, scope: 'lab', title: task.title, status: task.status, version: task.version, summaryOnly: false, updatedAt: task.updatedAt }
  const value = detail ? { ...common, planId: task.planId, planVersion: task.planVersion, goal: clip(task.goal), acceptanceCriteria: clip(task.acceptanceCriteria), schedule: task.schedule, blocker: task.blocker, leadId: task.leadId } : common
  return search ? { ...value, myTask: mine ?? mineLabTask(s, id), myActions: s.c.actions(task).allowedActions,
    ...(includeReadiness && task.dependencies.length ? { dependenciesReady: s.c.coordination.dependenciesReady(task) } : {}) } : value
}

function mineLabTask(s: ChatService, id: string) {
  const mine = s.c.visible('mine')
  return !!s.db.prepare(`SELECT t.id ${mine.sql} AND t.id=?`).get(...mine.values, id)
}

function readTask(s: ChatService, id: string, scope: 'personal' | 'lab', withActions = true, includeReadiness = withActions): ReadData {
  const value = scope === 'personal' ? personalTask(s, id, true, withActions) : labTask(s, id, true, withActions, undefined, includeReadiness)
  if (!value) return unavailable()
  const ref = source(scope === 'personal' ? 'personal_task' : 'lab_task', value)
  if (withActions) ref.projection = 'dependenciesReady' in value ? 'task_search_v3' : 'task_search_v2'
  return one(value, ref)
}

const quadrantOrder = ['urgent_important', 'important_not_urgent', 'urgent_not_important', 'neither']
const statusQueries = new Map([
  ['待执行',['ready']], ['待验收',['awaiting_review','in_review']], ['待评审',['in_review']],
  ['已完成',['completed']], ['已取消',['cancelled']], ['进行中',['running','in_progress']],
  ['受阻',['blocked']], ['未完成',['proposed','ready','running','blocked','awaiting_review','unassigned','awaiting_acceptance','in_progress','in_review','changes_requested']],
])
export function isOwnerTaskStatusQuery(query:string) {
  return statusQueries.has(query)
}

const searchableTaskName = (query:string, fields:readonly unknown[]) => {
  const normalized = query.normalize('NFKC').toLocaleLowerCase()
  const text = fields.filter((field):field is string=>typeof field==='string').join(' ')
  return text.normalize('NFKC').toLocaleLowerCase().includes(normalized) || relatedScore(text,query)>0
}

type TaskPage = {
  state: 'available'; records: object[]; totalCount: number; returnedCount: number; offset: number; nextOffset: number | null; limited: boolean;
  exactMatchCount?: number; approximateMatchCount?: number; scope?: string; statusQuery?: string
}

const workActions = new Set(['accept', 'activate', 'claim', 'complete', 'decide', 'run', 'start', 'submit'])
function actionableTask(task: object, actions: readonly string[]) {
  const status = 'status' in task ? task.status : null
  if (status === 'awaiting_review' || status === 'in_review') return actions.includes('review')
  if ('dependenciesReady' in task && task.dependenciesReady === false) return false
  return actions.some(action => workActions.has(action))
}

function rankTasks(s: ChatService, records: RecordRead[], query: string, offset: number, participation?: OwnerTaskParticipation): ReadData & { data: TaskPage } {
  const normalized = query.normalize('NFKC').toLocaleLowerCase()
  const statuses = statusQueries.get(normalized)
  const hasCurrentTasks = records.some(({value}) => 'myTask' in value && value.myTask === true && 'status' in value && !['completed','cancelled'].includes(String(value.status)))
  const priorities = new Map((hasCurrentTasks && records.length ? priorityReview(s) : []).map(priority => [priority.cardId, priority]))
  const scored = records.map(record => {
    const value = record.value
    const current = 'status' in value && !['completed', 'cancelled'].includes(String(value.status))
    const mine = 'myTask' in value && value.myTask === true
    const fields = value as {title?: string; goal?: string; summary?: string}
    const named = !!query && [fields.title,fields.goal,fields.summary].some(text => text?.normalize('NFKC').toLocaleLowerCase().includes(normalized))
    const priority = priorities.get(workbenchCardId(`${record.source.kind === 'personal_task' ? 'work' : 'research'}:${record.source.id}`))
    const actions = 'myActions' in value && Array.isArray(value.myActions) ? value.myActions : []
    const waitingOnMe = actions.some(action => ['review', 'accept', 'decide', 'claim', 'activate'].includes(action))
    const matchesStatus = 'status' in value && statuses?.includes(String(value.status))
    return { record, mine, current, actionable: mine && actionableTask(value, actions),
      exact: statuses ? !!matchesStatus : named, score: relatedScore([fields.title,fields.goal,fields.summary].join(' '), query),
      quadrant: priority?.quadrant ?? null, dueDate: priority?.dueDate ?? null, deadlineAt: priority?.deadlineAt ?? null, waitingOnMe }
  })
  // Empty queries are the protocol's broad current-task inventory. Named and
  // status searches remain lexical, including completed and cancelled history.
  // A failed named search must not silently substitute unrelated current tasks.
  const quadrantRank = (quadrant: string | null) => quadrant === null ? quadrantOrder.length : quadrantOrder.indexOf(quadrant)
  const eligible = participation === 'actionable' ? scored.filter(item => item.actionable) :
    participation === 'mine' ? scored.filter(item => item.mine) : scored
  const ordered = query && !statuses ? eligible.filter(item => item.score > 0 || item.exact)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || Number(b.mine) - Number(a.mine)) :
    eligible.filter(item => item.mine && (statuses ? item.exact : item.current)).sort((a, b) => quadrantRank(a.quadrant) - quadrantRank(b.quadrant) ||
      Number(b.waitingOnMe) - Number(a.waitingOnMe) || (a.deadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.deadlineAt ?? Number.MAX_SAFE_INTEGER))
  const projected = ordered.slice(offset, offset + itemLimit).map(item => {
    const priority = { quadrant: item.quadrant, priorityDueDate: item.dueDate }
    const metadata = query && !statuses ? { match: item.exact ? 'exact' : 'approximate', ...(item.mine && item.current ? priority : {}) } : priority
    const value = { ...item.record.value, ...metadata }
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') <= resultBytes) return value
    // A search page must always make progress. Large detail fields can be
    // recovered through the existing task/plan detail operations.
    const summary = item.record.value as {id:string; scope:string; title?:string; goal?:string; status:string; myTask?:boolean; myActions?:string[]; dependenciesReady?:boolean}
    return { id:summary.id, scope:summary.scope, title:summary.title ?? clip(summary.goal, 200), status:summary.status, myTask:summary.myTask, myActions:summary.myActions,
      dependenciesReady:summary.dependenciesReady, ...metadata, detailOmitted:true }
  })
  const page = fitRecords(projected, resultBytes, itemLimit)
  const selected = ordered.slice(offset, offset + page.length)
  const nextOffset = offset + page.length < ordered.length && page.length ? offset + page.length : null
  const exactMatchCount = ordered.filter(item => item.exact).length
  const personalCount = ordered.filter(item => item.record.source.kind === 'personal_task').length
  return {
    data: { state: 'available', records: page, totalCount: ordered.length, returnedCount: page.length,
      offset, nextOffset, limited: offset > 0 || offset + page.length < ordered.length,
      ...(statuses ? { scope: 'my_status_tasks', statusQuery: normalized } : query ? { exactMatchCount, approximateMatchCount: ordered.length - exactMatchCount } : { scope: 'my_current_tasks' }) },
    sources: selected.map(({record}) => ({ ...record.source, fingerprint: hash(JSON.stringify(record.value)) })),
    ...(!query || statuses ? { countsByScope: { personal: personalCount, lab: ordered.length - personalCount } } : {}),
  }
}

function tasks(s: ChatService, request: Extract<OwnerReadRequest, { kind: 'search_tasks' }>): ReadData {
  const { query, offset = 0, recall = false, scope, participation } = request
  const workScope = `FROM personal_work_tasks t LEFT JOIN personal_work_participants p ON p.task_id=t.id
    LEFT JOIN chat_contacts c ON c.id=p.contact_id WHERE (t.owner_id=? OR (c.kind='human' AND c.owner_id=?))`
  const statuses = statusQueries.get(query.normalize('NFKC').toLocaleLowerCase())
  const named = !!query && !statuses
  // Personal status is derived from the current execution and review records.
  // Use the persisted lifecycle only to exclude definitely unrelated rows.
  const workStatuses = statuses?.includes('completed') ? ['completed'] : statuses?.includes('cancelled') ? ['active','cancelled'] : ['active','proposed']
  const visiblePersonal = scope === 'lab' ? [] : named ? s.db.prepare(`SELECT DISTINCT t.id,t.status,json_extract(t.document,'$.title') title,
    CASE WHEN t.owner_id=? OR p.status='accepted' THEN json_extract(t.document,'$.goal') ELSE NULL END goal ${workScope}
    ORDER BY t.updated_at DESC,t.id DESC`).all(s.c.actor.id,s.c.actor.id,s.c.actor.id) :
    s.db.prepare(`SELECT DISTINCT t.id ${workScope} AND t.status IN (SELECT value FROM json_each(?))
    AND (t.owner_id=? OR p.status IN ('invited','accepted')) ORDER BY t.updated_at DESC,t.id DESC`).all(s.c.actor.id,s.c.actor.id,JSON.stringify(workStatuses),s.c.actor.id)
  const ids = named ? visiblePersonal.filter(row=>searchableTaskName(query,[row.title,row.goal])) : visiblePersonal
  const records: RecordRead[] = ids.flatMap(row => {
    const id = String(row.id)
    const value = personalTask(s, id, true, true)
    return value ? [{ value, source: { ...source('personal_task', value), projection: 'task_search_v2' } }] : []
  })
  const visibility = scope === 'personal' ? undefined : visible(() => s.c.visible('lab'))
  let visibleLabIds: string[] = []
  if (visibility) {
    const mine = s.c.visible('mine')
    const statusFilter = statuses ? 'AND t.status IN (SELECT value FROM json_each(?))' : "AND t.status NOT IN ('completed','cancelled')"
    const visibleLab = named ? s.db.prepare(`SELECT t.id,t.status,
      CASE WHEN acl.access='full' THEN json_extract(t.document,'$.title') ELSE json_extract(t.summary_document,'$.title') END title,
      CASE WHEN acl.access='full' THEN json_extract(t.document,'$.goal') ELSE json_extract(t.summary_document,'$.summary') END goal
      ${visibility.sql} ORDER BY t.created_at DESC,t.id DESC`).all(...visibility.values) :
      s.db.prepare(`SELECT t.id ${mine.sql} ${statusFilter} ORDER BY t.created_at DESC,t.id DESC`).all(...mine.values,...(statuses?[JSON.stringify(statuses)]:[]))
    if (recall && named) visibleLabIds = taskCandidateIds(visibleLab)
    const rows = named ? visibleLab.filter(row=>searchableTaskName(query,[row.title,row.goal])) : visibleLab
    const labIds = [...new Set(rows.map(row => String(row.id)))]
    const myLabIds = new Set(named && labIds.length ? s.db.prepare(`SELECT t.id ${mine.sql} AND t.id IN (SELECT value FROM json_each(?))`)
      .all(...mine.values,JSON.stringify(labIds)).map(row=>String(row.id)) : labIds)
    for (const id of labIds) {
      const value = labTask(s, id, true, true, myLabIds.has(id), true)
      if (value) records.push({ value, source: { ...source('lab_task', value), projection: 'dependenciesReady' in value ? 'task_search_v3' : 'task_search_v2' } })
    }
    const plans = named && !participation ? s.db.prepare("SELECT id,json_extract(document,'$.goal') goal FROM plans WHERE owner_id=? AND lab_id=? ORDER BY rowid DESC").all(s.c.actor.id, s.c.labId)
      .filter(row=>searchableTaskName(query,[row.goal])) : []
    for (const row of plans) {
      const plan = visible(() => s.c.plan(String(row.id)))
      if (plan) records.push({ value: { id: plan.id, scope: 'plan', goal: clip(plan.goal), status: plan.status, version: plan.version }, source: source('plan', plan) })
    }
  }
  const result = rankTasks(s, records, query, offset, participation)
  if (!recall || !named || result.data.exactMatchCount) return result
  const candidates = semanticTaskCandidates(s, taskCandidateIds(visiblePersonal), visibleLabIds, result.sources, offset, participation)
  return { data: { ...result.data, ...candidates.data }, sources: [...result.sources, ...candidates.sources] }
}

function taskCandidateIds(rows: readonly {id?:unknown; status?:unknown}[]) {
  const active: string[] = [], closed: string[] = []
  for (const {id,status} of rows) (status==='completed'||status==='cancelled'?closed:active).push(String(id))
  return [...new Set(interleaveCandidates(spreadByRecency(active), spreadByRecency(closed), 5))]
}

function semanticTaskCandidates(s: ChatService, personal: string[], lab: string[], matches: OwnerReadSource[], offset: number, participation?: OwnerTaskParticipation) {
  // Page over authorized IDs first and hydrate only a bounded number. Candidate
  // counts and cursors are separate from lexical matching counts.
  const matched = new Set(matches.map(ref=>`${ref.kind}:${ref.id}`))
  const ids = (ids:string[], kind:'personal_task'|'lab_task') => ids.map(id=>({id,kind}))
  const candidates = interleaveCandidates(ids(personal,'personal_task'), ids(lab,'lab_task'), 3)
  const page: RecordRead[] = []
  let next = offset
  for (const {id,kind} of candidates.slice(offset,offset+24)) {
    next++
    if (matched.has(`${kind}:${id}`)) continue
    const value = kind === 'personal_task' ? personalTask(s, id, true, true) : labTask(s, id, true, true, undefined, true)
    if (value && (!participation || 'myTask' in value && value.myTask && (participation !== 'actionable' ||
      'myActions' in value && Array.isArray(value.myActions) && actionableTask(value, value.myActions))))
      page.push({value,source:{...source(kind,value),projection:'dependenciesReady' in value ? 'task_candidate_v2' : 'task_candidate_v1'}})
    if (page.length===12) break
  }
  const priorities = new Map((page.length ? priorityReview(s) : []).map(priority=>[priority.cardId,priority]))
  const semanticCandidates = page.map(({value}) => {
    const record = value as { id: string; scope: string; title: string; status: string; goal?: string; summary?: string; myTask: boolean; myActions: string[]; personalTodo?: boolean; dependenciesReady?: boolean }
    const { id, scope, title, status, myTask, myActions, personalTodo, dependenciesReady } = record
    const priority = priorities.get(workbenchCardId(`${scope === 'personal' ? 'work' : 'research'}:${id}`))
    return { id, scope, title:clip(title,200), status, myTask, myActions, personalTodo, dependenciesReady, summary: clip(record.goal ?? record.summary, 160), quadrant: priority?.quadrant ?? null, priorityDueDate: priority?.dueDate ?? null }
  })
  const candidateNextOffset = next < candidates.length ? next : null
  return {
    data: { semanticCandidates, candidateNextOffset, candidateLimited: offset > 0 || candidateNextOffset !== null },
    sources: page.map(({value, source: ref}) => ({ ...ref, fingerprint: hash(JSON.stringify(value)) })),
  }
}

function plan(s: ChatService, id: string): ReadData {
  const plan = visible(() => s.c.plan(id))
  if (!plan) return unavailable()
  const items = fitRecords(plan.proposedItems.map(item => ({ id: item.id, title: item.title, goal: clip(item.goal, 200), deliverable: clip(item.deliverable, 200), acceptanceCriteria: clip(item.acceptanceCriteria, 200) })), 4000, 8)
  return one({ id, version: plan.version, goal: clip(plan.goal), outcome: clip(plan.outcome), status: plan.status, items, limited: items.length < plan.proposedItems.length }, source('plan', plan))
}

function chains(s: ChatService, query: string, scope?: 'personal' | 'lab'): ReadData {
  const rows = listTaskChains(s, { scope, limit: 100 }).filter(chain => chain.scope !== 'personal' || personalTask(s, chain.unitId))
  return ranked(rows.map(chain => ({ value: chain, source: source('task_chain', chain) })), query, rows.length === 100)
}

function chain(s: ChatService, id: string, beforeSeq?: number, scope?: 'personal' | 'lab'): ReadData {
  const chain = visible(() => readTaskChain(s, id, { limit: 12, beforeSeq }))
  if (!chain || scope && chain.scope !== scope) return unavailable()
  const { route, ...header } = chain
  if (chain.scope === 'personal' && !personalTask(s, chain.unitId)) return unavailable()
  const nodes = fitRecords(route.nodes, 3500, 20), nodeIds = new Set(nodes.map(node => node.id))
  const edges = route.edges.filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to)).slice(0, 20)
  const projected = route.points.map(point => ({ ...point, detail: clip(point.detail, 220), contentRefs: point.contentRefs?.filter(ref => ref.kind !== 'message' || messageCurrent(s, ref.id)).slice(0, 4) }))
  // Keep the newest fitting page; the returned cursor can retrieve older points.
  const points = fitRecords([...projected].reverse(), 3500, 12).reverse()
  const nextBeforeSeq = points.length < projected.length ? points[0]?.seq ?? route.nextBeforeSeq : route.nextBeforeSeq
  return one({ ...header, header: { ...header.header, goal: clip(header.header.goal) }, route: { nodes, edges, points, nextBeforeSeq }, limited: route.nodes.length > nodes.length || route.edges.length > edges.length || nextBeforeSeq !== null || route.points.some(point => (point.contentRefs?.length ?? 0) > 4), historyMayBeIncomplete: true }, source('task_chain', chain))
}

function personalDeliveryFilesCurrent(s: ChatService, result: NonNullable<ReturnType<typeof personalWork>['result']>) {
  const library = new ResearchLibraryService(s.db, s.c.actor)
  return result.sources.every(value => {
    const locator = /^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/.exec(value.locator)
    if (!locator) return false
    return visible(() => {
      library.file(locator[1]!)
      const row = s.db.prepare('SELECT document FROM research_file_versions WHERE file_id=? AND version=?').get(locator[1]!, Number(locator[2]))
      return !!row && JSON.parse(String(row.document)).sha256 === locator[3]
    }) === true
  })
}

function deliveries(s: ChatService, taskId: string, scope: 'personal' | 'lab'): ReadData {
  if (scope === 'personal') {
    const task = visible(() => personalWork(s, taskId))
    if (!task || task.summaryOnly || !personalTask(s, taskId)) return unavailable()
    const result = task.result
    if (result && (!result.deliverableId && (!result.messageId || !messageCurrent(s, result.messageId)) || !personalDeliveryFilesCurrent(s, result))) return unavailable()
    return one({ taskId, version: task.version, latestOnly: true, result: result && { messageId: result.messageId,
      ...(result.deliverableId?{deliverableId:result.deliverableId}:{}),summary: clip(result.summary, 1000), accepted: result.accepted, changesRequested: result.changesRequested, reviewComment: clip(result.reviewComment) } }, source('personal_task', task))
  }
  const task = visible(() => s.c.task(taskId))
  if (!task) return unavailable()
  const rows = s.db.prepare('SELECT id FROM deliverables WHERE task_id=? ORDER BY revision DESC LIMIT 7').all(taskId)
  const records = rows.slice(0, 6).map(row => s.c.deliverable(String(row.id)))
  const artifactSources: OwnerReadSource[] = []
  const results = records.map(delivery => {
    const permitted = delivery.artifactRefs.every(id => visible(() => {
      const { model } = s.c.coordination.artifact(id)
      const binding = s.db.prepare('SELECT artifact_version FROM deliverable_artifacts WHERE deliverable_id=? AND artifact_id=?').get(delivery.id, id)
      if (model.taskId !== task.id || binding?.artifact_version !== model.version) return false
      artifactSources.push(source('artifact', model))
      return true
    }) === true)
    return { id: delivery.id, version: delivery.version, revision: delivery.revision, submittedAt: delivery.submittedAt,
      summary: permitted ? clip(delivery.summary, 450) : null, sourceUnavailable: !permitted,
      review: delivery.review && { ...delivery.review, comment: permitted ? clip(delivery.review.comment, 350) : null } }
  })
  return one({ taskId, taskVersion: task.version, limited: rows.length > records.length, deliveries: results }, source('lab_task', task), ...records.map(delivery => source('deliverable', delivery)), ...artifactSources)
}

function labDirectory(s: ChatService, request: Extract<OwnerReadRequest, {kind:'read_lab_directory'}>): ReadData {
  const directory = assistantLabDirectory(s.db, s.c.labId, s.c.actor.id, request.view === 'capabilities' ? request.query : '')
  if (!directory) return unavailable()
  const { labId, labName, members } = directory
  const offset = request.offset ?? 0
  const records = fitRecords(members.slice(offset, offset + (request.view === 'roster' ? 40 : 12)).map(member => ({ displayName: member.displayName,
    ...(request.view === 'capabilities' ? { capabilityDescription: clip(member.capabilityDescription, 240), isRequester: member.id === s.c.actor.id } :
      { hasPublishedCapability: member.capabilityDescription !== null }) })), 3400, 40)
  return {
    data: { state: 'available', labId, labName, totalCount: members.length, offset,
      nextOffset: offset + records.length < members.length ? offset + records.length : null, records },
    sources: members.slice(offset,offset + records.length).map(member => source('lab_member', member)),
  }
}

function read(s: ChatService, turn: AgentTurn, input: TurnInput, request: OwnerReadRequest): ReadData {
  switch (request.kind) {
    case 'search_memories': return memories(s, turn.agentContactId, request)
    case 'read_lab_directory': return labDirectory(s, request)
    case 'search_topics': return topics(s, turn.agentContactId, request.query)
    case 'search_history': return history(s, turn, input, request.query, request.offset)
    case 'search_library': return librarySearch(s, turn, request.query, request.offset)
    case 'read_topic': return topic(s, turn.agentContactId, request.id)
    case 'search_tasks': return tasks(s, request)
    case 'read_task': return readTask(s, request.id, request.scope)
    case 'read_plan': return plan(s, request.id)
    case 'search_task_chains': return chains(s, request.query, request.scope)
    case 'read_task_chain': return chain(s, request.id, request.beforeSeq, request.scope)
    case 'read_deliveries': return deliveries(s, request.id, request.scope)
  }
}

export function executeOwnerRead(s: ChatService, turn: AgentTurn, input: TurnInput, value: OwnerReadRequest): OwnerReadResult {
  ownerScope(s, turn, input)
  const request = OwnerReadRequest.parse(value)
  const { data, sources, countsByScope } = read(s, turn, input, request)
  // Only identifiers, versions and a digest persist. The actual text is never
  // written to turn diagnostics or a second copy of the source records.
  const fingerprint = hash(JSON.stringify({ data, sources }))
  // Annotate the existing authoritative task projection without changing its
  // source fingerprints or invalidating earlier receipts for unchanged tasks.
  if (data && typeof data === 'object') {
    if (request.kind === 'search_tasks' && 'records' in data && Array.isArray(data.records))
      return { request, sources, data: { ...data, ...(countsByScope ? { countsByScope } : {}), records: data.records.map(taskStatusMeaning), ...('semanticCandidates' in data && Array.isArray(data.semanticCandidates) ? { semanticCandidates: data.semanticCandidates.map(taskStatusMeaning) } : {}) },
        fingerprint, taskPageVersion: 1, ...(countsByScope ? { scopeCountFingerprint: hash(JSON.stringify(countsByScope)) } : {}) }
    if (request.kind === 'read_task' && 'record' in data && data.record && typeof data.record === 'object')
      return { request, sources, data: { ...data, record: taskStatusMeaning(data.record) }, fingerprint }
  }
  return { request, sources, data, fingerprint }
}

/** The preceding completed read can identify the scope of an elliptical
 * follow-up. Do not reuse the answer or a stale source value across turns. */
export function ownerPreviousReadScope(s: ChatService, group: { id:string; kind:string; ownerMemberId:string|null }, turn: AgentTurn, input: TurnInput) {
  if (group.kind!=='personal'||group.ownerMemberId!==s.c.actor.id) return []
  const currentIds=input.continuous?.messageIds??[turn.inputMessageId]
  const current = s.projectedMessage(currentIds[0]!)
  const replies=s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(currentIds))
  const targets=replies.map(reply=>String(reply.reply_to_id))
  const previous = s.db.prepare(`SELECT t.id,t.request_json,m.id message_id FROM chat_turns t JOIN chat_messages m ON m.id=json_extract(t.document,'$.outputMessageId')
    WHERE t.owner_id=? AND t.conversation_id=? AND t.id<>? AND t.status='succeeded' AND m.sequence<?
    AND (?=0 OR m.id IN (SELECT value FROM json_each(?))) ORDER BY m.sequence DESC LIMIT 1`).get(s.c.actor.id,group.id,turn.id,current.sequence,targets.length,JSON.stringify(targets))
  if (!previous||isMessageRetracted(s,String(previous.message_id))) return []
  // A later owner message can switch subjects even if its turn did not succeed.
  const output=s.projectedMessage(String(previous.message_id))
  if(!targets.length&&output.sequence!==current.sequence-1) return []
  const earlier=visible(()=>s.turn(String(previous.id)))
  if(!earlier||earlier.agentContactId!==turn.agentContactId) return []
  const refs=JSON.parse(String(previous.request_json)) as TurnInput
  return (refs.ownerReadReceipts??[]).filter(receipt=>revalidateOwnerRead(s,earlier,refs,receipt)).map(receipt=>({
    kind:receipt.request.kind,...('query' in receipt.request?{query:receipt.request.query}:{}),
    ...(receipt.request.kind==='search_memories'&&receipt.request.memoryScope?{memoryScope:receipt.request.memoryScope}:{}),
    ...(receipt.request.kind === 'search_tasks' && receipt.request.scope ? { taskDomain: receipt.request.scope } : {}),
    ...(receipt.request.kind === 'search_tasks' && receipt.request.participation ? { taskParticipation: receipt.request.participation } : {}),
    ...(receipt.request.kind === 'read_lab_directory' ? { labDirectory: receipt.request.view, ids: [] } :
      { ids:receipt.sources.filter(source=>source.projection!=='task_candidate_v1'&&source.projection!=='task_candidate_v2').map(source=>source.id).slice(0,8) }),
  }))
}

function selectedSource(s: ChatService, turn: AgentTurn, input: TurnInput, ref: OwnerReadSource, request: OwnerReadRequest) {
  switch (ref.kind) {
    case 'memory': return memory(s, ref.id, ref.projection === 'memory_full_v2')
    case 'long_memory': return confirmedLongMemory(s, turn.agentContactId, ref.id)
    case 'relationship_memory': return readRelationshipMemory(s, turn.agentContactId, ref.id, request.kind === 'search_memories' && request.memoryScope === 'open_thread')
    case 'topic': return topicCurrent(s, turn.agentContactId, ref.id)
    case 'message': {
      const message = historyMessage(s, turn, input, ref.id)
      return !message || ref.projection === 'history_full_v2' ? message : { ...message, text: clip(message.text, 900) }
    }
    case 'library_excerpt': {
      const citation = ref.citation
      if (!citation || !ref.bindingVersion) return undefined
      return visible(() => {
        const library = new ResearchLibraryService(s.db, s.c.actor)
        library.validateSnapshot({ agentId: turn.agentContactId, bindingVersion: ref.bindingVersion!, collections: [{ id: citation.collectionId, version: citation.collectionVersion }], citations: [citation] })
        return library.excerpt(citation.sourceId, citation.version, citation.pageNumber, citation.start, citation.end)
      })
    }
    case 'personal_task': return personalTask(s, ref.id, true, ref.projection === 'task_search_v2' || ref.projection === 'task_candidate_v1')
    case 'lab_task': {
      const readiness = ref.projection === 'task_search_v3' || ref.projection === 'task_candidate_v2'
      return labTask(s, ref.id, true, readiness || ref.projection === 'task_search_v2' || ref.projection === 'task_candidate_v1', undefined, readiness)
    }
    case 'plan': {
      const record = visible(() => s.c.plan(ref.id))
      return record && { id: record.id, scope: 'plan', goal: clip(record.goal), status: record.status, version: record.version }
    }
    case 'task_chain': {
      const record = visible(() => readTaskChain(s, ref.id, { limit: 1 }))
      if (!record || record.scope === 'personal' && !personalTask(s, record.unitId)) return undefined
      if (request.kind === 'search_task_chains' && request.scope && record.scope !== request.scope) return undefined
      const { route: _, ...index } = record
      return index
    }
  }
}

// A derived personal result can indirectly project another answer. Guard the
// synchronous call stack so a cyclic legacy record cannot recurse indefinitely.
const validating = new Set<string>()
export function revalidateOwnerRead(s: ChatService, turn: AgentTurn, input: TurnInput, receipt: OwnerReadReceipt) {
  const key = `${s.c.actor.id}:${turn.id}`
  if (validating.has(key)) return false
  validating.add(key)
  try {
    ownerScope(s, turn, input)
    if (receipt.request.kind === 'search_tasks' && receipt.taskPageVersion === 1 && (turn.status !== 'succeeded' || receipt.sources.length === 0)) {
      const current = executeOwnerRead(s, turn, input, receipt.request)
      return current.fingerprint === receipt.fingerprint && JSON.stringify(current.sources) === JSON.stringify(receipt.sources) &&
        (!receipt.scopeCountFingerprint || current.scopeCountFingerprint === receipt.scopeCountFingerprint)
    }
    // In-flight aggregate answers need a fresh count and page. Once published,
    // the answer records a point-in-time count; verify its actual source records
    // without recalculating all later inventory changes. Source permissions
    // remain live during historical reads.
    if (receipt.request.kind.startsWith('search_') && receipt.sources.length && receipt.sources.every(ref => !!ref.fingerprint)) {
      return receipt.sources.every(ref => {
        const value = selectedSource(s, turn, input, ref, receipt.request)
        return value !== undefined && hash(JSON.stringify(value)) === ref.fingerprint
      })
    }
    // Preserve the original projection of old detail receipts.
    if (receipt.request.kind === 'read_task' && receipt.sources.length && receipt.sources[0]!.projection !== 'task_search_v3') {
      const { data, sources } = readTask(s, receipt.request.id, receipt.request.scope, !!receipt.sources[0]!.projection, false)
      return hash(JSON.stringify({ data, sources })) === receipt.fingerprint && JSON.stringify(sources) === JSON.stringify(receipt.sources)
    }
    const current = executeOwnerRead(s, turn, input, receipt.request)
    if (receipt.request.kind === 'search_tasks' && receipt.sources.length === 0 && current.sources.length === 0) {
      // Older empty search receipts used the original three-field projection.
      const data = current.data as { state: string; limited: boolean }
      return hash(JSON.stringify({ data: { state: data.state, records: [], limited: data.limited }, sources: [] })) === receipt.fingerprint
    }
    if (receipt.request.kind === 'search_memories' && receipt.request.offset===undefined && !receipt.request.ids && !receipt.sources.length && !current.sources.length) {
      // Earlier unpaged searches recorded only this projection. Preserve
      // their empty receipts when the same query still returns no records.
      const { offset: _offset, nextOffset: _nextOffset, ...legacy } = current.data as Record<string,unknown>
      if (hash(JSON.stringify({data:legacy,sources:[]}))===receipt.fingerprint) return true
    }
    if ((receipt.request.kind === 'search_history' || receipt.request.kind === 'search_library') && receipt.request.offset === undefined &&
        !receipt.sources.length && !current.sources.length) {
      const { offset: _offset, nextOffset, candidateWindowLimited, ...legacy } = current.data as Record<string,unknown>
      if (nextOffset === null && !candidateWindowLimited && hash(JSON.stringify({ data: legacy, sources: [] })) === receipt.fingerprint) return true
    }
    return current.fingerprint === receipt.fingerprint && JSON.stringify(current.sources) === JSON.stringify(receipt.sources)
  } catch (error) {
    if (error instanceof ApiError || error instanceof z.ZodError) return false
    throw error
  } finally {
    validating.delete(key)
  }
}
