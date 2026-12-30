import { ChangeProposal, Deliverable, TaskEvent, type TaskChainDetailQuery, type TaskChainHeader, type TaskChainPoint, type TaskModel } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { currentTeamParticipant, readProgress, teamProgressWritable } from './task-progress.js'

type HistorySource = { id: string; task_id: string; source_id: string; occurred_at: string; action: string; source_kind: string; seq: number }

// Use the underlying task facts so that pre-chain tasks and daily progress are
// included without manufacturing history or holding a second copy of progress text.
// Submissions, reviews and proposals have their own authoritative source records.
// Withdrawal can emit two task events for one action; its first event is the action.
const sources = `WITH full_tasks AS (SELECT value AS id FROM json_each(?)),
  progress_tasks AS (SELECT value AS id FROM json_each(?)),
  events AS (
    SELECT e.id,e.task_id,e.document,ROW_NUMBER() OVER (PARTITION BY e.task_id,json_extract(e.document,'$.kind'),
      CASE WHEN json_extract(e.document,'$.kind')='withdrawn' THEN json_extract(e.document,'$.resourceVersion') ELSE e.rowid END ORDER BY e.rowid) AS occurrence
    FROM task_events e JOIN full_tasks t ON e.task_id=t.id
    WHERE json_extract(e.document,'$.kind') IN ('confirmed','invited','invitation_cancelled','accepted','declined','claimed','started','blocked','resumed','review_started','completed','withdrawn','access_revoked','cancelled','dependency_impacted','dependency_version_selected','parent_changed','impacts_acknowledged')
  ),
  sources AS (
    SELECT id,task_id,id AS source_id,json_extract(document,'$.timestamp') AS occurred_at,json_extract(document,'$.kind') AS action,'task_event' AS source_kind FROM events WHERE occurrence=1
    UNION ALL
    SELECT p.id,p.team_task_id,p.id,p.created_at,'progress_recorded','task_progress' FROM task_progress_entries p JOIN progress_tasks t ON p.team_task_id=t.id
    UNION ALL
    SELECT d.id,d.task_id,d.id,json_extract(d.document,'$.submittedAt'),'submitted','deliverable' FROM deliverables d JOIN full_tasks t ON d.task_id=t.id
    UNION ALL
    SELECT d.id||'-review',d.task_id,d.id,json_extract(d.document,'$.review.at'),'reviewed','deliverable' FROM deliverables d JOIN full_tasks t ON d.task_id=t.id WHERE json_extract(d.document,'$.review.at') IS NOT NULL
    UNION ALL
    SELECT p.id,p.task_id,p.id,json_extract(p.document,'$.createdAt'),'change_proposed','change_proposal' FROM change_proposals p JOIN full_tasks t ON p.task_id=t.id
    UNION ALL
    SELECT p.id||'-decision',p.task_id,p.id,json_extract(p.document,'$.decisions[#-1].at'),'change_decided','change_proposal' FROM change_proposals p JOIN full_tasks t ON p.task_id=t.id WHERE p.status IN ('accepted','declined') AND json_extract(p.document,'$.decisions[#-1].at') IS NOT NULL
  )`

const eventLabels: Record<string, string> = {
  confirmed: '任务确认', invited: '邀请承接', invitation_cancelled: '取消邀请', accepted: '接受邀请',
  declined: '拒绝邀请', claimed: '承接任务', started: '开始任务', blocked: '任务阻塞', resumed: '恢复任务',
  completed: '直接办结',
  review_started: '开始审阅', dependency_version_selected: '确认使用版本', parent_changed: '调整父任务',
  withdrawn: '退出任务', access_revoked: '撤回成员权限', cancelled: '取消任务', dependency_impacted: '依赖发生变化', impacts_acknowledged: '确认依赖变化',
}

type TaskHistoryScope = { chainId: string; tasks: Map<string, TaskModel> }

function progressTaskIds(s: ChatService, tasks: Map<string, TaskModel>) {
  return [...tasks.values()].filter(task => currentTeamParticipant(task, s.c.actor.id)).map(task => task.id)
}

export function teamHistorySummary(s: ChatService, tasks: Map<string, TaskModel>, visibleTaskCount: number): NonNullable<TaskChainHeader['teamSummary']> {
  const fullIds = JSON.stringify([...tasks.keys()])
  const progress = s.db.prepare(`SELECT count(*) AS count,MAX(updated_at) AS latest FROM task_progress_entries WHERE team_task_id IN (SELECT value FROM json_each(?))`)
    .get(JSON.stringify(progressTaskIds(s, tasks))) as {count: number; latest: string | null}
  const acceptedTaskCount = Number(s.db.prepare(`SELECT count(*) AS count FROM tasks t
    JOIN deliverables d ON d.task_id=t.id AND d.revision=(SELECT MAX(revision) FROM deliverables WHERE task_id=t.id)
    WHERE t.id IN (SELECT value FROM json_each(?)) AND t.status='completed' AND json_extract(d.document,'$.review.decision')='accepted'`).get(fullIds)!.count)
  return {visibleTaskCount, summaryOnlyCount: visibleTaskCount - tasks.size, acceptedTaskCount, progressCount: progress.count, latestProgressAt: progress.latest}
}

function eventPoint(s: ChatService, row: HistorySource, base: TaskChainPoint): TaskChainPoint {
  const event = TaskEvent.parse(JSON.parse(String(s.db.prepare('SELECT document FROM task_events WHERE id=? AND task_id=?').get(row.source_id,row.task_id)!.document)))
  const versions = s.db.prepare(`SELECT version,json_extract(document,'$.status') AS status FROM task_versions WHERE task_id=? AND version IN (?,?)`).all(row.task_id,event.resourceVersion - 1,event.resourceVersion)
  const previous = versions.find(version => version.version === event.resourceVersion - 1)
  const next = versions.find(version => version.version === event.resourceVersion)
  const label = eventLabels[event.kind] ?? event.kind
  const detail = event.summary === `Task ${event.kind}` ? label : `${label} · ${event.summary}`
  return {...base, actorId: event.actor.kind === 'member' ? event.actor.memberId : null, sourceVersion: event.resourceVersion,
    fromStatus: typeof previous?.status === 'string' ? previous.status : base.fromStatus, toStatus: typeof next?.status === 'string' ? next.status : base.toStatus,
    detail: detail.slice(0,2000), contentRefs: [{kind:'task_event',id:event.id,version:event.resourceVersion,label}]}
}

function deliveryPoint(s: ChatService, row: HistorySource, base: TaskChainPoint): TaskChainPoint {
  const delivery = Deliverable.parse(JSON.parse(String(s.db.prepare('SELECT document FROM deliverables WHERE id=? AND task_id=?').get(row.source_id,row.task_id)!.document)))
  const revision = `v${delivery.revision}`
  if (row.action === 'reviewed' && delivery.review) {
    const accepted = delivery.review.decision === 'accepted'
    return {...base, actorId: delivery.review.reviewerId, sourceVersion: delivery.version, fromStatus: 'in_review', toStatus: accepted ? 'completed' : 'changes_requested',
      detail: `${accepted ? '验收通过' : '退回修改'} ${revision} · ${delivery.review.comment}`.slice(0,2000),
      contentRefs: [{kind:'review',id:delivery.id,version:delivery.version,label:`${revision} ${accepted ? '验收意见' : '修改意见'}`}]}
  }
  const contentRefs: NonNullable<TaskChainPoint['contentRefs']> = [{kind:'deliverable',id:delivery.id,version:1,label:`交付 ${revision}`}]
  for (const artifact of s.db.prepare(`SELECT a.id,a.version,json_extract(a.document,'$.filename') AS filename FROM artifacts a
    JOIN deliverable_artifacts da ON da.artifact_id=a.id WHERE da.deliverable_id=? AND a.task_id=? AND a.status='available' AND a.version=da.artifact_version`).all(delivery.id,delivery.taskId)) {
    contentRefs.push({kind:'artifact',id:String(artifact.id),version:Number(artifact.version),label:String(artifact.filename)})
  }
  return {...base, actorId: delivery.submittedBy, sourceVersion: 1, toStatus:'in_review', detail:`${delivery.revision === 1 ? '提交交付' : '再次提交'} ${revision} · ${delivery.summary}`.slice(0,2000),contentRefs}
}

function proposalPoint(s: ChatService, row: HistorySource, base: TaskChainPoint): TaskChainPoint {
  const proposal = ChangeProposal.parse(JSON.parse(String(s.db.prepare('SELECT document FROM change_proposals WHERE id=? AND task_id=?').get(row.source_id,row.task_id)!.document)))
  const decided = row.action === 'change_decided'
  const detail = decided ? (proposal.status === 'accepted' ? '变更已通过' : '变更被拒绝') : `提出任务变更 · ${proposal.reason}`
  const sourceVersion = decided ? proposal.version : 1
  return {...base, actorId: decided ? proposal.decisions.at(-1)!.memberId : proposal.createdBy, sourceVersion, detail:detail.slice(0,2000),
    contentRefs:[{kind:'change_proposal',id:proposal.id,version:sourceVersion,label:decided ? detail : '任务变更提案'}]}
}

function historyPoint(s: ChatService, scope: TaskHistoryScope, row: HistorySource): TaskChainPoint {
  const saved = s.db.prepare(`SELECT p.from_status,p.to_status FROM tasks t
    JOIN task_chains c ON c.scope='lab' AND c.unit_id=t.plan_id
    JOIN task_chain_points p ON p.chain_id=c.id AND p.node_ref=t.id
    WHERE t.id=? AND p.action=? AND p.source_kind=? AND p.source_id=? ORDER BY p.seq DESC LIMIT 1`)
    .get(row.task_id,row.action,row.source_kind,row.source_id) as {from_status:string|null;to_status:string|null}|undefined
  const base: TaskChainPoint = {id:row.id,chainId:scope.chainId,seq:row.seq,occurredAt:row.occurred_at,actorId:null,action:row.action,nodeRef:row.task_id,fromStatus:saved?.from_status??null,toStatus:saved?.to_status??null,sourceKind:row.source_kind,sourceId:row.source_id,sourceVersion:null,detail:row.action}
  if (row.source_kind === 'task_event') return eventPoint(s,row,base)
  if (row.source_kind === 'deliverable') return deliveryPoint(s,row,base)
  if (row.source_kind === 'change_proposal') return proposalPoint(s,row,base)
  const task = scope.tasks.get(row.task_id)!
  const progress = readProgress(s.db,'team',task.id,s.c.actor.id,teamProgressWritable(task,s.c.actor.id),row.source_id)[0]!
  return {...base, actorId:progress.authorId, sourceVersion:progress.version, detail:'日常进展',progress}
}

export function teamHistoryPage(s: ChatService, scope: TaskHistoryScope, query: TaskChainDetailQuery) {
  const [at, id] = query.beforePoint?.split('|') ?? []
  const limit = query.limit ?? 200
  const rows = s.db.prepare(`${sources}, ordered AS (SELECT *,ROW_NUMBER() OVER (ORDER BY occurred_at,id) AS seq FROM sources)
    SELECT * FROM ordered WHERE (? IS NULL OR occurred_at<? OR (occurred_at=? AND id<?)) AND (? IS NULL OR seq<?)
    ORDER BY occurred_at DESC,id DESC LIMIT ?`).all(JSON.stringify([...scope.tasks.keys()]),JSON.stringify(progressTaskIds(s,scope.tasks)),at??null,at??null,at??null,id??null,query.beforeSeq??null,query.beforeSeq??null,limit+1) as HistorySource[]
  const page = rows.slice(0,limit).reverse()
  const older = rows.length > limit ? page[0]! : null
  return {points:page.map(row=>historyPoint(s,scope,row)),nextBeforeSeq:older?.seq??null,nextBeforePoint:older?`${older.occurred_at}|${older.id}`:null}
}
