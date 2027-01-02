import type { DatabaseSync } from 'node:sqlite'
import type { LearnedSkillCorrection } from '@research-agent-platform/contracts'
import { fail } from './errors.js'

export function learnedSkillRoot(db: DatabaseSync, owner: string, id: string) {
  const row = db.prepare('SELECT skill_id FROM learned_skill_equivalences WHERE owner_id=? AND member_id=?').get(owner,id)
  return row ? String(row.skill_id) : id
}

export function linkLearnedSkillMember(db: DatabaseSync, owner: string, member: string, method: string) {
  const root = learnedSkillRoot(db,owner,method)
  if (member === root) return
  db.prepare('INSERT INTO learned_skill_equivalences VALUES (?,?,?)').run(owner,member,root)
}

export function learnedSkillCorrection(db: DatabaseSync, owner: string, id: string) {
  const result = db.prepare(`SELECT r.correction FROM learned_skill_restorations p JOIN learned_skill_revisions r
    ON r.owner_id=p.owner_id AND r.skill_id=p.skill_id AND r.version=p.revision WHERE p.owner_id=? AND p.skill_id=?`).get(owner,id)
  return result?.correction ? JSON.parse(String(result.correction)) as LearnedSkillCorrection : undefined
}

export function saveLearnedSkillRevision(db: DatabaseSync, owner: string, id: string, correction?: LearnedSkillCorrection) {
  const current = db.prepare('SELECT version,updated_at FROM learned_skills WHERE owner_id=? AND id=?').get(owner,id)
  if (!current) return
  const bases = db.prepare(`SELECT source_id,file_id,revision,skill_id,chunk_start,evidence_start,evidence_end
    FROM learned_skill_current_contributions WHERE owner_id=? AND method_id=? ORDER BY record_id`).all(owner,id)
  if (!bases.length) return
  const snapshot = JSON.stringify(bases.map(row=>[row.source_id,row.file_id,row.revision,row.skill_id,row.chunk_start,row.evidence_start,row.evidence_end]))
  const text = correction ?? learnedSkillCorrection(db,owner,id)
  db.prepare('INSERT OR IGNORE INTO learned_skill_revisions VALUES (?,?,?,?,?,?)')
    .run(owner,id,current.version!,current.updated_at!,snapshot,text ? JSON.stringify(text) : null)
  return current.version as number
}

function pin(db: DatabaseSync, owner: string, id: string, version: number) {
  db.prepare(`INSERT INTO learned_skill_restorations VALUES (?,?,?)
    ON CONFLICT(owner_id,skill_id) DO UPDATE SET revision=excluded.revision`).run(owner,id,version)
}

function nextVersion(db: DatabaseSync, owner: string, id: string) {
  db.prepare('UPDATE learned_skills SET version=version+1,updated_at=? WHERE owner_id=? AND id=?')
    .run(new Date().toISOString(),owner,id)
}

export function correctLearnedSkill(db: DatabaseSync, owner: string, id: string, correction: LearnedSkillCorrection) {
  saveLearnedSkillRevision(db,owner,id)
  nextVersion(db,owner,id)
  const version = saveLearnedSkillRevision(db,owner,id,correction)
  if (!version) fail('VERSION_CONFLICT')
  pin(db,owner,id,version)
}

const validRevisions = `SELECT v.* FROM learned_skill_revisions v WHERE v.owner_id=? AND v.skill_id=?
  AND NOT EXISTS (SELECT 1 FROM json_each(v.basis) x WHERE NOT EXISTS (
    SELECT 1 FROM learned_skill_live_contributions c WHERE c.owner_id=v.owner_id AND c.method_id=v.skill_id
      AND c.source_id=json_extract(x.value,'$[0]') AND c.file_id=json_extract(x.value,'$[1]')
      AND c.revision=json_extract(x.value,'$[2]') AND c.skill_id=json_extract(x.value,'$[3]')
      AND c.chunk_start=json_extract(x.value,'$[4]') AND c.evidence_start=json_extract(x.value,'$[5]')
      AND c.evidence_end=json_extract(x.value,'$[6]')))`

export function learnedSkillRevisionHistory(db: DatabaseSync, owner: string, id: string, live: (sourceId: string) => boolean) {
  return db.prepare(`${validRevisions} ORDER BY v.version DESC LIMIT 40`).all(owner,id)
    .filter(row=>basisCurrent(String(row.basis),live)).map(row=>({
      version:Number(row.version),updatedAt:String(row.updated_at),corrected:row.correction!==null,
    }))
}

function basisCurrent(basis: string, live: (sourceId: string) => boolean) {
  const ids = new Set((JSON.parse(basis) as string[][]).map(entry=>entry[0]!))
  return [...ids].every(live)
}

export function restoreLearnedSkill(db: DatabaseSync, owner: string, id: string, revision: number, live: (sourceId: string) => boolean) {
  const prior = db.prepare(`${validRevisions} AND v.version=?`).get(owner,id,revision)
  if (!prior || !basisCurrent(String(prior.basis),live)) fail('VERSION_CONFLICT')
  saveLearnedSkillRevision(db,owner,id)
  nextVersion(db,owner,id)
  pin(db,owner,id,revision)
}
