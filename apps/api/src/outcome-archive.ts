import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { ArchivedOutcome, ArchivedOutcomeReuse, OutcomeRevisionLearning, WorkResultSource, outcomeFollowUpMaterials, type ArchivedOutcomeLink, type OutcomeFollowUpDetail,
  type ArchivedOutcomeLinkInput, type RequestFor, type outcomeArchiveRoutes } from '@research-agent-platform/contracts'
import { canonical } from './ai.js'
import { hash } from './auth.js'
import type { ChatService } from './chat.js'
import { Collaboration } from './collaboration.js'
import { ApiError, fail } from './errors.js'
import { groupPlanSourceCurrent } from './group-sharing-sources.js'
import { hasLabMembership } from './lab-access.js'
import { priorityCalendarDay } from './priority-ai.js'
import { activeOutcomeActor, adoptOutcomeRevision, compareOutcomeVersions, exactOutcomeFile, outcomeOriginalRef, outcomeRevisionVisible, recordOutcomeRevision,
  validateOutcomeGuidance } from './outcome-revision-evidence.js'
import { authorizeTeamProject } from './project-analysis-evidence.js'
import { ResearchLibraryService } from './research-library.js'
import { primaryProjectId } from './team-project-membership.js'
import { createWork, personalWork } from './workspace.js'

type Command = keyof typeof outcomeArchiveRoutes
type Row = Record<string, SQLOutputValue>
type TaskKind = ArchivedOutcome['taskKind']
type Source = Pick<ArchivedOutcome, 'title' | 'source' | 'summary' | 'artifacts' | 'originals'>
type FrozenLink = ArchivedOutcomeLinkInput | { kind: 'project'; id: string; version: number }
type SubmissionInput = RequestFor<'recordOutcomeSubmission'>['body']
type FollowUpInput = RequestFor<'createOutcomeFollowUp'>['body']
type ManuscriptRef = SubmissionInput['manuscript']
type ExperimentRef = FollowUpInput['experiments'][number]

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

function manuscriptOptions(source: Source) {
  const manuscriptFile = /\.(?:docx?|pdf|tex|md|txt|rtf|odt|html?)$/iu
  return [
    ...source.artifacts.filter(artifact => manuscriptFile.test(artifact.filename)).map(artifact => ({
      kind: 'artifact' as const, id: artifact.id, version: artifact.version, sha256: artifact.sha256, filename: artifact.filename, artifact,
    })),
    ...source.originals.filter(original => manuscriptFile.test(original.label)).flatMap(original => {
      const ref = outcomeOriginalRef(original.locator)
      return ref ? [{ kind: 'original' as const, ...ref, filename: original.label }] : []
    }),
  ]
}

function matchingManuscript(source: Source, ref: ManuscriptRef) {
  return manuscriptOptions(source).find(item => item.kind === ref.kind && item.id === ref.id &&
    item.version === ref.version && item.sha256 === ref.sha256)
}

const experimentKind = (link: FrozenLink): link is ExperimentRef => ['data', 'code', 'outcome'].includes(link.kind)

export class OutcomeArchive {
  readonly c: Collaboration
  readonly chat?: ChatService
  constructor(service: ChatService | Collaboration) {
    this.c = 'c' in service ? service.c : service
    this.chat = 'c' in service ? service : undefined
  }

  get db() { return this.c.db }
  get actor() { return this.c.actor.id }

  private source(kind: TaskKind, taskId: string, sourceId: string, c = this.c): Source & { taskVersion: number; canArchive: boolean } {
    if (kind === 'personal') {
      const owner = this.db.prepare('SELECT owner_id FROM personal_work_tasks WHERE id=?').get(taskId)?.owner_id
      if (owner !== this.actor || !this.chat) fail('NOT_FOUND')
      const task = personalWork(this.chat, taskId)
      const result = task.result
      if (task.status !== 'completed' || !result?.accepted || (result.deliverableId ?? result.messageId) !== sourceId) fail('INVALID_STATE')
      this.checkOriginals(result.sources, c)
      return { title: task.title, source: { id: sourceId, version: task.version, revision: null },
        summary: result.summary, artifacts: [], originals: result.sources, taskVersion: task.version, canArchive: true }
    }
    const task = c.task(taskId)
    if (!groupPlanSourceCurrent(this.db, task.planId, c.actor.id)) fail('NOT_FOUND')
    const delivery = c.deliverable(sourceId)
    if (delivery.taskId !== taskId) fail('NOT_FOUND')
    if (task.status !== 'completed' || delivery.review?.decision !== 'accepted') fail('INVALID_STATE')
    const artifactVersions = this.db.prepare('SELECT artifact_id,artifact_version FROM deliverable_artifacts WHERE deliverable_id=?').all(sourceId)
    const artifacts = delivery.artifactRefs.map(id => {
      const { model } = c.coordination.artifact(id)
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
    this.checkOriginals(originals, c)
    return { title: task.title, source: { id: sourceId, version: delivery.version, revision: delivery.revision },
      summary: delivery.summary, artifacts, originals, taskVersion: task.version,
      canArchive: task.reviewerId === c.actor.id && delivery.review.reviewerId === c.actor.id }
  }

  private checkOriginals(originals: Source['originals'], c: Collaboration) {
    const library = new ResearchLibraryService(this.db, c.actor)
    for (const original of originals) {
      exactOutcomeFile(library, outcomeOriginalRef(original.locator)!)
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

  private live(row: Row, c = this.c) {
    if (row.withdrawn_at || (row.scope === 'owner_private' && row.owner_id !== c.actor.id)) fail('NOT_FOUND')
    const kind = row.task_kind as TaskKind, taskId = String(row.task_id), sourceId = String(row.source_id)
    if (row.task_kind === 'research') {
      const lab = c.labId
      const owner = String(row.owner_id)
      if (row.lab_id !== lab || !hasLabMembership(this.db, owner, lab) || !hasLabMembership(this.db, c.actor.id, lab)) fail('NOT_FOUND')
      if (owner !== c.actor.id) {
        const ownerSource = this.source(kind, taskId, sourceId, new Collaboration(this.db, activeOutcomeActor(this.db, owner, lab)))
        if (!ownerSource.canArchive || sourceFingerprint(ownerSource) !== row.source_fingerprint) fail('NOT_FOUND')
      }
    }
    const source = this.source(kind, taskId, sourceId, c)
    if (source.source.version !== row.source_version || sourceFingerprint(source) !== row.source_fingerprint) fail('NOT_FOUND')
    return source
  }

  private reuseView(row: Row, evidence = false) {
    return ArchivedOutcomeReuse.parse({ id: row.id, kind: row.kind, title: row.title, content: row.content,
      createdAt: row.created_at, canWithdraw: row.author_id === this.actor,
      ...(evidence && row.share_for_team_skills ? { appliesWhen: row.applies_when } : {}) })
  }

  private resolveLink(link: FrozenLink, c = this.c): ArchivedOutcomeLink {
    if (link.kind === 'project') {
      const project = authorizeTeamProject(c, c.labId, link.id)
      if (project.version !== link.version) fail('NOT_FOUND')
      return { ...link, title: project.title }
    }
    if (link.kind === 'outcome') {
      const source = this.live(this.row(link.id), c)
      if (source.source.version !== link.version) fail('NOT_FOUND')
      return { ...link, title: source.title }
    }
    const library = new ResearchLibraryService(this.db, c.actor)
    return { ...link, title: exactOutcomeFile(library, link).metadata.filename }
  }

  private frozenLinks(id: string): FrozenLink[] {
    return this.db.prepare(`SELECT kind,target_id,target_version,sha256 FROM archived_outcome_links
      WHERE archive_id=? ORDER BY kind,target_id,target_version`).all(id).map(row => ({
      kind: row.kind, id: row.target_id, version: row.target_version, ...(row.sha256 ? { sha256: row.sha256 } : {}),
    }) as FrozenLink)
  }

  private evidence(row: Row) {
    const owner = row.owner_id === this.actor
    const c = owner ? this.c : new Collaboration(this.db, activeOutcomeActor(this.db, String(row.owner_id), this.c.labId))
    const links = this.frozenLinks(String(row.id)).flatMap(link => {
      if (link.kind === 'revision' && !owner && row.allow_revision_learning !== 1) return []
      try {
        return [requireVisible(() => {
          if (!owner) this.resolveLink(link, c)
          return this.resolveLink(link)
        })]
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') return []
        throw error
      }
    })
    const learningAllowed = row.allow_revision_learning === 1
    const library = new ResearchLibraryService(this.db, this.c.actor)
    const revisions = learningAllowed ? this.db.prepare(`SELECT document FROM outcome_revision_evidence
      WHERE archive_id=? AND withdrawn_at IS NULL ORDER BY created_at DESC,id`).all(String(row.id))
      .map(item => OutcomeRevisionLearning.parse(JSON.parse(String(item.document))))
      .filter(item => (owner || item.actorId === this.actor) && this.revisionVisible(row, item, library))
      .map(item => this.revisionView(item, owner)) : undefined
    return { learningAllowed, canAdopt: owner && learningAllowed, links, revisions }
  }

  private revisionVisible(row: Row, item: OutcomeRevisionLearning, library: ResearchLibraryService) {
    return outcomeRevisionVisible(library, item, String(row.task_id), typeof row.lab_id === 'string' ? row.lab_id : undefined)
  }

  private revisionView(item: OutcomeRevisionLearning, owner: boolean) {
    const actorName = this.db.prepare('SELECT display_name FROM members WHERE id=?').get(item.actorId)?.display_name
    return { ...item, ...(typeof actorName === 'string' ? { actorName } : {}), adoption: owner ? item.adoption : null }
  }

  private revision(row: Row, id: string, humanOnly = false) {
    requireVisible(() => this.live(row))
    if (row.allow_revision_learning !== 1) fail('NOT_FOUND')
    const found = this.db.prepare('SELECT document FROM outcome_revision_evidence WHERE id=? AND archive_id=? AND withdrawn_at IS NULL')
      .get(id, String(row.id))
    if (!found) fail('NOT_FOUND')
    const item = OutcomeRevisionLearning.parse(JSON.parse(String(found.document)))
    if (row.owner_id !== this.actor && item.actorId !== this.actor) fail('NOT_FOUND')
    if (!this.revisionVisible(row, item, new ResearchLibraryService(this.db, this.c.actor))) fail('NOT_FOUND')
    if (humanOnly && (row.owner_id !== this.actor || item.origin !== 'human' || item.adoption)) fail('FORBIDDEN')
    return this.revisionView(item, row.owner_id === this.actor)
  }

  revisionForPreview(archiveId: string, revisionId: string) {
    return this.revision(this.row(archiveId), revisionId, true)
  }

  private revisionFiles(row: Row, refs: { id: string; version: number; sha256: string }[]) {
    const source = requireVisible(() => this.live(row))
    if (row.allow_revision_learning !== 1) fail('FORBIDDEN')
    const originals = source.originals.map(item => outcomeOriginalRef(item.locator)!)
    const links = this.evidence(row).links
    for (const ref of refs) {
      if (![...originals, ...links].some(item => 'sha256' in item && item.id === ref.id &&
        item.version === ref.version && item.sha256 === ref.sha256)) fail('NOT_FOUND')
    }
    return new ResearchLibraryService(this.db, this.c.actor)
  }

  private selectedLinks(kind: TaskKind, id: string, chosen: ArchivedOutcomeLinkInput[]) {
    const matched: FrozenLink[] = [...chosen]
    const seen = new Set(chosen.map(link => canonical([link.kind, link.id, link.version])))
    if (seen.size !== chosen.length) fail('VALIDATION_ERROR')
    for (const link of chosen) this.resolveLink(link)
    const add = (link: FrozenLink) => {
      const key = canonical([link.kind, link.id, link.version])
      if (seen.has(key) || matched.length >= 100) return
      try {
        requireVisible(() => this.resolveLink(link))
        seen.add(key)
        matched.push(link)
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'NOT_FOUND') throw error
      }
    }
    if (kind === 'research') {
      const projectId = primaryProjectId(this.c, id)
      const projects = this.db.prepare(`SELECT id,version FROM team_task_nodes WHERE id=? OR id IN
        (SELECT project_id FROM team_task_project_references WHERE task_id=?) ORDER BY id LIMIT 75`).all(projectId, id)
      for (const project of projects)
        add({ kind: 'project', id: String(project.id), version: Number(project.version) })
      const related = this.db.prepare(`SELECT a.id,a.source_version FROM team_task_outcome_references r
        JOIN archived_task_outcomes a ON a.id=r.outcome_id WHERE r.task_id=? AND a.withdrawn_at IS NULL ORDER BY a.id LIMIT 75`).all(id)
      for (const outcome of related)
        add({ kind: 'outcome', id: String(outcome.id), version: Number(outcome.source_version) })
    }
    return matched
  }

  private view(row: Row, evidence = false) {
    const source = requireVisible(() => this.live(row))
    const reuses = this.db.prepare(`SELECT * FROM archived_outcome_reuses
      WHERE archive_id=? AND withdrawn_at IS NULL ORDER BY created_at,id`).all(String(row.id)).map(reuse => this.reuseView(reuse, evidence))
    return ArchivedOutcome.parse({ id: row.id, taskId: row.task_id, taskKind: row.task_kind,
      scope: row.scope, createdAt: row.created_at, canWithdraw: row.owner_id === this.actor, reuses,
      title: source.title, source: source.source, summary: source.summary, artifacts: source.artifacts, originals: source.originals,
      ...(evidence ? { evidence: this.evidence(row) } : {}) })
  }

  private availableExperiment(link: ExperimentRef) {
    try {
      const { title } = requireVisible(() => this.resolveLink(link))
      return { ...link, title }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') return undefined
      throw error
    }
  }

  private submissionRow(archiveId: string, id: string) {
    const item = this.db.prepare(`SELECT * FROM outcome_publication_submissions WHERE archive_id=? AND id=? AND owner_id=?`)
      .get(archiveId, id, this.actor)
    if (!item) fail('NOT_FOUND')
    return item
  }

  private submissionView(row: Row, source: Source) {
    const manuscript = matchingManuscript(source, JSON.parse(String(row.manuscript)) as ManuscriptRef)
    if (!manuscript) fail('NOT_FOUND')
    return { id: row.id, venue: row.venue, submittedOn: row.submitted_on, manuscript }
  }

  private followUpView(taskId: string) {
    const row = this.db.prepare('SELECT * FROM outcome_follow_up_tasks WHERE task_id=? AND owner_id=?').get(taskId, this.actor)
    if (!row) fail('NOT_FOUND')
    const task = personalWork(this.chat!, taskId)
    return { taskId, title: task.title, kind: row.kind, createdAt: row.created_at }
  }

  followUpSource(taskId: string, forExecution = false): OutcomeFollowUpDetail | null {
    const related = this.db.prepare('SELECT * FROM outcome_follow_up_tasks WHERE task_id=? AND owner_id=?').get(taskId, this.actor)
    if (!related) return null
    const kind = related.kind as OutcomeFollowUpDetail['kind']
    try {
      return requireVisible(() => {
        const row = this.row(String(related.archive_id))
        if (row.owner_id !== this.actor) fail('NOT_FOUND')
        const source = this.live(row)
        if (source.source.version !== related.source_version) fail('NOT_FOUND')
        const manuscript = matchingManuscript(source, JSON.parse(String(related.manuscript)) as ManuscriptRef)
        if (!manuscript) fail('NOT_FOUND')
        const references = JSON.parse(String(related.experiments)) as ExperimentRef[]
        const experiments = references.flatMap(ref => this.availableExperiment(ref) ?? [])
        const submission = related.submission_id ? this.submissionRow(String(row.id), String(related.submission_id)) : undefined
        const view: NonNullable<OutcomeFollowUpDetail['source']> = { archiveId: String(row.id), taskId: String(row.task_id), taskKind: row.task_kind as TaskKind, title: source.title,
          sourceVersion: source.source.version, manuscript, experiments, unavailableExperiments: references.length - experiments.length,
          submission: submission ? { id: String(submission.id), venue: String(submission.venue), submittedOn: String(submission.submitted_on) } : null }
        if (forExecution) {
          const library = new ResearchLibraryService(this.db, this.c.actor)
          view.fileLengths = outcomeFollowUpMaterials(view).flatMap(item => {
            if (item.kind !== 'outcome_library' || !item.sha256) return []
            const ref = { id: item.id, version: item.version, sha256: item.sha256 }
            return [{ ...ref, byteLength: exactOutcomeFile(library, ref).metadata.byteLength }]
          })
        }
        return { kind, source: view }
      })
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') return { kind, source: null }
      throw error
    }
  }

  private continuation(archiveId: string, source: Source) {
    const experiments = this.frozenLinks(archiveId).filter(experimentKind).flatMap(link => this.availableExperiment(link) ?? [])
    const submissions = this.db.prepare(`SELECT * FROM outcome_publication_submissions WHERE archive_id=? AND owner_id=?
      ORDER BY submitted_on DESC,created_at DESC,id LIMIT 100`).all(archiveId, this.actor).map(row => this.submissionView(row, source))
    const followUps = this.db.prepare(`SELECT task_id FROM outcome_follow_up_tasks WHERE archive_id=? AND owner_id=?
      ORDER BY created_at DESC,task_id LIMIT 100`).all(archiveId, this.actor).map(({ task_id }) => this.followUpView(String(task_id)))
    return { manuscripts: manuscriptOptions(source), experiments, submissions, followUps }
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
    if (command === 'getOutcomeFollowUpSource') {
      const { params, query } = request as RequestFor<'getOutcomeFollowUpSource'>
      return { data: this.followUpSource(params.id, query.execution === 'v1') }
    }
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
        if (existing) {
          const stored = this.row(String(existing.id))
          if (body.links === undefined && body.allowRevisionLearning === undefined) return String(existing.id)
          const prior = this.frozenLinks(String(existing.id))
          const links = body.links ?? []
          if (stored.allow_revision_learning !== Number(body.allowRevisionLearning === true) ||
              links.some(link => !prior.some(item => canonical(item) === canonical(link)))) fail('INVALID_STATE')
          return String(existing.id)
        }
        const links = this.selectedLinks(kind, id, body.links ?? [])
        const archiveId = randomUUID()
        this.db.prepare(`INSERT INTO archived_task_outcomes
          (id,task_kind,task_id,lab_id,owner_id,source_id,source_version,source_fingerprint,scope,created_at,allow_revision_learning,source_original_refs)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(archiveId, kind, id, kind === 'research' ? this.c.labId : null, this.actor, body.source.id,
            body.source.version, sourceFingerprint(source), body.scope, instant(),
            Number(body.allowRevisionLearning === true), JSON.stringify(source.originals.map(item => outcomeOriginalRef(item.locator))))
        const insert = this.db.prepare('INSERT INTO archived_outcome_links VALUES (?,?,?,?,?)')
        for (const link of links) insert.run(archiveId, link.kind, link.id, link.version, 'sha256' in link ? link.sha256 : null)
        return archiveId
      }, archiveId => this.view(this.row(archiveId)))
    }
    const { id } = request.params as { id: string }
    const row = this.row(id)
    if (command === 'archivedOutcome') return { data: this.view(row, (request as RequestFor<'archivedOutcome'>).query.evidence === '1') }
    if (command === 'getOutcomeContinuation' || command === 'recordOutcomeSubmission' || command === 'createOutcomeFollowUp') {
      if (row.owner_id !== this.actor || !this.chat) fail('NOT_FOUND')
      const source = requireVisible(() => this.live(row))
      if (command === 'getOutcomeContinuation') return { data: this.continuation(id, source) }
      if (command === 'recordOutcomeSubmission') {
        const { body } = request as RequestFor<'recordOutcomeSubmission'>
        this.c.checkVersion(source.source.version, body.sourceVersion)
        if (!matchingManuscript(source, body.manuscript)) fail('NOT_FOUND')
        if (body.submittedOn > priorityCalendarDay(this.db, this.actor, this.chat.clock()).currentDay) fail('VALIDATION_ERROR')
        return this.save(command, id, request, () => {
          const fingerprint = hash(canonical({ ...body, venue: body.venue.normalize('NFKC').toLowerCase() }))
          const existing = this.db.prepare('SELECT id FROM outcome_publication_submissions WHERE archive_id=? AND owner_id=? AND fingerprint=?')
            .get(id, this.actor, fingerprint)
          if (existing) return String(existing.id)
          const submissionId = randomUUID()
          this.db.prepare('INSERT INTO outcome_publication_submissions VALUES (?,?,?,?,?,?,?,?,?)')
            .run(submissionId, id, this.actor, body.venue, body.submittedOn, JSON.stringify(body.manuscript), body.sourceVersion, fingerprint, instant())
          return submissionId
        }, submissionId => this.submissionView(this.submissionRow(id, submissionId), source))
      }
      const { body } = request as RequestFor<'createOutcomeFollowUp'>
      this.c.checkVersion(source.source.version, body.sourceVersion)
      if (!matchingManuscript(source, body.manuscript)) fail('NOT_FOUND')
      if (body.submissionId) {
        const submission = this.submissionRow(id, body.submissionId)
        if (submission.source_version !== body.sourceVersion || canonical(JSON.parse(String(submission.manuscript))) !== canonical(body.manuscript))
          fail('INVALID_STATE')
      }
      const selected = body.experiments.map(link => canonical(link)).sort()
      if (new Set(selected).size !== selected.length) fail('VALIDATION_ERROR')
      const archived = new Set(this.frozenLinks(id).filter(experimentKind).map(link => canonical(link)))
      for (const link of body.experiments) {
        if (!archived.has(canonical(link)) || !this.availableExperiment(link)) fail('NOT_FOUND')
      }
      return this.save(command, id, request, () => {
        const fingerprint = hash(canonical({ ...body, experiments: selected }))
        const existing = this.db.prepare('SELECT task_id FROM outcome_follow_up_tasks WHERE archive_id=? AND owner_id=? AND fingerprint=?')
          .get(id, this.actor, fingerprint)
        if (existing) return String(existing.task_id)
        const task = createWork(this.chat!, { title: body.title, goal: body.instructions, contactIds: [] },
          { personalTodo: true }, { goal: body.instructions, notes: body.instructions })
        this.db.prepare('INSERT INTO outcome_follow_up_tasks VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(task.id, id, this.actor, body.kind, body.submissionId ?? null, body.sourceVersion, JSON.stringify(body.manuscript),
            JSON.stringify(body.experiments), fingerprint, instant())
        return task.id
      }, taskId => this.followUpView(taskId))
    }
    if (command === 'previewOutcomeRevisionMethod') fail('INVALID_STATE')
    const withdrawn = (id: string) => ({ id, withdrawn: true as const })
    if (command === 'withdrawArchivedOutcome') {
      if (row.owner_id !== this.actor) fail('NOT_FOUND')
      return this.save(command, id, request, () => {
        this.db.prepare('UPDATE archived_task_outcomes SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL').run(instant(), id)
        return id
      }, withdrawn)
    }
    if (command === 'compareOutcomeRevisionVersions') {
      const { body } = request as RequestFor<'compareOutcomeRevisionVersions'>
      return { data: compareOutcomeVersions(this.revisionFiles(row, [body.before, body.after]), body.before, body.after) }
    }
    if (command === 'recordOutcomeRevision') {
      const { body } = request as RequestFor<'recordOutcomeRevision'>
      const library = this.revisionFiles(row, [body.before, body.after])
      return this.save(command, id, request, () => recordOutcomeRevision(library,
        id, String(row.owner_id), body, instant()), revisionId => this.revision(row, revisionId))
    }
    if (command === 'adoptOutcomeRevisionMethod') {
      const { params: { revisionId }, body } = request as RequestFor<'adoptOutcomeRevisionMethod'>
      if (row.owner_id !== this.actor) fail('NOT_FOUND')
      return this.save(command, `${id}:${revisionId}`, request, () => adoptOutcomeRevision(
        new ResearchLibraryService(this.db, this.c.actor), this.revision(row, revisionId, true), body, instant()),
      savedId => this.revision(row, savedId))
    }
    if (command === 'withdrawOutcomeRevision') {
      const { params: { revisionId } } = request as RequestFor<'withdrawOutcomeRevision'>
      const record = this.db.prepare('SELECT * FROM outcome_revision_evidence WHERE id=? AND archive_id=?').get(revisionId, id)
      if (!record || (record.owner_id !== this.actor &&
        OutcomeRevisionLearning.parse(JSON.parse(String(record.document))).actorId !== this.actor)) fail('NOT_FOUND')
      return this.save(command, `${id}:${revisionId}`, request, () => {
        this.db.prepare('UPDATE outcome_revision_evidence SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL')
          .run(instant(), revisionId)
        return revisionId
      }, withdrawn)
    }
    if (command === 'createArchivedOutcomeReuse') {
      requireVisible(() => this.live(row))
      const { body } = request as RequestFor<'createArchivedOutcomeReuse'>
      const read = (reuseId: string) => {
        const reuse = this.db.prepare('SELECT * FROM archived_outcome_reuses WHERE id=? AND archive_id=? AND withdrawn_at IS NULL')
          .get(reuseId, id)
        if (!reuse) fail('NOT_FOUND')
        return this.reuseView(reuse, body.teamSkillAppliesWhen !== undefined)
      }
      return this.save(command, id, request, () => {
        const count = Number(this.db.prepare('SELECT count(*) n FROM archived_outcome_reuses WHERE archive_id=? AND withdrawn_at IS NULL').get(id)!.n)
        if (count >= 100) fail('INVALID_STATE')
        const reuseId = randomUUID()
        if (body.teamSkillAppliesWhen) {
          if (row.task_kind !== 'research' || row.scope !== 'task_scoped' || row.owner_id !== this.actor) fail('FORBIDDEN')
          validateOutcomeGuidance([body.title, body.content, body.teamSkillAppliesWhen])
        }
        this.db.prepare(`INSERT INTO archived_outcome_reuses
          (id,archive_id,author_id,kind,title,content,created_at,share_for_team_skills,applies_when) VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(reuseId, id, this.actor, body.kind, body.title, body.content, instant(),
            Number(!!body.teamSkillAppliesWhen), body.teamSkillAppliesWhen ?? null)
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

  teamMethods(ids?: string[]) {
    if (ids?.length === 0 || !hasLabMembership(this.db, this.actor, this.c.labId)) return []
    const matched = []
    const rows = this.db.prepare(`SELECT r.* FROM archived_outcome_reuses r JOIN archived_task_outcomes a
      ON a.id=r.archive_id AND a.owner_id=r.author_id AND a.scope='task_scoped' AND a.lab_id=? AND a.withdrawn_at IS NULL
      JOIN task_access t ON t.task_id=a.task_id AND t.member_id=? AND t.access='full'
      WHERE r.share_for_team_skills=1 AND r.withdrawn_at IS NULL AND
        (? IS NULL OR r.id IN (SELECT value FROM json_each(?))) ORDER BY r.created_at DESC,r.id`)
      .iterate(this.c.labId, this.actor, ids ? JSON.stringify(ids) : null, ids ? JSON.stringify(ids) : null)
    for (const row of rows) {
      try {
        const archiveId = String(row.archive_id)
        this.researchReference(archiveId)
        const owner = new Collaboration(this.db, activeOutcomeActor(this.db, String(row.author_id), this.c.labId))
        requireVisible(() => {
          for (const link of this.frozenLinks(archiveId)) {
            if (link.kind === 'outcome' || 'sha256' in link && link.kind !== 'revision') {
              this.resolveLink(link, owner)
              this.resolveLink(link)
            }
          }
        })
        matched.push({ id: String(row.id), version: 1 as const, archiveId, title: String(row.title),
          content: String(row.content), kind: row.kind as 'method' | 'template', appliesWhen: String(row.applies_when) })
        if (!ids && matched.length >= 50) break
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'NOT_FOUND') throw error
      }
    }
    return matched
  }
}

export function runOutcomeArchive(chat: ChatService, command: Command, request: RequestFor<Command>) {
  return new OutcomeArchive(chat).run(command, request)
}

export function currentTeamArchiveMethods(c: Collaboration, ids?: string[]) {
  return new OutcomeArchive(c).teamMethods(ids)
}
