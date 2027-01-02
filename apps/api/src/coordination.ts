import { randomUUID, createHash } from 'node:crypto'
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { Artifact, Assignment, ChangeProposal, DependencyImpact, Task, TaskEvent } from '@research-agent-platform/contracts'
import type { ChangeProposalModel, DependencyImpactModel, RequestFor, TaskModel } from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { fail } from './errors.js'
import { pendingHandoff } from './task-handoffs.js'
import { ReuseService } from './reuse.js'
import { revokeTaskWorkExecutions } from './work-execution-revocation.js'

export const coordinationCommands = ['proposeChange', 'decideChange', 'withdraw', 'cancelTask', 'revokeAccess', 'selectTeamDependencyVersion', 'upload', 'artifact', 'content', 'revokeArtifact', 'events'] as const
export type CoordinationCommand = typeof coordinationCommands[number]
const now = () => new Date().toISOString()
const encode = JSON.stringify
export class Coordination {
  constructor(readonly c: Collaboration) {}
  get db() { return this.c.db }
  active(task: TaskModel) { if (task.status === 'cancelled') fail('INVALID_STATE') }
  proposal(id: string) {
    const row = this.db.prepare('SELECT task_id FROM change_proposals WHERE id=?').get(id)
    if (!row) fail('NOT_FOUND')
    this.c.task(String(row.task_id))
    return ChangeProposal.parse(JSON.parse(String(this.db.prepare('SELECT document FROM change_proposals WHERE id=?').get(id)!.document)))
  }
  artifact(id: string, allowRevoked = false) {
    const row = this.db.prepare('SELECT task_id FROM artifacts WHERE id=?').get(id)
    if (!row) fail('NOT_FOUND')
    if(this.c.access(String(row.task_id))!=='full') fail('NOT_FOUND')
    const task = this.c.task(String(row.task_id))
    if (task.status === 'cancelled') fail('NOT_FOUND')
    const file = this.db.prepare('SELECT * FROM artifacts WHERE id=?').get(id)!
    if (!allowRevoked && file.status !== 'available') fail('NOT_FOUND')
    return { model: Artifact.parse(JSON.parse(String(file.document))), key: String(file.blob_key), task }
  }
  attachments(taskId: string, refs: string[]) {
    if (new Set(refs).size !== refs.length) fail('VALIDATION_ERROR')
    for (const ref of refs) if (this.artifact(ref).model.taskId !== taskId) fail('NOT_FOUND')
  }
  authorize(name: CoordinationCommand, resource: string, body: unknown) {
    if (name === 'artifact' || name === 'content' || name === 'revokeArtifact') {
      const f = this.artifact(resource, name !== 'content')
      if (name === 'revokeArtifact' && f.task.initiatorId !== this.c.actor.id) fail('FORBIDDEN')
      return
    }
    if (name === 'decideChange') {
      const p = this.proposal(resource)
      if (!p.requiredMemberIds.includes(this.c.actor.id)) fail('FORBIDDEN')
      this.active(this.c.task(p.taskId)); return
    }
    const task = this.c.task(name === 'upload' ? (body as RequestFor<'upload'>['body']).taskId : resource)
    if (name === 'events') return
    if (name !== 'cancelTask' && name !== 'revokeAccess') this.active(task)
    const actor = this.c.actor.id
    if (['withdraw','selectTeamDependencyVersion'].includes(name) && !this.c.teamCoordination.isLead(task)) fail('FORBIDDEN')
    if (name === 'selectTeamDependencyVersion') this.c.task((body as RequestFor<'selectTeamDependencyVersion'>['body']).upstreamTaskId)
    if (['cancelTask','revokeAccess'].includes(name) && task.initiatorId !== actor) fail('FORBIDDEN')
    if (name === 'proposeChange' && !this.c.teamCoordination.isLead(task) && task.initiatorId !== actor) fail('FORBIDDEN')
    if (name === 'upload' && !this.c.teamCoordination.canContribute(task) && task.initiatorId !== actor) fail('FORBIDDEN')
  }
  saveProposal(p: ChangeProposalModel) {
    ChangeProposal.parse(p)
    this.db.prepare('UPDATE change_proposals SET status=?,version=?,document=? WHERE id=?').run(p.status,p.version,encode(p),p.id)
    if(p.status!=='pending') this.db.prepare("UPDATE outbox SET status='cancelled' WHERE aggregate_id=? AND aggregate_version=? AND kind='change_proposed' AND status IN ('pending','leased')").run(p.taskId,p.expectedTaskVersion)
  }
  supersede(task: TaskModel) {
    for (const row of this.db.prepare("SELECT document FROM change_proposals WHERE task_id=? AND status='pending'").all(task.id)) {
      const p = ChangeProposal.parse(JSON.parse(String(row.document)))
      if (p.expectedTaskVersion !== task.version) { p.status='superseded'; p.version++; this.saveProposal(p) }
    }
  }
  touch(task: TaskModel, kind: string, summary?: string): string {
    task.version++; task.updatedAt=now(); this.c.saveTask(task); return this.c.event(task,kind,summary)
  }
  edges(task: TaskModel) {
    const retained = this.db.prepare('SELECT upstream_id,revision FROM dependency_bindings WHERE task_id=?').all(task.id)
    this.db.prepare('DELETE FROM task_dependencies WHERE task_id=?').run(task.id)
    this.db.prepare('DELETE FROM dependency_bindings WHERE task_id=?').run(task.id)
    for (const edge of task.dependencies) {
      this.db.prepare('INSERT INTO task_dependencies VALUES (?,?,?)').run(task.id,edge.taskId,edge.requiredRevision)
      const bound = retained.find(row => row.upstream_id === edge.taskId && (edge.requiredRevision===null || edge.requiredRevision===row.revision))
      if (bound) this.db.prepare('INSERT INTO dependency_bindings VALUES (?,?,?)').run(task.id,edge.taskId,bound.revision!)
    }
  }
  validateDependencies(task: TaskModel, dependencies: TaskModel['dependencies'], authorId = this.c.actor.id) {
    if (new Set(dependencies.map(d=>d.taskId)).size !== dependencies.length) fail('VALIDATION_ERROR')
    for (const d of dependencies) {
      if (d.kind !== 'accepted_deliverable') fail('NOT_IMPLEMENTED')
      if (d.taskId === task.id) fail('VALIDATION_ERROR')
      const dependency=this.db.prepare("SELECT json_extract(t.document,'$.completionMode') AS completion_mode FROM tasks t JOIN task_access a ON a.task_id=t.id AND a.member_id=? AND a.access='full' WHERE t.id=? AND t.lab_id=?").get(authorId,d.taskId,this.c.labId)
      if(!dependency) fail('NOT_FOUND')
      if(dependency.completion_mode==='direct' && d.phase!=='reference') fail('VALIDATION_ERROR')
      const cycle = this.db.prepare(`WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT e.upstream_id FROM task_dependencies e JOIN chain c ON e.task_id=c.id) SELECT 1 FROM chain WHERE id=?`).get(d.taskId,task.id)
      if (cycle) fail('VALIDATION_ERROR')
    }
  }
  private acceptedDeliveries(upstreamId: string) {
    return this.db.prepare(`SELECT d.revision,d.document FROM tasks t JOIN deliverables d ON d.task_id=t.id JOIN reviews r ON r.deliverable_id=d.id
      WHERE t.id=? AND t.status!='cancelled' AND json_extract(r.document,'$.decision')='accepted'
      ORDER BY d.revision DESC`).all(upstreamId)
  }
  private availableDelivery(upstreamId: string, revision: number | null) {
    const rows = this.acceptedDeliveries(upstreamId)
    return rows.find(row =>
      (revision===null || row.revision===revision) &&
      (JSON.parse(String(row.document)).artifactRefs as string[]).every(artifactId =>
        this.db.prepare("SELECT 1 FROM artifacts WHERE id=? AND task_id=? AND status='available'").get(artifactId,upstreamId)))
  }
  private boundRevision(taskId: string, upstreamId: string) {
    const row = this.db.prepare('SELECT revision FROM dependency_bindings WHERE task_id=? AND upstream_id=?').get(taskId,upstreamId)
    return row ? Number(row.revision) : null
  }
  canReadDependency(upstreamId: string) {
    try { return this.c.access(upstreamId)==='full' } catch { return false }
  }
  dependencyVersions(task: TaskModel) {
    return task.dependencies.filter(edge=>this.canReadDependency(edge.taskId)).map(edge=>{
      const latest=this.c.teamCoordination.latestDelivery(edge.taskId)
      const currentRevision=this.boundRevision(task.id,edge.taskId)??edge.requiredRevision
      const accepted=this.availableDelivery(edge.taskId,null)
      const usedByRevisions=this.db.prepare(`SELECT d.revision,b.revision AS upstream_revision
        FROM deliverable_dependency_versions b JOIN deliverables d ON d.id=b.deliverable_id
        WHERE d.task_id=? AND b.upstream_id=? ORDER BY d.revision`).all(task.id,edge.taskId)
        .map(row=>({revision:Number(row.revision),upstreamRevision:Number(row.upstream_revision)}))
      return {taskId:edge.taskId,currentRevision,latestRevision:latest?Number(latest.revision):null,
        latestAcceptedRevision:accepted?Number(accepted.revision):null,currentUsable:Boolean(currentRevision!==null&&this.availableDelivery(edge.taskId,currentRevision)),usedByRevisions}
    })
  }
  dependenciesReady(task: TaskModel, bind = false, stage: 'overview'|'start'|'submit' = 'overview') {
    if (stage !== 'overview' && this.c.researchHandoffs.paused(task.id)) return false
    const bindings: [string, string, number][] = []
    let ready = true
    for (const d of task.dependencies) {
      if (d.kind !== 'accepted_deliverable') continue
      const required = d.phase==='before_start' || (d.phase==='before_submit' && stage!=='start')
        || (!d.phase && (stage==='overview' || (stage==='submit' && task.completionMode==='direct')))
      if (d.phase==='before_submit' && stage==='start') continue
      const bound = this.boundRevision(task.id,d.taskId)
      const available = this.availableDelivery(d.taskId,d.requiredRevision??bound)
      if (required && !available) ready = false
      if (bind && bound===null && available) bindings.push([task.id,d.taskId,Number(available.revision)])
    }
    if (ready) for (const binding of bindings) this.db.prepare('INSERT INTO dependency_bindings VALUES (?,?,?)').run(...binding)
    return ready
  }
  runnable(task: TaskModel, bind = false) {
    if (!this.dependenciesReady(task,bind,'start')) fail('INVALID_STATE')
  }
  acceptedState(task: TaskModel) {
    task.status='ready'; task.blocker=null
  }
  impact(upstream: TaskModel, kind: DependencyImpactModel['kind']) {
    const rows = this.db.prepare(`WITH RECURSIVE downstream(id) AS (SELECT task_id FROM task_dependencies WHERE upstream_id=? UNION SELECT e.task_id FROM task_dependencies e JOIN downstream d ON e.upstream_id=d.id)
      SELECT t.document FROM tasks t JOIN downstream d ON d.id=t.id WHERE t.status!='cancelled'`).all(upstream.id)
    for (const row of rows) {
      const task = Task.parse(JSON.parse(String(row.document)))
      const impact = DependencyImpact.parse({ id:randomUUID(),taskId:task.id,upstreamTaskId:upstream.id,upstreamVersion:upstream.version,kind,
        affectedRevisions:this.db.prepare('SELECT revision FROM deliverables WHERE task_id=? ORDER BY revision').all(task.id).map(r=>Number(r.revision)),createdAt:now(),acknowledgedBy:null,acknowledgedAt:null,comment:null })
      this.db.prepare('INSERT INTO dependency_impacts VALUES (?,?,?,0,?)').run(impact.id,task.id,upstream.id,encode(impact))
      const edge=task.dependencies.find(dependency=>dependency.taskId===upstream.id)
      const bound=this.boundRevision(task.id,upstream.id)??edge?.requiredRevision
      if (edge?.phase==='reference' ||
        (edge?.phase && bound && ['changed','review_returned'].includes(kind) && this.availableDelivery(upstream.id,bound))) {
        this.c.event(task,'dependency_impacted','上游工作有调整，当前引用仍保留。')
        continue
      }
      this.touch(task,'dependency_impacted')
      this.stopDispatch(task.id)
    }
  }
  deliveryVersionImpact(upstream: TaskModel, revision: number, accepted: boolean) {
    const downstream = this.db.prepare(`SELECT t.document FROM dependency_bindings b JOIN tasks t ON t.id=b.task_id
      WHERE b.upstream_id=? AND b.revision<? AND t.status!='cancelled'`).all(upstream.id,revision)
    for (const row of downstream) {
      const task=Task.parse(JSON.parse(String(row.document)))
      const affectedRevisions=this.db.prepare(`SELECT d.revision FROM deliverable_dependency_versions b
        JOIN deliverables d ON d.id=b.deliverable_id WHERE d.task_id=? AND b.upstream_id=? AND b.revision<?`)
        .all(task.id,upstream.id,revision).map(delivery=>Number(delivery.revision))
      const impact=DependencyImpact.parse({id:randomUUID(),taskId:task.id,upstreamTaskId:upstream.id,upstreamVersion:upstream.version,
        kind:'changed',affectedRevisions,createdAt:now(),acknowledgedBy:null,acknowledgedAt:null,comment:null})
      this.db.prepare('INSERT INTO dependency_impacts VALUES (?,?,?,0,?)').run(impact.id,task.id,upstream.id,encode(impact))
      this.c.event(task,'dependency_impacted',`上游交付 v${revision}${accepted?'已通过验收':'待审阅'}，仍保留当前引用。`)
    }
  }
  stopDispatch(taskId: string) {
    this.db.prepare("UPDATE outbox SET status='cancelled' WHERE aggregate_id=? AND kind NOT IN ('invitation_created','transfer_invitation_created') AND status IN ('pending','leased')").run(taskId)
  }
  cancelReplacement(task: TaskModel) {
    const handoff=pendingHandoff(this.db,task.id)
    if(!handoff?.retains_lead) return
    const offer=Assignment.parse(JSON.parse(String(this.db.prepare('SELECT document FROM assignments WHERE id=?').get(handoff.offer_id!)!.document)))
    offer.status='cancelled';offer.version++;this.c.saveAssignment(offer)
    this.db.prepare("DELETE FROM task_access WHERE task_id=? AND member_id=? AND access='summary'").run(task.id,offer.memberId!)
    this.db.prepare("UPDATE task_handoffs SET status='cancelled' WHERE offer_id=?").run(offer.id)
    this.db.prepare("UPDATE outbox SET status='cancelled' WHERE aggregate_id=? AND kind='transfer_invitation_created' AND status IN ('pending','leased')").run(task.id)
  }
  endMember(task: TaskModel, memberId: string, status: 'withdrawn'|'cancelled', transferTo: string|null = null) {
    if(task.leadId===memberId) {
      this.cancelReplacement(task)
      revokeTaskWorkExecutions(this.db,'research',task.id)
    }
    for (const row of this.db.prepare("SELECT document FROM assignments WHERE task_id=? AND member_id=? AND status IN ('accepted','pending')").all(task.id,memberId)) {
      const a = Assignment.parse(JSON.parse(String(row.document))),handoff=pendingHandoff(this.db,task.id)
      if(handoff?.offer_id===a.id) {
        this.db.prepare("UPDATE task_handoffs SET status='cancelled' WHERE offer_id=?").run(a.id)
        if(!handoff.retains_lead&&!([task.initiatorId,task.reviewerId,...task.participantIds].includes(String(handoff.from_member_id))))this.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id=?").run(task.id,handoff.from_member_id!)
      }
      a.status=status;a.transferToMemberId=transferTo;a.version++;this.c.saveAssignment(a)
    }
    if (task.leadId === memberId) { task.leadId=null;if(task.status!=='completed') task.status='unassigned';task.blocker=null;task.schedule={...task.schedule,committed:null} }
    if (!task.leadId && task.status === 'awaiting_acceptance' &&
      !this.db.prepare("SELECT 1 FROM assignments WHERE task_id=? AND role='lead' AND status IN ('pending','accepted')").get(task.id) &&
      !this.db.prepare('SELECT 1 FROM tasks WHERE id=? AND claimable=1').get(task.id)) {
      task.status='unassigned';task.blocker=null
    }
    task.participantIds=task.participantIds.filter(id=>id!==memberId)
    this.db.prepare("INSERT INTO task_access VALUES (?,?,'revoked') ON CONFLICT(task_id,member_id) DO UPDATE SET access='revoked'").run(task.id,memberId)
    this.stopDispatch(task.id)
  }
  readonly handlers: { [K in CoordinationCommand]: (r: RequestFor<K>)=>unknown } = {
    selectTeamDependencyVersion: ({params,body}) => {
      const task=this.c.task(params.id)
      this.c.checkVersion(task.version,body.expectedVersion)
      const dependency=task.dependencies.find(edge=>edge.taskId===body.upstreamTaskId)
      if (!dependency || dependency.kind!=='accepted_deliverable') fail('NOT_FOUND')
      if (dependency.requiredRevision!==null && dependency.requiredRevision!==body.revision) fail('INVALID_STATE')
      if (!this.availableDelivery(body.upstreamTaskId,body.revision)) fail('INVALID_STATE')
      this.db.prepare(`INSERT INTO dependency_bindings VALUES (?,?,?) ON CONFLICT(task_id,upstream_id) DO UPDATE SET revision=excluded.revision`)
        .run(task.id,body.upstreamTaskId,body.revision)
      const eventId=this.touch(task,'dependency_version_selected',`采用交付 v${body.revision}：${body.reason}`.slice(0,8000))
      this.c.recordTaskChain(task,{action:'dependency_version_selected',fromStatus:task.status,sourceKind:'task_event',sourceId:eventId,sourceVersion:task.version,detail:`采用交付 v${body.revision}：${body.reason}`.slice(0,2000)})
      return {data:this.c.actions(task)}
    },
    proposeChange: ({params,body}) => {
      const t=this.c.task(params.id);this.c.checkVersion(t.version,body.expectedVersion)
      const beforeStatus=t.status
      if (!t.leadId || pendingHandoff(this.db,t.id) || this.db.prepare("SELECT 1 FROM change_proposals WHERE task_id=? AND status='pending'").get(t.id)) fail('INVALID_STATE')
      const replacement=body.proposedLeadId && body.proposedLeadId!==t.leadId ? body.proposedLeadId : null
      if (replacement) this.replacementAssignment(t,replacement)
      if (Number(this.db.prepare('SELECT count(*) n FROM change_proposals WHERE task_id=?').get(t.id)!.n)>=100) fail('VALIDATION_ERROR')
      const scopeChange=!replacement
      if (scopeChange) {
        this.c.validateSchedule(body.schedule,true)
        if(encode(t.dependencies)!==encode(body.dependencies))this.validateDependencies(t,body.dependencies)
      }
      const {expectedVersion: _expectedVersion,...terms}=body
      const agreedTerms=replacement ? {goal:t.goal,acceptanceCriteria:t.acceptanceCriteria,schedule:t.schedule,dependencies:t.dependencies} : {}
      const p=ChangeProposal.parse({ ...terms,...agreedTerms,id:randomUUID(),taskId:t.id,expectedTaskVersion:t.version+1,proposedLeadId:replacement??t.leadId,createdBy:this.c.actor.id,createdAt:now(),requiredMemberIds:[...new Set(scopeChange?[t.initiatorId,t.reviewerId,t.leadId]:[t.initiatorId,t.leadId])],decisions:[{memberId:this.c.actor.id,decision:'accepted',at:now()}],status:'pending',version:1 })
      // Request's expectedVersion is not part of persisted proposal shape.
      this.db.prepare('INSERT INTO change_proposals VALUES (?,?,?,?,?)').run(p.id,t.id,p.status,p.version,encode(p))
      this.db.prepare('INSERT INTO change_decisions VALUES (?,?,?)').run(p.id,this.c.actor.id,encode(p.decisions[0]))
      this.touch(t,'change_proposed');this.c.outbox(t,'change_proposed')
      this.c.recordTaskChain(t, {action:'change_proposed', fromStatus:beforeStatus, sourceKind:'change_proposal', sourceId:p.id, sourceVersion:p.version, detail:replacement?'申请更换承接人':'提出任务变更'})
      if (p.requiredMemberIds.length===1) {
        this.apply(p,t)
        this.c.recordTaskChain(t, {action:'change_decided', fromStatus:beforeStatus, sourceKind:'change_proposal', sourceId:p.id, sourceVersion:p.version, detail:'变更已通过'})
      }
      return {data:p}
    },
    decideChange: ({params,body}) => {
      const p=this.proposal(params.id),t=this.c.task(p.taskId);this.c.checkVersion(p.version,body.expectedVersion)
      if (p.status==='superseded') fail('VERSION_CONFLICT')
      if (p.status!=='pending' || p.decisions.some(d=>d.memberId===this.c.actor.id)) fail('INVALID_STATE')
      this.c.checkVersion(t.version,p.expectedTaskVersion)
      const beforeStatus=t.status
      const d={memberId:this.c.actor.id,decision:body.decision,at:now()};p.decisions.push(d);p.version++
      this.db.prepare('INSERT INTO change_decisions VALUES (?,?,?)').run(p.id,this.c.actor.id,encode(d))
      let decided=false
      if (body.decision==='declined') {p.status='declined';this.saveProposal(p);this.touch(t,'change_decided');decided=true}
      else if (p.requiredMemberIds.every(id=>p.decisions.some(d=>d.memberId===id && d.decision==='accepted'))) {this.apply(p,t);decided=true}
      else this.saveProposal(p)
      if (decided) this.c.recordTaskChain(t, {action:'change_decided', fromStatus:beforeStatus, sourceKind:'change_proposal', sourceId:p.id, sourceVersion:p.version, detail:body.decision==='declined'?'变更被拒绝':'变更已通过'})
      return {data:p}
    },
    withdraw: ({params,body}) => {
      const t=this.c.task(params.id);this.c.checkVersion(t.version,body.expectedVersion)
      if (t.status==='completed') fail('INVALID_STATE')
      const beforeStatus=t.status
      if (body.transferToMemberId) {
        if (body.transferToMemberId===this.c.actor.id) fail('VALIDATION_ERROR')
        this.handlers.proposeChange({params,headers:{},query:{},body:{expectedVersion:t.version,scope:body.remainingScope,goal:t.goal,
          acceptanceCriteria:t.acceptanceCriteria,schedule:t.schedule,dependencies:t.dependencies,proposedLeadId:body.transferToMemberId,reason:body.reason}})
        return {data:{taskId:t.id,taskVersion:this.c.task(t.id).version,status:'transfer_requested'}}
      }
      this.endMember(t,this.c.actor.id,'withdrawn')
      if ([t.initiatorId,t.reviewerId].includes(this.c.actor.id)) this.c.grant(t.id,this.c.actor.id,'full')
      const eventId=this.touch(t,'withdrawn',body.reason);this.c.event(t,'withdrawn',body.remainingScope);this.impact(t,'withdrawn')
      this.c.recordTaskChain(t, {action:'withdrawn', fromStatus:beforeStatus, sourceKind:'task_event', sourceId:eventId, sourceVersion:t.version, detail:'退出任务'})
      return {data:{taskId:t.id,taskVersion:t.version,status:'withdrawn'}}
    },
    revokeAccess: ({params,body}) => {
      const t=this.c.task(params.id);this.c.checkVersion(t.version,body.expectedVersion)
      const beforeStatus=t.status
      if ([t.initiatorId,t.reviewerId].includes(body.memberId)) fail('FORBIDDEN')
      this.c.member(body.memberId)
      if (t.status==='cancelled') fail('INVALID_STATE')
      this.endMember(t,body.memberId,'cancelled');const eventId=this.touch(t,'access_revoked',body.reason);this.impact(t,'access_revoked')
      this.c.recordTaskChain(t, {action:'access_revoked', fromStatus:beforeStatus, sourceKind:'task_event', sourceId:eventId, sourceVersion:t.version, detail:'撤回成员权限'})
      return {data:this.c.actions(t)}
    },
    cancelTask: ({params,body}) => {
      const t=this.c.task(params.id);this.c.checkVersion(t.version,body.expectedVersion);this.active(t)
      if(t.status==='completed') fail('INVALID_STATE')
      const beforeStatus=t.status
      for (const row of this.db.prepare("SELECT document FROM assignments WHERE task_id=? AND status IN ('pending','accepted')").all(t.id)) {const a=Assignment.parse(JSON.parse(String(row.document)));a.status='cancelled';a.version++;this.c.saveAssignment(a)}
      this.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id!=?").run(t.id,t.initiatorId)
      this.db.prepare("UPDATE task_handoffs SET status='cancelled' WHERE task_id=? AND status='pending'").run(t.id)
      this.db.prepare('UPDATE tasks SET claimable=0 WHERE id=?').run(t.id)
      this.db.prepare("UPDATE outbox SET status='cancelled' WHERE aggregate_id=? AND status IN ('pending','leased')").run(t.id)
      t.status='cancelled';t.blocker=null;const eventId=this.touch(t,'cancelled',body.reason);revokeTaskWorkExecutions(this.db,'research',t.id);this.impact(t,'cancelled')
      this.c.recordTaskChain(t, {action:'cancelled', fromStatus:beforeStatus, sourceKind:'task_event', sourceId:eventId, sourceVersion:t.version, detail:'取消任务'})
      return {data:this.c.actions(t)}
    },
    upload: ({body}) => {
      const t=this.c.task(body.taskId);this.c.checkVersion(t.version,body.expectedVersion)
      if (t.status==='completed') fail('INVALID_STATE')
      if (Number(this.db.prepare('SELECT count(*) n FROM artifacts WHERE task_id=?').get(t.id)!.n)>=100) fail('VALIDATION_ERROR')
      const bytes=Buffer.from(body.contentBase64,'base64')
      if (bytes.length<1 || bytes.length>10485760) fail('PAYLOAD_TOO_LARGE')
      if (bytes.toString('base64')!==body.contentBase64 || /[\\/\x00-\x1f\x7f]/.test(body.filename)) fail('VALIDATION_ERROR')
      if (body.mediaType==='application/pdf' && !bytes.subarray(0,5).equals(Buffer.from('%PDF-'))) fail('VALIDATION_ERROR')
      if (body.mediaType==='image/png' && !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) fail('VALIDATION_ERROR')
      if (body.mediaType==='text/plain') {try{new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{fail('VALIDATION_ERROR')} if(bytes.includes(0)) fail('VALIDATION_ERROR')}
      const id=randomUUID(),key=`${id}.blob`
      if (!this.c.blobRoot) fail('SERVICE_UNAVAILABLE')
      const path=join(this.c.blobRoot,key)
      try{writeFileSync(path,bytes,{flag:'wx',mode:0o600});this.c.createdBlobs.push(path)}catch{fail('SERVICE_UNAVAILABLE')}
      const artifact=Artifact.parse({id,taskId:t.id,filename:body.filename,mediaType:body.mediaType,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),version:1,createdAt:now(),accessStatus:'available'})
      this.db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?)').run(id,t.id,this.c.actor.id,'available',1,key,encode(artifact));this.touch(t,'artifact_uploaded');return {data:artifact}
    },
    artifact: ({params})=>({data:this.artifact(params.id,true).model}),
    content: ({params})=>{
      const file=this.artifact(params.id)
      if (!this.c.blobRoot) fail('SERVICE_UNAVAILABLE')
      try { const bytes=readFileSync(join(this.c.blobRoot,file.key));if(bytes.length!==file.model.size || createHash('sha256').update(bytes).digest('hex')!==file.model.sha256) fail('SERVICE_UNAVAILABLE');return bytes }catch{fail('SERVICE_UNAVAILABLE')}
    },
    revokeArtifact: ({params,body})=>{
      const file=this.artifact(params.id,true);this.c.checkVersion(file.model.version,body.expectedVersion)
      if(file.model.accessStatus==='revoked') fail('INVALID_STATE')
      file.model.version++;file.model.accessStatus='revoked'
      this.db.prepare("UPDATE artifacts SET status='revoked',version=?,document=? WHERE id=?").run(file.model.version,encode(file.model),file.model.id)
      this.db.prepare('INSERT INTO artifact_revocations VALUES (?,?,?,?)').run(file.model.id,this.c.actor.id,body.reason,now())
      this.touch(file.task,'artifact_revoked');this.stopDispatch(file.task.id);this.impact(file.task,'artifact_revoked');return {data:file.model}
    },
    events: ({params,query})=>{
      this.c.task(params.id);const base={kind:'events',taskId:params.id,limit:query.limit??30};const cursor=this.c.cursor(base,query.cursor)
      const rows=this.db.prepare('SELECT sequence,document FROM task_events WHERE task_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(params.id,Number(cursor?.last??0),base.limit+1)
      return {data:rows.slice(0,base.limit).map(r=>TaskEvent.parse(JSON.parse(String(r.document)))),nextCursor:rows.length>base.limit?this.c.nextCursor(base,String(rows[base.limit-1]!.sequence)):null}
    },
  }
  replacementAssignment(task: TaskModel, memberId: string) {
    if (!['ready','in_progress','changes_requested','in_review'].includes(task.status) ||
      this.db.prepare("SELECT 1 FROM assignments WHERE task_id=? AND role='lead' AND status='pending'").get(task.id)) fail('INVALID_STATE')
    const previous=this.db.prepare("SELECT id FROM assignments WHERE task_id=? AND member_id=? AND role='lead' AND status='accepted'").get(task.id,task.leadId)
    if (!previous) fail('INVALID_STATE')
    this.c.member(memberId)
    if (this.db.prepare("SELECT 1 FROM task_access WHERE task_id=? AND member_id=? AND access='revoked'").get(task.id,memberId)) fail('FORBIDDEN')
    if (Number(this.db.prepare('SELECT count(*) n FROM assignments WHERE task_id=?').get(task.id)!.n)>=100) fail('VALIDATION_ERROR')
    return String(previous.id)
  }
  private applyReplacement(p: ChangeProposalModel,t: TaskModel,memberId: string) {
    const previous=this.replacementAssignment(t,memberId)
    const reuse=new ReuseService(this.c)
    const refs=this.db.prepare("SELECT conclusion_id,revision FROM reuse_closure WHERE target_kind='task' AND target_id=?").all(t.id)
    reuse.range(refs.map(row=>reuse.conclusion(String(row.conclusion_id),Number(row.revision))),[memberId])
    const schedule={...t.schedule,committed:null}
    const priorSummary=String(this.db.prepare('SELECT summary_document FROM tasks WHERE id=?').get(t.id)!.summary_document)
    // The approved lead offer supersedes any unanswered collaborator offer to
    // the same member. A collaborator who already accepted can still contribute.
    const pending=this.db.prepare("SELECT document FROM assignments WHERE task_id=? AND member_id=? AND role='collaborator' AND status='pending'").get(t.id,memberId)
    if(pending){
      const assignment=Assignment.parse(JSON.parse(String(pending.document)))
      assignment.status='cancelled';assignment.version++;this.c.saveAssignment(assignment)
    }
    const offer=this.c.createAssignment(t,'invitation',memberId,p.scope,schedule)
    this.db.prepare("INSERT INTO task_handoffs VALUES(?,?,?,?,?,?,?,'pending')").run(offer.id,t.id,previous,t.leadId,t.status,encode(t.schedule),priorSummary)
    p.status='accepted';this.saveProposal(p);this.touch(t,'change_decided')
    this.c.outbox(t,'transfer_invitation_created',{taskId:t.id,requestedBy:t.initiatorId,offerId:offer.id})
  }
  apply(p: ChangeProposalModel,t: TaskModel) {
    if (p.proposedLeadId && p.proposedLeadId!==t.leadId) { this.applyReplacement(p,t,p.proposedLeadId); return }
    const changedDependencies=encode(t.dependencies)!==encode(p.dependencies)
    if(changedDependencies)this.validateDependencies(t,p.dependencies,p.createdBy)
    this.c.validateSchedule(p.schedule,true)
    t.goal=p.goal;t.acceptanceCriteria=p.acceptanceCriteria;t.schedule=p.schedule;t.dependencies=p.dependencies
    for(const row of this.db.prepare("SELECT document FROM assignments WHERE task_id=? AND role='lead' AND status='accepted'").all(t.id)) {const a=Assignment.parse(JSON.parse(String(row.document)));a.commitment={scope:p.scope,schedule:p.schedule,acceptedAt:now()};a.version++;this.c.saveAssignment(a)}
    if (['completed','in_review'].includes(t.status)) {t.status='changes_requested';t.blocker=null;delete t.completionNote}
    p.status='accepted';this.saveProposal(p);if(changedDependencies)this.edges(t);this.touch(t,'change_decided')
    this.db.prepare("UPDATE tasks SET summary_document=json_set(summary_document,'$.deliverable',?,'$.acceptanceCriteria',?,'$.schedule',json(?)) WHERE id=?").run(p.scope,p.acceptanceCriteria,encode(p.schedule),t.id)
    this.stopDispatch(t.id);this.impact(t,'changed')
  }
}
export function cleanBlobs(paths: string[]) { for(const path of paths) { try{unlinkSync(path)}catch{/* inaccessible orphan; no public file route */} } }
