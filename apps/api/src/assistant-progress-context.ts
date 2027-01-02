import { createHash } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { AssistantMemory, ChatMessage, TeamTaskDraft, type ProgressFocus, type ScheduleModel } from '@research-agent-platform/contracts'
import { privateConversation } from './assistant-greetings.js'
import { handleAssistantMemory } from './assistant-memories.js'
import { assertAssistantProjectSources } from './assistant-projects.js'
import { isResearchContinuation } from './assistant-research-continuation.js'
import {
  completedAfter, privateRelationshipMessage, readRelationshipMemory, relationshipSourceSuppressed, relationshipSubjectClosed, safeRelationshipText,
} from './assistant-relationship-memory.js'
import type { ChatService } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { Collaboration } from './collaboration.js'
import { ApiError, fail } from './errors.js'
import { hasLabMembership, selectedLab } from './lab-access.js'
import { listPersonalPreferences, preferenceSourceCurrent } from './personal-preferences.js'
import { currentTeamParticipant } from './task-progress.js'
import { personalWork } from './workspace.js'
import { followupMessagePaused, progressRefFeedback, progressRefStopped, progressScope } from './assistant-progress-policy.js'
import { projectTaskEvidence } from './project-analysis-evidence.js'
import { effectiveRulesContext, ruleVersions, taskRuleProjectIds } from './constitution-context.js'
import { topicEntryVisibility } from './assistant-topics.js'
import { topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import type { StoredEntry } from './topic-store.js'

export type AssistantProgressEvidence = {
  ref: string
  kind: 'personal_task' | 'team_task' | 'team_project' | 'private_chat' | 'memory' | 'outreach'
  updatedAt: string
  title?: string
  text?: string
  status?: string
  projectTitle?: string
  assignment?: 'unassigned' | 'proposed' | 'invited' | 'self' | 'other'
  dueAt?: string
  dueDate?: string
  timeZone?: string
  checkpoint?: string
  progress?: { text: string; updatedAt: string }[]
  projectFacts?: string[]
  dependencyBlocked?: boolean
  focused?: true
  reducedFollowup?: true
  speaker?: 'owner' | 'assistant'
  replyToRef?: string
  subjectRefs?: string[]
  relatedTaskRefs?: string[]
  taskDelivery?: { revision: number; status: 'submitted' | 'accepted' | 'changes_requested'; updatedAt: string; summary?: string }
}

export type AssistantProgressContext = { now: string; evidence: AssistantProgressEvidence[]; fingerprint: string;
  rules?:{text:string;versions:string[]}; sources?: Record<string, ProgressSource> }
type ProgressSource = { taskId?: string; topicId?: string; messageId?: string; projectId?: string; recordId?: string; subject?: string;
  resumedAt?: number | null; dependencyAcceptedAt?: string }
type ProgressHint = Pick<ProgressSource, 'taskId' | 'topicId' | 'messageId' | 'projectId' | 'recordId'>
type ProgressHints = Record<keyof ProgressHint, string[]>
type Row = Record<string, SQLOutputValue>
type Versioned = { item: AssistantProgressEvidence; version?: unknown; ruleProjects?:string[]; source?: ProgressSource }
type RefSource = AssistantProgressEvidence['kind'] | 'team_draft'

const day = 86_400_000
const maxEvidenceBytes = 24 * 1024
const iso = (at: number) => new Date(at).toISOString()
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function assistantProgressEvidenceRef(memberId: string, source: RefSource, id: string) {
  return 'p_' + digest([memberId, source, id]).slice(0, 24)
}

const sensitive = /身份证|护照|社保|住址|门牌|手机号|银行卡|银行账户|健康状况|病史|病历|处方|怀孕|宗教信仰|政治观点|性取向|未公开数据|保密数据|\b(?:passport|social security|street address|phone number|bank account|credit card|medical history|diagnos(?:is|ed)|prescription|pregnan(?:t|cy)|sexual orientation|religious beliefs|confidential data|private[-_ ]key)\b/iu
const phoneNumber = /\+?\d[\d ()-]{8,}\d/u

function excerpt(value: unknown, limit: number) {
  if (typeof value !== 'string' || !safeRelationshipText(value) || sensitive.test(value) ||
    phoneNumber.test(value.replace(/\b\d{4}-\d{2}-\d{2}\b/gu, ''))) return undefined
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') || undefined
}

function readable<T>(read: () => T): T | undefined {
  try { return read() } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'VERSION_CONFLICT', 'INVALID_STATE'].includes(error.code)) return undefined
    throw error
  }
}

function ref(chat: ChatService, source: RefSource, id: SQLOutputValue) {
  return assistantProgressEvidenceRef(chat.c.actor.id, source, String(id))
}

function taskProgress(chat: ChatService, scope: 'personal' | 'team', taskId: string) {
  // Authorization has already been checked by the caller. Read excerpts only,
  // omitting reference URLs, author identifiers and attachment data.
  const column = scope === 'personal' ? 'personal_task_id' : 'team_task_id'
  const entries = chat.db.prepare(`SELECT id,text,updated_at,version FROM task_progress_entries
    WHERE ${column}=? ORDER BY updated_at DESC,id LIMIT 2`).all(taskId)
  const visible = entries.flatMap(row => {
    const text = excerpt(row.text, 105)
    return text ? [{ text, updatedAt: String(row.updated_at), id: row.id, version: row.version }] : []
  })
  return {
    progress: visible.map(({ text, updatedAt }) => ({ text, updatedAt })),
    progressVersions: visible.map(({ id, version }) => [id, version]),
  }
}

function ownerMessage(chat: ChatService, conversationId: string, messageId: string) {
  if (isMessageRetracted(chat, messageId) || relationshipSourceSuppressed(chat, messageId) ||
    followupMessagePaused(chat.db, chat.c.actor.id, messageId) ||
    progressRefStopped(chat.db, chat.c.actor.id, ref(chat, 'private_chat', messageId))) return undefined
  const message = readable(() => chat.projectedMessage(messageId))
  return message?.conversationId === conversationId && message.origin === 'human' &&
    message.senderContactId === chat.human().id ? message : undefined
}

function recentlyFollowed(chat: ChatService, reference: string, at: number) {
  return Boolean(chat.db.prepare(`SELECT 1 FROM assistant_progress_deliveries d
    JOIN im_message_outbox outbound ON outbound.message_id=d.message_id AND outbound.status IN ('sent','mirrored')
    WHERE d.member_id=? AND d.created_at>=?
    AND (EXISTS (SELECT 1 FROM assistant_progress_receipts r WHERE r.message_id=d.message_id AND r.evidence_ref=?)
      OR EXISTS (SELECT 1 FROM json_each(d.evidence_refs) WHERE value=?)) LIMIT 1`)
    .get(chat.c.actor.id, iso(at - 7 * day), reference, reference))
}

function prefer<T>(rows: T[], preferred: ReadonlySet<string>, getRef: (row: T) => string) {
  return preferred.size ? rows.sort((a, b) => Number(preferred.has(getRef(b))) - Number(preferred.has(getRef(a)))) : rows
}

function personalEvidence(chat: ChatService, conversationId: string, at: number, focus: ProgressFocus | null, preferred: ReadonlySet<string>,
  hints: ProgressHints): Versioned[] {
  const rows = chat.db.prepare(`SELECT w.id,w.version,p.id AS project_id,p.version AS project_version,
      json_extract(p.document,'$.dueDate') AS project_date,json_extract(p.document,'$.dueAt') AS project_instant,
      json_extract(p.document,'$.timeZone') AS project_zone
    FROM personal_work_tasks w LEFT JOIN assistant_projects p ON p.work_task_id=w.id AND p.owner_id=w.owner_id
    WHERE w.owner_id=? AND w.status='active' AND json_extract(w.document,'$.expandedTeamTaskId') IS NULL
    AND (p.id IS NULL OR p.status IN ('active','awaiting_review','blocked')
      AND NOT EXISTS (SELECT 1 FROM assistant_project_events e WHERE e.project_id=p.id AND e.event_key='tracking-stopped'))
    ORDER BY w.id IN (SELECT value FROM json_each(?)) DESC,w.id IS ? DESC,max(w.updated_at,COALESCE(p.updated_at,'')) DESC,w.id LIMIT 12`)
    .all(chat.c.actor.id, JSON.stringify(hints.taskId), focus?.kind === 'personal_task' || focus?.kind === 'personal_project' ? focus.id : null)
  const result: Versioned[] = []
  for (const row of prefer(rows, preferred, row => ref(chat, 'personal_task', row.id!))) {
    if (result.length === 6) break
    const task = readable(() => personalWork(chat, String(row.id)))
    if (!task || task.summaryOnly || ['cancelled', 'completed'].includes(task.status)) continue
    const project = progressScope(chat.db, chat.c.actor.id, 'personal_project', row.project_id ? task.id : null)
    if (project.reduced) continue
    const taskRef = ref(chat, 'personal_task', task.id)
    const scope = progressScope(chat.db, chat.c.actor.id, 'personal_task', task.id)
    if (scope.refused || scope.reduced && recentlyFollowed(chat, taskRef, at)) continue
    if (task.workbenchJob?.failure === 'authority_changed' || task.workbenchJob?.failure === 'execution_stopped' ||
      task.turnId && chat.db.prepare("SELECT 1 FROM chat_turns WHERE id=? AND status='cancelled'").get(task.turnId)) continue
    if (task.sourceMessageId && !ownerMessage(chat, task.sourceConversationId ?? conversationId, task.sourceMessageId)) continue
    if (row.project_id && !readable(() => { assertAssistantProjectSources(chat, String(row.project_id)); return true })) continue
    const title = excerpt(task.title, 95)
    if (!title) continue
    const { progress, progressVersions } = taskProgress(chat, 'personal', task.id)
    result.push({
      item: {
        ref: taskRef, kind: 'personal_task', status: task.status, title,
        ...(scope.reduced ? { reducedFollowup: true } : {}),
        text: excerpt(task.notes || task.goal, 160),
        dueAt: row.project_instant ? String(row.project_instant) : undefined,
        dueDate: task.dueDate ?? (row.project_date ? String(row.project_date) : undefined),
        timeZone: row.project_zone ? String(row.project_zone) : undefined,
        progress, updatedAt: [task.updatedAt, ...progress.map(entry => entry.updatedAt)].sort().at(-1)!,
      },
      version: [row.version, row.project_version, task.result?.messageId, progressVersions],
      source: { taskId: task.id, projectId: row.project_id ? task.id : undefined, messageId: task.sourceMessageId ?? undefined,
        subject: `${row.project_id ? 'personal_project' : 'personal_task'}:${task.id}`,
        resumedAt: Math.max(scope.resumedAt ?? 0, project.resumedAt ?? 0) || null },
    })
  }
  return result
}

function teamProject(chat: ChatService, labId: string, node: string | null, task: string | null) {
  return chat.db.prepare(`WITH RECURSIVE path(id,parent_id,title,kind,version) AS (
      SELECT id,parent_id,title,kind,version FROM team_task_nodes WHERE lab_id=? AND (id=? OR task_id=?)
      UNION
      SELECT parent.id,parent.parent_id,parent.title,parent.kind,parent.version
      FROM path JOIN team_task_nodes parent ON parent.id=path.parent_id AND parent.lab_id=? WHERE path.kind!='project'
  ) SELECT id,title,version FROM path WHERE kind='project' LIMIT 1`).get(labId, node, task, labId)
}

function deadlineFields(schedule: ScheduleModel): Partial<AssistantProgressEvidence> {
  const deadline = [schedule.hardDeadline, schedule.committed].find(date => date?.confirmed)?.value
  const checkpoint = schedule.checkpoint
  return {
    dueAt: deadline?.kind === 'instant' ? deadline.at : undefined,
    dueDate: deadline?.kind === 'date' ? deadline.date : undefined,
    timeZone: deadline?.kind === 'date' ? deadline.timezone : undefined,
    checkpoint: checkpoint?.kind === 'instant' ? checkpoint.at : checkpoint?.date,
  }
}

function teamEvidence(chat: ChatService, c: Collaboration, labId: string, at: number, relatedIds: string[], focus: ProgressFocus | null,
  preferred: ReadonlySet<string>, hints: ProgressHints): Versioned[] {
  const projects = chat.db.prepare("SELECT target_id,reduced,resumed_at FROM assistant_progress_scopes WHERE member_id=? AND kind='project'").all(c.actor.id)
  const paused = new Set(projects.filter(row => row.reduced === 1).map(row => String(row.target_id)))
  const resumed = new Map(projects.map(row => [String(row.target_id), row.resumed_at === null ? null : Number(row.resumed_at)]))
  const refused = new Set(chat.db.prepare("SELECT target_id FROM assistant_progress_scopes WHERE member_id=? AND kind='task' AND refused=1")
    .all(c.actor.id).map(row => String(row.target_id)))
  const projectsPaused = (project: ReturnType<typeof teamProject>) => Boolean(project && paused.has(String(project.id)))
  const projectFocus = focus?.kind === 'project' ? chat.db.prepare(`WITH RECURSIVE project_nodes(id,task_id) AS (
    SELECT id,task_id FROM team_task_nodes WHERE lab_id=? AND id=? AND kind='project'
    UNION SELECT n.id,n.task_id FROM team_task_nodes n JOIN project_nodes p ON n.parent_id=p.id WHERE n.lab_id=? AND n.kind!='project'
  ) SELECT id,task_id FROM project_nodes`).all(labId, focus.id, labId) : []
  // Team-tree grants and collaboration task grants are distinct. The former
  // permits team drafts; the latter permits a member's live task projection.
  const drafts = chat.db.prepare(`SELECT id,title,draft,version,created_at FROM team_task_nodes
    WHERE lab_id=? AND kind='task' AND task_id IS NULL AND created_by=?
    ORDER BY id IN (SELECT value FROM json_each(?)) DESC,id IN (SELECT value FROM json_each(?)) DESC,created_at DESC,id LIMIT 8`)
    .all(labId, c.actor.id, JSON.stringify(hints.recordId), JSON.stringify(projectFocus.map(row => row.id)))
  const draftItems = prefer(drafts, preferred, row => ref(chat, 'team_draft', row.id!)).flatMap((row): Versioned[] => {
    const title = excerpt(row.title, 95)
    if (!title) return []
    const draft = TeamTaskDraft.parse(JSON.parse(String(row.draft)))
    const project = teamProject(chat, labId, String(row.id), null)
    if (projectsPaused(project)) return []
    const deadline = draft.deadline
    return [{
      item: {
        ref: ref(chat, 'team_draft', row.id!), kind: 'team_task', status: 'draft', title,
        text: excerpt(draft.goal ?? draft.deliverable, 160), projectTitle: excerpt(project?.title, 70),
        assignment: draft.memberId ? 'proposed' : 'unassigned', updatedAt: String(row.created_at),
        dueAt: deadline?.kind === 'instant' ? deadline.at : undefined,
        dueDate: deadline?.kind === 'date' ? deadline.date : undefined,
        timeZone: deadline?.kind === 'date' ? deadline.timezone : undefined,
      },
      version: [row.version, project?.version], ruleProjects:project?[String(project.id)]:[],
      source: { recordId: String(row.id), projectId: project ? String(project.id) : undefined,
        resumedAt: project ? resumed.get(String(project.id)) : undefined },
    }]
  }).slice(0, 4)

  const visible = c.visible('mine')
  const linked = JSON.stringify([...new Set([...relatedIds, ...hints.taskId])])
  const rows = chat.db.prepare(`SELECT t.id,acl.access,t.created_at ${visible.sql}
    AND t.status<>'cancelled' AND (t.status<>'completed' OR t.id IN (SELECT value FROM json_each(?)))
    ORDER BY t.id IN (SELECT value FROM json_each(?)) DESC,t.id IN (SELECT value FROM json_each(?)) DESC,t.id IN (SELECT value FROM json_each(?)) DESC,
      json_extract(t.document,'$.updatedAt') DESC,t.id LIMIT 12`)
    .all(...visible.values, linked, JSON.stringify(hints.taskId),
      JSON.stringify(focus?.kind === 'task' ? [focus.id] : projectFocus.map(row => row.task_id)), linked)
  const taskItems: Versioned[] = []
  for (const row of prefer(rows, preferred, row => ref(chat, 'team_task', row.id!))) {
    if (taskItems.length === 6) break
    const id = String(row.id)
    const project = teamProject(chat, labId, null, id)
    if (projectsPaused(project)) continue
    const common = { ref: ref(chat, 'team_task', id), kind: 'team_task' as const, projectTitle: excerpt(project?.title, 70) }
    const scope = progressScope(chat.db, c.actor.id, 'task', id)
    if (scope.refused || scope.reduced && recentlyFollowed(chat, common.ref, at)) continue
    const projectId = project ? String(project.id) : undefined
    const source: ProgressSource = { taskId: id, projectId, subject: `task:${id}`,
      resumedAt: Math.max(scope.resumedAt ?? 0, (projectId && resumed.get(projectId)) || 0) || null }
    if (row.access !== 'full') {
      const summary = readable(() => c.summary(id))
      const title = excerpt(summary?.title, 95)
      if (!summary?.pendingInvitation || !title) continue
      taskItems.push({
        item: {
          ...common, title, status: summary.visibleStatus, text: excerpt(summary.summary, 160),
          ...(scope.reduced ? { reducedFollowup: true } : {}),
          assignment: 'invited', updatedAt: String(row.created_at), ...deadlineFields(summary.schedule),
        },
        version: [summary.version, summary.pendingInvitation.version, project?.version], source,
      })
      continue
    }
    const task = readable(() => c.task(id))
    const title = excerpt(task?.title, 95)
    if (!task || !title || !currentTeamParticipant(task, c.actor.id)) continue
    const pending = chat.db.prepare("SELECT version FROM assignments WHERE task_id=? AND status='pending' AND role='lead'").get(id)
    const { progress, progressVersions } = taskProgress(chat, 'team', id)
    const pausedTaskIds = new Set(task.dependencies.filter(edge => refused.has(edge.taskId) ||
      paused.size && c.coordination.canReadDependency(edge.taskId) && projectsPaused(teamProject(chat, labId, null, edge.taskId))).map(edge => edge.taskId))
    const facts = project || task.dependencies.length ? projectTaskEvidence(c, task, iso(at), pausedTaskIds) : undefined
    const visible = project ? c.visible('lab') : undefined
    const downstream = visible && project ? chat.db.prepare(`SELECT t.id ${visible.sql} AND acl.access='full'
      AND EXISTS(SELECT 1 FROM task_dependencies e WHERE e.task_id=t.id AND e.upstream_id=?) ORDER BY t.id LIMIT 3`)
      .all(...visible.values, id).flatMap(row => {
        const nextId = String(row.id)
        if (refused.has(nextId) || projectsPaused(teamProject(chat, labId, null, nextId))) return []
        const next = projectTaskEvidence(c, c.task(nextId), iso(at))
        return next.edges.filter(edge => edge.taskId === id)
      }) : []
    const projectFacts = project && facts && [facts.task.detail, ...facts.edges.slice(0, 3).map(edge => edge.detail), ...downstream.map(edge => edge.detail)]
      .flatMap(fact => excerpt(fact, 180) ?? [])
    const blocked = facts?.edges.some(edge => !edge.available && edge.phase !== 'reference')
    if (facts?.complete && facts.edges.length && !blocked) {
      // Upstream acceptance can release a dependency without writing the downstream task.
      const acceptance = chat.db.prepare(`SELECT json_extract(r.document,'$.at') AS accepted_at
        FROM deliverables d JOIN reviews r ON r.deliverable_id=d.id
        WHERE d.task_id=? AND d.revision=? AND json_extract(r.document,'$.decision')='accepted'`)
      source.dependencyAcceptedAt = facts.edges.flatMap(edge => {
        if (edge.phase === 'reference' || edge.acceptedRevision === null) return []
        const at = acceptance.get(edge.taskId, edge.acceptedRevision)?.accepted_at
        return typeof at === 'string' ? [at] : []
      }).sort().at(-1)
    }
    const latest = c.teamCoordination.latestDelivery(id)
    const delivery = latest && readable(() => c.deliverable(String(latest.id)))
    taskItems.push({
      item: {
        ...common, title, status: task.status, text: excerpt(task.blocker?.reason ?? task.goal, 160),
        ...(scope.reduced ? { reducedFollowup: true } : {}),
        ...(projectFacts?.length ? { projectFacts } : {}),
        ...(blocked ? { dependencyBlocked: true } :
          facts?.complete || !task.dependencies.length ? { dependencyBlocked: false } : {}),
        ...(delivery ? { taskDelivery: { revision: delivery.revision, status: delivery.review?.decision ?? 'submitted',
          updatedAt: delivery.review?.at ?? delivery.submittedAt, summary: excerpt(delivery.summary, 150) } } : {}),
        assignment: task.leadId ? task.leadId === c.actor.id ? 'self' : 'other' : pending ? 'invited' : 'unassigned',
        updatedAt: [task.updatedAt, ...progress.map(entry => entry.updatedAt)].sort().at(-1)!,
        ...deadlineFields(task.schedule), progress,
      },
      version: [task.version, pending?.version, project?.version, progressVersions, facts?.version, downstream, delivery?.id, delivery?.version],
      ruleProjects:taskRuleProjectIds(chat.db,task), source,
    })
  }
  const emptyProjects = chat.db.prepare(`SELECT n.id,n.title,n.version,n.created_at FROM team_task_nodes n
    WHERE n.lab_id=? AND n.kind='project' AND n.created_by=?
    AND NOT EXISTS (SELECT 1 FROM team_task_nodes child WHERE child.lab_id=n.lab_id AND child.parent_id=n.id)
    ORDER BY n.id IN (SELECT value FROM json_each(?)) DESC,n.id IS ? DESC,n.created_at DESC,n.id LIMIT 2`)
    .all(labId, c.actor.id, JSON.stringify(hints.projectId), focus?.kind === 'project' ? focus.id : null).flatMap((row): Versioned[] => {
    if (paused.has(String(row.id))) return []
    const title = excerpt(row.title, 95)
    return title ? [{
      item: { ref: ref(chat, 'team_project', row.id!), kind: 'team_project', status: 'empty_project', title, updatedAt: String(row.created_at) },
      version: row.version, ruleProjects:[String(row.id)],
      source: { projectId: String(row.id), subject: `project:${row.id}`, resumedAt: resumed.get(String(row.id)) },
    }] : []
  })
  return [...draftItems, ...taskItems, ...emptyProjects]
}

function closedWorkSource(chat: ChatService, messageId: string, includeExpansion = true) {
  return !!chat.db.prepare(`SELECT 1 FROM personal_work_tasks w WHERE w.owner_id=?
    AND (json_extract(w.document,'$.sourceMessageId')=? OR w.source_turn_id IN (
      SELECT t.id FROM chat_turns t WHERE t.owner_id=? AND (
        json_extract(t.document,'$.inputMessageId')=?
        OR EXISTS (SELECT 1 FROM json_each(t.request_json,'$.continuous.messageIds') WHERE value=?)
      )
    ))
    AND (w.status IN ('cancelled','completed') OR (?=1 AND json_extract(w.document,'$.expandedTeamTaskId') IS NOT NULL) OR EXISTS (
      SELECT 1 FROM assistant_projects p WHERE p.work_task_id=w.id AND (
        p.status IN ('cancelled','completed') OR EXISTS (
          SELECT 1 FROM assistant_project_events e WHERE e.project_id=p.id AND e.event_key='tracking-stopped'
        )
      )
    )) LIMIT 1`).get(chat.c.actor.id, messageId, chat.c.actor.id, messageId, messageId, Number(includeExpansion))
}

function replyRef(chat: ChatService, conversationId: string, messageId: string) {
  const link = chat.db.prepare(`SELECT original.id,
      (EXISTS (SELECT 1 FROM assistant_progress_deliveries d WHERE d.message_id=original.id)
      OR EXISTS (SELECT 1 FROM assistant_proactive_deliveries d WHERE d.message_id=original.id AND d.context_key IS NOT NULL)) AS outreach
    FROM chat_message_relations r JOIN chat_messages original ON original.id=r.reply_to_id
    WHERE r.message_id=? AND original.conversation_id=?`).get(messageId, conversationId)
  if (!link || isMessageRetracted(chat, String(link.id)) || relationshipSourceSuppressed(chat, String(link.id))) return undefined
  return ref(chat, link.outreach ? 'outreach' : 'private_chat', link.id!)
}

function chatEvidence(chat: ChatService, conversationId: string, assistantId: string, now: number, questionSources: Set<string>,
  preferred: ReadonlySet<string>, hints: ProgressHints): Versioned[] {
  const messages = JSON.stringify(hints.messageId)
  const rows = chat.db.prepare(`SELECT id,document FROM chat_messages
    WHERE conversation_id=? AND (json_extract(document,'$.createdAt')>=? OR id IN (SELECT value FROM json_each(?)))
    AND ((json_extract(document,'$.origin')='human' AND json_extract(document,'$.senderContactId')=?)
      OR (json_extract(document,'$.origin')='model' AND json_extract(document,'$.senderContactId')=?))
    AND NOT EXISTS (SELECT 1 FROM chat_message_retractions WHERE message_id=chat_messages.id)
    AND NOT EXISTS (SELECT 1 FROM assistant_progress_deferred d WHERE d.reply_message_id=chat_messages.id)
    ORDER BY id IN (SELECT value FROM json_each(?)) DESC,sequence DESC LIMIT 24`)
    .all(conversationId, iso(now - 14 * day), messages, chat.human().id, assistantId, messages)
  return prefer(rows, preferred, row => ref(chat, 'private_chat', row.id!)).flatMap((row): Versioned[] => {
    const raw = ChatMessage.parse(JSON.parse(String(row.document)))
    if (raw.resources.length || raw.actionIds.length || raw.files?.length) return []
    if (followupMessagePaused(chat.db, chat.c.actor.id, raw.id)) return []
    const message = readable(() => chat.projectedMessage(raw.id))
    if (!message || message.files?.length) return []
    const owner = raw.origin === 'human'
    const ordinary = privateRelationshipMessage(chat, message, { excludePageContext: true })
    if (!ordinary &&
      !(owner && privateRelationshipMessage(chat, message, { excludePageContext: true, completionOnly: true }))) return []
    const text = excerpt(message.text, 180)
    if (!text || raw.text !== message.text) return []
    const closed = owner && (closedWorkSource(chat, message.id) || relationshipSubjectClosed(chat, conversationId, assistantId, '', message.id))
    return [{
      item: {
        ref: ref(chat, 'private_chat', message.id), kind: 'private_chat', speaker: owner ? 'owner' : 'assistant',
        updatedAt: message.createdAt, text, status: !owner || !ordinary || closed || questionSources.has(message.id) ? 'context' : undefined,
        replyToRef: replyRef(chat, conversationId, message.id),
      },
      source: { messageId: message.id },
    }]
  }).slice(0, 8)
}

function preferenceRecords(chat: ChatService, conversationId: string, preferred: ReadonlySet<string>): Versioned[] {
  const effective = listPersonalPreferences(chat, 'confirmed')
  return prefer(effective, preferred, preference => ref(chat, 'memory', preference.id)).flatMap((preference): Versioned[] => {
    if (preference.conflict || preference.scope !== 'general' || preference.automaticHabit ||
      preference.source.kind !== 'manual' && (preference.source.kind !== 'message' || !preference.source.id ||
        !ownerMessage(chat, conversationId, preference.source.id))) return []
    const text = excerpt(preference.content, 155)
    if (!text) return []
    return [{
      item: {
        ref: ref(chat, 'memory', preference.id), kind: 'memory', status: 'preference',
        title: excerpt(preference.topic, 85), text, updatedAt: preference.updatedAt,
      },
      version: preference.version,
      source: { recordId: preference.id, messageId: preference.source.kind === 'message' ? preference.source.id ?? undefined : undefined },
    }]
  }).slice(0, 4)
}

function noteRecords(chat: ChatService, conversationId: string, preferred: ReadonlySet<string>, hints: ProgressHints): Versioned[] {
  const rows = chat.db.prepare(`SELECT id FROM assistant_memories WHERE owner_id=? AND scope='personal'
    AND type IN ('commitment','decision') AND status='confirmed' AND conflict=0 AND source_kind IN ('manual','message')
    ORDER BY id IN (SELECT value FROM json_each(?)) DESC,updated_at DESC,id LIMIT 10`).all(chat.c.actor.id, JSON.stringify(hints.recordId))
  return prefer(rows, preferred, row => ref(chat, 'memory', row.id!)).flatMap((row): Versioned[] => {
    const record = readable(() => AssistantMemory.parse((handleAssistantMemory(chat, 'assistantMemory', {
      params: { id: String(row.id) }, query: {}, headers: {}, body: null,
    }) as { data: unknown }).data))
    if (!record || record.scope !== 'personal' || record.status !== 'confirmed' || record.conflict || !preferenceSourceCurrent(chat, record) ||
      record.payload.type === 'commitment' && record.payload.state !== 'open' ||
      record.source.kind === 'message' && (!record.source.id || !ownerMessage(chat, conversationId, record.source.id) ||
        closedWorkSource(chat, record.source.id))) return []
    const title = excerpt(record.topic, 85), text = excerpt(record.summary, 155)
    if (!title || !text) return []
    return [{
      item: {
        ref: ref(chat, 'memory', record.id), kind: 'memory', status: record.type, title, text, updatedAt: record.updatedAt,
        dueAt: record.payload.type === 'commitment' ? record.payload.dueAt ?? undefined : undefined,
      },
      version: record.version,
      source: { recordId: record.id, messageId: record.source.kind === 'message' ? record.source.id ?? undefined : undefined },
    }]
  }).slice(0, 3)
}

type Question = Versioned & { sourceId?: string; teamIds: string[]; personalIds: string[] }

function questionLinks(chat: ChatService, source: ChatMessage | undefined, sourceTaskId?: string) {
  const taskIds = source ? chat.db.prepare(`SELECT json_extract(resource.value,'$.ref.id') AS id FROM chat_messages message,
    json_each(message.document,'$.resources') resource WHERE message.id=? AND json_extract(resource.value,'$.kind')='task'`)
    .all(source.id).map(row => String(row.id)) : []
  const personal = source ? chat.db.prepare(`SELECT id,json_extract(document,'$.expandedTeamTaskId') AS team_id FROM personal_work_tasks w
    WHERE w.owner_id=? AND (json_extract(w.document,'$.sourceMessageId')=? OR w.source_turn_id IN (
      SELECT t.id FROM chat_turns t WHERE t.owner_id=w.owner_id AND (
        json_extract(t.document,'$.inputMessageId')=? OR EXISTS(SELECT 1 FROM json_each(t.request_json,'$.continuous.messageIds') WHERE value=?))))
    ORDER BY updated_at DESC,id LIMIT 4`).all(chat.c.actor.id, source.id, source.id, source.id) : []
  const teamIds = [...new Set([...taskIds, ...personal.flatMap(row => row.team_id ? [String(row.team_id)] : []), ...(sourceTaskId ? [sourceTaskId] : [])])]
  return { teamIds, personalIds: personal.filter(row => !row.team_id).map(row => String(row.id)) }
}

function topicQuestions(chat: ChatService, conversationId: string, assistantId: string, focus: ProgressFocus | null, hints: ProgressHints) {
  type QuestionRow = StoredEntry & { topic_id: string; version: number; updated_at: string; topic_title: string; topic_state: string }
  const rows = chat.db.prepare(`SELECT e.*,t.title AS topic_title,t.state AS topic_state FROM assistant_topic_entries e
    JOIN assistant_topics t ON t.id=e.topic_id WHERE t.owner_id=? AND t.assistant_id=? AND e.section='open_question'
    ORDER BY e.id IN (SELECT value FROM json_each(?)) DESC,t.id IS ? DESC,
      t.id IN (SELECT value FROM json_each(?)) DESC,e.updated_at DESC,e.id`)
    .iterate(chat.c.actor.id, assistantId, JSON.stringify(hints.recordId), focus?.kind === 'topic' ? focus.id : null,
      JSON.stringify(hints.topicId)) as Iterable<QuestionRow>
  const visibility = topicEntryVisibility(chat), questions: Question[] = [], sources = new Set<string>()
  const topicAllowed = new Map<string, boolean>()
  for (const row of rows) {
    const messageId = row.source_kind === 'message' ? row.source_id : null
    if (messageId) sources.add(messageId)
    if (row.status !== 'active' || row.topic_state === 'closed' || (!messageId && !visibility.entry(row)) || questions.length >= 24) continue
    const scope = progressScope(chat.db, chat.c.actor.id, 'topic', row.topic_id)
    const allowed = topicAllowed.get(row.topic_id) ?? (topicRelationshipSourcesCurrent(chat, row.topic_id) && !scope.reduced)
    topicAllowed.set(row.topic_id, allowed)
    if (!allowed) continue
    const source = messageId ? ownerMessage(chat, conversationId, messageId) : undefined
    if (messageId && (!source || closedWorkSource(chat, source.id, false) || !privateRelationshipMessage(chat, source, { excludePageContext: true, allowTaskReferences: true }) ||
        relationshipSubjectClosed(chat, conversationId, assistantId, row.text, messageId) || completedAfter(chat, conversationId, messageId, row.text, true))) continue
    const title = excerpt(row.topic_title, 85), text = excerpt(row.text, 155)
    if (!text) continue
    questions.push({
      item: { ref: ref(chat, 'memory', row.id), kind: 'memory', status: 'open_thread', title, text, updatedAt: row.updated_at },
      version: row.version, sourceId: source?.id, ...questionLinks(chat, source, row.source_kind === 'task' ? row.source_id ?? undefined : undefined),
      source: { topicId: row.topic_id, recordId: row.id, messageId: source?.id, subject: `topic:${row.topic_id}`, resumedAt: scope.resumedAt },
    })
  }
  return { questions, sources }
}

function openThreads(chat: ChatService, conversationId: string, assistantId: string, now: number, topicSources: Set<string>,
  preferred: ReadonlySet<string>, hints: ProgressHints): Question[] {
  const rows = chat.db.prepare(`SELECT id FROM assistant_relationship_memories WHERE owner_id=? AND assistant_id=?
    AND conversation_id=? AND status='active' AND kind IN ('open_thread','research_decision')
    AND (expires_at IS NULL OR expires_at>?) AND source_suppressed=0 AND followup_paused=0
    ORDER BY id IN (SELECT value FROM json_each(?)) DESC,updated_at DESC,id LIMIT 6`)
    .all(chat.c.actor.id, assistantId, conversationId, iso(now), JSON.stringify(hints.recordId))
  return prefer(rows, preferred, row => ref(chat, 'memory', row.id!)).flatMap((row): Question[] => {
    const memory = readRelationshipMemory(chat, assistantId, String(row.id), false)
    if (!memory || !memory.originalQuote) return []
    const source = ownerMessage(chat, conversationId, memory.source.messageId)
    if (!source || topicSources.has(source.id) || closedWorkSource(chat, source.id, false) ||
      !privateRelationshipMessage(chat, source, { excludePageContext: true, allowTaskReferences: true })) return []
    if (relationshipSubjectClosed(chat, conversationId, assistantId, memory.subject ?? '', source.id)) return []
    const title = excerpt(memory.subject, 85), text = excerpt(memory.text, 155)
    if (!title || !text) return []
    return [{
      item: { ref: ref(chat, 'memory', memory.id), kind: 'memory', status: memory.kind, title, text, updatedAt: memory.updatedAt },
      version: memory.version, sourceId: source.id, ...questionLinks(chat, source),
      source: { recordId: memory.id, messageId: source.id },
    }]
  }).slice(0, 3)
}

function fitOpenQuestions(chat: ChatService, questions: Question[], work: Versioned[], focus: ProgressFocus | null, preferred: ReadonlySet<string>) {
  const tasks = new Map(work.map(value => [value.item.ref, value]))
  const linked = questions.flatMap(({ item, version, source, teamIds, personalIds }) => {
    const available = [...teamIds.map(id => ref(chat, 'team_task', id)), ...personalIds.map(id => ref(chat, 'personal_task', id))]
      .flatMap(id => { const task = tasks.get(id); return task && task.item.assignment !== 'invited' ? [task] : [] })
    if (available.length < teamIds.length + personalIds.length) return []
    const relatedTaskRefs = available.map(task => task.item.ref)
    const latestFact = available.map(({ item }) => item.taskDelivery?.updatedAt ?? item.updatedAt).sort().at(-1)
    return [{ item: { ...item, ...(relatedTaskRefs.length ? { relatedTaskRefs } : {}) }, version, source,
      priorityAt: latestFact && latestFact > item.updatedAt ? latestFact : item.updatedAt }]
  })
  return linked.sort((a, b) => Number(preferred.has(b.item.ref)) - Number(preferred.has(a.item.ref)) ||
    Number(isFocused(b, focus)) - Number(isFocused(a, focus)) ||
    b.priorityAt.localeCompare(a.priorityAt) || a.item.ref.localeCompare(b.item.ref)).slice(0, 4)
    .map(({ item, version, source }) => ({ item, version, source }))
}

function outreachHistory(chat: ChatService, conversationId: string, assistantId: string, now: number,
  excludeMessageId: string | undefined, evidence: Versioned[]): Versioned[] {
  const rows = chat.db.prepare(`SELECT d.message_id,d.created_at,d.evidence_refs,NULL AS source_message_id,NULL AS context_key
    FROM assistant_progress_deliveries d
    JOIN im_message_outbox delivery ON delivery.message_id=d.message_id AND delivery.status IN ('sent','mirrored')
    WHERE d.member_id=? AND d.conversation_id=? AND d.created_at>=? AND d.message_id IS NOT ?
    UNION ALL
    SELECT d.message_id,d.recorded_at,NULL,d.source_message_id,d.context_key FROM assistant_proactive_deliveries d
    JOIN chat_messages m ON m.id=d.message_id
    WHERE d.member_id=? AND m.conversation_id=? AND d.recorded_at>=? AND d.message_id IS NOT ?
    AND d.context_key IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM assistant_progress_deliveries p WHERE p.message_id=d.message_id)
    ORDER BY created_at DESC,message_id LIMIT 8`).all(
    chat.c.actor.id, conversationId, iso(now - 21 * day), excludeMessageId ?? null,
    chat.c.actor.id, conversationId, iso(now - 21 * day), excludeMessageId ?? null,
  )
  const allowed = new Set(evidence.map(({ item }) => item.ref))
  return rows.flatMap((row): Versioned[] => {
    const message = readable(() => chat.projectedMessage(String(row.message_id)))
    if (!message || message.senderContactId !== assistantId || isMessageRetracted(chat, message.id)) return []
    const status = chat.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(message.id)?.status
    if (status === 'denied') return []
    let subjectRefs: string[] = []
    let text: string | undefined
    if (row.source_message_id) {
      const source = ownerMessage(chat, conversationId, String(row.source_message_id))
      if (!source || !privateRelationshipMessage(chat, source, { excludePageContext: true })) return []
      const subjectRef = ref(chat, 'private_chat', source.id)
      if (allowed.has(subjectRef)) subjectRefs = [subjectRef]
      // Research continuation may have cited a task or library finding in
      // addition to the original user message. Use only its contact history.
      if (!isResearchContinuation(String(row.context_key))) text = excerpt(message.text, 155)
    } else {
      const storedRefs = JSON.parse(String(row.evidence_refs)) as string[]
      const receipts = chat.db.prepare('SELECT DISTINCT evidence_ref FROM assistant_progress_receipts WHERE message_id=? AND evidence_ref IS NOT NULL ORDER BY evidence_ref')
        .all(message.id).map(receipt => String(receipt.evidence_ref))
      subjectRefs = [...new Set([...storedRefs, ...receipts])].filter(subjectRef => allowed.has(subjectRef))
      // Earlier generated prose may blend multiple sources. Its overlapping
      // authorized subjects and the owner's replies suffice for continuity.
    }
    return [{
      item: { ref: ref(chat, 'outreach', message.id), kind: 'outreach', updatedAt: String(row.created_at), subjectRefs, text },
    }]
  }).slice(0, 6)
}

function isFocused({ item, source }: Versioned, focus: ProgressFocus | null) {
  if (!focus || !source) return false
  switch (focus.kind) {
    case 'project': return item.kind !== 'personal_task' && source.projectId === focus.id
    case 'personal_project': return item.kind === 'personal_task' && source.projectId === focus.id
    case 'topic': return source.topicId === focus.id
    case 'task': return item.kind === 'team_task' && source.taskId === focus.id
    case 'personal_task': return item.kind === 'personal_task' && source.taskId === focus.id
  }
}

export function loadAssistantProgressContext(chat: ChatService, conversationId: string, assistantId: string, now: number,
  { excludeMessageId, includeChat = true, focus: configuredFocus, preferredRefs, preferredSources = [] }: {
    excludeMessageId?: string; includeChat?: boolean; focus?: ProgressFocus | null; preferredRefs?: readonly string[];
    preferredSources?: readonly ProgressHint[]
  } = {}): AssistantProgressContext {
  const conversation = privateConversation(chat, conversationId, assistantId)
  const agent = chat.contact(assistantId)
  if (agent.identity.kind !== 'personal_agent' || agent.identity.ownerMemberId !== chat.c.actor.id ||
    agent.profile.role !== 'coordinator' || agent.agentRuntime) fail('FORBIDDEN')
  const { actor } = chat.c
  const labId = selectedLab(chat.db, actor.id, actor.labId)
  const c = new Collaboration(chat.db, { ...actor, teamLabId: labId }, chat.c.blobRoot, chat.c.execution)
  const focus = configuredFocus && Date.parse(configuredFocus.until) > now ? configuredFocus : null
  const preferred = new Set(preferredRefs)
  const hintIds = (key: keyof ProgressHint) => [...new Set(preferredSources.flatMap(source => source[key] ? [source[key]] : []))]
  const hints = { taskId: hintIds('taskId'), projectId: hintIds('projectId'), recordId: hintIds('recordId'),
    topicId: hintIds('topicId'), messageId: hintIds('messageId') }
  const { questions: topicOpen, sources: topicSources } = includeChat ? topicQuestions(chat, conversationId, assistantId, focus, hints)
    : { questions: [], sources: new Set<string>() }
  const questions = includeChat ? [...topicOpen, ...openThreads(chat, conversationId, assistantId, now, topicSources, preferred, hints)] : []
  const questionSources = new Set([...topicSources, ...questions.flatMap(question => question.sourceId ? [question.sourceId] : [])])
  const team = hasLabMembership(chat.db, actor.id, labId) && !chat.db.prepare('SELECT 1 FROM personal_spaces WHERE lab_id=?').get(labId)
    ? teamEvidence(chat, c, labId, now, [...new Set(questions.flatMap(question => question.teamIds))], focus, preferred, hints) : []
  const work = [...personalEvidence(chat, conversationId, now, focus, preferred, hints), ...team]
  const feedback = progressRefFeedback(chat.db, actor.id)
  const candidates = (includeChat ? [
    ...preferenceRecords(chat, conversationId, preferred), ...chatEvidence(chat, conversationId, assistantId, now, questionSources, preferred, hints),
    ...work, ...fitOpenQuestions(chat, questions, work, focus, preferred), ...noteRecords(chat, conversationId, preferred, hints),
  ] : work).filter(({ item }) => !feedback.get(item.ref)?.stopped)
  for (const candidate of candidates) {
    const resumedAt = feedback.get(candidate.item.ref)?.resumedAt
    if (resumedAt) candidate.source = { ...candidate.source, resumedAt: Math.max(candidate.source?.resumedAt ?? 0, resumedAt) }
  }
  const outreach = includeChat ? outreachHistory(chat, conversationId, assistantId, now, excludeMessageId, candidates) : []
  const evidence: Versioned[] = []
  // Prior replies, effective preferences and recent outreach survive a busy
  // work inventory. Count encoded bytes before passing the context to a model.
  let bytes = 2
  for (const candidate of [...outreach, ...candidates].sort((a, b) => Number(preferred.has(b.item.ref)) - Number(preferred.has(a.item.ref)) ||
    Number(isFocused(b, focus)) - Number(isFocused(a, focus)))) {
    if (isFocused(candidate, focus)) candidate.item.focused = true
    const size = Buffer.byteLength(JSON.stringify(candidate.item)) + 1
    if (bytes + size > maxEvidenceBytes) continue
    evidence.push(candidate)
    bytes += size
  }
  const allowedRefs = new Set(evidence.map(({ item }) => item.ref))
  for (const { item } of evidence) if (item.relatedTaskRefs) item.relatedTaskRefs = item.relatedTaskRefs.filter(id => allowedRefs.has(id))
  const ownRules=effectiveRulesContext(chat.db,includeChat ? {memberId:actor.id} : {})
  const byScope=new Map<string,{projectIds:string[];refs:string[]}>()
  for(const {item,ruleProjects} of evidence){
    if(!ruleProjects)continue
    const key=JSON.stringify(ruleProjects), current=byScope.get(key)
    if(current)current.refs.push(item.ref)
    else byScope.set(key,{projectIds:ruleProjects,refs:[item.ref]})
  }
  const scoped=[...byScope.values()].map(({projectIds,refs})=>({refs,rules:effectiveRulesContext(chat.db,{labId,projectIds})}))
  const rules={text:[ownRules.text,...scoped.flatMap(({refs,rules})=>rules.teamText?
    [`以下课题组与项目规则仅适用于证据 ${refs.join('、')}：\n${rules.teamText}`]:[])].join('\n'),
    versions:[ruleVersions(ownRules),...scoped.map(({rules})=>ruleVersions(rules))]}
  return {
    now: iso(now),
    evidence: evidence.map(({ item }) => item),
    fingerprint: digest([actor.id, conversation.id, conversation.version, agent.profile.version, labId, includeChat, evidence,rules.versions]),
    rules,
    sources: Object.fromEntries(evidence.flatMap(({ item, source }) => source ?
      [[item.ref, includeChat ? source : { ...source, messageId: undefined }]] : [])),
  }
}
