import { createHash } from 'node:crypto'
import type { RequestFor, teamProjectCollaborationRoutes } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { ApiError, fail } from './errors.js'
import { groupBoundary, groupPlanSourceCurrent } from './group-sharing-sources.js'
import { OutcomeArchive } from './outcome-archive.js'
import { authorizeTeamProject } from './project-analysis-evidence.js'
import { readTeamProjectChanges } from './team-project-changes.js'
import { primaryProjectId } from './team-project-membership.js'
import { TeamTaskTree } from './team-task-tree.js'

type Command = keyof typeof teamProjectCollaborationRoutes
const saved = { data: { saved: true } } as const
const referenceLimit = 100

function canManageProject(chat: ChatService, id: string) {
  return !!chat.db.prepare(`SELECT 1 FROM team_task_nodes WHERE id=? AND
    (created_by=? OR EXISTS(SELECT 1 FROM lab_managers WHERE lab_id=team_task_nodes.lab_id AND member_id=?))`)
    .get(id, chat.c.actor.id, chat.c.actor.id)
}

function canManageTask(chat: ChatService, task: ReturnType<ChatService['c']['task']>) {
  return task.initiatorId === chat.c.actor.id || task.leadId === chat.c.actor.id
}

function taskTarget(chat: ChatService, id: string) {
  const task = chat.c.task(id)
  if (!groupPlanSourceCurrent(chat.db,task.planId,chat.c.actor.id)) fail('NOT_FOUND')
  return task
}

function groupTarget(chat: ChatService, id: string) {
  if (!groupBoundary(chat.db,id,chat.c.actor.id)) fail('NOT_FOUND')
  const group = chat.rawConversation(id)
  if (group.kind !== 'group' || group.labId !== null && group.labId !== chat.c.labId) fail('NOT_FOUND')
  return { id, title: group.title, canManage: group.ownerMemberId === chat.c.actor.id }
}

function readTaskReferences(chat: ChatService, id: string) {
  const task = taskTarget(chat,id)
  const manager = canManageTask(chat,task)
  const primaryId = primaryProjectId(chat.c,id)
  const primaryProject = primaryId && authorizeTeamProject(chat.c,chat.c.labId,primaryId)
  const projects = chat.db.prepare(`SELECT p.id,p.title,r.task_id IS NOT NULL linked FROM team_task_nodes p
    LEFT JOIN team_task_project_references r ON r.task_id=? AND r.project_id=p.id
    WHERE p.lab_id=? AND p.kind='project' AND p.id IS NOT ? AND (r.task_id IS NOT NULL OR ?=1)
    ORDER BY linked DESC,p.title,p.id`).all(id,chat.c.labId,primaryId,Number(manager))
    .map(row => ({ id:String(row.id),title:String(row.title),linked:row.linked===1,canChange:manager }))
  const archive = new OutcomeArchive(chat)
  const outcomes = []
  for (const row of chat.db.prepare(`SELECT a.id,r.task_id IS NOT NULL linked FROM archived_task_outcomes a
    LEFT JOIN team_task_outcome_references r ON r.task_id=? AND r.outcome_id=a.id
    WHERE a.lab_id=? AND a.task_kind='research' AND a.scope='task_scoped' AND a.withdrawn_at IS NULL
      AND (r.task_id IS NOT NULL OR ?=1) AND EXISTS(SELECT 1 FROM task_access ta
        WHERE ta.task_id=a.task_id AND ta.member_id=? AND ta.access='full')
    ORDER BY linked DESC,a.created_at DESC,a.id`).iterate(id,chat.c.labId,Number(manager),chat.c.actor.id)) {
    try {
      outcomes.push({ ...archive.researchReference(String(row.id)),linked:row.linked===1,canChange:manager })
      if (outcomes.length >= 300) break
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'NOT_FOUND') throw error
    }
  }
  return { data: { primaryProject: primaryId && primaryProject ? { id:primaryId,title:primaryProject.title } : null,projects,outcomes } }
}

function readProjectGroups(chat: ChatService, projectId: string) {
  const manager = canManageProject(chat,projectId)
  const groups = chat.db.prepare(`SELECT c.id,r.group_id IS NOT NULL linked FROM chat_conversations c
    JOIN chat_members m ON m.conversation_id=c.id AND m.status='joined'
    JOIN chat_contacts h ON h.id=m.contact_id AND h.kind='human' AND h.owner_id=?
    LEFT JOIN team_project_group_references r ON r.group_id=c.id AND r.project_id=?
    WHERE c.kind='group' AND (r.group_id IS NOT NULL OR (?=1 AND c.owner_id=?))
    ORDER BY linked DESC,c.id`).all(chat.c.actor.id,projectId,Number(manager),chat.c.actor.id)
  return { data: groups.flatMap(row => {
    try {
      const group = groupTarget(chat,String(row.id))
      return [{ id:group.id,title:group.title,linked:row.linked===1,canChange:manager && group.canManage }]
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') return []
      throw error
    }
  }) }
}

// Receipts contain no target content. Authorize both operands before looking up
// a receipt so an old key cannot be reused to discover a withdrawn reference.
function save(chat: ChatService, name: Command, id: string, key: string, body: unknown, write: () => void) {
  const args = [chat.c.actor.id,name,id,key] as const
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  const previous = chat.db.prepare('SELECT request_hash FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(...args)
  if (previous) {
    if (previous.request_hash !== digest) fail('IDEMPOTENCY_CONFLICT')
    return saved
  }
  write()
  chat.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,200,?)')
    .run(...args,digest,JSON.stringify(saved),new Date(chat.clock()).toISOString())
  return saved
}

function changeReference(chat: ChatService, table: string, columns: [string,string], subject: string, target: string, linked: boolean, dated = false) {
  const [subjectColumn,targetColumn] = columns
  const existing = chat.db.prepare(`SELECT 1 FROM ${table} WHERE ${subjectColumn}=? AND ${targetColumn}=?`).get(subject,target)
  if (Boolean(existing) === linked) return
  if (linked) {
    const count = chat.db.prepare(`SELECT count(*) n FROM ${table} WHERE ${subjectColumn}=?`).get(subject)
    if (Number(count?.n) >= referenceLimit) fail('VALIDATION_ERROR')
    const at = dated ? [new Date(chat.clock()).toISOString()] : []
    chat.db.prepare(`INSERT INTO ${table}(${subjectColumn},${targetColumn}${dated ? ',created_at' : ''})
      VALUES (?,?${dated ? ',?' : ''})`).run(subject,target,...at)
  } else chat.db.prepare(`DELETE FROM ${table} WHERE ${subjectColumn}=? AND ${targetColumn}=?`).run(subject,target)
  chat.c.changed()
}

export function runTeamProjectCollaboration(chat: ChatService, name: Command, input: RequestFor<Command>) {
  const { id } = input.params
  const c = chat.c
  const labId = c.labId
  new TeamTaskTree(c).authorizeLab(labId)
  const authorizeProject = (projectId: string) => authorizeTeamProject(c,labId,projectId)
  switch (name) {
    case 'labProjectTaskReferences': {
      c.sameLab(id)
      const { query } = input as RequestFor<'labProjectTaskReferences'>
      c.snapshot(query.snapshot)
      const visible = c.visible()
      const rows = chat.db.prepare(`WITH authorized AS (SELECT t.id,t.plan_id ${visible.sql} AND acl.access='full')
        SELECT r.task_id,r.project_id,a.plan_id FROM team_task_project_references r JOIN authorized a ON a.id=r.task_id
        JOIN team_task_nodes p ON p.id=r.project_id AND p.lab_id=? AND p.kind='project'
        ORDER BY r.task_id,r.project_id`).iterate(...visible.values,labId)
      const references = []
      for (const row of rows) {
        if (!groupPlanSourceCurrent(chat.db,String(row.plan_id),c.actor.id)) continue
        if (references.length === 4000) return { data: { references,truncated:true } }
        references.push({ taskId:String(row.task_id),projectId:String(row.project_id) })
      }
      return { data: { references,truncated:false } }
    }
    case 'taskResearchReferences': return readTaskReferences(chat,id)
    case 'changeTaskResearchReference': {
      const task = taskTarget(chat,id)
      if (!canManageTask(chat,task)) fail('FORBIDDEN')
      const { body,headers } = input as RequestFor<'changeTaskResearchReference'>
      const { targetId,linked } = body
      if (body.kind === 'project') {
        authorizeProject(targetId)
        if (linked && primaryProjectId(c,id) === targetId) fail('INVALID_STATE')
      } else new OutcomeArchive(chat).researchReference(targetId)
      return save(chat,name,id,headers['Idempotency-Key'],body,() => {
        if (body.kind === 'project')
          changeReference(chat,'team_task_project_references',['task_id','project_id'],id,targetId,linked,true)
        else changeReference(chat,'team_task_outcome_references',['task_id','outcome_id'],id,targetId,linked)
      })
    }
    case 'projectGroupReferences': {
      c.sameLab(id)
      const { params: { projectId } } = input as RequestFor<'projectGroupReferences'>
      authorizeProject(projectId)
      return readProjectGroups(chat,projectId)
    }
    case 'changeProjectGroupReference': {
      c.sameLab(id)
      const { params: { projectId },body,headers } = input as RequestFor<'changeProjectGroupReference'>
      authorizeProject(projectId)
      const group = groupTarget(chat,body.targetId)
      if (!canManageProject(chat,projectId) || !group.canManage) fail('FORBIDDEN')
      return save(chat,name,projectId,headers['Idempotency-Key'],body,() => {
        changeReference(chat,'team_project_group_references',['project_id','group_id'],projectId,group.id,body.linked)
      })
    }
    case 'groupProjectReferences': {
      groupTarget(chat,id)
      return { data:chat.db.prepare(`SELECT p.id,p.title FROM team_project_group_references r
        JOIN team_task_nodes p ON p.id=r.project_id AND p.kind='project' AND p.lab_id=?
        WHERE r.group_id=? ORDER BY p.title,p.id`).all(labId,id) }
    }
    case 'teamProjectChanges': {
      c.sameLab(id)
      const { query } = input as RequestFor<'teamProjectChanges'>
      if (query.projectId) authorizeProject(query.projectId)
      return { data:readTeamProjectChanges(chat,query.projectId ?? null) }
    }
    case 'markTeamProjectChangesViewed': {
      c.sameLab(id)
      const { query,body,headers } = input as RequestFor<'markTeamProjectChangesViewed'>
      if (query.projectId) authorizeProject(query.projectId)
      const scope = query.projectId ?? ''
      return save(chat,name,`${labId}:${scope}`,headers['Idempotency-Key'],body,() => {
        const viewed = c.snapshot(body.snapshot).at
        chat.db.prepare(`INSERT INTO team_project_change_views VALUES (?,?,?,?)
          ON CONFLICT(member_id,lab_id,project_scope) DO UPDATE SET viewed_at=max(viewed_at,excluded.viewed_at)`)
          .run(c.actor.id,labId,scope,viewed)
      })
    }
  }
}
