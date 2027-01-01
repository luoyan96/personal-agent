import { createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  LearnedSkill, LearnedSkillSummary, LearningSource, learningFolderFileLimit, learningListLimit, type LearningSourceSync, type RequestFor,
} from '@research-agent-platform/contracts'
import { signingKey } from './auth.js'
import { fail } from './errors.js'
import { extractedFileEvidence } from './library-learning-evidence.js'
import {
  attachLearningDocument, canonicalLearningReplacement, designateLearningDocument, forgetLearningDocumentReferences,
  learningFilePurpose, readLearningDocuments, retireLearningReference, verifyLearningDocumentRevision,
} from './library-learning-documents.js'
import { correctLearnedSkill, learnedSkillCorrection, learnedSkillRevisionHistory, linkLearnedSkillMember, restoreLearnedSkill, saveLearnedSkillRevision } from './learned-skill-versions.js'
import { learningRevisionEvidenceCurrent, learningRevisionEvidenceScope } from './outcome-revision-evidence.js'

export type LibraryLearningCommand = keyof typeof import('@research-agent-platform/contracts').libraryLearningRoutes
type Row = Record<string, unknown>
type Page = { after?: string; limit?: number }
export const learnedSourceRoles = ['template','instructions','checklist','worked_example'] as const
export type LearnedSourceRole = typeof learnedSourceRoles[number]
export const learningMethodVersion = 4
type Fragment = Pick<LearnedSkill, 'title' | 'description' | 'appliesWhen' | 'guidelines' | 'examples'> & {
  references: Omit<LearnedSkill['references'][number], 'sourceIndexes'>[]
  evidence: string
  sourceRole?: LearnedSourceRole
  writingSystem?: string
  observed?: ReturnType<typeof extractedFileEvidence>['evidence'][number]
}

export type LearnedSkillContribution = Fragment & { start: number; end: number }

const chunkSize = 4_000
const candidateLimit = 12
export const workbenchLearnedCandidateLimit = 24
const evidenceLimit = 8
const termsLimit = 14
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const now = () => new Date().toISOString()
const digest = (db: DatabaseSync, text: string) => createHmac('sha256', signingKey(db)).update(text).digest('hex')

function sourceRow(db: DatabaseSync, ownerId: string, id: string) {
  return db.prepare('SELECT * FROM library_learning_sources WHERE owner_id=? AND id=?').get(ownerId,id)
}

const sourceFiles = `SELECT f.id file_id,coalesce(d.canonical_source_id,f.source_id) queue_source,
    coalesce(d.canonical_file_id,f.id) queue_file
  FROM library_learning_files f
  LEFT JOIN library_learning_document_references r
    ON r.owner_id=f.owner_id AND r.source_id=f.source_id AND r.file_id=f.id AND r.revision=f.revision AND r.latest=1
  LEFT JOIN library_learning_documents d ON d.owner_id=r.owner_id AND d.id=r.document_id
  WHERE f.owner_id=? AND f.source_id=?`

function readSource(db: DatabaseSync, ownerId: string, id: string) {
  const row = sourceRow(db,ownerId,id)
  if (!row) fail('NOT_FOUND')
  const counts = db.prepare(`WITH live AS (${sourceFiles}), files AS (
    SELECT live.file_id, max(status IN ('pending','learning','blocked')) pending,
      max(status='learning' AND available_at>?) learning, max(status='blocked') blocked, max(status='failed') failed
    FROM live JOIN library_learning_chunks c ON c.owner_id=? AND c.source_id=live.queue_source AND c.file_id=live.queue_file
    GROUP BY live.file_id
  )
  SELECT count(*) files, coalesce(sum(pending),0) pending, coalesce(sum(learning),0) learning,
    coalesce(sum(blocked),0) blocked, coalesce(sum(failed AND NOT pending),0) failed,
    coalesce(sum(NOT (pending OR failed)),0) completed FROM files`).get(ownerId,id,Date.now(),ownerId)!
  const skills = db.prepare(`WITH live AS (${sourceFiles}) SELECT count(DISTINCT coalesce(e.skill_id,c.skill_id)) n
    FROM live JOIN learned_skill_contributions c
      ON c.owner_id=? AND c.source_id=live.queue_source AND c.file_id=live.queue_file
    LEFT JOIN learned_skill_equivalences e ON e.owner_id=c.owner_id AND e.member_id=c.skill_id`).get(ownerId,id,ownerId)!
  const learningStatus = row.revoked_at ? 'revoked' : counts.learning ? 'learning' : counts.blocked ? 'blocked'
    : counts.pending ? 'pending' : counts.failed ? 'failed' : 'ready'
  return LearningSource.parse({
    id, name: row.name, version: row.version, status: row.revoked_at ? 'revoked' : 'active', learningStatus,
    failureReason: counts.blocked ? 'model_unavailable' : counts.failed ? 'model_failed' : null,
    fileCount: counts.files, pendingCount: counts.pending, processedCount: counts.completed, failedCount: counts.failed,
    skillCount: skills.n, updatedAt: row.updated_at,
  })
}

function promoteLearningFile(db: DatabaseSync, ownerId: string, sourceId: string, fileId: string, at: string,
  target: NonNullable<ReturnType<typeof canonicalLearningReplacement>>) {
  db.prepare(`INSERT INTO library_learning_chunks
    SELECT owner_id,?,?,start,text,CASE WHEN status='learning' THEN 'pending' ELSE status END,
      CASE WHEN status='learning' THEN max(0,attempts-1) ELSE attempts END,
      CASE WHEN status='learning' THEN 0 ELSE available_at END,NULL,?
    FROM library_learning_chunks WHERE owner_id=? AND source_id=? AND file_id=?`)
    .run(target.sourceId,target.fileId,at,ownerId,sourceId,fileId)
  const from = db.prepare('SELECT relative_path FROM library_learning_files WHERE owner_id=? AND source_id=? AND id=?')
    .get(ownerId,sourceId,fileId)
  const fromName = String(from?.relative_path ?? '').split('/').at(-1)!.slice(0,72)
  const toName = target.relativePath.split('/').at(-1)!.slice(0,72)
  const skills = new Map<string,string>()
  const contributions = db.prepare(`SELECT c.*,s.enabled FROM learned_skill_contributions c JOIN learned_skills s
    ON s.owner_id=c.owner_id AND s.id=c.skill_id WHERE c.owner_id=? AND c.source_id=? AND c.file_id=?`)
    .all(ownerId,sourceId,fileId)
  const insert = db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,?,?,?,?,?)')
  for (const row of contributions) {
    const oldId = String(row.skill_id)
    let id = target.sourceId===sourceId ? oldId : skills.get(oldId)
    if (!id) {
      id = randomUUID()
      db.prepare('INSERT INTO learned_skills VALUES (?,?,?,?,1,?)').run(ownerId,id,target.sourceId,Number(row.enabled),at)
      linkLearnedSkillMember(db,ownerId,id,oldId)
      skills.set(oldId,id)
    }
    const fragment = JSON.parse(String(row.document)) as Fragment
    if (fragment.observed && fromName && fromName!==toName) {
      const title = fragment.title.replace(` · ${fromName}`,` · ${toName}`)
      fragment.observed.title = title
      fragment.references = fragment.references.map(ref=>ref.title===fragment.title ? {...ref,title} : ref)
      fragment.title = title
    }
    insert.run(ownerId,target.sourceId,target.fileId,Number(row.chunk_start),id,Number(row.evidence_start),Number(row.evidence_end),JSON.stringify(fragment))
  }
  db.prepare('UPDATE library_learning_sources SET updated_at=? WHERE owner_id=? AND id=? AND revoked_at IS NULL')
    .run(at,ownerId,target.sourceId)
}

// Transfer the queue only when another authorized byte-identical original
// survives. Old locations and any in-flight result are fenced by deletion.
function removeFile(db: DatabaseSync, ownerId: string, sourceId: string, fileId: string, at: string) {
  retireLearningReference(db,ownerId,sourceId,fileId)
  const target = canonicalLearningReplacement(db,ownerId,sourceId,fileId)
  db.prepare(`UPDATE learned_skills SET version=version+1,updated_at=?
    WHERE owner_id=? AND source_id=? AND id IN (
      SELECT skill_id FROM learned_skill_contributions WHERE owner_id=? AND source_id=? AND file_id=?
    )`).run(at,ownerId,sourceId,ownerId,sourceId,fileId)
  if (target) promoteLearningFile(db,ownerId,sourceId,fileId,at,target)
  return !!db.prepare('DELETE FROM library_learning_files WHERE owner_id=? AND source_id=? AND id=?')
    .run(ownerId,sourceId,fileId).changes
}

function storeFile(db: DatabaseSync, ownerId: string, sourceId: string, file: LearningSourceSync['upserts'][number], at: string) {
  const old = db.prepare('SELECT * FROM library_learning_files WHERE owner_id=? AND source_id=? AND id=?')
    .get(ownerId,sourceId,file.id)
  const textDigest = digest(db,file.text)
  const truncated = file.truncated ? 1 : 0
  if (old?.revision === file.revision) {
    if (old.relative_path !== file.relativePath || old.text_digest !== textDigest || old.truncated !== truncated) fail('VERSION_CONFLICT')
    verifyLearningDocumentRevision(db,ownerId,sourceId,file,textDigest)
    return false
  }
  if (old) removeFile(db,ownerId,sourceId,file.id,at)
  db.prepare('INSERT INTO library_learning_files VALUES (?,?,?,?,?,?,?)')
    .run(ownerId,sourceId,file.id,file.revision,file.relativePath,textDigest,truncated)
  const {queueText,evidence} = extractedFileEvidence(file.relativePath,file.text)
  const purpose = learningFilePurpose(file.relativePath,evidence.map(item=>item.role))
  if (!attachLearningDocument(db,ownerId,sourceId,file,textDigest,purpose,at)) return true
  const save = db.prepare("INSERT INTO library_learning_chunks VALUES (?,?,?,?,?,'pending',0,0,NULL,?)")
  const chunks: { start:number; end:number }[] = []
  for (let start = 0; start < queueText.length;) {
    let end = Math.min(start + chunkSize,queueText.length)
    if (end < queueText.length) {
      // Prefer a paragraph or line boundary without silently skipping text.
      const paragraph = queueText.lastIndexOf('\n',end-1)
      if (paragraph >= start+chunkSize/2) end = paragraph + 1
      else if (/[\uD800-\uDBFF]/.test(queueText[end-1]!)) end--
    }
    const piece = queueText.slice(start,end)
    if (piece.trim()) {
      save.run(ownerId,sourceId,file.id,start,piece,at)
      chunks.push({start,end})
    }
    start = end
  }
  for (const observed of evidence) {
    if (purpose==='example' && observed.role!=='worked_example') continue
    const anchor = observed.quotes[0]!
    const chunk = chunks.find(item=>anchor.start>=item.start && anchor.start<item.end)
    if (!chunk) continue
    const category = digest(db,JSON.stringify(['observed-file-evidence-v1',file.id,observed.role]))
    const existing = db.prepare('SELECT skill_id FROM learned_skill_categories WHERE owner_id=? AND source_id=? AND category_key=?')
      .get(ownerId,sourceId,category)
    const id = existing ? String(existing.skill_id) : randomUUID()
    if (!existing) {
      db.prepare('INSERT INTO learned_skills VALUES (?,?,?,1,1,?)').run(ownerId,id,sourceId,at)
      db.prepare('INSERT INTO learned_skill_categories VALUES (?,?,?,?)').run(ownerId,sourceId,category,id)
    }
    const document: Fragment = {
      title:observed.title,description:observed.selectionDescription,
      appliesWhen:observed.selectionDescription,guidelines:observed.wordSectionHeaders ?? [observed.summary],examples:[],
      references:[{title:observed.title,text:observed.summary}],evidence:anchor.excerpt,sourceRole:observed.role,observed,
    }
    db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,?,?,?,?,?)')
      .run(ownerId,sourceId,file.id,chunk.start,id,anchor.start,anchor.end,JSON.stringify(document))
  }
  return true
}

function syncSource(db: DatabaseSync, ownerId: string, id: string, input: LearningSourceSync) {
  const old = sourceRow(db,ownerId,id), at = now()
  if (old?.revoked_at) fail('INVALID_STATE')
  if ((old?.version ?? 0) !== input.expectedVersion) fail('VERSION_CONFLICT')
  if (!old) db.prepare('INSERT INTO library_learning_sources VALUES (?,?,?,1,NULL,?)').run(ownerId,id,input.name,at)
  let changed = input.name !== old?.name
  for (const fileId of input.removeIds) retireLearningReference(db,ownerId,id,fileId)
  for (const file of input.upserts) changed = storeFile(db,ownerId,id,file,at) || changed
  for (const fileId of input.removeIds) changed = removeFile(db,ownerId,id,fileId,at) || changed
  const total = db.prepare('SELECT count(*) n FROM library_learning_files WHERE owner_id=? AND source_id=?').get(ownerId,id)
  if (Number(total?.n)>learningFolderFileLimit) fail('FILE_EXTRACTION_LIMIT')
  if (old && changed) {
    db.prepare('UPDATE library_learning_sources SET name=?,version=version+1,updated_at=? WHERE owner_id=? AND id=?')
      .run(input.name,at,ownerId,id)
  }
}

function revokeSource(db: DatabaseSync, ownerId: string, id: string, expectedVersion: number) {
  const old = sourceRow(db,ownerId,id)
  const at = now()
  if ((old?.version ?? 0) !== expectedVersion) fail('VERSION_CONFLICT')
  if (!old) {
    db.prepare("INSERT INTO library_learning_sources VALUES (?,?,'已撤销的资料',1,?,?)").run(ownerId,id,at,at)
    return
  }
  if (old.revoked_at) return
  db.prepare(`UPDATE library_learning_sources SET name='已撤销的资料',version=version+1,revoked_at=?,updated_at=?
    WHERE owner_id=? AND id=?`).run(at,at,ownerId,id)
  db.prepare('UPDATE learned_skills SET version=version+1,updated_at=? WHERE owner_id=? AND source_id=?').run(at,ownerId,id)
  const files = db.prepare('SELECT id FROM library_learning_files WHERE owner_id=? AND source_id=?').all(ownerId,id)
  for (const file of files) removeFile(db,ownerId,id,String(file.id),at)
  forgetLearningDocumentReferences(db,ownerId,id)
  db.prepare('DELETE FROM learned_skill_categories WHERE owner_id=? AND source_id=?').run(ownerId,id)
}

function retrySource(db: DatabaseSync, ownerId: string, id: string, expectedVersion: number) {
  const old = sourceRow(db,ownerId,id)
  if (!old) fail('NOT_FOUND')
  if (old.revoked_at) fail('INVALID_STATE')
  if (old.version !== expectedVersion) fail('VERSION_CONFLICT')
  const at = now()
  const result = db.prepare(`WITH live AS (${sourceFiles})
    UPDATE library_learning_chunks SET status='pending',attempts=0,available_at=0,claim_id=NULL,updated_at=?
    WHERE owner_id=? AND (source_id,file_id) IN (SELECT queue_source,queue_file FROM live)
      AND (status IN ('pending','blocked','failed') OR (status='learning' AND available_at<=?))`)
    .run(ownerId,id,at,ownerId,Date.now())
  if (result.changes) db.prepare('UPDATE library_learning_sources SET updated_at=? WHERE owner_id=? AND id=?').run(at,ownerId,id)
}

const catalog = `SELECT s.id,c.source_id,s.version,s.enabled,s.updated_at,
    json_patch(c.document,coalesce(r.correction,'{}')) document,c.file_id,c.record_id primary_record,
    json_extract(c.document,'$.sourceRole') primary_role,
    (SELECT json_group_array(DISTINCT evidence.source_id) FROM learned_skill_current_contributions evidence
      WHERE evidence.owner_id=s.owner_id AND evidence.method_id=s.id) sources
  FROM learned_skills s
  JOIN auth_accounts a ON a.member_id=s.owner_id AND a.disabled=0
  LEFT JOIN learned_skill_restorations p ON p.owner_id=s.owner_id AND p.skill_id=s.id
  LEFT JOIN learned_skill_revisions r ON r.owner_id=p.owner_id AND r.skill_id=p.skill_id AND r.version=p.revision
  JOIN learned_skill_current_contributions c ON c.record_id=(
    SELECT fragment.record_id FROM learned_skill_current_contributions fragment
    WHERE fragment.owner_id=s.owner_id AND fragment.method_id=s.id
    ORDER BY CASE json_extract(fragment.document,'$.sourceRole') WHEN 'template' THEN 0 WHEN 'worked_example' THEN 2 ELSE 1 END,
      CASE WHEN json_extract(fragment.document,'$.sourceRole')='template' THEN fragment.record_id ELSE -fragment.record_id END LIMIT 1
  )
  WHERE s.owner_id=?`

const sourceIds = (row:Row) => JSON.parse(String(row.sources)) as string[]
const catalogSourceCurrent = (db:DatabaseSync, owner:string, row:Row) => sourceIds(row).every(id=>learningRevisionEvidenceCurrent(db,owner,id))

function summary(db: DatabaseSync, owner: string, row: Row): LearnedSkillSummary {
  const { title,description,appliesWhen } = JSON.parse(String(row.document)) as Fragment
  const ids = sourceIds(row)
  return LearnedSkillSummary.parse({
    id:row.id, sourceId:row.source_id, version:row.version, title, description, appliesWhen,
    ...(ids.length>1 ? {sourceIds:ids} : {}),
    ...(learningRevisionEvidenceScope(db,owner,String(row.source_id)) ? {reviewedRevision:true} : {}),
    enabled:row.enabled === 1, updatedAt:row.updated_at,
  })
}

function catalogRow(db: DatabaseSync, ownerId: string, id: string, version?: number, enabled = false) {
  const row = db.prepare(`${catalog} AND s.id=? AND (? IS NULL OR s.version=?) AND (?=0 OR s.enabled=1)`)
    .get(ownerId,id,version??null,version??null,Number(enabled))
  return row && catalogSourceCurrent(db,ownerId,row) ? row : undefined
}

export function learnedQueryTerms(query: string) {
  return [...new Set([...segmenter.segment(query.slice(0,8_000).toLowerCase())]
    .filter(part => part.isWordLike && part.segment.length > 1).map(part => part.segment))].slice(0,termsLimit)
}

function candidateSkills(db: DatabaseSync, ownerId: string, query = '', sourceId: string | null = null) {
  const terms = learnedQueryTerms(query)
  const score = ['0',...terms.map(() => 'min(instr(lower(document),?),1)')].join('+')
  return db.prepare(`WITH candidate AS (${catalog} AND ((? IS NULL AND s.enabled=1) OR
      (? IS NOT NULL AND json_extract(c.document,'$.methodVersion')=?)))
    SELECT *, ${score} score FROM candidate ORDER BY score DESC,source_id<>?,updated_at DESC,id LIMIT ?`)
    .all(ownerId,sourceId,sourceId,learningMethodVersion,...terms,sourceId,candidateLimit*3)
    .filter(row=>catalogSourceCurrent(db,ownerId,row) && (!sourceId || sourceIds(row).every(id=>!learningRevisionEvidenceScope(db,ownerId,id))))
    .slice(0,candidateLimit)
}

export function listActiveLearnedSkills(db: DatabaseSync, ownerId: string, query?: string) {
  return candidateSkills(db,ownerId,query).map(row=>summary(db,ownerId,row))
}

export function workbenchLearnedSkillCandidates(db: DatabaseSync, ownerId: string, query: string, observedSources?: string[]) {
  const terms = learnedQueryTerms(query)
  const searchable = "lower(json_extract(document,'$.title') || ' ' || json_extract(document,'$.description') || ' ' || json_extract(document,'$.appliesWhen'))"
  const score = ['0',...terms.map(() => `min(instr(${searchable},?),1)`)].join('+')
  const observedOnly = observedSources ? ` AND c.source_id IN (SELECT value FROM json_each(?))
    AND json_type(c.document,'$.observed') IS NOT NULL
    AND json_extract(c.document,'$.sourceRole') IN ('checklist','worked_example')` : ''
  return db.prepare(`WITH candidates AS (${catalog} AND s.enabled=1${observedOnly}), scored AS (
    SELECT *, ${score} score, json_extract(document,'$.sourceRole') source_role,
      json_type(document,'$.observed') IS NOT NULL observed FROM candidates
  ), files AS (
    SELECT *, row_number() OVER (PARTITION BY source_role,source_id,file_id ORDER BY observed DESC,score DESC,updated_at DESC,id) file_position
    FROM scored
  ), roles AS (
    SELECT *, row_number() OVER (PARTITION BY source_role ORDER BY file_position,observed DESC,score DESC,updated_at DESC,id) role_position
    FROM files
  ) SELECT roles.*, f.revision, (SELECT group_concat(DISTINCT json_extract(c.document,'$.sourceRole'))
    FROM learned_skill_current_contributions c WHERE c.owner_id=f.owner_id AND c.method_id=roles.id) source_roles,
    NOT EXISTS (SELECT 1 FROM learned_skill_current_contributions c WHERE c.owner_id=f.owner_id
      AND c.method_id=roles.id AND (c.file_id<>roles.file_id OR c.source_id<>roles.source_id)) single_file
    FROM roles JOIN library_learning_files f ON f.owner_id=? AND f.source_id=roles.source_id AND f.id=roles.file_id
    ORDER BY role_position,score DESC,roles.updated_at DESC,roles.id LIMIT ?`)
    .all(ownerId,...(observedSources ? [JSON.stringify(observedSources)] : []),...terms,ownerId,workbenchLearnedCandidateLimit*3)
    .filter(row=>catalogSourceCurrent(db,ownerId,row)).slice(0,workbenchLearnedCandidateLimit)
    .map(row=>{
      const {sourceRole,guidelines,observed} = JSON.parse(String(row.document)) as Fragment
      return { ...summary(db,ownerId,row),sourceRole,sourceRoles:learnedSourceRoles.filter(role => String(row.source_roles??'').split(',').includes(role)),
        observed:!!observed,wordStructure:!!observed?.wordSectionHeaders, fileOrigin:JSON.stringify([row.source_id,row.file_id,row.revision]),
        observedPreview:observed && !observed.wordSectionHeaders ? observed.quotes.slice(0,2).map(quote=>quote.excerpt) : undefined,
        templateOrigin:sourceRole==='template' ? JSON.stringify([row.source_id,row.file_id,row.revision]) : undefined,
        templateGuidelines:sourceRole==='template' ? guidelines.slice(0,4) : undefined, singleFile:row.single_file===1 }
    })
}

export function learningSkillCandidates(db: DatabaseSync, ownerId: string, sourceId: string, query: string) {
  return candidateSkills(db,ownerId,query,sourceId).map(row=>({
    ...summary(db,ownerId,row),
    sourceRole:(JSON.parse(String(row.document)) as Fragment).sourceRole,
  }))
}

export function learnedSkillCategoryKey(db: DatabaseSync, title: string, methodVersion?: number) {
  const normalized = title.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim()
  return digest(db,methodVersion ? `${methodVersion}\n${normalized}` : normalized)
}

function unique<T>(items: T[], max: number) {
  const values = new Map(items.map(item => [JSON.stringify(item),item]))
  return [...values.values()].slice(0,max)
}

function detail(db: DatabaseSync, ownerId: string, skill: LearnedSkillSummary, primaryRecord: number) {
  const records = db.prepare(`WITH contributors AS (
    SELECT c.*, c.record_id recent, json_extract(c.document,'$.sourceRole') role,
      row_number() OVER (PARTITION BY c.source_id,c.file_id ORDER BY c.record_id DESC) file_position
    FROM learned_skill_current_contributions c
    WHERE c.owner_id=? AND c.method_id=?
  ), coverage AS (
    SELECT *, row_number() OVER (PARTITION BY role ORDER BY file_position,recent DESC) role_position FROM contributors
  ) SELECT * FROM coverage ORDER BY recent<>?,role_position>1,
    CASE role WHEN 'template' THEN 0 WHEN 'worked_example' THEN 2 ELSE 1 END,file_position,recent DESC LIMIT ?`)
    .all(ownerId,skill.id,primaryRecord,evidenceLimit)
  if (!records.length) return undefined
  const fragments = records.map(record => JSON.parse(String(record.document)) as Fragment)
  const correction = learnedSkillCorrection(db,ownerId,skill.id)
  const primary = fragments[0]!
  const sharesWritingSystem = (fragment: Fragment) => !primary.writingSystem || fragment.writingSystem === primary.writingSystem
  const compatible = fragments.filter(sharesWritingSystem)
  const methods = compatible.filter(fragment => fragment.sourceRole !== 'worked_example')
  let remainingQuotes = evidenceLimit
  const anchored = records.flatMap((record,index)=>{
    const fragment = fragments[index]!
    const quotes = fragment.observed?.quotes ?? [{start:Number(record.evidence_start),end:Number(record.evidence_end),excerpt:fragment.evidence}]
    const included = quotes.slice(0,remainingQuotes-(records.length-index-1))
    remainingQuotes -= included.length
    return included.map(({start,end,excerpt})=>({index,source:{fileId:record.file_id,revision:record.revision,relativePath:record.relative_path,start,end,
      ...(record.source_id!==skill.sourceId ? {sourceId:record.source_id} : {})},
      excerpt,role:fragment.sourceRole}))
  })
  const skillDetail = LearnedSkill.parse({
    ...skill,
    guidelines: correction?.guidelines ?? unique((methods.length ? methods : compatible).flatMap(fragment => fragment.guidelines),16),
    examples: correction ? [] : unique(compatible.flatMap(fragment => fragment.examples),8),
    references: correction ? [] : fragments.flatMap((fragment,index) => !sharesWritingSystem(fragment) ? [] : fragment.references.map(reference => ({
      ...reference, sourceIndexes:anchored.flatMap((item,anchor)=>item.index===index ? [anchor] : []),
    })).filter(reference=>reference.sourceIndexes.length)).slice(0,8),
    sources: anchored.map(item=>item.source),
  })
  return { skillDetail, sourceExcerpts:anchored.map(item=>item.excerpt), sourceRoles:anchored.map(item=>item.role),
    observed:primary.observed,corrected:!!correction }
}

export function getActiveLearnedSkill(db: DatabaseSync, ownerId: string, id: string, expectedVersion: number) {
  // Verify version again after assembling. Callers can use their own
  // transaction to bind validation to dispatch or to a published artifact.
  const row = catalogRow(db,ownerId,id,expectedVersion,true)
  if (!row) return undefined
  const skill = detail(db,ownerId,summary(db,ownerId,row),Number(row.primary_record))
  return skill && catalogRow(db,ownerId,id,expectedVersion,true)
    ? { ...skill.skillDetail, sourceExcerpts:skill.sourceExcerpts, sourceRoles:skill.sourceRoles,
      sourceRole:(JSON.parse(String(row.document)) as Fragment).sourceRole, observed:skill.observed,corrected:skill.corrected }
    : undefined
}

function readSkill(db: DatabaseSync, ownerId: string, id: string, full: boolean) {
  const row = catalogRow(db,ownerId,id)
  if (!row) fail('NOT_FOUND')
  const skill = summary(db,ownerId,row)
  return full ? detail(db,ownerId,skill,Number(row.primary_record))?.skillDetail ?? fail('NOT_FOUND') : skill
}

function setEnabled(db: DatabaseSync, ownerId: string, id: string, input: RequestFor<'setLearnedSkillEnabled'>['body']) {
  const old = catalogRow(db,ownerId,id)
  if (!old) fail('NOT_FOUND')
  if (old.version !== input.expectedVersion) fail('VERSION_CONFLICT')
  if (old.enabled === Number(input.enabled)) return
  saveLearnedSkillRevision(db,ownerId,id)
  db.prepare('UPDATE learned_skills SET enabled=?,version=version+1,updated_at=? WHERE owner_id=? AND id=?')
    .run(Number(input.enabled),now(),ownerId,id)
}

function write(db: DatabaseSync, ownerId: string, command: string, id: string, key: string, body: unknown, mutate: () => void) {
  const requestHash = digest(db,JSON.stringify(body))
  const old = db.prepare('SELECT request_hash FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(ownerId,command,id,key)
  if (old) {
    if (old.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
    return
  }
  mutate()
  // Replay rechecks live ownership and returns current state. Never persist
  // the submitted extract or an obsolete authorization in a retry receipt.
  db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
    .run(ownerId,command,id,key,requestHash,'{}',200,now())
}

export function runLibraryLearning(db: DatabaseSync, ownerId: string, command: LibraryLearningCommand, input: RequestFor<LibraryLearningCommand>) {
  const { after = '', limit = learningListLimit } = input.query as Page
  if (command === 'learningSources') {
    return { data:db.prepare(`SELECT s.id FROM library_learning_sources s WHERE s.owner_id=? AND s.id>?
      AND NOT EXISTS(SELECT 1 FROM outcome_revision_evidence r WHERE r.owner_id=s.owner_id AND r.source_id=s.id)
      ORDER BY s.id LIMIT ?`)
      .all(ownerId,after,limit).map(row => readSource(db,ownerId,String(row.id))) }
  }
  if (command === 'learnedSkills') {
    const data:LearnedSkillSummary[] = []
    for (const row of db.prepare(`${catalog} AND s.id>? ORDER BY s.id`).iterate(ownerId,after)) {
      if (catalogSourceCurrent(db,ownerId,row)) data.push(summary(db,ownerId,row))
      if (data.length===limit) break
    }
    return {data}
  }
  const { id } = input.params as { id: string }
  if (learningRevisionEvidenceScope(db,ownerId,id)) fail('NOT_FOUND')
  if (command === 'learningSource') return { data:readSource(db,ownerId,id) }
  if (command === 'learningDocuments')
    return { data:readLearningDocuments(db,ownerId,id,input.query as RequestFor<'learningDocuments'>['query']) }
  if (command === 'learnedSkill') return { data:readSkill(db,ownerId,id,true) }
  const sourceCurrent = (sourceId:string) => learningRevisionEvidenceCurrent(db,ownerId,sourceId)
  if (command === 'learnedSkillRevisions') {
    if (!catalogRow(db,ownerId,id)) fail('NOT_FOUND')
    return {data:learnedSkillRevisionHistory(db,ownerId,id,sourceCurrent)}
  }
  const key = input.headers['Idempotency-Key']!
  write(db,ownerId,command,id,key,input.body,() => {
    if (command === 'syncLearningSource') syncSource(db,ownerId,id,input.body as RequestFor<'syncLearningSource'>['body'])
    else if (command === 'revokeLearningSource') revokeSource(db,ownerId,id,(input.body as RequestFor<'revokeLearningSource'>['body']).expectedVersion)
    else if (command === 'retryLearningSource') retrySource(db,ownerId,id,(input.body as RequestFor<'retryLearningSource'>['body']).expectedVersion)
    else if (command === 'setLearningDocumentDesignation')
      designateLearningDocument(db,ownerId,id,input.body as RequestFor<'setLearningDocumentDesignation'>['body'],now())
    else if (command === 'setLearnedSkillEnabled') setEnabled(db,ownerId,id,input.body as RequestFor<'setLearnedSkillEnabled'>['body'])
    else {
      const row = catalogRow(db,ownerId,id)
      if (!row) fail('NOT_FOUND')
      const change = input.body as RequestFor<'correctLearnedSkill'>['body'] | RequestFor<'restoreLearnedSkill'>['body']
      if (row.version!==change.expectedVersion) fail('VERSION_CONFLICT')
      if ('correction' in change) {
        // A reviewer-adopted method must be amended through its evidence review.
        if (sourceIds(row).some(sourceId=>learningRevisionEvidenceScope(db,ownerId,sourceId))) fail('FORBIDDEN')
        correctLearnedSkill(db,ownerId,id,change.correction)
      } else restoreLearnedSkill(db,ownerId,id,change.revision,sourceCurrent)
    }
  })
  const updatedSkill = command === 'setLearnedSkillEnabled' || command === 'correctLearnedSkill' || command === 'restoreLearnedSkill'
  return { data:updatedSkill ? readSkill(db,ownerId,id,false) : readSource(db,ownerId,id) }
}
