import { projectInsightRoutes, type ProgressFocus, type ProgressScopeKind, type RequestFor } from '@research-agent-platform/contracts'
import { canonical, instant } from './ai.js'
import { assistantLabDirectory } from './assistant-lab-directory.js'
import { policyFor } from './assistant-greetings.js'
import { cancelProgressContinuations, cancelProgressScopeContinuations } from './assistant-progress-events.js'
import { assistantProgressPolicy, defaultProgressQuietHours, invalidateProgressWork, progressScope, savedProgressPolicy } from './assistant-progress-policy.js'
import { assistantProject } from './assistant-projects.js'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { ApiError, fail } from './errors.js'
import { authorizeTeamProject } from './project-analysis-evidence.js'
import { personalModelRuntime } from './personal-models.js'

type StateCommand = Exclude<keyof typeof projectInsightRoutes, 'analyzeTeamProject' | 'assistTeamReview'>
export const projectInsightStateCommands: readonly string[] = [
  'assistantProgressPreferences', 'saveAssistantProgressPreferences', 'assistantProgressPolicy', 'saveAssistantProgressPolicy',
  'assistantProgressScope', 'saveAssistantProgressScope',
  'taskExploration', 'saveTaskExploration', 'publicLabDirectory',
] satisfies StateCommand[]

function ownPersonalTask(chat: ChatService, taskId: string) {
  const row = chat.db.prepare("SELECT json_extract(document,'$.title') AS title FROM personal_work_tasks WHERE id=? AND owner_id=?")
    .get(taskId, chat.c.actor.id)
  if (!row) fail('NOT_FOUND')
  return String(row.title)
}

function authorizeScope(chat: ChatService, kind: ProgressScopeKind, id: string) {
  switch (kind) {
    case 'project': return authorizeTeamProject(chat.c, chat.c.labId, id).title
    case 'personal_project': {
      const project = chat.db.prepare('SELECT id FROM assistant_projects WHERE owner_id=? AND work_task_id=?').get(chat.c.actor.id, id)
      if (!project) fail('NOT_FOUND')
      return assistantProject(chat, String(project.id)).title
    }
    case 'task': return chat.c.task(id).title
    case 'personal_task': return ownPersonalTask(chat, id)
    case 'topic': {
      const row = chat.db.prepare('SELECT title FROM assistant_topics WHERE id=? AND owner_id=?').get(id, chat.c.actor.id)
      if (!row) fail('NOT_FOUND')
      return String(row.title)
    }
  }
}

function defaultProgressTiming(chat: ChatService) {
  const owner = chat.c.actor.id
  const device = chat.db.prepare('SELECT device_time_zone FROM assistant_greetings WHERE member_id=?').get(owner)
  const fallback = policyFor(chat.db, owner, typeof device?.device_time_zone === 'string' ? device.device_time_zone : null)
  return { timeZone: fallback.timeZone, quietHours: fallback.quiet ?? defaultProgressQuietHours }
}

function visibleProgressFocus(chat: ChatService, focus: ProgressFocus | null) {
  if (!focus || Date.parse(focus.until) <= chat.clock()) return { focus: null, focusTitle: null }
  try { return { focus, focusTitle: authorizeScope(chat, focus.kind, focus.id) } }
  catch (error) {
    if (!(error instanceof ApiError) || !['NOT_FOUND','FORBIDDEN','VERSION_CONFLICT','INVALID_STATE'].includes(error.code)) throw error
    return { focus: null, focusTitle: null }
  }
}

function progressPolicyView(chat: ChatService) {
  const policy = assistantProgressPolicy(chat.db, chat.c.actor.id, chat.clock())
  const saved = savedProgressPolicy(chat.db, chat.c.actor.id)
  const timing = saved ? { timeZone: saved.timeZone, quietHours: saved.quietHours } : defaultProgressTiming(chat)
  const { enabled, includeChat, intensity, version } = policy
  const model = personalModelRuntime(chat.db, chat.c.actor, chat.config)
  const modelStatus = !chat.config.aiEnabled ? 'service_disabled' : model.source !== 'personal' || !model.configurationId ? 'model_missing' :
    model.disabled ? 'model_disabled' : model.enabled ? 'ready' : 'model_unavailable'
  return { enabled, includeChat, intensity, ...visibleProgressFocus(chat, policy.focus), version, ...timing, modelStatus }
}

function replay<T>(chat: ChatService, name: StateCommand, resource: string, key: string, input: unknown, write: () => T): T {
  const { id: actor } = chat.c.actor
  const requestHash = hash(canonical(input))
  const previous = chat.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(actor, name, resource, key)
  if (previous) {
    if (previous.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
    return JSON.parse(String(previous.response_json)) as T
  }
  const result = write()
  chat.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
    .run(actor, name, resource, key, requestHash, JSON.stringify(result), 200, instant())
  return result
}

function refreshFollowupQueue(chat: ChatService, target?: string) {
  const owner = chat.c.actor.id
  const now = chat.clock()
  const at = new Date(now).toISOString()
  chat.db.prepare('UPDATE assistant_progress_reviews SET next_at=min(next_at,?) WHERE member_id=?').run(now, owner)
  chat.db.prepare(`UPDATE assistant_projects SET next_at=min(next_at,?) WHERE owner_id=?
    AND status IN ('active','blocked') AND (? IS NULL OR work_task_id=?)`).run(at, owner, target ?? null, target ?? null)
}

function invalidateContextualOutreach(chat: ChatService) {
  const owner = chat.c.actor.id
  // Contextual greeting drafts may refer to a previously allowed scope. Remove
  // pending copies so a subsequent setting change cannot revive them.
  chat.db.prepare('DELETE FROM assistant_outreach_drafts WHERE member_id=?').run(owner)
  const ids = `SELECT message_id FROM assistant_proactive_deliveries WHERE member_id=? AND context_key IS NOT NULL`
  chat.db.prepare(`UPDATE im_message_outbox SET status='denied',lease_until=NULL
    WHERE operation_id IS NULL AND status IN ('pending','sending') AND message_id IN (${ids})`).run(owner)
  chat.db.prepare(`UPDATE android_assistant_push_jobs SET status='discarded',lease_id=NULL
    WHERE status='pending' AND message_id IN (${ids})`).run(owner)
}

export function runProjectInsightState(chat: ChatService, name: StateCommand, input: RequestFor<StateCommand>) {
  const ownerId = chat.c.actor.id
  switch (name) {
    case 'assistantProgressPreferences':
    case 'saveAssistantProgressPreferences': {
      const current = savedProgressPolicy(chat.db, ownerId)
      if (name === 'assistantProgressPreferences') return { data: current ?? { enabled: true, ...defaultProgressTiming(chat), version: 0 } }
      const { body, headers } = input as RequestFor<'saveAssistantProgressPreferences'>
      return replay(chat, name, ownerId, headers['Idempotency-Key'], body, () => {
        chat.c.checkVersion(current?.version ?? 0, body.expectedVersion)
        const { expectedVersion, enabled, timeZone, quietHours } = body
        const version = expectedVersion + 1
        const at = chat.clock()
        const before = assistantProgressPolicy(chat.db, ownerId, at)
        chat.db.prepare(`INSERT INTO assistant_progress_preferences(member_id,enabled,time_zone,quiet_hours,version) VALUES (?,?,?,?,?)
          ON CONFLICT(member_id) DO UPDATE SET enabled=excluded.enabled,time_zone=excluded.time_zone,
          quiet_hours=excluded.quiet_hours,version=excluded.version,
          project_enabled=CASE WHEN project_enabled IS NOT NULL THEN excluded.enabled ELSE project_enabled END`)
          .run(ownerId, Number(enabled), timeZone, quietHours && JSON.stringify(quietHours), version)
        if (enabled && current?.enabled === false) {
          const legacy = policyFor(chat.db, ownerId, null).settings
          if (legacy.mode === 'contextual' && legacy.learnFromChat) {
            chat.db.prepare('DELETE FROM assistant_progress_legacy_optouts WHERE member_id=?').run(ownerId)
          }
        }
        const after = assistantProgressPolicy(chat.db, ownerId, at)
        invalidateProgressWork(chat.db, ownerId, at, after.enabled && !before.enabled)
        if (before.enabled !== after.enabled) cancelProgressContinuations(chat.db, ownerId, undefined, at)
        invalidateContextualOutreach(chat)
        if (enabled) refreshFollowupQueue(chat)
        return { data: { enabled, timeZone, quietHours, version } }
      })
    }
    case 'assistantProgressPolicy': return { data: progressPolicyView(chat) }
    case 'saveAssistantProgressPolicy': {
      const { body, headers } = input as RequestFor<'saveAssistantProgressPolicy'>
      const result = replay(chat, name, ownerId, headers['Idempotency-Key'], body, () => {
        const at = chat.clock()
        const current = assistantProgressPolicy(chat.db, ownerId, at)
        chat.c.checkVersion(current.version, body.expectedVersion)
        const { enabled, timeZone, quietHours, intensity, focus } = body
        if (focus) {
          authorizeScope(chat, focus.kind, focus.id)
          const expiry = Date.parse(focus.until)
          if (expiry <= at || expiry > at + 30 * 86_400_000) fail('VALIDATION_ERROR')
        }
        chat.db.prepare(`INSERT INTO assistant_progress_preferences(member_id,enabled,time_zone,quiet_hours,version,
          project_enabled,intensity,focus_kind,focus_target_id,focus_until) VALUES (?,1,?,?,?,?,?,?,?,?)
          ON CONFLICT(member_id) DO UPDATE SET time_zone=excluded.time_zone,quiet_hours=excluded.quiet_hours,version=excluded.version,
            project_enabled=excluded.project_enabled,intensity=excluded.intensity,focus_kind=excluded.focus_kind,
            focus_target_id=excluded.focus_target_id,focus_until=excluded.focus_until`).run(ownerId, timeZone,
          quietHours && JSON.stringify(quietHours), current.version + 1, Number(enabled), intensity,
          focus?.kind ?? null, focus?.id ?? null, focus?.until ?? null)
        invalidateProgressWork(chat.db, ownerId, at, enabled && !current.enabled)
        if (current.enabled !== enabled || current.includeChat !== assistantProgressPolicy(chat.db, ownerId, at).includeChat) {
          cancelProgressContinuations(chat.db, ownerId, undefined, at)
          invalidateContextualOutreach(chat)
        }
        return { data: progressPolicyView(chat) }
      })
      return { data: { ...result.data, ...visibleProgressFocus(chat, result.data.focus) } }
    }
    case 'assistantProgressScope':
    case 'saveAssistantProgressScope': {
      const { params: { kind, id } } = input as RequestFor<'assistantProgressScope'>
      authorizeScope(chat, kind, id)
      const current = progressScope(chat.db, ownerId, kind, id)
      if (name === 'assistantProgressScope') return { data: { reduced: current.reduced, version: current.version } }
      const { body, headers } = input as RequestFor<'saveAssistantProgressScope'>
      return replay(chat, name, `${kind}:${id}`, headers['Idempotency-Key'], body, () => {
        chat.c.checkVersion(current.version, body.expectedVersion)
        const { reduced } = body
        const version = current.version + 1
        const at = chat.clock()
        chat.db.prepare(`INSERT INTO assistant_progress_scopes(member_id,kind,target_id,reduced,version,resumed_at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(member_id,kind,target_id) DO UPDATE SET reduced=excluded.reduced,version=excluded.version,
            refused=CASE WHEN excluded.reduced=0 THEN 0 ELSE refused END,resumed_at=excluded.resumed_at`)
          .run(ownerId, kind, id, Number(reduced), version, current.reduced && !reduced ? at : current.resumedAt)
        invalidateProgressWork(chat.db, ownerId, at)
        if (current.reduced !== reduced) cancelProgressScopeContinuations(chat.db, ownerId, kind, id, at)
        invalidateContextualOutreach(chat)
        if (kind === 'personal_project' || kind === 'personal_task') refreshFollowupQueue(chat, id)
        else refreshFollowupQueue(chat)
        return { data: { reduced, version } }
      })
    }
    case 'taskExploration':
    case 'saveTaskExploration': {
      const { params: { id } } = input as RequestFor<'taskExploration'>
      ownPersonalTask(chat, id)
      const row = chat.db.prepare('SELECT document,version FROM task_explorations WHERE task_id=?').get(id)
      if (name === 'taskExploration') return { data: row ? { ...JSON.parse(String(row.document)), version: row.version }
        : { question: '', boundary: '', nextStep: '', finding: '', findingKind: null, version: 0 } }
      const { body, headers } = input as RequestFor<'saveTaskExploration'>
      return replay(chat, name, id, headers['Idempotency-Key'], body, () => {
        const { expectedVersion, ...document } = body
        chat.c.checkVersion(Number(row?.version ?? 0), expectedVersion)
        const version = expectedVersion + 1
        chat.db.prepare(`INSERT INTO task_explorations VALUES (?,?,?)
          ON CONFLICT(task_id) DO UPDATE SET document=excluded.document,version=excluded.version`)
          .run(id, JSON.stringify(document), version)
        return { data: { ...document, version } }
      })
    }
    case 'publicLabDirectory': {
      const { params: { id }, query } = input as RequestFor<'publicLabDirectory'>
      chat.c.sameLab(id)
      const directory = assistantLabDirectory(chat.db, id, ownerId)
      if (!directory) fail('NOT_FOUND')
      const search = (query.search ?? '').normalize('NFKC').toLowerCase()
      const limit = query.limit ?? 30
      const base = { kind: name, id, search, limit }
      const cursor = chat.c.cursor(base, query.cursor)
      const matches = directory.members.filter(member => (!cursor || member.id > cursor.last) &&
        `${member.displayName} ${member.capabilityDescription ?? ''}`.normalize('NFKC').toLowerCase().includes(search))
      const entries = matches.slice(0, limit)
      return { data: entries.map(({ id: memberId, displayName, capabilityDescription }) => ({ id: memberId, displayName, capabilityDescription })),
        nextCursor: matches.length > limit ? chat.c.nextCursor(base, entries.at(-1)!.id) : null }
    }
  }
}
