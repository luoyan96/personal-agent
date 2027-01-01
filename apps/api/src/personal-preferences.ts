import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { AssistantMemory, PersonalMemory, type AssistantMemoryInput } from '@research-agent-platform/contracts'
import { effectivePersonalPreferences, preferenceTopicKey } from '@research-agent-platform/research-core'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { ApiError, fail } from './errors.js'
import { blockPersonalMemorySources } from './personal-memory-source-blocks.js'
import { invalidatePersonalMemoryReferenceMirrors, invalidatePersonalSourceMirrors, removeScopedMirror } from './scoped-memory-sources.js'
import { topicSourceSuppressed } from './topic-control-state.js'

export { preferenceTopicKey } from '@research-agent-platform/research-core'

type Source = AssistantMemory['source']
type Status = PersonalMemory['status']
type Metadata = Pick<AssistantMemory, 'summary' | 'detail' | 'source' | 'conflict'>
type Store = 'personal' | 'assistant_personal'
export type PersonalPreference = Omit<PersonalMemory, 'sourceMessageId' | 'allowedActions'> & Metadata & {
  store: Store
  automaticHabit: boolean
  nonAuthoritativeRevocation: boolean
}
type PreferenceRevisions = {
  automaticHabit?: boolean
  nonAuthoritativeRevocation?: boolean
  assistantMetadata?: Metadata
}
type AssistantPreferenceInput = Omit<AssistantMemoryInput, 'type' | 'payload' | 'scope' | 'subjectId'> & {
  payload: Extract<AssistantMemoryInput['payload'], { type: 'preference' }>
}
const manualSource: Source = { kind: 'manual', id: null, label: null, version: null }
const messageSource = (id: string): Source => ({ ...manualSource, kind: 'message', id })
const decisions = (status: Status): PersonalMemory['allowedActions'] =>
  status === 'revoked' ? [] : status === 'candidate' ? ['edit', 'confirm', 'revoke'] : ['edit', 'revoke']
const summaryFor = (content: string) => content.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '').trimEnd()

function legacyView(value: PersonalMemory, extra: PreferenceRevisions = {}): PersonalPreference {
  const { sourceMessageId, allowedActions: _, ...fields } = value
  return {
    ...fields, store: 'personal', automaticHabit: extra.automaticHabit === true,
    nonAuthoritativeRevocation: extra.nonAuthoritativeRevocation === true,
    ...(extra.assistantMetadata ?? {
      summary: summaryFor(value.content) || value.topic,
      detail: null,
      source: sourceMessageId ? messageSource(sourceMessageId) : manualSource,
      conflict: false,
    }),
  }
}

const legacyQuery = `SELECT m.*, r.document, json_extract(previous.document,'$.status') AS previous_status
  FROM personal_memories m LEFT JOIN personal_memory_revisions r ON r.memory_id=m.id AND r.version=m.version
  LEFT JOIN personal_memory_revisions previous ON m.status='revoked' AND previous.memory_id=m.id AND previous.version=m.version-1
  WHERE m.member_id=?`
const assistantQuery = `SELECT m.*, r.document, json_extract(previous.document,'$.status') AS previous_status FROM assistant_memories m
  LEFT JOIN assistant_memory_revisions r ON r.memory_id=m.id AND r.version=m.version
  LEFT JOIN assistant_memory_revisions previous ON m.status='revoked' AND previous.memory_id=m.id AND previous.version=m.version-1
  WHERE m.owner_id=? AND m.scope='personal' AND m.type='preference'`

type SqlRow = Record<string, SQLOutputValue>
function legacyRow(row: SqlRow) {
  const value = PersonalMemory.parse({
    id: row.id, topic: row.topic, content: row.content, scope: row.scope, status: row.status, origin: row.origin,
    sourceMessageId: row.source_message_id, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at, allowedActions: [],
  })
  const extra = row.document ? JSON.parse(String(row.document)) as PreferenceRevisions : {}
  return legacyView(value, { ...extra, nonAuthoritativeRevocation: extra.nonAuthoritativeRevocation ?? (row.previous_status === 'candidate') })
}

function assistantRow(row: SqlRow): PersonalPreference {
  const payload = JSON.parse(String(row.payload_json)) as AssistantPreferenceInput['payload']
  const extra = row.document ? JSON.parse(String(row.document)) as PreferenceRevisions : {}
  return {
    id: String(row.id), topic: String(row.topic), content: payload.value, scope: payload.appliesTo ?? 'general',
    status: row.status as Status, origin: row.origin as PersonalMemory['origin'], version: Number(row.version),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), store: 'assistant_personal',
    summary: String(row.summary), detail: row.detail === null ? null : String(row.detail), conflict: row.conflict === 1,
    source: { kind: row.source_kind as Source['kind'], id: row.source_id as Source['id'],
      version: row.source_version as Source['version'], label: row.source_label as Source['label'] },
    automaticHabit: extra.automaticHabit === true,
    nonAuthoritativeRevocation: extra.nonAuthoritativeRevocation ?? (row.previous_status === 'candidate'),
  }
}

export function findPersonalPreference(db: DatabaseSync, owner: string, id: string) {
  const legacy = db.prepare(legacyQuery + ' AND m.id=?').get(owner, id)
  if (legacy) return legacyRow(legacy)
  const assistant = db.prepare(assistantQuery + ' AND m.id=?').get(owner, id)
  return assistant ? assistantRow(assistant) : undefined
}

/** Old rows keep their identity and revisions. Selection and writes share the same topic key. */
export function readPersonalPreferences(db: DatabaseSync, owner: string) {
  const legacy = db.prepare(legacyQuery + ' ORDER BY m.id').all(owner).map(legacyRow)
  const assistant = db.prepare(assistantQuery + ' ORDER BY m.id').all(owner).map(assistantRow)
  const contributes = (value: PersonalPreference) => !value.nonAuthoritativeRevocation
  const effective = effectivePersonalPreferences(legacy.filter(contributes), assistant.filter(contributes))
  return { legacy, assistant, effective }
}

export const personalPreferenceKind = (value: Pick<PersonalPreference, 'automaticHabit' | 'status'>) =>
  value.automaticHabit || value.status === 'candidate' ? 'inferred' as const : 'explicit' as const

export function personalMemoryView(value: PersonalPreference, withProvenance = false): PersonalMemory {
  return PersonalMemory.parse({
    id: value.id, topic: value.topic, content: value.content, scope: value.scope, status: value.status, origin: value.origin,
    sourceMessageId: value.source.kind === 'message' ? value.source.id : null,
    version: value.version, createdAt: value.createdAt, updatedAt: value.updatedAt, allowedActions: decisions(value.status),
    ...(withProvenance ? { preferenceKind: personalPreferenceKind(value) } : {}),
  })
}

export function assistantPreferenceView(value: PersonalPreference): AssistantMemory {
  return AssistantMemory.parse({
    id: value.id, scope: 'personal', subjectId: null, topic: value.topic, type: 'preference', conflict: value.conflict,
    summary: value.summary, detail: value.detail, payload: { type: 'preference', value: value.content, appliesTo: value.scope },
    source: value.source, origin: value.origin, status: value.status, version: value.version, createdAt: value.createdAt,
    updatedAt: value.updatedAt, allowedActions: decisions(value.status),
  })
}

function privateSourceCurrent(s: ChatService, { kind, id, version }: Source) {
  if (kind === 'manual') return true
  if (typeof id !== 'string') return false
  if (kind === 'message' && topicSourceSuppressed(s, id)) return false
  try {
    if (kind === 'task') {
      const task = s.c.task(id)
      return version === null || task.version === version
    }
    const row = kind === 'message' ? s.db.prepare(`SELECT m.conversation_id FROM chat_messages m
      WHERE m.id=? AND NOT EXISTS(SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)`).get(id) : { conversation_id: id }
    if (!row) return false
    const group = s.conversation(String(row.conversation_id), false)
    return group.ownerMemberId === s.c.actor.id && group.kind !== 'group' &&
      (version === null || version === (kind === 'message' ? 1 : group.version))
  } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return false
    throw error
  }
}

export function preferenceSourceCurrent(s: ChatService, value: Pick<PersonalPreference, 'source'>) {
  return privateSourceCurrent(s, value.source)
}

export function listPersonalPreferences(s: ChatService, status: string) {
  const { legacy, assistant, effective } = readPersonalPreferences(s.db, s.c.actor.id)
  const winners = new Map(effective.map(value => [preferenceTopicKey(value.topic), value]))
  return [...legacy, ...assistant].filter(value => {
    if (status !== 'all' && value.status !== status) return false
    const winner = winners.get(preferenceTopicKey(value.topic))
    if (value.status === 'confirmed' && winner?.id !== value.id) return false
    // Older workbench clients arbitrate the mixed response by date. An archived
    // row must not displace a current preference or re-expose a shadow value.
    if (status === 'all' && value.status === 'revoked' && winner?.status === 'confirmed' && value.updatedAt >= winner.updatedAt) return false
    return preferenceSourceCurrent(s, value)
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
}

export function personalPreferencesFingerprint(db: DatabaseSync, owner: string, settingsVersion: number, service?: ChatService) {
  const { legacy, assistant } = readPersonalPreferences(db, owner)
  const versions = (records: PersonalPreference[]) => records.map(value => {
    const { id, version, status } = value
    return { id, version, status, ...(service && status === 'confirmed' && !preferenceSourceCurrent(service, value) ? { sourceUnavailable: true } : {}) }
  })
  // Keep fingerprints stable for existing owner contexts with readable sources.
  return hash(JSON.stringify({ settings: settingsVersion, all: versions(legacy), ...(assistant.length ? { assistant: versions(assistant) } : {}) }))
}

function writeRevision(s: ChatService, value: PersonalPreference) {
  const { id, version, updatedAt, automaticHabit, nonAuthoritativeRevocation } = value
  const extra = { ...(automaticHabit ? { automaticHabit } : {}), ...(nonAuthoritativeRevocation ? { nonAuthoritativeRevocation } : {}) }
  if (value.store === 'personal') {
    const { summary, detail, source, conflict } = value
    s.db.prepare('INSERT INTO personal_memory_revisions VALUES(?,?,?,?)').run(id, version,
      JSON.stringify({ ...personalMemoryView(value), allowedActions: [], assistantMetadata: { summary, detail, source, conflict }, ...extra }), updatedAt)
  } else {
    s.db.prepare('INSERT INTO assistant_memory_revisions VALUES(?,?,?,?)').run(id, version,
      JSON.stringify({ ...assistantPreferenceView(value), allowedActions: [], ...extra }), updatedAt)
  }
}

function retire(s: ChatService, value: PersonalPreference, updatedAt: string, nonAuthoritativeRevocation = false) {
  const { id, store, status } = value
  if (store === 'personal') {
    s.db.prepare("UPDATE personal_memories SET status='revoked',version=version+1,updated_at=? WHERE id=?").run(updatedAt, id)
  } else {
    s.db.prepare("UPDATE assistant_memories SET status='revoked',version=version+1,updated_at=? WHERE id=?").run(updatedAt, id)
  }
  const result: PersonalPreference = { ...value, status: 'revoked', version: value.version + 1, updatedAt,
    automaticHabit: false, nonAuthoritativeRevocation: nonAuthoritativeRevocation || status === 'candidate' }
  writeRevision(s, result)
  return result
}

function topicMatches(value: PersonalPreference, topic: string) {
  return preferenceTopicKey(value.topic) === preferenceTopicKey(topic)
}

function writeTime(rows: PersonalPreference[]) {
  // Serialize same-tick writes and keep a replacement later than every shadow
  // or tombstone it supersedes, even with minor clock skew between processes.
  return rows.reduce((at, value) => Math.max(at, Date.parse(value.updatedAt) + 1), Date.now())
}

export function retirePreferenceShadows(s: ChatService, current: PersonalPreference) {
  const { legacy, assistant, effective } = readPersonalPreferences(s.db, s.c.actor.id)
  if (current.status !== 'confirmed' || !effective.some(value => value.id === current.id)) return
  const peers = [...legacy, ...assistant].filter(value => topicMatches(value, current.topic))
  const at = new Date(writeTime(peers)).toISOString()
  for (const peer of peers) if (peer.status === 'confirmed' && peer.id !== current.id) retire(s, peer, at)
}

export function revokePersonalPreference(s: ChatService, current: PersonalPreference) {
  if (current.status === 'revoked') fail('INVALID_STATE')
  const { legacy, assistant, effective } = readPersonalPreferences(s.db, s.c.actor.id)
  const peers = [...legacy, ...assistant].filter(value => topicMatches(value, current.topic))
  const at = writeTime(peers)
  const winner = effective.some(value => value.id === current.id)
  const forgotten = current.status === 'confirmed' && winner ? peers : [current]
  const messageIds = new Set<string>()
  let result = current
  for (const value of forgotten) {
    const table = value.store === 'personal' ? 'personal_memory_revisions' : 'assistant_memory_revisions'
    if (value.source.kind === 'message' && value.source.id) messageIds.add(value.source.id)
    for (const row of s.db.prepare(`SELECT json_extract(document,'$.sourceMessageId') legacy_id,
      json_extract(document,'$.source') source, json_extract(document,'$.assistantMetadata.source') legacy_source
      FROM ${table} WHERE memory_id=?`).all(value.id)) {
      if (typeof row.legacy_id === 'string') messageIds.add(row.legacy_id)
      for (const field of [row.source, row.legacy_source]) {
        if (typeof field !== 'string') continue
        const source = JSON.parse(field) as Source
        if (source.kind === 'message' && source.id) messageIds.add(source.id)
      }
    }
    const topic = ['回复方式', '称呼', '语言', '写作', '工作单位', '交流与工作习惯'].includes(value.topic) ? value.topic : '已移除的偏好'
    const content = '偏好已遗忘'
    const version = value.version + 1, updatedAt = new Date(at + Number(value.id === current.id)).toISOString()
    const redacted = { ...value, topic, content, summary: content, detail: null, source: manualSource,
      status: 'revoked' as const, version, updatedAt, automaticHabit: false,
      nonAuthoritativeRevocation: value.id !== current.id || !winner }
    if (value.store === 'personal') {
      s.db.prepare("UPDATE personal_memories SET topic=?,content=?,source_message_id=NULL,status='revoked',version=?,updated_at=? WHERE id=?")
        .run(topic, content, version, updatedAt, value.id)
    } else {
      s.db.prepare(`UPDATE assistant_memories SET topic=?,summary=?,detail=NULL,payload_json=?,source_kind='manual',
        source_id=NULL,source_label=NULL,source_version=NULL,status='revoked',version=?,updated_at=? WHERE id=?`)
        .run(topic, content, JSON.stringify({ type: 'preference', value: content, appliesTo: value.scope }), version, updatedAt, value.id)
    }
    s.db.prepare(`DELETE FROM ${table} WHERE memory_id=?`).run(value.id)
    writeRevision(s, redacted)
    s.db.prepare(`UPDATE idempotency_results SET response_json=json_object('data',json_object('id',?))
      WHERE actor_id=? AND json_extract(response_json,'$.data.id')=? AND command IN
      ('createPersonalMemory','updatePersonalMemory','decidePersonalMemory','createAssistantMemory','updateAssistantMemory','decideAssistantMemory')`)
      .run(value.id, s.c.actor.id, value.id)
    removeScopedMirror(s, value.store === 'personal' ? 'preference' : 'assistant_preference', value.id)
    if (value.id === current.id) result = redacted
  }
  blockPersonalMemorySources(s.db, s.c.actor.id, messageIds)
  invalidatePersonalSourceMirrors(s, [...messageIds], true)
  invalidatePersonalMemoryReferenceMirrors(s, forgotten.map(value => value.id), true)
  return result
}

function displayTopic(topic: string) {
  const key = preferenceTopicKey(topic)
  return key === '回复方式' || key === '称呼' ? key : topic
}

type PreferenceWrite = Pick<PersonalMemory, 'topic' | 'content' | 'scope'> & {
  status?: Exclude<Status, 'revoked'>
  origin: PersonalMemory['origin']
  current?: PersonalPreference
  automaticHabit?: boolean
  source?: Source
  independentOfMessage?: boolean
  metadata?: Pick<Metadata, 'summary' | 'detail'>
  /** Existing assistant record being explicitly reclassified as a preference. */
  reclassify?: AssistantMemory
}

/** Shared owner write lifecycle. The caller holds the HTTP/worker write transaction. */
export function writePersonalPreference(s: ChatService, input: PreferenceWrite) {
  const owner = s.c.actor.id
  const { legacy, assistant, effective } = readPersonalPreferences(s.db, owner)
  const all = [...legacy, ...assistant]
  const topic = displayTopic(input.topic), status = input.status ?? 'confirmed'
  const matches = all.filter(value => topicMatches(value, topic))
  const confirmed = effective.filter(value => value.status === 'confirmed')
  const active = confirmed.find(value => topicMatches(value, topic))
  const candidate = matches.filter(value => value.status === 'candidate').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))[0]
  const prior = input.current ?? (input.reclassify ? undefined :
    status === 'confirmed' ? (active && preferenceSourceCurrent(s, active) ? active : undefined) : candidate)
  if (prior?.status === 'revoked') fail('INVALID_STATE')

  const priorWasEffective = prior?.status === 'confirmed' && effective.some(value => value.id === prior.id)
  if (status === 'candidate' && !(prior?.status === 'candidate' && preferenceSourceCurrent(s, prior)) &&
    input.reclassify?.status !== 'candidate' &&
    all.filter(value => value.status === 'candidate' && preferenceSourceCurrent(s, value)).length >= 20) fail('RATE_LIMITED')
  if (status === 'confirmed' && !(active && preferenceSourceCurrent(s, active)) &&
    !(priorWasEffective && preferenceSourceCurrent(s, prior)) &&
    confirmed.filter(value => preferenceSourceCurrent(s, value)).length >= 50) fail('RATE_LIMITED')
  const keepSource = prior && !(input.independentOfMessage && prior.source.kind === 'message') && preferenceSourceCurrent(s, prior)
  const source = input.source ?? (keepSource ? prior.source : manualSource)
  if (!privateSourceCurrent(s, source)) fail('VALIDATION_ERROR')

  const moved = prior && priorWasEffective && !topicMatches(prior, topic)
  const peers = moved ? all.filter(value => topicMatches(value, prior.topic) || topicMatches(value, topic)) : matches
  const at = writeTime(peers)
  if (status === 'confirmed') for (const peer of peers) {
    if (peer.status === 'confirmed' && peer.id !== prior?.id) retire(s, peer, new Date(at).toISOString())
  }
  const updatedAt = new Date(at + 1).toISOString()
  const result: PersonalPreference = {
    id: prior?.id ?? input.reclassify?.id ?? randomUUID(), store: prior?.store ?? 'assistant_personal',
    topic, content: input.content, scope: input.scope, status, origin: input.origin, source,
    summary: input.metadata?.summary ?? (prior && prior.summary !== summaryFor(prior.content) ? prior.summary : summaryFor(input.content)),
    detail: input.metadata ? input.metadata.detail : prior?.detail ?? null, conflict: false,
    version: (prior?.version ?? input.reclassify?.version ?? 0) + 1,
    createdAt: prior?.createdAt ?? input.reclassify?.createdAt ?? updatedAt, updatedAt,
    automaticHabit: input.automaticHabit === true, nonAuthoritativeRevocation: false,
  }
  if (result.store === 'personal') {
    // The historical FK accepts only local messages. The full typed source is
    // preserved in this revision for either API, including non-message links.
    const localMessage = source.kind === 'message' && s.db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(source.id)
    s.db.prepare('UPDATE personal_memories SET topic=?,scope=?,status=?,origin=?,source_message_id=?,content=?,version=?,updated_at=? WHERE id=?')
      .run(topic, input.scope, status, input.origin, localMessage ? source.id : null, input.content, result.version, updatedAt, result.id)
  } else {
    const payload = JSON.stringify({ type: 'preference', value: result.content, appliesTo: result.scope })
    const attributes = [topic, status, result.origin, source.kind, source.id, source.version, source.label, result.summary, result.detail, payload] as const
    if (prior || input.reclassify) {
      s.db.prepare("UPDATE assistant_memories SET type='preference',topic=?,status=?,origin=?,source_kind=?,source_id=?,source_version=?,source_label=?,summary=?,detail=?,payload_json=?,conflict=0,version=?,updated_at=? WHERE id=?")
        .run(...attributes, result.version, updatedAt, result.id)
    } else {
      s.db.prepare(`INSERT INTO assistant_memories(id,owner_id,scope,type,topic,status,origin,source_kind,source_id,source_version,source_label,summary,detail,payload_json,version,created_at,updated_at)
        VALUES(?,?,'personal','preference',?,?,?,?,?,?,?,?,?,?,1,?,?)`)
        .run(result.id, owner, ...attributes, result.createdAt, updatedAt)
    }
  }
  writeRevision(s, result)
  if (prior || input.reclassify) invalidatePersonalMemoryReferenceMirrors(s, [result.id])
  return result
}

export function assistantPreferenceInput(body: AssistantPreferenceInput) {
  return { topic: body.topic, content: body.payload.value, scope: body.payload.appliesTo,
    metadata: { summary: body.summary, detail: body.detail }, source: body.source }
}

export function assistantPreferenceHistory(s: ChatService, id: string, store: Store) {
  const table = store === 'personal' ? 'personal_memory_revisions' : 'assistant_memory_revisions'
  return s.db.prepare(`SELECT document FROM ${table} WHERE memory_id=? ORDER BY version DESC LIMIT 100`)
    .all(id).reverse().flatMap(row => {
      const { assistantMetadata, automaticHabit, nonAuthoritativeRevocation, ...fields } = JSON.parse(String(row.document)) as Record<string, unknown> & PreferenceRevisions
      // Migration 038 moved the topic onto the current row. Earlier immutable
      // preference revisions still carry it inside the payload.
      if (store === 'assistant_personal' && fields.type === 'preference' &&
        typeof fields.payload === 'object' && fields.payload && 'topic' in fields.payload) {
        const { topic, ...payload } = fields.payload
        fields.topic ??= topic
        fields.payload = payload
      }
      const parsed = store === 'personal' ? PersonalMemory.safeParse(fields) : AssistantMemory.safeParse(fields)
      if (!parsed.success) return []
      const value = 'payload' in parsed.data ? parsed.data : assistantPreferenceView(legacyView(parsed.data, { assistantMetadata }))
      return value.type !== 'preference' || preferenceSourceCurrent(s, value) ? [{ ...value, allowedActions: [] }] : []
    })
}
