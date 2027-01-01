import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { ErrorCode, errorStatus, TeamTreePlan, TeamTreePreview, routes, type RequestFor } from '@research-agent-platform/contracts'
import { signingKey } from './auth.js'
import { chatInputTokenBound } from './chat-model-input.js'
import type { Collaboration } from './collaboration.js'
import type { Config } from './config.js'
import { transaction } from './database.js'
import { ApiError, fail } from './errors.js'
import { callHarness, type ModelCall } from './execution-worker.js'
import { personalModelKey } from './personal-models.js'
import { planningModelRuntime } from './planning-model.js'
import { directModelReasoning, modelRoute } from './model-route.js'
import { parseModelJson } from './model-json.js'
import { makeTeamTreePreview, teamTreeContext, teamTreePreviewVisible, teamTreeSystem } from './team-tree-proposal.js'
import { effectiveRulesContext, ruleVersions } from './constitution-context.js'

const command = 'previewTeamTaskTree'
const timeoutMs = 45_000
const budgetMaxTokens = 24000

/** Reserve the model attempt before I/O so parallel requests and failed attempts are bounded. */
export async function previewTeamTree(db: DatabaseSync, config: Config, input: RequestFor<'previewTeamTaskTree'>,
  authorize: () => Collaboration, requestSignal: AbortSignal, call: ModelCall = callHarness) {
  const labId = input.params.id
  const key = input.headers['Idempotency-Key']!
  const requestHash = createHmac('sha256', signingKey(db)).update(JSON.stringify(input.body)).digest('hex')
  const prepare = transaction(db, () => {
    const c = authorize()
    c.teamTaskTree.authorizeLab(labId)
    const actorId = c.actor.id
    const prior = db.prepare('SELECT * FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actorId, command, labId, key)
    if (prior) {
      if (prior.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
      if (prior.http_status !== 200) {
        if (prior.http_status === 202) fail('INVALID_STATE')
        const failure = ErrorCode.safeParse(JSON.parse(String(prior.response_json)).failure)
        fail(failure.success ? failure.data : 'MODEL_UNAVAILABLE')
      }
      const result = routes.previewTeamTaskTree.response.parse(JSON.parse(String(prior.response_json)))
      if (!teamTreePreviewVisible(c, result.data)) fail('VERSION_CONFLICT')
      return { result }
    }
    const cutoff = new Date(Date.now() - 60_000).toISOString()
    const recent = db.prepare('SELECT count(*) AS n FROM idempotency_results WHERE actor_id=? AND command=? AND created_at>?').get(actorId, command, cutoff)
    const active = db.prepare('SELECT actor_id FROM idempotency_results WHERE command=? AND http_status=202 AND created_at>?').all(command, cutoff)
    if (Number(recent?.n) >= 5 || active.length >= 8 || active.some(row => row.actor_id === actorId)) fail('RATE_LIMITED')
    const runtime = planningModelRuntime(db, c.actor, config)
    if (!runtime.enabled) fail('MODEL_UNAVAILABLE')
    const credential = { apiKey: personalModelKey(db, c.actor, config) }
    const context = teamTreeContext(c, labId, input.body.text)
    const rules=effectiveRulesContext(db,{labId,projectIds:context.projectId?[context.projectId]:undefined,memberId:actorId})
    const system=`${teamTreeSystem}\n${rules.text}`
    const prompt = JSON.stringify({ request: input.body.text, laboratory: context.labName, hierarchy: context.hierarchy, truncated: context.truncated })
    const maxTokens = Math.min(4096, budgetMaxTokens - chatInputTokenBound(system, prompt))
    if (maxTokens < 512) fail('VALIDATION_ERROR')
    if (requestSignal.aborted) fail('INVALID_STATE')
    const at = new Date().toISOString()
    db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)').run(actorId, command, labId, key, requestHash, '{}', 202, at)
    return { actorId, runtime, credential, context, prompt, maxTokens, system, rules }
  })
  if ('result' in prepare) return prepare.result!
  const { actorId, runtime, context, prompt, maxTokens, credential, system, rules } = prepare
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)])
  const update = (value: unknown, status: number) => db.prepare('UPDATE idempotency_results SET response_json=?,http_status=? WHERE actor_id=? AND command=? AND resource_id=? AND key=? AND http_status=202')
    .run(JSON.stringify(value), status, actorId, command, labId, key)
  try {
    console.log(`TEAM_TREE_RULES lab=${labId} rules=${ruleVersions(rules)}`)
    const result = await call({ ...modelRoute(runtime), model: runtime.model, system, prompt, maxTokens, timeoutMs, ...directModelReasoning(runtime.provider) }, signal, credential)
    if (signal.aborted || result.failure || result.elapsedMs > timeoutMs || (result.outputTokens ?? 0) > maxTokens ||
        (result.inputTokens ?? 0) + (result.outputTokens ?? 0) > budgetMaxTokens) fail('MODEL_UNAVAILABLE')
    let parsed: unknown
    try { parsed = parseModelJson(result.text) } catch { fail('VALIDATION_ERROR') }
    const clarification = z.strictObject({ kind: z.literal('clarify'), question: z.string().trim().min(1).max(500) }).safeParse(parsed)
    if (clarification.success) fail('INVALID_STATE')
    const plan = TeamTreePlan.safeParse(parsed)
    if (!plan.success) fail('VALIDATION_ERROR')
    return transaction(db, () => {
      const c = authorize()
      c.teamTaskTree.authorizeLab(labId)
      const currentModel = planningModelRuntime(db, c.actor, config)
      if (c.actor.id !== actorId || !currentModel.enabled || currentModel.fingerprint !== runtime.fingerprint) fail('VERSION_CONFLICT')
      if(effectiveRulesContext(db,{labId,projectIds:context.projectId?[context.projectId]:undefined,memberId:actorId}).fingerprint!==rules.fingerprint)fail('VERSION_CONFLICT')
      if (signal.aborted) fail('MODEL_UNAVAILABLE')
      const preview = TeamTreePreview.parse(makeTeamTreePreview(c, labId, plan.data, context.fingerprint))
      const response = routes.previewTeamTaskTree.response.parse({ data: preview })
      update(response, 200)
      return response
    })
  } catch (error) {
    // A retry with a new explicit key can try again. An exact replay never spends extra model budget.
    const failure = error instanceof ApiError ? error.code : 'MODEL_UNAVAILABLE'
    update({ failure }, errorStatus[failure])
    fail(failure)
  }
}
