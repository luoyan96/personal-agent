import { randomUUID } from 'node:crypto'
import type { WorkbenchJob } from '@research-agent-platform/contracts'
import { workbenchHtmlEditMaxBytes } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { summarizeHtmlDelivery } from './assistant-html-delivery.js'
import { automaticEditTask, recordAssistantWorkspaceResult } from './assistant-workspace-setup.js'
import { readAssistantChatOriginal } from './assistant-chat-originals.js'
import { ApiError, fail } from './errors.js'
import { ResearchLibraryService } from './research-library.js'
import { assistantExecutionAwaitingApproval } from './assistant-workbench-authority.js'
import { publishedLearnedProvenance, recordedLearnedSkillUses, workbenchLearnedSkillsCurrent } from './learned-skill-context.js'
import { delegationPdfPages } from './assistant-workbench-intent.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { recordPersonalTaskChainPoint } from './task-chain.js'

type Failure = NonNullable<WorkbenchJob['failure']>
type BlockReason = Extract<Failure, 'unsupported_input' | 'missing_output' | 'invalid_output'>

function storedEdit(s: ChatService, taskId: string) {
  return s.db.prepare(`SELECT status, json_extract(document,'$.workspaceSetup.requestId') request_id,
    json_extract(document,'$.workspaceSetup.automaticEdit.delegation') delegation,
    json_extract(document,'$.resultMessageId') result_id
    FROM personal_work_tasks WHERE id=? AND owner_id=? AND json_type(document,'$.workspaceSetup.automaticEdit')='object'`)
    .get(taskId, s.c.actor.id)
}

function phase(s: ChatService, taskId: string, requestId: string) {
  return s.db.prepare("SELECT phase FROM work_executions WHERE kind='personal' AND task_id=? AND actor_id=? AND request_id=?")
    .get(taskId, s.c.actor.id, requestId)?.phase
}

export function automaticEditJob(s: ChatService, taskId: string): WorkbenchJob | undefined {
  const row = storedEdit(s, taskId)
  if (!row) return
  const requestId = String(row.request_id)
  const delegation = row.delegation ? JSON.parse(String(row.delegation)) as {format: WorkbenchJob['format']; outputFilename?: string} : undefined
  const format = delegation?.format ?? 'html'
  const base = { requestId, format, instructions: delegation ? '按原委托处理文件。' : '按原委托修改网页。',
    acceptanceCriteria: delegation ? `保存一份可打开的 ${format.toUpperCase()} 文件，满足本次委托。` : '保存一份修订后的 HTML 文件。',
    ...(delegation ? { delegation: true as const, ...(delegation.outputFilename ? { outputFilename: delegation.outputFilename } : {}) } : {}) }
  if (row.status === 'completed' || row.status === 'cancelled') return { ...base, status: row.status }
  try {
    const { doc, edit, chat, library } = automaticEditTask(s, taskId)
    if (row.result_id) return publishedLearnedProvenance(s.db,s.c.actor.id,recordedLearnedSkillUses(s.db,String(row.result_id)))
      ? {...base,status:'awaiting_review'} : {...base,status:'blocked',failure:'authority_changed'}
    if (!workbenchLearnedSkillsCurrent(s.db,s.c.actor.id,requestId)) return {...base,status:'blocked',failure:'authority_changed'}
    const run = phase(s, taskId, requestId)
    const failure = edit.failure ?? (run === 'failed' ? 'execution_failed' : run === 'stopped' ? 'execution_stopped' : undefined)
    if (failure) return { ...base, status: 'blocked', failure }
    const chatPages = chat && format !== 'html' ? s.fileDocumentForMessage(chat.metadata.messageId, doc.sourceConversationId!)?.pages : undefined
    const savedPages = edit.delegation?.chatPageNumbers
    let selection = savedPages
    let sourcePdfPages: number[] | undefined
    if (/\.pdf$/iu.test(chat?.metadata.filename ?? library?.filename ?? '')) {
      const instructions = doc.goal.split('\n\n仅供参照的原对话内容：\n', 1)[0]!
      const inferred = delegationPdfPages(instructions)
      if (!inferred || savedPages?.some(page => !Number.isInteger(page) || page < 1 || page > 200 ||
          inferred.length > 0 && !inferred.includes(page)) || savedPages && !savedPages.length && inferred.length)
        return {...base,status:'blocked',failure:'unsupported_input'}
      selection = savedPages ?? inferred
      sourcePdfPages = [...new Set(selection)]
    }
    const selectedPages = selection?.length ? chatPages?.filter(page => selection.includes(page.pageNumber)) : chatPages
    const excerpts = selectedPages?.length && selectedPages.length <= 3 && (!selection?.length || selectedPages.length === selection.length) &&
      selectedPages.every(page => page.text.trim() && page.text.length <= 2000) ? selectedPages : undefined
    return { ...base, instructions: doc.goal,
      ...(s.c.taskExecutionV1&&assistantExecutionAwaitingApproval(s,taskId)?{authorizationRequired:true as const}:{}),
      ...(chat ? { chatSource: chat.metadata } : {}), ...(excerpts?.length ? { chatSourceExcerpts: excerpts } : {}),
      ...(sourcePdfPages ? { sourcePdfPages } : {}),
      ...(library ? { sourceFiles: [{ id: library.id, version: library.version, sha256: library.sha256 }] } : {}),
      status: ['claimed', 'running', 'uncertain'].includes(String(run)) ? 'running' : 'pending_device' }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return { ...base, status: 'blocked', failure: 'authority_changed' }
  }
}

export function automaticEditJobs(s: ChatService, limit: number, allowDelegations = false) {
  const jobs: { taskId: string; requestId: string }[] = []
  if (limit < 1) return jobs
  const rows = s.db.prepare(`SELECT id FROM personal_work_tasks WHERE owner_id=? AND status='active'
    AND json_type(document,'$.workspaceSetup.automaticEdit')='object' AND json_extract(document,'$.resultMessageId') IS NULL
    AND (?=1 OR json_type(document,'$.workspaceSetup.automaticEdit.delegation') IS NULL)
    AND json_extract(document,'$.workspaceSetup.automaticEdit.failure') IS NULL ORDER BY updated_at,id`).iterate(s.c.actor.id, Number(allowDelegations))
  for (const row of rows) {
    const taskId = String(row.id), job = automaticEditJob(s, taskId)
    if (job && !assistantExecutionAwaitingApproval(s,taskId) && (job.status === 'pending_device' || job.status === 'running')) jobs.push({ taskId, requestId: job.requestId })
    if (jobs.length >= limit) break
  }
  return jobs
}

export function authorizeAutomaticEditExecution(s: ChatService, taskId: string, requestId: string, deviceId: string) {
  const job = automaticEditJob(s, taskId)
  if (!job) return
  if (assistantExecutionAwaitingApproval(s,taskId)) fail('FORBIDDEN')
  if (job.requestId !== requestId || !['running', 'pending_device'].includes(job.status)) fail('FORBIDDEN')
  const { setup, chat, library, edit } = automaticEditTask(s, taskId)
  if (setup.lease?.deviceId !== deviceId || (chat || library) && !setup.sourceImported || edit.delegation && !setup.workspaceReady ||
      job.format === 'html' && (chat?.metadata.byteLength ?? library?.byteLength ?? 0) > workbenchHtmlEditMaxBytes) fail('FORBIDDEN')
  return job
}

export function retryAutomaticEdit(s: ChatService, taskId: string, messageId: string) {
  const job = automaticEditJob(s, taskId)
  if (job?.status !== 'blocked' || !['execution_failed', 'execution_stopped', 'missing_output', 'invalid_output'].includes(job.failure ?? '') ||
      assistantExecutionAwaitingApproval(s, taskId)) return false
  const { row, doc, setup, edit, group } = automaticEditTask(s, taskId)
  if (doc.resultMessageId || setup.requestId !== job.requestId) return false
  const message = s.projectedMessage(messageId)
  if (message.origin !== 'human' || message.senderContactId !== s.human().id || message.conversationId !== group.id || isMessageRetracted(s, messageId)) return false
  if (edit.failureMessageId) edit.priorFailureMessageIds = [...(edit.priorFailureMessageIds ?? []), edit.failureMessageId]
  edit.authorityMessageIds = [...new Set([...edit.authorityMessageIds, messageId])]
  delete edit.failureMessageId
  delete edit.failure
  setup.requestId = randomUUID()
  delete setup.lease
  delete setup.workspaceReady
  delete setup.sourceImported
  const version = Number(row.version) + 1
  s.db.prepare('UPDATE personal_work_tasks SET document=?,version=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(doc), version, new Date(s.clock()).toISOString(), taskId)
  recordPersonalTaskChainPoint(s.db, { ownerId: s.c.actor.id, actorId: s.c.actor.id, taskId, action: 'run_requested',
    fromStatus: 'blocked', toStatus: 'ready', sourceKind: 'personal_task', sourceId: taskId, sourceVersion: version,
    unitSourceVersion: version, detail: '重试原文件委托', messageRef: { id: messageId, label: '重试请求' } })
  return true
}

export function recordAutomaticEditOutcome(s: ChatService, taskId: string, requestId: string, reason: BlockReason) {
  const { row, doc, setup, edit, chat, library } = automaticEditTask(s, taskId)
  if (doc.resultMessageId || edit.failure || setup.requestId !== requestId) fail('INVALID_STATE')
  const run = phase(s, taskId, requestId)
  if (reason === 'unsupported_input' ? edit.delegation
    ? !chat && !library || run !== undefined
    : !chat || chat.metadata.byteLength <= workbenchHtmlEditMaxBytes
    : run !== 'finished') fail('INVALID_STATE')
  edit.failure = reason
  s.db.prepare('UPDATE personal_work_tasks SET document=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(doc), new Date(s.clock()).toISOString(), row.id!)
  edit.failureMessageId = recordAssistantWorkspaceResult(s, row, reason === 'unsupported_input'
    ? edit.delegation ? '工作台未能读取委托范围内的原件。请核对指定页码，或用范围更小、可提取文字的文件重新委托。'
      : '网页文件超过了自动修改的大小限制。可以打开任务继续处理。'
    : '这次没有生成可交付的文件。回复「重试」可以在原任务再试。')
  s.db.prepare('UPDATE personal_work_tasks SET document=? WHERE id=?').run(JSON.stringify(doc), row.id!)
  return automaticEditJob(s, taskId)!
}

export function notifyAutomaticEditFailure(s: ChatService, taskId: string, requestId: string) {
  if (!storedEdit(s, taskId)) return
  try {
    const { row, doc, setup, edit } = automaticEditTask(s, taskId)
    if (setup.requestId !== requestId || doc.resultMessageId || edit.failureMessageId) return
    edit.failureMessageId = recordAssistantWorkspaceResult(s, row,
      '这次处理没有完成，还没有交付文件。回复「重试」可以在原任务再试。')
    s.db.prepare('UPDATE personal_work_tasks SET document=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(doc), new Date(s.clock()).toISOString(), row.id!)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
  }
}

export function recordAutomaticEditResult(s: ChatService, taskId: string, requestId: string, locator: string, executionNote: string) {
  if (!workbenchLearnedSkillsCurrent(s.db,s.c.actor.id,requestId)) fail('FORBIDDEN')
  const { row, doc, setup, edit, chat, library: libraryOriginal } = automaticEditTask(s, taskId)
  if (doc.resultMessageId || setup.requestId !== requestId || (chat || libraryOriginal) && !setup.sourceImported ||
    phase(s, taskId, requestId) !== 'finished') fail('INVALID_STATE')
  const [, id, version, digest] = /^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/.exec(locator) ?? []
  const original = chat?.metadata ?? libraryOriginal
  if (!id || original?.sha256 === digest) fail('VALIDATION_ERROR')
  const library = new ResearchLibraryService(s.db, s.c.actor, s.config.blobRoot)
  const format = edit.delegation?.format ?? 'html'
  const metadata = library.pageSource(id, Number(version)).metadata
  if (edit.delegation?.outputFilename && edit.delegation.outputFilename !== metadata.filename) fail('VALIDATION_ERROR')
  if (format === 'html' && (!original || Math.max(original.byteLength, metadata.byteLength) > workbenchHtmlEditMaxBytes)) fail('VALIDATION_ERROR')
  const result = library.content(id, Number(version))
  if (format !== 'html') return recordAssistantWorkspaceResult(s, row, `「${result.file.filename.slice(0, 125)}」已交回，可以下载查看。`)
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let summary: string
  try {
    const html = decode.decode(result.bytes)
    if (html.includes('\0') || !/<[a-z][a-z0-9-]*(?:\s|\/?>)/i.test(html)) fail('VALIDATION_ERROR')
    const originalBytes = chat ? readAssistantChatOriginal(chat) : library.content(libraryOriginal!.id, libraryOriginal!.version).bytes
    summary = summarizeHtmlDelivery(decode.decode(originalBytes), html, executionNote)
  } catch (error) {
    if (error instanceof ApiError) throw error
    fail('VALIDATION_ERROR')
  }
  return recordAssistantWorkspaceResult(s, row, summary)
}
