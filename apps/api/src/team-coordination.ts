import { randomUUID } from 'node:crypto'
import { ReviewSession } from '@research-agent-platform/contracts'
import type { AssignmentModel, DeliverableModel, RequestFor, TaskModel } from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { fail } from './errors.js'
import { ReuseService } from './reuse.js'

type ReviewVersion = { expectedVersion: number; expectedTaskVersion: number; revision: number }

export class TeamCoordination {
  constructor(private readonly c: Collaboration) {}

  private get db() { return this.c.db }

  isLead(task: TaskModel) {
    return task.leadId === this.c.actor.id && Boolean(this.db.prepare(
      "SELECT 1 FROM assignments WHERE task_id=? AND member_id=? AND role='lead' AND status='accepted'"
    ).get(task.id, this.c.actor.id))
  }

  canContribute(task: TaskModel) {
    return this.isLead(task) || (task.participantIds.includes(this.c.actor.id) && Boolean(this.db.prepare(
      "SELECT 1 FROM assignments WHERE task_id=? AND member_id=? AND role='collaborator' AND status='accepted'"
    ).get(task.id, this.c.actor.id)))
  }

  latestDelivery(taskId: string) {
    return this.db.prepare('SELECT id,revision,version FROM deliverables WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(taskId)
  }

  reviewBinding(deliverableId: string) {
    const row = this.db.prepare('SELECT * FROM team_review_sessions WHERE deliverable_id=?').get(deliverableId)
    if (!row) return undefined
    return {
      reviewerId: String(row.reviewer_id),
      session: ReviewSession.parse({ id: row.id, deliverableId, revision: row.revision, deliverableVersion: row.deliverable_version, startedAt: row.started_at }),
    }
  }

  checkPendingReview(task: TaskModel, delivery: DeliverableModel, version: ReviewVersion) {
    if (task.reviewerId !== this.c.actor.id) fail('FORBIDDEN')
    this.c.checkVersion(delivery.version, version.expectedVersion)
    this.c.checkVersion(task.version, version.expectedTaskVersion)
    this.c.checkVersion(delivery.revision, version.revision)
    if (task.status !== 'in_review' || delivery.review || this.latestDelivery(task.id)?.id !== delivery.id) fail('INVALID_STATE')
  }

  bindReview(task: TaskModel, delivery: DeliverableModel, recordStart = true) {
    const existing = this.reviewBinding(delivery.id)
    if (existing) {
      if (existing.reviewerId !== this.c.actor.id) fail('FORBIDDEN')
      this.c.checkVersion(existing.session.revision, delivery.revision)
      this.c.checkVersion(existing.session.deliverableVersion, delivery.version)
      return existing.session
    }
    const session = ReviewSession.parse({
      id: randomUUID(), deliverableId: delivery.id, revision: delivery.revision,
      deliverableVersion: delivery.version, startedAt: new Date().toISOString(),
    })
    this.db.prepare('INSERT INTO team_review_sessions VALUES (?,?,?,?,?,?)')
      .run(delivery.id, session.id, this.c.actor.id, delivery.revision, delivery.version, session.startedAt)
    if (recordStart) {
      const eventId = this.c.event(task, 'review_started', `开始审阅 v${delivery.revision}`)
      this.c.recordTaskChain(task, { action: 'review_started', fromStatus: task.status, sourceKind: 'task_event', sourceId: eventId, sourceVersion: task.version, detail: `开始审阅 v${delivery.revision}` })
    }
    return session
  }

  canReplaceDelivery(task: TaskModel) {
    const latest = this.latestDelivery(task.id)
    return task.status === 'in_review' && Boolean(latest && !this.reviewBinding(String(latest.id)) &&
      this.c.deliverable(String(latest.id)).submittedBy === this.c.actor.id)
  }

  canSetParent(task: TaskModel) {
    return task.initiatorId === this.c.actor.id && !['completed','cancelled'].includes(task.status)
  }

  setParent({params,body}: RequestFor<'setTeamTaskParent'>) {
    const child = this.c.task(params.id)
    if (!this.canSetParent(child)) fail('FORBIDDEN')
    this.c.checkVersion(child.version, body.expectedVersion)
    if (body.parentTaskId) {
      const parent = this.c.task(body.parentTaskId)
      if (parent.initiatorId !== this.c.actor.id && !this.isLead(parent)) fail('FORBIDDEN')
      if (['completed','cancelled'].includes(parent.status)) fail('INVALID_STATE')
      const cycle = this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION SELECT json_extract(t.document,'$.parentTaskId')
        FROM tasks t JOIN ancestors a ON a.id=t.id WHERE json_extract(t.document,'$.parentTaskId') IS NOT NULL
      ) SELECT 1 FROM ancestors WHERE id=?`).get(parent.id, child.id)
      if (cycle) fail('VALIDATION_ERROR')
    }
    if (child.parentTaskId === body.parentTaskId) return { data: this.c.actions(child) }
    child.parentTaskId = body.parentTaskId
    const eventId = this.c.coordination.touch(child, 'parent_changed', body.parentTaskId ? '关联父任务' : '移除父任务关联')
    this.c.recordTaskChain(child, { action: 'parent_changed', fromStatus: child.status, sourceKind: 'task_event', sourceId: eventId, sourceVersion: child.version, detail: '调整父任务关系' })
    return { data: this.c.actions(child) }
  }

  parentGoalReady(task: TaskModel) {
    if (!this.isLead(task) || ['completed','cancelled'].includes(task.status)) return false
    const children = this.db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE status='completed') AS completed
      FROM tasks WHERE json_extract(document,'$.parentTaskId')=?`).get(task.id)!
    return Number(children.total) > 0 && children.total === children.completed
  }

  dispatch({params,body}: RequestFor<'dispatchTeamAssignments'>) {
    this.c.sameLab(params.id)
    if (new Set(body.tasks.map(row => row.taskId)).size !== body.tasks.length
      || body.tasks.reduce((count, row) => count + row.invitations.length, 0) > 500) fail('VALIDATION_ERROR')
    const tasks = body.tasks.map(row => {
      const task = this.c.task(row.taskId)
      this.c.checkVersion(task.version, row.expectedVersion)
      if (task.initiatorId !== this.c.actor.id) fail('FORBIDDEN')
      if (['completed','cancelled'].includes(task.status)) fail('INVALID_STATE')
      if (new Set(row.invitations.map(offer => offer.memberId)).size !== row.invitations.length
        || row.invitations.filter(offer => offer.role === 'lead').length > 1) fail('VALIDATION_ERROR')
      const count = Number(this.db.prepare('SELECT count(*) AS n FROM assignments WHERE task_id=?').get(task.id)!.n)
      if (count + row.invitations.length > 100) fail('VALIDATION_ERROR')
      const reuse = new ReuseService(this.c)
      const refs = this.db.prepare("SELECT conclusion_id,revision FROM reuse_closure WHERE target_kind='task' AND target_id=?").all(task.id)
      reuse.range(refs.map(ref => reuse.conclusion(String(ref.conclusion_id), Number(ref.revision))), row.invitations.map(offer => offer.memberId))
      for (const offer of row.invitations) {
        if (offer.role === 'lead') this.c.validateInvitation(task, offer.memberId, offer.schedule)
        else {
          this.c.member(offer.memberId)
          this.c.validateSchedule(offer.schedule)
          if (task.leadId === offer.memberId || offer.memberId === this.c.actor.id ||
            this.db.prepare("SELECT 1 FROM assignments WHERE task_id=? AND member_id=? AND status IN ('accepted','pending')").get(task.id, offer.memberId)) fail('INVALID_STATE')
          if (this.db.prepare("SELECT 1 FROM task_access WHERE task_id=? AND member_id=? AND access='revoked'").get(task.id, offer.memberId)) fail('FORBIDDEN')
        }
      }
      return { task, invitations: row.invitations }
    })
    const assignments: AssignmentModel[] = []
    for (const {task,invitations} of tasks) {
      const before = task.status
      if (invitations.some(offer => offer.role === 'lead')) {
        task.status = 'awaiting_acceptance'
        this.db.prepare('UPDATE tasks SET claimable=0 WHERE id=?').run(task.id)
      }
      const created = invitations.map(offer => this.c.createAssignment(task,'invitation',offer.memberId,offer.scope,offer.schedule,offer.role))
      task.version++
      task.updatedAt=new Date().toISOString()
      this.c.saveTask(task)
      for (const offer of created) {
        const detail=offer.role === 'collaborator' ? '邀请协作' : '邀请承接'
        const eventId=this.c.event(task,'invited',detail)
        this.c.outbox(task, 'invitation_created', { taskId: task.id, offerId: offer.id }, offer.id)
        this.c.recordTaskChain(task, { action: 'invited', fromStatus: before, sourceKind: 'task_event', sourceId: eventId, sourceVersion: task.version, detail })
      }
      assignments.push(...created)
    }
    return { data: { assignments } }
  }
}
