import type { ChatService } from './chat.js'
import { assertAssistantProjectSources } from './assistant-projects.js'
import { ApiError } from './errors.js'

/** Read the live work log. A participant's access to a task does not confer
 * access to its owner's private instructions or other linked tasks. */
export function assistantChainSteps(s: ChatService, taskId: string) {
  const project = s.db.prepare('SELECT id FROM assistant_projects WHERE owner_id=? AND work_task_id=?')
    .get(s.c.actor.id, taskId)
  if (!project) return []
  try {
    // Recheck the original conversation, withdrawals, and full access to
    // every referenced task before showing even a derived step title.
    assertAssistantProjectSources(s, String(project.id))
  } catch (error) {
    if (error instanceof ApiError && ['NOT_FOUND', 'FORBIDDEN', 'VERSION_CONFLICT', 'INVALID_STATE'].includes(error.code)) return []
    throw error
  }
  const steps = s.db.prepare(`SELECT c.id,c.status,json_extract(c.document,'$.title') title,
      json_extract(c.document,'$.existingTaskId') linked_id, w.id personal_id
    FROM assistant_project_commitments c
    LEFT JOIN personal_work_tasks w ON w.id=json_extract(c.document,'$.existingTaskId')
    WHERE c.project_id=? ORDER BY c.position`).all(project.id!)
  const links = new Map<string,string>()
  const bindings = s.db.prepare(`SELECT e.commitment_id, n.task_id FROM assistant_project_events e
    JOIN team_task_nodes n ON n.id=json_extract(e.document,'$.nodeId')
    WHERE e.project_id=? AND e.kind='team_draft' AND n.task_id IS NOT NULL`).all(project.id!)
  if (bindings.length) {
    try {
      const visible = s.c.visible('lab')
      const permitted = s.db.prepare(`SELECT t.id ${visible.sql} AND t.id=?`)
      for (const link of bindings) if (permitted.get(...visible.values, link.task_id!))
        links.set(String(link.commitment_id), String(link.task_id))
    } catch (error) {
      if (!(error instanceof ApiError && ['NOT_FOUND','FORBIDDEN'].includes(error.code))) throw error
    }
  }
  return steps.map(row => ({
    id: String(row.id), title: String(row.title), status: String(row.status),
    ...(row.linked_id ? { linkedTask: { id: String(row.linked_id), scope: row.personal_id ? 'personal' as const : 'lab' as const } } : links.has(String(row.id)) ? { linkedTask: { id: links.get(String(row.id))!, scope: 'lab' as const } } : {}),
  }))
}

// Bind the original work steps, never private instructions, review/correction
// rounds, or an already linked task. One export per project and lab.
export function teamDraftSource(s: ChatService, taskId: string, labId: string) {
  s.c.teamTaskTree.authorizeLab(labId)
  const project = s.db.prepare(`SELECT p.id, json_extract(p.document,'$.title') title
    FROM assistant_projects p JOIN personal_work_tasks w ON w.id=p.work_task_id
    WHERE p.owner_id=? AND w.owner_id=p.owner_id AND p.work_task_id=? AND w.status!='cancelled'
    AND NOT EXISTS (SELECT 1 FROM assistant_project_events e WHERE e.project_id=p.id AND e.kind='team_draft'
      AND json_extract(e.document,'$.labId')=?)`).get(s.c.actor.id,taskId,labId)
  if (!project) return
  assertAssistantProjectSources(s, String(project.id))
  const rows=s.db.prepare(`SELECT id, json_extract(document,'$.title') title FROM assistant_project_commitments
    WHERE project_id=? AND status!='cancelled' AND json_extract(document,'$.phase')='work'
    AND json_extract(document,'$.parentCommitmentId') IS NULL
    AND json_extract(document,'$.existingTaskId') IS NULL ORDER BY position`).all(project.id!)
  if (!rows.length) return
  return {projectId:String(project.id),title:String(project.title),steps:rows.map(row=>({id:String(row.id),title:String(row.title)}))}
}
