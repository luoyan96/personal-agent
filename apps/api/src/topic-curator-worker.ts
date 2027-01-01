import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Config } from './config.js'
import { transaction } from './database.js'
import { ChatService, type TurnInput } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { callHarness, serviceFor, type ModelCall } from './execution-worker.js'
import { ApiError } from './errors.js'
import { applyTopicPatch, createTopic, curatorTopicEntries, pauseActiveTopic, resumeOwnedTopic } from './assistant-topics.js'
import { personalModelKey, personalModelRuntime } from './personal-models.js'
import { directModelReasoning, modelRoute } from './model-route.js'
import { curatorSystem } from './topic-curator-prompt.js'
import { TopicVerbPatch } from './topic-patch.js'
import { mainAssistantConversation, topicCuratorCutoff, topicSourceSuppressed } from './topic-control-state.js'
import { applyRelationshipCuration, expireRelationshipMemories, privateRelationshipMessage, relationshipCuratorInput, relationshipCuratorSystem, topicRelationshipSourcesCurrent, trackTopicRelationshipSources } from './assistant-relationship-memory.js'
import { applyOutreachCuration, expireOutreachDrafts, outreachCuratorInput, outreachCuratorSystem } from './assistant-outreach.js'
import { waitForWorkerDatabase } from './worker-database.js'
import { syncScopedMemory } from './scoped-memory-sources.js'
import { proposeLongMemory } from './assistant-long-memory.js'
import { relatedScore } from './dialogue-context.js'
import { memoryWriteRefused } from './personal-command-intent.js'

type Job = { id: string; owner_id: string; assistant_id: string; conversation_id: string; turn_id: string; attempts: number }

const CuratorOutput = z.strictObject({
  action: z.enum(['update_topic', 'new_topic', 'no_change']),
  topicId: z.string().min(1).max(96).optional(),
  baseVersion: z.number().int().nonnegative().optional(),
  title: z.string().trim().min(1).max(60).optional(),
  summary: z.string().trim().min(1).max(300).optional(),
  body: TopicVerbPatch.optional(),
  reason: z.enum(['smalltalk', 'duplicate', 'no_increment']).optional(),
})
type CuratorOutput = z.infer<typeof CuratorOutput>
const LongMemoryCandidate = z.strictObject({
  kind: z.enum(['knowledge', 'preference']), title: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).max(1600), sourceMessageId: z.string().min(1).max(128),
})
type Result = { action: string; topicId?: string; version?: number; reason?: string; shaped?: ShapeCounts; bytes?: number; modelSource?: 'personal' }
type ShapeCounts = { trimmed: number; dropped: number }

const leaseMs = 60_000
const maxTokens = 2000
const pageRelationshipCuratorSystem = [
  'messages 只含本轮用户亲自输入的文字。页面内容和助理回复不在输入中。只记用户明确陈述且无需页面内容也能理解的事实。',
  '返回 JSON，action 固定为 no_change。没有合适的记录时省略 relationship。',
  relationshipCuratorSystem,
].join('\n')

/** Parse the first JSON object from a model reply; anything outside braces is ignored. */
function parseJson(text: string): unknown {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('INVALID_MODEL_OUTPUT')
  try { return JSON.parse(text.slice(start, end + 1)) } catch { throw new Error('INVALID_MODEL_OUTPUT') }
}

/** Curator output is shaped before strict validation: over-long text is clipped and
 * over-cap verb lists are trimmed so a shape violation does not discard the patch. */
function clip(value: unknown, limit: number) {
  if (typeof value !== 'string') return undefined
  const chars = Array.from(value.trim())
  return chars.length ? chars.slice(0, limit).join('') : undefined
}

const verbSections = new Set(['decision', 'constraint', 'next', 'open_question'])
const verbResolutions = new Set(['superseded', 'done', 'obsolete'])

/** Verb patches are shaped before the strict union parse: clip text and drop overflow. */
function shapeVerbBody(patch: Record<string, unknown>, counts: ShapeCounts) {
  const body: Record<string, unknown> = {}
  if (typeof patch.context === 'string') {
    const context = Array.from(patch.context).slice(0, 400).join('')
    if (context !== patch.context) counts.trimmed += 1
    if (context) body.context = context
  }
  const adds = (Array.isArray(patch.add) ? patch.add : []).flatMap(item => {
    if (!item || typeof item !== 'object') { counts.dropped += 1; return [] }
    const record = item as Record<string, unknown>
    const text = clip(record.text, 300)
    const section = typeof record.section === 'string' && verbSections.has(record.section) ? record.section : undefined
    if (!text || !section) { counts.dropped += 1; return [] }
    const source = typeof record.sourceMessageId === 'string' ? Array.from(record.sourceMessageId).slice(0, 128).join('') : undefined
    return [{ section, text, ...(source ? { sourceMessageId: source } : {}),
      ...(record.decisionOption !== undefined ? { decisionOption: record.decisionOption } : {}) }]
  })
  if (adds.length > 3) counts.dropped += adds.length - 3
  if (adds.length) body.add = adds.slice(0, 3)
  let budget = 3
  const replaces = (Array.isArray(patch.replace) ? patch.replace : []).flatMap(item => {
    if (budget === 0) { counts.dropped += 1; return [] }
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {}
    const id = typeof record.id === 'string' && record.id ? record.id : undefined, text = clip(record.text, 300)
    if (!id || !text) { counts.dropped += 1; return [] }
    budget -= 1
    return [{ id, text }]
  })
  if (replaces.length) body.replace = replaces
  const retires = (Array.isArray(patch.retire) ? patch.retire : []).flatMap(item => {
    if (budget === 0) { counts.dropped += 1; return [] }
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {}
    const id = typeof record.id === 'string' && record.id ? record.id : undefined
    const resolution = typeof record.resolution === 'string' && verbResolutions.has(record.resolution) ? record.resolution : undefined
    if (!id || !resolution) { counts.dropped += 1; return [] }
    budget -= 1
    return [{ id, resolution, ...(record.reason !== undefined ? { reason: clip(record.reason, 300), sourceMessageId: record.sourceMessageId } : {}) }]
  })
  if (retires.length) body.retire = retires
  return body
}

function shapeTopic(value: unknown) {
  const counts: ShapeCounts = { trimmed: 0, dropped: 0 }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value, counts }
  const output = { ...(value as Record<string, unknown>) }
  for (const [name, limit] of [['title', 60], ['summary', 300]] as const) {
    if (output[name] === undefined) continue
    const next = clip(output[name], limit)
    if (next === undefined) { delete output[name]; counts.dropped += 1; continue }
    if (next !== output[name]) counts.trimmed += 1
    output[name] = next
  }
  const patch = output.body
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { value: output, counts }
  const verbBody = shapeVerbBody(patch as Record<string, unknown>, counts)
  if (Object.keys(verbBody).length) output.body = verbBody
  else delete output.body
  return { value: output, counts }
}

/** Asynchronous topic curator. It never runs inside a chat turn and never blocks replies. */
export class TopicCuratorWorker {
  private nextExpirySweep = 0
  constructor(readonly db: DatabaseSync, readonly config: Config,
    readonly clock: () => number = Date.now, readonly call: ModelCall = callHarness, readonly modelTimeoutMs = 20_000) {}

  private owns(job: Job) {
    return !!this.db.prepare("SELECT 1 FROM assistant_topic_curator_jobs WHERE id=? AND status='running' AND attempts=? AND lease_until>?").get(job.id, job.attempts, this.clock())
  }

  private service(job: Job) {
    return new ChatService(serviceFor(this.db, job.owner_id, this.config).c, this.config)
  }

  private input(service: ChatService, job: Job) {
    const saved = service.db.prepare("SELECT document,request_json FROM chat_turns WHERE id=? AND owner_id=? AND conversation_id=? AND status='succeeded'")
      .get(job.turn_id, job.owner_id, job.conversation_id)
    if (!saved) return
    const turn = JSON.parse(String(saved.document)) as { agentContactId: string; inputMessageId: string; outputMessageId: string }
    const conversation = service.conversation(job.conversation_id, false)
    if (!mainAssistantConversation(service, conversation, job.assistant_id) || turn.agentContactId !== job.assistant_id || !turn.outputMessageId) return
    const input = service.projectedMessage(turn.inputMessageId), reply = service.projectedMessage(turn.outputMessageId)
    const cutoff = topicCuratorCutoff(service, conversation.id)
    if (input.sequence <= cutoff) return
    const humanId = service.human().id
    if (input.conversationId !== conversation.id || reply.conversationId !== conversation.id ||
      input.origin !== 'human' || input.senderContactId !== humanId ||
      (reply.origin !== 'model' && (reply.origin !== 'service' || reply.turnId !== job.turn_id)) || reply.senderContactId !== job.assistant_id ||
      isMessageRetracted(service, input.id) || isMessageRetracted(service, reply.id) || topicSourceSuppressed(service, input.id)) return

    const request = JSON.parse(String(saved.request_json)) as TurnInput
    if (request.pageContext) {
      if (!input.text || !privateRelationshipMessage(service, input)) return
      const messages = [{ id: input.id, role: 'user' as const, text: input.text.slice(0, 1500) }]
      const relationship = relationshipCuratorInput(service, conversation, job.assistant_id, request, messages, this.clock())
      if (!relationship) return
      return { currentTopic: null, messages, relationship, outreach: undefined, relationshipOnly: true as const }
    }

    type Topic = { id: string; version: number; title: string; summary: string; context: string }
    const expand = (topic: Topic) => ({ ...topic, entries: curatorTopicEntries(service, topic.id)
      .map(([id, { section, text, decision_option }]) => ({ id, section, text, ...(decision_option ? { decisionOption: decision_option } : {}) })) })
    const topic = service.db.prepare("SELECT id,version,title,summary,context FROM assistant_topics WHERE owner_id=? AND assistant_id=? AND state='active'")
      .get(job.owner_id, job.assistant_id) as Topic | undefined
    const currentTopic = topic && topicRelationshipSourcesCurrent(service, topic.id) ? expand(topic) : null
    const currentIds = (request.continuous?.messageIds ?? [input.id]).slice(-9)
    const ids = service.db.prepare('SELECT id FROM chat_messages WHERE conversation_id=? AND sequence<? AND sequence>? ORDER BY sequence DESC LIMIT ?')
      .all(job.conversation_id, input.sequence, cutoff, Math.max(0, 9 - currentIds.length)).map(value => String(value.id)).reverse()
    ids.push(...currentIds)
    ids.push(reply.id)
    const messages = ids.flatMap(id => {
      try {
        if (isMessageRetracted(service, id) || topicSourceSuppressed(service, id)) return []
        const message = service.projectedMessage(id)
        if (message.sequence <= cutoff) return []
        const ownInput = message.origin === 'human' && message.senderContactId === humanId
        const ownReply = message.origin === 'model' && message.senderContactId === job.assistant_id
        return message.conversationId === conversation.id && message.text && (ownInput || ownReply) && privateRelationshipMessage(service, message, { excludePageContext: true, allowTaskReferences: ownInput })
          ? [{ id: message.id, role: ownInput ? 'user' : 'assistant', text: message.text.slice(0, 1500) }]
          : []
      } catch { return [] }
    })
    const evidence = messages.filter(message => message.role === 'user' && currentIds.includes(message.id))
    if (!evidence.length) return
    const query = evidence.map(message => message.text).join('\n')
    const paused = service.db.prepare(`SELECT id,version,title,summary,context FROM assistant_topics
      WHERE owner_id=? AND assistant_id=? AND state='paused' ORDER BY last_active_at DESC,id`).all(job.owner_id, job.assistant_id) as Topic[]
    const pausedTopics = paused.map(value => ({ value, score: relatedScore(`${value.title} ${value.summary}`, query) }))
      .sort((a, b) => b.score - a.score).filter(({ value }) => topicRelationshipSourcesCurrent(service, value.id)).slice(0, 4)
      .map(({ value }, index) => {
        const expanded = expand(value)
        return { ...expanded, context: expanded.context.slice(0, 180), entries: index === 0 ? expanded.entries.slice(0, 8) : [] }
      })
    const relationship = relationshipCuratorInput(service, conversation, job.assistant_id, request, evidence, this.clock())
    const outreach = relationship && outreachCuratorInput(service, conversation.id, job.assistant_id,
      relationship.sourceMessageIds, currentIds.at(-1)!, relationship.policyVersion)
    // A body that overflowed last time is a split signal for the next patch, not a
    // reason to retry the same patch.
    const previous = service.db.prepare(`SELECT job.failure FROM assistant_topic_curator_jobs job
      JOIN chat_turns turn ON turn.id=job.turn_id
      WHERE job.owner_id=? AND job.assistant_id=? AND job.conversation_id=? AND job.turn_id<>?
        AND job.status IN ('succeeded','failed') AND json_type(turn.request_json,'$.pageContext') IS NULL
      ORDER BY job.created_at DESC,job.rowid DESC LIMIT 1`)
      .get(job.owner_id, job.assistant_id, job.conversation_id, job.turn_id) as { failure: string | null } | undefined
    return { currentTopic, messages, currentUserMessageIds: evidence.map(message => message.id), ...(pausedTopics.length ? { pausedTopics } : {}),
      ...(relationship ? { relationship } : {}), ...(outreach ? { outreach } : {}), ...(previous?.failure === 'PAYLOAD_TOO_LARGE' ? { previousFailure: 'over_limit' as const } : {}) }
  }

  private async complete(prepared: { prompt: string; system: string; runtime: ReturnType<typeof personalModelRuntime>; apiKey: string | undefined }, signal: AbortSignal) {
    let deadline: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    try {
      const call = this.call({ ...modelRoute(prepared.runtime), ...directModelReasoning(prepared.runtime.provider), system: prepared.system, prompt: prepared.prompt,
        model: prepared.runtime.model, maxTokens, timeoutMs: this.modelTimeoutMs }, signal, { apiKey: prepared.apiKey! })
      const stopped = new Promise<undefined>(resolve => {
        abort = () => resolve(undefined)
        deadline = setTimeout(abort, this.modelTimeoutMs)
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
      const result = await Promise.race([call, stopped])
      if (!result || result.failure || !result.text) return undefined
      return result.text
    } finally {
      clearTimeout(deadline)
      if (abort) signal.removeEventListener('abort', abort)
    }
  }

  private apply(service: ChatService, job: Job, output: CuratorOutput): Result {
    if (output.action === 'no_change') return { action: 'no_change', reason: output.reason ?? 'no_increment' }
    if (output.action === 'update_topic') {
      if (!output.topicId || output.baseVersion === undefined) throw new Error('INVALID_MODEL_OUTPUT')
      const topic = service.db.prepare('SELECT version,state FROM assistant_topics WHERE id=? AND owner_id=? AND assistant_id=?').get(output.topicId, job.owner_id, job.assistant_id) as
        { version: number; state: string } | undefined
      if (!topic || topic.state === 'closed') return { action: 'stale', topicId: output.topicId }
      // A newer patch already won; the model output is dropped rather than replayed.
      if (Number(topic.version) !== output.baseVersion) return { action: 'stale', topicId: output.topicId }
      const value = output.body || output.title || output.summary
        ? applyTopicPatch(service, { topicId: output.topicId, baseVersion: output.baseVersion, title: output.title, summary: output.summary, body: output.body }, { agent: 'assistant' })
        : { id: output.topicId, version: output.baseVersion }
      if (topic.state === 'paused') {
        const resumed = resumeOwnedTopic(service, value.id, value.version, 'curator')
        return { action: 'update_topic', topicId: resumed.id, version: resumed.version }
      }
      return { action: 'update_topic', topicId: value.id, version: value.version }
    }
    if (!output.title || !output.summary) throw new Error('INVALID_MODEL_OUTPUT')
    pauseActiveTopic(service, job.assistant_id, { agent: 'assistant' })
    const created = createTopic(service, {
      assistantId: job.assistant_id, title: output.title, summary: output.summary,
      ...(output.body?.context !== undefined ? { context: output.body.context } : {}),
      ...(output.body?.add ? { add: output.body.add } : {}),
    }, 'curator', { agent: 'assistant' }, 'provisional')
    return { action: 'new_topic', topicId: created.id, version: created.version }
  }

  private finish(job: Job, result: Result) {
    const at = new Date(this.clock()).toISOString()
    this.db.prepare("UPDATE assistant_topic_curator_jobs SET status='succeeded',lease_until=NULL,result_json=?,failure=NULL,updated_at=? WHERE id=? AND status='running' AND attempts=? AND lease_until>?")
      .run(JSON.stringify(result), at, job.id, job.attempts, this.clock())
  }

  private fail(job: Job, failure: string, result?: Partial<Result>) {
    const at = new Date(this.clock()).toISOString()
    this.db.prepare("UPDATE assistant_topic_curator_jobs SET status='failed',lease_until=NULL,failure=?,result_json=?,updated_at=? WHERE id=? AND status='running' AND attempts=? AND lease_until>?")
      .run(failure, result ? JSON.stringify(result) : null, at, job.id, job.attempts, this.clock())
  }

  async tick(): Promise<boolean> {
    if (this.clock() >= this.nextExpirySweep) {
      await waitForWorkerDatabase(() => {
        expireRelationshipMemories(this.db, this.clock())
        expireOutreachDrafts(this.db, this.clock())
      })
      this.nextExpirySweep = this.clock() + 60 * 60_000
    }
    const job = await waitForWorkerDatabase(() => transaction(this.db, () => {
      const at = new Date(this.clock()).toISOString()
      this.db.prepare("UPDATE assistant_topic_curator_jobs SET status='failed',lease_until=NULL,failure='LEASE_EXPIRED',updated_at=? WHERE status='running' AND COALESCE(lease_until,0)<=? AND attempts>=3").run(at, this.clock())
      this.db.prepare("UPDATE assistant_topic_curator_jobs SET status='queued',lease_until=NULL,failure=NULL,updated_at=? WHERE status='running' AND COALESCE(lease_until,0)<=? AND attempts<3").run(at, this.clock())
      const next = this.db.prepare("SELECT id,owner_id,assistant_id,conversation_id,turn_id,attempts FROM assistant_topic_curator_jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1").get() as Job | undefined
      if (!next) return
      const claimed = this.db.prepare("UPDATE assistant_topic_curator_jobs SET status='running',attempts=attempts+1,lease_until=?,updated_at=? WHERE id=? AND status='queued' AND attempts=?").run(this.clock() + leaseMs, at, next.id, next.attempts)
      return claimed.changes === 1 ? { ...next, attempts: next.attempts + 1 } : undefined
    }))
    if (!job) return false
    const controller = new AbortController()
    let heartbeatFlight: Promise<void> | undefined
    const heartbeat = setInterval(() => {
      if (heartbeatFlight) return
      heartbeatFlight = waitForWorkerDatabase(() => {
        const at = this.clock()
        const renewed = this.db.prepare('UPDATE assistant_topic_curator_jobs SET lease_until=?,updated_at=? WHERE id=? AND status=\'running\' AND attempts=? AND lease_until>?').run(at + leaseMs, new Date(at).toISOString(), job.id, job.attempts, at)
        if (renewed.changes !== 1) controller.abort()
      }).catch(() => controller.abort()).finally(() => { heartbeatFlight = undefined })
    }, 10_000)
    let phase: 'model' | 'apply' = 'model'
    let modelSource: Result['modelSource']
    try {
      const prepared = await waitForWorkerDatabase(() => transaction(this.db, () => {
        if (!this.owns(job)) return { owned: false as const }
        const service = this.service(job), runtime = personalModelRuntime(this.db, service.c.actor, this.config)
        if (!runtime.enabled || runtime.source !== 'personal') return { owned: true as const, enabled: false as const }
        const input = this.input(service, job)
        return { owned: true as const, enabled: true as const, runtime, input, prompt: JSON.stringify(input),
          system: input?.relationshipOnly ? pageRelationshipCuratorSystem :
            [curatorSystem, ...(input?.relationship ? [relationshipCuratorSystem] : []), ...(input?.outreach ? [outreachCuratorSystem] : [])].join('\n'),
          apiKey: input ? personalModelKey(this.db, service.c.actor, this.config) : undefined }
      }))
      if (!prepared.owned) return true
      if (!prepared.enabled) { await waitForWorkerDatabase(() => this.fail(job, 'MODEL_UNAVAILABLE')); return true }
      if (!prepared.input) { await waitForWorkerDatabase(() => this.finish(job, { action: 'stale' })); return true }
      modelSource = prepared.runtime.source
      const text = await this.complete(prepared, controller.signal)
      if (!text) { await waitForWorkerDatabase(() => this.fail(job, 'MODEL_UNAVAILABLE', { modelSource })); return true }
      const raw = parseJson(text)
      // The optional relationship and outreach results are validated independently of the topic patch.
      const { relationship, outreach, longMemoryCandidate, ...topicOutput } = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
      const shaped = shapeTopic(topicOutput)
      const parsed = CuratorOutput.safeParse(shaped.value)
      if (!parsed.success) throw new Error('INVALID_MODEL_OUTPUT')
      const output = parsed.data
      // Topic entries can cite only this turn's eligible user messages.
      if (!prepared.input.relationshipOnly && output.action !== 'no_change') {
        const sourceIds = new Set(prepared.input.currentUserMessageIds)
        const sources = new Map(prepared.input.messages.filter(message => sourceIds.has(message.id)).map(message => [message.id, message.text]))
        if (output.body?.add?.some(item => item.sourceMessageId && !sources.has(item.sourceMessageId)) ||
          output.body?.retire?.some(item => item.reason && !sources.get(item.sourceMessageId!)?.includes(item.reason))) throw new Error('INVALID_MODEL_OUTPUT')
      }
      phase = 'apply'
      await waitForWorkerDatabase(() => transaction(this.db, () => {
        if (!this.owns(job)) return
        const service = this.service(job)
        const selected = (output.topicId ? [prepared.input?.currentTopic, ...(!prepared.input?.relationshipOnly ? prepared.input?.pausedTopics ?? [] : [])]
          .find(topic => topic?.id === output.topicId) : prepared.input?.currentTopic) || null
        const runtime = personalModelRuntime(this.db, service.c.actor, this.config)
        const { outreach: preparedOutreach, ...preparedEvidence } = prepared.input!
        const { outreach: currentOutreach, ...currentEvidence } = this.input(service, job) ?? {}
        const stale = JSON.stringify(currentEvidence) !== JSON.stringify(preparedEvidence) ||
          !runtime.enabled || runtime.fingerprint !== prepared.runtime.fingerprint ||
          (output.action === 'update_topic' && !selected)
        if (stale) { this.finish(job, { action: 'stale', modelSource }); return }
        const currentTopic = selected
        // applyTopicPatch performs this check for the active topic too. For a
        // paused topic, also require that the truncated input contained the id.
        const visible = new Set(currentTopic?.entries.map(entry => entry.id) ?? [])
        if ([...output.body?.replace ?? [], ...output.body?.retire ?? []].some(item => !visible.has(item.id))) throw new Error('INVALID_MODEL_OUTPUT')
        // Topic-level text in a split or rewrite can incorporate any of the
        // visible assertions supplied to the model, even without a source id.
        const derivesTopicText = output.action === 'new_topic' ||
          output.action === 'update_topic' && !!currentTopic && (
            output.title !== undefined && output.title !== currentTopic.title ||
            output.summary !== undefined && output.summary !== currentTopic.summary ||
            output.body?.context !== undefined && output.body.context !== currentTopic.context
          )
        const sourceTopic = currentTopic && derivesTopicText ? {
          id: currentTopic.id,
          entryIds: curatorTopicEntries(service, currentTopic.id).map(([, entry]) => entry.id),
        } : undefined
        const result: Result = prepared.input!.relationshipOnly ? { action: 'relationship_only' } : this.apply(service, job, output)
        if (result.topicId && result.version) trackTopicRelationshipSources(service, result.topicId,
          prepared.input!.messages.map(message => message.id), sourceTopic)
        const candidate = LongMemoryCandidate.safeParse(longMemoryCandidate)
        if (candidate.success && !prepared.input!.relationshipOnly && result.action !== 'stale' &&
            prepared.input!.currentUserMessageIds?.includes(candidate.data.sourceMessageId)) {
          const { sourceMessageId, ...fields } = candidate.data
          const evidence = prepared.input!.messages.find(message => message.id === sourceMessageId)
          const explicit = evidence && !memoryWriteRefused(evidence.text) && /(?:记住|请长期保留|设为长期记忆|设为长期偏好|\bremember\b)/iu.test(evidence.text)
          const duplicate = service.db.prepare(`SELECT 1 FROM assistant_long_memory_current
            WHERE owner_id=? AND assistant_id=? AND kind=? AND title=? AND text=? AND state<>'retired'`)
            .get(job.owner_id, job.assistant_id, fields.kind, fields.title, fields.text)
          if (explicit && !duplicate) proposeLongMemory(service, {
            ...fields, assistantId: job.assistant_id,
            sources: [{ kind: 'message', conversationId: job.conversation_id, messageId: sourceMessageId }],
          })
        }
        if (prepared.input!.relationship) {
          const conversation = service.conversation(job.conversation_id, false)
          applyRelationshipCuration(service, conversation, job.assistant_id,
            prepared.input!.messages.filter(message => message.role === 'user'), prepared.input!.relationship, relationship, this.clock())
        }
        if (preparedOutreach && JSON.stringify(currentOutreach) === JSON.stringify(preparedOutreach) && result.action !== 'stale') {
          const topic = result.topicId && result.version ? { id: result.topicId, version: result.version } : prepared.input!.currentTopic
          applyOutreachCuration(service, job.conversation_id, job.assistant_id, preparedOutreach, outreach,
            topic, prepared.input!.messages.filter(message => message.role === 'user'), this.clock())
        }
        this.finish(job, { ...result, modelSource,
          ...(shaped.counts.trimmed || shaped.counts.dropped ? { shaped: shaped.counts } : {}) })
      })).catch(error => {
        if (!(error instanceof ApiError) || error.code !== 'PAYLOAD_TOO_LARGE') throw error
        // The transaction has rolled back topic and revision writes. Record the split signal separately.
        const bytes = Buffer.byteLength(JSON.stringify(output.body ?? {}), 'utf8')
        return waitForWorkerDatabase(() => this.fail(job, 'PAYLOAD_TOO_LARGE', { action: 'over_limit', bytes, modelSource }))
      })
      // The committed, source-checked curation is the only model output used
      // to update Markdown. A failed mirror is retried by the regular sweep.
      await waitForWorkerDatabase(() => transaction(this.db, () => syncScopedMemory(this.db, this.config, { kind: 'personal', id: job.owner_id })))
        .catch(() => { console.error('Scoped assistant memory reconciliation failed.') })
    } catch {
      await waitForWorkerDatabase(() => this.fail(job, phase === 'apply' ? 'CURATOR_APPLY_FAILED' : 'INVALID_MODEL_OUTPUT',
        modelSource ? { modelSource } : undefined))
    } finally {
      clearInterval(heartbeat); controller.abort(); await heartbeatFlight
    }
    return true
  }
}
