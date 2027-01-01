import { randomUUID } from 'node:crypto'
import type { RequestFor } from '@research-agent-platform/contracts'
import type { DatabaseSync } from 'node:sqlite'
import { assistantWorkbenchJob } from './assistant-workbench.js'
import { automaticEditJob } from './assistant-automatic-edit.js'
import type { ChatService } from './chat.js'
import { transaction } from './database.js'
import { fail } from './errors.js'
import { callHarness, type ModelCall } from './execution-worker.js'
import { assessObservedWorkbenchSources, chooseLearnedSkills, learnedConversationIsPrivate, learnedSelectionInput, readLearnedSkills, recordLearnedSkillUses, workbenchLearnedGuidance, workbenchLearnedSkillUses, type LearnedSkillRef } from './learned-skill-context.js'
import { workbenchLearnedSkillCandidates } from './library-learning.js'
import { modelRoute } from './model-route.js'
import { personalModelKey, personalModelRuntime } from './personal-models.js'
import { allowedResearchSkills, researchGuidance } from './research-skill-context.js'

export async function assistantWorkbenchLearnedGuidance(db: DatabaseSync, input: RequestFor<'assistantWorkbenchLearnedGuidance'>,
  authorized: () => ChatService, signal: AbortSignal, call: ModelCall = callHarness) {
  const taskId = input.params.id
  const {requestId,deviceId,researchSkills} = input.body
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
    const completed = db.prepare('SELECT owner_id,task_id,research_selection FROM learned_workbench_checks WHERE request_id=?').get(requestId)
    if (!completed) return undefined
    if (completed.owner_id!==owner || completed.task_id!==taskId) fail('FORBIDDEN')
    const refs = workbenchLearnedSkillUses(db,owner,requestId)
    const skills = refs && readLearnedSkills(db,owner,refs)
    if (!refs || !skills) fail('FORBIDDEN')
    return {data: skills.length ? workbenchLearnedGuidance(skills,refs.find(ref=>ref.snapshot.wordSectionHeadersRequired)?.id) : null,
      selectedResearch: typeof completed.research_selection === 'string' ? allowedResearchSkills(JSON.parse(completed.research_selection)) : undefined}
  }
  const completedDecision = (owner:string) => {
    const existing = decision(owner)
    return !researchSkills || existing?.selectedResearch ? existing : undefined
  }
  const response = async ({data,selectedResearch}: {data:string|null;selectedResearch?:string[]}) => {
    if (!researchSkills) return {data}
    if (!selectedResearch?.length) return {data,researchGuidance:[]}
    const methods = await researchGuidance(selectedResearch,14000)
    return transaction(db,()=>{
      const {owner,shared} = session()
      if (shared) return {data:null,researchGuidance:[]}
      const current = completedDecision(owner)
      if (!current) fail('VERSION_CONFLICT')
      return {data:current.data,researchGuidance:methods}
    })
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
    if (existing && (!researchSkills || existing.selectedResearch)) return {existing}
    const runtime = personalModelRuntime(db,s.c.actor,s.config)
    if (runtime.source!=='personal' || !runtime.enabled) return {existing:{data:null}}
    const request = `${job.instructions}\n${job.acceptanceCriteria}\n${job.format}`
    const currentRequest = selectionText(job)
    const selection = learnedSelectionInput(db,owner,currentRequest,{maxTokens:20000,timeoutMs:9000,workbench:true,
      research:researchSkills ? true : undefined,library:existing ? false : undefined,lab:s.c.labId})
    if (!selection) return {existing:{data:null}}
    return {owner,version,request,currentRequest,runtime,selection,credential:{apiKey:personalModelKey(db,s.c.actor,s.config)}}
  })
  if ('existing' in prepared) return response(prepared.existing!)
  const route = { ...modelRoute(prepared.runtime), model:prepared.runtime.model, system:prepared.selection.system, prompt:prepared.selection.prompt,
    maxTokens:prepared.selection.maxTokens, timeoutMs:prepared.selection.timeoutMs }
  const verify = () => {
    const {s,owner,job,version,shared} = session()
    if (shared || owner!==prepared.owner || version!==prepared.version || `${job.instructions}\n${job.acceptanceCriteria}\n${job.format}`!==prepared.request ||
        personalModelRuntime(db,s.c.actor,s.config).fingerprint!==prepared.runtime.fingerprint) fail('VERSION_CONFLICT')
    return owner
  }
  const first = await chooseLearnedSkills(prepared.selection,route,prepared.credential,call,signal)
  const firstDecision = transaction(db,()=>completedDecision(verify()))
  if (firstDecision) return response(firstDecision)
  const needsLearnedDecision = prepared.selection.refs.length > 0
  const chosen = first.available || !needsLearnedDecision ? first : await chooseLearnedSkills(prepared.selection,route,prepared.credential,call,signal)
  const review = transaction(db,()=>{
    const owner = verify(), existing = completedDecision(owner)
    if (existing) return existing
    if (!chosen.available && needsLearnedDecision) fail('MODEL_UNAVAILABLE')
    const skills = readLearnedSkills(db,owner,chosen.refs)
    if (!skills) fail('VERSION_CONFLICT')
    const sources = [...new Set(skills.map(skill=>skill.sourceId))]
    const candidates = sources.length && chosen.deliveryScope!=='partial'
      ? workbenchLearnedSkillCandidates(db,owner,prepared.currentRequest,sources) : []
    return {candidates}
  })
  if ('data' in review) return response(review)
  const {candidates} = review
  let refs = chosen.refs
  if (candidates.length) {
    let supplements = await assessObservedWorkbenchSources(prepared.currentRequest,candidates,route,prepared.credential,call,signal)
    if (!supplements) {
      const completed = transaction(db,()=>{
        const owner = verify(), existing = completedDecision(owner)
        if (!existing && !readLearnedSkills(db,owner,[...refs,...candidates])) fail('VERSION_CONFLICT')
        return existing
      })
      if (completed) return response(completed)
      supplements = await assessObservedWorkbenchSources(prepared.currentRequest,candidates,route,prepared.credential,call,signal,true)
    }
    if (!supplements) return response(transaction(db,()=>{
      const owner = verify(), existing = completedDecision(owner)
      if (existing) return existing
      if (!readLearnedSkills(db,owner,[...refs,...candidates])) fail('VERSION_CONFLICT')
      fail('MODEL_UNAVAILABLE')
    }))
    const assessed = new Set(candidates.map(candidate=>candidate.id))
    const maxRefs = prepared.selection.maxSelections+2
    refs = [...refs.filter(ref=>!assessed.has(ref.id)).slice(0,maxRefs-supplements.length),...supplements]
  }
  const completed = transaction(db,()=>{
    const owner = verify(), existing = completedDecision(owner)
    if (existing) return existing
    if (candidates.length && !readLearnedSkills(db,owner,candidates)) fail('VERSION_CONFLICT')
    const skills = readLearnedSkills(db,owner,refs)
    if (!skills) fail('VERSION_CONFLICT')
    const inserted = db.prepare('INSERT INTO learned_workbench_checks (request_id,owner_id,task_id) VALUES (?,?,?) ON CONFLICT(request_id) DO NOTHING').run(requestId,owner,taskId)
    if (inserted.changes && refs.length) recordLearnedSkillUses(db,owner,`workbench:${requestId}`,refs,chosen.requiredWordStructure)
    if (researchSkills) db.prepare('UPDATE learned_workbench_checks SET research_selection=? WHERE request_id=? AND owner_id=? AND task_id=? AND research_selection IS NULL')
      .run(JSON.stringify(chosen.researchSkills ?? []),requestId,owner,taskId)
    return decision(owner)!
  })
  return response(completed)
}

export function consumeStandaloneLearnedSelection(db:DatabaseSync, owner:string, fingerprint:string, selectionId:string) {
  return transaction(db,()=>{
    const decision = db.prepare('DELETE FROM learned_workbench_selections WHERE id=? AND owner_id=? RETURNING *').get(selectionId,owner)
    if (!decision || Number(decision.expires_at)<=Date.now() || decision.runtime_fingerprint!==fingerprint) return undefined
    const {refs,requiredWordStructure} = JSON.parse(String(decision.decision)) as {refs:LearnedSkillRef[];requiredWordStructure?:string}
    const skills = readLearnedSkills(db,owner,refs)
    if (!skills?.length) return undefined
    return {refs,guidance:workbenchLearnedGuidance(skills,requiredWordStructure,false)}
  })
}

export async function standaloneWorkbenchLearnedGuidance(db: DatabaseSync,input: RequestFor<'standaloneWorkbenchLearnedGuidance'>,
  authorized: () => ChatService,signal: AbortSignal,call: ModelCall = callHarness) {
  const session = () => {
    signal.throwIfAborted()
    const s = authorized(), owner = s.c.actor.id
    return {s,owner,runtime:personalModelRuntime(db,s.c.actor,s.config)}
  }
  const body = input.body
  if ('selectionId' in body) {
    const {owner,runtime} = session()
    const selected = consumeStandaloneLearnedSelection(db,owner,runtime.fingerprint,body.selectionId)
    return selected ? {data:selected.guidance} : {data:null,availability:'authorization_changed' as const}
  }
  const unavailable = (availability:'no_match'|'model_unavailable'|'authorization_changed') => body.selection ? {data:null,availability} : {data:null}
  const prepared = transaction(db,()=>{
    const {s,owner,runtime} = session()
    if (runtime.source !== 'personal' || !runtime.enabled) return 'model_unavailable'
    const selection = learnedSelectionInput(db,owner,body.request,{maxTokens:20000,timeoutMs:9000,workbench:true,lab:s.c.labId})
    if (!selection) return 'no_match'
    return {owner,runtime,selection,credential:{apiKey:personalModelKey(db,s.c.actor,s.config)}}
  })
  if (typeof prepared==='string') return unavailable(prepared)
  const {selection,runtime,credential} = prepared
  const route = {...modelRoute(runtime),model:runtime.model,system:selection.system,prompt:selection.prompt,
    maxTokens:selection.maxTokens,timeoutMs:selection.timeoutMs}
  const choice = await chooseLearnedSkills(selection,route,credential,call,signal)
  return transaction(db,()=>{
    const {owner,runtime} = session()
    if (owner !== prepared.owner || runtime.fingerprint !== prepared.runtime.fingerprint) fail('VERSION_CONFLICT')
    if (!choice.available) return body.selection ? unavailable('model_unavailable') : fail('MODEL_UNAVAILABLE')
    const skills = readLearnedSkills(db,owner,choice.refs)
    if (!skills) return body.selection ? unavailable('authorization_changed') : fail('VERSION_CONFLICT')
    if (!skills.length) return unavailable('no_match')
    if (!body.selection) return {data:workbenchLearnedGuidance(skills,choice.requiredWordStructure,false)}
    const selectionId = randomUUID(), now = Date.now()
    db.prepare('DELETE FROM learned_workbench_selections WHERE expires_at<=?').run(now)
    db.prepare(`DELETE FROM learned_workbench_selections WHERE id IN (
      SELECT id FROM learned_workbench_selections WHERE owner_id=? ORDER BY expires_at DESC,id LIMIT -1 OFFSET 31
    )`).run(owner)
    db.prepare('INSERT INTO learned_workbench_selections VALUES (?,?,?,?,?)').run(selectionId,owner,now+30_000,runtime.fingerprint,
      JSON.stringify({refs:choice.refs,requiredWordStructure:choice.requiredWordStructure}))
    return {data:null,selectionId}
  })
}
