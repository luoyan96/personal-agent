import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { OutcomeRevisionLearning, type InputRef, type RequestFor } from '@research-agent-platform/contracts'
import type { z } from 'zod'
import type { Actor } from './auth.js'
import { Collaboration } from './collaboration.js'
import { ApiError, fail } from './errors.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { hasLabMembership } from './lab-access.js'
import { saveLearnedSkillRevision } from './learned-skill-versions.js'
import { ResearchLibraryService } from './research-library.js'

type Ref = z.infer<typeof InputRef>
type RevisionInput = RequestFor<'recordOutcomeRevision'>['body']
type AdoptionInput = RequestFor<'adoptOutcomeRevisionMethod'>['body']
const shaRef = /^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/

export function outcomeOriginalRef(locator: string) {
  const match = shaRef.exec(locator)
  return match ? { id: match[1]!, version: Number(match[2]), sha256: match[3]! } : undefined
}

export function activeOutcomeActor(db: DatabaseSync, id: string, teamLabId?: string): Actor {
  const home = db.prepare(`SELECT m.lab_id FROM members m JOIN auth_accounts a ON a.member_id=m.id AND a.disabled=0
    WHERE m.id=?`).get(id)?.lab_id
  if (typeof home !== 'string') fail('NOT_FOUND')
  return { id, labId: home, teamLabId, expiresAt: '', csrfHash: '' }
}

export function exactOutcomeFile(library: ResearchLibraryService, ref: Ref) {
  const file = library.pageSource(ref.id, ref.version)
  if (file.metadata.sha256 !== ref.sha256) fail('NOT_FOUND')
  return file
}

const compareText = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
const quantities = /\p{N}|[%‰]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|hundred|thousand|million|billion|percent|[a-z]+teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty)\b|[零〇壹贰叁肆伍陆柒捌玖拾佰仟]|(?:[一二两三四五六七八九十百千万亿]+[点位成倍年月日次人份组个件条项万亿%]|百分之|千分之)/iu
const genericSingular = /(?:同|某|任|另)一(?:组|个|份|件|项|条)|\b(?:one of|each one)\b/giu

export function redactOutcomeQuantities(text: string) {
  return text.replace(new RegExp(quantities.source, 'giu'), '［数值］')
}

export function validateOutcomeGuidance(text: string[]) {
  if (text.some(value => quantities.test(compareText(value).replace(genericSingular, '')) ||
    /(?:https?:|file:|[a-z]:[\\/])/iu.test(value))) fail('VALIDATION_ERROR')
}

export function compareOutcomeVersions(library: ResearchLibraryService, before: Ref, after: Ref) {
  exactOutcomeFile(library, before)
  exactOutcomeFile(library, after)
  if (before.sha256 === after.sha256 || (before.id === after.id && after.version <= before.version)) fail('VALIDATION_ERROR')
  const extract = library.db.prepare('SELECT page_number,text FROM research_file_pages WHERE file_id=? AND version=? ORDER BY page_number')
  const passages = (ref: Ref) => extract.all(ref.id, ref.version).flatMap(page =>
    String(page.text).split(/\r?\n/u).flatMap(line => {
      const text = line.trim()
      return text.length >= 2 ? [{ pageNumber: Number(page.page_number), text, normalized: compareText(text) }] : []
    }))
  const old = passages(before)
  const revised = passages(after)
  if (!old.length || !revised.length) return null
  let start = 0
  while (start < old.length && old[start]?.normalized === revised[start]?.normalized) start++
  let oldEnd = old.length - 1, revisedEnd = revised.length - 1
  while (oldEnd >= start && revisedEnd >= start && old[oldEnd]?.normalized === revised[revisedEnd]?.normalized) {
    oldEnd--
    revisedEnd--
  }
  if (revisedEnd < start) return null
  const prior = old[Math.min(start, oldEnd < start ? Math.max(0, start - 1) : oldEnd)]!
  const snippet = revised[start]!
  let difference = 0
  while (difference < prior.text.length && prior.text[difference] === snippet.text[difference]) difference++
  const excerpt = (text: string) => {
    const start = Math.max(0, Math.min(text.length - 65, difference - 100))
    return text.slice(start, start + 440).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '').trim()
  }
  const beforeQuote = excerpt(prior.text)
  const afterQuote = excerpt(snippet.text)
  if (beforeQuote.length < 2 || afterQuote.length < 2 ||
      old.some(item => item.normalized.includes(compareText(afterQuote)))) return null
  return { before: { ...before, pageNumber: prior.pageNumber, quote: beforeQuote },
    after: { ...after, pageNumber: snippet.pageNumber, quote: afterQuote } }
}

function verifyQuotes(library: ResearchLibraryService, input: RevisionInput) {
  const page = library.db.prepare('SELECT text FROM research_file_pages WHERE file_id=? AND version=? AND page_number=?')
  const before = exactOutcomeFile(library, input.before)
  const after = exactOutcomeFile(library, input.after)
  const excerpts = [input.before, input.after].map(ref => {
    const original = page.get(ref.id, ref.version, ref.pageNumber)
    if (!original || !compareText(String(original.text)).includes(compareText(ref.quote))) fail('VALIDATION_ERROR')
    return compareText(ref.quote)
  })
  const beforeDocument = library.db.prepare('SELECT text FROM research_file_pages WHERE file_id=? AND version=?')
    .iterate(input.before.id, input.before.version)
  if (before.metadata.sha256 === after.metadata.sha256 ||
      (input.after.id === input.before.id && input.after.version <= input.before.version) ||
      [...beforeDocument].some(row => compareText(String(row.text)).includes(excerpts[1]!))) fail('VALIDATION_ERROR')
  return after
}

function knownGenerated(db: DatabaseSync, actor: string, ref: Ref) {
  if (db.prepare('SELECT 1 FROM outcome_model_versions WHERE owner_id=? AND sha256=?').get(actor, ref.sha256)) return true
  if (db.prepare('SELECT 1 FROM learned_skill_uses WHERE message_id=? LIMIT 1').get(`workbench-file:${ref.id}:${ref.version}`)) return true
  const locator = `research-library:${ref.id}:v${ref.version}:${ref.sha256}`
  return !!db.prepare(`SELECT 1 FROM personal_work_tasks t
    JOIN chat_messages m ON m.id=json_extract(t.document,'$.resultSources.messageId')
    LEFT JOIN idempotency_results i ON i.command='assistantProjectDecision' AND i.key LIKE 'ready:workbench:%'
      AND json_extract(i.response_json,'$.messageId')=m.id
    JOIN json_each(t.document,'$.resultSources.sources') s
    WHERE json_extract(s.value,'$.locator')=? AND (i.key IS NOT NULL OR json_extract(m.document,'$.origin')='model'
      OR json_extract(t.document,'$.workspaceSetup.automaticEdit.resultMessageId')=m.id) LIMIT 1`).get(locator)
}

export function recordOutcomeRevision(library: ResearchLibraryService, archiveId: string, owner: string, input: RevisionInput, at: string) {
  const { db, actor } = library
  const after = verifyQuotes(library, input)
  if (library.collection(String(after.row.collection_id)).owner_id !== actor.id ||
      (input.origin === 'human' && knownGenerated(db, actor.id, input.after))) fail('FORBIDDEN')
  if (db.prepare('SELECT 1 FROM outcome_revision_evidence WHERE owner_id=? AND actor_id=? AND after_sha256=?')
    .get(owner, actor.id, input.after.sha256)) fail('INVALID_STATE')
  const count = db.prepare('SELECT count(*) n FROM outcome_revision_evidence WHERE archive_id=?').get(archiveId)
  if (Number(count?.n) >= 30) fail('INVALID_STATE')

  const revision = OutcomeRevisionLearning.parse({
    id: randomUUID(), before: input.before, after: input.after, actorId: actor.id, createdAt: at, origin: input.origin,
    adoption: null,
  })
  db.prepare(`INSERT INTO outcome_revision_evidence (id,archive_id,owner_id,actor_id,after_sha256,origin,document,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(revision.id, archiveId, owner, actor.id, input.after.sha256, input.origin, JSON.stringify(revision), at)
  return revision.id
}

export function validateRevisionMethod(draft: Pick<AdoptionInput, 'title' | 'appliesWhen' | 'method'>, revision: OutcomeRevisionLearning) {
  const values = [draft.title, draft.appliesWhen, draft.method]
  validateOutcomeGuidance(values)
  const excerpts = [revision.before.quote, revision.after.quote].map(compareText)
  if (values.some(value => excerpts.some(excerpt => compareText(value).includes(excerpt)))) fail('VALIDATION_ERROR')
}

export function adoptOutcomeRevision(library: ResearchLibraryService, revision: OutcomeRevisionLearning, input: AdoptionInput, at: string) {
  if (revision.adoption || revision.origin !== 'human') fail('INVALID_STATE')
  validateRevisionMethod(input, revision)
  const { db, actor } = library
  if (db.prepare('SELECT 1 FROM outcome_revision_evidence WHERE owner_id=? AND after_sha256=? AND source_id IS NOT NULL')
    .get(actor.id, revision.after.sha256)) fail('INVALID_STATE')
  const { title, appliesWhen, method, rationale } = input
  const sourceId = randomUUID()
  const skillId = randomUUID()
  db.prepare('INSERT INTO library_learning_sources VALUES (?,?,?,1,NULL,?)')
    .run(actor.id, sourceId, '经确认的人工修订', at)
  db.prepare('INSERT INTO learned_skills VALUES (?,?,?,1,1,?)').run(actor.id, skillId, sourceId, at)
  const evidence = '已核验人工修订证据。'
  const fragment = JSON.stringify({
    title, appliesWhen, description: '经修订者对照原件后确认的个人方法。',
    guidelines: [method], examples: [], references: [], evidence, sourceRole: 'checklist',
  })
  const insertFile = db.prepare('INSERT INTO library_learning_files VALUES (?,?,?,?,?,?,0)')
  const insertChunk = db.prepare(`INSERT INTO library_learning_chunks VALUES (?,?,?,0,'','completed',0,0,NULL,?)`)
  const insertContribution = db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,0,?,0,?,?)')
  for (const [position, ref] of Object.entries({ before: revision.before, after: revision.after })) {
    const fileId = randomUUID()
    const relativePath = position === 'before' ? '人工修订/修改前.txt' : '人工修订/修改后.txt'
    insertFile.run(actor.id, sourceId, fileId, ref.sha256, relativePath, ref.sha256)
    insertChunk.run(actor.id, sourceId, fileId, at)
    insertContribution.run(actor.id, sourceId, fileId, skillId, evidence.length, fragment)
  }
  const document = { ...revision, adoption: { title, appliesWhen, method, rationale, skillId, adoptedBy: actor.id, adoptedAt: at } }
  db.prepare('UPDATE outcome_revision_evidence SET document=?,source_id=? WHERE id=?')
    .run(JSON.stringify(document), sourceId, revision.id)
  saveLearnedSkillRevision(db, actor.id, skillId)
  return revision.id
}

function attestActor(db: DatabaseSync, revision: OutcomeRevisionLearning, lab?: string) {
  const actor = activeOutcomeActor(db, revision.actorId, lab)
  if (lab && !hasLabMembership(db, actor.id, lab)) fail('NOT_FOUND')
  const library = new ResearchLibraryService(db, actor)
  const after = library.file(revision.after.id)
  if (revision.origin === 'human' && (library.collection(String(after.collection_id)).owner_id !== actor.id ||
      knownGenerated(db, actor.id, revision.after))) fail('NOT_FOUND')
  library.file(revision.before.id)
  return actor
}

export function outcomeRevisionVisible(library: ResearchLibraryService, revision: OutcomeRevisionLearning,
  taskId?: string, lab?: string) {
  try {
    const editor = attestActor(library.db, revision, lab)
    if (taskId && lab) {
      const task = new Collaboration(library.db, editor).task(taskId)
      if (!groupPlanSourceCurrent(library.db, task.planId, editor.id)) fail('NOT_FOUND')
    }
    exactOutcomeFile(library, revision.before)
    exactOutcomeFile(library, revision.after)
    return true
  } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return false
    throw error
  }
}

export function learningRevisionEvidenceScope(db: DatabaseSync, owner: string, sourceId: string): string | undefined {
  const row = db.prepare(`SELECT json_extract(document,'$.adoption.appliesWhen') scope
    FROM outcome_revision_evidence WHERE owner_id=? AND source_id=?`).get(owner, sourceId)
  return typeof row?.scope === 'string' ? row.scope : undefined
}

export function learningRevisionEvidenceCurrent(db: DatabaseSync, owner: string, sourceId: string) {
  const row = db.prepare(`SELECT a.*,r.document revision_document,r.withdrawn_at revision_withdrawn
    FROM outcome_revision_evidence r JOIN archived_task_outcomes a ON a.id=r.archive_id
    WHERE r.owner_id=? AND r.source_id=?`).get(owner, sourceId)
  if (!row) return true
  if (row.owner_id !== owner || row.withdrawn_at || row.revision_withdrawn || row.allow_revision_learning !== 1) return false
  try {
    const lab = typeof row.lab_id === 'string' ? row.lab_id : undefined
    const actor = activeOutcomeActor(db, owner, lab)
    const library = new ResearchLibraryService(db, actor)
    const revision = OutcomeRevisionLearning.parse(JSON.parse(String(row.revision_document)))
    // Use the library ACL and immutable record directly. A generated artifact
    // can itself record this method later, so provenance traversal here would recurse.
    const exactFile = (ref: Ref) => {
      library.file(ref.id)
      if (!db.prepare(`SELECT 1 FROM research_file_versions WHERE file_id=? AND version=?
        AND json_extract(document,'$.sha256')=?`).get(ref.id, ref.version, ref.sha256)) fail('NOT_FOUND')
    }
    exactFile(revision.before)
    exactFile(revision.after)
    const editor = attestActor(db, revision, lab)
    for (const original of JSON.parse(String(row.source_original_refs)) as Ref[]) exactFile(original)
    if (!lab) return !!db.prepare(`SELECT 1 FROM personal_work_tasks WHERE id=? AND owner_id=?
      AND status='completed' AND version=?`).get(row.task_id!, owner, row.source_version!)
    if (!hasLabMembership(db, owner, lab)) return false
    const c = new Collaboration(db, actor)
    const task = c.task(String(row.task_id))
    const delivery = c.deliverable(String(row.source_id))
    const editorTask = new Collaboration(db, editor).task(task.id)
    if (task.status !== 'completed' || task.reviewerId !== owner || delivery.taskId !== task.id ||
        delivery.review?.decision !== 'accepted' || delivery.review.reviewerId !== owner ||
        delivery.version !== row.source_version || !groupPlanSourceCurrent(db, task.planId, owner) ||
        !groupPlanSourceCurrent(db, editorTask.planId, editor.id)) return false
    const version = db.prepare('SELECT artifact_version FROM deliverable_artifacts WHERE deliverable_id=? AND artifact_id=?')
    for (const id of delivery.artifactRefs) {
      const { model } = c.coordination.artifact(id)
      if (model.version !== (version.get(delivery.id, id)?.artifact_version ?? 1)) return false
    }
    for (const item of delivery.sources) {
      const ref = outcomeOriginalRef(item.locator)
      if (ref) exactFile(ref)
    }
    return true
  } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'INVALID_STATE', 'VERSION_CONFLICT'].includes(error.code)) return false
    throw error
  }
}
