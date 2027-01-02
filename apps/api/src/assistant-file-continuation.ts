import { randomUUID } from 'node:crypto'
import { assistantExecutionAwaitingApproval, assistantRiskApprovalReply, assistantWorkbenchImpact } from './assistant-workbench-authority.js'
import type { SQLOutputValue } from 'node:sqlite'
import { workbenchHtmlEditMaxBytes, type AgentTurn, type ChatMessage, type WorkbenchJob } from '@research-agent-platform/contracts'
import { automaticEditJob, retryAutomaticEdit } from './assistant-automatic-edit.js'
import { assistantEditNamesFile } from './assistant-chat-originals.js'
import { assistantPrivateHtmlEditRequest, delegationFormatName, delegationOutputFilename, delegationPdfPages, permitsFileDelegationProposal,
  personalFileDelegationRequest, unquotedOwnerText, workbenchRequestedMaterials } from './assistant-workbench-intent.js'
import { assistantDeliveredOriginal, type AssistantWorkspaceSetup } from './assistant-workspace-setup.js'
import { isMessageRetracted } from './chat-message-actions.js'
import type { ChatService } from './chat.js'
import { ApiError } from './errors.js'
import { planningModelRuntime } from './planning-model.js'
import { ResearchLibraryService } from './research-library.js'
import { createActiveAssistantWork, type StoredWork } from './workspace.js'

export type AssistantFileWorkCandidate = {
  taskId: string
  title: string
  sourceMessageId: string
  deliveryMessageId?: string
  failureMessageId?: string
  filename?: string
  previousTaskId?: string
  createdAt: string
  updatedAt: string
  deliveryAt?: string
  status: WorkbenchJob['status'] | 'ready'
  failure?: WorkbenchJob['failure']
  authorizationRequired?: true
}

type Row = Record<string, SQLOutputValue>
type FileTarget = { taskId: string; deliveryMessageId?: string }
type FileReference = { taskId?: string; deliveryMessageId?: string; referenceMessageId?: string }
type ContinuationOutcome = { turn: AgentTurn; taskId: string | undefined; response: string; needsInstructions?: true }

const scopedFileWork = `FROM personal_work_tasks WHERE owner_id=? AND conversation_id=?
  AND json_extract(document,'$.sourceConversationId')=conversation_id AND json_extract(document,'$.agentContactId')=?
  AND json_extract(document,'$.workspaceSetup.kind')='document' AND status IN ('active','completed','cancelled')`

function currentOwnerMessage(s: ChatService, message: ChatMessage, agentId: string) {
  try {
    const group = s.conversation(message.conversationId, false)
    if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id || message.origin !== 'human' ||
        message.senderContactId !== s.human().id || isMessageRetracted(s, message.id)) return false
    const agent = s.joinedAgent(group, agentId)
    return agent.identity.kind === 'personal_agent' && agent.identity.ownerMemberId === s.c.actor.id &&
      agent.profile.role === 'coordinator' && !agent.agentRuntime
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return false
  }
}

function earlierMessage(s: ChatService, current: ChatMessage, id: string) {
  try {
    const prior = s.projectedMessage(id)
    return prior.conversationId === current.conversationId && prior.sequence < current.sequence && !isMessageRetracted(s, id) ? prior : undefined
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return undefined
  }
}

function fileCandidate(s: ChatService, message: ChatMessage, agentId: string, row: Row, explicitDelivery?: string) {
  const doc = JSON.parse(String(row.document)) as StoredWork, setup = doc.workspaceSetup!
  const source = doc.sourceMessageId && earlierMessage(s, message, doc.sourceMessageId)
  if (!source || source.origin !== 'human' || source.senderContactId !== message.senderContactId) return undefined
  const taskId = String(row.id), job = automaticEditJob(s, taskId)
  const resultId = explicitDelivery ?? doc.resultMessageId
  const result = resultId && earlierMessage(s, message, resultId)
  const expected = result && result.origin === 'service' && result.senderContactId === agentId ? result : undefined
  const original = expected && assistantDeliveredOriginal(s, message.conversationId, expected.id, agentId, true)
  if (explicitDelivery && (!original || original.resultTaskId !== taskId)) return undefined
  const failureId = setup.automaticEdit?.failureMessageId
  const failure = failureId && earlierMessage(s, message, failureId)
  const status = explicitDelivery && row.status === 'active' ? 'awaiting_review'
    : job?.status ?? (row.status === 'completed' || row.status === 'cancelled' ? row.status
    : expected ? 'awaiting_review' : setup.workspaceReady ? 'ready' : 'pending_device')
  return { taskId, title: doc.title, sourceMessageId: source.id, createdAt: source.createdAt,
    updatedAt: String(row.updated_at), status, ...(job?.failure ? { failure: job.failure } : {}),
    ...(expected ? { deliveryMessageId: expected.id, deliveryAt: expected.createdAt } : {}),
    ...(original?.resultTaskId === taskId ? { filename: original.filename } : {}),
    ...(assistantExecutionAwaitingApproval(s, taskId) ? { authorizationRequired: true as const } : {}),
    ...(setup.original?.resultTaskId ? { previousTaskId: setup.original.resultTaskId } : {}),
    ...(failure ? { failureMessageId: failure.id } : {}),
  } satisfies AssistantFileWorkCandidate
}

export function assistantFileWorkCandidates(s: ChatService, message: ChatMessage, agentId: string): AssistantFileWorkCandidate[] {
  if (!currentOwnerMessage(s, message, agentId)) return []
  const rows = s.db.prepare(`SELECT id,status,updated_at,document ${scopedFileWork} ORDER BY updated_at DESC,id LIMIT 24`)
    .all(s.c.actor.id, message.conversationId, agentId)
  return rows.flatMap(row => {
    const candidate = fileCandidate(s, message, agentId, row)
    return candidate ? [candidate] : []
  })
}

export function assistantFileWorkCandidate(s: ChatService, message: ChatMessage, agentId: string, target: FileReference): AssistantFileWorkCandidate | undefined {
  if (!currentOwnerMessage(s, message, agentId)) return undefined
  const ref = target.referenceMessageId ? earlierMessage(s, message, target.referenceMessageId) : undefined
  if (target.referenceMessageId && !ref) return undefined
  const exactDeliveryId = target.deliveryMessageId ?? (ref?.origin === 'service' && ref.senderContactId === agentId ? ref.id : undefined)
  const delivered = exactDeliveryId && earlierMessage(s, message, exactDeliveryId)
    ? assistantDeliveredOriginal(s, message.conversationId, exactDeliveryId, agentId, true) : undefined
  if (target.deliveryMessageId && !delivered || target.taskId && delivered && target.taskId !== delivered.resultTaskId) return undefined
  const turn = ref?.turnId && s.db.prepare(`SELECT json_extract(request_json,'$.assistantReceipt.taskId') task_id FROM chat_turns
    WHERE id=? AND owner_id=? AND conversation_id=? AND status='succeeded' AND json_extract(document,'$.agentContactId')=?
    AND (json_extract(document,'$.inputMessageId')=? OR json_extract(document,'$.outputMessageId')=?)`)
    .get(ref.turnId, s.c.actor.id, message.conversationId, agentId, ref.id, ref.id)
  const taskId = target.taskId ?? delivered?.resultTaskId ?? (turn && typeof turn.task_id === 'string' ? turn.task_id : undefined)
  const scoped = [s.c.actor.id, message.conversationId, agentId] as const
  const row = taskId ? s.db.prepare(`SELECT id,status,updated_at,document ${scopedFileWork} AND id=?`).get(...scoped, taskId)
    : ref ? s.db.prepare(`SELECT id,status,updated_at,document ${scopedFileWork} AND (
        json_extract(document,'$.sourceMessageId')=? OR json_extract(document,'$.workspaceSetup.automaticEdit.failureMessageId')=? OR EXISTS(
          SELECT 1 FROM json_each(document,'$.workspaceSetup.automaticEdit.priorFailureMessageIds') WHERE value=?)
      ) ORDER BY updated_at DESC,id LIMIT 1`).get(...scoped, ref.id, ref.id, ref.id) : undefined
  return row ? fileCandidate(s, message, agentId, row, delivered?.messageId) : undefined
}

const unavailable = '这项文件工作或交付版本现在无法读取。请引用仍可打开的交付，或重新发来要用的原件。'

function fileStatus(candidate: AssistantFileWorkCandidate) {
  if (candidate.status === 'pending_device' && candidate.authorizationRequired) return assistantRiskApprovalReply
  switch (candidate.status) {
    case 'pending_device': return '这项文件工作还在等桌面工作台接手。'
    case 'running': return '桌面工作台已领取这份文件，可以打开任务查看进度。'
    case 'ready': return '这项文件工作已在工作台准备好，可以打开继续。'
    case 'awaiting_review': return candidate.filename ? `「${candidate.filename}」已交回，等待验收。` : '这项工作已有交付，但当前无法读取交付文件。'
    case 'completed': return candidate.filename ? `「${candidate.filename}」已验收。` : '这项工作已验收，但当前无法读取交付文件。'
    case 'cancelled': return '这项文件工作已经取消。'
    case 'blocked': {
      switch (candidate.failure) {
        case 'authority_changed': return unavailable
        case 'unsupported_input': return '工作台无法读取这份原件。请发来可读的文件。'
        case 'execution_stopped': return '这项文件工作已停止，尚无交付。可以打开任务查看。'
        case 'execution_failed': return '这项文件工作运行失败，尚无交付。可以打开任务查看原因。'
        default: return '这项文件工作没有生成可用的交付文件。可以打开任务查看原因。'
      }
    }
  }
}

export function relativeFileRevision(text: string) {
  const request = unquotedOwnerText(text).replace(/[。！!.]+$/u, '').trim()
  return /^(?:(?:请|麻烦(?:你)?|帮我|把它)\s*)*(?:再\s*(?:稍微\s*)?|更\s*)(?:简短|简洁|精炼|凝练|详细|清楚|正式|自然|具体|通俗|短|长)(?:一些|一点|点|些)?(?:吧)?$/u.test(request) ||
    /^(?:please\s+)?(?:make\s+(?:(?:it|this|that)\s+)?(?:a\s+(?:little|bit)\s+)?(?:shorter|longer|more concise|more detailed|clearer)|shorten\s+(?:it|this|that)(?:\s+(?:a bit|slightly))?)$/iu.test(request)
}

export function assistantFileRetryRequest(text: string) {
  const request = unquotedOwnerText(text).replace(/[。！!.]+$/u, '').trim()
  return /^(?:(?:请|麻烦(?:你)?|帮我)\s*)*(?:重试(?:这(?:一)?次|(?:一|再一)次|一下|原(?:委托|任务|请求))?|再试(?:一次|一下)?|重新(?:运行|执行)(?:这(?:一)?次|原(?:委托|任务|请求))?)$/u.test(request) ||
    /^(?:please\s+)?(?:retry(?:\s+(?:it|this|the (?:job|request|task)))?|try\s+again)$/iu.test(request)
}

function describesFileChange(text: string) {
  if (relativeFileRevision(text)) return true
  const quotedChange = /(?:补(?:充|一[句段行页项])|添加|删(?:掉|去|除)|改(?:成|为)|替换(?:成|为)|换(?:成|为))\s*(?:“[^”]+”|「[^」]+」|"[^"\n]+")/u
  if (quotedChange.test(text.replace(/^\s*>[^\n]*$/gmu, ''))) return true
  const genericEdit = /^(?:(?:请|帮我|麻烦(?:你)?|再|接着|继续)\s*)*(?:[把将]\s*)?(?:这|那|该|上(?:一版|次的)|昨天(?:的|那)|之前的)?(?:一)?(?:[版份个]|文件|附件|文档|网页|稿件|它)*(?:继续|接着|再)?(?:改(?:一下|一版)?|修改|修订|编辑)(?:一下|吧)?[！!。]*$/u
  return unquotedOwnerText(text, true).split(/[，,。；;\n]/u).some(part => {
    const clause = part.trim()
    return !genericEdit.test(clause) && (!!personalFileDelegationRequest(clause) || !!assistantPrivateHtmlEditRequest(clause) ||
      /(?:补(?:充|一[句段行页项])|添加|删掉|替换|精简|重排).{1,}|(?:标题|颜色|正文|段落|措辞|数字|日期|结构|格式|名称|页眉|页脚|背景).{0,12}改(?:成|为|到)?[\p{L}\p{N}]|\b(?:change|revise|add|remove|shorten)\s+.+\s+(?:to|with|from|by|in)\b/iu.test(clause))
  })
}

export function resumeAssistantFileWork(s: ChatService, message: ChatMessage, agentId: string, target: FileTarget,
  startTurn: () => AgentTurn, instructions?: string, instructionMessage = message, referenceMessage = instructionMessage): ContinuationOutcome {
  const say = (response: string, taskId?: string) => ({ turn: startTurn(), taskId, response })
  const candidate = assistantFileWorkCandidate(s, message, agentId, target)
  if (!candidate) return say(unavailable)
  if (candidate.status === 'blocked' && assistantFileRetryRequest(message.text ?? '') &&
      retryAutomaticEdit(s, candidate.taskId, message.id))
    return say('已在原任务重新排队，文件版本和修改要求沿用原委托。', candidate.taskId)
  if (candidate.status !== 'completed' && candidate.status !== 'awaiting_review' || instructions === undefined)
    return say(fileStatus(candidate), candidate.taskId)
  if (!candidate.deliveryMessageId) return say(unavailable)
  const source = instructionMessage.id === message.id ? s.projectedMessage(message.id) : earlierMessage(s, message, instructionMessage.id)
  const syntax = instructions === source?.text ? personalFileDelegationRequest(instructions) : undefined
  if (!source || source.origin !== 'human' || source.senderContactId !== message.senderContactId || source.text !== instructions ||
      !(syntax?.edit || relativeFileRevision(instructions) || permitsFileDelegationProposal(instructions, instructions.replace(/^\s*>[^\n]*$/gmu, '').trim(), true)) ||
      !describesFileChange(instructions))
    return { ...say('你想在这版文件上改哪些地方？', candidate.taskId), needsInstructions: true }
  const reference = referenceMessage.id === source.id ? source : referenceMessage.id === message.id ? message : earlierMessage(s, message, referenceMessage.id)
  if (!reference || reference.origin !== 'human' || reference.senderContactId !== message.senderContactId) return say(unavailable)
  const original = assistantDeliveredOriginal(s, message.conversationId, candidate.deliveryMessageId, agentId, true)
  if (!original || original.resultTaskId !== candidate.taskId) return say(unavailable)
  const material = workbenchRequestedMaterials(instructions)
  if (material.groupTemplate || material.includesInputPath || material.selectedFiles === 'multiple' ||
      /(?:[a-z]:[\\/]|\\\\)[^\s]/iu.test(instructions)) return say('请先选定有权使用的原件。工作台这次只能带入一份文件。')
  if (material.namedFiles?.some(name => !assistantEditNamesFile(name, original.filename))) return say('这次提到的文件与所选版本不同。你要用哪一份？')
  if (syntax?.unsupportedOutput || syntax?.competingFormats || syntax?.unsupportedInput)
    return say('请选择这次要用的可读文件和交付格式。')
  const sourceFormat = delegationFormatName(original.filename.split('.').at(-1) ?? '')
  const format = syntax?.format ?? sourceFormat
  if (!format || !sourceFormat || format === 'html' && sourceFormat !== 'html') return say('目前无法用这版原件生成所需格式。')
  const chatPageNumbers = sourceFormat === 'pdf' ? delegationPdfPages(instructions) : undefined
  if (chatPageNumbers === null) return say('请把要读取的 PDF 页码写清楚，例如第 2 至 4 页。请连同修改要求一起发来。')
  if (!assistantWorkbenchImpact(instructions).overwrite && syntax?.preserveOriginal && !syntax.overwriteOriginal && format !== 'html')
    return say('工作台可以按可读内容另存修订稿。完整保留原版式、公式和宏目前办不到。')
  if (format === 'html' && original.byteLength > workbenchHtmlEditMaxBytes)
    return say('这版网页超过了自动修改的大小限制。请发来较小的 HTML 文件。')
  const outputFilename = delegationOutputFilename(instructions, format)
  if (outputFilename === null) return say(`请给我一个不带路径、以 .${format} 结尾的文件名。`)
  const goal = instructions.replace(/^\s*>[^\n]*$/gmu, '').trim()
  if (goal.length > 8000) return say('这次修改要求过长，请明确要修改的范围。')
  const priorRevision = s.db.prepare(`SELECT id,status,updated_at,document ${scopedFileWork}
    AND status IN ('active','completed') AND json_extract(document,'$.goal')=?
    AND json_extract(document,'$.workspaceSetup.original.messageId')=?
    AND json_extract(document,'$.workspaceSetup.original.resultTaskId')=?
    ORDER BY updated_at DESC,id LIMIT 1`).get(s.c.actor.id, message.conversationId, agentId, goal, original.messageId, original.resultTaskId)
  const repeated = priorRevision && fileCandidate(s, message, agentId, priorRevision)
  if (repeated) return say(fileStatus(repeated), repeated.taskId)
  try {
    new ResearchLibraryService(s.db, s.c.actor, s.config.blobRoot).content(original.id, original.version)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return say(unavailable)
  }

  const turn = startTurn()
  const existing = s.db.prepare(`SELECT id,document FROM personal_work_tasks WHERE source_turn_id=? AND owner_id=? AND conversation_id=?`)
    .get(turn.id, s.c.actor.id, message.conversationId)
  if (existing) {
    const doc = JSON.parse(String(existing.document)) as StoredWork
    return { turn, taskId: doc.workspaceSetup?.original?.messageId === original.messageId ? String(existing.id) : undefined,
      response: '这条修改要求已经记下。可以打开对应任务查看进度。' }
  }
  const setup: AssistantWorkspaceSetup = {
    kind: 'document', requestId: randomUUID(), original: { ...original, continuation: true },
    automaticEdit: { authorityMessageIds: [...new Set([reference.id, source.id, message.id])],
      delegation: { format, ...(outputFilename ? { outputFilename } : {}), ...(chatPageNumbers ? { chatPageNumbers } : {}) } },
  }
  const title = (outputFilename ?? `修订 ${original.filename}`).slice(0, 72)
  const task = createActiveAssistantWork(s, { title, goal, contactIds: [agentId], agentContactId: agentId },
    { turnId: turn.id, conversationId: message.conversationId, messageId: message.id }, setup)
  const response = assistantExecutionAwaitingApproval(s,task.id) ? assistantRiskApprovalReply : planningModelRuntime(s.db, s.c.actor, s.config).enabled
    ? `我会用已交回的「${original.filename.slice(0, 125)}」继续改，做好后把新一版发在这里。`
    : `已记下对「${original.filename.slice(0, 125)}」的修改要求。请先在「我的 → 模型设置」启用默认模型。`
  return { turn, taskId: task.id, response }
}
