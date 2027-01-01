import type { Collaboration } from './collaboration.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'

// The nearest project is the primary affiliation. A direction between the
// project and task is organizational, and a nested project starts a new scope.
export const projectTree = `
  project_tree(id, kind, primary_id, task_id) AS (
    SELECT id,kind,CASE WHEN kind='project' THEN id END,task_id
      FROM team_task_nodes WHERE lab_id=? AND parent_id IS NULL
    UNION ALL
    SELECT child.id,child.kind,CASE WHEN child.kind='project' THEN child.id ELSE parent.primary_id END,child.task_id
      FROM team_task_nodes child JOIN project_tree parent ON child.parent_id=parent.id WHERE child.lab_id=?
  )`

export function primaryProjectId(c: Collaboration, taskId: string) {
  const row = c.db.prepare(`WITH RECURSIVE ${projectTree}
    SELECT primary_id FROM project_tree WHERE task_id=?`).get(c.labId, c.labId, taskId)
  return typeof row?.primary_id === 'string' ? row.primary_id : null
}

export function linkedProjectTasks(c: Collaboration, projectId: string | null, limit: number) {
  const visible = c.visible()
  const rows = c.db.prepare(`WITH RECURSIVE ${projectTree},
    authorized AS (SELECT t.id,t.plan_id,t.created_at,acl.access ${visible.sql}),
    project_tasks(task_id,project_id) AS (
      SELECT task_id,primary_id FROM project_tree WHERE task_id IS NOT NULL AND primary_id IS NOT NULL
      UNION
      SELECT link.task_id,link.project_id
        FROM team_task_project_references link JOIN project_tree p ON p.id=link.project_id AND p.kind='project'
    )
    SELECT p.task_id,p.project_id,a.plan_id
      FROM project_tasks p JOIN authorized a ON p.task_id=a.id
      WHERE (? IS NULL OR p.project_id=?) AND a.access='full'
      ORDER BY a.created_at DESC,p.task_id,p.project_id`)
    .iterate(c.labId,c.labId,...visible.values,projectId,projectId)
  const matches = []
  const planAccess = new Map<string,boolean>()
  for (const row of rows) {
    const planId = String(row.plan_id)
    if (!planAccess.has(planId)) planAccess.set(planId,groupPlanSourceCurrent(c.db,planId,c.actor.id))
    if (!planAccess.get(planId)) continue
    matches.push({ taskId:String(row.task_id),projectId:String(row.project_id) })
    if (matches.length === limit) break
  }
  return matches
}
