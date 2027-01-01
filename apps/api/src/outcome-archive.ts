import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { ArchivedOutcome, ArchivedOutcomeReuse, WorkResultSource, type RequestFor, type outcomeArchiveRoutes } from '@research-agent-platform/contracts'
import { canonical } from './ai.js'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { ApiError, fail } from './errors.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { hasLabMembership } from './lab-access.js'
import { ResearchLibraryService } from './research-library.js'
import { personalWork } from './workspace.js'

type Command = keyof typeof outcomeArchiveRoutes
type Row = Record<string, SQLOutputValue>
type TaskKind = ArchivedOutcome['taskKind']
type Source = Pick<ArchivedOutcome, 'title' | 'source' | 'summary' | 'artifacts' | 'originals'>

const instant = () => new Date().toISOString()

function requireVisible<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof ApiError && ['FORBIDDEN', 'NOT_FOUND', 'INVALID_STATE', 'VERSION_CONFLICT'].includes(error.code)) fail('NOT_FOUND')
    throw error
  }
}

function sourceFingerprint(source: Source) {
  // The archive points to an immutable accepted result. No quotation, original
  // or hidden source metadata is stored as an idempotency response or copy.
  return hash(canonical({ source: source.source, summary: source.summary,
    originals: source.originals, artifacts: source.artifacts.map(({ id, version, sha256 }) => ({ id, version, sha256 })) }))
}

export class OutcomeArchive {
  constructor(readonly chat: ChatService) {}

  get c() { return this.chat.c }
  get db() { return this.chat.db }
  get actor() { return this.c.actor.id }

  private source(kind: TaskKind, taskId: string, sourceId: string): Source & { taskVersion: number; canArchive: boolean } {
    if (kind === 'personal') {
      const owner = this.db.prepare('SELECT owner_id FROM personal_work_tasks WHERE id=?').get(taskId)?.owner_id
      if (owner !== this.actor) fail('NOT_FOUND')
      const task = personalWork(this.chat, taskId)
      const result = task.result
      if (task.status !== 'completed' || !result?.accepted || (result.deliverableId ?? result.messageId) !== sourceId) fail('INVALID_STATE')
      this.checkOriginals(result.sources)
      return { title: task.title, source: { id: sourceId, version: task.version, revision: null },
        summary: result.summary, artifacts: [], originals: result.sources, taskVersion: task.version, canArchive: true }
    }
    const task = this.c.task(taskId)
    const delivery = this.c.deliverable(sourceId)
    if (delivery.taskId !== taskId) fail('NOT_FOUND')
    if (task.status !== 'completed' || delivery.review?.decision !== 'accepted') fail('INVALID_STATE')
    const artifactVersions = this.db.prepare('SELECT artifact_id,artifact_version FROM deliverable_artifacts WHERE deliverable_id=?').all(sourceId)
    const artifacts = delivery.artifactRefs.map(id => {
      const { model } = this.c.coordination.artifact(id)
      const version = artifactVersions.find(row => row.artifact_id === id)?.artifact_version
      // Legacy deliverables predate the version join. Their original was v1;
      // revocation is the only operation that increases an artifact version.
      if (model.taskId !== taskId || model.version !== (version ?? 1)) fail('NOT_FOUND')
      return model
    })
    const originals = delivery.sources.flatMap(source => {
      const original = WorkResultSource.safeParse(source)
      if (original.success) return [original.data]
      if (source.locator.startsWith('research-library:')) fail('NOT_FOUND')
      return []
    })
    this.checkOriginals(originals)
    return { title: task.title, source: { id: sourceId, version: delivery.version, revision: delivery.revision },
      summary: delivery.summary, artifacts, originals, taskVersion: task.version,
      canArchive: task.reviewerId === this.actor && delivery.review.reviewerId === this.actor }
  }

  private checkOriginals(originals: Source['originals']) {
    const library = new ResearchLibraryService(this.db, this.c.actor)
    for (const original of originals) {
      const [, id, version, sha256] = /^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/.exec(original.locator)!
      library.file(id!)
      const row = this.db.prepare("SELECT 1 FROM research_file_versions WHERE file_id=? AND version=? AND json_extract(document,'$.sha256')=?")
        .get(id!, Number(version), sha256!)
      if (!row) fail('NOT_FOUND')
    }
  }

  private row(id: string) {
    const row = this.db.prepare('SELECT * FROM archived_task_outcomes WHERE id=?').get(id)
    if (!row) fail('NOT_FOUND')
    return row
  }

  researchReference(id: string) {
    const row = this.row(id)
    if (row.scope !== 'task_scoped' || row.task_kind !== 'research') fail('NOT_FOUND')
    const task = requireVisible(() => this.c.task(String(row.task_id)))
    if (!groupPlanSourceCurrent(this.db,task.planId,this.actor)) fail('NOT_FOUND')
    const result = requireVisible(() => this.live(row))
    return { id, title: result.title, revision: result.source.revision! }
  }

  private live(row: Row) {
    if (row.withdrawn_at || (row.scope === 'owner_private' && row.owner_id !== this.actor)) fail('NOT_FOUND')
    if (row.task_kind === 'research') {
      const lab = this.c.labId
      const owner = String(row.owner_id)
      if (row.lab_id !== lab || !hasLabMembership(this.db, owner, lab) || !this.db.prepare(`
        SELECT 1 FROM task_access a WHERE a.task_id=? AND a.member_id=? AND a.access='full'
          AND NOT EXISTS(SELECT 1 FROM reuse_denials d WHERE d.target_kind='task' AND d.target_id=a.task_id AND d.member_id=a.member_id)`)
        .get(String(row.task_id), owner)) fail('NOT_FOUND')
    }
    const source = this.source(row.task_kind as TaskKind, String(row.task_id), String(row.source_id))
    if (source.source.version !== row.source_version || sourceFingerprint(source) !== row.source_fingerprint) fail('NOT_FOUND')
    return source
  }

  private reuseView(row: Row) {
    return ArchivedOutcomeReuse.parse({ id: row.id, kind: row.kind, title: row.title, content: row.content,
      createdAt: row.created_at, canWithdraw: row.author_id === this.actor })
  }

  private view(row: Row) {
    const source = requireVisible(() => this.live(row))
    const reuses = this.db.prepare(`SELECT * FROM archived_outcome_reuses
      WHERE archive_id=? AND withdrawn_at IS NULL ORDER BY created_at,id`).all(String(row.id)).map(reuse => this.reuseView(reuse))
    return ArchivedOutcome.parse({ id: row.id, taskId: row.task_id, taskKind: row.task_kind,
      scope: row.scope, createdAt: row.created_at, canWithdraw: row.owner_id === this.actor, reuses,
      title: source.title, source: source.source, summary: source.summary, artifacts: source.artifacts, originals: source.originals })
  }

  private list(query: RequestFor<'archivedOutcomes'>['query']) {
    const search = query.search?.toLowerCase() ?? ''
    const { kind = 'all', limit = 20 } = query, lab = this.c.labId
    const filter = { archive: true, lab, search, kind, limit }
    const cursor = this.c.cursor(filter, query.cursor)
    const items = this.db.prepare(`SELECT a.* FROM archived_task_outcomes a WHERE a.withdrawn_at IS NULL AND (
      (a.owner_id=? AND (a.task_kind='personal' OR a.lab_id=?)) OR
      (a.lab_id=? AND a.scope='task_scoped' AND EXISTS(SELECT 1 FROM task_access t WHERE t.task_id=a.task_id AND t.member_id=? AND t.access='full')))
      AND (? IS NULL OR a.created_at<? OR (a.created_at=? AND a.id<?)) ORDER BY a.created_at DESC,a.id DESC`)
      .iterate(this.actor, lab, lab, this.actor, cursor?.last ?? null, cursor?.created ?? '', cursor?.created ?? '', cursor?.last ?? '')
    const data: ArchivedOutcome[] = []
    for (const row of items) {
      let result
      try {
        result = this.view(row)
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') continue
        throw error
      }
      const reuses = result.reuses.filter(item => (kind === 'all' || item.kind === kind) &&
        `${item.title}\n${item.content}`.toLowerCase().includes(search))
      const matchingSource = kind === 'all' && `${result.title}\n${result.summary}`.toLowerCase().includes(search)
      if (!matchingSource && !reuses.length) continue
      if (!matchingSource) result.reuses = reuses
      data.push(result)
      if (data.length > limit) break
    }
    const last = data[limit - 1]
    return { data: data.slice(0, limit), nextCursor: data.length > limit ? this.c.nextCursor(filter, last!.id, last!.createdAt) : null }
  }

  private save(command: Command, resource: string, request: RequestFor<Command>, write: () => string,
    project: (id: string) => unknown) {
    const key = (request.headers as { 'Idempotency-Key': string })['Idempotency-Key']
    const digest = hash(canonical(request))
    const cached = this.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
      .get(this.actor, command, resource, key)
    if (cached) {
      if (cached.request_hash !== digest) fail('IDEMPOTENCY_CONFLICT')
      return { data: project(JSON.parse(String(cached.response_json)).id) }
    }
    const id = write()
    const result = project(id)
    this.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
      .run(this.actor, command, resource, key, digest, JSON.stringify({ id }), 200, instant())
    this.c.changed()
    return { data: result }
  }

  run(command: Command, request: RequestFor<Command>) {
    if (command === 'archivedOutcomes') return this.list((request as RequestFor<'archivedOutcomes'>).query)
    if (command === 'archiveTaskOutcome') {
      const { params: { kind, id }, body } = request as RequestFor<'archiveTaskOutcome'>
      const resource = `${kind}:${id}`
      return this.save(command, resource, request, () => {
        const source = this.source(kind, id, body.source.id)
        if (!source.canArchive || (kind === 'personal' && body.scope !== 'owner_private')) fail('FORBIDDEN')
        this.c.checkVersion(source.taskVersion, body.expectedTaskVersion)
        this.c.checkVersion(source.source.version, body.source.version)
        const existing = this.db.prepare(`SELECT id FROM archived_task_outcomes
          WHERE task_kind=? AND task_id=? AND source_id=? AND source_version=? AND owner_id=? AND scope=? AND withdrawn_at IS NULL`)
          .get(kind, id, body.source.id, body.source.version, this.actor, body.scope)
        if (existing) return String(existing.id)
        const archiveId = randomUUID()
        this.db.prepare('INSERT INTO archived_task_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,NULL)')
          .run(archiveId, kind, id, kind === 'research' ? this.c.labId : null, this.actor, body.source.id,
            body.source.version, sourceFingerprint(source), body.scope, instant())
        return archiveId
      }, archiveId => this.view(this.row(archiveId)))
    }
    const { id } = request.params as { id: string }
    const row = this.row(id)
    if (command === 'archivedOutcome') return { data: this.view(row) }
    const withdrawn = (id: string) => ({ id, withdrawn: true as const })
    if (command === 'withdrawArchivedOutcome') {
      if (row.owner_id !== this.actor) fail('NOT_FOUND')
      return this.save(command, id, request, () => {
        this.db.prepare('UPDATE archived_task_outcomes SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL').run(instant(), id)
        return id
      }, withdrawn)
    }
    if (command === 'createArchivedOutcomeReuse') {
      requireVisible(() => this.live(row))
      const { body } = request as RequestFor<'createArchivedOutcomeReuse'>
      const read = (reuseId: string) => {
        const reuse = this.db.prepare('SELECT * FROM archived_outcome_reuses WHERE id=? AND archive_id=? AND withdrawn_at IS NULL')
          .get(reuseId, id)
        if (!reuse) fail('NOT_FOUND')
        return this.reuseView(reuse)
      }
      return this.save(command, id, request, () => {
        const count = Number(this.db.prepare('SELECT count(*) n FROM archived_outcome_reuses WHERE archive_id=? AND withdrawn_at IS NULL').get(id)!.n)
        if (count >= 100) fail('INVALID_STATE')
        const reuseId = randomUUID()
        this.db.prepare('INSERT INTO archived_outcome_reuses VALUES (?,?,?,?,?,?,?,NULL)')
          .run(reuseId, id, this.actor, body.kind, body.title, body.content, instant())
        return reuseId
      }, read)
    }
    const { params: { reuseId } } = request as RequestFor<'withdrawArchivedOutcomeReuse'>
    if (!this.db.prepare('SELECT 1 FROM archived_outcome_reuses WHERE id=? AND archive_id=? AND author_id=?').get(reuseId, id, this.actor)) fail('NOT_FOUND')
    return this.save(command, `${id}:${reuseId}`, request, () => {
      this.db.prepare('UPDATE archived_outcome_reuses SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL').run(instant(), reuseId)
      return reuseId
    }, withdrawn)
  }
}

export function runOutcomeArchive(chat: ChatService, command: Command, request: RequestFor<Command>) {
  return new OutcomeArchive(chat).run(command, request)
}
