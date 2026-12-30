import type { DatabaseSync } from 'node:sqlite'
export function pendingHandoff(db:DatabaseSync,taskId:string) {
  return db.prepare(`SELECT h.*, previous.status='accepted' AS retains_lead
    FROM task_handoffs h JOIN assignments a ON a.id=h.offer_id JOIN assignments previous ON previous.id=h.from_assignment_id
    WHERE h.task_id=? AND h.status='pending' AND a.status='pending'`).get(taskId)
}
