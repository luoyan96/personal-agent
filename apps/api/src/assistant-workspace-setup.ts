import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { WorkbenchResultReceipt, workbenchHtmlEditMaxBytes, type AgentTurn, type ChatMessage, type Conversation, type RequestFor, type WorkbenchJob, type WorkbenchSetupGrant } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { isMessageRetracted, linkMessageReply } from './chat-message-actions.js'
import { ApiError, fail } from './errors.js'
import { readableDialogueMessage } from './dialogue-context.js'
import { ResearchLibraryService } from './research-library.js'
import { planningModelRuntime } from './planning-model.js'
import { createActiveAssistantWork, type StoredWork } from './workspace.js'
import { assistantExecutionAwaitingApproval, assistantRiskApprovalReply } from './assistant-workbench-authority.js'
import { assistantHtmlEditCancelled, assistantHtmlEditSelection, assistantPrivateHtmlEditRequest, assistantWorkspaceContinuation, assistantWorkspaceNamesLibraryOriginal, assistantWorkspaceOriginalName, assistantWorkspaceRequest, isAssistantHtmlFilename } from './assistant-workbench-intent.js'
import { adjacentAssistantChatUpload, assistantChatOriginal, assistantEditChatUploads, assistantEditNamesFile, isRecentAssistantChatMessage, readAssistantChatOriginal } from './assistant-chat-originals.js'

type Row = Record<string, SQLOutputValue>
type Original = NonNullable<WorkbenchSetupGrant['source']>
type ChatOriginal = NonNullable<WorkbenchSetupGrant['chatSource']>
type SetupUpdate = RequestFor<'updateAssistantWorkbenchSetup'>['body']
type Originals = RequestFor<'updateAssistantWorkbenchSetup'>['query']['originals']
export type AssistantWorkspaceSetup = {
  kind: 'document' | 'paper'
  requestId: string
  original?: Original & { messageId: string; resultTaskId?: string; continuation?: true }
  chatOriginal?: Pick<ChatOriginal, 'messageId' | 'sha256'> & { html?: true }
  lease?: { deviceId: string; token: string; until: number; htmlOriginals?: true }
  workspaceReady?: boolean
  sourceImported?: boolean
  automaticEdit?: { authorityMessageIds: string[]; resultMessageId?: string; failureMessageId?: string; priorFailureMessageIds?: string[];
    failure?: 'missing_output' | 'invalid_output' | 'unsupported_input';
    delegation?: { format: WorkbenchJob['format']; outputFilename?: string; contextMessageIds?: string[]; chatPageNumbers?: number[] } }
}

function read(row: Row) {
  return JSON.parse(String(row.document)) as StoredWork
}

function saveSetup(s: ChatService, row: Row, doc: StoredWork) {
  s.db.prepare('UPDATE personal_work_tasks SET document=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(doc), new Date(s.clock()).toISOString(), row.id!)
}

function currentTask(s: ChatService, row: Row, allowAcceptedOriginal = false) {
  const doc = read(row), setup = doc.workspaceSetup
  const readable = row.status === 'active' || allowAcceptedOriginal && row.status === 'completed' && setup?.automaticEdit && (setup.chatOriginal?.html || setup.automaticEdit.delegation)
  if (!setup || !doc.sourceMessageId || !doc.agentContactId || !readable || row.owner_id !== s.c.actor.id) fail('NOT_FOUND')
  const group = s.conversation(String(row.conversation_id), false)
  const message = s.projectedMessage(doc.sourceMessageId)
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id || message.conversationId !== group.id ||
      message.origin !== 'human' || message.senderContactId !== s.human().id || isMessageRetracted(s, message.id)) fail('FORBIDDEN')
  const agent = s.joinedAgent(group, doc.agentContactId)
  if (agent.identity.kind !== 'personal_agent' || agent.identity.ownerMemberId !== s.c.actor.id || agent.profile.role !== 'coordinator' || agent.agentRuntime) fail('FORBIDDEN')
  return { doc, setup, group, agent }
}

function originalGrant(s: ChatService, doc: StoredWork, group: Conversation): (Original & { filename: string; byteLength: number }) | undefined {
  const original = doc.workspaceSetup?.original
  if (!original) return undefined
  try {
    const message = s.projectedMessage(original.messageId)
    if (message.conversationId !== group.id || isMessageRetracted(s, message.id)) return undefined
    if (original.resultTaskId) {
      const result = assistantDeliveredOriginal(s, group.id, message.id, doc.agentContactId!, original.continuation)
      if (!result || original.id !== result.id || original.version !== result.version || original.sha256 !== result.sha256 || original.resultTaskId !== result.resultTaskId) return undefined
      return result
    }
    if (message.origin !== 'human' || message.senderContactId !== s.human().id) return undefined
    const library = new ResearchLibraryService(s.db, s.c.actor)
    const { row, metadata } = library.pageSource(original.id, original.version)
    if (metadata.sha256 !== original.sha256 || !library.bindings(doc.agentContactId!).collectionIds.includes(String(row.collection_id))) return undefined
    const { id, version, sha256 } = original
    return { id, version, sha256, filename: metadata.filename, byteLength: metadata.byteLength }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return undefined
  }
}

function chatOriginalGrant(s: ChatService, setup: AssistantWorkspaceSetup, group: Conversation) {
  const selected = setup.chatOriginal
  if (!selected) return undefined
  const original = assistantChatOriginal(s, group.id, selected.messageId)
  return original?.metadata.sha256 === selected.sha256 ? original : undefined
}

function deliveryTask(s: ChatService, row: Row) {
  const task = currentTask(s, row)
  const { doc, setup, group } = task
  if (doc.sourceConversationId !== group.id || (setup.original && !originalGrant(s, doc, group)) ||
      (setup.chatOriginal && !chatOriginalGrant(s, setup, group))) fail('FORBIDDEN')
  checkAutomaticEditInstructions(s, setup, group)
  return task
}

// An explicitly selected chat answer may have been produced from a file read.
// Reuse the normal dialogue source checks, retaining access to that answer
// only while its actual selected file is still available.
export function assistantWorkspaceTextCurrent(s: ChatService, message: ChatMessage, conversationId: string) {
  if (message.conversationId !== conversationId || message.origin === 'service' || isMessageRetracted(s, message.id)) return false
  const row = message.turnId && s.db.prepare('SELECT request_json FROM chat_turns WHERE id=? AND owner_id=? AND conversation_id=?')
    .get(message.turnId, s.c.actor.id, conversationId)
  const fileMessageId = row ? (JSON.parse(String(row.request_json)) as TurnInput).fileSource?.messageId : undefined
  if (fileMessageId && !s.fileDocumentForMessage(fileMessageId, conversationId)) return false
  return !!readableDialogueMessage(s, message.id, fileMessageId)
}

function checkAutomaticEditContext(s: ChatService, setup: AssistantWorkspaceSetup, group: Conversation) {
  // Revisions may carry no direct chat text of their own: the selected result
  // can have been produced by an earlier revision that did use chat context.
  // Follow the stored result chain without extending it to unrelated originals.
  let current: AssistantWorkspaceSetup | undefined = setup
  const visited = new Set<string>()
  while (current) {
    for (const id of current.automaticEdit?.delegation?.contextMessageIds ?? []) {
      if (!assistantWorkspaceTextCurrent(s, s.projectedMessage(id), group.id)) fail('FORBIDDEN')
    }
    const previousId: string | undefined = current.original?.resultTaskId
    if (!previousId) break
    if (visited.has(previousId)) fail('FORBIDDEN')
    visited.add(previousId)
    const previous: Row | undefined = s.db.prepare(`SELECT document FROM personal_work_tasks WHERE id=? AND owner_id=? AND conversation_id=?
      AND json_extract(document,'$.sourceConversationId')=?`).get(previousId, s.c.actor.id, group.id, group.id)
    if (!previous) fail('FORBIDDEN')
    current = read(previous).workspaceSetup
  }
}

function checkAutomaticEditInstructions(s: ChatService, setup: AssistantWorkspaceSetup, group: Conversation) {
  for (const id of setup.automaticEdit?.authorityMessageIds ?? []) {
    const message = s.projectedMessage(id)
    if (message.conversationId !== group.id || message.origin !== 'human' ||
        message.senderContactId !== s.human().id || isMessageRetracted(s, id)) fail('FORBIDDEN')
  }
  checkAutomaticEditContext(s, setup, group)
}

export function automaticEditTask(s: ChatService, id: string) {
  const task = readCurrentTask(s, id)
  const { doc, setup, group } = task
  const edit = setup.automaticEdit
  const chat = chatOriginalGrant(s, setup, group)
  const library = originalGrant(s, doc, group)
  if (!edit || setup.chatOriginal && !chat || setup.original && !library ||
      !edit.delegation && !isHtmlOriginal(chat?.metadata) || edit.delegation?.format === 'html' &&
      !isAssistantHtmlFilename(chat?.metadata.filename ?? library?.filename ?? '')) fail('FORBIDDEN')
  checkAutomaticEditInstructions(s, setup, group)
  return { ...task, edit, chat, library }
}

// A service message is a usable original only if it identifies a submitted
// revision in this conversation, with a currently readable exact file version.
export function assistantDeliveredOriginal(s: ChatService, conversationId: string, messageId: string, agentId: string, continuation?: true) {
  const message = s.projectedMessage(messageId)
  if (message.conversationId !== conversationId || message.origin !== 'service' || message.senderContactId !== agentId ||
      isMessageRetracted(s, messageId)) return undefined
  const task = s.db.prepare(`SELECT w.id, w.document, json_extract(i.response_json,'$.data.result.sources') sources
    FROM idempotency_results i JOIN personal_work_tasks w ON w.id=i.resource_id AND w.owner_id=i.actor_id
    WHERE i.actor_id=? AND i.command='submitPersonalWorkResult' AND w.conversation_id=?
    AND json_extract(w.document,'$.sourceConversationId')=? AND json_extract(w.document,'$.agentContactId')=?
    AND w.status IN ('active','completed') AND json_extract(i.response_json,'$.data.result.messageId')=?`)
    .get(s.c.actor.id, conversationId, conversationId, agentId, messageId)
  const sources = WorkbenchResultReceipt.shape.sources.safeParse(task?.sources ? JSON.parse(String(task.sources)) : [])
  if (!task || !sources.success || sources.data.length !== 1) return undefined
  const [, id, version, sha256] = sources.data[0]!.locator.split(':')
  try {
    const doc = read(task), setup = doc.workspaceSetup
    if (continuation) {
      const source = doc.sourceMessageId && s.projectedMessage(doc.sourceMessageId)
      if (!setup || !source || source.conversationId !== conversationId || source.sequence >= message.sequence ||
          source.origin !== 'human' || source.senderContactId !== s.human().id || isMessageRetracted(s, source.id)) return undefined
      checkAutomaticEditInstructions(s, setup, s.conversation(conversationId, false))
    } else if (setup) {
      // A delivered revision remains a historical receipt, but reusing it as
      // a new original must not bypass the revoked dialogue sources.
      checkAutomaticEditContext(s, setup, s.conversation(conversationId, false))
    }
    const library = new ResearchLibraryService(s.db, s.c.actor)
    const { row, metadata } = library.pageSource(id!, Number(version!.slice(1)))
    const collection = library.collection(String(row.collection_id))
    if (metadata.sha256 !== sha256 || collection.owner_id !== s.c.actor.id || collection.scope !== 'task_scoped' ||
        JSON.stringify(JSON.parse(String(collection.task_ids))) !== JSON.stringify([task.id])) return undefined
    return { id: id!, version: metadata.version, sha256: metadata.sha256, filename: metadata.filename,
      byteLength: metadata.byteLength, messageId, resultTaskId: String(task.id) }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return undefined
  }
}

export function canDeliverAssistantWorkspace(s: ChatService, row: Row) {
  try {
    deliveryTask(s, row)
    return true
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return false
  }
}

export function recordAssistantWorkspaceResult(s: ChatService, row: Row, summary: string) {
  const { doc, group, agent } = deliveryTask(s, row)
  const message = s.message(group.id, { senderContactId: agent.id, origin: 'service', text: summary,
    mentions: [], resources: [], actionIds: [], turnId: null })
  linkMessageReply(s, message.id, doc.sourceMessageId!)
  return message.id
}

export function assistantWorkspaceResultNotice(s: ChatService, message: ChatMessage, includeReceipt: boolean) {
  // Every submitted revision has its own durable idempotency receipt. A more
  // recent submission may replace the task's current result but not its history.
  const task = s.db.prepare(`SELECT w.id,
    json_extract(i.response_json,'$.data.result.sources') sources,
    json_extract(w.document,'$.workspaceSetup.automaticEdit.resultMessageId') automatic_result_id
    FROM idempotency_results i JOIN personal_work_tasks w
    ON w.id=i.resource_id AND w.owner_id=i.actor_id WHERE i.actor_id=? AND i.command='submitPersonalWorkResult'
    AND w.conversation_id=? AND json_extract(w.document,'$.sourceConversationId')=?
    AND json_type(w.document,'$.workspaceSetup')='object' AND json_extract(w.document,'$.agentContactId')=?
    AND json_extract(i.response_json,'$.data.result.messageId')=?`).get(s.c.actor.id, message.conversationId,
      message.conversationId, message.senderContactId, message.id)
  if (!task) {
    if (!includeReceipt) return null
    const failed = s.db.prepare(`SELECT id FROM personal_work_tasks WHERE owner_id=? AND conversation_id=?
      AND json_extract(document,'$.sourceConversationId')=? AND json_extract(document,'$.agentContactId')=?
      AND (json_extract(document,'$.workspaceSetup.automaticEdit.failureMessageId')=? OR EXISTS(
        SELECT 1 FROM json_each(document,'$.workspaceSetup.automaticEdit.priorFailureMessageIds') WHERE value=?))`)
      .get(s.c.actor.id, message.conversationId, message.conversationId, message.senderContactId, message.id, message.id)
    return failed ? { taskId: String(failed.id), kind: 'workbench_failure' as const } : null
  }
  const notice = { taskId: String(task.id), kind: 'workbench_result' as const }
  if (!includeReceipt) return notice
  const submitted = WorkbenchResultReceipt.shape.sources.parse(task.sources ? JSON.parse(String(task.sources)) : [])
  const library = new ResearchLibraryService(s.db, s.c.actor)
  const sources = submitted.flatMap(source => {
    const [, fileId, version, sha256] = source.locator.split(':')
    try {
      const { row, metadata } = library.pageSource(fileId!, Number(version!.slice(1)))
      const collection = library.collection(String(row.collection_id))
      if (metadata.sha256 === sha256 && collection.scope === 'task_scoped' &&
          JSON.stringify(JSON.parse(String(collection.task_ids))) === JSON.stringify([notice.taskId])) {
        return [{ ...source, label: metadata.filename }]
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
    }
    return []
  })
  const summary = task.automatic_result_id === message.id ? message.text : null
  return { ...notice, receipt: {
    sources, filesUnavailable: sources.length < submitted.length,
    ...(summary && summary.length <= 160 ? { summary } : {}),
  } }
}

function isHtmlOriginal(original?: ChatOriginal) {
  return original !== undefined && /\.html?$/i.test(original.filename)
}

function heldByAnotherDevice(s: ChatService, setup: AssistantWorkspaceSetup, deviceId: string, upgradingHtmlOriginal: boolean) {
  const lease = setup.lease
  if (!lease || lease.deviceId === deviceId || upgradingHtmlOriginal && !lease.htmlOriginals) return false
  return lease.until > s.clock() || !!s.db.prepare('SELECT 1 FROM work_devices WHERE actor_id=? AND device_id=? AND seen_at>?')
    .get(s.c.actor.id, lease.deviceId, new Date(s.clock() - 45_000).toISOString())
}

export function assistantWorkspaceChatSource(s: ChatService, id: string, messageId: string, originals?: Originals) {
  const { setup, group } = readCurrentTask(s, id, originals === 'chat-v2')
  checkAutomaticEditInstructions(s, setup, group)
  const original = chatOriginalGrant(s, setup, group)
  if (!original || original.metadata.messageId !== messageId || isHtmlOriginal(original.metadata) && originals !== 'chat-v2') fail('NOT_FOUND')
  return original.metadata
}

export function assistantWorkspaceChatSourceContent(s: ChatService, id: string, input: RequestFor<'assistantWorkbenchChatSourceContent'>['body']) {
  const { setup, group } = readCurrentTask(s, id)
  checkAutomaticEditInstructions(s, setup, group)
  const editing = setup.automaticEdit && s.db.prepare("SELECT 1 FROM work_executions WHERE kind='personal' AND task_id=? AND request_id=?")
    .get(id, setup.requestId)
  if (setup.requestId !== input.requestId || setup.lease?.deviceId !== input.deviceId ||
      setup.lease.token !== input.claimToken || setup.lease.until <= s.clock() || !setup.workspaceReady ||
      editing || setup.sourceImported && !setup.automaticEdit) fail('FORBIDDEN')
  const original = chatOriginalGrant(s, setup, group)
  if (!original || isHtmlOriginal(original.metadata) && !setup.lease.htmlOriginals) fail('NOT_FOUND')
  return readAssistantChatOriginal(original)
}

export function assistantWorkspaceSetupLabel(s: ChatService, row: Row) {
  if (row.owner_id !== s.c.actor.id || row.status !== 'active' || !read(row).workspaceSetup) return undefined
  try {
    const { doc, setup, group } = currentTask(s, row)
    if (!setup.workspaceReady) return '等待桌面工作台'
    if (setup.kind === 'paper') return '工作区已创建'
    if (!originalGrant(s, doc, group) && !chatOriginalGrant(s, setup, group)) return '工作区已创建，待确认原件'
    return setup.sourceImported ? '工作区已创建，原件已添加' : '等待桌面工作台添加原件'
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return '工作区授权已变化'
  }
}

export function pendingAssistantWorkspaceSetups(s: ChatService, deviceId: string, originals?: Originals) {
  const liveSince = new Date(s.clock() - 45_000).toISOString()
  const rows = s.db.prepare(`SELECT * FROM personal_work_tasks WHERE owner_id=? AND status='active'
    AND json_type(document,'$.workspaceSetup')='object' AND json_type(document,'$.workspaceSetup.automaticEdit') IS NULL AND (
      json_extract(document,'$.workspaceSetup.lease.deviceId') IS NULL OR
      json_extract(document,'$.workspaceSetup.lease.deviceId')=? OR
      (?=1 AND json_extract(document,'$.workspaceSetup.chatOriginal.html')=1 AND
       coalesce(json_extract(document,'$.workspaceSetup.lease.htmlOriginals'),0)=0) OR
      (json_extract(document,'$.workspaceSetup.lease.until')<=? AND NOT EXISTS (
       SELECT 1 FROM work_devices d WHERE d.actor_id=personal_work_tasks.owner_id AND
       d.device_id=json_extract(personal_work_tasks.document,'$.workspaceSetup.lease.deviceId') AND d.seen_at>?
      ))
    ) AND (coalesce(json_extract(document,'$.workspaceSetup.workspaceReady'),0)=0 OR (
      (json_type(document,'$.workspaceSetup.original')='object' OR
       (?=1 AND json_type(document,'$.workspaceSetup.chatOriginal')='object')) AND
      coalesce(json_extract(document,'$.workspaceSetup.sourceImported'),0)=0
    )) ORDER BY updated_at,id`).iterate(s.c.actor.id, deviceId, Number(originals === 'chat-v2'), s.clock(), liveSince, Number(originals !== undefined))
  const jobs: { taskId: string; requestId: string }[] = []
  for (const row of rows) {
    try {
      const { doc, setup, group } = currentTask(s, row)
      const chatSource = chatOriginalGrant(s, setup, group)?.metadata
      const html = isHtmlOriginal(chatSource)
      if (html && originals !== 'chat-v2' || heldByAnotherDevice(s, setup, deviceId, html)) continue
      if (!setup.workspaceReady || !setup.sourceImported && (originalGrant(s, doc, group) || originals && chatSource))
        jobs.push({ taskId: String(row.id), requestId: setup.requestId })
      if (jobs.length === 20) break
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
    }
  }
  return jobs
}

function readCurrentTask(s: ChatService, id: string, allowAcceptedHtml = false) {
  const row = s.db.prepare('SELECT * FROM personal_work_tasks WHERE id=? AND owner_id=?').get(id, s.c.actor.id)
  if (!row) fail('NOT_FOUND')
  return { row, ...currentTask(s, row, allowAcceptedHtml) }
}

export function updateAssistantWorkspaceSetup(s: ChatService, id: string, input: SetupUpdate, originals?: Originals, replay = false, editProtocol?: RequestFor<'updateAssistantWorkbenchSetup'>['query']['edit']): WorkbenchSetupGrant {
  const { row, doc, setup, group, agent } = readCurrentTask(s, id)
  if (setup.requestId !== input.requestId) fail('VERSION_CONFLICT')
  if (setup.automaticEdit) {
    if (assistantExecutionAwaitingApproval(s,id) || !editProtocol || setup.automaticEdit.delegation && editProtocol !== 'files-v1' || doc.resultMessageId || setup.automaticEdit.failure) fail('FORBIDDEN')
    automaticEditTask(s, id)
  }
  const original = originalGrant(s, doc, group)
  const chatFile = chatOriginalGrant(s, setup, group)?.metadata
  const html = isHtmlOriginal(chatFile)
  if (html && originals !== 'chat-v2') fail('FORBIDDEN')
  const chatSource = originals ? chatFile : undefined
  const now = s.clock(), sameDevice = setup.lease?.deviceId === input.deviceId
  if (input.action === 'claim') {
    if (!setup.automaticEdit && setup.workspaceReady && (setup.sourceImported || !original && !chatSource)) fail('INVALID_STATE')
    if (!sameDevice && (replay || heldByAnotherDevice(s, setup, input.deviceId, html))) fail('ALREADY_CLAIMED')
    if (setup.automaticEdit && !sameDevice && s.db.prepare("SELECT 1 FROM work_executions WHERE kind='personal' AND task_id=? AND request_id=?")
      .get(id, setup.requestId)) fail('ALREADY_CLAIMED')
    if (!replay) {
      setup.lease = { deviceId: input.deviceId, token: sameDevice ? setup.lease!.token : randomUUID(), until: now + 120_000,
        ...(originals === 'chat-v2' ? { htmlOriginals: true } : {}) }
      if (!sameDevice) {
        delete setup.workspaceReady
        if (setup.automaticEdit) delete setup.sourceImported
      }
      saveSetup(s, row, doc)
    }
  } else {
    if (!sameDevice || setup.lease?.token !== input.claimToken) fail('FORBIDDEN')
    if (input.sourceSha256 && input.sourceSha256 !== (original ?? chatSource)?.sha256) fail('FORBIDDEN')
    const created = !setup.workspaceReady, imported = !!input.sourceSha256 && !setup.sourceImported
    if (!replay && (created || imported)) {
      setup.workspaceReady = true
      if (imported) setup.sourceImported = true
      saveSetup(s, row, doc)
      if (!setup.automaticEdit) {
        const response = s.message(group.id, { senderContactId: agent.id, origin: 'service', text: imported
          ? `「${(original ?? chatSource)!.filename}」已添加到这项任务的工作区。`
          : '桌面工作区已为这项任务创建，可以打开查看。', mentions: [], resources: [], actionIds: [], turnId: null })
        linkMessageReply(s, response.id, imported ? (original ? setup.original!.messageId : chatSource!.messageId) : doc.sourceMessageId!)
      }
    }
  }
  if (!setup.lease) fail('INVALID_STATE')
  return { requestId: setup.requestId, claimToken: setup.lease.token, workspaceReady: !!setup.workspaceReady,
    ...((!setup.sourceImported || setup.automaticEdit) && original ? { source: { id: original.id, version: original.version, sha256: original.sha256 } } : {}),
    ...((!setup.sourceImported || setup.automaticEdit) && chatSource ? { chatSource } : {}) }
}

export function precedingOwnerMessage(s: ChatService, message: ChatMessage) {
  const previous = s.db.prepare(`SELECT id FROM chat_messages WHERE conversation_id=? AND sequence<?
    AND json_extract(document,'$.origin')='human' AND json_extract(document,'$.senderContactId')=? ORDER BY sequence DESC LIMIT 1`)
    .get(message.conversationId, message.sequence, message.senderContactId!)?.id
  if (typeof previous === 'string' && !isMessageRetracted(s, previous)) return s.projectedMessage(previous)
  return undefined
}

function relatedSetup(s: ChatService, message: ChatMessage, target?: ChatMessage) {
  if (!target) return undefined
  if (target.conversationId !== message.conversationId || !target.turnId) return undefined
  const id = s.db.prepare(`SELECT json_extract(request_json,'$.assistantReceipt.taskId') id FROM chat_turns
    WHERE id=? AND owner_id=? AND status='succeeded'`).get(target.turnId, s.c.actor.id)?.id
  if (typeof id !== 'string') return undefined
  const row = s.db.prepare('SELECT * FROM personal_work_tasks WHERE id=? AND conversation_id=? AND owner_id=?').get(id, message.conversationId, s.c.actor.id)
  if (!row) return undefined
  try { return { row, ...currentTask(s, row) } }
  catch (error) { if (!(error instanceof ApiError)) throw error; return undefined }
}

export function reviewedChatUpload(s: ChatService, message: ChatMessage, agentId: string, target?: ChatMessage) {
  if (!target?.turnId || !isRecentAssistantChatMessage(message, target)) return undefined
  const row = s.db.prepare('SELECT document, request_json, status FROM chat_turns WHERE id=? AND conversation_id=? AND owner_id=?')
    .get(target.turnId, message.conversationId, s.c.actor.id)
  if (!row) return undefined
  const turn = s.materializedTurn(row)
  if (turn.agentContactId !== agentId || target.id !== turn.inputMessageId && target.id !== turn.outputMessageId) return undefined
  const owner = target.id === turn.inputMessageId ? target : s.projectedMessage(turn.inputMessageId)
  if (owner.origin !== 'human' || owner.senderContactId !== message.senderContactId || !owner.turnId ||
      !isRecentAssistantChatMessage(message, owner)) return undefined
  const input = JSON.parse(String(row.request_json)) as TurnInput
  const upload = input.fileSource?.messageId
  if (!upload || input.fileDocument || input.assistantProjectEntry) return undefined
  // Older file reads lack the recorded selection. Recover only an already
  // grounded reply or unique adjacent upload for those turns.
  if (input.workbenchReviewSource !== upload) {
    const repliedTo = s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id=?').get(owner.id)?.reply_to_id
    if (row.status !== 'succeeded' || input.fileRead?.messageId !== upload ||
        (repliedTo ?? adjacentAssistantChatUpload(s, owner)) !== upload) return undefined
  }
  if (!s.fileDocumentForMessage(upload, message.conversationId)) return undefined
  const source = s.projectedMessage(upload)
  if (source.sequence >= owner.sequence || !isRecentAssistantChatMessage(message, source)) return undefined
  return { messageId: upload, text: owner.text }
}

function unhandledWebpageRequest(s: ChatService, message: ChatMessage, agentId: string, target?: ChatMessage) {
  if (target?.origin !== 'human' || !target.turnId || target.senderContactId !== message.senderContactId ||
      !isRecentAssistantChatMessage(message, target) || assistantWorkspaceRequest(target.text ?? '') !== 'webpage') return undefined
  // A pre-handoff server left an ordinary model reply for this instruction.
  // The ensuing move command can refer back through that one owner message.
  const old = s.db.prepare(`SELECT 1 FROM chat_turns t JOIN chat_messages m ON m.id=json_extract(t.document,'$.outputMessageId')
    WHERE t.id=? AND t.conversation_id=? AND t.owner_id=? AND t.status='succeeded'
      AND json_extract(t.document,'$.agentContactId')=? AND json_extract(t.document,'$.inputMessageId')=?
      AND json_extract(m.document,'$.origin')='model'`).get(target.turnId, message.conversationId, s.c.actor.id, agentId, target.id)
  return old ? target : undefined
}

function pendingHtmlEdit(s: ChatService, message: ChatMessage, agentId: string, targets: (ChatMessage | undefined)[]) {
  for (const target of targets) {
    if (!target?.turnId || target.conversationId !== message.conversationId ||
        isMessageRetracted(s, target.id)) continue
    const row = s.db.prepare(`SELECT id,json_extract(request_json,'$.pendingHtmlEdit.sourceMessageId') source_id FROM chat_turns
      WHERE id=? AND owner_id=? AND conversation_id=? AND status='succeeded' AND json_extract(document,'$.agentContactId')=?
      AND (json_extract(document,'$.inputMessageId')=? OR json_extract(document,'$.outputMessageId')=?)`)
      .get(target.turnId, s.c.actor.id, message.conversationId, agentId, target.id, target.id)
    if (typeof row?.source_id !== 'string' || isMessageRetracted(s, row.source_id)) continue
    const source = s.projectedMessage(row.source_id)
    if (source.conversationId === message.conversationId && source.origin === 'human' && source.senderContactId === message.senderContactId)
      return { id: String(row.id), source }
  }
  return undefined
}

type PrivateHtmlInput = {
  request?: ReturnType<typeof assistantPrivateHtmlEditRequest>
  selectedFile?: string
  newUpload?: { filename: string; withoutText: boolean }
  replyTo?: string
  replyUnavailable: boolean
}

export function assistantPrivateHtmlEditChat(s: ChatService, message: ChatMessage, agentId: string,
  input: PrivateHtmlInput, startTurn: () => AgentTurn) {
  const text = message.text ?? '', { request } = input
  const answer = assistantWorkspaceOriginalName(text)
  const choice = answer && isAssistantHtmlFilename(answer) ? answer : undefined
  const acceptsSelection = assistantHtmlEditSelection(text) || input.newUpload?.withoutText
  const cancels = assistantHtmlEditCancelled(text)
  if (!request && !choice && !acceptsSelection && !cancels) return undefined

  const reply = input.replyTo ? s.projectedMessage(input.replyTo) : undefined
  const preceding = input.replyUnavailable ? undefined : precedingOwnerMessage(s, message)
  const recent = preceding && isRecentAssistantChatMessage(message, preceding) ? preceding : undefined
  const pending = pendingHtmlEdit(s, message, agentId, [reply, recent])
  if (!request && !pending) return undefined
  const clear = () => {
    if (pending) s.db.prepare("UPDATE chat_turns SET request_json=json_remove(request_json,'$.pendingHtmlEdit') WHERE id=?").run(pending.id)
  }
  if (cancels && pending) {
    clear()
    return { taskId: undefined, turn: startTurn(), response: '好，这次先不改。' }
  }

  // An attached or quoted original takes precedence over nearby files. A
  // conflicting explicit filename is a reason to ask before doing any work.
  const directId = input.newUpload ? message.id : input.selectedFile ?? (reply?.files?.length ? reply.id : undefined)
  const review = !directId && !input.replyUnavailable && !request?.named && !choice &&
    (reply || request?.target !== 'unspecified') ? reviewedChatUpload(s, message, agentId, reply ?? recent) : undefined
  const selectedId = directId ?? review?.messageId
  const selectedName = input.newUpload?.filename ?? (selectedId && s.fileDocumentForMessage(selectedId, message.conversationId)?.metadata.filename)
  const namedIn = request?.named ? request.sourceText : !request ? choice : undefined
  const uploads = !selectedId && !input.replyUnavailable && (namedIn || request && !reply && (request.target !== 'unspecified' || request.implicitSource))
    ? assistantEditChatUploads(s, message, namedIn) : []
  const sameName = (filename: string) => filename.normalize('NFC').toLowerCase() === choice?.normalize('NFC').toLowerCase()
  const htmlUploads = uploads.filter(item => isAssistantHtmlFilename(item.filename) && (!choice || sameName(item.filename)))
  const selectedHtml = selectedName && isAssistantHtmlFilename(selectedName)
  if (!pending && request?.target !== 'html' && !selectedHtml && !htmlUploads.length) return undefined

  const turn = startTurn()
  const source = request ? message : pending!.source
  // Missing bytes or a revoked original cannot implicitly pick a different
  // version. A generic attachment reference also cannot choose within a mix
  // of different formats.
  const choices = selectedId ? [] : htmlUploads.flatMap(upload => {
    const original = assistantChatOriginal(s, message.conversationId, upload.messageId)?.metadata
    return original ? [original] : []
  })
  const original = selectedId && selectedHtml && (choice ? sameName(selectedName) : !namedIn || assistantEditNamesFile(namedIn, selectedName))
    ? assistantChatOriginal(s, message.conversationId, selectedId)?.metadata
    : !selectedId && htmlUploads.length === 1 && (request?.target !== 'file' || uploads.length === 1) ? choices[0] : undefined

  clear()
  const askForOriginal = (response: string) => {
    s.db.prepare("UPDATE chat_turns SET request_json=json_set(request_json,'$.pendingHtmlEdit',json(?)) WHERE id=?")
      .run(JSON.stringify({ sourceMessageId: source.id }), turn.id)
    return { taskId: undefined, turn, response }
  }
  if (!original) {
    const names = [...new Set(choices.map(option => option.filename))]
    const response = choices.length === 2 && names.length === 2
      ? `你想改「${names[0]}」还是「${names[1]}」？`
      : choices.length > 1 ? '你想改哪一版网页？可以直接引用对应的原文件。'
        : '你想改哪份网页？请发来 HTML 文件，或引用聊天里的原文件。'
    return askForOriginal(response)
  }

  if (original.byteLength > workbenchHtmlEditMaxBytes)
    return askForOriginal('这份网页超过了自动修改的大小限制。请发较小的 HTML 文件，或先把要修改的部分单独保存。')
  try {
    const upload = assistantChatOriginal(s, message.conversationId, original.messageId)
    if (!upload) fail('NOT_FOUND')
    readAssistantChatOriginal(upload)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return askForOriginal('这份网页原件目前无法读取。请重新发送 HTML 文件。')
  }

  const setup: AssistantWorkspaceSetup = {
    kind: 'document', requestId: randomUUID(),
    chatOriginal: { messageId: original.messageId, sha256: original.sha256, html: true },
    automaticEdit: { authorityMessageIds: source.id === message.id ? [source.id] : [source.id, message.id] },
  }
  const task = createActiveAssistantWork(s, {
    title: `网页修改 · ${original.filename}`.slice(0, 200), goal: source.text!,
    contactIds: [agentId], agentContactId: agentId,
  }, { turnId: turn.id, conversationId: source.conversationId, messageId: source.id }, setup)
  const response = assistantExecutionAwaitingApproval(s,task.id) ? assistantRiskApprovalReply : planningModelRuntime(s.db, s.c.actor, s.config).enabled
    ? '这份网页已排队，改好后把修订稿发在这里。'
    : '修改要求和原件已记下。请先在「我的 → 模型设置」启用默认模型。'
  return { taskId: task.id, turn, response }
}

export function assistantWorkspaceChat(s: ChatService, message: ChatMessage, agentId: string,
  replyTo: string | undefined, selectedFile: string | undefined, startTurn: () => AgentTurn, replyUnavailable = false,
  semanticKind?: 'document' | 'paper' | 'handoff', pendingOnly = false) {
  const text = message.text ?? ''
  const request = semanticKind ?? (pendingOnly ? undefined : assistantWorkspaceRequest(text)), continuation = assistantWorkspaceContinuation(text)
  const handoff = request === 'webpage' || request === 'handoff'
  const kind = handoff ? 'document' : request
  const parts = request === 'document' ? text.split(/[，,。；;\n]/u).filter(part => part.trim()) : []
  const originalAnswer = kind === 'document' ? parts[1] ?? '' : text
  const filename = assistantWorkspaceOriginalName(originalAnswer)
  const identifiesAttachment = (selectedFile || replyTo) && /^(?:(?:就)?(?:是|用|改|修改))?(?:这|上面(?:的)?)?(?:份|个)?(?:原件|文档|文件|附件)?[。！!]*$/u.test(text.replace(/^\s*>[^\n]*$/gmu, '').trim())
  if (!kind && !continuation && !filename && !identifiesAttachment) return undefined
  const preceding = !replyUnavailable && (!replyTo || handoff) ? precedingOwnerMessage(s, message) : undefined
  const target = replyTo ? s.projectedMessage(replyTo) : preceding
  let previous = relatedSetup(s, message, target)
  if (!kind && !(previous && (continuation || previous.setup.kind === 'document' && (filename || identifiesAttachment)))) return undefined
  if (kind && previous?.setup.kind !== kind) previous = undefined
  const setupKind = kind ?? previous!.setup.kind
  let turn: AgentTurn | undefined
  let chatOriginal: ChatOriginal | undefined, libraryOriginal: Original | undefined
  let goal = text
  if (handoff) {
    const recentPreceding = preceding && isRecentAssistantChatMessage(message, preceding) ? preceding : undefined
    if (!replyTo && !recentPreceding) previous = undefined
    const directlySelected = selectedFile ?? (replyTo && s.fileDocumentForMessage(replyTo, message.conversationId) ? replyTo : undefined)
    const legacy = request === 'handoff' && !previous ? unhandledWebpageRequest(s, message, agentId, target) : undefined
    const reviewTarget = legacy ? precedingOwnerMessage(s, legacy) : directlySelected ? recentPreceding : target
    const review = reviewedChatUpload(s, message, agentId, reviewTarget)
    const adjacent = !replyUnavailable && (!replyTo || legacy) ? adjacentAssistantChatUpload(s, legacy ?? message) : undefined
    const recentUpload = !adjacent || !legacy || isRecentAssistantChatMessage(message, s.projectedMessage(adjacent)) ? adjacent : undefined
    const upload = directlySelected ?? review?.messageId ?? recentUpload
    if (upload === message.id) turn = startTurn()
    if (!previous && directlySelected && recentPreceding) previous = relatedSetup(s, message, recentPreceding)
    const bound = previous && chatOriginalGrant(s, previous.setup, previous.group)?.metadata
    chatOriginal = upload ? assistantChatOriginal(s, message.conversationId, upload)?.metadata : !replyUnavailable ? bound : undefined
    const wantsWebpage = request === 'webpage' || !!legacy
    if (!chatOriginal || wantsWebpage && !isHtmlOriginal(chatOriginal)) {
      const file = wantsWebpage ? '要修改的网页文件' : '要带入工作台的文件'
      return { taskId: undefined, turn: turn ?? startTurn(), response: `请发送${file}，或直接引用聊天里的原件。` }
    }
    if (bound?.messageId !== chatOriginal.messageId || bound.sha256 !== chatOriginal.sha256) previous = undefined
    const priorInstructions = [review?.messageId === chatOriginal.messageId ? review.text : undefined, legacy?.text].filter(Boolean).join('\n\n')
    const available = 8000 - text.length - 2
    if (priorInstructions && available > 0) goal = `${priorInstructions.slice(0, available)}\n\n${text}`
  } else if (setupKind === 'document') {
    const namesLibrary = assistantWorkspaceNamesLibraryOriginal(originalAnswer)
    const replyFile = replyTo && s.fileDocumentForMessage(replyTo, message.conversationId)
    const upload = selectedFile ?? (replyFile ? replyTo : !replyTo && !replyUnavailable && kind ? adjacentAssistantChatUpload(s, message) : undefined)
    const old = previous?.setup
    if (upload === message.id) {
      if (!kind && (old?.chatOriginal || old?.original)) return undefined
      // A file supplied with this same instruction is indexed by the turn.
      turn = startTurn()
    }
    const chatFile = upload && !namesLibrary ? assistantChatOriginal(s, message.conversationId, upload)?.metadata : undefined
    const comparableName = (name: string) => name.normalize('NFC').toLowerCase()
    if (chatFile && (!filename || comparableName(filename) === comparableName(chatFile.filename))) chatOriginal = chatFile
    libraryOriginal = filename && !chatOriginal && !selectedFile && !replyUnavailable && (!upload || namesLibrary)
      ? new ResearchLibraryService(s.db, s.c.actor).namedAgentOriginal(agentId, filename) : undefined

    // Never put a replacement into a workspace that may already contain a
    // different original. A fresh creation command does not implicitly select
    // the prior task's document when the latest upload has no retained bytes.
    if (old?.chatOriginal || old?.original) {
      const sameOriginal = chatOriginal ? old.chatOriginal?.messageId === chatOriginal.messageId && old.chatOriginal.sha256 === chatOriginal.sha256
        : libraryOriginal ? old.original?.id === libraryOriginal.id && old.original.version === libraryOriginal.version && old.original.sha256 === libraryOriginal.sha256
          : !filename && !upload && (!kind || !!replyTo)
      if (!sameOriginal) {
        if (!kind) return undefined
        previous = undefined
      }
    }
  }
  turn ??= startTurn()
  const setup: AssistantWorkspaceSetup = previous?.setup ?? { kind: setupKind, requestId: randomUUID() }
  if (!setup.chatOriginal && !setup.original && (chatOriginal || libraryOriginal)) {
    if (chatOriginal) setup.chatOriginal = { messageId: chatOriginal.messageId, sha256: chatOriginal.sha256,
      ...(isHtmlOriginal(chatOriginal) ? { html: true } : {}) }
    else if (libraryOriginal) setup.original = { ...libraryOriginal, messageId: message.id }
    if (previous) {
      setup.requestId = randomUUID()
      delete setup.sourceImported
      saveSetup(s, previous.row, previous.doc)
    }
  }
  const filenameInTask = chatOriginal?.filename ?? (libraryOriginal
    ? new ResearchLibraryService(s.db, s.c.actor).pageSource(libraryOriginal.id, libraryOriginal.version).metadata.filename
    : previous && (chatOriginalGrant(s, setup, previous.group)?.metadata.filename ?? originalGrant(s, previous.doc, previous.group)?.filename))
  const title = handoff && filenameInTask ? `${isHtmlOriginal(chatOriginal) ? '网页修改' : '文件处理'} · ${filenameInTask}`.slice(0, 200)
    : setup.kind === 'paper' ? '论文写作' : '文档修改'
  const taskId = previous ? String(previous.row.id) : createActiveAssistantWork(s, {
    title, goal,
    contactIds: [agentId], agentContactId: agentId,
  }, { turnId: turn.id, conversationId: message.conversationId, messageId: message.id }, setup).id
  const response = setup.kind === 'document'
    ? !filenameInTask ? '要改哪份文档？'
      : setup.sourceImported ? `「${filenameInTask}」已在这项任务的工作区。`
        : `${previous || handoff ? '' : '文档修改任务建好了。'}工作台接手后会添加「${filenameInTask}」。`
    : setup.workspaceReady ? '论文写作工作区已创建，可以打开查看。' : '论文写作任务已创建，等待桌面工作台创建工作区。'
  return { taskId, response, turn }
}
