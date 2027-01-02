import { ChangeProposal, Deliverable, TaskEvent, type ScheduleModel, type TaskModel, type TeamProjectChange } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { currentTeamParticipant } from './task-progress.js'
import { linkedProjectTasks } from './team-project-membership.js'

const membershipLimit = 1200
const resultLimit = 150
const day = 86_400_000
const active = (task: TaskModel) => !['completed','cancelled'].includes(task.status)

function nearDeadline(deadline: NonNullable<ScheduleModel['hardDeadline']>['value'], checkedAt: string) {
  const through = new Date(Date.parse(checkedAt) + 7 * day)
  return deadline.kind === 'instant' ? Date.parse(deadline.at) <= through.getTime()
    : deadline.date <= new Intl.DateTimeFormat('en-CA', {
      timeZone:deadline.timezone,year:'numeric',month:'2-digit',day:'2-digit',
    }).format(through)
}

function readTaskChanges(chat: ChatService, task: TaskModel, projects: string[], checkedAt: string, since: string | null) {
  const { db,c } = chat
  const changes: TeamProjectChange[] = []
  const add = (change: Omit<TeamProjectChange,'taskId'|'taskTitle'|'projectIds'>) =>
    changes.push({ taskId:task.id,taskTitle:task.title,projectIds:projects,...change })
  const isNew = (at: string) => !since || at > since
  const presenceCutoff = new Date(Date.parse(checkedAt) - 30 * day).toISOString()
  let recorded = false
  const record = (at: string) => { recorded ||= at >= presenceCutoff }
  const taskSource = { kind:'task' as const,id:task.id,version:task.version }
  if (task.status === 'cancelled') return { changes,recorded }

  const acceptedRows = db.prepare(`SELECT d.document FROM deliverables d JOIN reviews r ON r.deliverable_id=d.id
    WHERE d.task_id=? AND json_extract(r.document,'$.decision')='accepted' ORDER BY d.revision DESC`).iterate(task.id)
  const artifact = db.prepare("SELECT 1 FROM artifacts WHERE id=? AND task_id=? AND status='available'")
  for (const row of acceptedRows) {
    const delivery = Deliverable.parse(JSON.parse(String(row.document)))
    const reviewed = delivery.review
    if (reviewed?.decision !== 'accepted' || !delivery.artifactRefs.every(id => artifact.get(id,task.id))) continue
    record(reviewed.at)
    if (isNew(reviewed.at)) add({ kind:'accepted_outcome',at:reviewed.at,detail:`交付 v${delivery.revision} 已验收。`,
      source:{ kind:'delivery',id:delivery.id,version:delivery.version,revision:delivery.revision } })
    break
  }

  const note = currentTeamParticipant(task,c.actor.id) ? db.prepare(`SELECT id,text,version,updated_at FROM task_progress_entries
    WHERE team_task_id=? ORDER BY updated_at DESC,id DESC LIMIT 1`).get(task.id) : undefined
  if (note) {
    const at = String(note.updated_at)
    record(at)
    if (isNew(at)) add({ kind:'progress',source:{ kind:'progress_entry',id:String(note.id),version:Number(note.version) },
      at,detail:String(note.text) })
  }

  const progressEvent = db.prepare(`SELECT document FROM task_events WHERE task_id=?
    AND json_extract(document,'$.kind') IN ('started','resumed','submitted','reviewed','blocked','completed')
    ORDER BY sequence DESC LIMIT 1`).get(task.id)
  if (progressEvent) {
    const event = TaskEvent.parse(JSON.parse(String(progressEvent.document)))
    const label: Partial<Record<typeof event.kind,string>> = {
      started:'工作已开始。', resumed:'工作已恢复。', submitted:'有新交付，等待核对。', completed:'任务已标记完成。',
    }
    const detail = label[event.kind]
    record(event.timestamp)
    if (detail && isNew(event.timestamp) && (!note || event.timestamp > String(note.updated_at)))
      add({ kind:'progress',source:{ kind:'task_event',id:event.id,version:event.resourceVersion },
        at:event.timestamp,detail })
  }
  const research = db.prepare(`SELECT version,paused,pause_reason,json_extract(document,'$.openQuestions') open_questions
    FROM team_task_research WHERE task_id=?`).get(task.id)
  if (research) {
    const source = { kind:'research_record' as const,id:task.id,version:Number(research.version) }
    if (typeof research.open_questions === 'string' && research.open_questions)
      add({ kind:'decision',source,at:null,detail:research.open_questions })
    if (research.paused === 1 && active(task))
      add({ kind:'dependency',source,at:null,detail:research.pause_reason ? `已暂停研究：${research.pause_reason}` : '已暂停研究。' })
  }
  if (!active(task)) return { changes,recorded }

  if (task.status === 'blocked' && task.blocker)
    add({ kind:'dependency',source:taskSource,at:null,detail:task.blocker.reason })
  for (const version of c.coordination.dependencyVersions(task)) {
    const edge = task.dependencies.find(item => item.taskId === version.taskId)!
    if (edge.phase === 'reference') continue
    const satisfied = version.currentRevision === null ? version.latestAcceptedRevision !== null : version.currentUsable
    if (satisfied) continue
    const upstream = c.task(edge.taskId)
    if (!groupPlanSourceCurrent(db,upstream.planId,c.actor.id)) continue
    const phase = edge.phase === 'before_submit' ? '提交前' : edge.phase === 'before_start' ? '开始前' : '前置成果'
    add({ kind:'dependency',source:{ kind:'task',id:task.id,version:task.version,relatedTaskId:upstream.id },
      at:null,detail:`「${upstream.title}」尚无所需的验收版本（${phase}）。` })
  }

  const deadlines = new Set<string>()
  for (const scheduled of [task.schedule.hardDeadline,task.schedule.committed]) {
    if (!scheduled?.confirmed || scheduled.source === 'suggestion' || !nearDeadline(scheduled.value,checkedAt)) continue
    const key = JSON.stringify(scheduled.value)
    if (deadlines.has(key)) continue
    deadlines.add(key)
    add({ kind:'deadline',source:taskSource,at:null,detail:scheduled === task.schedule.hardDeadline ? '已确认截止日期' : '已确认承诺日期',
      deadline:scheduled.value })
  }

  for (const row of db.prepare("SELECT document FROM change_proposals WHERE task_id=? AND status='pending'").iterate(task.id)) {
    const proposal = ChangeProposal.parse(JSON.parse(String(row.document)))
    add({ kind:'decision',source:{ kind:'change_proposal',id:proposal.id,version:proposal.version },at:proposal.createdAt,
      detail:proposal.reason })
  }
  if (task.status === 'in_review') {
    const latest = c.teamCoordination.latestDelivery(task.id)
    if (latest) {
      const delivery = c.deliverable(String(latest.id))
      add({ kind:'decision',source:{ kind:'delivery',id:delivery.id,version:delivery.version,revision:delivery.revision },
        at:delivery.submittedAt,detail:`交付 v${delivery.revision} 待验收。` })
    }
  }
  return { changes,recorded }
}

export function readTeamProjectChanges(chat: ChatService, projectId: string | null) {
  const { c,db } = chat
  const snapshot = c.snapshot()
  const since = db.prepare('SELECT viewed_at FROM team_project_change_views WHERE member_id=? AND lab_id=? AND project_scope=?')
    .get(c.actor.id,c.labId,projectId ?? '')?.viewed_at as string | undefined
  const projects = db.prepare(`SELECT id,title FROM team_task_nodes WHERE lab_id=? AND kind='project' AND (? IS NULL OR id=?)
    ORDER BY title,id LIMIT 501`).all(c.labId,projectId,projectId)
  const membership = linkedProjectTasks(c,projectId,membershipLimit + 1)
  const byTask = new Map<string,string[]>()
  for (const row of membership.slice(0,membershipLimit)) {
    const ids = byTask.get(row.taskId) ?? []
    ids.push(row.projectId)
    byTask.set(row.taskId,ids)
  }
  const hasRecentEvidence = new Set<string>()
  const items: TeamProjectChange[] = []
  for (const [taskId,projectIds] of byTask) {
    const { changes,recorded } = readTaskChanges(chat,c.task(taskId),projectIds,snapshot.at,since ?? null)
    if (recorded) projectIds.forEach(id => hasRecentEvidence.add(id))
    items.push(...changes)
  }
  const priority = { accepted_outcome:0,dependency:1,decision:2,deadline:3,progress:4 }
  items.sort((a,b) => priority[a.kind] - priority[b.kind] || (b.at ?? '').localeCompare(a.at ?? ''))
  return {
    since:since ?? null,checkedAt:snapshot.at,snapshot:snapshot.token,
    projects:projects.slice(0,500).map(row => ({
      id:String(row.id),title:String(row.title),progress:hasRecentEvidence.has(String(row.id)) ? 'recorded' as const : 'unknown' as const,
    })),
    changes:items.slice(0,resultLimit),
    truncated:items.length > resultLimit || membership.length > membershipLimit || projects.length > 500,
  }
}
