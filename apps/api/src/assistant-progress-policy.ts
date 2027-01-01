import { QuietHours, type ProgressScopeKind } from '@research-agent-platform/contracts'
import type { DatabaseSync } from 'node:sqlite'
import { outsideQuiet } from './personal-followups.js'

export function savedProgressPolicy(db: DatabaseSync, memberId: string) {
  const row = db.prepare('SELECT * FROM assistant_progress_preferences WHERE member_id=?').get(memberId)
  if (row) return { enabled: row.enabled === 1, timeZone: String(row.time_zone),
    quietHours: row.quiet_hours === null ? null : QuietHours.parse(JSON.parse(String(row.quiet_hours))),
    version: Number(row.version) }
}

export function progressScope(db: DatabaseSync, memberId: string, kind: ProgressScopeKind, id: string | null) {
  const row = id && db.prepare('SELECT reduced,version FROM assistant_progress_scopes WHERE member_id=? AND kind=? AND target_id=?')
    .get(memberId, kind, id)
  return { reduced: Boolean(row && row.reduced === 1), version: row ? Number(row.version) : 0 }
}

export function followupMessagePaused(db: DatabaseSync, ownerId: string, id: string) {
  return Boolean(db.prepare(`SELECT 1 FROM assistant_relationship_memories r
    WHERE r.owner_id=? AND r.message_id=? AND r.followup_paused=1 AND r.status='active'
    UNION ALL SELECT 1 FROM assistant_progress_scopes p
    WHERE p.member_id=? AND p.reduced=1 AND (
      (p.kind='topic' AND (EXISTS (SELECT 1 FROM assistant_topic_memory_sources m WHERE m.topic_id=p.target_id AND m.message_id=?)
        OR EXISTS (SELECT 1 FROM assistant_topic_entries e WHERE e.topic_id=p.target_id AND e.source_kind='message' AND e.source_id=? AND e.status!='revoked')))
      OR (p.kind='personal_project' AND EXISTS (SELECT 1 FROM assistant_projects a
        WHERE a.work_task_id=p.target_id AND a.owner_id=p.member_id AND (a.source_message_id=?
          OR EXISTS (SELECT 1 FROM json_each(a.document,'$.sourceMessageIds') WHERE value=?))))
    ) LIMIT 1`).get(ownerId, id, ownerId, id, id, id, id))
}

export function followupReady(db: DatabaseSync, ownerId: string, at: number) {
  const policy = savedProgressPolicy(db, ownerId)
  return !policy || policy.enabled && Date.parse(outsideQuiet(at, policy.timeZone, policy.quietHours)) <= at
}

export const defaultProgressQuietHours = { start: '22:00', end: '08:00' }

export function personalProjectFollowupPaused(db: DatabaseSync, ownerId: string, taskId: string, sourceId: string) {
  return savedProgressPolicy(db, ownerId)?.enabled === false ||
    progressScope(db, ownerId, 'personal_project', taskId).reduced ||
    followupMessagePaused(db, ownerId, sourceId)
}

export function taskProjectFollowupPaused(db: DatabaseSync, ownerId: string, taskId: string, labId: string) {
  const project = db.prepare(`WITH RECURSIVE path(id,parent_id,kind) AS (
    SELECT id,parent_id,kind FROM team_task_nodes WHERE lab_id=? AND task_id=?
    UNION SELECT n.id,n.parent_id,n.kind FROM path
      JOIN team_task_nodes n ON n.id=path.parent_id AND n.lab_id=? WHERE path.kind!='project'
  ) SELECT id FROM path WHERE kind='project' LIMIT 1`).get(labId, taskId, labId)
  return Boolean(project && progressScope(db, ownerId, 'project', String(project.id)).reduced)
}
