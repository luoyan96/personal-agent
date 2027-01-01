import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  AssistantTopic,
  AssistantTopicBody,
  AssistantTopicIndex,
  AssistantTopicInput,
  AssistantTopicUpdate,
  AssistantTopicWithEntries,
  ChatMessage,
  TopicCuratorAction,
  TopicCuratorFailure,
  assistantTopicRoutes,
  type AssistantTopicCorrection,
  type AssistantTopicSources,
  type AssistantTopicInspection,
  type TopicCuratorJob,
  type AssistantTopic as AssistantTopicValue,
} from '@research-agent-platform/contracts'
import type { ActorFacts } from '@research-agent-platform/constitution'
import { ApiError, fail } from './errors.js'
import { assertAllowed } from './subjects.js'
import type { ChatService, ChatRequest } from './chat.js'
import { relationshipSourceSuppressed, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { assertTopicSectionLimits, displayIds, planTopicPatch, TopicVerbPatch } from './topic-patch.js'
import { topicCorrectionVersion, topicDeleted } from './topic-control-state.js'
import { ResearchLibraryService } from './research-library.js'
import { Collaboration } from './collaboration.js'
import { selectedLab } from './lab-access.js'
import { invalidatePersonalSourceMirrors, removeScopedMirror } from './scoped-memory-sources.js'
import {
  activeTopicBody, legacyTopicProjection, legacyTopicNotes, normalizeEntryText, planLegacyTopicEntries,
  saveTopicEntries, topicBodyBytes, topicBodyLimit, topicEntries, type StoredEntry,
} from './topic-store.js'

export const assistantTopicCommands = Object.keys(assistantTopicRoutes).filter(name => name !== 'assistantTopicInspection')

type Row = {
  id: string
  owner_id: string
  assistant_id: string
  title: string
  title_status: 'provisional' | 'final'
  summary: string
  context: string
  body_json: string
  state: 'active' | 'paused' | 'closed'
  origin: 'curator' | 'owner'
  version: number
  created_at: string
  updated_at: string
  last_active_at: string
}

/** Curator writes through this shape; it never carries a caller-chosen version. */
export type AssistantTopicPatch = {
  topicId: string
  baseVersion?: number
  title?: string
  summary?: string
  body?: TopicVerbPatch
}

const now = () => new Date().toISOString()
/** A title that differs only in spacing, case or punctuation is not a rename. */
const titleKey = (text: string) => normalizeEntryText(text).replace(/[\s\p{P}\p{S}]+/gu, '')
const sameTitle = (a: string, b: string) => titleKey(a) === titleKey(b)

const TopicSnapshot = AssistantTopicWithEntries.extend({ body: AssistantTopicBody })
type TopicSnapshot = z.infer<typeof TopicSnapshot>
const TopicRevision = z.union([TopicSnapshot, AssistantTopic])

export function agentOwner(s: ChatService, assistantId: string) {
  const contact = s.contact(assistantId)
  if (contact.identity.kind !== 'personal_agent' || contact.identity.ownerMemberId !== s.c.actor.id) fail('NOT_FOUND')
}

function row(s: ChatService, id: string): Row {
  const value = s.db.prepare('SELECT * FROM assistant_topics WHERE id=? AND owner_id=?').get(id, s.c.actor.id) as Row | undefined
  if (!value || topicDeleted(s, id)) fail('NOT_FOUND')
  agentOwner(s, value.assistant_id)
  return value
}

function entryView(s: ChatService, entry: StoredEntry) {
  const { id, section, text, status, resolution, position, decision_option, resolution_reason, resolution_message_id } = entry
  const message = resolution_reason && resolution_message_id && topicEntryVisibility(s).message(resolution_message_id)
    ? readable(() => s.projectedMessage(resolution_message_id)) : undefined
  return { id, section, text, status, resolution, position, ...(decision_option ? { decisionOption: decision_option } : {}),
    ...(message && resolution_reason ? { resolutionEvidence: { reason: resolution_reason, messageId: message.id, conversationId: message.conversationId } } : {}) }
}

function readable<T>(read: () => T): T | undefined {
  try { return read() } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'VERSION_CONFLICT', 'INVALID_STATE'].includes(error.code)) return undefined
    throw error
  }
}

const unavailableTopic = { title: '话题来源不可用', summary: '来源已撤回或无法读取' }

function readableTopicTask(s: ChatService, id: string) {
  const current = readable(() => s.c.task(id))
  if (current) return current
  const labId = selectedLab(s.db, s.c.actor.id, s.c.actor.labId)
  if (labId === s.c.labId) return undefined
  return readable(() => new Collaboration(s.db, { ...s.c.actor, teamLabId: labId }, s.c.blobRoot, s.c.execution).task(id))
}

export function topicEntryVisibility(s: ChatService) {
  const messages = new Map<string, boolean>()
  const message = (messageId: string) => {
    const cached = messages.get(messageId)
    if (cached !== undefined) return cached
    let readable = false
    if (!isMessageRetracted(s, messageId) && !relationshipSourceSuppressed(s, messageId)) {
      try {
        const projection = s.projectedMessage(messageId)
        const source = s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(messageId)
        const original = source && ChatMessage.parse(JSON.parse(String(source.document)))
        readable = !!original && original.resources.every(ref =>
          projection.resources.some(value => value.kind === ref.kind && value.ref.id === ref.ref.id) ||
          original.origin === 'human' && original.text === projection.text && ref.kind === 'task' && !!readableTopicTask(s, ref.ref.id))
      } catch { /* A missing or inaccessible chat source cannot support a visible entry. */ }
    }
    messages.set(messageId, readable)
    return readable
  }
  const entry = (value: StoredEntry) => {
    if (value.status === 'revoked') return false
    if (value.source_kind === 'message') return !!value.source_id && message(value.source_id)
    if (value.source_kind === 'task') return !!value.source_id && !!readableTopicTask(s, value.source_id)
    if (value.source_kind === 'material') return !!value.source_id && !!readable(() => new ResearchLibraryService(s.db, s.c.actor).file(value.source_id!))
    return true
  }
  return { message, entry }
}

export function curatorTopicEntries(s: ChatService, topicId: string) {
  const { entry } = topicEntryVisibility(s)
  // Keep the planner's ordinals stable when a source is withdrawn.
  return Array.from(displayIds(topicEntries(s.db, topicId))).filter(([, value]) => entry(value))
}

export function topicReplyEntriesCurrent(s: ChatService, ids: string[]) {
  const rows = s.db.prepare(`SELECT entry.* FROM json_each(?) id
    JOIN assistant_topic_entries entry ON entry.id=id.value
    JOIN assistant_topics topic ON topic.id=entry.topic_id AND topic.owner_id=?`)
    .all(JSON.stringify(ids), s.c.actor.id) as (StoredEntry & { topic_id: string })[]
  return rows.length === ids.length &&
    [...new Set(rows.map(row => row.topic_id))].every(id => topicRelationshipSourcesCurrent(s, id)) &&
    rows.every(topicEntryVisibility(s).entry)
}

export function readTopicSources(s: ChatService, id: string): AssistantTopicSources {
  const topic = row(s, id)
  const visibility = topicVisibility(s, id)
  const versions = new Map(s.db.prepare('SELECT id,version FROM assistant_topic_entries WHERE topic_id=?').all(id)
    .map(entry => [String(entry.id), Number(entry.version)]))
  const visible = new Set(snapshot(s, topic, visibility).entries.map(entry => entry.id))
  return { id, version: topic.version, entries: visibility.entries.filter(entry => visible.has(entry.id)).map(entry => {
    const message = entry.source_kind === 'message' && entry.source_id ? readable(() => s.projectedMessage(entry.source_id!)) : undefined
    const stored = message && s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(message.id)
    const original = stored && ChatMessage.parse(JSON.parse(String(stored.document)))
    const fields = new Set(original?.resources.filter(resource => resource.kind === 'task').map(resource => resource.ref.id))
    if (entry.source_kind === 'task' && entry.source_id) fields.add(entry.source_id)
    const tasks = Array.from(fields).flatMap(taskId => {
      const task = readableTopicTask(s, taskId)
      return task ? [{ id: task.id, version: task.version, title: task.title }] : []
    })
    const source: AssistantTopicSources['entries'][number]['source'] = message ? { kind: 'message', id: message.id, conversationId: message.conversationId, sequence: message.sequence }
      : entry.source_id && (entry.source_kind === 'task' || entry.source_kind === 'material') ? { kind: entry.source_kind, id: entry.source_id }
      : entry.source_kind === 'manual' ? { kind: 'manual' } : null
    return { entryId: entry.id, version: versions.get(entry.id)!, source, tasks }
  }) }
}

function topicVisibility(s: ChatService, id: string) {
  const current = topicRelationshipSourcesCurrent(s, id)
  const readable = topicEntryVisibility(s)
  const entries = current ? topicEntries(s.db, id) : []
  const hidden = new Map(entries.filter(entry => !readable.entry(entry)).map(entry => [entry.id, entry]))
  // Legacy note refs are untyped and can refer to objects other than messages.
  const chatMessage = s.db.prepare('SELECT 1 FROM chat_messages WHERE id=?')
  const notes = (values: AssistantTopicBody['notes']) => values.filter(note =>
    note.sourceRefs.every(ref => !chatMessage.get(ref) || readable.message(ref)))
  return { current, entries, hidden, notes, message: readable.message }
}

type TopicVisibility = ReturnType<typeof topicVisibility>

function snapshot(s: ChatService, value: Row, visibility?: TopicVisibility): TopicSnapshot {
  const unavailable = visibility?.current === false
  const rows = (visibility?.entries ?? topicEntries(s.db, value.id))
    .filter(entry => entry.status !== 'revoked' && !visibility?.hidden.has(entry.id))
  const legacyNotes = unavailable ? [] : legacyTopicNotes(value.body_json)
  const notes = visibility ? visibility.notes(legacyNotes) : legacyNotes
  const { context, ...topic } = topicEntryView(s, value, rows, !unavailable)
  const state = value.state
  return TopicSnapshot.parse({
    ...topic,
    context,
    body: legacyTopicProjection(context, rows, notes).body,
    allowedActions: [
      ...(!unavailable && state !== 'closed' ? ['edit'] : []),
      ...(state !== 'closed' ? ['close'] : []),
      ...(state !== 'active' ? ['resume'] : []),
    ],
  })
}

function topicEntryView(s: ChatService, value: Omit<Row, 'body_json'>, rows: StoredEntry[], current: boolean) {
  const active = rows.filter(entry => entry.status === 'active')
  const resolved = rows.filter(entry => entry.status === 'resolved')
  const room = Math.max(0, 100 - active.length)
  const visible = [...active, ...(room > 0 ? resolved.slice(-room) : [])]
    .sort((left, right) => left.section.localeCompare(right.section) || Number(left.position) - Number(right.position))
  return {
    id: value.id,
    assistantId: value.assistant_id,
    title: current ? value.title : unavailableTopic.title,
    titleStatus: value.title_status,
    summary: current ? value.summary : unavailableTopic.summary,
    context: current ? value.context : '',
    entries: visible.map(entry => entryView(s, entry)),
    state: value.state,
    origin: value.origin,
    version: value.version,
    lastActiveAt: value.last_active_at,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  }
}

function view(s: ChatService, value: TopicSnapshot | AssistantTopicValue, projection?: string) {
  if ('entries' in value) {
    const { body, context, entries, ...index } = value
    if (projection === 'decisions') return { ...index, context, entries }
    if (projection === 'entries') return { ...index, context, entries: entries.filter(entry => !entry.decisionOption)
      .map(({ decisionOption: _, resolutionEvidence: _evidence, ...entry }) => entry) }
    return { ...index, body }
  }
  if (!projection) return value
  const { body, ...index } = value
  const entries = planLegacyTopicEntries([], body).map((entry, position) =>
    entryView(s, { ...entry, id: `rev_${value.version}_${position + 1}` }))
  return { ...index, context: body.context, entries }
}

function visibleRevision(value: TopicSnapshot | AssistantTopicValue, visibility: TopicVisibility) {
  const entryKey = (section: StoredEntry['section'], text: string) => `${section}\0${normalizeEntryText(text)}`
  const historical = 'entries' in value ? value.entries : undefined
  const entries = historical?.filter(entry => entry.status !== 'revoked' && !visibility.hidden.has(entry.id)).map(entry => {
    if (!entry.resolutionEvidence || visibility.message(entry.resolutionEvidence.messageId)) return entry
    const { resolutionEvidence: _, ...visible } = entry
    return visible
  }) ?? []
  const readableKeys = new Set(entries.map(entry => `${entry.status}\0${entryKey(entry.section, entry.text)}`))
  const hiddenKeys = new Set(Array.from(visibility.hidden.values(), entry => entryKey(entry.section, entry.text)))
  const restricted = visibility.hidden.size > 0 || (historical && entries.length !== historical.length)
  const readable = (section: StoredEntry['section'], text: string, status = 'active') => {
    const key = entryKey(section, text)
    // Current snapshots carry stable ids. A capped body can include older decisions
    // outside its entry array, so only expose assertions we can match when restricted.
    // Earlier six-section snapshots can only be matched by their section and text.
    return historical ? !restricted || readableKeys.has(`${status}\0${key}`) : !hiddenKeys.has(key)
  }
  const body = {
    ...value.body,
    decisions: value.body.decisions.filter(entry => readable('decision', entry.text, entry.status === 'superseded' ? 'resolved' : 'active')),
    openQuestions: value.body.openQuestions.filter(text => readable('open_question', text)),
    next: value.body.next.filter(text => readable('next', text)),
    constraints: value.body.constraints.filter(text => readable('constraint', text)),
    notes: visibility.notes(value.body.notes),
  }
  return 'entries' in value ? { ...value, body, entries, allowedActions: [] } : { ...value, body, allowedActions: [] }
}

function indexView(s: ChatService, value: Row): unknown {
  const current = topicRelationshipSourcesCurrent(s, value.id)
  return AssistantTopicIndex.parse({
    id: value.id,
    assistantId: value.assistant_id,
    title: current ? value.title : unavailableTopic.title,
    titleStatus: value.title_status,
    summary: current ? value.summary : unavailableTopic.summary,
    state: value.state,
    origin: value.origin,
    version: value.version,
    lastActiveAt: value.last_active_at,
    updatedAt: value.updated_at,
  })
}

function revision(s: ChatService, value: TopicSnapshot) {
  s.db.prepare('INSERT INTO assistant_topic_revisions VALUES(?,?,?,?)').run(value.id, value.version, JSON.stringify({ ...value, allowedActions: [] }), value.updatedAt)
}

/** Counts sections with substantive changes; obsolete and superseded entries do not count. */
function changedSections(before: AssistantTopicBody, after: AssistantTopicBody) {
  const active = (values: { status: string }[]) => values.filter(value => value.status !== 'obsolete' && value.status !== 'superseded')
  let count = 0
  if (before.context !== after.context) count += 1
  if (JSON.stringify(active(before.decisions)) !== JSON.stringify(active(after.decisions))) count += 1
  if (JSON.stringify(active(before.notes)) !== JSON.stringify(active(after.notes))) count += 1
  if (JSON.stringify(before.openQuestions) !== JSON.stringify(after.openQuestions)) count += 1
  if (JSON.stringify(before.next) !== JSON.stringify(after.next)) count += 1
  if (JSON.stringify(before.constraints) !== JSON.stringify(after.constraints)) count += 1
  return count
}

const hasSubstance = (body: AssistantTopicBody) => body.decisions.some(decision => decision.status === 'confirmed') || body.constraints.length > 0

function nextTitleStatus(current: Row, title: string | undefined, body: AssistantTopicBody) {
  if (title !== undefined && title !== current.title) return 'provisional' as const
  return hasSubstance(body) ? 'final' as const : current.title_status
}

function assertBody(body: AssistantTopicBody) {
  if (topicBodyBytes(body) > topicBodyLimit) fail('PAYLOAD_TOO_LARGE')
}

function writeState(s: ChatService, value: Row, patch: { state: Row['state']; origin: Row['origin']; active?: boolean }, at = now()) {
  const next = {
    state: patch.state,
    origin: patch.origin,
    version: value.version + 1,
    updated_at: at,
    last_active_at: patch.active === false ? value.last_active_at : at,
  }
  s.db.prepare('UPDATE assistant_topics SET state=?,origin=?,version=?,updated_at=?,last_active_at=? WHERE id=? AND owner_id=? AND version=?')
    .run(next.state, next.origin, next.version, next.updated_at, next.last_active_at, value.id, s.c.actor.id, value.version)
  const updated = row(s, value.id)
  revision(s, snapshot(s, updated))
  return updated
}

export function createTopic(s: ChatService, input: AssistantTopicInput, origin: Row['origin'], subject: ActorFacts, titleStatus: Row['title_status'] = 'final') {
  assertAllowed('personal', 'memory', subject, 'write')
  agentOwner(s, input.assistantId)
  let body: AssistantTopicBody, entries: StoredEntry[]
  if ('body' in input) {
    body = input.body
    entries = planLegacyTopicEntries([], body)
  } else {
    const planned = planTopicPatch([], { context: input.context, add: input.add })
    entries = planned.entries
    body = activeTopicBody(planned.context ?? '', entries, [])
  }
  assertBody(body)
  const existing = s.db.prepare("SELECT id FROM assistant_topics WHERE owner_id=? AND assistant_id=? AND state='active'").get(s.c.actor.id, input.assistantId)
  if (existing) fail('INVALID_STATE')
  const id = randomUUID(), at = now()
  s.db.prepare('INSERT INTO assistant_topics(id,owner_id,assistant_id,title,title_status,summary,body_json,context,state,origin,version,created_at,updated_at,last_active_at) VALUES(?,?,?,?,?,?,?,?,\'active\',?,1,?,?,?)')
    .run(id, s.c.actor.id, input.assistantId, input.title, titleStatus, input.summary, JSON.stringify({ notes: body.notes }), body.context, origin, at, at, at)
  saveTopicEntries(s.db, id, entries, 1, at)
  const created = row(s, id)
  revision(s, snapshot(s, created))
  return created
}

/** Curator-only merge path. It records origin='curator' and never trusts a caller version. */
export function applyTopicPatch(s: ChatService, patch: AssistantTopicPatch, subject: ActorFacts) {
  assertAllowed('personal', 'memory', subject, 'write')
  const current = row(s, patch.topicId)
  if (current.state === 'closed') fail('INVALID_STATE')
  if (patch.baseVersion !== undefined && current.version !== patch.baseVersion) fail('VERSION_CONFLICT')
  const parsed = TopicVerbPatch.safeParse(patch.body ?? {})
  if (!parsed.success) fail('VALIDATION_ERROR')
  const targets = [...parsed.data.replace ?? [], ...parsed.data.retire ?? []]
  if (targets.length) {
    const visible = new Map(curatorTopicEntries(s, current.id))
    if (targets.some(({ id }) => !visible.has(id))) fail('VALIDATION_ERROR')
  }
  return applyVerbTopicPatch(s, current, patch, parsed.data, 'curator')
}

/** Preserve the existing legacy update semantics for duplicate items. */
function dedupe<T>(values: T[], text: (value: T) => string, merge: (first: T, last: T) => T = first => first) {
  const unique = new Map<string, T>()
  for (const value of values) {
    const key = normalizeEntryText(text(value))
    const previous = unique.get(key)
    unique.set(key, previous === undefined ? value : merge(previous, value))
  }
  return [...unique.values()]
}

function applyLegacyTopicUpdate(s: ChatService, current: Row, input: AssistantTopicUpdate, body: AssistantTopicBody) {
  const next = {
    context: body.context,
    decisions: dedupe(body.decisions, entry => entry.text, (first, last) => ({ ...first, status: last.status })),
    openQuestions: dedupe(body.openQuestions, text => text),
    next: dedupe(body.next, text => text),
    constraints: dedupe(body.constraints, text => text),
    notes: dedupe(body.notes, entry => entry.text, (first, last) => ({ ...last, text: first.text, sourceRefs: first.sourceRefs })),
  }
  assertBody(next)
  const existing = legacyTopicProjection(current.context, topicEntries(s.db, current.id), legacyTopicNotes(current.body_json))
  return writeContent(s, current, input, next, planLegacyTopicEntries(existing.entries, next), 'owner', JSON.stringify({ notes: next.notes }))
}

function applyVerbTopicPatch(s: ChatService, current: Row, patch: Pick<AssistantTopicPatch, 'title' | 'summary'>, verbs: TopicVerbPatch, origin: Row['origin']) {
  const entries = topicEntries(s.db, current.id)
  const notes = legacyTopicNotes(current.body_json)
  const planned = planTopicPatch(entries, verbs, origin === 'owner' ? 'stored' : 'display')
  const body = activeTopicBody(planned.context ?? current.context, planned.entries, notes)
  assertBody(body)
  const accept = origin === 'owner' || changedSections(activeTopicBody(current.context, entries, notes), body) >= 1
  const title = origin === 'curator' && patch.title && sameTitle(patch.title, current.title) ? undefined : patch.title
  return writeContent(s, current, accept ? { title, summary: patch.summary } : {}, body, planned.entries, origin)
}

/** The caller's transaction covers entry changes, the version check and the revision. */
function writeContent(s: ChatService, current: Row, patch: Pick<AssistantTopicPatch, 'title' | 'summary'>, body: AssistantTopicBody, entries: readonly StoredEntry[], origin: Row['origin'], notesJson: string | null = null) {
  const at = now(), version = current.version + 1
  saveTopicEntries(s.db, current.id, entries, version, at)
  const changed = s.db.prepare('UPDATE assistant_topics SET title=?,title_status=?,summary=?,context=?,body_json=COALESCE(?,body_json),origin=?,version=?,updated_at=?,last_active_at=? WHERE id=? AND owner_id=? AND version=?')
    .run(
      patch.title ?? current.title,
      nextTitleStatus(current, patch.title, body),
      patch.summary ?? current.summary,
      body.context, notesJson, origin, version, at, at, current.id, s.c.actor.id, current.version,
    )
  if (changed.changes !== 1) fail('VERSION_CONFLICT')
  const updated = row(s, current.id)
  revision(s, snapshot(s, updated))
  return updated
}

/** Curator switching topics pauses the old active one; closed topics are never injected. */
export function pauseActiveTopic(s: ChatService, assistantId: string, subject: ActorFacts, origin: Row['origin'] = 'curator') {
  assertAllowed('personal', 'memory', subject, 'write')
  agentOwner(s, assistantId)
  const current = s.db.prepare("SELECT * FROM assistant_topics WHERE owner_id=? AND assistant_id=? AND state='active'").get(s.c.actor.id, assistantId) as Row | undefined
  if (!current) return undefined
  return writeState(s, current, { state: 'paused', origin, active: false })
}

export function ensureActiveTopic(s: ChatService, assistantId: string, title: string, summary: string, subject: ActorFacts) {
  assertAllowed('personal', 'memory', subject, 'write')
  agentOwner(s, assistantId)
  const existing = s.db.prepare("SELECT * FROM assistant_topics WHERE owner_id=? AND assistant_id=? AND state='active'").get(s.c.actor.id, assistantId) as Row | undefined
  if (existing) return existing
  return createTopic(s, { assistantId, title, summary }, 'curator', subject)
}

export function resumeOwnedTopic(s: ChatService, id: string, expectedVersion: number, origin: 'curator' | 'owner' = 'owner') {
  const current = row(s, id)
  s.c.checkVersion(current.version, expectedVersion)
  if (current.state === 'active') return current
  pauseActiveTopic(s, current.assistant_id, origin === 'owner' ? { owner: true } : { agent: 'assistant' }, origin)
  return writeState(s, current, { state: 'active', origin })
}

export function correctTopic(s: ChatService, id: string, input: AssistantTopicCorrection) {
  const current = row(s, id)
  s.c.checkVersion(current.version, input.expectedVersion)
  const entries = topicEntries(s.db, id)
  const deleteTopic = input.action === 'delete_topic'
  if (!deleteTopic && !topicRelationshipSourcesCurrent(s, id)) fail('INVALID_STATE')
  const sourceIds = new Set<string>()
  const hideSource = (entry: StoredEntry) => {
    if (entry.source_kind === 'message' && entry.source_id) sourceIds.add(entry.source_id)
    if (entry.resolution_message_id) sourceIds.add(entry.resolution_message_id)
  }
  if (input.action === 'replace_entry' || input.action === 'delete_entry') {
    const entry = entries.find(entry => entry.id === input.entryId)
    if (!entry || !topicEntryVisibility(s).entry(entry)) fail('NOT_FOUND')
    hideSource(entry)
    if (input.action === 'replace_entry') {
      const section = input.section ?? entry.section
      if (entries.some(other => other.id !== entry.id && other.status === 'active' && other.section === section &&
        normalizeEntryText(other.text) === normalizeEntryText(input.text))) fail('VALIDATION_ERROR')
      if (section !== entry.section) {
        entry.position = 1 + entries.filter(other => other.section === section).reduce((max, other) => Math.max(max, other.position), -1)
        entry.section = section
        entry.decision_option = null
      }
      entry.text = input.text
      entry.status = entry.decision_option === 'rejected' ? 'resolved' : 'active'
      entry.resolution = entry.decision_option === 'rejected' ? 'obsolete' : null
      entry.resolution_reason = null
      entry.resolution_message_id = null
      entry.source_kind = 'manual'
      entry.source_id = null
    } else {
      entry.status = 'revoked'
      entry.text = '条目已移除'
      entry.resolution = null
      entry.resolution_reason = null
      entry.resolution_message_id = null
      entry.decision_option = null
      entry.source_kind = null
      entry.source_id = null
    }
  }
  if (deleteTopic) {
    for (const entry of entries) hideSource(entry)
    for (const source of s.db.prepare('SELECT message_id FROM assistant_topic_memory_sources WHERE topic_id=?').all(id)) sourceIds.add(String(source.message_id))
  }
  const redact = input.action === 'replace_entry' || input.action === 'delete_entry'
  const title = input.action === 'rename' ? input.title : redact ? '已纠正的话题' : undefined
  if (!deleteTopic) assertTopicSectionLimits(entries)
  const body = activeTopicBody(redact ? '' : current.context, entries, redact ? [] : legacyTopicNotes(current.body_json))
  if (!deleteTopic) assertBody(body)
  const updated = deleteTopic ? writeState(s, current, { state: 'closed', origin: 'owner', active: false })
    : writeContent(s, current, { title, ...(redact ? { summary: '条目已由本人更正。' } : {}) },
      body, entries, 'owner', redact ? '{"notes":[]}' : null)
  const conversation = s.db.prepare(`SELECT c.id,COALESCE(MAX(m.sequence),0) sequence FROM chat_conversations c
    JOIN chat_members member ON member.conversation_id=c.id AND member.contact_id=? AND member.status='joined'
    LEFT JOIN chat_messages m ON m.conversation_id=c.id
    WHERE c.owner_id=? AND (c.scope_key LIKE 'personal:%' OR c.scope_key=?)
    GROUP BY c.id ORDER BY c.kind='personal' DESC LIMIT 1`)
    .get(current.assistant_id, s.c.actor.id, `agentdirect:${s.c.actor.id}:${current.assistant_id}`)
  const privateSources = conversation ? s.db.prepare(`SELECT message.id FROM json_each(?) source
    JOIN chat_messages message ON message.id=source.value AND message.conversation_id=?`).all(JSON.stringify([...sourceIds]), String(conversation.id)) : []
  s.db.prepare('INSERT INTO assistant_topic_deletions VALUES(?,?,?,?,?,?)')
    .run(id, updated.version, Number(deleteTopic), conversation?.id ?? null, conversation?.sequence ?? 0, JSON.stringify(privateSources.map(source => source.id)))
  if (deleteTopic) {
    s.db.prepare("UPDATE assistant_topics SET title='话题已移除',summary='话题已移除',context='',body_json='{}' WHERE id=?").run(id)
    s.db.prepare(`UPDATE assistant_topic_entries SET text='条目已移除',status='revoked',resolution=NULL,superseded_by=NULL,
      source_kind=NULL,source_id=NULL,decision_option=NULL,resolution_reason=NULL,resolution_message_id=NULL WHERE topic_id=?`).run(id)
    s.db.prepare('DELETE FROM assistant_topic_revisions WHERE topic_id=?').run(id)
  } else if (redact) {
    s.db.prepare('DELETE FROM assistant_topic_revisions WHERE topic_id=? AND version<?').run(id, updated.version)
  }
  if (redact || deleteTopic) {
    s.db.prepare(`UPDATE idempotency_results SET response_json=json_object('data',json_object('id',?))
      WHERE actor_id=? AND json_extract(response_json,'$.data.id')=? AND command IN
      ('createAssistantTopic','updateAssistantTopic','closeAssistantTopic','resumeAssistantTopic')`).run(id, s.c.actor.id, id)
    removeScopedMirror(s, 'topic', id)
    invalidatePersonalSourceMirrors(s, privateSources.map(source => String(source.id)))
  }
  return { id, version: updated.version, deleted: deleteTopic }
}

export function authorizeAssistantTopic(s: ChatService, name: string, req: ChatRequest) {
  if (req.params.id) { row(s, req.params.id); return }
  const body = (req.body ?? {}) as { assistantId?: string }
  const query = (req.query ?? {}) as { assistantId?: string }
  const assistantId = body.assistantId ?? query.assistantId
  if (!assistantId) fail('VALIDATION_ERROR')
  agentOwner(s, assistantId)
  if (name === 'createAssistantTopic') assertAllowed('personal', 'memory', { owner: true }, 'write')
}

export function readAssistantTopicInspection(s: ChatService, assistantId: string): { data: AssistantTopicInspection } {
  const contact = s.baseContact(assistantId)
  const ownerId = s.c.actor.id
  if (contact.identity.kind !== 'personal_agent' || contact.identity.ownerMemberId !== ownerId) fail('NOT_FOUND')

  const topics = (s.db.prepare(`SELECT id,assistant_id,title,title_status,summary,context,state,origin,version,created_at,updated_at,last_active_at
    FROM assistant_topics t WHERE owner_id=? AND assistant_id=?
      AND NOT EXISTS(SELECT 1 FROM assistant_topic_deletions d WHERE d.topic_id=t.id AND d.removed=1)
    ORDER BY CASE WHEN state='active' THEN 0 ELSE 1 END,last_active_at DESC,id DESC LIMIT 20`)
    .all(ownerId, assistantId) as Omit<Row, 'body_json'>[]).map(topic => {
    const visibility = topicVisibility(s, topic.id)
    const visible = visibility.entries.filter(entry => !visibility.hidden.has(entry.id) && !entry.decision_option)
    const { entries, ...fields } = topicEntryView(s, topic, visible, visibility.current)
    return { ...fields, entries: entries.map(({ resolutionEvidence: _, ...entry }) => entry) }
  })
  const jobs = (s.db.prepare(`SELECT job.id,job.status,job.failure,job.created_at,job.updated_at,topic.id AS topic_id,
    json_extract(job.result_json,'$.action') AS action,json_extract(job.result_json,'$.modelSource') AS model_source
    FROM assistant_topic_curator_jobs job LEFT JOIN assistant_topics topic
      ON topic.id=json_extract(job.result_json,'$.topicId') AND topic.owner_id=job.owner_id AND topic.assistant_id=job.assistant_id
    WHERE job.owner_id=? AND job.assistant_id=? ORDER BY job.updated_at DESC,job.id DESC LIMIT 30`)
    .all(ownerId, assistantId) as Array<{
      id: string; status: TopicCuratorJob['status']; failure: unknown; created_at: string; updated_at: string
      topic_id: string | null; action: unknown; model_source: unknown
    }>).map((job): TopicCuratorJob => ({
    id: job.id,
    status: job.status,
    action: TopicCuratorAction.safeParse(job.action).data ?? null,
    topicId: job.topic_id && topicRelationshipSourcesCurrent(s, job.topic_id) ? job.topic_id : null,
    failure: job.status === 'failed' ? TopicCuratorFailure.safeParse(job.failure).data ?? 'UNKNOWN' : null,
    modelSource: job.model_source === 'personal' ? 'personal' : null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  }))
  const health = s.db.prepare(`SELECT COUNT(CASE WHEN status IN ('queued','running') THEN 1 END) AS pendingCount,
    MAX(CASE WHEN status='succeeded' THEN updated_at END) AS lastSucceededAt,
    MAX(CASE WHEN status='failed' THEN updated_at END) AS lastFailedAt
    FROM assistant_topic_curator_jobs WHERE owner_id=? AND assistant_id=?`).get(ownerId, assistantId) as AssistantTopicInspection['health']
  return { data: { assistantId, topics, jobs, health } }
}

export function handleAssistantTopic(s: ChatService, name: string, req: ChatRequest): unknown {
  if (name === 'assistantTopics') {
    const query = req.query as { assistantId: string; state?: string }
    const ids = s.db.prepare("SELECT id FROM assistant_topics t WHERE owner_id=? AND assistant_id=? AND (?='all' OR state=?) AND NOT EXISTS(SELECT 1 FROM assistant_topic_deletions d WHERE d.topic_id=t.id AND d.removed=1) ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,last_active_at DESC,id DESC")
      .all(s.c.actor.id, query.assistantId, query.state ?? 'all', query.state ?? 'all').map(value => String(value.id))
    return s.page(name as keyof typeof assistantTopicRoutes, req.query, ids, id => indexView(s, row(s, id)))
  }
  const projection = req.query.view === 'entries' || req.query.view === 'decisions' ? req.query.view : undefined
  const receipt = (topic: Row, visibility = topicVisibility(s, topic.id)) => ({ data: view(s, snapshot(s, topic, visibility), projection) })
  if (name === 'assistantTopic') return receipt(row(s, req.params.id!))
  if (name === 'createAssistantTopic') {
    const input = AssistantTopicInput.parse(req.body)
    return receipt(createTopic(s, input, 'owner', { owner: true }))
  }
  if (name === 'updateAssistantTopic') {
    const current = row(s, req.params.id!), input = AssistantTopicUpdate.parse(req.body)
    if (current.state === 'closed' || !topicRelationshipSourcesCurrent(s, current.id)) fail('INVALID_STATE')
    s.c.checkVersion(current.version, input.expectedVersion)
    assertAllowed('personal', 'memory', { owner: true }, 'write')
    if (input.body) return receipt(applyLegacyTopicUpdate(s, current, input, input.body))
    return receipt(applyVerbTopicPatch(s, current, input, input, 'owner'))
  }
  if (name === 'closeAssistantTopic') {
    const current = row(s, req.params.id!), input = req.body as { expectedVersion: number }
    if (current.state === 'closed') fail('INVALID_STATE')
    s.c.checkVersion(current.version, input.expectedVersion)
    return receipt(writeState(s, current, { state: 'closed', origin: 'owner', active: false }))
  }
  if (name === 'resumeAssistantTopic') {
    const current = row(s, req.params.id!), input = req.body as { expectedVersion: number }
    // A closed topic is finished, not deleted. Resume puts it back into the single
    // active slot, so a closed topic never stays active alongside another one.
    if (current.state !== 'paused' && current.state !== 'closed') fail('INVALID_STATE')
    return receipt(resumeOwnedTopic(s, current.id, input.expectedVersion))
  }
  if (name === 'assistantTopicHistory') {
    const current = row(s, req.params.id!)
    const visibility = topicVisibility(s, current.id)
    const { data: topic } = receipt(current, visibility)
    if (!visibility.current) return { data: { topic, revisions: [] } }
    const revisions = s.db.prepare('SELECT document FROM assistant_topic_revisions WHERE topic_id=? AND version>=? ORDER BY version DESC LIMIT 100').all(topic.id, topicCorrectionVersion(s, topic.id)).reverse().flatMap(entry => {
      const parsed = TopicRevision.safeParse(JSON.parse(String(entry.document)))
      return parsed.success ? [view(s, visibleRevision(parsed.data, visibility), projection)] : []
    })
    return { data: { topic, revisions } }
  }
  fail('NOT_IMPLEMENTED')
}

export function assistantTopicReplay(s: ChatService, previous: unknown, req: ChatRequest): unknown {
  const value = previous as { data?: { id?: string } }
  if (!value.data?.id) return previous
  const topic = row(s, value.data.id)
  return { data: view(s, snapshot(s, topic, topicVisibility(s, topic.id)), req.query.view) }
}
