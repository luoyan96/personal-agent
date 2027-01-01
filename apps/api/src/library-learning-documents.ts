import { createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  LearningDocument, type LearningDocumentPurpose, type LearningSourceSync, type RequestFor,
} from '@research-agent-platform/contracts'
import { signingKey } from './auth.js'
import { fail } from './errors.js'
import { sanitizeLearningText } from './library-learning-evidence.js'

type FileInput = LearningSourceSync['upserts'][number]
type Row = Record<string, unknown>
const words = new Intl.Segmenter(undefined,{ granularity:'word' })
const descendantLimit = 40
const referenceFields = `r.source_id,r.file_id,r.revision,r.relative_path,r.uploaded_at,r.latest,r.designation,s.name source_name`

function uniqueTerms(text: string, limit: number) {
  const values = new Set<string>()
  for (const part of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (part.isWordLike && part.segment.length >= 2 && /\p{L}/u.test(part.segment)) values.add(part.segment)
    if (values.size === limit) break
  }
  return [...values]
}

function fingerprint(key: string | Buffer, ownerId: string, type: string, value: unknown) {
  return createHmac('sha256',key).update(JSON.stringify([ownerId,type,value])).digest('hex')
}

function nearTokens(text: string) {
  const compact = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
  const tokens = new Set<string>()
  for (let i=0; i+8<=compact.length; i+=2) tokens.add(compact.slice(i,i+8))
  return [...tokens]
}

function indexedTerms(db: DatabaseSync, ownerId: string, text: string) {
  const key = signingKey(db)
  const safe = sanitizeLearningText(text).replace(/\[本地资料目录\]/gu,'')
  return {
    search: JSON.stringify(uniqueTerms(safe,256).map(term=>fingerprint(key,ownerId,'word',term).slice(0,24))),
    similar: JSON.stringify(nearTokens(safe).map(term=>fingerprint(key,ownerId,'similar',term).slice(0,24)).sort().slice(0,96)),
  }
}

function fileFamily(relativePath: string) {
  const normalized = relativePath.normalize('NFKC').toLowerCase()
  const stem = normalized.replace(/\.[^/.]+$/u,'')
  const family = stem.replace(/(?:[ _.-]*(?:初稿|草稿|修改稿|修订稿|终稿|定稿|参考稿|draft|revised|final|revision[ _.-]*\d+|v\d+(?:\.\d+)*|第[一二三四五六七八九十\d]+版))+$/u,'')
  return family || null
}

export function learningFilePurpose(path: string, observed: string[]): LearningDocumentPurpose {
  const filename = path.split('/').at(-1) ?? ''
  if (/(?:范文|示范|样稿|示例|样例|参考稿|(?:^|[^\p{L}\p{N}])(?:example|sample|specimen)(?=$|[^\p{L}\p{N}]))/iu.test(filename)) return 'example'
  if (observed.includes('template') || /(?:模板|\btemplate\b)/iu.test(filename)) return 'template'
  if (observed.includes('checklist') || /(?:规范|清单|要求|\b(?:requirements?|criteria|checklist|standard)\b)/iu.test(filename)) return 'requirements'
  if (observed.includes('worked_example')) return 'example'
  if (/\.(?:csv|tsv|xlsx|xls|json)$/iu.test(filename) || /(?:原始数据|实验数据|\b(?:measurements|dataset|data)\b)/iu.test(filename)) return 'facts'
  if (/(?:方法|操作指南|\b(?:procedure|guide|method)\b)/iu.test(filename)) return 'method'
  return 'unclassified'
}

function documentContentKey(db: DatabaseSync, ownerId: string, file: FileInput, textDigest: string) {
  return file.originalDigest
    ? fingerprint(signingKey(db),ownerId,'original',[file.originalDigest,textDigest,!!file.truncated])
    : null
}

export function verifyLearningDocumentRevision(db: DatabaseSync, ownerId: string, sourceId: string, file: FileInput, textDigest: string) {
  const previous = db.prepare(`SELECT r.document_id,r.relative_path,r.text_digest,d.truncated,d.content_key
    FROM library_learning_document_references r JOIN library_learning_documents d ON d.owner_id=r.owner_id AND d.id=r.document_id
    WHERE r.owner_id=? AND r.source_id=? AND r.file_id=? AND r.revision=?`).get(ownerId,sourceId,file.id,file.revision)
  if (previous && (previous.relative_path !== file.relativePath || previous.text_digest !== textDigest ||
      previous.truncated !== Number(!!file.truncated) || previous.content_key !== documentContentKey(db,ownerId,file,textDigest)))
    fail('VERSION_CONFLICT')
  return previous
}

// A complete-file fingerprint protects different originals with equal extracts.
// The extract digest separately guarantees that reusable anchors still match.
export function attachLearningDocument(db: DatabaseSync, ownerId: string, sourceId: string, file: FileInput,
  textDigest: string, purpose: LearningDocumentPurpose, at: string) {
  const contentKey = documentContentKey(db,ownerId,file,textDigest)
  const match = contentKey ? db.prepare('SELECT * FROM library_learning_documents WHERE owner_id=? AND content_key=?')
    .get(ownerId,contentKey) : undefined
  const previous = verifyLearningDocumentRevision(db,ownerId,sourceId,file,textDigest)
  if (previous && match && previous.document_id !== match.id) fail('VERSION_CONFLICT')
  const documentId = String(match?.id ?? previous?.document_id ?? randomUUID())
  const existing = match ?? (previous && db.prepare('SELECT * FROM library_learning_documents WHERE owner_id=? AND id=?')
    .get(ownerId,documentId))
  const canonical = !existing?.canonical_source_id
  if (canonical) {
    const {search,similar} = indexedTerms(db,ownerId,file.text)
    db.prepare(`INSERT INTO library_learning_documents VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner_id,id) DO UPDATE SET content_key=excluded.content_key,
        canonical_source_id=excluded.canonical_source_id,canonical_file_id=excluded.canonical_file_id,
        purpose=excluded.purpose,truncated=excluded.truncated,search_terms=excluded.search_terms,
        similarity_terms=excluded.similarity_terms`)
      .run(ownerId,documentId,contentKey,sourceId,file.id,purpose,Number(!!file.truncated),search,similar)
  }
  db.prepare(`INSERT INTO library_learning_document_references
    (owner_id,source_id,file_id,revision,document_id,text_digest,relative_path,family,uploaded_at,latest) VALUES (?,?,?,?,?,?,?,?,?,1)
    ON CONFLICT(owner_id,source_id,file_id,revision) DO UPDATE SET latest=1,uploaded_at=excluded.uploaded_at`)
    .run(ownerId,sourceId,file.id,file.revision,documentId,textDigest,file.relativePath,fileFamily(file.relativePath),at)
  return canonical
}

export function retireLearningReference(db: DatabaseSync, ownerId: string, sourceId: string, fileId: string) {
  db.prepare(`UPDATE library_learning_document_references SET latest=0
    WHERE owner_id=? AND source_id=? AND file_id=? AND latest=1`).run(ownerId,sourceId,fileId)
}

export function canonicalLearningReplacement(db: DatabaseSync, ownerId: string, sourceId: string, fileId: string) {
  const document = db.prepare(`SELECT id FROM library_learning_documents
    WHERE owner_id=? AND canonical_source_id=? AND canonical_file_id=?`).get(ownerId,sourceId,fileId)
  if (!document) return
  const replacement = db.prepare(`SELECT r.source_id,r.file_id,r.relative_path FROM library_learning_document_references r
    JOIN library_learning_files f ON f.owner_id=r.owner_id AND f.source_id=r.source_id AND f.id=r.file_id AND f.revision=r.revision
    JOIN library_learning_sources s ON s.owner_id=r.owner_id AND s.id=r.source_id AND s.revoked_at IS NULL
    WHERE r.owner_id=? AND r.document_id=? AND r.latest=1 ORDER BY r.source_id<>?, r.uploaded_at,r.source_id,r.file_id LIMIT 1`)
    .get(ownerId,String(document.id),sourceId)
  if (replacement) {
    db.prepare(`UPDATE library_learning_documents SET canonical_source_id=?,canonical_file_id=? WHERE owner_id=? AND id=?`)
      .run(String(replacement.source_id),String(replacement.file_id),ownerId,String(document.id))
    return { sourceId:String(replacement.source_id),fileId:String(replacement.file_id),relativePath:String(replacement.relative_path) }
  }
  db.prepare(`UPDATE library_learning_documents SET canonical_source_id=NULL,canonical_file_id=NULL,
    search_terms='[]',similarity_terms='[]' WHERE owner_id=? AND id=?`).run(ownerId,String(document.id))
}

export function forgetLearningDocumentReferences(db: DatabaseSync, ownerId: string, sourceId: string) {
  db.prepare('DELETE FROM library_learning_document_references WHERE owner_id=? AND source_id=?').run(ownerId,sourceId)
  db.prepare(`DELETE FROM library_learning_documents WHERE owner_id=? AND NOT EXISTS (
    SELECT 1 FROM library_learning_document_references r WHERE r.owner_id=? AND r.document_id=library_learning_documents.id
  )`).run(ownerId,ownerId)
}

export function refineLearningDocumentPurpose(db: DatabaseSync, ownerId: string, sourceId: string, fileId: string,
  purpose: LearningDocumentPurpose) {
  db.prepare(`UPDATE library_learning_documents SET purpose=?
    WHERE owner_id=? AND canonical_source_id=? AND canonical_file_id=? AND purpose='unclassified'`)
    .run(purpose,ownerId,sourceId,fileId)
}

function activeSource(db: DatabaseSync, ownerId: string, sourceId: string) {
  const source = db.prepare('SELECT version FROM library_learning_sources WHERE owner_id=? AND id=? AND revoked_at IS NULL')
    .get(ownerId,sourceId)
  if (!source) fail('NOT_FOUND')
  return source
}

function relatedDocuments(db: DatabaseSync, ownerId: string, sourceId: string, documentId: string, similarity: string) {
  return db.prepare(`WITH possible AS (
    SELECT r.document_id id,min(r.relative_path) relative_path,
      max(EXISTS(SELECT 1 FROM library_learning_document_references p
        WHERE p.owner_id=r.owner_id AND p.source_id=r.source_id AND p.document_id=?
          AND (p.file_id=r.file_id OR (p.family IS NOT NULL AND p.family=r.family)))) same_path,
      (SELECT count(*) FROM json_each(d.similarity_terms) a JOIN json_each(?) b ON a.value=b.value) shared,
      max(json_array_length(d.similarity_terms),json_array_length(?)) compared
    FROM library_learning_document_references r
    JOIN library_learning_documents d ON d.owner_id=r.owner_id AND d.id=r.document_id
    WHERE r.owner_id=? AND r.source_id=? AND r.document_id<>?
    GROUP BY r.document_id HAVING max(r.latest)=1 OR same_path
  ) SELECT id,relative_path FROM possible WHERE same_path OR (shared>=16 AND shared*100>=compared*75)
    ORDER BY same_path DESC, shared DESC,id LIMIT 5`)
    .all(documentId,similarity,similarity,ownerId,sourceId,documentId)
    .map(row=>({ id:row.id, relativePath:row.relative_path }))
}

export function readLearningDocuments(db: DatabaseSync, ownerId: string, sourceId: string,
  {after='',limit=100,query}: RequestFor<'learningDocuments'>['query']) {
  activeSource(db,ownerId,sourceId)
  const key = signingKey(db)
  const terms = query ? uniqueTerms(query,16).map(term=>fingerprint(key,ownerId,'word',term).slice(0,24)) : []
  const normalized = query?.normalize('NFKC').toLowerCase().trim() ?? ''
  const purposeLabels: Record<LearningDocumentPurpose,string> = {
    facts:'原始数据 事实 source data facts', template:'模板 版式 template',
    example:'范文 示例 写法 sample example', requirements:'规范 要求 清单 standard requirements checklist',
    method:'方法 经验 指南 method procedure', unclassified:'待归类',
  }
  const labels = JSON.stringify(purposeLabels)
  const paths = query ? uniqueTerms(query,16) : []
  const docs = db.prepare(`SELECT d.* FROM library_learning_documents d
    WHERE d.owner_id=? AND d.id>? AND EXISTS (
      SELECT 1 FROM library_learning_document_references r WHERE r.owner_id=d.owner_id AND r.source_id=? AND r.document_id=d.id
    ) AND (?='' OR EXISTS (
      SELECT 1 FROM library_learning_document_references r WHERE r.owner_id=d.owner_id AND r.source_id=? AND r.document_id=d.id
        AND (instr(lower(r.relative_path),?)>0 OR EXISTS (
          SELECT 1 FROM json_each(?) q WHERE instr(lower(r.relative_path),q.value)>0
        ))
    ) OR EXISTS (
      SELECT 1 FROM json_each(?) q WHERE instr(json_extract(?,'$.'||d.purpose),q.value)>0
    ) OR EXISTS (
      SELECT 1 FROM json_each(d.search_terms) t JOIN json_each(?) q ON q.value=t.value
    )) ORDER BY d.id LIMIT ?`).all(ownerId,after,sourceId,normalized,sourceId,normalized,JSON.stringify(paths),
      JSON.stringify(paths),labels,JSON.stringify(terms),limit)
  const references = db.prepare(`SELECT ${referenceFields},sum(r.latest) OVER () total_latest
    FROM library_learning_document_references r
    JOIN library_learning_sources s ON s.owner_id=r.owner_id AND s.id=r.source_id AND s.revoked_at IS NULL
    WHERE r.owner_id=? AND r.document_id=?
    ORDER BY r.source_id<>?,(?<>'' AND instr(lower(r.relative_path),?)>0) DESC,
      r.latest DESC,r.uploaded_at DESC,r.relative_path,r.source_id,r.file_id LIMIT ?`)
  return docs.map(row => {
    const docRefs = references.all(ownerId,String(row.id),sourceId,normalized,normalized,descendantLimit)
    return LearningDocument.parse({
      id:row.id,purpose:row.purpose,truncated: row.truncated===1,liveSourceCount:docRefs[0]?.total_latest ?? 0,
      references:docRefs.map((ref:Row)=>({
        sourceId:ref.source_id,sourceName:ref.source_name,fileId:ref.file_id,revision:ref.revision,
        relativePath:ref.relative_path,uploadedAt:ref.uploaded_at,latest:ref.latest===1,designation:ref.designation,
      })),
      related:relatedDocuments(db,ownerId,sourceId,String(row.id),String(row.similarity_terms)),
    })
  })
}

export function designateLearningDocument(db: DatabaseSync, ownerId: string, sourceId: string,
  input: RequestFor<'setLearningDocumentDesignation'>['body'], at: string) {
  const source = activeSource(db,ownerId,sourceId)
  if (source.version !== input.expectedVersion) fail('VERSION_CONFLICT')
  const current = db.prepare(`SELECT designation FROM library_learning_document_references
    WHERE owner_id=? AND source_id=? AND file_id=? AND revision=?`).get(ownerId,sourceId,input.fileId,input.revision)
  if (!current) fail('NOT_FOUND')
  if (current.designation === input.designation) return
  db.prepare(`UPDATE library_learning_document_references SET designation=?
    WHERE owner_id=? AND source_id=? AND file_id=? AND revision=?`).run(input.designation,ownerId,sourceId,input.fileId,input.revision)
  db.prepare('UPDATE library_learning_sources SET version=version+1,updated_at=? WHERE owner_id=? AND id=?')
    .run(at,ownerId,sourceId)
}
