import { Artifact, ChangeProposal, Deliverable, Task, TaskEvent, TaskSummary, maxTaskChainNodes } from '@research-agent-platform/contracts'
import type {
  PlanModel, TaskChainContentRef, TaskChainDetail, TaskChainDetailQuery, TaskChainDisplayStatus, TaskChainEdge, TaskChainHeader, TaskChainIndex,
  TaskChainNode, TaskChainPoint, TaskChainStatusCounts, TaskModel,
} from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { fail } from './errors.js'
import { personalWork,personalWorkContent } from './workspace.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { teamHistoryPage, teamHistorySummary } from './team-task-chain-history.js'
import { previewAssistantSteps, teamHandoffOptions } from './team-tree-proposal.js'
import { assistantChainSteps } from './assistant-chain-steps.js'

type ChainRow = {
  id: string
  scope: 'personal' | 'lab'
  owner_id: string
  lab_id: string | null
  unit_id: string
  source_version: number
  version: number
  created_at: string
  updated_at: string
}

type PointRow = {
  id: string
  chain_id: string
  seq: number
  occurred_at: string
  actor_id: string | null
  action: string
  node_ref: string | null
  from_status: string | null
  to_status: string | null
  source_kind: string
  source_id: string | null
  source_version: number | null
  detail: string
  message_ref_id: string | null
  message_ref_label: string | null
}

const displayByStatus: Record<string, TaskChainDisplayStatus> = {
  unassigned: 'pending',
  awaiting_acceptance: 'pending',
  ready: 'pending',
  in_progress: 'active',
  running: 'active',
  blocked: 'blocked',
  in_review: 'in_review',
  awaiting_review: 'in_review',
  changes_requested: 'changes_requested',
  completed: 'completed',
  cancelled: 'cancelled',
}

function emptyStatusCounts(): TaskChainStatusCounts {
  return { pending: 0, active: 0, blocked: 0, inReview: 0, changesRequested: 0, completed: 0, cancelled: 0 }
}

function addStatusCount(counts: TaskChainStatusCounts, status: TaskChainDisplayStatus) {
  if (status === 'in_review') counts.inReview++
  else if (status === 'changes_requested') counts.changesRequested++
  else counts[status]++
}

function latestInstant(values: (string | null | undefined)[]): string {
  let latest = ''
  let latestAt = -Infinity
  for (const value of values) {
    if (!value) continue
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > latestAt) {
      latestAt = parsed
      latest = value
    }
  }
  return latest
}

function point(row: PointRow, contentRefs?: TaskChainContentRef[]): TaskChainPoint {
  return {
    id: row.id,
    chainId: row.chain_id,
    seq: row.seq,
    occurredAt: row.occurred_at,
    actorId: row.actor_id,
    action: row.action,
    nodeRef: row.node_ref,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    detail: row.detail,
    ...(contentRefs?.length ? { contentRefs } : {}),
  }
}

function teamContentRefs(s: ChatService, row: PointRow, fullTasks: Map<string, TaskModel>): TaskChainContentRef[] | undefined {
  if (!row.source_id) return undefined
  if (row.source_kind === 'deliverable' && ['submitted', 'reviewed'].includes(row.action)) {
    const deliveryRow = s.db.prepare('SELECT task_id,document FROM deliverables WHERE id=?').get(row.source_id) as { task_id: string; document: string } | undefined
    if (!deliveryRow || !fullTasks.has(String(deliveryRow.task_id))) return undefined
    const delivery = Deliverable.parse(JSON.parse(String(deliveryRow.document)))
    if (row.action === 'submitted') {
      const refs: TaskChainContentRef[] = [{ kind: 'deliverable', id: delivery.id, version: row.source_version, label: `交付 v${delivery.revision}` }]
      for (const artifactId of delivery.artifactRefs) {
        const artifactRow = s.db.prepare('SELECT task_id,status,document FROM artifacts WHERE id=?').get(artifactId) as { task_id: string; status: string; document: string } | undefined
        if (!artifactRow || artifactRow.status !== 'available' || artifactRow.task_id !== delivery.taskId) continue
        const artifact = Artifact.parse(JSON.parse(String(artifactRow.document)))
        refs.push({ kind: 'artifact', id: artifact.id, version: artifact.version, label: artifact.filename })
      }
      return refs
    }
    if (delivery.review) return [{ kind: 'review', id: delivery.id, version: row.source_version, label: delivery.review.decision === 'accepted' ? '验收意见' : '修改意见' }]
    return undefined
  }
  if (row.source_kind === 'change_proposal') {
    const proposalRow = s.db.prepare('SELECT task_id,document FROM change_proposals WHERE id=?').get(row.source_id) as { task_id: string; document: string } | undefined
    if (!proposalRow || !fullTasks.has(String(proposalRow.task_id))) return undefined
    const proposal = ChangeProposal.parse(JSON.parse(String(proposalRow.document)))
    return [{ kind: 'change_proposal', id: proposal.id, version: row.source_version, label: row.detail }]
  }
  if (row.source_kind === 'task_event' && ['cancelled', 'withdrawn', 'access_revoked', 'declined'].includes(row.action)) {
    const eventRow = s.db.prepare('SELECT document FROM task_events WHERE id=?').get(row.source_id) as { document: string } | undefined
    if (!eventRow) return undefined
    const event = TaskEvent.parse(JSON.parse(String(eventRow.document)))
    if (!fullTasks.has(event.taskId)) return undefined
    return [{ kind: 'task_event', id: event.id, version: event.resourceVersion, label: row.detail }]
  }
  return undefined
}

function personalContentRefs(s: ChatService, row: PointRow, work: ReturnType<typeof personalWork>): TaskChainContentRef[] | undefined {
  if (work.summaryOnly || row.source_kind !== 'personal_task' || !['submitted', 'reviewed'].includes(row.action)) return undefined
  if (!row.message_ref_id || !row.message_ref_label || row.source_id !== work.id || isMessageRetracted(s, row.message_ref_id)) return undefined
  try {
    const content=personalWorkContent(s,work.id,row.message_ref_id)
    return [{kind:content.kind,id:content.id,version:null,label:row.message_ref_label}]
  } catch { /* Historical references point to an authorized chat message. */ }
  try {
    const message = s.projectedMessage(row.message_ref_id)
    if (message.conversationId !== work.conversationId || !message.text) return undefined
    return [{ kind: 'message', id: row.message_ref_id, version: null, label: row.message_ref_label }]
  } catch { return undefined }
}

type VisibleHistory = {chainId: string; nodeIds: string[]; planPoints: boolean; includeProjectHistory?: boolean}

function historyFilter(history: VisibleHistory) {
  if (history.includeProjectHistory) return {
    sql: `((chain_id=? AND node_ref IS NULL AND ?) OR (chain_id,node_ref) IN (
      SELECT c.id,t.id FROM json_each(?) visible JOIN tasks t ON t.id=visible.value
      JOIN task_chains c ON c.scope='lab' AND c.unit_id=t.plan_id
    ))`,
    values: [history.chainId, history.planPoints ? 1 : 0, JSON.stringify(history.nodeIds)] as const,
  }
  return {sql: 'chain_id=? AND (node_ref IN (SELECT value FROM json_each(?)) OR (node_ref IS NULL AND ?))', values: [history.chainId, JSON.stringify(history.nodeIds), history.planPoints ? 1 : 0] as const}
}

function historyStats(s: ChatService, history: VisibleHistory): {count: number; latest: string | null} {
  const filter = historyFilter(history)
  return s.db.prepare(`SELECT count(*) AS count,MAX(occurred_at) AS latest FROM task_chain_points WHERE ${filter.sql}`).get(...filter.values) as {count: number; latest: string | null}
}

function historyPage(s: ChatService, history: VisibleHistory, query: TaskChainDetailQuery, contentRefs: (row: PointRow) => TaskChainContentRef[] | undefined) {
  const filter = historyFilter(history)
  const limit = query.limit ?? 200
  const rows = s.db.prepare(`SELECT id,chain_id,seq,occurred_at,actor_id,action,node_ref,from_status,to_status,source_kind,source_id,source_version,detail,message_ref_id,message_ref_label
    FROM task_chain_points WHERE ${filter.sql} AND (? IS NULL OR seq<?) ORDER BY seq DESC LIMIT ?`)
    .all(...filter.values, query.beforeSeq ?? null, query.beforeSeq ?? null, limit + 1) as PointRow[]
  const page = rows.slice(0, limit)
  return {points: page.reverse().map(row => point(row, contentRefs(row))), nextBeforeSeq: rows.length > limit ? page[0]!.seq : null}
}

type VisibleChain = TaskChainIndex & {nodes: TaskChainNode[]; edges: TaskChainEdge[]; history: VisibleHistory; contentRefs: (row: PointRow) => TaskChainContentRef[] | undefined; fullTasks?: Map<string, TaskModel>; nodesTruncated?: true}

function readTeam(s: ChatService, chain: ChainRow, query: TaskChainDetailQuery, taskId?: string): VisibleChain | null {
  const collab = s.c
  let labId: string
  try { labId = collab.labId } catch { return null }
  if (chain.scope !== 'lab' || chain.lab_id !== labId) return null
  const planRow = s.db.prepare('SELECT owner_id FROM plans WHERE id=? AND lab_id=?').get(chain.unit_id, labId) as { owner_id: string } | undefined
  if (!planRow) return null
  let plan: PlanModel | null = null
  if (planRow.owner_id === collab.actor.id) {
    try { plan = collab.plan(chain.unit_id) } catch { plan = null }
  }
  const chainView = query.view === 'chain'
  const modern = query.teamHistory === 'v2' || chainView
  const visibility = collab.visible('lab')
  const scopedTaskId = chainView ? null : taskId ?? null
  const readRows = (projectTaskIds: string[]) => s.db.prepare(`SELECT t.id,t.created_at,t.status,acl.access,json_extract(t.document,'$.updatedAt') AS updated_at,t.document,t.summary_document ${visibility.sql}
    AND (t.plan_id=? OR t.id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR t.id=?) ORDER BY t.created_at,t.id`)
    .all(...visibility.values, chain.unit_id, JSON.stringify(projectTaskIds), scopedTaskId, scopedTaskId) as { id: string; created_at: string; status: string; access: string | null; updated_at: string; document: string; summary_document: string }[]
  const planRows = readRows([])
  if (taskId && !planRows.some(row => row.id === taskId)) return null
  const availableProjectNodes = maxTaskChainNodes - planRows.length
  const projectTasks = chainView ? collab.teamTaskTree.chainProjectTaskIds(taskId ? [taskId] : planRows.map(row => row.id), chain.unit_id, availableProjectNodes + 1) : []
  const projectTaskIds = projectTasks.slice(0, availableProjectNodes)
  const rows = projectTaskIds.length ? readRows(projectTaskIds) : planRows
  const fullTasks = new Map<string, TaskModel>()
  const nodes: TaskChainNode[] = []
  const members = new Set<string>()
  const statusCounts = emptyStatusCounts()
  const updated: (string | null | undefined)[] = [plan?.createdAt]
  for (const row of rows) {
    if (row.access === 'full') {
      updated.push(row.updated_at)
      const task = Task.parse(JSON.parse(String(row.document)))
      fullTasks.set(task.id, task)
      const displayStatus = displayByStatus[task.status] ?? 'pending'
      addStatusCount(statusCounts, displayStatus)
      nodes.push({ id: task.id, title: task.title, status: task.status, displayStatus, ownerId: task.leadId, dependsOn: [], summaryOnly: false })
      for (const memberId of [task.initiatorId, task.reviewerId, task.leadId, ...task.participantIds]) if (memberId) members.add(memberId)
    } else {
      const summary = TaskSummary.parse(JSON.parse(String(row.summary_document)))
      updated.push(row.created_at)
      const status = row.status
      const displayStatus = displayByStatus[status] ?? 'pending'
      addStatusCount(statusCounts, displayStatus)
      nodes.push({ id: summary.id, title: summary.title, status, displayStatus, ownerId: null, dependsOn: [], summaryOnly: true })
      members.add(summary.initiatorId)
      members.add(summary.reviewerId)
    }
  }
  if (!nodes.length && !plan) return null
  const edges: TaskChainEdge[] = []
  for (const node of nodes) {
    const task = fullTasks.get(node.id)
    if (!task) continue
    node.dependsOn = task.dependencies.map(dependency => dependency.taskId).filter(id => fullTasks.has(id))
    for (const id of node.dependsOn) edges.push({ from: id, to: task.id, kind: 'depends_on' })
  }
  const history = {chainId: chain.id, nodeIds: [...fullTasks.keys()], planPoints: plan !== null && !scopedTaskId, includeProjectHistory: projectTaskIds.length > 0}
  const stats = historyStats(s, history)
  updated.push(stats.latest)
  const teamSummary = modern ? teamHistorySummary(s,fullTasks,nodes.length) : undefined
  if (teamSummary) updated.push(teamSummary.latestProgressAt)
  const header: TaskChainHeader = {
    title: modern && scopedTaskId ? nodes[0]?.title ?? null : plan ? plan.goal.slice(0, 200) : null,
    goal: modern && scopedTaskId ? fullTasks.get(scopedTaskId)?.goal ?? null : plan ? plan.goal : null,
    memberIds: [...members].slice(0, 100),
    statusCounts,
    updatedAt: latestInstant(updated) || chain.created_at,
    ...(teamSummary ? {teamSummary} : {}),
  }
  return {
    id: chain.id,
    scope: 'lab',
    unitId: chain.unit_id,
    version: stats.count + 1,
    header,
    nodes, edges, history, fullTasks, ...(projectTasks.length > availableProjectNodes ? {nodesTruncated: true as const} : {}),
    contentRefs: row => teamContentRefs(s, row, fullTasks),
  }
}

function readPersonal(s: ChatService, chain: ChainRow): VisibleChain | null {
  if (chain.scope !== 'personal') return null
  let work
  try { work = personalWork(s, chain.unit_id) } catch { return null }
  const row = s.db.prepare("SELECT status,created_at,owner_id,json_extract(document,'$.personalTodo') AS personal_todo FROM personal_work_tasks WHERE id=?").get(work.id)!
  if (row.personal_todo === 1 && row.owner_id !== s.c.actor.id) return null
  const status = work.summaryOnly ? row.status === 'active' ? 'ready' : String(row.status) : work.status
  const displayStatus: TaskChainDisplayStatus = work.result?.changesRequested && status === 'ready'
    ? 'changes_requested'
    : displayByStatus[status] ?? 'pending'
  const statusCounts = emptyStatusCounts()
  addStatusCount(statusCounts, displayStatus)
  const node: TaskChainNode = {
    id: work.id,
    title: work.title,
    status,
    displayStatus,
    ownerId: work.summaryOnly ? null : work.owner.contactId,
    dependsOn: [],
    summaryOnly: work.summaryOnly,
  }
  const history = {chainId: chain.id, nodeIds: work.summaryOnly ? [] : [work.id], planPoints: !work.summaryOnly}
  const stats = historyStats(s, history)
  const header: TaskChainHeader = {
    title: work.title,
    goal: work.summaryOnly ? null : work.goal,
    memberIds: work.participants.map(person => person.contactId).slice(0, 100),
    statusCounts,
    updatedAt: work.summaryOnly ? String(row.created_at) : latestInstant([work.updatedAt, stats.latest]) || chain.created_at,
  }
  return {
    id: chain.id,
    scope: 'personal',
    unitId: chain.unit_id,
    version: stats.count + 1,
    header,
    nodes: [node], edges: [], history, contentRefs: row => personalContentRefs(s, row, work),
  }
}

function readVisible(s: ChatService, chain: ChainRow, query: TaskChainDetailQuery, taskId?: string): VisibleChain | null {
  return chain.scope === 'lab' ? readTeam(s, chain, query, taskId) : readPersonal(s, chain)
}

export function readTaskChain(s: ChatService, id: string, query: TaskChainDetailQuery = {}): TaskChainDetail {
  let chain = (query.taskScope === 'lab'
    ? s.db.prepare("SELECT c.* FROM task_chains c JOIN tasks t ON t.plan_id=c.unit_id WHERE c.scope='lab' AND t.id=?").get(id)
    : query.taskScope === 'personal'
      ? s.db.prepare("SELECT * FROM task_chains WHERE scope='personal' AND unit_id=?").get(id)
      : s.db.prepare('SELECT * FROM task_chains WHERE id=?').get(id)) as ChainRow | undefined
  // Older confirmed tasks may have no v1 chain row. Give the modern read a
  // stable plan identity while keeping the original chain id wherever it exists.
  if (!chain && (query.teamHistory === 'v2' || query.view === 'chain') && query.taskScope !== 'personal') {
    chain = s.db.prepare(`SELECT p.id,'lab' AS scope,p.owner_id,p.lab_id,p.id AS unit_id,p.version AS source_version,1 AS version,
      json_extract(p.document,'$.createdAt') AS created_at,json_extract(p.document,'$.createdAt') AS updated_at
      FROM plans p WHERE p.id=${query.taskScope === 'lab' ? '(SELECT plan_id FROM tasks WHERE id=?)' : '?'} AND json_extract(p.document,'$.status')='confirmed'`).get(id) as ChainRow|undefined
  }
  if (!chain && query.taskScope !== 'lab') {
    chain = s.db.prepare(`SELECT w.id,'personal' AS scope,w.owner_id,NULL AS lab_id,w.id AS unit_id,w.version AS source_version,
      1 AS version,w.created_at,w.updated_at FROM personal_work_tasks w
      WHERE w.id=? AND w.owner_id=? AND json_extract(w.document,'$.personalTodo')=1
      AND NOT EXISTS (SELECT 1 FROM task_chains c WHERE c.scope='personal' AND c.unit_id=w.id)`).get(id,s.c.actor.id) as ChainRow | undefined
  }
  const visible = chain ? readVisible(s, chain, query, query.taskScope ? id : undefined) : null
  if (!visible) fail('NOT_FOUND')
  if (query.beforePoint && visible.scope !== 'lab') fail('VALIDATION_ERROR')
  const {nodes, edges, history, contentRefs, fullTasks, nodesTruncated, ...index} = visible
  if ((query.teamHistory === 'v2' || query.view === 'chain') && visible.scope === 'lab' && fullTasks) {
    return {...index,route:{nodes,edges,...(nodesTruncated ? {nodesTruncated} : {}),...teamHistoryPage(s,{chainId:visible.id,tasks:fullTasks},query)}}
  }
  const assistantSteps = query.view === 'chain' && visible.scope === 'personal' && !nodes[0]?.summaryOnly
    ? assistantChainSteps(s, index.unitId) : undefined
  const teamDraft = query.prepareTeamDraft && assistantSteps?.length ? previewAssistantSteps(s,index.unitId) : undefined
  const teamHandoff = teamDraft && query.teamDraftMode === 'handoff' ? teamHandoffOptions(s, teamDraft) : undefined
  return {...index, ...(teamDraft && {teamDraft}), ...(teamHandoff && {teamHandoff}), ...(assistantSteps?.length ? {assistantSteps} : {}), route: {nodes, edges, ...historyPage(s, history, query, contentRefs)}}
}

export function listTaskChains(s: ChatService, query: { scope?: 'personal' | 'lab'; limit?: number; teamHistory?: 'v2' }): TaskChainIndex[] {
  const actor = s.c.actor.id
  const candidates: string[] = []
  const values: string[] = []
  if (query.scope !== 'lab') {
    candidates.push(`SELECT COALESCE(c.id,w.id) AS id,'personal' AS scope,w.owner_id,NULL AS lab_id,w.id AS unit_id,
      COALESCE(c.source_version,w.version) AS source_version,COALESCE(c.version,1) AS version,
      COALESCE(c.created_at,w.created_at) AS created_at,COALESCE(c.updated_at,w.updated_at) AS updated_at,
      w.updated_at AS visible_at
      FROM personal_work_tasks w LEFT JOIN task_chains c ON c.unit_id=w.id AND c.scope='personal'
      WHERE w.owner_id=? AND (c.id IS NOT NULL OR json_extract(w.document,'$.personalTodo')=1)`)
    candidates.push(`SELECT c.*,CASE WHEN p.status='accepted' THEN w.updated_at ELSE w.created_at END AS visible_at
      FROM chat_contacts contact JOIN personal_work_participants p ON contact.id=p.contact_id
      JOIN personal_work_tasks w ON p.task_id=w.id JOIN task_chains c ON c.unit_id=w.id AND c.scope='personal'
      WHERE contact.kind='human' AND contact.owner_id=? AND w.owner_id!=? AND w.status!='proposed'
      AND COALESCE(json_extract(w.document,'$.personalTodo'),0)!=1`)
    values.push(actor, actor, actor)
  }
  if (query.scope !== 'personal') {
    try {
      const visibility = s.c.visible('lab')
      const labId = s.c.labId
      if (query.teamHistory === 'v2') {
        candidates.push(`SELECT COALESCE(c.id,p.id) AS id,'lab' AS scope,p.owner_id,p.lab_id,p.id AS unit_id,p.version AS source_version,
          COALESCE(c.version,1) AS version,COALESCE(c.created_at,json_extract(p.document,'$.createdAt')) AS created_at,
          COALESCE(c.updated_at,json_extract(p.document,'$.createdAt')) AS updated_at,
          COALESCE(v.visible_at,json_extract(p.document,'$.createdAt')) AS visible_at
          FROM plans p LEFT JOIN task_chains c ON p.id=c.unit_id AND c.scope='lab'
          LEFT JOIN (SELECT t.plan_id,MAX(CASE WHEN acl.access='full' THEN json_extract(t.document,'$.updatedAt') ELSE t.created_at END) AS visible_at ${visibility.sql} GROUP BY t.plan_id) v ON v.plan_id=p.id
          WHERE p.lab_id=? AND json_extract(p.document,'$.status')='confirmed' AND (p.owner_id=? OR v.plan_id IS NOT NULL)`)
      } else {
        candidates.push(`SELECT c.*,COALESCE(v.visible_at,json_extract(p.document,'$.createdAt'),c.created_at) AS visible_at
          FROM task_chains c JOIN plans p ON p.id=c.unit_id AND p.lab_id=c.lab_id
          LEFT JOIN (SELECT t.plan_id,MAX(CASE WHEN acl.access='full' THEN json_extract(t.document,'$.updatedAt') ELSE t.created_at END) AS visible_at ${visibility.sql} GROUP BY t.plan_id) v ON v.plan_id=c.unit_id
          WHERE c.scope='lab' AND c.lab_id=? AND (p.owner_id=? OR v.plan_id IS NOT NULL)`)
      }
      values.push(...visibility.values, labId, actor)
    } catch { /* no current team lab */ }
  }
  if (!candidates.length) return []
  const statement = s.db.prepare(`WITH candidates AS (${candidates.join(' UNION ALL ')})
    SELECT * FROM candidates WHERE (? IS NULL OR visible_at<? OR (visible_at=? AND id<?)) ORDER BY visible_at DESC,id DESC LIMIT ?`)
  const result: TaskChainIndex[] = []
  const limit = query.limit ?? 30
  let cursor: {visible_at: string; id: string} | null = null
  while (result.length < limit) {
    const batchSize = limit - result.length
    const rows = statement.all(...values, cursor?.visible_at ?? null, cursor?.visible_at ?? null, cursor?.visible_at ?? null, cursor?.id ?? null, batchSize) as (ChainRow & {visible_at: string})[]
    for (const row of rows) {
      const visible = readVisible(s, row, query)
      if (visible) result.push({id: visible.id, scope: visible.scope, unitId: visible.unitId, version: visible.version, header: visible.header})
    }
    if (rows.length < batchSize) break
    cursor = rows.at(-1)!
  }
  return result
}
