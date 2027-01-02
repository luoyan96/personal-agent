import { z } from 'zod'
import { fail } from './errors.js'
import { normalizeEntryText, type StoredEntry } from './topic-store.js'

export const TopicSection = z.enum(['decision', 'open_question', 'next', 'constraint'])
export type TopicSection = z.infer<typeof TopicSection>

const entryId = z.string().regex(/^[dqnc][1-9]\d{0,2}$/)
const entryText = z.string().trim().min(1).max(300)

/**
 * Curator patch: verbs over段内短 id. Caps are enforced here so a malformed
 * patch is rejected before any row changes.
 */
export const TopicVerbPatch = z.strictObject({
  context: z.string().trim().max(400).optional(),
  add: z.array(z.strictObject({
    section: TopicSection,
    text: entryText,
    sourceMessageId: z.string().trim().min(1).max(128).optional(),
    decisionOption: z.enum(['considering', 'rejected']).optional(),
  }).refine(item => !item.decisionOption || item.section === 'decision' && !!item.sourceMessageId)).max(3).optional(),
  replace: z.array(z.strictObject({ id: entryId, text: entryText })).max(3).optional(),
  retire: z.array(z.strictObject({
    id: entryId,
    resolution: z.enum(['superseded', 'done', 'obsolete']),
    reason: entryText.optional(),
    sourceMessageId: z.string().trim().min(1).max(128).optional(),
  }).refine(item => !!item.reason === !!item.sourceMessageId)).max(3).optional(),
}).refine(value => (value.replace?.length ?? 0) + (value.retire?.length ?? 0) <= 3, {
  message: 'replace 与 retire 合计不超过 3 条',
})
export type TopicVerbPatch = z.infer<typeof TopicVerbPatch>

const prefix = { decision: 'd', open_question: 'q', next: 'n', constraint: 'c' } as const
const allowedResolution = {
  decision: ['superseded'],
  next: ['done'],
  constraint: ['obsolete'],
  open_question: ['done', 'obsolete'],
} as const
const sectionLimits = { decision: 20, open_question: 10, next: 10, constraint: 10 } as const

export function assertTopicSectionLimits(entries: readonly StoredEntry[]) {
  for (const section of TopicSection.options) {
    if (entries.filter(entry => entry.section === section && entry.status === 'active').length > sectionLimits[section]) fail('PAYLOAD_TOO_LARGE')
  }
}

/** Segment ordinals restart at 1 within each section and are only valid for one baseVersion. */
export function displayIds(entries: readonly StoredEntry[]) {
  const ids = new Map<string, StoredEntry>()
  for (const section of ['decision', 'open_question', 'next', 'constraint'] as const) {
    entries
      .filter(entry => entry.section === section && entry.status === 'active')
      .sort((left, right) => Number(left.position) - Number(right.position))
      .forEach((entry, index) => ids.set(`${prefix[section]}${index + 1}`, entry))
  }
  return ids
}

/**
 * Pure patch planner. Curator patches use short ids; the public API uses the
 * stored ids returned by the entry view. Both can target only active entries.
 */
export function planTopicPatch(entries: readonly StoredEntry[], patch: TopicVerbPatch, idKind: 'display' | 'stored' = 'display') {
  const planned = entries.map(entry => ({ ...entry }))
  const ids = idKind === 'stored'
    ? new Map(planned.filter(entry => entry.status === 'active').map(entry => [entry.id, entry]))
    : displayIds(planned)
  const used = new Set<string>()
  const resolve = (id: string) => {
    if (used.has(id)) fail('VALIDATION_ERROR')
    const entry = ids.get(id)
    if (!entry) fail('VALIDATION_ERROR')
    used.add(id)
    return entry
  }
  for (const retire of patch.retire ?? []) {
    const entry = resolve(retire.id)
    if (!(allowedResolution[entry.section] as readonly string[]).includes(retire.resolution) &&
      !(entry.decision_option === 'considering' && retire.resolution === 'obsolete')) fail('VALIDATION_ERROR')
    entry.status = 'resolved'
    entry.resolution = retire.resolution
    if (retire.resolution === 'obsolete' && entry.decision_option === 'considering') entry.decision_option = 'rejected'
    if (retire.reason) {
      entry.resolution_reason = retire.reason
      entry.resolution_message_id = retire.sourceMessageId
    }
  }
  for (const replace of patch.replace ?? []) {
    const entry = resolve(replace.id)
    const duplicate = planned.some(row => row.id !== entry.id && row.section === entry.section &&
      row.status === 'active' && normalizeEntryText(row.text) === normalizeEntryText(replace.text))
    if (duplicate) fail('VALIDATION_ERROR')
    entry.text = replace.text
  }
  for (const add of patch.add ?? []) {
    const duplicate = planned.some(row => row.section === add.section && (row.decision_option ?? null) === (add.decisionOption ?? null) &&
      (add.decisionOption === 'rejected' ? row.status === 'resolved' : row.status === 'active') &&
      normalizeEntryText(row.text) === normalizeEntryText(add.text))
    // A repeated add is a no-op rather than a failure: the other verbs may still be valid.
    if (duplicate) continue
    const position = planned.reduce((last, row) => row.section === add.section ? Math.max(last, row.position) : last, -1) + 1
    planned.push({
      id: '',
      section: add.section,
      text: add.text,
      status: add.decisionOption === 'rejected' ? 'resolved' : 'active',
      resolution: add.decisionOption === 'rejected' ? 'obsolete' : null,
      position,
      source_kind: add.sourceMessageId ? 'message' : null,
      source_id: add.sourceMessageId ?? null,
      ...(add.decisionOption ? { decision_option: add.decisionOption } : {}),
    })
  }
  assertTopicSectionLimits(planned)
  return { entries: planned, context: patch.context }
}
