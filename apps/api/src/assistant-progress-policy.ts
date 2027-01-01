import { QuietHours, type ProgressFocus, type ProgressIntensity, type ProgressScopeKind } from '@research-agent-platform/contracts'
import type { DatabaseSync } from 'node:sqlite'
import { cancelProgressContinuations, cancelProgressScopeContinuations, progressContinuationReplySubject } from './assistant-progress-events.js'
import { outsideQuiet } from './personal-followups.js'

export function savedProgressPolicy(db: DatabaseSync, memberId: string) {
  const row = db.prepare('SELECT * FROM assistant_progress_preferences WHERE member_id=?').get(memberId)
  if (row) return { enabled: (row.project_enabled ?? row.enabled) === 1, timeZone: String(row.time_zone),
    quietHours: row.quiet_hours === null ? null : QuietHours.parse(JSON.parse(String(row.quiet_hours))),
    version: Number(row.version) }
}

export function assistantProgressPolicy(db: DatabaseSync, memberId: string, at: number) {
  const row = db.prepare(`SELECT p.*,g.mode,g.learn_from_chat,r.resumed_at,legacy.member_id AS legacy_optout
    FROM members m LEFT JOIN assistant_progress_preferences p ON p.member_id=m.id
    LEFT JOIN assistant_proactive_settings g ON g.member_id=m.id
    LEFT JOIN assistant_progress_reviews r ON r.member_id=m.id
    LEFT JOIN assistant_progress_legacy_optouts legacy ON legacy.member_id=m.id WHERE m.id=?`).get(memberId)
  const legacyMode = (row?.mode ?? 'contextual') === 'contextual'
  const learns = (row?.learn_from_chat ?? 1) === 1
  const independent = row?.project_enabled != null
  const includeChat = learns && (independent || legacyMode)
  const enabled = independent ? row.project_enabled === 1 : (row?.enabled ?? 1) === 1 && legacyMode && learns && !row?.legacy_optout
  const focus: ProgressFocus | null = row?.focus_kind && row.focus_target_id && row.focus_until && Date.parse(String(row.focus_until)) > at
    ? { kind: row.focus_kind as ProgressScopeKind, id: String(row.focus_target_id), until: String(row.focus_until) } : null
  return { enabled, includeChat, focus, intensity: (row?.intensity ?? 'balanced') as ProgressIntensity,
    independent, version: Number(row?.version ?? 0), resumedAt: row?.resumed_at == null ? null : Number(row.resumed_at) }
}

export function progressScope(db: DatabaseSync, memberId: string, kind: ProgressScopeKind, id: string | null) {
  const row = id && db.prepare('SELECT reduced,refused,version,resumed_at FROM assistant_progress_scopes WHERE member_id=? AND kind=? AND target_id=?')
    .get(memberId, kind, id)
  return { reduced: Boolean(row && row.reduced === 1), refused: Boolean(row && row.refused === 1),
    resumedAt: row && row.resumed_at !== null ? Number(row.resumed_at) : null, version: row ? Number(row.version) : 0 }
}

/** Retire the previous plan and queued copies before a new authorization takes effect. */
export function invalidateProgressWork(db: DatabaseSync, memberId: string, at: number, resumed = false) {
  db.prepare(`UPDATE assistant_progress_reviews SET next_at=?,next_check_at=NULL,lease_id=NULL,lease_until=0,
    resumed_at=CASE WHEN ?=1 THEN ? ELSE resumed_at END WHERE member_id=?`).run(at, Number(resumed), at, memberId)
  const ids = 'SELECT message_id FROM assistant_progress_deliveries WHERE member_id=?'
  db.prepare(`UPDATE im_message_outbox SET status='denied',lease_until=NULL
    WHERE operation_id IS NULL AND status IN ('pending','sending') AND message_id IN (${ids})`).run(memberId)
  db.prepare(`UPDATE android_assistant_push_jobs SET status='discarded',lease_id=NULL
    WHERE status='pending' AND message_id IN (${ids})`).run(memberId)
}

const scopedKinds: readonly ProgressScopeKind[] = ['project', 'personal_project', 'topic', 'task', 'personal_task']

function parseProgressSubject(subject: string) {
  const separator = subject.indexOf(':')
  const kind = subject.slice(0, separator) as ProgressScopeKind
  return separator > 0 && scopedKinds.includes(kind) ? { kind, id: subject.slice(separator + 1) } : undefined
}

export function progressRefFeedback(db: DatabaseSync, memberId: string) {
  return new Map(db.prepare('SELECT evidence_ref,stopped,resumed_at FROM assistant_progress_subject_stops WHERE member_id=?')
    .all(memberId).map(row => [String(row.evidence_ref), { stopped: row.stopped === 1,
      resumedAt: row.resumed_at === null ? null : Number(row.resumed_at) }]))
}

export function progressRefStopped(db: DatabaseSync, memberId: string, ref: string) {
  return Boolean(db.prepare('SELECT 1 FROM assistant_progress_subject_stops WHERE member_id=? AND evidence_ref=? AND stopped=1')
    .get(memberId, ref))
}

const stopReply = /^(?:这(?:件事|个(?:话题|项目|任务))[，,\s]*)?(?:请\s*)?(?:(?:别|不要|不用|不必|无需)(?:再|继续)?\s*(?:问(?:我)?|提|跟进|催)|(?:暂停|停止)\s*(?:跟进|追问))(?:这(?:件事|个(?:话题|项目|任务)?))?(?:了|吧)?[\s。！!]*$|^(?:please\s+)?(?:stop (?:following up|asking)|(?:do not|don't) (?:follow up|ask))(?: (?:on|about) (?:this|it))?[\s.!]*$/iu
const resumeReply = /^(?:请\s*)?恢复\s*跟进(?:这(?:件事|个(?:话题|项目|任务)))?(?:吧)?[\s。！!]*$|^(?:please )?resume (?:following up|follow-up)(?: on (?:this|it))?[\s.!]*$/iu

export function applyProgressReply(db: DatabaseSync, memberId: string, conversationId: string, assistantId: string,
  sequence: number, replyId: string | undefined, text: string, at: number) {
  const command = text.normalize('NFKC').trim().replace(/^先\s*/u, '')
  const stopped = stopReply.test(command)
  if (!stopped && !(replyId && resumeReply.test(command))) return
  const stored = db.prepare(`SELECT d.subject_key,json_extract(d.evidence_refs,'$[0]') AS evidence_ref
    FROM assistant_progress_deliveries d
    JOIN im_message_outbox o ON o.message_id=d.message_id AND o.status IN ('sent','mirrored')
    WHERE d.member_id=? AND d.conversation_id=? AND d.assistant_id=?
    AND d.message_id=COALESCE(?,(SELECT id FROM chat_messages WHERE conversation_id=? AND sequence=?))
    AND NOT EXISTS (SELECT 1 FROM chat_message_retractions WHERE message_id=d.message_id)`)
    .get(memberId, conversationId, assistantId, replyId ?? null, conversationId, sequence - 1)
  const target = typeof stored?.evidence_ref === 'string'
    ? { ref: stored.evidence_ref, subject: typeof stored.subject_key === 'string' ? stored.subject_key : undefined }
    : stopped && replyId ? progressContinuationReplySubject(db, memberId, conversationId, replyId, at) : undefined
  if (!target) return
  const subject = target.subject ? parseProgressSubject(target.subject) : undefined
  if (subject) {
    const scope = progressScope(db, memberId, subject.kind, subject.id)
    if (!stopped && !scope.refused) return
    db.prepare(`INSERT INTO assistant_progress_scopes (member_id,kind,target_id,reduced,refused,version,resumed_at) VALUES (?,?,?,?,?,1,?)
      ON CONFLICT(member_id,kind,target_id) DO UPDATE SET reduced=excluded.reduced,refused=excluded.refused,
      version=version+1,resumed_at=excluded.resumed_at`).run(memberId, subject.kind, subject.id, Number(stopped), Number(stopped),
      stopped ? scope.resumedAt : at)
    cancelProgressScopeContinuations(db, memberId, subject.kind, subject.id, at)
  } else {
    const current = db.prepare('SELECT stopped,resumed_at FROM assistant_progress_subject_stops WHERE member_id=? AND evidence_ref=?')
      .get(memberId, target.ref)
    if (!stopped && current?.stopped !== 1) return
    db.prepare(`INSERT INTO assistant_progress_subject_stops(member_id,evidence_ref,stopped,resumed_at) VALUES (?,?,?,?)
      ON CONFLICT(member_id,evidence_ref) DO UPDATE SET stopped=excluded.stopped,resumed_at=excluded.resumed_at`)
      .run(memberId, target.ref, Number(stopped), stopped ? current?.resumed_at ?? null : at)
  }
  cancelProgressContinuations(db, memberId, target.ref, at)
  invalidateProgressWork(db, memberId, at)
  return stopped ? 'stopped' as const : 'resumed' as const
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
