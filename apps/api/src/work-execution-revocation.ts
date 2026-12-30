import type { DatabaseSync } from 'node:sqlite'

/** Invalidate execution credentials in the same transaction as task authority. */
export function revokeTaskWorkExecutions(db: DatabaseSync, kind: 'research' | 'personal', taskId: string) {
  const when = new Date().toISOString()
  db.prepare(`UPDATE work_executions
    SET phase=CASE WHEN phase IN ('finished','stopped') THEN phase ELSE 'revoked' END,
        document=json_set(document,'$.phase',CASE WHEN phase IN ('finished','stopped') THEN phase ELSE 'revoked' END,'$.revokedAt',?)
    WHERE kind=? AND task_id=? AND json_extract(document,'$.revokedAt') IS NULL`)
    .run(when,kind,taskId)
}
