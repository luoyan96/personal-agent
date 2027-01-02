import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { Assignment, Task, TeamResearchNotes } from '@research-agent-platform/contracts'
import type { ProjectHandoffModel, ProjectHandoffTask, RequestFor, TaskModel, TeamResearchRecord } from '@research-agent-platform/contracts'
import { Collaboration } from './collaboration.js'
import { ApiError, fail } from './errors.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { hasLabMembership } from './lab-access.js'
import { ReuseService } from './reuse.js'
import { revokeTaskWorkExecutions } from './work-execution-revocation.js'

export const researchHandoffCommands = [
  'teamTaskResearch', 'saveTeamTaskResearch', 'setTeamTaskResearchPause',
  'pendingProjectHandoffs', 'projectHandoffs', 'createProjectHandoff', 'decideProjectHandoff',
] as const
export type ResearchHandoffCommand = typeof researchHandoffCommands[number]
type Row = Record<string, SQLOutputValue>
type ResearchSnapshot = TeamResearchNotes & Pick<TeamResearchRecord, 'version' | 'paused' | 'pauseReason'>
type Project = { id: string; ownerId: string; labId: string }
const emptyResearch: ResearchSnapshot = {
  question: '', conditions: '', findingKind: null, finding: '', decisions: '', openQuestions: '', nextStep: '', materials: [],
  version: 0, paused: false, pauseReason: '',
}

export class ResearchHandoffs {
  constructor(private readonly c: Collaboration) {}
  private get db() { return this.c.db }
  private get actorId() { return this.c.actor.id }

  private member(memberId: string, labId: string) {
    return new Collaboration(this.db, { ...this.c.actor, id: memberId, teamLabId: labId }, this.c.blobRoot, this.c.execution, this.c.taskExecutionV1)
  }

  private project(labId: string, projectId: string): Project {
    this.c.teamTaskTree.authorizeLab(labId)
    const row = this.db.prepare("SELECT created_by FROM team_task_nodes WHERE lab_id=? AND id=? AND kind='project'").get(labId, projectId)
    if (!row) fail('NOT_FOUND')
    return { id: projectId, ownerId: String(row.created_by), labId }
  }

  private canPrepare(project: Project, task: TaskModel, actorId: string) {
    return [project.ownerId, task.initiatorId].includes(actorId) ||
      Boolean(this.db.prepare('SELECT 1 FROM lab_managers WHERE lab_id=? AND member_id=?').get(project.labId, actorId))
  }

  private contains(project: Project, taskId: string) {
    const row = this.db.prepare(`WITH RECURSIVE ancestors(id, parent_id, kind) AS (
      SELECT id,parent_id,kind FROM team_task_nodes WHERE lab_id=? AND task_id=?
      UNION ALL SELECT parent.id,parent.parent_id,parent.kind FROM team_task_nodes parent
        JOIN ancestors child ON child.parent_id=parent.id WHERE parent.lab_id=? AND child.kind!='project'
    ) SELECT id FROM ancestors WHERE kind='project'`).get(project.labId, taskId, project.labId)
    return row?.id === project.id
  }

  private offer(project: Project, id: string) {
    const row = this.db.prepare('SELECT * FROM project_handoffs WHERE id=? AND project_id=? AND (created_by=? OR receiver_id=?)')
      .get(id, project.id, this.actorId, this.actorId)
    if (!row) fail('NOT_FOUND')
    return row
  }

  private state(row: Row): ProjectHandoffModel['state'] {
    if (row.state === 'pending' && Date.parse(String(row.expires_at)) <= Date.now()) return 'expired'
    return row.state as ProjectHandoffModel['state']
  }

  private requireTask(actor: Collaboration, taskId: string) {
    const task = actor.task(taskId)
    if (!groupPlanSourceCurrent(this.db, task.planId, actor.actor.id)) fail('NOT_FOUND')
    return task
  }

  private readTask(actor: Collaboration, taskId: string) {
    try { return this.requireTask(actor, taskId) } catch (error) {
      if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return undefined
      throw error
    }
  }

  private snapshot(taskId: string): ResearchSnapshot {
    const row = this.db.prepare('SELECT version,paused,pause_reason,document FROM team_task_research WHERE task_id=?').get(taskId)
    if (!row) return emptyResearch
    return { ...TeamResearchNotes.parse(JSON.parse(String(row.document))), version: Number(row.version), paused: row.paused === 1, pauseReason: String(row.pause_reason) }
  }

  paused(taskId: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM team_task_research WHERE task_id=? AND paused=1').get(taskId))
  }

  private researchView(actor: Collaboration, taskId: string, snapshot: ResearchSnapshot): TeamResearchRecord {
    const materials = snapshot.materials.flatMap(ref => {
      try {
        const { model } = actor.coordination.artifact(ref.id)
        return model.taskId === taskId && model.version === ref.version ? [{ ...ref, filename: model.filename }] : []
      } catch (error) {
        if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) return []
        throw error
      }
    })
    return { ...snapshot, materials }
  }

  private canEdit(task: TaskModel) {
    return task.status !== 'cancelled' && (task.initiatorId === this.actorId || this.c.teamCoordination.isLead(task))
  }

  private canPause(task: TaskModel) {
    return this.canEdit(task) && task.leadId !== null && ['ready', 'in_progress', 'changes_requested'].includes(task.status)
  }

  private save(taskId: string, snapshot: ResearchSnapshot) {
    const { version, paused, pauseReason, ...document } = snapshot
    this.db.prepare(`INSERT INTO team_task_research VALUES (?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE
      SET version=excluded.version, paused=excluded.paused, pause_reason=excluded.pause_reason, document=excluded.document`)
      .run(taskId, version, Number(paused), pauseReason, JSON.stringify(document))
    return { data: { id: taskId, version } }
  }

  private recentHandoffs(project: Project) {
    return this.db.prepare(`SELECT * FROM project_handoffs WHERE project_id=? AND (created_by=? OR receiver_id=?)
      ORDER BY (state='pending' AND expires_at>?) DESC,created_at DESC,id DESC LIMIT 30`)
      .all(project.id, this.actorId, this.actorId, new Date().toISOString())
  }

  private transferRows(handoffId: string) {
    return this.db.prepare('SELECT * FROM project_handoff_tasks WHERE handoff_id=? ORDER BY rowid').all(handoffId)
  }

  private sourceShareable(task: TaskModel, receiverId: string) {
    return groupPlanSourceCurrent(this.db, task.planId, receiverId) &&
      !this.db.prepare(`SELECT 1 FROM task_access WHERE task_id=? AND member_id=? AND access='revoked'
        UNION ALL SELECT 1 FROM reuse_denials WHERE target_kind='task' AND target_id=? AND member_id=?`)
        .get(task.id, receiverId, task.id, receiverId)
  }

  private taskOffer(task: TaskModel, project: Project, recipient: Collaboration, issuerId: string) {
    if (!task.leadId || task.leadId === recipient.actor.id || !this.canPrepare(project, task, issuerId) ||
        !this.sourceShareable(task, recipient.actor.id)) fail('FORBIDDEN')
    const previous = this.c.coordination.replacementAssignment(task, recipient.actor.id)
    const reuse = new ReuseService(this.member(issuerId, project.labId))
    const refs = this.db.prepare("SELECT conclusion_id,revision FROM reuse_closure WHERE target_kind='task' AND target_id=?").all(task.id)
    reuse.range(refs.map(ref => reuse.conclusion(String(ref.conclusion_id), Number(ref.revision))), [recipient.actor.id])
    return previous
  }

  private candidates(project: Project, recipient: Collaboration): ProjectHandoffTask[] {
    const v = this.c.visible()
    const rows = this.db.prepare(`WITH RECURSIVE nodes(id,task_id) AS (
      SELECT id,task_id FROM team_task_nodes WHERE id=?
      UNION ALL SELECT child.id,child.task_id FROM team_task_nodes child JOIN nodes parent ON child.parent_id=parent.id
        WHERE child.lab_id=? AND child.kind!='project'
    ) SELECT t.id,t.document ${v.sql} AND acl.access='full' AND t.lead_id!=?
      AND t.status IN ('ready','in_progress','changes_requested','in_review') AND t.id IN (SELECT task_id FROM nodes)
      ORDER BY t.created_at DESC,t.id LIMIT 100`).all(project.id, project.labId, ...v.values, recipient.actor.id)
    return rows.flatMap(row => {
      const task = Task.parse(JSON.parse(String(row.document)))
      if (!groupPlanSourceCurrent(this.db, task.planId, this.actorId)) return []
      try { this.taskOffer(task, project, recipient, this.actorId) } catch (error) {
        if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'INVALID_STATE', 'VALIDATION_ERROR'].includes(error.code)) return []
        throw error
      }
      const snapshot = this.snapshot(task.id)
      return [{
        taskId: task.id, taskVersion: task.version, researchVersion: snapshot.version, title: task.title, leadId: task.leadId!,
        research: this.readTask(recipient, task.id) ? this.researchView(recipient, task.id, snapshot) : null,
        canOpen: true,
      }]
    })
  }

  private projectOffer(project: Project, row: Row): ProjectHandoffModel {
    const recipient = this.member(String(row.receiver_id), project.labId)
    const issuer = this.member(String(row.created_by), project.labId)
    const viewerIsRecipient = recipient.actor.id === this.actorId
    const state = this.state(row)
    const tasks = this.transferRows(String(row.id)).flatMap(selection => {
      const taskId = String(selection.task_id)
      const current = this.readTask(this.c, taskId)
      // The issuer explicitly offered this task's title. Any task content still
      // requires the viewer's own full task access, including its live source.
      const scope = current ?? (viewerIsRecipient && this.readTask(issuer, taskId))
      if (!scope || (!current && scope.version !== selection.task_version) || scope.status === 'cancelled' || !this.contains(project, taskId) ||
          !this.sourceShareable(scope, recipient.actor.id) || !hasLabMembership(this.db, recipient.actor.id, project.labId)) return []
      const previous = this.db.prepare('SELECT member_id FROM assignments WHERE id=?').get(selection.previous_assignment_id!)
      const snapshot = JSON.parse(String(selection.research_snapshot)) as ResearchSnapshot
      const research = current && this.readTask(recipient, taskId) ? this.researchView(this.c, taskId, snapshot) : null
      return [{
        taskId, taskVersion: Number(selection.task_version), researchVersion: Number(selection.research_version),
        title: scope.title, leadId: String(previous?.member_id), research, canOpen: Boolean(current),
      }]
    })
    return {
      id: String(row.id), version: Number(row.version), createdBy: issuer.actor.id, receiverId: recipient.actor.id,
      state, note: String(row.note), expiresAt: String(row.expires_at), tasks,
      canDecide: viewerIsRecipient && state === 'pending',
      canCancel: issuer.actor.id === this.actorId && state === 'pending',
    }
  }

  authorize(name: ResearchHandoffCommand, request: RequestFor<ResearchHandoffCommand>) {
    if (name === 'pendingProjectHandoffs') return this.c.teamTaskTree.authorizeLab(request.params.id)
    if ('projectId' in request.params) {
      const project = this.project(request.params.id, request.params.projectId)
      if (name === 'decideProjectHandoff') {
        const row = this.offer(project, (request.params as RequestFor<'decideProjectHandoff'>['params']).handoffId)
        const { action } = request.body as RequestFor<'decideProjectHandoff'>['body']
        if (row[action === 'cancel' ? 'created_by' : 'receiver_id'] !== this.actorId) fail('FORBIDDEN')
      }
      return
    }
    const task = this.requireTask(this.c, request.params.id)
    if (name === 'saveTeamTaskResearch' && !this.canEdit(task)) fail('FORBIDDEN')
    if (name === 'setTeamTaskResearchPause' && !this.canPause(task)) fail('FORBIDDEN')
  }

  readonly handlers = {
    teamTaskResearch: ({ params }: RequestFor<'teamTaskResearch'>) => {
      const task = this.requireTask(this.c, params.id)
      return { data: { ...this.researchView(this.c, task.id, this.snapshot(task.id)), canEdit: this.canEdit(task), canPause: this.canPause(task) } }
    },
    saveTeamTaskResearch: ({ params, body }: RequestFor<'saveTeamTaskResearch'>) => {
      const previous = this.snapshot(params.id)
      const { expectedVersion, ...document } = body
      this.c.checkVersion(previous.version, expectedVersion)
      this.c.coordination.attachments(params.id, document.materials.map(ref => ref.id))
      for (const ref of document.materials) this.c.checkVersion(this.c.coordination.artifact(ref.id).model.version, ref.version)
      return this.save(params.id, { ...previous, ...document, version: previous.version + 1 })
    },
    setTeamTaskResearchPause: ({ params, body }: RequestFor<'setTeamTaskResearchPause'>) => {
      const task = this.requireTask(this.c, params.id)
      const previous = this.snapshot(task.id)
      this.c.checkVersion(previous.version, body.expectedVersion)
      this.c.checkVersion(task.version, body.expectedTaskVersion)
      const paused = body.action === 'pause'
      if (previous.paused === paused) fail('INVALID_STATE')
      const receipt = this.save(task.id, { ...previous, paused, pauseReason: paused ? body.reason : previous.pauseReason, version: previous.version + 1 })
      if (paused) {
        this.c.coordination.stopDispatch(task.id)
        revokeTaskWorkExecutions(this.db, 'research', task.id)
      }
      const detail = paused ? `暂停研究 · ${body.reason}`.slice(0, 2000) : '恢复研究'
      const eventId = this.c.coordination.touch(task, paused ? 'blocked' : 'resumed', detail)
      this.c.recordTaskChain(task, { action: paused ? 'research_paused' : 'research_resumed', fromStatus: task.status,
        sourceKind: 'task_event', sourceId: eventId, sourceVersion: task.version, detail })
      return receipt
    },
    pendingProjectHandoffs: ({ params, query }: RequestFor<'pendingProjectHandoffs'>) => {
      const limit = query.limit ?? 30
      const base = { kind: 'pending-project-handoffs', labId: params.id, limit }
      const cursor = this.c.cursor(base, query.cursor)
      const rows = this.db.prepare(`SELECT h.id,h.project_id,p.title,h.created_by,h.expires_at,h.created_at
        FROM project_handoffs h JOIN team_task_nodes p ON p.id=h.project_id AND p.kind='project' AND p.lab_id=?
        WHERE h.receiver_id=? AND h.state='pending' AND h.expires_at>? AND (h.created_at,h.id)<(?,?)
        ORDER BY h.created_at DESC,h.id DESC LIMIT ?`)
        .all(params.id, this.actorId, new Date().toISOString(), cursor?.created ?? '9999', cursor?.last ?? '', limit + 1)
      const last = rows[limit - 1]
      return {
        data: rows.slice(0, limit).map(row => ({
          id: String(row.id), projectId: String(row.project_id), projectTitle: String(row.title),
          createdBy: String(row.created_by), expiresAt: String(row.expires_at),
        })),
        nextCursor: last && rows.length > limit ? this.c.nextCursor(base, String(last.id), String(last.created_at)) : null,
      }
    },
    projectHandoffs: ({ params, query }: RequestFor<'projectHandoffs'>) => {
      const project = this.project(params.id, params.projectId)
      const recipient = query.receiverId
      const canPreview = recipient && recipient !== this.actorId && hasLabMembership(this.db, recipient, project.labId)
      const offers = query.handoffId ? [this.offer(project, query.handoffId)] : this.recentHandoffs(project)
      return { data: {
        candidates: canPreview ? this.candidates(project, this.member(recipient, project.labId)) : [],
        offers: offers.map(row => this.projectOffer(project, row)),
      } }
    },
    createProjectHandoff: ({ params, body }: RequestFor<'createProjectHandoff'>) => {
      const project = this.project(params.id, params.projectId)
      if (body.receiverId === this.actorId || new Set(body.tasks.map(row => row.taskId)).size !== body.tasks.length) fail('VALIDATION_ERROR')
      if (!hasLabMembership(this.db, body.receiverId, project.labId)) fail('NOT_FOUND')
      const recipient = this.member(body.receiverId, project.labId)
      const at = new Date()
      const tasks = body.tasks.map(selection => {
        const task = this.requireTask(this.c, selection.taskId)
        if (!this.contains(project, task.id)) fail('NOT_FOUND')
        this.c.checkVersion(task.version, selection.taskVersion)
        const snapshot = this.snapshot(task.id)
        this.c.checkVersion(snapshot.version, selection.researchVersion)
        const previous = this.taskOffer(task, project, recipient, this.actorId)
        if (this.db.prepare(`SELECT 1 FROM project_handoff_tasks t JOIN project_handoffs h ON h.id=t.handoff_id
          WHERE t.task_id=? AND h.state='pending' AND h.expires_at>?`).get(task.id, at.toISOString())) fail('INVALID_STATE')
        return { task, previous, snapshot }
      })
      const id = randomUUID()
      const expiresAt = new Date(at.getTime() + body.expiresInDays * 86400000).toISOString()
      this.db.prepare("INSERT INTO project_handoffs VALUES (?,?,?,?,1,'pending',?,?,?)")
        .run(id, project.id, this.actorId, body.receiverId, body.note, expiresAt, at.toISOString())
      for (const { task, previous, snapshot } of tasks) {
        this.db.prepare('INSERT INTO project_handoff_tasks VALUES (?,?,?,?,?,?)')
          .run(id, task.id, previous, task.version, snapshot.version, JSON.stringify(snapshot))
      }
      return { data: { id, version: 1 } }
    },
    decideProjectHandoff: ({ params, body }: RequestFor<'decideProjectHandoff'>) => {
      const project = this.project(params.id, params.projectId)
      const row = this.offer(project, params.handoffId)
      this.c.checkVersion(Number(row.version), body.expectedVersion)
      if (this.state(row) !== 'pending') fail('INVALID_STATE')
      if (body.action === 'accept') this.accept(project, row)
      const state = { accept: 'accepted', decline: 'declined', cancel: 'cancelled' }[body.action]
      const version = body.expectedVersion + 1
      this.db.prepare('UPDATE project_handoffs SET state=?,version=? WHERE id=?').run(state, version, params.handoffId)
      return { data: { id: params.handoffId, version } }
    },
  }

  private accept(project: Project, offer: Row) {
    const sender = this.member(String(offer.created_by), project.labId)
    if (!hasLabMembership(this.db, sender.actor.id, project.labId)) fail('FORBIDDEN')
    for (const selection of this.transferRows(String(offer.id))) {
      const task = this.requireTask(sender, String(selection.task_id))
      if (!this.contains(project, task.id)) fail('INVALID_STATE')
      this.c.checkVersion(task.version, Number(selection.task_version))
      this.c.checkVersion(this.snapshot(task.id).version, Number(selection.research_version))
      const previous = this.taskOffer(task, project, this.c, sender.actor.id)
      if (previous !== selection.previous_assignment_id) fail('VERSION_CONFLICT')
      const row = this.db.prepare('SELECT document,offer_scope FROM assignments WHERE id=?').get(previous)!
      const assignment = Assignment.parse(JSON.parse(String(row.document)))
      const schedule = { ...task.schedule, committed: null }
      const replacement = this.c.createAssignment(task, 'invitation', this.actorId, assignment.commitment?.scope ?? String(row.offer_scope), schedule)
      const summary = this.db.prepare('SELECT summary_document FROM tasks WHERE id=?').get(task.id)!.summary_document
      this.db.prepare("INSERT INTO task_handoffs VALUES (?,?,?,?,?,?,?,'pending')")
        .run(replacement.id, task.id, previous, task.leadId, task.status, JSON.stringify(task.schedule), summary!)
      this.c.handlers.invitationDecision({
        params: { id: replacement.id }, query: {}, headers: {},
        body: { expectedVersion: replacement.version, expectedTaskVersion: task.version, decision: 'accepted', comment: null },
      })
    }
  }
}
