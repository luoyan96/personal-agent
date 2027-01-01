import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { randomUUID } from 'node:crypto'
import { assistantExecutionAwaitingApproval, assistantRiskApprovalReply, assistantWorkbenchImpact } from './assistant-workbench-authority.js'
import type { AgentTurn, ChatMessage, WorkbenchJob } from '@research-agent-platform/contracts'
import { z } from 'zod'
import { workbenchHtmlEditMaxBytes } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { assistantChatOriginal, assistantEditChatUploads, assistantEditNamesFile, isRecentAssistantChatMessage, readAssistantChatOriginal } from './assistant-chat-originals.js'
import { assistantDeliveredOriginal, assistantWorkspaceResultNotice, assistantWorkspaceTextCurrent, precedingOwnerMessage, reviewedChatUpload, type AssistantWorkspaceSetup } from './assistant-workspace-setup.js'
import { assistantHtmlEditCancelled, assistantHtmlEditSelection, assistantWorkspaceNamesLibraryOriginal, assistantWorkspaceOriginalName,
  delegationFormatName, delegationOutputFilename, delegationPdfPages, personalFileDelegationRequest, workbenchRequestedMaterials,
  workbenchRequiresGroupTemplate } from './assistant-workbench-intent.js'
import { pageNumbersFromQuestion } from './agent-files.js'
import { planningModelRuntime } from './planning-model.js'
import { ResearchLibraryService } from './research-library.js'
import { createActiveAssistantWork } from './workspace.js'
import { ApiError } from './errors.js'
import type { OwnerSemanticRoute } from './owner-semantic-route.js'

export const FileDelegationProposal = z.strictObject({
  kind: z.literal('file_delegation'),
  evidence: z.string().trim().min(4).max(8000),
  format: z.enum(['docx', 'pptx', 'xlsx', 'pdf', 'tex', 'html']).nullable(),
  source: z.enum(['none', 'attachment', 'prior_reply']),
})

export const fileDelegationSystem = PERSONAL_ASSISTANT_PROMPTS.file

type DelegationInput = {
  attached?: { filename: string; withoutText: boolean }
  selectedFile?: string
  selectedPages?: number[]
  replyTo?: string
  replyUnavailable?: boolean
  proposal?: z.infer<typeof FileDelegationProposal>
  confirmProposal?: boolean
  pendingOnly?: boolean
  semanticIntent?: OwnerSemanticRoute
  semanticAuthorityMessageIds?: string[]
}
type PriorFile = NonNullable<ReturnType<typeof assistantDeliveredOriginal>>

function recentDialogueTarget(s: ChatService, message: ChatMessage, agentId: string, owner?: ChatMessage) {
  if (!owner || !isRecentAssistantChatMessage(message, owner)) return undefined
  const turn = owner.turnId && s.db.prepare(`SELECT document FROM chat_turns WHERE id=? AND owner_id=? AND conversation_id=?
    AND status='succeeded' AND json_extract(document,'$.agentContactId')=?`).get(owner.turnId, s.c.actor.id, message.conversationId, agentId)
  const replyId: unknown = turn && JSON.parse(String(turn.document)).outputMessageId
  if (typeof replyId === 'string') {
    const reply = s.projectedMessage(replyId)
    if (reply.sequence < message.sequence && reply.origin === 'model') return reply
  }
  return owner
}

function priorDelegation(s: ChatService, message: ChatMessage, agentId: string, targets: (ChatMessage | undefined)[]) {
  for (const target of targets) {
    if (!target?.turnId || isMessageRetracted(s, target.id)) continue
    const row = s.db.prepare(`SELECT id, request_json FROM chat_turns WHERE id=? AND owner_id=? AND conversation_id=?
      AND status='succeeded' AND json_extract(document,'$.agentContactId')=?
      AND (json_extract(document,'$.inputMessageId')=? OR json_extract(document,'$.outputMessageId')=?)`)
      .get(target.turnId, s.c.actor.id, message.conversationId, agentId, target.id, target.id)
    if (!row) continue
    const pending = (JSON.parse(String(row.request_json)) as TurnInput).pendingFileDelegation
    if (!pending || isMessageRetracted(s, pending.sourceMessageId) || pending.semanticAuthorityMessageIds?.some(id=>isMessageRetracted(s,id))) continue
    const source = s.projectedMessage(pending.sourceMessageId)
    if (source.conversationId === message.conversationId && source.senderContactId === message.senderContactId && source.origin === 'human') {
      return { id: row.id!, source, ...pending }
    }
  }
  return undefined
}

function latestDelivery(s: ChatService, message: ChatMessage, agentId: string, named?: string) {
  const candidates = s.db.prepare(`SELECT m.id FROM chat_messages m WHERE m.conversation_id=? AND m.sequence<?
    AND json_extract(m.document,'$.origin')='service' AND json_extract(m.document,'$.senderContactId')=?
    AND EXISTS(SELECT 1 FROM idempotency_results i WHERE i.actor_id=? AND i.command='submitPersonalWorkResult'
      AND json_extract(i.response_json,'$.data.result.messageId')=m.id) ORDER BY m.sequence DESC LIMIT 20`)
    .iterate(message.conversationId, message.sequence, agentId, s.c.actor.id)
  const matches: PriorFile[] = []
  for (const row of candidates) {
    const file = assistantDeliveredOriginal(s, message.conversationId, String(row.id), agentId)
    if (!file) { if (!named) break; continue }
    if (named && !assistantEditNamesFile(named, file.filename)) continue
    matches.push(file)
    if (!named || matches.length > 1) break
  }
  return matches
}

function allowableInputFormat(filename: string) {
  return delegationFormatName(filename.split('.').at(-1) ?? '')
}

function fileTaskTitle(instruction: string, format: WorkbenchJob['format'], output?: string, original?: string) {
  if (output) return output.slice(0, 72)
  const clauses = instruction.split(/[，,。！!？?；;\n]/u).map(clause =>
    clause.replace(/^(?:(?:请|麻烦(?:你)?|帮我|替我|给我|能不能|可以)\s*)+/u, '').trim())
  for (const clause of clauses) {
    const request = clause.match(/^(?:(?:根据|参考|依据|基于)[^\n]{1,36}?)?(撰写|起草|编写|改写(?:成)?|写(?:成)?)\s*(?:一份|一篇|一个|一封)?\s*(.+)$/u)
    if (!request || /^(?:[“「《".]|好后?|完后?|后|Word\b|(?:文件|文档)$)/iu.test(request[2]!)) continue
    const subject = request[2]!.split(/(?:并|然后|之后|写好后|完成后)(?=.{0,25}(?:交回|发给我|发回|导出|保存|交付|Word|PPT|Excel|PDF|TeX))/iu, 1)[0]!.trim()
    if (subject) return `${request[1] === '写' || request[1] === '写成' ? '撰写' : request[1]}${subject}`.slice(0, 72)
  }
  const summary = clauses.find(clause => clause && clause !== original &&
    !/^(?:根据|依据|参考|基于|写好|写完|完成后|不要|不得|勿|仅限)/u.test(clause))
  return summary?.slice(0, 72) || `制作 ${format === 'docx' ? 'Word' : format.toUpperCase()} 文件`
}

export function assistantFileDelegationChat(s: ChatService, message: ChatMessage, agentId: string,
  input: DelegationInput, startTurn: () => AgentTurn) {
  const current = message.text ?? ''
  const currentReply = input.replyTo ? s.projectedMessage(input.replyTo) : undefined
  const preceding = !input.replyUnavailable ? precedingOwnerMessage(s, message) : undefined
  const recent = preceding && isRecentAssistantChatMessage(message, preceding) ? preceding : undefined
  const pending = priorDelegation(s, message, agentId, [currentReply, recent])
  const answeredFormat = delegationFormatName(current.replace(/^(?:(?:那)?就|请)?\s*(?:用|做成|导出为|换成|设为)?\s*/u, ''))
  const fileAnswer = assistantWorkspaceOriginalName(current)
  const currentSyntax = personalFileDelegationRequest(current)
  const choice = pending && (answeredFormat || !pending.awaitingConfirmation && (fileAnswer || !currentSyntax &&
    (input.attached?.withoutText || input.selectedFile || currentReply?.files?.length || assistantHtmlEditSelection(current))))
  const isClarificationReply = currentReply?.turnId === pending?.id
  const reply = choice && (!currentReply || isClarificationReply) && pending?.replyTo ? s.projectedMessage(pending.replyTo) : currentReply
  const cancels = pending && (assistantHtmlEditCancelled(current) || /^(?:(?:先|暂时)\s*)?(?:算了|取消|不用做了|不做了)[。！!]*$/u.test(current.trim()))
  if (input.pendingOnly && !choice && !cancels) return undefined
  const requestMessage = choice && pending ? pending.source : message
  const semanticAuthorityMessageIds=choice?pending?.semanticAuthorityMessageIds:input.semanticAuthorityMessageIds
  const originalText = semanticAuthorityMessageIds?.map(id=>s.projectedMessage(id).text??'').join('\n') ?? requestMessage.text ?? ''
  const semanticIntent = choice ? pending?.semanticIntent : input.semanticIntent
  const syntax = semanticIntent ? undefined : choice ? personalFileDelegationRequest(originalText) : currentSyntax
  const proposal = semanticIntent ? {kind:'file_delegation' as const,evidence:semanticIntent.evidence ?? originalText,
    format:semanticIntent.format ?? null,source:semanticIntent.fileSource ?? 'none'} : choice ? pending?.proposal : input.proposal
  if (!syntax && !proposal && !cancels) return undefined
  let turn: AgentTurn | undefined
  const begin = () => turn ??= startTurn()
  const clear = () => {
    if (pending) s.db.prepare("UPDATE chat_turns SET request_json=json_remove(request_json,'$.pendingFileDelegation') WHERE id=?").run(pending.id)
  }
  const say = (response: string) => ({ turn: begin(), taskId: undefined, response })
  if (cancels) { clear(); return say('好，这次先不做。') }
  const ask = (response: string, awaitingFilename?: true, awaitingConfirmation?: true) => {
    clear()
    const answer = say(response)
    const retainedSelection = input.attached ? message.id : input.selectedFile ?? (reply?.files?.length ? reply.id : pending?.selectedFile)
    const targetId = isClarificationReply ? pending?.replyTo : input.replyTo
    const state = { sourceMessageId: requestMessage.id, ...(proposal ? { proposal } : {}), ...(semanticIntent ? {semanticIntent,semanticAuthorityMessageIds} : {}), ...(awaitingFilename ? { awaitingFilename } : {}), ...(awaitingConfirmation ? { awaitingConfirmation } : {}),
      ...(targetId ? { replyTo: targetId } : {}),
      ...(retainedSelection ? { selectedFile: retainedSelection } : {}) }
    s.db.prepare("UPDATE chat_turns SET request_json=json_set(request_json,'$.pendingFileDelegation',json(?)) WHERE id=?")
      .run(JSON.stringify(state), answer.turn.id)
    return answer
  }
  if (syntax?.unsupportedOutput) return say('我目前能交回 Word、PPT、Excel、PDF 和 TeX，也能修改已有的 HTML。你需要其中一种吗？')
  const material = semanticIntent ? {groupTemplate:workbenchRequiresGroupTemplate(originalText, semanticIntent),
    selectedFiles: semanticIntent.needsMultipleSources ? 'multiple' : semanticIntent.sourceName ? 'one' : undefined,
    namedFiles: semanticIntent.sourceName ? [semanticIntent.sourceName] : undefined,includesInputPath:false} : syntax?.material ?? workbenchRequestedMaterials(originalText)
  if (material?.groupTemplate) return say('我需要你先从团队资料里选择有权使用的模板，再继续处理。')
  if (material?.includesInputPath || /(?:[a-z]:[\\/]|\\\\)[^\s]/iu.test(originalText)) return say('我无法从聊天读取电脑路径里的文件。请把有权使用的原件发到这里。')
  if (material?.selectedFiles === 'multiple') return say('私聊目前一次只能带入一份原件。这次请求需要多份，我先等你决定要用哪些资料。')
  if (input.confirmProposal && !choice) {
    const proposedFormat = proposal?.format
    return ask(proposedFormat
      ? `你希望我实际制作或修改文件，并交回 ${proposedFormat.toUpperCase()} 成品吗？请回复“${proposedFormat.toUpperCase()}”确认。`
      : '你希望我实际制作或修改文件吗？请回复要交回的文件格式（Word、PPT、Excel、PDF 或 TeX）。', undefined, true)
  }

  const edit = semanticIntent?.fileUsage === 'revise' ? {target:'file' as const} : syntax?.edit
  let format: WorkbenchJob['format'] | null | undefined = choice && answeredFormat ? answeredFormat : syntax?.format !== undefined ? syntax.format : proposal?.format
  const explicitSelection = input.attached ? message.id : input.selectedFile ?? (reply?.files?.length ? reply.id : undefined)
  if(semanticIntent && semanticIntent.fileSource==='attachment' && !explicitSelection && !pending?.selectedFile && !semanticIntent.sourceName)
    return ask('这次要用哪份文件？请把可读的原件发来，或直接引用那份文件。')
  if(semanticIntent && semanticIntent.fileSource==='prior_reply' && !reply && !explicitSelection && !pending?.selectedFile)
    return ask('你指的是哪一条回复或哪版成果？请直接引用它。')
  const priorSelection = choice ? pending?.selectedFile : undefined
  const review = !input.replyUnavailable && !explicitSelection && !syntax?.namedSource &&
    (edit || syntax?.needsInput || proposal?.source === 'attachment') ? reviewedChatUpload(s, message, agentId, reply ?? recent) : undefined
  const directId = explicitSelection ?? priorSelection ?? review?.messageId
  const namesLibrary = !!fileAnswer && assistantWorkspaceNamesLibraryOriginal(current) || /资料库(?:里|中)?的/u.test(originalText)
  const named = choice && fileAnswer && !pending?.awaitingFilename ? fileAnswer : syntax?.namedSource ?? material?.namedFiles?.[0]
  const usesPrior = !!(syntax?.prior || proposal?.source === 'prior_reply')
  const canUseAdjacent = !!(edit || syntax?.needsInput || proposal?.source === 'attachment')
  const uploads = directId || namesLibrary || input.replyUnavailable || reply && !named ? [] :
    named || canUseAdjacent && !usesPrior ? assistantEditChatUploads(s, message, named) : []
  const nameMatches = (name: string) => !named || assistantEditNamesFile(named, name)
  const currentContext = (usesPrior && syntax?.priorText || syntax?.followonFormat) && !reply ? recentDialogueTarget(s, message, agentId, recent) : undefined
  const deliveryChoices = directId || namesLibrary || input.replyUnavailable || currentContext ? [] : reply
    ? [assistantDeliveredOriginal(s, message.conversationId, reply.id, agentId)].filter((item): item is PriorFile => !!item && nameMatches(item.filename))
    : !uploads.length && (usesPrior || named) ? latestDelivery(s, message, agentId, named) : []
  const editHasFile = !!(input.attached || directId || uploads.length || deliveryChoices.length || named || edit && edit.target !== 'unspecified' || syntax?.unsupportedInput)
  if (!format && format !== null && edit && !editHasFile && !proposal) return undefined

  // A current upload can only be looked up after its chat turn has indexed it.
  if (input.attached) begin()
  const currentOriginal = directId && assistantChatOriginal(s, message.conversationId, directId)?.metadata
  const unavailableOriginal = '我没有拿到这份文件的可读原件。请发来可读的 Word（.docx）、PDF、文本或 HTML，或者引用我之前交回的文件。'
  if (directId && !currentOriginal) return ask(unavailableOriginal)
  const choices = directId || namesLibrary ? [] : uploads.flatMap(upload => {
    const original = assistantChatOriginal(s, message.conversationId, upload.messageId)?.metadata
    return original ? [original] : []
  })
  const chatOriginal = currentOriginal && nameMatches(currentOriginal.filename) ? currentOriginal
    : !directId && uploads.length === 1 ? choices[0] : undefined
  const selectedPrior = deliveryChoices.length === 1 ? deliveryChoices[0] : undefined
  const exactLibraryName = fileAnswer ?? (material?.namedFiles?.length === 1 ? material.namedFiles[0] : undefined)
  const library = namesLibrary && exactLibraryName ? new ResearchLibraryService(s.db, s.c.actor, s.config.blobRoot) : undefined
  const libraryGrant = library && exactLibraryName ? library.namedAgentOriginal(agentId, exactLibraryName) : undefined
  const libraryOriginal = libraryGrant && library?.pageSource(libraryGrant.id, libraryGrant.version).metadata
  const filename = chatOriginal?.filename ?? selectedPrior?.filename ?? libraryOriginal?.filename
  const sourceFormat = filename ? allowableInputFormat(filename) : undefined
  if (!format && edit && !syntax?.competingFormats) format = sourceFormat ?? (edit.target === 'html' ? 'html' : undefined)
  if (!assistantWorkbenchImpact(originalText).overwrite && (semanticIntent?.cannotPreserveOriginal || syntax?.preserveOriginal && !syntax.overwriteOriginal && format !== 'html'))
    return say('我可以按可读内容另存一份新文件。完整保留原版式、公式和宏目前办不到。')

  const replyIsText = reply && reply.origin !== 'service' && !reply.files?.length &&
    (reply.senderContactId === message.senderContactId || reply.senderContactId === agentId)
  const textContext = !filename && !named && !directId && !uploads.length && !deliveryChoices.length && (usesPrior || replyIsText || currentContext)
    ? replyIsText ? reply : reply ? undefined : currentContext ?? recentDialogueTarget(s, message, agentId, recent) : undefined
  const needsInput = !!(syntax?.needsInput || named || namesLibrary || proposal && proposal.source !== 'none' || explicitSelection || reply?.files?.length ||
    reply?.origin === 'service' && assistantWorkspaceResultNotice(s, reply, false))
  const reusableText = textContext && textContext.id !== requestMessage.id && !!textContext.text?.trim() &&
    assistantWorkspaceTextCurrent(s, textContext, message.conversationId)
  if (textContext && !reusableText)
    return ask('这条回复或文字的来源已不可用。请重新提供有权使用的内容，或引用可用的文件。')
  if (syntax?.unsupportedInput) { clear(); return say('我现在读不了这种原件。请发来可读的 Word（.docx）、PDF、文本或 HTML，或引用这段聊天中我已经交回的文件。') }
  if (directId && !chatOriginal || uploads.length > 1 || deliveryChoices.length > 1) {
    const names = [...new Set([...choices, ...deliveryChoices].map(file => file.filename))]
    return ask(names.length === 2 ? `这次用「${names[0]}」还是「${names[1]}」？` : '这次要用哪份文件？请直接引用对应那一版。')
  }
  if (needsInput && !filename && !reusableText) return ask(usesPrior ? '你指的是哪一条回复或哪版成果？请直接引用它。'
    : named ? `请发来「${named}」的可读原件，或直接引用已经交回的那一版。`
    : '这次要用哪份文件？请把可读的原件发来，或引用我已经交回的文件。')
  if (format === 'html' && sourceFormat !== 'html') return say('我可以修改已有 HTML 文件。请发来 HTML 原件，或引用之前交回的 HTML。')
  if (!format) return ask('你想收到 Word、PPT、Excel、PDF 还是 TeX 文件？')
  const outputFilename = delegationOutputFilename(choice && pending?.awaitingFilename && fileAnswer ? `文件名用“${fileAnswer}”` : originalText, format)
  if (outputFilename === null) return ask(`请给我一个不带路径、以 .${format} 结尾的文件名。`, true)
  const chatPageNumbers = sourceFormat === 'pdf' ? delegationPdfPages(originalText, input.selectedPages) : undefined
  if (sourceFormat === 'docx' && (input.selectedPages ?? pageNumbersFromQuestion(originalText)).length)
    return say('我能读取这份 Word 的正文，但无法按排版页码定位。请告诉我要改的段落标题或开头。')
  if (chatPageNumbers === null) return say('请把要读取的 PDF 页码写清楚，例如第 2 至 4 页。请连同这次任务要求一起发来。')
  const originalSize = chatOriginal?.byteLength ?? selectedPrior?.byteLength ?? libraryOriginal?.byteLength ?? 0
  if (format === 'html' && originalSize > workbenchHtmlEditMaxBytes)
    return ask('这份网页超过了自动修改的大小限制。请发较小的 HTML 文件，或先把要修改的部分单独保存。')
  try {
    if (chatOriginal) {
      const original = assistantChatOriginal(s, message.conversationId, chatOriginal.messageId)
      if (!original) return ask(unavailableOriginal)
      readAssistantChatOriginal(original)
    } else {
      const source = selectedPrior ?? libraryGrant
      if (source) new ResearchLibraryService(s.db, s.c.actor, s.config.blobRoot).content(source.id, source.version)
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return ask(unavailableOriginal)
  }
  clear()
  const authority = [...new Set([...(semanticAuthorityMessageIds??[]),requestMessage.id, message.id])]
  const criteria = choice && requestMessage.id !== message.id && !input.attached?.withoutText ? `${originalText}\n\n${current}` : originalText
  const context = reusableText ? `\n\n仅供参照的原对话内容：\n${textContext.text}` : ''
  const goal = `${criteria}${context}`
  if (goal.length > 8000) return ask('这次要求和引用内容合在一起超过了可处理长度。请发来一份较短的材料，或明确要用的范围。')
  const title = fileTaskTitle(originalText, format, outputFilename, filename)
  const setup: AssistantWorkspaceSetup = {
    kind: 'document', requestId: randomUUID(),
    ...(chatOriginal ? { chatOriginal: { messageId: chatOriginal.messageId, sha256: chatOriginal.sha256, ...(sourceFormat === 'html' ? { html: true } : {}) } } : {}),
    ...(selectedPrior ? { original: selectedPrior } : libraryGrant ? { original: { ...libraryGrant, messageId: requestMessage.id } } : {}),
    automaticEdit: { authorityMessageIds: authority, delegation: { format,
      ...(outputFilename ? { outputFilename } : {}), ...(reusableText ? { contextMessageIds: [textContext.id] } : {}),
      ...(chatPageNumbers ? { chatPageNumbers } : {}) } },
  }
  const intake = begin()
  const task = createActiveAssistantWork(s, { title, goal, contactIds: [agentId], agentContactId: agentId },
    { turnId: intake.id, conversationId: message.conversationId, messageId: requestMessage.id }, setup)
  const label = outputFilename ? `「${outputFilename}」` : format === 'docx' ? 'Word 文件' : format === 'pptx' ? 'PPT 文件'
    : format === 'xlsx' ? 'Excel 文件' : `${format.toUpperCase()} 文件`
  const response = assistantExecutionAwaitingApproval(s,task.id) ? assistantRiskApprovalReply
    : task.workbenchJob?.status === 'blocked' ? '相同的委托已保存。可以打开任务查看尚未交付的原因。'
    : task.workbenchJob?.status === 'running' ? '工作台正在处理这份委托，做好后发在这里。'
    : planningModelRuntime(s.db, s.c.actor, s.config).enabled
    ? `这份${label}已排队，做好后发在这里。`
    : `这份${label}的要求已记下。请先在「我的 → 模型设置」启用默认模型。`
  return { taskId: task.id, turn: intake, response }
}
