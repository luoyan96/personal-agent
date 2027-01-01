import type { DatabaseSync } from 'node:sqlite'
import type { Config } from './config.js'
import { transaction } from './database.js'
import { syncScopedMemory } from './scoped-memory-sources.js'
import { queueMissingMemoryDocuments, refreshMemoryDocuments, type MemoryScope } from './scoped-memory-store.js'
import { waitForWorkerDatabase } from './worker-database.js'

const scopeBatch = 8
const sweepIntervalMs = 60_000

/** Reconcile confirmed SQL sources without adding a model call to chat or work. */
export class ScopedMemoryWorker {
  private cursor = { personal: '', project: '' }
  private nextSweep = 0

  constructor(readonly db: DatabaseSync, readonly config: Config, readonly clock: () => number = Date.now) {}

  private scopes(kind: 'personal' | 'project'): MemoryScope[] {
    const sql = kind === 'personal' ? `SELECT a.member_id id FROM auth_accounts a WHERE a.disabled=0 AND a.member_id>? AND (
      EXISTS(SELECT 1 FROM personal_memories m WHERE m.member_id=a.member_id) OR
      EXISTS(SELECT 1 FROM assistant_memories m WHERE m.owner_id=a.member_id) OR
      EXISTS(SELECT 1 FROM assistant_relationship_memories m WHERE m.owner_id=a.member_id) OR
      EXISTS(SELECT 1 FROM assistant_topics m WHERE m.owner_id=a.member_id)) ORDER BY a.member_id LIMIT ?`
      : `SELECT DISTINCT scope_id id FROM work_context_records WHERE scope='project' AND scope_id>?
      AND json_extract(document,'$.kind')='memory' ORDER BY scope_id LIMIT ?`
    return this.db.prepare(sql).all(this.cursor[kind], scopeBatch).map(row => ({ kind, id: String(row.id) }))
  }

  async tick() {
    if (this.clock() < this.nextSweep) {
      return await waitForWorkerDatabase(() => refreshMemoryDocuments(this.db, this.config, scopeBatch)) > 0
    }
    const personal = await waitForWorkerDatabase(() => this.scopes('personal'))
    const project = await waitForWorkerDatabase(() => this.scopes('project'))
    let failed = 0
    for (const scope of [...personal, ...project]) {
      // Fail closed on a corrupt scope and continue to other authorized scopes.
      // Retry the failed scope on the next sweep without logging sensitive IDs.
      await waitForWorkerDatabase(() => transaction(this.db, () => syncScopedMemory(this.db, this.config, scope))).catch(() => { failed++ })
    }
    if (failed) console.error(`Scoped memory reconciliation failed for ${failed} scope(s).`)
    this.cursor = { personal: personal.at(-1)?.id ?? this.cursor.personal, project: project.at(-1)?.id ?? this.cursor.project }
    if (personal.length < scopeBatch && project.length < scopeBatch) {
      this.cursor = { personal: '', project: '' }
      this.nextSweep = this.clock() + sweepIntervalMs
      await waitForWorkerDatabase(() => transaction(this.db, () => queueMissingMemoryDocuments(this.db, this.config)))
    }
    const exported = await waitForWorkerDatabase(() => refreshMemoryDocuments(this.db, this.config, scopeBatch))
    return personal.length > 0 || project.length > 0 || exported > 0
  }
}
