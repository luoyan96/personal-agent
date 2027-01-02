import type { TaskModel, InsightEvidence } from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { fail } from './errors.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { scheduleOverdue } from './research-team.js'
import { TeamTaskTree } from './team-task-tree.js'

const limit = 30
const status: Record<string, string> = {
  unassigned:'待分工', awaiting_acceptance:'待承接', ready:'待开始', in_progress:'正在推进',
  blocked:'有阻碍', in_review:'待验收', changes_requested:'退回修改', completed:'已完成', cancelled:'已取消',
}
const terminal = (state: string) => state === 'completed' || state === 'cancelled'
const cut = (value: string, max = 200) => value.slice(0, max)

export function authorizeTeamProject(c: Collaboration, labId: string, projectId: string) {
  new TeamTaskTree(c).authorizeLab(labId)
  const project = c.db.prepare("SELECT title,version FROM team_task_nodes WHERE lab_id=? AND id=? AND kind='project'").get(labId, projectId)
  if (!project) fail('NOT_FOUND')
  return { title: String(project.title), version: Number(project.version) }
}

export function projectTaskEvidence(c: Collaboration, task: TaskModel, at: string, excludedIds?: Set<string>) {
  const confirmed = [task.schedule.hardDeadline, task.schedule.committed]
    .find(item => item?.confirmed && item.source !== 'suggestion')?.value
  const latestRow = c.teamCoordination.latestDelivery(task.id)
  const latest = latestRow && c.deliverable(String(latestRow.id))
  const lead = task.leadId && c.db.prepare('SELECT display_name FROM members WHERE id=?').get(task.leadId)?.display_name
  const reviewer = c.db.prepare('SELECT display_name FROM members WHERE id=?').get(task.reviewerId)?.display_name
  const versions = c.coordination.dependencyVersions({ ...task, dependencies: task.dependencies.filter(edge => !excludedIds?.has(edge.taskId)) })
    .filter(version => groupPlanSourceCurrent(c.db,c.task(version.taskId).planId,c.actor.id))
  const edges = versions.slice(0, 8).map(version => {
    const edge = task.dependencies.find(item => item.taskId === version.taskId)!
    const upstream = c.task(edge.taskId)
    const upstreamLead = upstream.leadId && c.db.prepare('SELECT display_name FROM members WHERE id=?').get(upstream.leadId)?.display_name
    const upstreamReviewer = c.db.prepare('SELECT display_name FROM members WHERE id=?').get(upstream.reviewerId)?.display_name
    const phase = edge.phase ?? 'overview'
    const label = { before_start: '开始前', before_submit: '提交前', reference: '参考', overview: '前置成果' }[phase]
    const available = version.currentRevision === null ? version.latestAcceptedRevision !== null : version.currentUsable
    const current = version.currentRevision === null ? '' : `，指定 v${version.currentRevision}`
    const latestAccepted = version.latestAcceptedRevision === null ? '暂无可用验收版本' : `最新可用验收 v${version.latestAcceptedRevision}`
    const block = available ? '已有符合条件的成果' : '所需成果未满足'
    return { title: upstream.title, version: upstream.version,
      detail: cut(`「${upstream.title}」→「${task.title}」 · ${label}${current}，${block}，${latestAccepted}${upstreamLead ? `，上游负责人 ${upstreamLead}` : ''}${upstreamReviewer && upstream.status === 'in_review' ? `，等待 ${upstreamReviewer} 审阅` : ''}`, 600),
      taskId: upstream.id, phase, available,
      acceptedRevision: available ? version.currentRevision ?? version.latestAcceptedRevision : null }
  })
  const waiting = edges.filter(edge => !edge.available && edge.phase !== 'reference')
  const startable = !terminal(task.status) && ['ready','in_progress','changes_requested'].includes(task.status) &&
    task.dependencies.filter(edge => edge.phase !== 'reference').every(edge => versions.some(version => version.taskId === edge.taskId)) &&
    (task.status === 'in_progress' || c.coordination.dependenciesReady(task, false, 'start'))
  const detail = [
    status[task.status] ?? task.status, lead ? `负责人 ${lead}` : '未记录主要负责人',
    task.status === 'in_review' && reviewer && `等待 ${reviewer} 审阅`,
    task.blocker && `已记录阻碍：${cut(task.blocker.reason)}`,
    task.blocker?.requestedAction && `已记录的处理请求：${cut(task.blocker.requestedAction)}`,
    !terminal(task.status) && scheduleOverdue(task.schedule, at) && '已超过确认日期',
    latest && `最新提交 v${latest.revision}${latest.review?.decision === 'accepted' ? '，已验收' :
      latest.review?.decision === 'changes_requested' ? '，已退回' : '，待验收'}`,
    startable && waiting.every(edge => edge.phase === 'before_submit') && '已知开始条件允许推进准备',
  ].filter(Boolean).join('；')
  return { task: { title: task.title, detail, taskId: task.id,
    ...(latest ? { revision: Number(latest.revision) } : {}), ...(confirmed ? { deadline: confirmed } : {}),
    sourceKind: 'task' as const }, edges, version: [task.version, latest?.version, versions, edges.map(edge => edge.version)],
    complete: versions.length === task.dependencies.length && versions.length <= edges.length }
}

export function projectEvidence(c: Collaboration, labId: string, projectId: string, at: string) {
  const project = authorizeTeamProject(c, labId, projectId)
  const visible = c.visible('lab')
  const rows = c.db.prepare(`WITH RECURSIVE project_nodes(id,kind,task_id,title,version) AS (
    SELECT id,kind,task_id,title,version FROM team_task_nodes WHERE parent_id=? AND lab_id=? AND kind!='project'
    UNION SELECT n.id,n.kind,n.task_id,n.title,n.version FROM team_task_nodes n
      JOIN project_nodes p ON n.parent_id=p.id WHERE n.lab_id=? AND n.kind!='project'
  ), authorized AS (SELECT t.id,t.plan_id,acl.access,t.version ${visible.sql}), all_nodes AS (
    SELECT id,kind,task_id,title,version FROM project_nodes
    UNION ALL
    SELECT a.id,'task',a.id,NULL,a.version FROM team_task_project_references r JOIN authorized a ON a.id=r.task_id
    WHERE r.project_id=? AND a.access='full' AND NOT EXISTS(SELECT 1 FROM project_nodes p WHERE p.task_id=a.id)
  )
  SELECT p.id,p.task_id,p.title,p.version,a.access,a.plan_id FROM all_nodes p LEFT JOIN authorized a ON a.id=p.task_id
  WHERE p.kind='task' AND (p.task_id IS NULL OR a.id IS NOT NULL) ORDER BY p.id LIMIT ?`)
    .all(projectId, labId, labId, ...visible.values, projectId, limit + 1)
  const evidence: InsightEvidence[] = []
  const versions: unknown[] = [project.version]
  const summaries: Omit<InsightEvidence, 'ref'>[] = []
  const dependencies: Omit<InsightEvidence, 'ref'>[] = []
  const gaps: string[] = []
  let partial = false
  for (const row of rows.slice(0, limit)) {
    if (row.plan_id && !groupPlanSourceCurrent(c.db,String(row.plan_id),c.actor.id)) continue
    versions.push([row.id,row.version,row.access])
    if (!row.task_id) {
      summaries.push({ title: String(row.title), detail: '计划草稿，尚未形成正式分工', sourceKind: 'task' })
    } else if (row.access !== 'full') {
      const summary = c.summary(String(row.task_id))
      versions.push(summary.version)
      summaries.push({ title: summary.title, detail: status[summary.visibleStatus ?? ''] ?? '计划摘要',
        taskId: summary.id, sourceKind: 'task' })
    } else {
      const facts = projectTaskEvidence(c, c.task(String(row.task_id)), at)
      summaries.push(facts.task)
      dependencies.push(...facts.edges.map(edge => ({ title: edge.title, detail: edge.detail, taskId: edge.taskId, sourceKind: 'dependency' as const })))
      versions.push(facts.version)
      partial ||= !facts.complete
    }
  }
  for (const item of summaries) evidence.push({ ...item, ref: `t${evidence.length + 1}` })
  for (const [index, item] of dependencies.slice(0, 50).entries()) evidence.push({ ...item, ref: `d${index + 1}` })
  if (rows.length > limit || dependencies.length > 50) gaps.push('项目较大，本次只核对所列节点及关联。')
  if (partial) gaps.push('部分前置成果的详情无法核实。')
  if (!evidence.length) gaps.push('这个项目暂时没有可读取的任务或计划。')
  return { ...project, evidence, gaps, versions }
}
