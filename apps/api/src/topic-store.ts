import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AssistantTopicBody, AssistantTopicNote } from '@research-agent-platform/contracts'

type Section = 'decision' | 'open_question' | 'next' | 'constraint'
type EntryStatus = 'active' | 'resolved' | 'revoked'
type Resolution = 'superseded' | 'done' | 'obsolete' | null

/** One active row as injection reads it. */
export type TopicEntryRow = {
  section: Section
  text: string
  status: EntryStatus
  resolution: Resolution
  position: number
  decision_option?: 'considering' | 'rejected' | null
}

/** The four prompt slices; caps mirror the previous body-based rendering. */
export type TopicSlices = {
  decisions: string[]
  constraints: string[]
  next: string[]
  openQuestions: string[]
}

export type StoredEntry = {
  id: string
  section: Section
  text: string
  status: EntryStatus
  resolution: Resolution
  position: number
  source_kind: string | null
  source_id: string | null
  decision_option?: TopicEntryRow['decision_option']
  resolution_reason?: string | null
  resolution_message_id?: string | null
}

const normalize = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
export { normalize as normalizeEntryText }

export const topicBodyLimit = 4_000
export const topicBodyBytes = (body: AssistantTopicBody) => Buffer.byteLength(JSON.stringify(body), 'utf8')

/** Notes remain in the legacy column; the other sections are authoritative in entries. */
export function legacyTopicNotes(bodyJson: string): AssistantTopicBody['notes'] {
  const { notes } = JSON.parse(bodyJson) as { notes?: unknown }
  return AssistantTopicNote.array().max(10).parse(notes ?? [])
}

/**
 * Ordering and caps live here so injection has one implementation: decisions and
 * constraints take the newest three, next and open questions the first three.
 */
export function topicSliceRows<T extends TopicEntryRow>(entries: readonly T[]) {
  const active = (section: Section) => entries
    .filter(entry => entry.section === section && entry.status === 'active' && !entry.decision_option)
    .sort((left, right) => Number(left.position) - Number(right.position))
  return {
    decisions: active('decision').slice(-3),
    constraints: active('constraint').slice(-3),
    next: active('next').slice(0, 3),
    openQuestions: active('open_question').slice(0, 3),
  }
}

export function topicSlices(entries: readonly TopicEntryRow[]): TopicSlices {
  const { decisions, constraints, next, openQuestions } = topicSliceRows(entries)
  return {
    decisions: decisions.map(entry => String(entry.text)),
    constraints: constraints.map(entry => String(entry.text)),
    next: next.map(entry => String(entry.text)),
    openQuestions: openQuestions.map(entry => String(entry.text)),
  }
}

/** Every row, retired included: the verb planner needs stable ids and positions. */
const entryColumns = 'id,section,text,status,resolution,position,source_kind,source_id,decision_option,resolution_reason,resolution_message_id'

export function topicEntries(db: DatabaseSync, topicId: string): StoredEntry[] {
  return db.prepare(`SELECT ${entryColumns} FROM assistant_topic_entries WHERE topic_id=? ORDER BY section,position,id`)
    .all(topicId) as StoredEntry[]
}

/** Upsert planned rows by id. A new row carries an empty id and gets a fresh one here. */
export function saveTopicEntries(db: DatabaseSync, topicId: string, entries: readonly StoredEntry[], version: number, at: string) {
  const existing = new Map(db.prepare(`SELECT ${entryColumns} FROM assistant_topic_entries WHERE topic_id=?`).all(topicId)
    .map(row => [String(row.id), row]))
  for (const entry of entries) {
    const option = entry.decision_option ?? null, reason = entry.resolution_reason ?? null, message = entry.resolution_message_id ?? null
    const current = existing.get(entry.id)
    if (current) {
      const unchanged = current.section === entry.section && String(current.text) === entry.text && String(current.status) === entry.status &&
        (current.resolution === null ? null : String(current.resolution)) === (entry.resolution ?? null) &&
        Number(current.position) === entry.position &&
        (current.source_kind === null ? null : String(current.source_kind)) === (entry.source_kind ?? null) &&
        (current.source_id === null ? null : String(current.source_id)) === (entry.source_id ?? null) &&
        current.decision_option === option && current.resolution_reason === reason && current.resolution_message_id === message
      if (unchanged) continue
      db.prepare(`UPDATE assistant_topic_entries SET section=?,text=?,status=?,resolution=?,position=?,source_kind=?,source_id=?,
        decision_option=?,resolution_reason=?,resolution_message_id=?,version=?,updated_at=? WHERE id=?`)
        .run(entry.section, entry.text, entry.status, entry.resolution, entry.position, entry.source_kind, entry.source_id, option, reason, message, version, at, entry.id)
      continue
    }
    db.prepare(`INSERT INTO assistant_topic_entries
      (id,topic_id,section,text,status,resolution,superseded_by,version,source_kind,source_id,position,created_at,updated_at,
       decision_option,resolution_reason,resolution_message_id)
      VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), topicId, entry.section, entry.text, entry.status, entry.resolution, version, entry.source_kind, entry.source_id, entry.position, at, at, option, reason, message)
  }
}

/** The active body is the byte budget for entry operations. */
export function activeTopicBody(context: string, entries: readonly StoredEntry[], notes: AssistantTopicBody['notes']): AssistantTopicBody {
  const ordered = (section: Section) => entries
    .filter(entry => entry.section === section && entry.status === 'active' && !entry.decision_option)
    .sort((left, right) => Number(left.position) - Number(right.position))
  return AssistantTopicBody.parse({
    context,
    decisions: ordered('decision').map(entry => ({ text: entry.text, status: 'confirmed' })),
    openQuestions: ordered('open_question').map(entry => entry.text),
    next: ordered('next').map(entry => entry.text),
    constraints: ordered('constraint').map(entry => entry.text),
    notes,
  })
}

/** The legacy view contains all active items and the superseded decisions that fit. */
export function legacyTopicProjection(context: string, entries: readonly StoredEntry[], notes: AssistantTopicBody['notes']) {
  const body = activeTopicBody(context, entries, notes)
  const decisions = entries
    .filter(entry => entry.section === 'decision' && !entry.decision_option && (entry.status === 'active' || (entry.status === 'resolved' && entry.resolution === 'superseded')))
    .sort((left, right) => left.position - right.position)
  const included = new Set(decisions.filter(entry => entry.status === 'active'))
  let bytes = topicBodyBytes(body)
  for (let index = decisions.length - 1; index >= 0 && included.size < 20; index -= 1) {
    const entry = decisions[index]!
    if (entry.status === 'active') continue
    const extra = Buffer.byteLength(JSON.stringify({ text: entry.text, status: 'superseded' }), 'utf8') + Number(included.size > 0)
    if (bytes + extra > topicBodyLimit) continue
    included.add(entry)
    bytes += extra
  }
  body.decisions = decisions.filter(entry => included.has(entry)).map(entry => ({
    text: entry.text,
    status: entry.status === 'active' ? 'confirmed' : 'superseded',
  }))
  return { body, entries: entries.filter(entry => !entry.decision_option && (entry.status === 'active' || included.has(entry))) }
}

/** Translate a full legacy document into proposed rows, retaining ids for kept items. */
export function planLegacyTopicEntries(entries: readonly StoredEntry[], body: AssistantTopicBody): StoredEntry[] {
  const unused = new Set(entries.filter(entry => entry.status !== 'revoked'))
  const plan = (section: Section, text: string, position: number, superseded = false): StoredEntry => {
    const status = superseded ? 'resolved' : 'active'
    const sameText = [...unused].filter(entry => entry.section === section && normalize(entry.text) === normalize(text))
    const prior = sameText.find(entry => entry.status === status) ?? sameText[0]
    if (prior) unused.delete(prior)
    return {
      id: prior?.id ?? '', section, text, position, status,
      resolution: superseded ? 'superseded' : null,
      source_kind: prior?.source_kind ?? null, source_id: prior?.source_id ?? null,
      resolution_reason: superseded ? prior?.resolution_reason : null, resolution_message_id: superseded ? prior?.resolution_message_id : null,
    }
  }
  return [
    ...body.decisions.map((entry, index) => plan('decision', entry.text, index, entry.status === 'superseded')),
    ...body.openQuestions.map((text, index) => plan('open_question', text, index)),
    ...body.next.map((text, index) => plan('next', text, index)),
    ...body.constraints.map((text, index) => plan('constraint', text, index)),
    ...[...unused].map(entry => ({ ...entry, status: 'revoked' as const, resolution: null })),
  ]
}
