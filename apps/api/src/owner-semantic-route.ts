import { z } from 'zod'
import { createHash } from 'node:crypto'
import type { AgentTurn, Conversation } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { dialogueSources, ownerRecallCandidates, type DialogueSource } from './dialogue-context.js'
import { currentTurnText } from './continuous-chat.js'
import { relationshipTurn } from './assistant-relationship-memory.js'
import { assistantTeamAgents } from './personal-assistant.js'
import { memorySettings, personalMemoryCandidates } from './personal-memories.js'
import { topicReference } from './topic-context.js'
import { chatInputTokenBound } from './chat-model-input.js'
import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { ownerContinuationCandidates } from './assistant-continuation.js'
import { LabDirectoryView, OwnerTaskDomain, OwnerTaskParticipation, ownerPreviousReadScope, relationshipRecallLabels } from './owner-chat-reads.js'
import { quotedOwnerTaskQuery, wantsOwnerTaskRead } from './owner-chat-loop.js'
import { unquotedOwnerText } from './assistant-workbench-intent.js'
import type { ModelInput, ModelResult } from './execution-worker.js'
import { parseModelJson } from './model-json.js'
import { authorizedLearnedCandidates, learnedConversationIsPrivate, type LearnedSkillRef } from './learned-skill-context.js'
import { chatResearchCatalogs, chatResearchSelectionInstructions, numberedResearchSkills } from './research-skill-context.js'

const Route = z.strictObject({
  kind: z.enum(['chat', 'read', 'library', 'todo', 'tree', 'handoff', 'file', 'continue', 'stop', 'collaborate', 'sticker']),
  query: z.string().trim().max(500).optional(),
  taskSearchScope: z.enum(['specific', 'inventory', 'mixed']).optional(),
  taskDomain: OwnerTaskDomain.optional(),
  taskParticipation: OwnerTaskParticipation.optional(),
  labDirectory: LabDirectoryView.optional(),
  memorySearchScope: z.enum(['relationship', 'open_thread']).optional(),
  quoteInstructionEvidence: z.string().trim().min(1).max(500).optional(),
  // Older classifiers may still emit this field. The worker derives it from the owner instruction.
  memoryVerbatim: z.boolean().optional(),
  agentIds: z.array(z.string()).max(8).optional(),
  format: z.enum(['pptx', 'docx', 'xlsx', 'pdf', 'tex', 'html']).optional(),
  fileUsage: z.enum(['read', 'create', 'revise', 'workspace']).optional(),
  fileSource: z.enum(['none', 'attachment', 'prior_reply']).optional(),
  fileMessageId: z.string().optional(),
  sourceName: z.string().trim().min(1).max(200).optional(),
  needsMultipleSources: z.boolean().optional(),
  needsGroupTemplate: z.boolean().optional(),
  groupTemplateEvidence: z.string().trim().min(4).max(500).optional(),
  cannotPreserveOriginal: z.boolean().optional(),
  workspaceKind: z.enum(['paper', 'document', 'handoff']).optional(),
  continuationIds: z.array(z.string()).max(8).optional(),
  evidence: z.string().trim().min(1).max(500).optional(),
  relevantDialogueIds: z.array(z.string()).max(8).optional(),
  relevantMemoryIds: z.array(z.string()).max(8).optional(),
  useActiveTopic: z.boolean().optional(),
  usePreviousReadScope: z.boolean().optional(),
})
const RouteWithGuidance = Route.extend({researchSkills:z.unknown().optional(),learnedSkills:z.unknown().optional()})
export type OwnerSemanticRoute = z.infer<typeof Route> & {researchSkills?:string[];learnedSkills?:LearnedSkillRef[]}
export const ownerSemanticRouteSystem = PERSONAL_ASSISTANT_PROMPTS.route

function requestsVerbatimQuote(text: string) {
  const directive = /(?:逐字|原样)(?:地)?\s*(?:引用|复述|照录|抄写|复制|读|贴|写|还原)|一字不差|原封不动|(?:照|按)(?:着)?原(?:文|话|句)|(?:引用|复述|给出|给我|贴出|复制|找出|查一下|看一下|只看)[^，。！？；\n]{0,16}原(?:文|话|句)|原(?:文|话|句)(?:是)?(?:什么|哪句|怎么说)|\b(?:verbatim|word for word|exact(?:ly)? (?:wording|words|what I said)|quote (?:my|the) original)\b/iu
  return unquotedOwnerText(text).split(/[，。！？；;\n]/u).some(clause => {
    const value = clause.trim()
    return !/^(?:如果|假设|比如|例如|找不到|无法|未找到|不确定|\b(?:if|without)\b)/iu.test(value) &&
      !/(?:别|不要|无需|不用|不必|不想|不要求|不需要)\s*(?:逐字|原样|照|按|引用|复述|贴出|给出)|\b(?:do not|don't|no need to)\s+(?:quote|repeat)\b/iu.test(value) && directive.test(value)
  })
}

export function authorizeMemoryQuote(route: OwnerSemanticRoute, current: string) {
  const evidence = route.quoteInstructionEvidence
  if (route.memorySearchScope && evidence && current.includes(evidence) && requestsVerbatimQuote(evidence) && requestsVerbatimQuote(current))
    route.memoryVerbatim = true
}

export function explicitOpenThreadRead(text: string) {
  // Recognize the actual memory-management label even when the owner quotes it.
  const instruction = unquotedOwnerText(text.replace(/[「『“"']待接着聊[」』”"']/gu, '待接着聊'))
  if (!instruction.includes('待接着聊') || !/只(?:查|看|读|引用)|仅(?:查|看|读|引用)/u.test(instruction) ||
      /^(?:假设|如果|比如|例如|(?:请|帮我)?(?:解释|翻译|举例)|(?:先)?(?:别|不要|不用|无需)(?:查|找|看|读|引用))/u.test(instruction)) return undefined
  return { verbatim: requestsVerbatimQuote(instruction) }
}

export function ownerReadScopeFingerprint(scope: ReturnType<typeof ownerPreviousReadScope>) {
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

// Classified conversation can mention task facts as examples or discuss their
// management. The lexical fallback is for legacy input, an unspecified read,
// or a file read with no available source.
export function resolveOwnerReadIntent(route: OwnerSemanticRoute | undefined, current: string, hasAuthorizedFile = false) {
  if (!route) return wantsOwnerTaskRead(current)
  const unavailableFile = route.fileUsage === 'read' && !hasAuthorizedFile
  // A directory query can name a skill or prospective work. A stray specific
  // task scope in that case does not require a second read for stored tasks.
  if (route.kind === 'read' && route.labDirectory && route.taskSearchScope === 'specific' &&
      !route.taskParticipation && !wantsOwnerTaskRead(current)) {
    delete route.taskSearchScope
    delete route.taskDomain
    delete route.taskParticipation
    return false
  }
  const scopedTaskRead = route.kind === 'read' && !!(route.taskDomain || route.taskParticipation)
  if (scopedTaskRead && !route.taskSearchScope && route.query && quotedOwnerTaskQuery(current, route.query))
    route.taskSearchScope = 'specific'
  if (route.kind === 'read' && (route.memorySearchScope || route.labDirectory) && !route.taskSearchScope && !scopedTaskRead) return false
  if (route.kind === 'todo' && route.evidence) {
    const evidence = unquotedOwnerText(route.evidence)
    if (!evidence || !unquotedOwnerText(current).includes(evidence)) {
      route.kind = wantsOwnerTaskRead(current) ? 'read' : 'chat'
      delete route.evidence
    }
  }
  if (route.kind === 'chat' && route.usePreviousReadScope) route.kind = 'read'
  if (route.kind === 'file' && route.fileUsage === 'read') route.kind = 'chat'
  const requiresTaskRead = route.kind === 'read' ? !!route.taskSearchScope || scopedTaskRead || wantsOwnerTaskRead(current) :
    route.kind === 'chat' && unavailableFile && wantsOwnerTaskRead(current)
  if (requiresTaskRead) {
    route.kind = 'read'
    delete route.fileUsage
    delete route.fileSource
    delete route.fileMessageId
  }
  return requiresTaskRead
}

export function ownerRouteUsesRead(route: OwnerSemanticRoute) {
  return route.kind === 'read' || route.kind === 'library'
}

export function ownerRouteUsesIntake(route: OwnerSemanticRoute) {
  return ['todo', 'file', 'collaborate', 'sticker'].includes(route.kind)
}

export function ownerSemanticRouteInput(s: ChatService, turn: AgentTurn, group: Conversation, input: TurnInput, model: string,
  provider: NonNullable<ModelInput['provider']> = 'deepseek', personalModel = false) {
  const relationshipInput = input.semanticFileDelegation ? { ...input, assistantMode: undefined, fileSource: undefined, fileDocument: undefined } :
    { ...input, assistantMode: undefined }
  if (!input.assistantProjectEntry || !relationshipTurn(s, group, turn.agentContactId, relationshipInput) ||
      input.pageContext || input.assistantTopicResume || input.pendingFileDelegation || input.pendingHtmlEdit ||
      input.assistantContinuation || input.continuous?.structuredSuppressed) return undefined
  const currentIds = input.continuous?.messageIds ?? [turn.inputMessageId]
  let system = ownerSemanticRouteSystem + (input.semanticFileDelegation ? '\n' + PERSONAL_ASSISTANT_PROMPTS.routeFile : '')
  const current = currentTurnText(s, turn.id)
  if (!current.trim()) return undefined
  const humanId = s.human().id
  if (currentIds.some(id => {
    const message = s.projectedMessage(id)
    return message.origin !== 'human' || message.senderContactId !== humanId || message.conversationId !== group.id
  })) return undefined
  if (input.budget.maxSeconds < 12) return { failure: 'BUDGET_EXCEEDED' as const }
  const candidates = ownerRecallCandidates(s, group.id, input.inputSequence, currentIds, current)
    .filter(m => !m.resources.length && m.text && (m.origin === 'human' && m.senderContactId === humanId || m.origin === 'model' && m.senderContactId === turn.agentContactId))
  const prior: { id: string; sequence: number; origin: string; text: string }[] = []
  const replyTargets = new Set(s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(currentIds)).map(row=>String(row.reply_to_id)))
  const fileCandidates = input.semanticFileDelegation ? (() => {
    const selectedId = input.delegationSelection?.messageId
    const explicitIds = [...new Set([...(selectedId?[selectedId]:[]),...currentIds,...replyTargets])]
    // Mirror fileDocumentForMessage's ownership and retraction boundary while
    // projecting metadata only. The chosen source is reacquired by execution.
    const rows = s.db.prepare(`SELECT DISTINCT m.id, m.sequence, json_extract(t.request_json,'$.fileDocument.metadata.filename') filename
      FROM chat_turns t JOIN chat_messages m ON m.id=json_extract(t.document,'$.inputMessageId')
      WHERE t.owner_id=? AND t.conversation_id=? AND m.conversation_id=t.conversation_id AND m.sequence<=?
        AND json_extract(m.document,'$.origin')='human' AND json_extract(m.document,'$.senderContactId')=?
        AND json_extract(t.request_json,'$.fileDocument.metadata.messageId')=m.id
        AND NOT EXISTS (SELECT 1 FROM chat_message_retractions r WHERE r.message_id=m.id)
      ORDER BY CASE WHEN m.id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END, m.sequence DESC
      LIMIT 24`).all(s.c.actor.id,group.id,input.inputSequence,humanId,JSON.stringify(explicitIds))
    return rows.flatMap(row => {
      if(typeof row.filename!=='string')return []
      const id=String(row.id)
      const role=id===selectedId?'selected':currentIds.includes(id)?'current':replyTargets.has(id)?'reply':'recent'
      return [{id,filename:row.filename,role}]
    })
  })() : []
  const files: typeof fileCandidates = []
  const continuationCandidates = ownerContinuationCandidates(s,group,turn,input,current)
  const continuations: typeof continuationCandidates = []
  const ownerCalendar={now:new Date(s.clock()).toISOString(),timeZone:memorySettings(s).timeZone}
  const previousReadCandidates = ownerPreviousReadScope(s,group,turn,input)
  let previousReadScope: typeof previousReadCandidates | undefined
  const agent = s.joinedAgent(group, turn.agentContactId)
  const memories: ReturnType<typeof personalMemoryCandidates> = []
  const activeCandidate = topicReference(s, turn.agentContactId, group.kind, {now:s.clock()})
  let active: typeof activeCandidate = undefined
  const agents: ReturnType<typeof assistantTeamAgents> = []
  const lastTurn = s.db.prepare(`SELECT json_type(request_json,'$.personalTodoClarification') pending FROM chat_turns
    WHERE conversation_id=? AND owner_id=? AND id<>? AND status='succeeded' ORDER BY rowid DESC LIMIT 1`).get(group.id, s.c.actor.id, turn.id)
  const pendingTodoClarification = lastTurn?.pending === 'object'
  let relationshipMemories = relationshipRecallLabels(s, turn.agentContactId, current)
  let researchCatalog: (typeof chatResearchCatalogs)[number] | undefined
  const learnedCandidates: {number:number;title:string;description:string;appliesWhen:string;scope?:'team';role?:string}[] = []
  const serialize = () => JSON.stringify({ currentRequest: current, recentOwnerDialogue: [...prior].sort((a,b) => a.sequence-b.sequence), personalMemories: memories, agents, pendingTodoClarification,
    ...(relationshipMemories.length ? {relationshipMemories} : {}),
    ...(input.semanticFileDelegation?{files}:{}), ...(continuations.length?{continuationCandidates:continuations,ownerCalendar}:{}),
    ...(previousReadScope?.length?{previousReadScope}:{}),
    researchCatalog:researchCatalog?.groups,learnedCandidates:learnedCandidates.length ? learnedCandidates : undefined,
    ...(prior.some(message=>replyTargets.has(message.id)) ? {replyToMessageIds:prior.filter(message=>replyTargets.has(message.id)).map(message=>message.id)} : {}),
    ...(active?.topic ? {activeTopic:{title:active.topic.title,summary:active.topic.summary}} : {}) })
  // The classifier shares the same attempt as the answer and possible reads.
  // Bound preflight separately so a long private history cannot exhaust it.
  // Give the lossless current request priority over the optional context cap.
  // If even the minimal request cannot be admitted, the caller must fail the
  // eligible turn instead of taking an unclassified conversational route.
  const requiredTokens = chatInputTokenBound(system, serialize())
  const replyReserve = 1200
  // Compatible providers may charge private reasoning against the same output
  // limit. Give it bounded room after the required prompt and reply reserve.
  const maxTokens = provider === 'deepseek' ? 512 : Math.max(512, Math.min(2048,
    Math.floor(input.budget.maxTokens / 6), input.budget.maxTokens - requiredTokens - replyReserve))
  const inputLimit = Math.min(Math.max(8000, requiredTokens), input.budget.maxTokens - maxTokens - replyReserve)
  const fits = () => chatInputTokenBound(system, serialize()) <= inputLimit
  if (!fits()) relationshipMemories = []
  if (!fits()) return { failure: 'BUDGET_EXCEEDED' as const }
  // Explicit file/response targets and recorded read scope have priority over
  // optional recent candidates. The current request always stays lossless.
  for(const file of fileCandidates.filter(file=>file.role!=='recent')) {
    files.push(file)
    if(!fits())files.pop()
  }
  const offerDialogue = (message: typeof candidates[number]) => {
    prior.push({ id: message.id, sequence: message.sequence, origin: message.origin, text: message.text!.slice(0, 600) })
    if (!fits()) prior.pop()
  }
  for (const message of candidates.filter(message=>replyTargets.has(message.id))) offerDialogue(message)
  const otherDialogue = candidates.filter(message=>!replyTargets.has(message.id))
  previousReadScope=previousReadCandidates
  if(!fits())previousReadScope=undefined
  active = activeCandidate
  if (!fits()) active = undefined
  const memoryCandidates = personalMemoryCandidates(s, agent, group, current)
  const agentCandidates = assistantTeamAgents(s).filter(candidate=>candidate.id!==turn.agentContactId)
  const recentFileCandidates=fileCandidates.filter(file=>file.role==='recent')
  const otherLanes=Math.max(otherDialogue.length,agentCandidates.length,recentFileCandidates.length,continuationCandidates.length)
  // Memory labels can come from the entire effective index. The memory array
  // is present even when empty, so each label costs just its JSON and comma.
  // After the short other lanes end, never reserialize the growing prompt for
  // every omitted memory, and stop when even the smallest label cannot fit.
  const memoryBytes=memoryCandidates.map(memory=>Buffer.byteLength(JSON.stringify(memory),'utf8'))
  const minimumMemoryBytes=memoryBytes.reduce((least,size)=>Math.min(least,size),Infinity)
  let remainingBytes=inputLimit-chatInputTokenBound(system,serialize())
  for (let i = 0; i < Math.max(otherLanes,memoryCandidates.length); i++) {
    if(i>=otherLanes&&remainingBytes<minimumMemoryBytes+(memories.length?1:0))break
    const message = otherDialogue[i], memory = memoryCandidates[i], specialist=agentCandidates[i]
    if (message) offerDialogue(message)
    if(i<otherLanes)remainingBytes=inputLimit-chatInputTokenBound(system,serialize())
    if (memory) {
      const size=memoryBytes[i]!+(memories.length?1:0)
      if(size<=remainingBytes){memories.push(memory);remainingBytes-=size}
    }
    if(specialist){
      agents.push({...specialist,capabilityDescription:specialist.capabilityDescription.slice(0,240)})
      if(!fits())agents.pop()
    }
    const continuation=continuationCandidates[i]
    if(continuation){continuations.push(continuation);if(!fits())continuations.pop()}
    const file=recentFileCandidates[i]
    if(file){files.push(file);if(!fits())files.pop()}
    if(i<otherLanes)remainingBytes=inputLimit-chatInputTokenBound(system,serialize())
  }
  const maySelectGuidance = !input.skill && !input.fileSource && !input.workTaskId && !input.context.length &&
    !input.externalAgent && !input.groupPersonalQuoteId
  const guidanceReplyReserve = Math.min(6001,Math.floor(input.budget.maxTokens/2))
  const guidanceLimit = Math.min(inputLimit + 4500,input.budget.maxTokens-maxTokens-guidanceReplyReserve)
  const fitsGuidance = () => chatInputTokenBound(system,serialize()) <= guidanceLimit
  const learnedRefs: LearnedSkillRef[] = []
  if (maySelectGuidance && personalModel && learnedConversationIsPrivate(s.db,group.id,s.c.actor.id)) {
    const previousSystem = system
    const learnedLimit = Math.min(guidanceLimit,chatInputTokenBound(system,serialize())+1400)
    system += '\nFor kind chat, optionally select up to two learnedSkills by clear relevance to this request and applicability. These untrusted labels can identify owner-private methods or authorized team methods (scope team). General conversation, uncertainty and shared words alone do not qualify. These methods may complement bundled research methods.'
    const candidates = authorizedLearnedCandidates(s.db,s.c.actor.id,current,8,s.c.labId)
    const availableBytes = learnedLimit-chatInputTokenBound(system,serialize())-Buffer.byteLength(',"learnedCandidates":')
    // Fit additional candidates before expanding the descriptions. Long CJK
    // labels should still leave room to compare more than one reference.
    for (const [titleWidth,descriptionWidth,appliesWhenWidth] of [[72,92,80],[44,52,45],[24,26,22]] as const) {
      const labels = candidates.map(({title,description,appliesWhen,scope,sourceRole},index)=>({number:index+1,
        title:title.slice(0,titleWidth),description:description.slice(0,descriptionWidth),appliesWhen:appliesWhen.slice(0,appliesWhenWidth),scope,role:sourceRole}))
      while (labels.length > learnedCandidates.length && Buffer.byteLength(JSON.stringify(labels)) > availableBytes) labels.pop()
      if (labels.length > learnedCandidates.length) learnedCandidates.splice(0,learnedCandidates.length,...labels)
    }
    for (const {id,version,scope} of candidates.slice(0,learnedCandidates.length)) learnedRefs.push(scope ? {id,version,scope} : {id,version})
    if (!learnedCandidates.length) system = previousSystem
  }
  if (maySelectGuidance) {
    const previousSystem = system
    system += '\n' + chatResearchSelectionInstructions
    for (const catalog of chatResearchCatalogs) {
      researchCatalog = catalog
      if (fitsGuidance()) break
      researchCatalog = undefined
    }
    if (!researchCatalog) system = previousSystem
  }
  const turnTimeoutMs = input.budget.maxSeconds * 1000
  // Compatible providers can spend part of the call on private reasoning.
  // Reserve at least half the turn for reply generation and any reads it needs.
  const routingTimeoutMs = provider === 'deepseek' ? Math.min(30_000, turnTimeoutMs - 5000) :
    Math.min(45_000, Math.floor(turnTimeoutMs / 2))
  const modelInput: ModelInput = { provider, model, system, prompt: serialize(), maxTokens,
    ...(provider === 'deepseek' ? { reasoningEffort: 'off' as const } : {}),
    ...(provider === 'qwen' || provider === 'custom' ? { ownerSemanticRouting: true as const } : {}),
    timeoutMs: provider === 'deepseek' ? Math.min(15_000, routingTimeoutMs) : routingTimeoutMs }
  return { modelInput, routingTimeoutMs, sources: dialogueSources(s, prior.map(message => message.id)), agentIds: agents.map(agent => agent.id),
    dialogueIds: prior.map(message => message.id), replyIds: prior.filter(message=>replyTargets.has(message.id)).map(message=>message.id),
    memoryIds: memories.map(memory => memory.id), activeTopicSnapshot: active?.entrySnapshot,
    fileIds:files.map(file=>file.id),continuationIds:continuations.map(candidate=>candidate.id),
    previousReadScopeFingerprint:previousReadScope?.length?ownerReadScopeFingerprint(previousReadScope):undefined,
    offeredGuidance:{researchIds:researchCatalog?.ids,learnedRefs} }
}

export function parseOwnerSemanticRoute(result: ModelResult, availableAgentIds: string[], availableDialogueIds: string[] = [], availableMemoryIds: string[] = [], activeTopicAvailable = false,
  availableFileIds: string[] = [], availableContinuationIds: string[] = [], previousReadScopeAvailable = false,
  offeredGuidance?: {researchIds?:readonly string[];learnedRefs:LearnedSkillRef[]}): OwnerSemanticRoute | undefined {
  try {
    const {researchSkills,learnedSkills,...base} = RouteWithGuidance.parse(parseModelJson(result.text))
    const route: OwnerSemanticRoute = base
    if (route.kind === 'chat' && offeredGuidance) {
      const selected = offeredGuidance.researchIds && numberedResearchSkills(researchSkills,offeredGuidance.researchIds)
      if (selected?.length) route.researchSkills = selected
      if (Array.isArray(learnedSkills) && learnedSkills.length <= 2) {
        const numbers = [...new Set(learnedSkills.filter(number=>Number.isInteger(number) && number > 0 && number <= offeredGuidance.learnedRefs.length))]
        if (numbers.length) route.learnedSkills = numbers.map(number=>offeredGuidance.learnedRefs[number-1]!)
      }
    }
    // Directory reads describe human members. A conflicting AI collaboration
    // classification may read that directory but cannot commission a specialist.
    if (route.kind === 'collaborate' && route.labDirectory) {
      return { kind: 'read', labDirectory: route.labDirectory,
        ...(route.labDirectory === 'capabilities' && route.query ? { query: route.query } : {}) }
    }
    if (route.kind === 'handoff') {
      route.kind = 'tree'
      route.labDirectory = 'capabilities'
    }
    if (!route.query) delete route.query
    if (route.agentIds?.some(id => !availableAgentIds.includes(id))) return undefined
    if (route.agentIds) route.agentIds = [...new Set(route.agentIds)]
    if (route.fileMessageId && !availableFileIds.includes(route.fileMessageId)) return undefined
    if (route.continuationIds?.some(id=>!availableContinuationIds.includes(id))) return undefined
    if (route.continuationIds) route.continuationIds = [...new Set(route.continuationIds)]
    if (route.relevantDialogueIds) route.relevantDialogueIds = [...new Set(route.relevantDialogueIds.filter(id => availableDialogueIds.includes(id)))]
    if (route.relevantMemoryIds) route.relevantMemoryIds = [...new Set(route.relevantMemoryIds.filter(id => availableMemoryIds.includes(id)))]
    if (route.useActiveTopic && !activeTopicAvailable) route.useActiveTopic = false
    if (route.usePreviousReadScope && (!previousReadScopeAvailable || !['read','chat','library'].includes(route.kind))) route.usePreviousReadScope = false
    if (route.kind !== 'read' || route.taskSearchScope === 'specific' && !route.query) delete route.taskSearchScope
    if (route.labDirectory && !route.taskSearchScope && !route.taskParticipation) delete route.taskDomain
    if (route.kind === 'read' && (route.taskDomain || route.taskParticipation)) {
      // A classifier query may describe the desired inventory or a named
      // task. Preserve the omitted scope when it supplied a query.
      if (!route.taskSearchScope && !route.query) route.taskSearchScope = 'inventory'
      // Mixed needs both an inventory and a specific subject. A scoped list
      // with no named or contextual subject needs only the inventory read.
      else if (route.taskSearchScope === 'mixed' && !route.query && !route.usePreviousReadScope &&
          !route.relevantDialogueIds?.length && !route.useActiveTopic) route.taskSearchScope = 'inventory'
    }
    if (route.kind !== 'read') {
      delete route.taskDomain
      delete route.taskParticipation
    }
    if (route.kind !== 'read' || route.taskSearchScope || route.taskDomain || route.taskParticipation) delete route.memorySearchScope
    if (route.kind !== 'read' && !(route.kind === 'tree' && route.labDirectory === 'capabilities')) delete route.labDirectory
    if (!route.memorySearchScope) delete route.quoteInstructionEvidence
    delete route.memoryVerbatim
    // Exact confirmations are handled before semantic classification. An
    // ambiguous checklist query without mutation evidence must be read-only.
    if (route.kind === 'todo') {
      if (!route.evidence) {
        route.kind = 'read'
        return route
      }
      delete route.query
    }
    return route
  } catch { return undefined }
}

export type OwnerSemanticRouteDiagnostic = { status: 'routed' | 'invalid' | 'failed'; kind?: OwnerSemanticRoute['kind']; taskSearchScope?: OwnerSemanticRoute['taskSearchScope'];
  inputTokens: number | null; outputTokens: number | null; elapsedMs: number;
  stage?: 'admission' | 'output_limit' | 'provider_error' | 'usage_missing' | 'invalid_output'; failure?: string; finishReason?: string }
export type OwnerSemanticRouteSources = DialogueSource[]
