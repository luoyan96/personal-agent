import { createHash, randomUUID } from 'node:crypto'
import { GroupAssistantSharingOutput, Plan, routes, type GroupDraftAssignment, type GroupSharedReference, type RequestFor, type groupSharingRoutes } from '@research-agent-platform/contracts'
import type { z } from 'zod'
import type { ChatService } from './chat.js'
import { fail } from './errors.js'
import { groupOrganizationState, startGroupOrganization, stopGroupOrganization } from './group-organization.js'
import { hasLabMembership } from './lab-access.js'
import { clearWithdrawnGroupDerivations, groupAudience, groupBoundary, groupDerivedMessageCurrent, groupSourceMessagesCurrent, groupVersionCurrent, groupVersionRow, personalGroupQuoteReceipt, storeGroupMessageSources } from './group-sharing-sources.js'

export type GroupSharingCommand = keyof typeof groupSharingRoutes
type GroupOutput = z.infer<typeof GroupAssistantSharingOutput>
type GroupChange = RequestFor<'changeGroupSharing'>['body']
type TaskChange = RequestFor<'changeTaskCommunication'>['body']
type Entry = NonNullable<ReturnType<typeof groupVersionRow>>
type Receipt = { id: string; conversationId?: string }

const now = (s: ChatService) => new Date(s.clock()).toISOString()

function groupAccess(s: ChatService, id: string) {
  const group = s.conversation(id,false)
  const boundary = groupBoundary(s.db,id,s.c.actor.id)
  if (group.kind!=='group' || !boundary) fail('NOT_FOUND')
  return { group, boundary }
}

function activeEntry(s: ChatService, groupId: string, ref: GroupSharedReference, exact = true) {
  const { boundary } = groupAccess(s,groupId)
  const row = groupVersionRow(s.db,ref)
  if (!row || !groupVersionCurrent(s.db,groupId,ref,boundary,false)) fail('NOT_FOUND')
  if (exact) s.c.checkVersion(Number(row.version),ref.version)
  return row
}

function sources(row: Entry) {
  return JSON.parse(String(row.source_ids)) as string[]
}

function sharedRefs(row: Entry) {
  return JSON.parse(String(row.shared_refs)) as GroupSharedReference[]
}

function publication(s: ChatService, groupId: string, version: number, row: Entry, boundary: NonNullable<ReturnType<typeof groupBoundary>>) {
  return { version, text: String(row.body), createdAt: String(row.version_at), sourceMessageIds: sources(row)
    .filter(id => groupSourceMessagesCurrent(s.db,groupId,[id],boundary.messageFloor,boundary.joinedAtMs)) }
}

function putVersion(s: ChatService, entryId: string, version: number, text: string, ids: string[], refs: GroupSharedReference[], assignments?: GroupDraftAssignment[]) {
  s.db.prepare(`INSERT INTO group_shared_versions(entry_id,version,body,source_ids,shared_refs,authored_by,created_at,assignment_draft) VALUES (?,?,?,?,?,?,?,?)`)
    .run(entryId,version,text,JSON.stringify(ids),JSON.stringify(refs),s.c.actor.id,now(s),assignments ? JSON.stringify(assignments) : null)
}

function createEntry(s: ChatService, groupId: string, item: GroupOutput['entries'][number], refs: GroupSharedReference[] = [], sessionId?: string) {
  const id = randomUUID()
  s.db.prepare(`INSERT INTO group_shared_entries(id,conversation_id,manager_id,kind,version,publication_version,withdrawn_at,created_at,organization_session_id)
    VALUES (?,?,?,?,1,1,NULL,?,?)`).run(id,groupId,s.c.actor.id,item.kind,now(s),sessionId??null)
  putVersion(s,id,1,item.text,item.sourceMessageIds,refs,item.assignments)
  return { id,version: 1 }
}

function readGroup(s: ChatService, id: string) {
  const { group,boundary } = groupAccess(s,id)
  const entries = s.db.prepare(`SELECT id,version,kind FROM group_shared_entries WHERE conversation_id=? AND withdrawn_at IS NULL
    ORDER BY created_at DESC,rowid DESC`).all(id).flatMap(entry => {
    const ref = { id: String(entry.id), version: Number(entry.version) }
    if (!groupVersionCurrent(s.db,id,ref,boundary)) return []
    const row = groupVersionRow(s.db,ref)!
    const canManage = row.manager_id===s.c.actor.id
    const ownRef = s.db.prepare('SELECT selected_version FROM group_personal_references WHERE member_id=? AND entry_id=?').get(s.c.actor.id,ref.id)
    const history = s.db.prepare('SELECT version FROM group_shared_versions WHERE entry_id=? AND version<? ORDER BY version DESC').all(ref.id,ref.version).flatMap(value => {
      const old = { id: ref.id, version: Number(value.version) }
      return groupVersionCurrent(s.db,id,old,boundary,false) ? [publication(s,id,old.version,groupVersionRow(s.db,old)!,boundary)] : []
    }).slice(0,20)
    const corrections = s.db.prepare(`SELECT id,target_version,body,created_at FROM group_shared_corrections WHERE entry_id=? AND status='pending'
      AND target_version=? AND (? OR proposed_by=?) ORDER BY created_at DESC LIMIT 20`).all(ref.id,ref.version,Number(canManage),s.c.actor.id)
      .map(r => ({ id: r.id,expectedVersion: r.target_version,text:r.body,createdAt:r.created_at }))
    return [{ ...publication(s,id,ref.version,row,boundary),id:ref.id,kind:entry.kind,canManage,
      canWithdraw:canManage||group.ownerMemberId===s.c.actor.id, selectedVersion:ownRef?.selected_version ?? null,
      republished:Number(row.publication_version)>1,history,corrections }]
  }).slice(0,100)
  return { entries, messageFloor: boundary.messageFloor, canPublish: group.ownerMemberId===s.c.actor.id }
}

function groupWrite(s: ChatService, id: string, body: GroupChange): Receipt {
  const { group,boundary } = groupAccess(s,id)
  if (body.action==='start_organization') return startGroupOrganization(s,group,body.minutes)
  if (body.action==='stop_organization') {
    if (group.ownerMemberId!==s.c.actor.id) fail('FORBIDDEN')
    stopGroupOrganization(s,id,body.sessionId)
    return { id:body.sessionId }
  }
  if (body.action==='publish') {
    if (group.ownerMemberId!==s.c.actor.id) fail('FORBIDDEN')
    const audience = groupAudience(s.db,id)
    if (!groupSourceMessagesCurrent(s.db,id,body.sourceMessageIds,audience.messageFloor,audience.joinedAtMs) ||
      body.sourceMessageIds.some(messageId => !groupDerivedMessageCurrent(s.db,messageId,s.c.actor.id,true))) fail('NOT_FOUND')
    return { id: createEntry(s,id,body).id }
  }
  const row = activeEntry(s,id,body.entry)
  const entryId = body.entry.id, next = body.entry.version+1
  const manager = row.manager_id===s.c.actor.id
  if (body.action==='republish' || body.action==='withdraw') {
    if (!manager && group.ownerMemberId!==s.c.actor.id) fail('FORBIDDEN')
    if (body.action==='republish') {
      putVersion(s,entryId,next,String(row.body),sources(row),sharedRefs(row),draftAssignments(row))
      s.db.prepare('UPDATE group_shared_entries SET version=?,publication_version=? WHERE id=?').run(next,next,entryId)
    } else {
      s.db.prepare('UPDATE group_shared_entries SET withdrawn_at=? WHERE id=?').run(now(s),entryId)
      clearWithdrawnGroupDerivations(s.db,id,{kind:'entry',id:entryId},now(s))
    }
    s.db.prepare("UPDATE group_shared_corrections SET status='stale' WHERE entry_id=? AND status='pending'").run(entryId)
    return { id: entryId }
  }
  if (body.action==='propose_correction') {
    const correctionId = randomUUID()
    s.db.prepare("INSERT INTO group_shared_corrections VALUES (?,?,?,?,?,'pending',?)").run(correctionId,entryId,s.c.actor.id,body.entry.version,body.text,now(s))
    return { id: correctionId }
  }
  if (body.action==='review_correction') {
    if (!manager) fail('FORBIDDEN')
    const correction = s.db.prepare("SELECT b.* FROM group_shared_corrections b WHERE b.id=? AND b.entry_id=? AND b.target_version=? AND b.status='pending'")
      .get(body.correctionId,entryId,body.entry.version)
    if (!correction) fail('VERSION_CONFLICT')
    s.db.prepare('UPDATE group_shared_corrections SET status=? WHERE id=?').run(body.approve?'accepted':'rejected',body.correctionId)
    if (body.approve) {
      putVersion(s,entryId,next,String(correction.body),sources(row),sharedRefs(row))
      s.db.prepare('UPDATE group_shared_entries SET version=? WHERE id=?').run(next,entryId)
      s.db.prepare("UPDATE group_shared_corrections SET status='stale' WHERE entry_id=? AND status='pending'").run(entryId)
    }
    return { id: body.correctionId }
  }
  if (body.action==='confirm_personal') {
    const existing = s.db.prepare('SELECT selected_version FROM group_personal_references WHERE member_id=? AND entry_id=?').get(s.c.actor.id,entryId)
    s.db.prepare(`INSERT INTO group_personal_references VALUES (?,?,?,?) ON CONFLICT(member_id,entry_id)
      DO UPDATE SET selected_version=excluded.selected_version,updated_at=excluded.updated_at`).run(s.c.actor.id,entryId,body.entry.version,now(s))
    const result = routes.personalConversation.response.parse(s.handle('personalConversation',{ params:{},query:{},headers:{},body:{} }))
    const personal = result.data.conversation.id
    if (existing?.selected_version!==body.entry.version) {
      const receipt = s.message(personal,{ senderContactId:result.data.agent.id,origin:'service',text:personalGroupQuoteReceipt,mentions:[],resources:[],actionIds:[],turnId:null })
      storeGroupMessageSources(s.db,receipt.id,id,[],[body.entry])
    }
    return { id: entryId,conversationId:personal }
  }
  if (body.action==='publish_back') {
    const selected = s.db.prepare('SELECT selected_version FROM group_personal_references WHERE member_id=? AND entry_id=?').get(s.c.actor.id,entryId)
    if (selected?.selected_version!==body.entry.version || !groupVersionCurrent(s.db,id,body.entry,groupAudience(s.db,id))) fail('FORBIDDEN')
    const message = s.message(id,{ senderContactId:s.human().id,origin:'human',text:body.text,mentions:[],resources:[],actionIds:[],turnId:null })
    storeGroupMessageSources(s.db,message.id,id,[],[body.entry])
    return { id: message.id }
  }
  if (!manager || row.kind!=='task_draft') fail('FORBIDDEN')
  if (group.labId && group.labId!==s.c.labId) fail('FORBIDDEN')
  if (!groupVersionCurrent(s.db,id,body.entry,boundary)) fail('NOT_FOUND')
  if (body.action==='dispatch_group_assignment_draft') return dispatchGroupDraft(s,id,body)
  if (s.db.prepare('SELECT 1 FROM group_assignment_batches WHERE entry_id=?').get(entryId)) fail('INVALID_STATE')
  const existing = s.db.prepare(`SELECT s.plan_id FROM group_shared_plan_sources s JOIN plans p ON p.id=s.plan_id
    WHERE s.entry_id=? AND s.entry_version=? AND p.owner_id=?`).get(entryId,body.entry.version,s.c.actor.id)
  if (existing) return { id:String(existing.plan_id) }
  const text = String(row.body)
  const result = routes.createPlan.response.parse(s.c.handlers.createPlan({ params:{},query:{},headers:{}, body:{ labId:s.c.labId,goal:text,unresolvedQuestions:[],
    proposedItems:[{ id:'group_step',title:text.slice(0,200),goal:text,deliverable:'按发起人核对的目标形成可查成果。',
      acceptanceCriteria:'由发起人在确认计划前补充并核对。',allocation:{kind:'self'},dependencies:[],
      schedule:{suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null},inputArtifactIds:[],budget:null }] } }))
  s.db.prepare('INSERT INTO group_shared_plan_sources VALUES (?,?,?)').run(result.data.id,entryId,body.entry.version)
  return { id: result.data.id }
}

function draftAssignments(row: Entry) {
  return typeof row.assignment_draft==='string' ? JSON.parse(row.assignment_draft) as GroupDraftAssignment[] : undefined
}

function draftMembers(s: ChatService, groupId: string, entry: GroupSharedReference) {
  return s.db.prepare(`SELECT DISTINCT c.owner_id AS id, p.display_name FROM chat_members m
    JOIN chat_contacts c ON c.id=m.contact_id AND c.kind='human'
    JOIN members p ON p.id=c.owner_id JOIN auth_accounts a ON a.member_id=p.id AND a.disabled=0
    WHERE m.conversation_id=? AND m.status='joined' AND c.owner_id<>? ORDER BY p.display_name,p.id`).all(groupId,s.c.actor.id)
    .filter(member=>{
      const id=String(member.id), boundary=groupBoundary(s.db,groupId,id)
      return !!boundary && hasLabMembership(s.db,id,s.c.labId) && groupVersionCurrent(s.db,groupId,entry,boundary)
    })
    .map(member=>({ id:String(member.id), displayName:String(member.display_name) }))
}

function groupDraftEntry(s: ChatService, groupId: string, entry: GroupSharedReference) {
  const { group } = groupAccess(s,groupId)
  const row = activeEntry(s,groupId,entry)
  if (row.kind!=='task_draft' || row.manager_id!==s.c.actor.id || group.labId && group.labId!==s.c.labId) fail('FORBIDDEN')
  return row
}

function readGroupDraft(s: ChatService, groupId: string, entryId: string) {
  groupAccess(s,groupId)
  const row = s.db.prepare('SELECT version FROM group_shared_entries WHERE id=? AND conversation_id=?').get(entryId,groupId)
  if (!row) fail('NOT_FOUND')
  const entry = { id:entryId, version:Number(row.version) }
  const draft = groupDraftEntry(s,groupId,entry)
  const members = draftMembers(s,groupId,entry), eligible = new Set(members.map(member=>member.id))
  const batch = s.db.prepare('SELECT assignment_count FROM group_assignment_batches WHERE entry_id=?').get(entryId)
  const assignments = draftAssignments(draft) ?? []
  return { entry, assignments:assignments.map(item=>({ ...item, memberId:item.memberId && eligible.has(item.memberId)?item.memberId:null })),
    members, sentCount:Number(batch?.assignment_count??0) }
}

function dispatchGroupDraft(s: ChatService, groupId: string, body: Extract<GroupChange,{action:'dispatch_group_assignment_draft'}>) {
  const { entry, assignments } = body
  const digest = createHash('sha256').update(JSON.stringify(assignments)).digest('hex')
  const prior = s.db.prepare('SELECT * FROM group_assignment_batches WHERE entry_id=?').get(entry.id)
  if (prior) {
    if (prior.entry_version!==entry.version || prior.request_hash!==digest) fail('VERSION_CONFLICT')
    return { id:String(prior.plan_id) }
  }
  const eligible = new Set(draftMembers(s,groupId,entry).map(member=>member.id))
  if (assignments.some(item=>!eligible.has(item.memberId))) fail('FORBIDDEN')
  if (new Set(assignments.map(item=>JSON.stringify([item.memberId,item.title,item.scope]))).size!==assignments.length) fail('VALIDATION_ERROR')
  const legacyDrafts = s.db.prepare(`SELECT p.document FROM group_shared_plan_sources s JOIN plans p ON p.id=s.plan_id WHERE s.entry_id=? AND p.owner_id=?`)
    .all(entry.id,s.c.actor.id).map(row=>Plan.parse(JSON.parse(String(row.document))))
  if (legacyDrafts.some(plan=>plan.status==='confirmed')) fail('INVALID_STATE')
  const planInput = { labId:s.c.labId, goal:'群讨论分工', unresolvedQuestions:[], proposedItems:assignments.map((item,index)=>({
    id:`assignment_${index+1}`, title:item.title, goal:item.timingNote ? `${item.scope}\n讨论时间备注：${item.timingNote}` : item.scope,
    deliverable:item.timingNote ? `${item.scope}\n讨论时间备注：${item.timingNote}` : item.scope, acceptanceCriteria:item.acceptanceCriteria,
    allocation:{ kind:'invitation' as const, memberId:item.memberId }, dependencies:[], inputArtifactIds:[], budget:null,
    schedule:{ suggested:item.suggestedDate ? { value:item.suggestedDate, source:'suggestion' as const, confirmed:false } : null,
      hardDeadline:null, committed:null, estimatedHumanHours:null, checkpoint:null },
  })) }
  const plan = routes.createPlan.response.parse(s.c.handlers.createPlan({ params:{},query:{},headers:{},body:planInput })).data
  s.c.handlers.confirmPlan({ params:{id:plan.id},query:{},headers:{},body:{expectedVersion:plan.version} })
  for (const draft of legacyDrafts) if (draft.status==='draft') s.c.savePlan({ ...draft, status:'superseded', version:draft.version+1 })
  s.db.prepare('INSERT INTO group_assignment_batches VALUES (?,?,?,?,?)').run(entry.id,entry.version,plan.id,assignments.length,digest)
  return { id:plan.id }
}

export function readPersonalGroupReferences(s: ChatService) {
  return s.db.prepare(`SELECT p.*,e.conversation_id,e.version FROM group_personal_references p JOIN group_shared_entries e ON e.id=p.entry_id
    WHERE p.member_id=? ORDER BY p.updated_at DESC LIMIT 100`).all(s.c.actor.id).map(value => {
    const id = String(value.entry_id), selectedVersion = Number(value.selected_version)
    const groupId = String(value.conversation_id), currentVersion = Number(value.version)
    const boundary = groupBoundary(s.db,groupId,s.c.actor.id)
    if (!boundary || !groupVersionCurrent(s.db,groupId,{id,version:currentVersion},boundary))
      return { id,selectedVersion,currentVersion:null,groupId:null,groupTitle:null,text:null }
    const row = groupVersionRow(s.db,{ id,version:selectedVersion })
    return { id,selectedVersion,currentVersion,groupId,groupTitle:s.conversation(groupId,false).title,
      text:row&&groupVersionCurrent(s.db,groupId,{id,version:selectedVersion},boundary,false)?String(row.body):null }
  })
}

function taskGroupManager(s: ChatService, task: ReturnType<ChatService['c']['task']>) {
  return task.initiatorId===s.c.actor.id || task.leadId===s.c.actor.id
}

function readTask(s: ChatService, taskId: string) {
  const task = s.c.task(taskId), manager = taskGroupManager(s,task)
  const groups = s.db.prepare(`SELECT c.id FROM chat_members m JOIN chat_conversations c ON c.id=m.conversation_id
    WHERE m.contact_id=? AND m.status='joined' AND c.kind='group' ORDER BY json_extract(c.document,'$.updatedAt') DESC`).all(s.human().id).flatMap(value => {
    const id = String(value.id)
    if (!groupBoundary(s.db,id,s.c.actor.id)) return []
    const group = s.conversation(id,false), linked = s.rawConversation(id).taskIds.includes(taskId)
    const canLink = manager && group.ownerMemberId===s.c.actor.id && (!group.labId || group.labId===task.labId)
    return linked||canLink?[{ id,title:group.title,linked,canLink,version:group.version }]:[]
  }).slice(0,200)
  const linked = new Set(groups.filter(group => group.linked).map(group => group.id))
  const notes = s.db.prepare('SELECT * FROM task_communication_notes WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100').all(taskId).map(note => {
    const base = { id:note.id,kind:note.kind,createdAt:note.created_at }
    if (!note.entry_id) return { ...base,text:note.body,entry:null,currentVersion:null }
    const entry = { id:String(note.entry_id),version:Number(note.entry_version) }, row = groupVersionRow(s.db,entry)
    const groupId = String(row?.conversation_id), boundary = linked.has(groupId)?groupBoundary(s.db,groupId,s.c.actor.id):undefined
    if (!row || !boundary || !groupVersionCurrent(s.db,groupId,entry,boundary,false)) return { ...base,text:null,entry:null,currentVersion:null }
    return { ...base,text:row.body,entry,currentVersion:row.version }
  })
  return { groups,notes }
}

function taskWrite(s: ChatService, taskId: string, body: TaskChange): Receipt {
  const task = s.c.task(taskId)
  if (task.status==='cancelled') fail('INVALID_STATE')
  if (body.action==='link' || body.action==='unlink') {
    const { group } = groupAccess(s,body.groupId)
    if (!taskGroupManager(s,task) || group.ownerMemberId!==s.c.actor.id || group.labId && group.labId!==task.labId) fail('FORBIDDEN')
    s.c.checkVersion(group.version,body.expectedVersion)
    const canonical = s.rawConversation(group.id), linked = canonical.taskIds.includes(taskId)
    if (body.action==='link' && !linked) {
      if (canonical.taskIds.length>=100) fail('INVALID_STATE')
      canonical.taskIds.push(taskId)
    } else if (body.action==='unlink' && linked) {
      canonical.taskIds = canonical.taskIds.filter(id => id!==taskId)
    } else return { id: group.id }
    canonical.version++
    canonical.updatedAt = now(s)
    s.saveConversation(canonical)
    return { id: group.id }
  }
  const noteId = randomUUID()
  if (body.action==='cite') {
    const source = groupVersionRow(s.db,body.entry), groupId = String(source?.conversation_id)
    activeEntry(s,groupId,body.entry)
    if (!s.rawConversation(groupId).taskIds.includes(taskId)) fail('FORBIDDEN')
    s.db.prepare("INSERT INTO task_communication_notes VALUES (?,?,?,'reference',NULL,?,?,?)")
      .run(noteId,taskId,s.c.actor.id,body.entry.id,body.entry.version,now(s))
  } else {
    s.db.prepare('INSERT INTO task_communication_notes VALUES (?,?,?,?,?,NULL,NULL,?)').run(noteId,taskId,s.c.actor.id,body.kind,body.text,now(s))
  }
  return { id:noteId }
}

function keyed(s: ChatService, name: GroupSharingCommand, id: string, key: string, body: GroupChange|TaskChange, write: () => Receipt) {
  const args = [s.c.actor.id,name,id,key] as const
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  const cached = s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(...args)
  if (cached) {
    if (cached.request_hash!==digest) fail('IDEMPOTENCY_CONFLICT')
    return JSON.parse(String(cached.response_json)) as Receipt
  }
  const receipt = write()
  s.db.prepare('INSERT INTO idempotency_results(actor_id,command,resource_id,key,request_hash,response_json,http_status,created_at) VALUES (?,?,?,?,?,?,200,?)')
    .run(...args,digest,JSON.stringify(receipt),now(s))
  return receipt
}

export function runGroupSharing(s: ChatService, name: GroupSharingCommand, raw: RequestFor<GroupSharingCommand>) {
  if (name==='personalGroupReferences') return { data:readPersonalGroupReferences(s) }
  const id = (raw.params as { id: string }).id
  if (name==='groupHistoryBoundary') {
    const {messageFloor,joinedAtMs}=groupAccess(s,id).boundary
    return {data:{messageFloor,joinedAtMs}}
  }
  if (name==='groupSharing') return { data:readGroup(s,id) }
  if (name==='groupOrganization') return { data:groupOrganizationState(s,groupAccess(s,id).group) }
  if (name==='groupAssignmentDraft') return { data:readGroupDraft(s,id,(raw as RequestFor<'groupAssignmentDraft'>).params.entryId) }
  if (name==='taskCommunication') return { data:readTask(s,id) }
  if (name==='changeGroupSharing') {
    groupAccess(s,id)
    const input = raw as RequestFor<'changeGroupSharing'>
    if (input.body.action==='dispatch_group_assignment_draft') groupDraftEntry(s,id,input.body.entry)
    return { data:keyed(s,name,id,input.headers['Idempotency-Key'],input.body,() => groupWrite(s,id,input.body)) }
  }
  s.c.task(id)
  const input = raw as RequestFor<'changeTaskCommunication'>
  return { data:keyed(s,name,id,input.headers['Idempotency-Key'],input.body,() => taskWrite(s,id,input.body)) }
}

export function groupAssistantSharedContext(s: ChatService, id: string) {
  const boundary = groupAudience(s.db,id)
  return s.db.prepare(`SELECT id,kind,version FROM group_shared_entries WHERE conversation_id=? AND withdrawn_at IS NULL
    ORDER BY created_at DESC,rowid DESC`).all(id).flatMap(value => {
    const ref = { id:String(value.id),version:Number(value.version) }
    return groupVersionCurrent(s.db,id,ref,boundary) ? [{ ...ref,kind:value.kind,text:String(groupVersionRow(s.db,ref)!.body) }] : []
  }).slice(0,6).map(({text,...entry}) => ({...entry,text:text.slice(0,420)}))
}

export function groupAssistantSharingMode(text: string, mentions: {contactId:string;start:number;end:number}[]|undefined, assistantId:string): 'organize'|'task_draft'|undefined {
  if (!mentions?.some(mention=>mention.contactId===assistantId))return
  let offset=text.length-text.trimStart().length
  for (const mention of [...mentions].sort((a,b)=>a.start-b.start)) {
    if(mention.start!==offset)break
    offset=mention.end
    while(offset<text.length&&/[\s，,:：]/.test(text[offset]!))offset++
  }
  const request = text.slice(offset).trim().replace(/^(请|麻烦|能否|能不能|帮忙|帮我们|帮我|可以|你能|你可以|协助|先|来|一下)+/, '')
  if (/(?:不要|不用|不必|不建议|无需|别|勿)(?:.{0,12})(?:写|记|保存|发|同步|更新|公开|整理|起草|拟定)|只(?:给我|在聊天|回复|回答)|仅(?:回复|回答)|不(?:写入|记录|保存|发布|同步|公开)|是什么|什么意思|怎么做|如何理解/.test(request))return
  if (/^(起草|拟定|拟写).{0,20}(任务|分工|工作)/.test(request))return 'task_draft'
  if (/^(起草|拟定|拟写|拟个|提出|生成|整理|准备|给出).{0,28}(任务|分工|工作).{0,18}(草案|提议|建议|方案)/.test(request)) return 'task_draft'
  if (/^(整理|梳理|归纳|总结|汇总|提炼|记录|列出|形成|生成)(?:.{0,28})(?:本群|讨论|群聊|聊天|决定|决策|约束|未决|问题|下一步|纪要|共识)/.test(request)) return 'organize'
  if (/^(整理|梳理|归纳|总结|汇总)(一下|下)?[。！？?！\s]*$/.test(request) ||
    /^把.{0,40}(?:讨论|群聊|聊天|决定|决策|约束|未决|问题|下一步|纪要|共识).{0,30}(整理|梳理|归纳|总结|汇总)/.test(request))return 'organize'
}

export function saveGroupAssistantEntries(s: ChatService, groupId: string, mode: 'organize'|'task_draft'|'automatic', output: GroupOutput,
  requestId: string, evidence: string[], refs: GroupSharedReference[], newEvidence: string[] = [], sessionId?: string) {
  const audience = groupAudience(s.db,groupId), allowed = new Set(evidence)
  if (!groupSourceMessagesCurrent(s.db,groupId,evidence,audience.messageFloor,audience.joinedAtMs) || evidence.some(id => !groupDerivedMessageCurrent(s.db,id,s.c.actor.id,true)) ||
    refs.some(ref => !groupVersionCurrent(s.db,groupId,ref,audience))) fail('VERSION_CONFLICT')
  const kinds = new Set(['decision','constraint','open_question','next_step'])
  const entries = output.entries.filter(entry => mode==='task_draft'?entry.kind==='task_draft':kinds.has(entry.kind) || mode==='automatic'&&entry.kind==='task_draft')
  if (entries.length!==output.entries.length || entries.filter(entry=>entry.kind==='task_draft').length>1 ||
    entries.some(entry => entry.sourceMessageIds.some(id => !allowed.has(id)) || entry.kind!=='task_draft'&&entry.assignments)) fail('VALIDATION_ERROR')
  const recent = new Set(newEvidence)
  return entries.filter(entry=>mode!=='automatic'||entry.sourceMessageIds.some(id=>recent.has(id))).flatMap(entry => {
    if (sessionId && entry.kind==='task_draft') return saveAutomaticDraft(s,groupId,sessionId,entry)
    const sourceMessageIds = mode==='automatic'?entry.sourceMessageIds:[...new Set([requestId,...entry.sourceMessageIds])].slice(0,12)
    const existing = s.db.prepare(`SELECT e.id,e.version FROM group_shared_entries e JOIN group_shared_versions v ON v.entry_id=e.id AND v.version=e.version
      WHERE e.conversation_id=? AND e.kind=? AND e.withdrawn_at IS NULL AND v.body=? AND
      ((v.source_ids=? AND v.shared_refs=?) OR e.organization_session_id=?) LIMIT 1`)
      .get(groupId,entry.kind,entry.text,JSON.stringify(sourceMessageIds),JSON.stringify(refs),sessionId??null)
    return [existing ? {id:String(existing.id),version:Number(existing.version)} : createEntry(s,groupId,{...entry,sourceMessageIds},refs,sessionId)]
  })
}

function draftAssignmentKey(item: Pick<GroupDraftAssignment,'title'|'memberId'>) {
  const title = item.title.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu,'')
  return `${item.memberId??''}:${title}`
}

function saveAutomaticDraft(s: ChatService, groupId: string, sessionId: string, proposal: GroupOutput['entries'][number]) {
  if (!proposal.assignments?.length) return []
  const seen = new Set<string>()
  const handled = s.db.prepare(`SELECT e.id,v.assignment_draft,p.document FROM group_shared_entries e
    LEFT JOIN group_assignment_batches b ON b.entry_id=e.id
    JOIN group_shared_versions v ON v.entry_id=e.id AND v.version=coalesce(b.entry_version,e.version)
    LEFT JOIN plans p ON p.id=b.plan_id WHERE e.organization_session_id=? AND e.kind='task_draft'
      AND (b.entry_id IS NOT NULL OR e.withdrawn_at IS NOT NULL)`).all(sessionId)
  for (const row of handled) {
    if (typeof row.assignment_draft==='string') {
      for (const item of JSON.parse(row.assignment_draft) as GroupDraftAssignment[]) seen.add(draftAssignmentKey(item))
    }
    if (typeof row.document==='string') {
      for (const item of Plan.parse(JSON.parse(row.document)).proposedItems) if (item.allocation.kind==='invitation')
        seen.add(draftAssignmentKey({title:item.title,memberId:item.allocation.memberId}))
    }
  }
  const incoming = proposal.assignments.filter(item=>!seen.has(draftAssignmentKey(item)))
  if (!incoming.length) return []
  const candidate = s.db.prepare(`SELECT e.id,e.version FROM group_shared_entries e JOIN group_shared_versions v ON v.entry_id=e.id AND v.version=e.version
    WHERE e.organization_session_id=? AND e.kind='task_draft' AND e.withdrawn_at IS NULL AND v.assignment_draft IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM group_assignment_batches b WHERE b.entry_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM group_shared_plan_sources p WHERE p.entry_id=e.id)
    ORDER BY e.rowid DESC LIMIT 1`).get(sessionId)
  if (candidate) {
    const ref = {id:String(candidate.id),version:Number(candidate.version)}
    const audience = groupAudience(s.db,groupId)
    if (groupVersionCurrent(s.db,groupId,ref,audience)) {
      const previous = groupVersionRow(s.db,ref)!, oldAssignments = draftAssignments(previous)!
      const merged = new Map(oldAssignments.map(item=>[draftAssignmentKey(item),item]))
      for (const item of incoming) merged.set(draftAssignmentKey(item),item)
      const assignments = [...merged.values()]
      if (JSON.stringify(assignments)===JSON.stringify(oldAssignments)) return []
      const sourceMessageIds = [...new Set([...sources(previous),...proposal.sourceMessageIds])]
      if (assignments.length<=20 && sourceMessageIds.length<=12) {
        const next = ref.version+1
        putVersion(s,ref.id,next,assignments.map(item=>item.title).join('\n').slice(0,1200),sourceMessageIds,[],assignments)
        s.db.prepare('UPDATE group_shared_entries SET version=? WHERE id=?').run(next,ref.id)
        s.db.prepare("UPDATE group_shared_corrections SET status='stale' WHERE entry_id=? AND status='pending'").run(ref.id)
        return [{id:ref.id,version:next}]
      }
      const distinct = incoming.filter(item=>!oldAssignments.some(old=>draftAssignmentKey(old)===draftAssignmentKey(item)))
      return distinct.length ? [createEntry(s,groupId,{...proposal,assignments:distinct},[],sessionId)] : []
    }
  }
  return [createEntry(s,groupId,{...proposal,assignments:incoming},[],sessionId)]
}
