import { projectInsightRoutes, type ProgressScopeKind, type RequestFor } from '@research-agent-platform/contracts'
import { canonical, instant } from './ai.js'
import { assistantLabDirectory } from './assistant-lab-directory.js'
import { policyFor } from './assistant-greetings.js'
import { defaultProgressQuietHours, progressScope, savedProgressPolicy } from './assistant-progress-policy.js'
import { assistantProject } from './assistant-projects.js'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { fail } from './errors.js'
import { authorizeTeamProject } from './project-analysis-evidence.js'

type StateCommand = Exclude<keyof typeof projectInsightRoutes, 'analyzeTeamProject' | 'assistTeamReview'>
export const projectInsightStateCommands: readonly string[] = [
  'assistantProgressPreferences', 'saveAssistantProgressPreferences', 'assistantProgressScope', 'saveAssistantProgressScope',
  'taskExploration', 'saveTaskExploration', 'publicLabDirectory',
] satisfies StateCommand[]

function ownPersonalTask(chat: ChatService, taskId: string) {
  if (!chat.db.prepare('SELECT 1 FROM personal_work_tasks WHERE id=? AND owner_id=?').get(taskId, chat.c.actor.id)) fail('NOT_FOUND')
}

function authorizeScope(chat: ChatService, kind: ProgressScopeKind, id: string) {
  switch (kind) {
    case 'project': authorizeTeamProject(chat.c, chat.c.labId, id); return
    case 'personal_project': {
      const project = chat.db.prepare('SELECT id FROM assistant_projects WHERE owner_id=? AND work_task_id=?').get(chat.c.actor.id, id)
      if (!project) fail('NOT_FOUND')
      assistantProject(chat, String(project.id))
      return
    }
    case 'task': chat.c.task(id); return
    case 'personal_task': ownPersonalTask(chat, id); return
    case 'topic':
      if (!chat.db.prepare('SELECT 1 FROM assistant_topics WHERE id=? AND owner_id=?').get(id, chat.c.actor.id)) fail('NOT_FOUND')
  }
}

function replay(chat: ChatService, name: StateCommand, resource: string, key: string, input: unknown, write: () => unknown) {
  const { id: actor } = chat.c.actor
  const requestHash = hash(canonical(input))
  const previous = chat.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(actor, name, resource, key)
  if (previous) {
    if (previous.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
    return JSON.parse(String(previous.response_json))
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
      if (name === 'assistantProgressPreferences') {
        const device = chat.db.prepare('SELECT device_time_zone FROM assistant_greetings WHERE member_id=?').get(ownerId)
        const fallback = policyFor(chat.db, ownerId, device?.device_time_zone as string | null ?? null)
        return { data: current ?? { enabled: true, timeZone: fallback.timeZone, quietHours: fallback.quiet ?? defaultProgressQuietHours, version: 0 } }
      }
      const { body, headers } = input as RequestFor<'saveAssistantProgressPreferences'>
      return replay(chat, name, ownerId, headers['Idempotency-Key'], body, () => {
        chat.c.checkVersion(current?.version ?? 0, body.expectedVersion)
        const { expectedVersion, enabled, timeZone, quietHours } = body
        const version = expectedVersion + 1
        chat.db.prepare(`INSERT INTO assistant_progress_preferences VALUES (?,?,?,?,?)
          ON CONFLICT(member_id) DO UPDATE SET enabled=excluded.enabled,time_zone=excluded.time_zone,
          quiet_hours=excluded.quiet_hours,version=excluded.version`)
          .run(ownerId, Number(enabled), timeZone, quietHours && JSON.stringify(quietHours), version)
        invalidateContextualOutreach(chat)
        if (enabled) refreshFollowupQueue(chat)
        return { data: { enabled, timeZone, quietHours, version } }
      })
    }
    case 'assistantProgressScope':
    case 'saveAssistantProgressScope': {
      const { params: { kind, id } } = input as RequestFor<'assistantProgressScope'>
      authorizeScope(chat, kind, id)
      const current = progressScope(chat.db, ownerId, kind, id)
      if (name === 'assistantProgressScope') return { data: current }
      const { body, headers } = input as RequestFor<'saveAssistantProgressScope'>
      return replay(chat, name, `${kind}:${id}`, headers['Idempotency-Key'], body, () => {
        chat.c.checkVersion(current.version, body.expectedVersion)
        const { reduced } = body
        const version = current.version + 1
        chat.db.prepare(`INSERT INTO assistant_progress_scopes VALUES (?,?,?,?,?)
          ON CONFLICT(member_id,kind,target_id) DO UPDATE SET reduced=excluded.reduced,version=excluded.version`)
          .run(ownerId, kind, id, Number(reduced), version)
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
