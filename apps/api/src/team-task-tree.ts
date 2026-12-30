import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import {
  TeamTaskDraft,
  TeamTaskNode,
  routes,
  type RequestFor,
  type ScheduleModel,
  type TeamTaskDraftModel,
  type TeamTaskNodeModel,
  type TeamTreeStepAssignment,
} from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { fail } from './errors.js'
import { hasLabMembership } from './lab-access.js'

export const teamTaskTreeCommands = ['teamTaskTree', 'createTeamTaskNode', 'editTeamTaskNode', 'activateTeamTaskNode', 'placeTeamTask'] as const
export type TeamTaskTreeCommand = typeof teamTaskTreeCommands[number]
type TreeRequest = RequestFor<TeamTaskTreeCommand>
type NodeRow = Record<string, SQLOutputValue>

const emptyDraft: TeamTaskDraftModel = {
  goal: null,
  deliverable: null,
  acceptanceCriteria: null,
  memberId: null,
  deadline: null,
}

function taskSchedule(deadline: TeamTaskDraftModel['deadline']): ScheduleModel {
  return {
    suggested: null,
    hardDeadline: deadline && { value: deadline, source: 'user', confirmed: true },
    committed: null,
    estimatedHumanHours: null,
    checkpoint: null,
  }
}

export class TeamTaskTree {
  constructor(private readonly collaboration: Collaboration) {}

  private get db() { return this.collaboration.db }
  private get actorId() { return this.collaboration.actor.id }

  private manager(labId: string) {
    return !!this.db.prepare('SELECT 1 FROM lab_managers WHERE lab_id=? AND member_id=?').get(labId, this.actorId)
  }

  private row(labId: string, id: string) {
    const row = this.db.prepare('SELECT * FROM team_task_nodes WHERE lab_id=? AND id=?').get(labId, id)
    if (!row) fail('NOT_FOUND')
    return row
  }

  private draft(row: NodeRow): TeamTaskDraftModel | null {
    return row.draft === null ? null : TeamTaskDraft.parse(JSON.parse(String(row.draft)))
  }

  private editableTask(taskId: string) {
    const task = this.collaboration.task(taskId)
    if (task.initiatorId !== this.actorId) fail('FORBIDDEN')
    return task
  }

  private projection(row: NodeRow, manager: boolean, linkedTitle?: SQLOutputValue, linkedInitiator?: SQLOutputValue): TeamTaskNodeModel {
    return TeamTaskNode.parse({
      id: row.id,
      parentId: row.parent_id,
      kind: row.kind,
      title: row.task_id === null ? row.title : linkedTitle,
      version: row.version,
      canEdit: row.task_id === null ? row.created_by === this.actorId || manager : linkedInitiator === this.actorId,
      createdBy: row.created_by,
      taskId: row.task_id,
      draft: this.draft(row),
    })
  }

  private current(labId: string, id: string) {
    const row = this.row(labId, id)
    if (row.task_id === null) return this.projection(row, this.manager(labId))
    const task = this.editableTask(String(row.task_id))
    return this.projection(row, false, task.title, task.initiatorId)
  }

  private parent(labId: string, parentId: string | null | undefined) {
    if (parentId == null) return
    if (this.row(labId, parentId).kind === 'task') fail('VALIDATION_ERROR')
  }

  authorizeLab(labId: string) {
    this.collaboration.sameLab(labId)
    if (!hasLabMembership(this.db, this.actorId, labId) ||
        this.db.prepare('SELECT 1 FROM personal_spaces WHERE lab_id=?').get(labId)) fail('NOT_FOUND')
  }

  authorize(command: TeamTaskTreeCommand, request: TreeRequest) {
    const { id: labId } = request.params
    this.authorizeLab(labId)
    if ('nodeId' in request.params) {
      const row = this.row(labId, request.params.nodeId)
      if (row.task_id !== null) this.editableTask(String(row.task_id))
      else if (row.created_by !== this.actorId && !this.manager(labId)) fail('FORBIDDEN')
    }
    if (command === 'placeTeamTask') this.editableTask((request as RequestFor<'placeTeamTask'>).body.taskId)
    if (request.body && 'parentId' in request.body) this.parent(labId, request.body.parentId)
  }

  private visibleTree(labId: string, columns: string, suffix = '', values: SQLOutputValue[] = []) {
    const visible = this.collaboration.visible()
    // Read the same authorized summary title in both the UI tree and the AI inventory.
    return this.db.prepare(`
      WITH authorized_tasks AS (
        SELECT t.id, t.initiator_id,
               json_extract(CASE WHEN acl.access='full' THEN t.document ELSE t.summary_document END, '$.title') AS title
        ${visible.sql}
      )
      SELECT ${columns}
      FROM team_task_nodes n LEFT JOIN authorized_tasks t ON t.id=n.task_id
      WHERE n.lab_id=? AND (n.task_id IS NULL OR t.id IS NOT NULL)
      ${suffix}
    `).all(...visible.values, labId, ...values)
  }

  visibleTitles(labId: string) {
    this.authorizeLab(labId)
    return this.visibleTree(labId, "n.id, n.parent_id, n.kind, COALESCE(t.title,n.title) AS title, n.version", 'ORDER BY n.created_at,n.id')
      .map(row => ({id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id),
        kind: row.kind as TeamTaskNodeModel['kind'], title: String(row.title), version: Number(row.version)}))
  }

  chainProjectTaskIds(anchorTaskIds: string[], planId: string, limit: number): string[] {
    if (!anchorTaskIds.length) return []
    const labId = this.collaboration.labId
    const visible = this.collaboration.visible('lab')
    // A task belongs to its closest project, including through grouping directions.
    return this.db.prepare(`
      WITH RECURSIVE ancestors(id, parent_id, kind) AS (
        SELECT id, parent_id, kind FROM team_task_nodes
        WHERE lab_id=? AND task_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT parent.id, parent.parent_id, parent.kind
        FROM team_task_nodes parent JOIN ancestors child ON child.parent_id=parent.id
        WHERE parent.lab_id=? AND child.kind!='project'
      ), project_nodes(id, task_id) AS (
        SELECT id, NULL FROM ancestors WHERE kind='project'
        UNION
        SELECT child.id, child.task_id FROM team_task_nodes child JOIN project_nodes parent ON child.parent_id=parent.id
        WHERE child.lab_id=? AND child.kind!='project'
      )
      SELECT t.id ${visible.sql} AND t.plan_id!=? AND t.id IN (SELECT task_id FROM project_nodes WHERE task_id IS NOT NULL)
      ORDER BY t.created_at,t.id LIMIT ?
    `).all(labId, JSON.stringify(anchorTaskIds), labId, labId, ...visible.values, planId, limit).map(row => String(row.id))
  }

  private activateNodes(body: RequestFor<'createPlan'>['body']) {
    const c = this.collaboration
    const { data: plan } = routes.createPlan.response.parse(c.handlers.createPlan({ params: {}, query: {}, headers: {}, body }))
    const { data: { taskIds } } = routes.confirmPlan.response.parse(c.handlers.confirmPlan({
      params: { id: plan.id }, query: {}, headers: {}, body: { expectedVersion: plan.version },
    }))
    const link = this.db.prepare('UPDATE team_task_nodes SET title=NULL, draft=NULL, task_id=?, version=version+1 WHERE lab_id=? AND id=? AND task_id IS NULL')
    body.proposedItems.forEach((item, index) => {
      if (link.run(taskIds[index]!, body.labId, item.id).changes !== 1) fail('VERSION_CONFLICT')
    })
    return taskIds
  }

  /** The caller verifies the signed personal-step preview and owns the transaction. */
  activateProject(labId: string, goal: string, steps: { id: string; title: string }[], assignments: TeamTreeStepAssignment[]) {
    this.authorizeLab(labId)
    if (steps.length !== assignments.length) fail('VALIDATION_ERROR')
    const proposedItems: RequestFor<'createPlan'>['body']['proposedItems'] = steps.map(({ id, title }, index) => {
      const { deliverable, acceptanceCriteria, allocation, dependsOn, goal, deadline } = assignments[index]!
      if (dependsOn.some(dependency => dependency >= index) || new Set(dependsOn).size !== dependsOn.length) fail('VALIDATION_ERROR')
      if (allocation.kind === 'invitation' && !hasLabMembership(this.db, allocation.memberId, labId)) fail('NOT_FOUND')
      return {
        id, title, goal: goal ?? title, deliverable, acceptanceCriteria,
        allocation: allocation.kind === 'claim' ? { kind: 'claim', audience: 'lab_members', summary: deliverable } : allocation,
        dependencies: dependsOn.map(dependency => steps[dependency]!.id),
        schedule: taskSchedule(deadline ?? null), inputArtifactIds: [], budget: null,
      }
    })
    return this.activateNodes({ labId, goal, unresolvedQuestions: [], proposedItems })
  }

  readonly handlers: { [K in TeamTaskTreeCommand]: (request: RequestFor<K>) => unknown } = {
    teamTaskTree: ({ params: { id: labId }, query }) => {
      const c = this.collaboration
      const base = { kind: 'teamTaskTree', labId, limit: query.limit ?? 30 }
      const cursor = c.cursor(base, query.cursor)
      const rows = this.visibleTree(labId, 'n.*, t.title AS linked_title, t.initiator_id AS linked_initiator',
        'AND (? IS NULL OR n.created_at>? OR (n.created_at=? AND n.id>?)) ORDER BY n.created_at,n.id LIMIT ?',
        [cursor?.last ?? null, cursor?.created ?? '', cursor?.created ?? '', cursor?.last ?? '', base.limit + 1])
      const manager = this.manager(labId)
      const last = rows[base.limit - 1]
      return {
        data: rows.slice(0, base.limit).map(row => this.projection(row, manager, row.linked_title, row.linked_initiator)),
        nextCursor: rows.length > base.limit ? c.nextCursor(base, String(last!.id), String(last!.created_at)) : null,
      }
    },

    createTeamTaskNode: ({ params: { id: labId }, body }) => {
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO team_task_nodes (id, lab_id, parent_id, kind, title, draft, created_by, created_at, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(id, labId, body.parentId, body.kind, body.title,
        body.kind === 'task' ? JSON.stringify(emptyDraft) : null, this.actorId, new Date().toISOString())
      return { data: this.current(labId, id) }
    },

    editTeamTaskNode: ({ params: { id: labId, nodeId }, body }) => {
      const row = this.row(labId, nodeId)
      this.collaboration.checkVersion(Number(row.version), body.expectedVersion)
      if (row.task_id !== null && (body.title !== undefined || body.draft !== undefined)) fail('INVALID_STATE')
      const draft = this.draft(row)
      if (body.draft && !draft) fail('VALIDATION_ERROR')
      if (body.draft?.memberId && !hasLabMembership(this.db, body.draft.memberId, labId)) fail('NOT_FOUND')
      if (body.draft?.reviewerId && !hasLabMembership(this.db, body.draft.reviewerId, labId)) fail('NOT_FOUND')
      if (body.parentId && this.db.prepare(`
        WITH RECURSIVE ancestors(id, parent_id) AS (
          SELECT id, parent_id FROM team_task_nodes WHERE lab_id=? AND id=?
          UNION
          SELECT n.id, n.parent_id FROM team_task_nodes n JOIN ancestors a ON a.parent_id=n.id WHERE n.lab_id=?
        )
        SELECT 1 FROM ancestors WHERE id=?
      `).get(labId, body.parentId, labId, nodeId)) fail('VALIDATION_ERROR')
      this.db.prepare('UPDATE team_task_nodes SET parent_id=?, title=?, draft=?, version=version+1 WHERE id=?')
        .run(body.parentId === undefined ? row.parent_id! : body.parentId, body.title ?? row.title!,
          body.draft ? JSON.stringify({ ...draft, ...body.draft }) : row.draft!, nodeId)
      return { data: this.current(labId, nodeId) }
    },

    activateTeamTaskNode: ({ params: { id: labId, nodeId }, body }) => {
      const c = this.collaboration
      const row = this.row(labId, nodeId)
      c.checkVersion(Number(row.version), body.expectedVersion)
      const draft = this.draft(row)
      if (!draft || (draft.completionMode !== 'direct' && (!draft.deliverable || !draft.acceptanceCriteria))) fail('INVALID_STATE')
      if (!draft.memberId && !body.claimable) fail('INVALID_STATE')
      if (draft.memberId && body.claimable) fail('VALIDATION_ERROR')
      if (draft.memberId && !hasLabMembership(this.db, draft.memberId, labId)) fail('NOT_FOUND')
      const allocation = !draft.memberId
        ? { kind: 'claim' as const, audience: 'lab_members' as const, summary: draft.deliverable ?? draft.goal ?? String(row.title) }
        : draft.memberId === this.actorId
          ? { kind: 'self' as const }
          : { kind: 'invitation' as const, memberId: draft.memberId }
      const title = String(row.title)
      const goal = draft.goal ?? title
      this.activateNodes({
        labId, goal, unresolvedQuestions: [],
        proposedItems: [{
          id: nodeId, title, goal, allocation, schedule: taskSchedule(draft.deadline),
          deliverable: draft.deliverable ?? goal, acceptanceCriteria: draft.acceptanceCriteria ?? goal,
          completionMode: draft.completionMode,
          ...(draft.completionMode !== 'direct' && draft.reviewerId ? {reviewerId:draft.reviewerId} : {}),
          dependencies: [], inputArtifactIds: [], budget: null,
        }],
      })
      return { data: this.current(labId, nodeId) }
    },

    placeTeamTask: ({ params: { id: labId }, body }) => {
      if (this.db.prepare('SELECT 1 FROM team_task_nodes WHERE task_id=?').get(body.taskId)) fail('INVALID_STATE')
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO team_task_nodes (id, lab_id, parent_id, kind, task_id, created_by, created_at, version)
        VALUES (?, ?, ?, 'task', ?, ?, ?, 1)
      `).run(id, labId, body.parentId, body.taskId, this.actorId, new Date().toISOString())
      return { data: this.current(labId, id) }
    },
  }
}
