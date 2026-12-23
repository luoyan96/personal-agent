import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { TaskProgressEntry, type TaskModel, type TaskProgressInput } from '@research-agent-platform/contracts'
import { fail } from './errors.js'

type Scope = 'personal' | 'team'
const columns = { personal: 'personal_task_id', team: 'team_task_id' } as const
export const teamProgressCommands = ['createTeamTaskProgress','updateTeamTaskProgress','deleteTeamTaskProgress'] as const
export const personalProgressCommands = ['createPersonalTodoProgress','updatePersonalTodoProgress','deletePersonalTodoProgress'] as const

export function currentTeamParticipant(task: TaskModel, actorId: string) {
  return [task.initiatorId, task.leadId, task.reviewerId, ...task.participantIds].includes(actorId)
}

export function teamProgressWritable(task: TaskModel, actorId: string) {
  return currentTeamParticipant(task, actorId) && !['completed','cancelled'].includes(task.status)
}

// Callers must check current task scope and authority before each read, write or replay.
export function readProgress(db: DatabaseSync, scope: Scope, taskId: string, actorId: string, writable: boolean, entryId?: string) {
  return db.prepare(`SELECT p.*,m.display_name FROM task_progress_entries p JOIN members m ON m.id=p.author_id WHERE p.${columns[scope]}=? AND (? IS NULL OR p.id=?) ORDER BY p.created_at,p.rowid`).all(taskId,entryId??null,entryId??null).map(row => TaskProgressEntry.parse({
    id: row.id, taskId, authorId: row.author_id, authorName: row.display_name, text: row.text,
    references: JSON.parse(String(row.references_json)), version: row.version,
    createdAt: row.created_at, updatedAt: row.updated_at, canEdit: writable && row.author_id === actorId,
  }))
}

export function createProgress(db: DatabaseSync, scope: Scope, taskId: string, actorId: string, input: TaskProgressInput) {
  const column = columns[scope]
  if (Number(db.prepare(`SELECT count(*) n FROM task_progress_entries WHERE ${column}=?`).get(taskId)!.n) >= 200) fail('VALIDATION_ERROR')
  const at = new Date().toISOString()
  db.prepare(`INSERT INTO task_progress_entries(id,${column},author_id,text,references_json,version,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)`)
    .run(randomUUID(), taskId, actorId, input.text, JSON.stringify(input.references ?? []), at, at)
}

export function changeProgress(db: DatabaseSync, scope: Scope, taskId: string, actorId: string, entryId: string, expectedVersion: number, input?: TaskProgressInput) {
  const row = db.prepare(`SELECT author_id,version FROM task_progress_entries WHERE ${columns[scope]}=? AND id=?`).get(taskId, entryId)
  if (!row) fail('NOT_FOUND')
  if (row.author_id !== actorId) fail('FORBIDDEN')
  if (row.version !== expectedVersion) fail('VERSION_CONFLICT')
  if (input) {
    if (input.references === undefined) db.prepare('UPDATE task_progress_entries SET text=?,version=version+1,updated_at=? WHERE id=?').run(input.text, new Date().toISOString(), entryId)
    else db.prepare('UPDATE task_progress_entries SET text=?,references_json=?,version=version+1,updated_at=? WHERE id=?').run(input.text, JSON.stringify(input.references), new Date().toISOString(), entryId)
  } else db.prepare('DELETE FROM task_progress_entries WHERE id=?').run(entryId)
}
