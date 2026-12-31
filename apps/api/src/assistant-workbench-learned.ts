import type { RequestFor } from '@research-agent-platform/contracts'
import type { DatabaseSync } from 'node:sqlite'
import { assistantWorkbenchJob } from './assistant-workbench.js'
import { automaticEditJob } from './assistant-automatic-edit.js'
import type { ChatService } from './chat.js'
import { transaction } from './database.js'
import { fail } from './errors.js'
import { callHarness, type ModelCall } from './execution-worker.js'
import { assessObservedWorkbenchSources, chooseLearnedSkills, learnedConversationIsPrivate, learnedSelectionInput, readLearnedSkills, recordLearnedSkillUses, workbenchLearnedGuidance, workbenchLearnedSkillUses } from './learned-skill-context.js'
import { workbenchLearnedSkillCandidates } from './library-learning.js'
import { modelRoute } from './model-route.js'
import { personalModelKey, personalModelRuntime } from './personal-models.js'

export async function assistantWorkbenchLearnedGuidance(db: DatabaseSync, input: RequestFor<'assistantWorkbenchLearnedGuidance'>,
  authorized: () => ChatService, signal: AbortSignal, call: ModelCall = callHarness) {
  const taskId = input.params.id
  const {requestId,deviceId} = input.body
  const session = () => {
    signal.throwIfAborted()
    const s = authorized(), owner = s.c.actor.id
    const work = db.prepare(`SELECT version,document,conversation_id FROM personal_work_tasks
      WHERE owner_id=? AND id=? AND status='active'`).get(owner,taskId)
    if (!work) fail('NOT_FOUND')
    const job = automaticEditJob(s,taskId) ?? assistantWorkbenchJob(s,taskId)
    if (!job || job.requestId!==requestId || job.authorizationRequired || job.status!=='running') fail('FORBIDDEN')
    if (!db.prepare(`SELECT 1 FROM work_executions WHERE kind='personal' AND task_id=? AND request_id=?
      AND actor_id=? AND device_id=? AND phase IN ('claimed','running')`).get(taskId,requestId,owner,deviceId)) fail('FORBIDDEN')
    const shared = !work.conversation_id || !learnedConversationIsPrivate(db,String(work.conversation_id),owner) ||
      !!db.prepare(`SELECT 1 FROM personal_work_participants p JOIN chat_contacts c ON c.id=p.contact_id
        WHERE p.task_id=? AND c.owner_id<>? AND p.status IN ('invited','accepted')`).get(taskId,owner)
    return {s,owner,job,version:Number(work.version),shared}
  }
  const decision = (owner:string) => {
    const completed = db.prepare('SELECT owner_id,task_id FROM learned_workbench_checks WHERE request_id=?').get(requestId)
    if (!completed) return undefined
    if (completed.owner_id!==owner || completed.task_id!==taskId) fail('FORBIDDEN')
    const refs = workbenchLearnedSkillUses(db,owner,requestId)
    const skills = refs && readLearnedSkills(db,owner,refs)
    if (!refs || !skills) fail('FORBIDDEN')
    return {data: skills.length ? workbenchLearnedGuidance(skills,refs.find(ref=>ref.snapshot.wordSectionHeadersRequired)?.id) : null}
  }
  const selectionText = (job: NonNullable<ReturnType<typeof assistantWorkbenchJob>>) => {
    const { instructions, acceptanceCriteria } = job
    const request = instructions.length <= 2100 ? instructions : `${instructions.slice(0, 1250)}\n…\n${instructions.slice(-850)}`
    return [`交付格式 ${job.format}`, request, acceptanceCriteria.slice(0, 590), job.chatSource?.filename ?? ''].join('\n')
  }
  const prepared = transaction(db,()=>{
    const {s,job,owner,version,shared} = session()
    if (shared) return {existing:{data:null}}
    const existing = decision(owner)
    if (existing) return {existing}
    const runtime = personalModelRuntime(db,s.c.actor,s.config)
    if (runtime.source!=='personal' || !runtime.enabled) return {existing:{data:null}}
    const request = `${job.instructions}\n${job.acceptanceCriteria}\n${job.format}`
    const currentRequest = selectionText(job)
    const selection = learnedSelectionInput(db,owner,currentRequest,{maxTokens:20000,timeoutMs:9000,workbench:true})
    if (!selection) return {existing:{data:null}}
    return {owner,version,request,currentRequest,runtime,selection,credential:{apiKey:personalModelKey(db,s.c.actor,s.config)}}
  })
  if ('existing' in prepared) return prepared.existing!
  const route = { ...modelRoute(prepared.runtime), model:prepared.runtime.model, system:prepared.selection.system, prompt:prepared.selection.prompt,
    maxTokens:prepared.selection.maxTokens, timeoutMs:prepared.selection.timeoutMs }
  const verify = () => {
    const {s,owner,job,version,shared} = session()
    if (shared || owner!==prepared.owner || version!==prepared.version || `${job.instructions}\n${job.acceptanceCriteria}\n${job.format}`!==prepared.request ||
        personalModelRuntime(db,s.c.actor,s.config).fingerprint!==prepared.runtime.fingerprint) fail('VERSION_CONFLICT')
    return owner
  }
  const first = await chooseLearnedSkills(prepared.selection,route,prepared.credential,call,signal)
  const firstDecision = transaction(db,()=>decision(verify()))
  if (firstDecision) return firstDecision
  const chosen = first.available ? first : await chooseLearnedSkills(prepared.selection,route,prepared.credential,call,signal)
  const review = transaction(db,()=>{
    const owner = verify(), existing = decision(owner)
    if (existing) return existing
    if (!chosen.available) fail('MODEL_UNAVAILABLE')
    const skills = readLearnedSkills(db,owner,chosen.refs)
    if (!skills) fail('VERSION_CONFLICT')
    const sources = [...new Set(skills.map(skill=>skill.sourceId))]
    const candidates = sources.length && chosen.deliveryScope!=='partial'
      ? workbenchLearnedSkillCandidates(db,owner,prepared.currentRequest,sources) : []
    return {candidates}
  })
  if ('data' in review) return review
  const {candidates} = review
  let refs = chosen.refs
  if (candidates.length) {
    let supplements = await assessObservedWorkbenchSources(prepared.currentRequest,candidates,route,prepared.credential,call,signal)
    if (!supplements) {
      const completed = transaction(db,()=>{
        const owner = verify(), existing = decision(owner)
        if (!existing && !readLearnedSkills(db,owner,[...refs,...candidates])) fail('VERSION_CONFLICT')
        return existing
      })
      if (completed) return completed
      supplements = await assessObservedWorkbenchSources(prepared.currentRequest,candidates,route,prepared.credential,call,signal,true)
    }
    if (!supplements) return transaction(db,()=>{
      const owner = verify(), existing = decision(owner)
      if (existing) return existing
      if (!readLearnedSkills(db,owner,[...refs,...candidates])) fail('VERSION_CONFLICT')
      fail('MODEL_UNAVAILABLE')
    })
    const assessed = new Set(candidates.map(candidate=>candidate.id))
    const maxRefs = prepared.selection.maxSelections+2
    refs = [...refs.filter(ref=>!assessed.has(ref.id)).slice(0,maxRefs-supplements.length),...supplements]
  }
  return transaction(db,()=>{
    const owner = verify(), existing = decision(owner)
    if (existing) return existing
    if (candidates.length && !readLearnedSkills(db,owner,candidates)) fail('VERSION_CONFLICT')
    const skills = readLearnedSkills(db,owner,refs)
    if (!skills) fail('VERSION_CONFLICT')
    db.prepare('INSERT INTO learned_workbench_checks (request_id,owner_id,task_id) VALUES (?,?,?)').run(requestId,owner,taskId)
    if (refs.length) recordLearnedSkillUses(db,owner,`workbench:${requestId}`,refs,chosen.requiredWordStructure)
    return {data:skills.length ? workbenchLearnedGuidance(skills,chosen.requiredWordStructure) : null}
  })
}
