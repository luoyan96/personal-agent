import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { AgentTurn, ChatMessage, Conversation } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import type { ChatService, TurnInput } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { connectionRow } from './agent-connections.js'
import { assistantFileRetryRequest, assistantFileWorkCandidate, assistantFileWorkCandidates, relativeFileRevision, resumeAssistantFileWork } from './assistant-file-continuation.js'
import { personalFileDelegationRequest, unquotedOwnerText } from './assistant-workbench-intent.js'
import { assertAssistantProjectSources, assistantProject, assistantProjectEntryState, resolveAssistantProjectDecision, stopAssistantProjectFollowup } from './assistant-projects.js'
import { projectBlockerText, projectReportLabel, workbenchBlockerText } from './assistant-project-result.js'
import { ApiError, fail } from './errors.js'
import { memorySettings } from './personal-memories.js'
import { parts } from './personal-time.js'
import { resumeTopicContext } from './topic-context.js'
import { resumeOwnedTopic } from './assistant-topics.js'
import { personalWork } from './workspace.js'
import { relatedScore } from './dialogue-context.js'
import { ownerIntakeEvidence } from './assistant-intake.js'

type Kind = 'project' | 'file' | 'topic' | 'work' | 'research'
type Intent = 'continue' | 'status' | 'stop'
type Reference = {
  kind: Kind; id: string; title: string; aliases?: string[]; commitmentId?: string; deliveryMessageId?: string
}

export type AssistantContinuationState = {
  requestMessageId: string
  intent: Intent
  options: Reference[]
  inputRequired?: true
  semantic?: true
  // Set only by the deterministic pending-selection handler after a real owner
  // message chooses an option, never by model output.
  selected?: Reference
}

export type AssistantTopicResume = { id: string; fingerprint: string; requestMessageId: string }

type Candidate = Reference & {
  at: string[]; messageIds: string[]; status: string; workTaskId?: string; turnId?: string
  previousTaskId?: string
}

type Authorization = {
  original: ChatMessage
  clarificationTurnId?: string
  instructions?: string
  semantic?: true
}

type StartTurn = (input?: Pick<TurnInput, 'assistantContinuation' | 'assistantTopicResume'>) => AgentTurn
type Outcome = { turn: AgentTurn; response?: string; taskId?: string }

const day = 86_400_000
const askLifetime = 2 * day
const listLimit = 64
const unavailable = '这项工作的原记录已无法读取。可以发来任务名称，或引用一条仍可访问的原消息。'
const absent = '我没找到能确认的原任务或话题。可以发来名称，或引用原来的消息。'
const resumeVerb = /继续|接着|接下去|接上|续做|续办|续上|恢复|重新跑|重试|再试(?:一(?:次|下))?|接手|往下(?:做|推|办)|\b(?:continue|resume|carry on|pick up|retry)\b/iu
const past = /昨天|昨日|昨晚|前天|今天|今日|上次|上回|之前|先前|前几天|前一次|昨儿|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}-\d{1,2}-\d{1,2}|\b(?:yesterday|today|previous|last time|before)\b/iu
const demonstrative = /(?:那|这)(?:一|个|项|件|份|版|条)|原(?:来|先|来的)|\b(?:that|the previous|the same)\b/iu
const statusRequest = /进度|做到哪|做得怎样|状态|怎么样|有什么进展|还缺什么|卡在|做完了吗|\b(?:progress|status|how far)\b/iu
const revision = /改(?:成|为|一下|完|稿|版|动)?|修(?:订|改|一下)|调整|润色|删掉|补充|补上|添加|更换|替换|换成|加上|\b(?:revise|edit|change|remove|add|replace)\b/iu
const stopRequest = /(?:别|不要|不用|不必|无需|不需要|停止|取消)(?:再)?(?:提醒我?|催我?|跟进提醒)|暂停.{0,12}(?:提醒|跟进通知)|\b(?:stop (?:sending )?reminders|(?:don't|do not) remind me)\b/iu
const quotedOrHypothetical = /^(?:如果|假设|比如|例如|引用|转述|为什么|你觉得|我(?:昨天|上次|之前)?(?:说|听说|在考虑)|(?:他|她|对方|同事)(?:说|让我|问)|[>])|\b(?:hypothetically|if you|for example)\b/iu
const negatedAction = /(?:别|不要|不用|无需|暂不|停止|取消|算了|不必|不需要)\s*(?:再|先|继续|接着|去|重新)?\s*(?:继续|接着|恢复|重试|做|推进|改|停止|取消|暂停)|\b(?:don't|do not|no need to)\s+(?:continue|resume|retry|stop|edit)\b/iu
const politeRequest = /^(?:请|麻烦|帮我|能不能帮我|能否帮我|可以帮我|可否帮我)|^(?:please|could you|can you)\b/iu
const discussionOnly = /怎么|怎样|如何|是否|要不要|该不该|有必要|值不值得|(?:我|我们)(?:自己)?(?:准备|打算|会|将|计划|已经在)\s*(?:继续|接着|重试)|\b(?:how|should we|should i|whether|i plan to|i will)\b/iu
const topicKinds = { project: '项目', work: '任务', file: '文件任务', topic: '话题', research: '研究任务' }

const keyOf = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const clip = (text: string) => projectReportLabel(text).replace(/[\[\]<>]/gu, '')
const localDay = (at: number, zone: string) => {
  const { year, month, day: date } = parts(at, zone)
  return Date.UTC(year, month - 1, date)
}

function referencedDay(text: string, now: number, zone: string) {
  const written = /(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(text) ?? /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/u.exec(text)
  if (written) {
    const year = written[1] ? Number(written[1]) : parts(now, zone).year
    const month = Number(written[2]), date = Number(written[3])
    const at = new Date(Date.UTC(year, month - 1, date))
    return at.getUTCFullYear() === year && at.getUTCMonth() + 1 === month && at.getUTCDate() === date ? at.getTime() : NaN
  }
  if (/前天|day before yesterday/iu.test(text)) return localDay(now, zone) - 2 * day
  if (/昨天|昨日|昨晚|昨儿|yesterday/iu.test(text)) return localDay(now, zone) - day
  if (/今天|今日|today/iu.test(text)) return localDay(now, zone)
}

function intentOf(text: string, hasReply: boolean): Intent | undefined {
  const owner = unquotedOwnerText(text)
  const directive = owner.split(/[。！；;\n]/u).find(Boolean)?.trim() ?? ''
  const first = directive.split(/[，,]/u)[0]!.trim()
  if (!directive || quotedOrHypothetical.test(first) || negatedAction.test(first) ||
      /^(?:明天|后天|下周|每天|每周|下个月)\s*.{0,18}(?:提醒|跟进)|[，,。;；]\s*(?:但|不过)?\s*(?:只是引用|只是举例|不要做|别做|不是真的)/u.test(owner)) return
  if (/[？?]\s*$/u.test(directive) && !politeRequest.test(first)) {
    return statusRequest.test(directive) ? 'status' : undefined
  }
  if (stopRequest.test(directive)) return 'stop'
  if (statusRequest.test(directive)) return 'status'
  if (discussionOnly.test(first)) return
  if (resumeVerb.test(directive)) return 'continue'
  if (hasReply && relativeFileRevision(owner)) return 'continue'
  if ((hasReply || past.test(directive) || demonstrative.test(directive)) && revision.test(directive)) return 'continue'
}

function titleMatch(text: string, item: Reference): number {
  const raw = text.trim()
  if (raw === item.id) return 4
  const writing = keyOf(text)
  if (writing.length < 2) return 0
  return Math.max(0, ...[item.title, ...(item.aliases ?? [])].map(name => {
    const normalized = keyOf(name)
    if (writing === normalized) return 4
    if (normalized.length >= 2 && writing.includes(normalized)) return 3
    return writing.length >= 3 && normalized.includes(writing) ? 1 : 0
  }))
}

function detailText(text: string, item: Reference, isChoice: boolean) {
  const clauses = text.split(/[，,。；;\n]/u).map(part => part.trim()).filter(Boolean)
  if (clauses.length > 1 &&
      (resumeVerb.test(clauses[0]!) || isChoice && titleMatch(clauses[0]!, item) || optionNumber(clauses[0]!) !== undefined)) {
    return text.trim().slice(text.trim().indexOf(clauses[0]!) + clauses[0]!.length).replace(/^[，,。；;\s]+/u, '')
  }
  const directed = /(?:继续|接着|往下)\s*((?:按照|按|使用|用|根据|选用|采用)[^\n。！？!?]{2,})/u.exec(text)?.[1]
  if (directed && unquotedOwnerText(text, true).includes(directed)) return directed
  if (!isChoice && (revision.test(unquotedOwnerText(text)) || item.kind === 'file' && relativeFileRevision(text))) return text
}

function quotedName(text: string) {
  const quote = /[「『“《]([^」』”》]+)[」』”》]|"([^"\n]+)"|\x60([^\x60\n]+)\x60/u.exec(text)
  if (quote && !/(?:改成|改为|换成|换为|替换成|写成|加上|补上|删掉|新增|标题|正文)\s*$/u.test(text.slice(0, quote.index)))
    return quote.slice(1).find(Boolean)
}

function mentionedName(text: string) {
  const name = text.trim().replace(/(?:把|将)(?:第.{1,6}(?:段|页|节|行|句)|标题|正文|段落|颜色|页眉|页脚|措辞|背景|内容).*$/u, '')
    .replace(past, '').replace(demonstrative, '').replace(resumeVerb, '').replace(statusRequest, '').replace(stopRequest, '')
    .replace(/^(?:请(?:你)?|麻烦(?:你)?|帮我|替我)?\s*(?:把|将|查看|看看|想知道|告诉我)?\s*(?:做的|聊的|聊到的|说的|说过的|讨论的|提到的|处理的|弄的|跟进的|安排的|定的)?\s*的?\s*/u, '')
    .replace(/^(?:做|弄|推进|处理|改|写|聊|整理|研究|跟进|大概|现在|进展)\s*/u, '')
    .replace(/(?:继续|接着|往下|做|办|弄|改|吧|一下|那一?[个项件份条]|项目|任务|话题|文件|的|呢|现在|先|再|了|还有必要|还有|有什么|到哪里|please|work on|\s|[。！!?？])+\s*$/iu, '').trim()
  return keyOf(name).length >= 2 ? name : undefined
}

function inputAnswer(text: string, tiedReply: boolean) {
  const answer = unquotedOwnerText(text, true)
  if (answer.length < 4 || quotedOrHypothetical.test(answer) || negatedAction.test(answer) ||
      /^(?:算了|不用了|不了|暂时不|稍后再|换个|换一|新的话题|今天吃|来聊|另外|顺便)|[？?]$/u.test(answer)) return false
  // A clarification answer can be compact, but should contain a decision,
  // a constraint, or concrete data before it is treated as execution input.
  return /^(?:补充|补上|纠正|更正|确认|实际|数据|资料|原稿|原文|字段|样本|要求|负责人|采用|使用|改用|用|按|改成|决定|就选|选用|选择|先做|不要加入|保留|需要补)|[：:]\s*[\p{L}\p{N}]|\d+\s*(?:例|组|条|次|份|%)|\b(?:use|choose|keep|confirm|the input is|correction)\b/iu.test(answer) ||
    tiedReply && /^(?:是|选|要)\s*[\p{L}\p{N}]{3,}$/u.test(answer)
}

function fileInputAnswer(text: string, tiedReply: boolean) {
  const answer = unquotedOwnerText(text, true)
  return relativeFileRevision(answer) || revision.test(answer) && (tiedReply ||
    /标题|正文|段落|第.{1,6}(?:段|页|行|节|句)|文稿|文件|页眉|页脚|字体|颜色|版面|排版|措辞|格式|图表|内容/u.test(answer))
}

function ownerSource(s: ChatService, id: string, conversationId: string) {
  if (isMessageRetracted(s, id)) return
  try {
    const message = s.projectedMessage(id)
    if (message.conversationId === conversationId && message.origin === 'human' && message.senderContactId === s.human().id) return message
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
  }
}

function storedWorkReference(s: ChatService, conversationId: string, replyTo: string) {
  return !!s.db.prepare(`SELECT 1 FROM chat_turns WHERE owner_id=? AND conversation_id=?
    AND (json_extract(document,'$.inputMessageId')=? OR json_extract(document,'$.outputMessageId')=?)
    AND json_extract(request_json,'$.assistantReceipt.kind') IN ('delegate','work_task')
    UNION SELECT 1 FROM assistant_project_events e JOIN assistant_projects p ON p.id=e.project_id
      WHERE p.owner_id=? AND p.conversation_id=? AND e.message_id=?
    UNION SELECT 1 FROM idempotency_results i JOIN personal_work_tasks w ON w.id=i.resource_id AND w.owner_id=i.actor_id
      WHERE i.actor_id=? AND w.conversation_id=? AND i.command='submitPersonalWorkResult'
      AND json_extract(i.response_json,'$.data.result.messageId')=?
    UNION SELECT 1 FROM personal_work_tasks WHERE owner_id=? AND json_extract(document,'$.sourceConversationId')=? AND (
      json_extract(document,'$.sourceMessageId')=? OR json_extract(document,'$.resultMessageId')=?
      OR json_extract(document,'$.workspaceSetup.automaticEdit.resultMessageId')=?
      OR json_extract(document,'$.workspaceSetup.automaticEdit.failureMessageId')=?)
    LIMIT 1`).get(s.c.actor.id, conversationId, replyTo, replyTo, s.c.actor.id, conversationId, replyTo,
      s.c.actor.id, conversationId, replyTo, s.c.actor.id, conversationId, replyTo, replyTo, replyTo, replyTo)
}

function visibleProject(s: ChatService, id: string, conversationId: string): Candidate | undefined {
  const row = s.db.prepare('SELECT source_message_id,source_turn_id,document FROM assistant_projects WHERE id=? AND owner_id=? AND conversation_id=?')
    .get(id, s.c.actor.id, conversationId)
  if (!row || !ownerSource(s, String(row.source_message_id), conversationId)) return
  assertAssistantProjectSources(s, id)
  const project = assistantProject(s, id)
  const eventMessageIds = s.db.prepare('SELECT message_id FROM assistant_project_events WHERE project_id=? AND message_id IS NOT NULL ORDER BY rowid DESC LIMIT ?')
    .all(id, listLimit).map(event => String(event.message_id))
  const output = s.db.prepare("SELECT json_extract(document,'$.outputMessageId') id FROM chat_turns WHERE id=? AND owner_id=? AND conversation_id=?")
    .get(row.source_turn_id!,s.c.actor.id,conversationId)?.id
  return { kind: 'project', id, title: project.title, aliases: [project.workTaskId, ...project.commitments.map(c => c.title)],
    messageIds: [String(row.source_message_id), ...(typeof output==='string'?[output]:[]), ...eventMessageIds], at: [project.createdAt, project.updatedAt],
    status: project.status, workTaskId: project.workTaskId }
}

function visibleWork(s: ChatService, id: string, conversationId: string): Candidate | undefined {
  const row = s.db.prepare(`SELECT document,source_turn_id FROM personal_work_tasks WHERE id=? AND owner_id=?
    AND NOT EXISTS(SELECT 1 FROM assistant_projects WHERE work_task_id=?)
    AND json_extract(document,'$.personalTodo') IS NULL`).get(id, s.c.actor.id, id)
  if (!row) return
  const work = personalWork(s, id)
  if (!work.sourceMessageId || !ownerSource(s, work.sourceMessageId, conversationId) || work.summaryOnly) return
  const original = s.db.prepare('SELECT request_json FROM chat_turns WHERE id=? AND owner_id=?').get(row.source_turn_id!, s.c.actor.id)
  const sourceIds = original ? (JSON.parse(String(original.request_json)) as TurnInput).continuous?.messageIds : undefined
  if (sourceIds?.some(sourceId => !ownerSource(s, sourceId, conversationId))) return
  const related = JSON.parse(String(row.document)) as { workspaceSetup?: unknown }
  if (related.workspaceSetup) return // Native workspace records use the file-specific authority checks.
  const relayIds = work.turnId ? s.db.prepare(`SELECT m.id FROM chat_messages m
    JOIN chat_turns t ON t.id=json_extract(m.document,'$.turnId')
    WHERE t.id IN (SELECT source_turn_id FROM personal_work_tasks WHERE id=?) AND m.conversation_id=?`)
    .all(id, conversationId).map(value => String(value.id)) : []
  return { kind: 'work', id, title: work.title, status: work.status, workTaskId: id, turnId: work.turnId ?? undefined,
    messageIds: [work.sourceMessageId, ...relayIds], at: [work.createdAt, work.updatedAt] }
}

function visibleResearch(s: ChatService, id: string): Candidate | undefined {
  if (s.c.taskRow(id).access !== 'full') return
  const task = s.c.task(id)
  return { kind: 'research', id, title: task.title, status: task.status, workTaskId: id, messageIds: [], at: [task.createdAt] }
}

function visibleTopic(s: ChatService, agentId: string, id: string): Candidate | undefined {
  const topic = resumeTopicContext(s, agentId, id)
  if (!topic) return
  const row = s.db.prepare('SELECT state,created_at,updated_at,last_active_at FROM assistant_topics WHERE id=?').get(id)!
  const references = s.db.prepare(`SELECT message_id FROM assistant_topic_memory_sources WHERE topic_id=?
    UNION SELECT source_id FROM assistant_topic_entries WHERE topic_id=? AND source_kind='message' AND status='active'
    LIMIT ?`).all(id, id, listLimit)
  return { kind: 'topic', id, title: topic.title, status: String(row.state),
    messageIds: references.map(source => String(source.message_id)), at: [String(row.created_at), String(row.last_active_at)] }
}

type FileCandidate = ReturnType<typeof assistantFileWorkCandidates>[number]
function fileCandidate(file: FileCandidate): Candidate {
  return { kind: 'file', id: file.taskId, title: file.title, aliases: file.filename ? [file.filename] : [],
    workTaskId: file.taskId, deliveryMessageId: file.deliveryMessageId, previousTaskId: file.previousTaskId,
    messageIds: [file.sourceMessageId, file.deliveryMessageId, file.failureMessageId].filter(id => id !== undefined),
    at: [file.createdAt, file.updatedAt, ...(file.deliveryAt ? [file.deliveryAt] : [])], status: file.status }
}

function access<T>(read: () => T): T | undefined {
  try { return read() } catch (error) { if (!(error instanceof ApiError)) throw error }
}

function readCandidate(s: ChatService, message: ChatMessage, agentId: string, ref: Reference): Candidate | undefined {
  const candidate = access(() => {
    switch (ref.kind) {
      case 'project': return visibleProject(s, ref.id, message.conversationId)
      case 'work': return visibleWork(s, ref.id, message.conversationId)
      case 'research': return visibleResearch(s, ref.id)
      case 'topic': return visibleTopic(s, agentId, ref.id)
      case 'file': {
        const file = assistantFileWorkCandidate(s, message, agentId, { taskId: ref.id, deliveryMessageId: ref.deliveryMessageId })
        return file && fileCandidate(file)
      }
    }
  })
  return candidate && { ...candidate, commitmentId: ref.commitmentId }
}

function candidateSet(s: ChatService, message: ChatMessage, agentId: string, replyTo: string | undefined, intent: Intent, named: boolean) {
  const files = intent === 'stop' ? [] : assistantFileWorkCandidates(s, message, agentId).map(fileCandidate)
  if (intent !== 'stop' && replyTo) {
    const file = assistantFileWorkCandidate(s, message, agentId, { referenceMessageId: replyTo })
    if (file) {
      const matched = fileCandidate(file)
      return [{ ...matched, messageIds: [...matched.messageIds, replyTo] }]
    }
  }
  const projectIds = s.db.prepare(`SELECT p.id FROM assistant_projects p WHERE p.owner_id=? AND p.conversation_id=?
    ORDER BY CASE WHEN p.source_message_id=? OR EXISTS(SELECT 1 FROM assistant_project_events e WHERE e.project_id=p.id AND e.message_id=?) OR
      EXISTS(SELECT 1 FROM chat_turns t WHERE t.id=p.source_turn_id AND t.owner_id=p.owner_id AND t.conversation_id=p.conversation_id AND json_extract(t.document,'$.outputMessageId')=?)
      THEN 0 ELSE 1 END,
      p.updated_at DESC,p.id LIMIT ?`).all(s.c.actor.id, message.conversationId, replyTo ?? null, replyTo ?? null, replyTo ?? null,listLimit)
  const projects = projectIds.map(row => access(() => visibleProject(s, String(row.id), message.conversationId))).filter(value => value !== undefined)
  if (intent === 'stop') return projects
  const work = s.db.prepare(`SELECT id FROM personal_work_tasks WHERE owner_id=? AND json_extract(document,'$.sourceConversationId')=?
    AND json_extract(document,'$.personalTodo') IS NULL AND json_extract(document,'$.workspaceSetup') IS NULL
    AND NOT EXISTS(SELECT 1 FROM assistant_projects WHERE work_task_id=personal_work_tasks.id)
    ORDER BY CASE WHEN json_extract(document,'$.sourceMessageId')=? THEN 0 ELSE 1 END,updated_at DESC,id LIMIT ?`)
    .all(s.c.actor.id, message.conversationId, replyTo ?? null, listLimit)
    .map(row => access(() => visibleWork(s, String(row.id), message.conversationId))).filter(value => value !== undefined)
  const topics = s.db.prepare(`SELECT id FROM assistant_topics t WHERE owner_id=? AND assistant_id=? AND state IN ('active','paused')
    ORDER BY CASE WHEN EXISTS(SELECT 1 FROM assistant_topic_memory_sources source WHERE source.topic_id=t.id AND source.message_id=?) THEN 0 ELSE 1 END,
      last_active_at DESC,id LIMIT ?`).all(s.c.actor.id, agentId, replyTo ?? null, listLimit)
    .map(row => visibleTopic(s, agentId, String(row.id))).filter(value => value !== undefined)
  const visibility = s.c.visible('mine')
  const research = named ? s.db.prepare(`SELECT t.id ${visibility.sql} AND acl.access='full'
    ORDER BY t.created_at DESC,t.id LIMIT ?`).all(...visibility.values, listLimit)
    .map(row => access(() => visibleResearch(s, String(row.id)))).filter(value => value !== undefined) : []
  return [...files, ...projects, ...work, ...topics, ...research]
}

function optionNumber(text: string) {
  const match = /^(?:选(?:择)?\s*|第\s*|#\s*)?([1-8一二三四五六七八])(?:\s*(?:号|项|个|条))?$/u.exec(text.trim())
  if (match) return Number(match[1]) || '一二三四五六七八'.indexOf(match[1]!) + 1
}

function promptFor(options: Reference[], suffix = '回复编号或名称即可。') {
  const seen = new Set<string>()
  const onlyVersions = options.every(option => option.kind === 'file' && option.deliveryMessageId)
  const labelFor = (item: Reference) => onlyVersions ? clip(item.aliases?.[0] ?? item.title) : clip(item.title)
  return `${onlyVersions ? '你想改哪一版文件？' : '你指的是哪一项？'}\n${options.map((option, index) => {
    const label = `${onlyVersions ? '' : topicKinds[option.kind]}「${labelFor(option)}」`
    const duplicate = seen.has(label) || options.some(other => other !== option && other.kind === option.kind && labelFor(other) === labelFor(option))
    seen.add(label)
    return `${index + 1}. ${label}${duplicate ? `（${(option.commitmentId ?? option.id).slice(0, 8)}）` : ''}`
  }).join('\n')}\n${suffix}`
}

function reference(candidate: Candidate): Reference {
  const { kind, id, title, aliases, commitmentId, deliveryMessageId } = candidate
  return { kind, id, title, aliases, commitmentId, deliveryMessageId }
}

const continuationKey = (item: Reference) => `${item.kind}:${item.id}`

/** Offer only records that the current owner could actually select. The model
 * chooses identifiers by meaning. Its choices never authorize a mutation. */
export function ownerContinuationCandidates(s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput, currentText: string) {
  const message = ownerSource(s, turn.inputMessageId, group.id)
  if (!message || !input.dailyChat || group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id) return []
  const reply = s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id=?').get(message.id)
  const replyTo = reply ? String(reply.reply_to_id) : undefined
  if (replyTo && isMessageRetracted(s, replyTo)) return []
  const candidates = candidateSet(s, message, turn.agentContactId, replyTo, 'continue', true)
    .filter(item => !replyTo || item.messageIds.includes(replyTo))
  const latest = (item: Candidate) => [...item.at].sort().at(-1) ?? ''
  const ranked = candidates.map(item => ({ item, score: titleMatch(currentText, item) * 10 + relatedScore([item.title, ...(item.aliases ?? [])].join(' '), currentText) }))
    .sort((a,b) => b.score - a.score || latest(b.item).localeCompare(latest(a.item)))
  const recent = [...candidates].sort((a,b) => latest(b).localeCompare(latest(a)))
  // Keep a separate nonlexical lane, including older records. Deduplicate by
  // stable key because a file task may have multiple delivery references.
  const older = recent.filter((_,index) => index >= 8 && (index === recent.length - 1 || index % 8 === 0))
  const offered = new Map<string, Candidate>()
  for (const candidate of [...ranked.slice(0,8).map(value => value.item), ...recent.slice(0,8), ...older, ...recent]) {
    if (!offered.has(continuationKey(candidate))) offered.set(continuationKey(candidate), candidate)
    if (offered.size >= 24) break
  }
  return [...offered.entries()].map(([id,item]) => ({ id, kind:item.kind, title:item.title, status:item.status, dates:item.at,
    replyTarget: !!replyTo && item.messageIds.includes(replyTo) }))
}

// The model can recognize a request to pick up or stop an existing activity
// without knowing any of its authoritative identifiers. It may trigger a
// bounded clarification only. Selecting an option still follows the existing
// pending-selection path and rechecks the original owner message and record.
export function semanticAssistantContinuation(s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput,
  route: {kind: string; query?: string; continuationIds?: string[]; evidence?: string}): {text: string} | undefined {
  if (route.kind !== 'continue' && route.kind !== 'stop' || group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id ||
      group.members.filter(member => member.status === 'joined').length !== 2 || group.id !== turn.conversationId || !input.dailyChat ||
      input.externalAgent || input.delegatedByTurnId || input.fileSource || input.fileDocument || input.pageContext || input.assistantTopicResume ||
      input.workTaskId || input.projectExecution || input.purpose || input.skill || input.context?.length) return
  const agent = s.joinedAgent(group, turn.agentContactId)
  if (agent.identity.kind !== 'personal_agent' || agent.identity.ownerMemberId !== s.c.actor.id || agent.profile.role !== 'coordinator' ||
      agent.agentRuntime || connectionRow(s, agent.id)?.configured === 1) return
  const message = ownerSource(s, turn.inputMessageId, group.id)
  if (!message?.text || quotedOrHypothetical.test(message.text) || negatedAction.test(message.text) ||
      !route.evidence || !ownerIntakeEvidence(s,group,turn,input,route.evidence,true)) return
  const ownerText = unquotedOwnerText(message.text)
  const query = route.query?.trim() ?? ''
  const reply = s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id=?').get(message.id)
  const replyTo = reply ? String(reply.reply_to_id) : undefined
  // A reply to ordinary dialogue is still ordinary dialogue. Only currently
  // visible stored-work references qualify for continuation options.
  if (replyTo && isMessageRetracted(s, replyTo)) return
  if (!replyTo && !query && !past.test(ownerText) && !route.continuationIds?.length) return
  const now = s.clock(), zone = memorySettings(s).timeZone, date = referencedDay(ownerText, now, zone)
  const candidates = candidateSet(s, message, agent.id, replyTo, route.kind, !!query || !!route.continuationIds?.length)
  const scored = candidates.filter(item => {
    if (route.kind === 'stop' && ['completed', 'cancelled'].includes(item.status)) return false
    if (replyTo) return item.messageIds.includes(replyTo)
    // Explicit model-selected IDs are made from the offered, visible records.
    // Only the older query-only format falls back to literal date matching.
    return !!route.continuationIds || date === undefined || item.at.some(value => localDay(Date.parse(value), zone) === date)
  }).map(item => ({ item, score: query ? titleMatch(query, item) * 10 + relatedScore([item.title, ...(item.aliases ?? [])].join(' '), query) : 0 }))
  // A resolved, named query must not expand to unrelated recent work when
  // no title matches. A reply, an explicit date or an unnamed request about
  // recent work can supply bounded clarification options.
  const selectedIds = route.continuationIds && new Set(route.continuationIds)
  const relevant = scored.filter(({ item, score }) => selectedIds ? selectedIds.has(continuationKey(item)) : replyTo || score > 0 || !query && item.kind !== 'research' &&
    (date !== undefined || item.at.some(value => Date.parse(value) >= now - 14 * day && Date.parse(value) <= now)))
  const latest = (item: Candidate) => [...item.at].sort().at(-1) ?? ''
  const options = relevant.sort((a, b) => selectedIds ? route.continuationIds!.indexOf(continuationKey(a.item)) - route.continuationIds!.indexOf(continuationKey(b.item)) : b.score - a.score || latest(b.item).localeCompare(latest(a.item)))
    .filter(({item}, index, all) => all.findIndex(value=>continuationKey(value.item)===continuationKey(item))===index).slice(0, 8).map(({item}) => reference(item))
  if (!options.length) return
  input.assistantContinuation = { requestMessageId: message.id, intent: route.kind, options, semantic: true }
  const confirmation = route.kind === 'stop' ? '回复编号或名称确认暂停该项目的跟进提醒。'
    : options.every(option => option.kind === 'file' && option.deliveryMessageId) ? '回复编号、文件名，或引用那一版。' : '回复编号或名称确认要接续的记录。'
  return { text: promptFor(options, confirmation) }
}

function pendingSelection(s: ChatService, message: ChatMessage, agentId: string, replyTo?: string) {
  const row = s.db.prepare(`SELECT t.id,t.request_json,m.id reply_id
    FROM chat_turns t JOIN chat_messages m ON m.id=json_extract(t.document,'$.outputMessageId')
    WHERE t.owner_id=? AND t.conversation_id=? AND json_extract(t.document,'$.agentContactId')=?
      AND t.status='succeeded' AND json_type(t.request_json,'$.assistantContinuation')='object'
      AND json_type(t.request_json,'$.assistantContinuationResolved') IS NULL
      AND m.sequence<? AND (? IS NOT NULL AND m.id=? OR ? IS NULL AND m.sequence=?)
    ORDER BY m.sequence DESC LIMIT 1`).get(s.c.actor.id, message.conversationId, agentId, message.sequence, replyTo ?? null, replyTo ?? null,
      replyTo ?? null, message.sequence - 1)
  if (!row || isMessageRetracted(s, String(row.reply_id))) return
  const prompt = s.projectedMessage(String(row.reply_id))
  if (s.clock() - Date.parse(prompt.createdAt) > askLifetime) return
  const pending = (JSON.parse(String(row.request_json)) as TurnInput).assistantContinuation!
  return { id: String(row.id), pending, original: ownerSource(s, pending.requestMessageId, message.conversationId) }
}

function selectPending(text: string, options: Reference[], semantic = false) {
  const label = text.split(/[，,。；;\n]/u)[0]!.trim().replace(/^(?:我选|就选|就是|是|选)\s*/u, '').replace(/(?:那一?[个项件份条]|那个)\s*$/u, '')
  const number = optionNumber(label)
  if (number !== undefined) return options[number - 1]
  if (semantic) {
    const exact = options.filter(option=>titleMatch(label,option)===4)
    return exact.length===1 ? exact[0] : undefined
  }
  const picks = options.filter(option => titleMatch(label, option) >= 3)
  if (picks.length === 1) return picks[0]
  const partial = options.filter(option => titleMatch(label, option) === 1)
  if (partial.length === 1) return partial[0]
}

function statusText(candidate: Candidate) {
  const title = `「${clip(candidate.title)}」`
  switch (candidate.status) {
    case 'completed': return title + '已经完成。'
    case 'cancelled': return title + '已经取消。'
    case 'running': case 'in_progress': return title + '正在处理，当前执行仍在进行。'
    case 'awaiting_review': case 'submitted': return title + '已有提交，等待验收。'
    case 'proposed': case 'draft': return title + '还在草稿阶段，需要先确认。'
    case 'blocked': case 'changes_requested': return title + '还有阻碍。可以打开原任务查看当前记录。'
    default: return title + '仍保留在原任务中。可以打开查看负责人、交付与当前进度。'
  }
}

function atomic<T>(s: ChatService, work: () => T): T {
  s.db.exec('SAVEPOINT assistant_continue')
  try {
    const result = work()
    s.db.exec('RELEASE assistant_continue')
    return result
  } catch (error) {
    s.db.exec('ROLLBACK TO assistant_continue; RELEASE assistant_continue')
    throw error
  }
}

function continueProject(s: ChatService, candidate: Candidate, message: ChatMessage, auth: Authorization, start: StartTurn, intent: Intent): Outcome {
  const project = assistantProject(s, candidate.id)
  if (['completed', 'cancelled'].includes(project.status)) return { turn: start(), response: statusText(candidate), taskId: project.workTaskId }
  if (intent === 'stop') {
    const turn = start()
    try {
      const { stopped } = atomic(s, () => stopAssistantProjectFollowup(s, project.id, { messageId: message.id, turnId: turn.id,
        authorizationMessageId: auth.original.id, clarificationTurnId: auth.clarificationTurnId }, s.clock()))
      return { turn, taskId: project.workTaskId, response: stopped ? `「${clip(project.title)}」的跟进提醒已暂停。` :
        `「${clip(project.title)}」目前没有启用跟进提醒。` }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      return { turn, response: unavailable }
    }
  }
  const [state] = assistantProjectEntryState(s, project.id)
  const blocked = state?.commitments.filter(item => ['blocked', 'waiting'].includes(item.status)) ?? []
  const namedCommitments = blocked.filter(item => item.title !== project.title &&
    titleMatch(auth.original.text ?? '', { ...candidate, title: item.title, aliases: [] }) >= 3)
  const target = candidate.commitmentId ? blocked.find(item => item.id === candidate.commitmentId) :
    blocked.length === 1 ? blocked[0] : namedCommitments.length === 1 ? namedCommitments[0] : undefined
  const linkedTaskCount = new Set(project.commitments.flatMap(item => item.existingTaskId ? [item.existingTaskId] : [])).size
  const blocker = target ? (target.blockedReason ?? '还缺目前这一步需要的资料或决定。') :
    project.workbenchJob?.status === 'blocked' ? workbenchBlockerText(project.workbenchJob.failure) :
      blocked[0]?.blockedReason ?? '可以在原任务查看当前交付和下一步。'
  if (project.commitments.some(item => item.status === 'running') || project.workbenchJob?.status === 'running') {
    return { turn: start(), response: statusText({ ...candidate, status: 'running' }), taskId: project.workTaskId }
  }
  if (intent === 'status' || !blocked.length || candidate.commitmentId && !target) {
    const status = project.status === 'active' && (project.commitments.some(item => item.status === 'pending') || project.workbenchJob?.status === 'pending_device')
      ? (project.workbenchJob?.status === 'pending_device' ? `「${clip(project.title)}」正在等待桌面工作台领取。` :
        `「${clip(project.title)}」已有后续工作等待处理。`)
      : statusText(candidate)
    const revisionNote = intent === 'continue' && project.status === 'awaiting_review' && auth.instructions ?
      '\n可以在原任务的验收中填写这次修改意见。' : ''
    return { turn: start(), response: `${status}${project.status === 'blocked' ? `\n${blocker}` : ''}${linkedTaskCount ? `\n原项目中有 ${linkedTaskCount} 项关联任务。` : ''}${revisionNote}`, taskId: project.workTaskId }
  }
  if (!target) {
    const options = blocked.slice(0, 8).map(item => ({ ...reference(candidate), title: item.title, aliases: [], commitmentId: item.id }))
    return { turn: start({ assistantContinuation: { requestMessageId: auth.original.id, intent, options, ...(auth.semantic ? { semantic: true } : {}) } }), response: promptFor(options) }
  }
  const evidence = auth.instructions && inputAnswer(auth.instructions, true) ? auth.instructions : undefined
  const supplementalSource = evidence ? (message.text?.includes(evidence) ? message : auth.original.text?.includes(evidence) ? auth.original : undefined) : undefined
  if (target.resume === 'input' && !supplementalSource) {
    const options = [{ ...reference(candidate), commitmentId: target.id }]
    return { turn: start({ assistantContinuation: { requestMessageId: auth.original.id, intent, options, inputRequired: true, ...(auth.semantic?{semantic:true}:{}) } }),
      response: `「${clip(project.title)}」上次停在「${clip(target.title)}」。${blocker}`, taskId: project.workTaskId }
  }
  const turn = start()
  const mode = target.resume
  if (!mode) return { turn, response: `「${clip(project.title)}」上次停在「${clip(target.title)}」。${blocker}`, taskId: project.workTaskId }
  const authorization = mode === 'input' ? supplementalSource! : auth.original
  try {
    const updated = atomic(s, () => resolveAssistantProjectDecision(s, project.id, { messageId: message.id, turnId: turn.id }, {
      commitmentId: target.id, mode, instructions: evidence ?? '',
      authorizationEvidence: mode === 'input' ? evidence! : (auth.original.text ?? ''),
      ...(authorization.id !== message.id ? {
        authorizationMessageId: authorization.id, clarificationTurnId: auth.clarificationTurnId,
      } : {}),
    }, s.clock()))
    return { turn, taskId: updated.workTaskId, response: `已安排继续处理「${clip(project.title)}」的「${clip(target.title)}」。结果会回到这里。` }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return { turn, taskId: project.workTaskId, response: `「${clip(project.title)}」仍停在「${clip(target.title)}」。${blocker}` }
  }
}

function continueWork(s: ChatService, candidate: Candidate, message: ChatMessage, auth: Authorization, start: StartTurn, intent: Intent): Outcome {
  const turn = start()
  if (intent !== 'continue' || candidate.status !== 'blocked' || !candidate.turnId) {
    return { turn, response: statusText(candidate), taskId: candidate.workTaskId }
  }
  const previous = access(() => s.turn(candidate.turnId!))
  if (previous && !auth.instructions && previous.allowedActions.includes('retry') && previous.remainingBudget &&
      ['MODEL_UNAVAILABLE', 'MODEL_FAILED'].includes(previous.failure ?? '')) {
    const retried = access(() => atomic(s, () => s.run('retryChatTurn', {
      params: { id: previous.id }, query: {}, headers: { 'Idempotency-Key': message.id },
      body: { expectedVersion: previous.version, budget: previous.remainingBudget },
    }) as { data: AgentTurn }))
    if (retried?.data.status === 'queued') return { turn, taskId: candidate.workTaskId,
      response: `已将「${clip(candidate.title)}」的原请求重新排队。结果会回到这里。` }
  }
  const blocked = previous?.outputMessageId && s.db.prepare(`SELECT 1 FROM chat_turns WHERE id=?
    AND json_extract(request_json,'$.delegatedBlockMessageId')=?`).get(previous.id, previous.outputMessageId)
  const detail = blocked && previous?.outputMessageId && !isMessageRetracted(s, previous.outputMessageId)
    ? access(() => s.projectedMessage(previous.outputMessageId!).text) : undefined
  return { turn, taskId: candidate.workTaskId,
    response: `「${clip(candidate.title)}」仍受阻。${detail ?? projectBlockerText(previous?.failure ?? null)}` }
}

function topicOutcome(s: ChatService, candidate: Candidate, agentId: string, auth: Authorization, start: StartTurn, intent: Intent): Outcome {
  let topic = resumeTopicContext(s, agentId, candidate.id)
  if (!topic) return { turn: start(), response: unavailable }
  const lines = [`「${clip(topic.title)}」`, topic.context || topic.summary,
    ...topic.decisions.map(value => `已记录的决定 · ${value}`),
    ...topic.openQuestions.map(value => `待确认 · ${value}`),
    ...topic.next.map(value => `下一步 · ${value}`)]
  if (intent !== 'continue') return { turn: start(), response: lines.filter(Boolean).join('\n') }
  resumeOwnedTopic(s, topic.id, topic.version)
  topic = resumeTopicContext(s, agentId, candidate.id)!
  const turn = start({ assistantTopicResume: { id: topic.id, fingerprint: hash(JSON.stringify(topic)), requestMessageId: auth.original.id } })
  return turn.status === 'unavailable' ? { turn, response: [...lines, '当前模型暂不可用。'].filter(Boolean).join('\n') } : { turn }
}

export function currentResumedTopic(s: ChatService, turn: AgentTurn, ref: AssistantTopicResume) {
  const group = s.conversation(turn.conversationId, false), agent = s.joinedAgent(group, turn.agentContactId)
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id ||
      agent.identity.kind !== 'personal_agent' || agent.identity.ownerMemberId !== s.c.actor.id ||
      agent.profile.role !== 'coordinator' || agent.agentRuntime || connectionRow(s, agent.id)?.configured === 1 ||
      !ownerSource(s, ref.requestMessageId, group.id) || !ownerSource(s, turn.inputMessageId, group.id)) fail('FORBIDDEN')
  const topic = resumeTopicContext(s, turn.agentContactId, ref.id)
  if (!topic || hash(JSON.stringify(topic)) !== ref.fingerprint) fail('VERSION_CONFLICT')
  return topic
}

export const resumedTopicSystem = PERSONAL_ASSISTANT_PROMPTS.resume

/** This route acts on one existing scoped record, or persists a single bounded choice. */
export function assistantContinuation(s: ChatService, group: Conversation, message: ChatMessage, agentId: string,
  request: { replyTo?: string; replyUnavailable?: boolean; fileClient?: boolean; semanticRouting?: boolean }, start: StartTurn): Outcome | undefined {
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id || message.conversationId !== group.id) return
  const text = message.text ?? ''
  const { replyTo, replyUnavailable } = request
  if (replyUnavailable && request.fileClient && relativeFileRevision(text))
    return { turn: start({ assistantContinuation: { requestMessageId: message.id, intent: 'continue', options: [] } }),
      response: '你想改哪一版文件？请引用仍可打开的交付。' }
  if (request.semanticRouting && replyUnavailable) return { turn: start(), response: unavailable }
  if (!text.trim() || text.length > 1600) return
  const quotedVersionChoice = request.fileClient && replyTo &&
    /^(?:(?:请|就)\s*)?(?:用|选|是)?\s*(?:这|那)(?:一)?版[。！!]*$/u.test(text.trim())
      ? assistantFileWorkCandidate(s, message, agentId, { referenceMessageId: replyTo }) : undefined
  const picked = pendingSelection(s, message, agentId, replyTo) ??
    (quotedVersionChoice?.deliveryMessageId ? pendingSelection(s, message, agentId) : undefined)
  const conciseEdit = !!request.fileClient && relativeFileRevision(text)
  const adjacent = request.fileClient && (conciseEdit || assistantFileRetryRequest(text)) && !replyTo && !replyUnavailable
    ? s.db.prepare('SELECT id FROM chat_messages WHERE conversation_id=? AND sequence=?').get(message.conversationId, message.sequence - 1)
    : undefined
  const exactReference = replyTo ?? (typeof adjacent?.id === 'string' ? adjacent.id : undefined)
  const intent = intentOf(text, !!exactReference || !!replyUnavailable)
  const exactFile = intent === 'continue' && request.fileClient && exactReference
    ? assistantFileWorkCandidate(s, message, agentId, { referenceMessageId: exactReference }) : undefined
  let candidate: Candidate | undefined, action: Intent
  let auth: Authorization = { original: message }
  const cancelled = /^(?:先)?(?:算了|不做了|不用了|取消|不继续了|先放一放)[。！!]*$/u.test(text.trim())
  const settleChoice = (id: string) => s.db.prepare(`UPDATE chat_turns SET request_json=json_set(request_json,'$.assistantContinuationResolved',?) WHERE id=?`).run(message.id, id)
  if (picked && cancelled) {
    settleChoice(picked.id)
    return { turn: start(), response: '这次续做请求已收起。' }
  }
  const validChoice = !quotedOrHypothetical.test(text) && !negatedAction.test(text) && !/[？?]\s*$/u.test(text)
  const selection = picked && validChoice && (picked.pending.inputRequired ?
    ((!intent || intent === 'continue') && (picked.pending.options[0]?.kind === 'file'
      ? fileInputAnswer(text, !!replyTo) : inputAnswer(text, !!replyTo))) ? picked.pending.options[0] : undefined :
    (quotedVersionChoice?.deliveryMessageId && picked.pending.intent === 'continue' && picked.pending.options.every(option => option.kind === 'file')
      ? reference(fileCandidate(quotedVersionChoice))
      : selectPending(text, picked.pending.options, picked.pending.semantic)))
  if (picked && selection) {
    if (!picked.original) return { turn: start(), response: unavailable }
    action = picked.pending.intent
    candidate = readCandidate(s, message, agentId, selection)
    auth = { original: picked.original, clarificationTurnId: picked.id, semantic: picked.pending.semantic,
      instructions: picked.pending.inputRequired ? text : detailText(text, selection, true) ?? detailText(picked.original.text ?? '', selection, false) }
    // Retain the question as authorization provenance and stop accepting new selections.
    settleChoice(picked.id)
    if (!candidate) return { turn: start(), response: unavailable }
    if (picked.pending.semantic) s.db.prepare(`UPDATE chat_turns SET request_json=json_set(request_json,'$.assistantContinuation.selected',json(?)) WHERE id=?`).run(JSON.stringify(selection), picked.id)
  } else if (exactFile) {
    action = 'continue'
    candidate = fileCandidate(exactFile)
    auth.instructions = detailText(text, candidate, false)
  } else {
    // Keep explicit choices and unavailable-target checks synchronous. A reply
    // to a visible message without a pending selection is a semantic request.
    if (request.semanticRouting && !replyUnavailable) {
      const topicName = intent === 'continue' && !replyTo && quotedName(text.split(/[，,。；;\n]/u)[0] ?? '')
      if (topicName && !/[？?]\s*$/u.test(text)) {
        const exact = candidateSet(s, message, agentId, undefined, 'continue', true).filter(item => titleMatch(topicName, item) === 4)
        if (exact.length === 1 && exact[0]!.kind === 'topic') return topicOutcome(s, exact[0]!, agentId, auth, start, 'continue')
      }
      return undefined
    }
    if (!intent) return replyTo && picked ? { turn: start(), response: '这次没有选中记录。可以回复原问题并填写完整名称或编号。' } : undefined
    action = intent
    if (replyUnavailable) return { turn: start(), response: unavailable }
    const ownerText = unquotedOwnerText(text)
    const historical = past.test(ownerText)
    const workReply = !!replyTo && storedWorkReference(s, message.conversationId, replyTo)
    const continuing = resumeVerb.test(ownerText)
    const fileRequest = personalFileDelegationRequest(text)
    if (intent === 'status' && !historical && !workReply) return
    if (intent === 'continue' && !continuing && !workReply &&
      (!historical || !demonstrative.test(ownerText) && !fileRequest?.prior)) return
    if (request.fileClient && !replyTo && !historical && fileRequest?.prior && /刚才|刚刚|上一版|前一版/u.test(text)) return
    const firstClause = text.split(/[，,。；;\n]/u)[0] ?? text
    const zone = memorySettings(s).timeZone, at = s.clock(), date = referencedDay(ownerText, at, zone)
    const explicitName = quotedName(firstClause)
    const name = explicitName ?? mentionedName(firstClause)
    // Explicit file revision language must not resume an unrelated text task.
    const fileRevision = intent === 'continue' && !!fileRequest?.edit && !!fileRequest.prior
    let candidates = candidateSet(s, message, agentId, replyTo, intent, !replyTo && !!name)
    if(fileRevision && !replyTo) {
      const files = candidates.filter(item => item.kind === 'file')
      if(!files.length && !past.test(text))return
      candidates = files
    }
    const named = candidates.map(item => {
      const score = name ? titleMatch(name, item) : titleMatch(firstClause, item)
      return { item, score: explicitName && score !== 4 ? 0 : score === 3 && name ? 0 : score }
    })
    const referenced = replyTo ? candidates.filter(item => item.messageIds.includes(replyTo)) : []
    const scoped = replyTo ? referenced :
      candidates.filter(item => (item.kind !== 'research' || named.some(result => result.item === item && result.score >= 3)) &&
        (date === undefined || item.at.some(value => localDay(Date.parse(value), zone) === date)))
    const top = Math.max(0, ...named.filter(({ item }) => scoped.includes(item)).map(result => result.score))
    let matches = (name || top >= 3) && !replyTo ? named.filter(result => result.score > 0 && result.score === top && scoped.includes(result.item)).map(result => result.item) : scoped
    if (!historical && !replyTo && top < 3 && !(name && matches.length === 1 && top === 1)) return
    if (date === undefined && !replyTo && top < 3) {
      matches = matches.filter(item => item.kind !== 'research' && item.at.some(value => Date.parse(value) >= at - 14 * day && Date.parse(value) <= at))
    }
    const specialistFiles = new Set(matches.flatMap(item => item.previousTaskId ? [item.previousTaskId] : []))
    if (!replyTo && top < 3) matches = matches.filter(item => !specialistFiles.has(item.id))
    // A topic compiled from the selected work's original need not become a competing option.
    const materialIds = new Set(matches.filter(item => item.kind !== 'topic').flatMap(item => item.messageIds))
    matches = matches.filter(item => item.kind !== 'topic' || !item.messageIds.some(id => materialIds.has(id)))
    if (!matches.length) {
      // A conversational quote can be followed up without inventing an old task.
      if (replyTo && !historical && !fileRevision && action !== 'stop' && !workReply) return
      // An unmatched, unquoted historical question may refer to ordinary
      // dialogue. Let the model read and interpret that conversation.
      if (!replyTo && !explicitName && !fileRevision && action === 'status') return
      return { turn: start(), response: replyTo ? unavailable : absent }
    }
    if (matches.length > 1) {
      const recent = (item: Candidate) => [...item.at].sort().at(-1)!
      const options = matches.sort((a, b) => recent(b).localeCompare(recent(a))).slice(0, 8).map(reference)
      return { turn: start({ assistantContinuation: { requestMessageId: message.id, intent, options } }),
        response: promptFor(options, matches.length > options.length ? '这里列出最近的记录。也可以另发完整名称或引用原消息。' : undefined) }
    }
    candidate = matches[0]!
    auth.instructions = detailText(text, candidate, false)
  }
  switch (candidate.kind) {
    case 'project': return continueProject(s, candidate, message, auth, start, action)
    case 'file': {
      const allowRevision = action === 'continue' && request.fileClient &&
        (!!auth.instructions || revision.test(unquotedOwnerText(auth.original.text ?? '')) || relativeFileRevision(auth.original.text ?? ''))
      const source = auth.instructions && message.text?.includes(auth.instructions) ? message : auth.original
      const file = resumeAssistantFileWork(s, message, agentId, { taskId: candidate.id, deliveryMessageId: candidate.deliveryMessageId },
        () => start(), allowRevision ? source.text ?? undefined : undefined, source, auth.original)
      if (file.needsInstructions) {
        const state: AssistantContinuationState = { requestMessageId: auth.original.id, intent: action,
          options: [reference(candidate)], inputRequired: true, ...(auth.semantic?{semantic:true}:{}) }
        s.db.prepare("UPDATE chat_turns SET request_json=json_set(request_json,'$.assistantContinuation',json(?)) WHERE id=?")
          .run(JSON.stringify(state), file.turn.id)
      }
      return { turn: file.turn, response: file.response, taskId: file.taskId }
    }
    case 'topic': return topicOutcome(s, candidate, agentId, auth, start, action)
    case 'work': return continueWork(s, candidate, message, auth, start, action)
    case 'research': return { turn: start(), response: statusText(candidate) }
  }
}

export function continuationMayUseUnavailableReply(s: ChatService, conversationId: string, text: string, replyTo?: string, semanticRouting = false) {
  if(semanticRouting)return !!replyTo&&storedWorkReference(s,conversationId,replyTo)
  return !!replyTo && intentOf(text, true) !== undefined &&
    (past.test(unquotedOwnerText(text)) || storedWorkReference(s, conversationId, replyTo))
}
