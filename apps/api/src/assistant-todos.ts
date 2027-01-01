import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { z } from 'zod'
import { Id, type AgentTurn, type Conversation } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { unquotedOwnerText } from './assistant-workbench-intent.js'
import { completePersonalTodo, createWork, reopenPersonalTodo, workspaceHandle } from './workspace.js'
import { personalTaskTime } from './personal-time.js'
import { priorityCalendarDay } from './priority-ai.js'
import { ApiError } from './errors.js'
import { currentTurnText } from './continuous-chat.js'
import { readableDialogueMessage, relatedScore } from './dialogue-context.js'

const evidence = z.strictObject({ messageId: Id, quote: z.string().trim().min(1).max(1000) })
export const PersonalTodoOutput = z.discriminatedUnion('action', [
  z.strictObject({ kind: z.literal('personal_todo'), action: z.literal('add'), authority: evidence, content: evidence }),
  z.strictObject({ kind: z.literal('personal_todo'), action: z.literal('complete'), authority: evidence,
    taskId: Id, reference: z.enum(['quoted', 'recent', 'named']).optional(), target: z.string().trim().min(1).max(200).optional() }),
  z.strictObject({ kind: z.literal('personal_todo'), action: z.literal('reopen'), authority: evidence,
    taskId: Id, reference: z.enum(['quoted', 'recent', 'named']).optional(), target: z.string().trim().min(1).max(200).optional() }),
  z.strictObject({ kind: z.literal('personal_todo'), action: z.literal('clarify'), intent: z.enum(['add', 'complete', 'reopen']), authority: evidence }),
])
type PersonalTodoOutput = z.infer<typeof PersonalTodoOutput>

export const personalTodoSystem = PERSONAL_ASSISTANT_PROMPTS.todo

export const personalTodoCompactSystem = PERSONAL_ASSISTANT_PROMPTS.todoCompact

type TodoRow = { id: string; title: string; version: number; status: 'active' | 'completed'; sourceMessageId: string | null; receiptMessageId: string | null; sourceSequence: number | null }
export type PersonalTodoClarification = { intent: 'add' | 'complete' | 'reopen'; authorizationMessageId: string; proposal?:
  { action: 'add'; content: z.infer<typeof evidence> } | { action: 'complete' | 'reopen'; taskId: string; version: number } }
export type PersonalTodoInventory = {
  tasks: { id: string; version: number }[]
  sources: string[]
  quotedTaskId?: string
  recentTaskId?: string
  pending?: PersonalTodoClarification
}

const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
const addConfirmation = /^(?:请)?确认添加(?:到个人待办)?[。！!]*$/u
const completeConfirmation = /^(?:请)?确认完成(?:该待办)?[。！!]*$/u
const reopenConfirmation = /^(?:请)?确认重开(?:该待办)?[。！!]*$/u
export function isTodoProposalConfirmation(text: string) {
  return addConfirmation.test(text.trim()) || completeConfirmation.test(text.trim()) || reopenConfirmation.test(text.trim())
}
const nonInstruction = /^(?:比如|例如|举例|请问?\s*(?:如何|怎么)|如何|怎么|我想知道|我想了解|what|how|whether|for example)/iu
const withdrew = /(?:^|[，,。；;\n])\s*(?:但|不过|其实)?\s*(?:请|先|暂时)?\s*(?:别|不要|不用|不必|无需)\s*(?:记|存|添|加|列|建|标|改|设|打勾|创建|完成|操作)|\b(?:do not|don't|never)\s+(?:add|save|mark|create|complete)\b/iu
const recentReference = /刚刚|刚才|方才|刚(?:记|加|建|存|登记|创建)|上一(?:条|个|项)|上(?:面|边)那|\b(?:just\s+(?:added|created|mentioned|saved)|previous|last\s+(?:to[ -]?do|item|task))\b/iu
const localReference = /(?:这|那)(?:件|条|个|项)|上面|\b(?:this|that)\s+(?:one|item|task|to[ -]?do)\b/iu
const todoObject = /待办|任务清单|任务列表|个人任务|备忘清单|清单|\b(?:to[ -]?dos?|task list|checklist|my list)\b/iu
const addSignal = /记|加|添|写入|列|录|保存|放|收|登记|建|新增|创建|加入|纳入|^[^：:\n]{0,15}待办\s*[：:]|\b(?:add|put|save|log|create|record|note|enter)\b/iu
const completeSignal = /(?:标(?:记|为)|设为|改为|打钩|打勾|勾|结案|结掉|销项|划掉|办结|关闭|完成|做完)|\b(?:complete|done|finish|check (?:it|.+?) off|close off|mark|cross off)\b/iu
const reopenSignal = /重开|重新打开|恢复为未完成|改回未完成|撤销完成|\b(?:reopen|uncheck|mark.*incomplete)\b/iu

// The model may identify an item, but it must not turn a mention of the
// operation into permission. Require an imperative in the owner's own words.
const directivePrefix = /^(?:(?:请(?:你)?|麻烦(?:你)?|劳驾|拜托(?:你)?|(?:你)?(?:帮|替|为)我|给我(?!的)|我(?:想请|需要|要|希望)你|你来|那就|就|先|再|顺便|现在)\s*)+/u
const politeDirective = /^(?:请问\s*)?(?:你\s*)?(?:能否|能不能|可不可以|可以不可以|是否可以|可以|能)\s*(?:(?:帮|替|为|给)我\s*)?/u
const politeEnding = /(?:可以吗|行吗|好吗|好么|行不行|可不可以)\s*[？?]?$/u
const englishPolite = /^(?:(?:could|can|would|will) you\s+)(?:please\s+)?/iu
const statementSubject = /^(?:(?:我|你|他|她)(?:们)?(?!的)|老师|同事|(?:I|we|he|she|they|you)\b)/iu
const uncertainOperation = /(?:怎么|如何|怎样|为什么|是否|是不是|要不要|该不该|应该|应当|可以|需要|建议|可能|准备|打算|考虑|已经|已被|已|曾经)\s*$/u
const advisoryQuestion = /(?:是不是|是否|要不要|该不该|应不应该|有没有必要|好不好|怎么样|怎么弄|怎么做)|(?:吗|么|还是[^，,。；;！？!?\n]*)\s*[。！？!?]*$/u
const discussion = /^(?:比如|例如|举(?:个)?例(?:子)?|假设|假如|(?:如果)?只是举例|(?:我|你|他|她|老师|同事)(?:刚才|之前|曾经|只是|正在|在)*(?:考虑|想问|想知道|想了解|想讨论|讨论|说|问|建议)|(?:请问|请教|(?:请|帮我)?(?:告诉我|讲讲|解释|说明))\s*(?:如何|怎么|怎样|是否|能否|能不能)|(?:for example|suppose|hypothetically|what if|I was considering|I am considering|I wonder|should I|do you think)\b)|(?:只是|仅是|仅仅是)(?:个|一个)?(?:例子|示例|举例)|\b(?:just|only) (?:an? )?example\b/iu
const negativeOperation = /(?:别|不要|不用|不必|无需|不需要|不想|不打算|暂不|先不)\s*(?:(?:再|去|先|现在|马上|暂时)\s*)*(?:把|将|帮我|替我|给我|记|存|添|加|列|建|标|改|设|打勾|勾|创建|完成|操作)|\b(?:don't|do not|never|no need to|need not)\s+(?:add|put|save|log|create|record|mark|complete|check|cross|close)\b/iu
const cancelledRequest = /^(?:(?:但|不过|其实|请|先|暂时|现在)\s*)*(?:算了|不用了|别了|先不(?:了|做了)?|暂时先?别|取消(?:吧|这次|这个|这条)?|never mind|no thanks|cancel)\s*[。！？!?]*$|(?:暂时|先|现在)\s*(?:取消|别做了|不用了)\s*[。！？!?]*$/iu

function dateReminder(text: string) {
  const match = /^(?:请(?:你)?\s*)?((?:今天|明天|后天)(?:早上|上午|中午|下午|晚上)?|(?:下周|本周|这周|周|星期)[一二三四五六日天])\s*记得\s*([^，,。；;！？!?\n]{1,200})[。！!]*$/u.exec(text.trim())
  if (!match || disclaimsTodoWrite(text) || advisoryQuestion.test(text)) return
  const title = match[2]!.trim()
  if (!title || /^(?:别|不|提醒|可能|或许|考虑)|的话|再说$/u.test(title)) return
  return { title, timeExpression: match[1]! }
}

const cancelNamedTodo = /^(?:请|帮我)?\s*(?:取消|撤销)\s*(?:个人)?待办[：:]\s*([^。！？!?]{1,200})[。！!]*$/u
const cancelNamedTodoAtEnd = /^(?:请|帮我)?\s*把\s*([^。！？!?]{1,200}?)(?:这|那)(?:条|项)(?:个人)?待办\s*(?:取消|撤销)(?:掉|吧)?[。！!]*$/u
const cancelReferencedTodo = /^(?:请|帮我)?\s*(?:取消|撤销)\s*((?:刚才(?:添加|记录|记下|新增)?的?|刚(?:加|记)的)(?:这|那)?|上一|这|那)(?:个|条|项)?(?:个人)?待办[。！!]*$/u

const chineseList = '(?:我的|个人)?(?:待办(?:清单|列表|事项)?|任务清单|任务列表|备忘清单|清单)'
const addVerb = '(?:记(?:下|住)?|添加|增加|加|添|写|列|录|保存|放|收|登记|新建|新增|创建|建|加入|纳入)'
const listPosition = '(?:里|中|内|上|里面)?'
const imperativeEnding = '(?:去|吧|一下|哈|谢谢)?\\s*$'
const addToList = new RegExp(`${addVerb}(?:到|进|入|在|成|为|作)?(?:一下|一?[条项个]|[这那](?:一)?[条项个])?\\s*${chineseList}${listPosition}${imperativeEnding}`, 'u')
const addInList = new RegExp(`^(?:(?:给|在|往|向)\\s*${chineseList}${listPosition}|${chineseList}(?:里|中|内|上|里面))\\s*(?:再|先)?\\s*${addVerb}(?!了|过|的)`, 'u')
const englishAddition = /^(?:add|put|save|log|create|record|note|enter)\b[^.!?;\n]{0,120}\b(?:my\s+(?:task\s+)?list|(?:to[ -]?do|task)\s+list|checklist|to[ -]?do)\b(?:\s+(?:for\b.*|please))?$/iu

const completionVerb = '(?:标(?:记)?(?:为|成)?(?:已)?完成|(?:设为|改为)(?:已)?完成|打(?:个)?[钩勾]|勾(?:掉|上|选)|结案|结掉|销项|划掉|办结|关闭)'
const completionAtEnd = new RegExp(`${completionVerb}${imperativeEnding}`, 'u')
const completionAtStart = new RegExp(`^${completionVerb}(?!了|过|的)`, 'u')
const separatedCompletion = /^标(?:记)?[^，,。；;！？!?\n]{0,100}(?:为|成)(?:已)?完成\s*$/u
const englishCompletion = /^(?:mark\b[^.!?;\n]{0,100}\b(?:done|complete|completed)|(?:check|cross)\b[^.!?;\n]{0,100}\boff|complete\s+(?:(?:the|this|that|my)\s+)?(?:to[ -]?do|task|item)\b|close off\b)/iu

function todoClauses(text: string) {
  return (text.match(/[^，,。；;！？!?\n]+[！？!?]?/gu) ?? []).map(part => {
    const [body, ...content] = part.trim().split(/[：:]/u)
    return { body: body!.trim(), label: content.length > 0 }
  })
}

function disclaimsTodoWrite(text: string) {
  return todoClauses(text).some(({body}) => discussion.test(body) || withdrew.test(body) ||
    cancelledRequest.test(body) || negativeOperation.test(body))
}

function directiveBody(clause: string) {
  const polite = politeDirective.test(clause) || politeEnding.test(clause) || englishPolite.test(clause)
  const command = clause.replace(politeDirective, '').replace(politeEnding, '').replace(englishPolite, '')
    .replace(/^(?:please\s+|help me\s+)+/iu, '').replace(directivePrefix, '').replace(/[！？!?]$/u, '').trim()
  if (statementSubject.test(command) || nonInstruction.test(command) || advisoryQuestion.test(command) ||
    !polite && /[？?]$/u.test(clause)) return
  return command
}

function explicitTodoAuthority(text: string, intent: 'add' | 'complete') {
  if (disclaimsTodoWrite(text)) return false
  return todoClauses(text).some(({body, label}) => {
    const command = directiveBody(body)
    if (!command) return false
    const addition = (label && /^(?:我的|个人)?待办$/u.test(command)) || addInList.test(command) || englishAddition.test(command)
    const destination = addToList.exec(command)
    const addsItem = addition || !!destination && !uncertainOperation.test(command.slice(0, destination.index))
    if (intent === 'add') return addsItem
    // A to-do can itself describe changing a task's state. Its requested
    // destination decides the operation, rather than the words in the item.
    if (addsItem) return false
    const completion = completionAtEnd.exec(command)
    return !!completion && !uncertainOperation.test(command.slice(0, completion.index)) ||
      completionAtStart.test(command) || separatedCompletion.test(command) || englishCompletion.test(command)
  })
}

// Prioritize room for the tool when the owner may be using it. Authority is
// still checked against the exact message and the current task in applyTodoOutput.
export function prioritizeTodoInventory(text: string, inventory: Pick<PersonalTodoInventory, 'pending' | 'quotedTaskId' | 'recentTaskId'> & {
  tasks?: { id: string; title: string }[]
}) {
  const command = unquotedOwnerText(text)
  const listCommand = command.split(/[，,。；;：:\n]/u).some(clause =>
    todoObject.test(clause) && (addSignal.test(clause.replace(todoObject, '')) || completeSignal.test(clause)))
  const namedCompletion = !nonInstruction.test(command) && !withdrew.test(command) &&
    inventory.tasks?.some(task => normalized(text).includes(normalized(task.title)) || command.includes(task.id) || relatedScore(task.title, command) > 0)
  return Boolean(inventory.pending || explicitTodoDestination(command) || listCommand ||
    completeSignal.test(command) && (namedCompletion || inventory.quotedTaskId || inventory.recentTaskId && (recentReference.test(command) || localReference.test(command))))
}

// Let explicit list commands reach the model when the task description itself
// happens to mention a file. This is routing only, and never authorizes a write.
export function explicitTodoDestination(text: string) {
  if (dateReminder(text)) return true
  text = unquotedOwnerText(text)
  if (nonInstruction.test(text) || withdrew.test(text)) return false
  return /(?:记下?|记住|新增|添加|创建|保存)(?:一下|一条|一项|一?个|这条|那条|这个|那个)?\s*(?:我的|个人)?待办|(?:到|进|入)\s*(?:我的|个人)?待办|(?:我的|个人)待办(?:里|中|清单|列表)?[^。！？\n]{0,20}(?:添加|增加|添|加)|\b(?:add|put|save)\b[^\n]{0,100}\b(?:my\s+(?:task\s+)?list|to[ -]?do list)\b/iu.test(text)
}

function todos(s: ChatService, conversationId: string): TodoRow[] {
  return s.db.prepare(`SELECT task.id, task.version, task.status, json_extract(task.document,'$.title') AS title,
    json_extract(task.document,'$.sourceMessageId') AS sourceMessageId,
    json_extract(turn.document,'$.outputMessageId') AS receiptMessageId, source.sequence AS sourceSequence
    FROM personal_work_tasks task LEFT JOIN chat_turns turn ON turn.id=task.source_turn_id
    LEFT JOIN chat_messages source ON source.id=json_extract(task.document,'$.sourceMessageId') AND source.conversation_id=?
    WHERE task.owner_id=? AND task.status IN ('active','completed') AND json_extract(task.document,'$.personalTodo')=1
      AND json_extract(task.document,'$.expandedTeamTaskId') IS NULL
    ORDER BY task.updated_at DESC, task.id`).all(conversationId, s.c.actor.id) as TodoRow[]
}

function recentTodo(rows: TodoRow[], sequence: number) {
  return rows.filter(row => row.sourceSequence !== null && row.sourceSequence < sequence &&
    row.sourceSequence >= sequence - 20).sort((a, b) => b.sourceSequence! - a.sourceSequence!)[0]
}

function quotedMessage(s: ChatService, turn: AgentTurn) {
  const id = s.db.prepare('SELECT reply_to_id FROM chat_message_relations WHERE message_id=?').get(turn.inputMessageId)?.reply_to_id
  return typeof id === 'string' && !isMessageRetracted(s, id) ? id : undefined
}

function priorClarification(s: ChatService, turn: AgentTurn, sequence: number): PersonalTodoClarification | undefined {
  const previous = s.db.prepare(`SELECT message.id, prior.document, prior.request_json FROM
    (SELECT id, document FROM chat_messages WHERE conversation_id=? AND sequence<? ORDER BY sequence DESC LIMIT 1) message
    JOIN chat_turns prior ON prior.id=json_extract(message.document,'$.turnId')
    WHERE prior.owner_id=? AND prior.conversation_id=? AND prior.status='succeeded'`)
    .get(turn.conversationId, sequence, s.c.actor.id, turn.conversationId)
  if (!previous) return
  const reply = JSON.parse(String(previous.document)) as AgentTurn
  const pending = (JSON.parse(String(previous.request_json)) as TurnInput).personalTodoClarification
  if (!pending || reply.agentContactId !== turn.agentContactId || !reply.outputMessageId || reply.outputMessageId !== previous.id ||
    isMessageRetracted(s, reply.outputMessageId) || isMessageRetracted(s, pending.authorizationMessageId)) return
  const ownerMessage = s.projectedMessage(pending.authorizationMessageId)
  if (ownerMessage.origin === 'human' && ownerMessage.conversationId === turn.conversationId &&
    ownerMessage.senderContactId === s.human().id) return pending
}

function allowsTodo(s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput) {
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id || !input.assistantProjectEntry ||
    input.pageContext || input.fileSource || input.workTaskId || input.scheduledFollowupId || input.projectExecution ||
    input.intakeOutputLimitRecovery || input.continuous?.structuredSuppressed || input.skill || input.purpose ||
    input.externalAgent || input.context.length) return
  const agent = s.joinedAgent(group, turn.agentContactId)
  return agent.identity.kind === 'personal_agent' && agent.identity.ownerMemberId === s.c.actor.id &&
    agent.profile.role === 'coordinator' && !agent.agentRuntime
}

function saveTodoAddition(s: ChatService, turn: AgentTurn, sourceMessageId: string, goal: string, title: string, timeExpression?: string) {
  const now = s.clock()
  const range = timeExpression ? personalTaskTime(timeExpression, priorityCalendarDay(s.db, s.c.actor.id, now).timeZone, now).range : undefined
  const existing = s.db.prepare(`SELECT task.id
    FROM personal_work_tasks task
      JOIN chat_messages source ON source.id=json_extract(task.document,'$.sourceMessageId')
      JOIN chat_messages request ON request.id=? AND request.conversation_id=source.conversation_id
    WHERE task.owner_id=? AND source.conversation_id=? AND task.status='active'
      AND json_extract(task.document,'$.personalTodo')=1 AND json_extract(task.document,'$.expandedTeamTaskId') IS NULL
      AND json_extract(task.document,'$.goal')=? AND json_extract(task.document,'$.title')=?
      AND json_extract(source.document,'$.text')=json_extract(request.document,'$.text')
      AND (? IS NULL OR json_extract(task.document,'$.timeWindow.range.start')=?)
    LIMIT 1`).get(sourceMessageId, s.c.actor.id, turn.conversationId, goal, title, range?.start ?? null, range?.start ?? null)
  if (existing) return { text: `个人待办“${title}”已经记下。`, taskId: String(existing.id) }
  const task = createWork(s, { title, goal, contactIds: [], agentContactId: null }, {
    turnId: turn.id, conversationId: turn.conversationId, messageId: sourceMessageId, personalTodo: true, timeExpression,
  })
  return { text: `已添加个人待办“${task.title}”。`, taskId: task.id }
}

export function directTodoReceipt(s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput, currentText: string):
  { text: string; taskId?: string; replyTo?: string } | undefined {
  // The text here is the current owner messages, checked by currentTurnText.
  // Identical submissions may arrive as one continuous input batch.
  const submissions = currentText.split('\n').map(text => text.trim())
  const text = submissions[0]!
  if (!text || text.length > 260 || submissions.some(submission => submission !== text)) return
  const reminder = dateReminder(text)
  const named = (cancelNamedTodo.exec(text) ?? cancelNamedTodoAtEnd.exec(text))?.[1]
  const reference = cancelReferencedTodo.exec(text)?.[1]
  const clauses = todoClauses(text)
  const abandon = clauses.length > 0 && clauses.every(({ body }) => cancelledRequest.test(body) || negativeOperation.test(body))
  if ((!reminder && !named && !reference && !abandon) || !allowsTodo(s, group, turn, input)) return
  const source = s.projectedMessage(turn.inputMessageId)
  if (source.origin !== 'human' || source.senderContactId !== s.human().id || !source.text || isMessageRetracted(s, source.id)) return
  if (reminder) return saveTodoAddition(s, turn, source.id, text, reminder.title, reminder.timeExpression)
  if (abandon && priorClarification(s, turn, source.sequence)) return { text: '已取消这次待办操作。' }
  if (!named && !reference) return
  const rows = todos(s, group.id)
  let task: TodoRow | undefined
  if (named) {
    const title = normalized(named.replace(/^[“「]|[”」]$/gu, ''))
    const matches = rows.filter(row => normalized(row.title) === title)
    if (matches.length > 1) return { text: '找到多条同名待办。请在任务清单中选择，或引用要取消的那条待办消息。' }
    if (matches.length === 1) task = matches[0]
  } else {
    const reply = quotedMessage(s, turn)
    if (reply) task = rows.find(row => row.sourceSequence !== null && (row.receiptMessageId === reply || row.sourceMessageId === reply))
    else if (reference !== '这' && reference !== '那') task = recentTodo(rows, source.sequence)
  }
  if (task?.status !== 'active') return { text: '没有找到可以取消的待办。请告诉我待办的完整标题。' }
  workspaceHandle(s, 'cancelPersonalWorkTask', { params: { id: task.id }, query: {}, headers: {}, body: { expectedVersion: task.version } })
  return { text: `已取消个人待办“${task.title}”。`, replyTo: task.sourceSequence !== null ? task.receiptMessageId ?? undefined : undefined }
}

export function todoInventory(s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput, currentText: string, semanticTodo = false) {
  if (!allowsTodo(s, group, turn, input)) return

  const currentIds = input.continuous?.messageIds ?? [turn.inputMessageId]
  const pending = priorClarification(s, turn, s.projectedMessage(currentIds[0]!).sequence)
  const quoted = quotedMessage(s, turn)
  const rows = todos(s, group.id)
  const quotedTask = rows.find(row => row.sourceSequence !== null &&
    (row.sourceMessageId === quoted || row.receiptMessageId === quoted))
  const recentTask = recentTodo(rows, input.inputSequence)
  const command = normalized(currentText)
  const desiredStatus = pending?.intent === 'reopen' || reopenSignal.test(command) ? 'completed' : 'active'
  const literal = (row: TodoRow) => command.includes(normalized(row.title)) || command.includes(row.id)
  const relevant = rows.map(row => ({ row, score: relatedScore(row.title, command) }))
    .sort((a, b) => b.score - a.score).map(({row}) => row)
  const proposedId = pending?.proposal && 'taskId' in pending.proposal ? pending.proposal.taskId : undefined
  const proposed = rows.find(row => row.id === proposedId)
  // Explicit message references and names take precedence. Otherwise keep the
  // requested lifecycle ahead of history, with partial title hits ranked first.
  // The worker admits these title-only candidates under the actual turn budget.
  const tasks = [...new Set([
    ...(proposed ? [proposed] : []), ...(quotedTask ? [quotedTask] : []),
    ...(recentTask ? [recentTask] : []), ...relevant.filter(literal),
    ...relevant.filter(row => row.status === desiredStatus),
    ...relevant.filter(row => row.status !== desiredStatus),
  ])].slice(0, 24)
  const mayNeedContent = semanticTodo || pending?.intent === 'add' || (todoObject.test(command) && addSignal.test(command))
  const recent = mayNeedContent
    ? s.db.prepare("SELECT id FROM chat_messages WHERE conversation_id=? AND sequence<? AND json_extract(document,'$.senderContactId')=? ORDER BY sequence DESC LIMIT 4")
      .all(group.id, input.inputSequence, s.human().id).map(row => String(row.id))
    : []
  const sources = [...new Set([...(quoted ? [quoted] : []), ...recent])]
    .filter(id => !currentIds.includes(id) && !isMessageRetracted(s, id))
    .flatMap(id => {
      const message = mayNeedContent ? readableDialogueMessage(s, id) : null
      return message?.text ? [{ id, text: message.text.slice(0, 1000) }] : []
    })
  return {
    tasks: tasks.map(({ id, title, version, status }) => ({ id, title, version, status })),
    sources,
    ...(quotedTask && tasks.includes(quotedTask) ? { quotedTaskId: quotedTask.id } : {}),
    ...(recentTask && tasks.includes(recentTask) ? { recentTaskId: recentTask.id } : {}),
    ...(pending ? { pending } : {}),
  }
}

function todoMessage(s: ChatService, turn: AgentTurn, input: TurnInput, value: z.infer<typeof evidence>, inventory?: PersonalTodoInventory) {
  const currentIds = input.continuous?.messageIds ?? [turn.inputMessageId]
  const current = currentIds.includes(value.messageId)
  if ((!current && !inventory?.sources.includes(value.messageId)) || isMessageRetracted(s, value.messageId)) return
  const message = s.projectedMessage(value.messageId)
  if (message.conversationId !== turn.conversationId || !message.text?.includes(value.quote)) return
  if (current ? message.origin === 'human' && message.senderContactId === s.human().id : readableDialogueMessage(s, value.messageId)) return message
}

export function applyTodoOutput(s: ChatService, turn: AgentTurn, input: TurnInput, output: PersonalTodoOutput, semanticTodo = false): {
  text: string
  taskId?: string
  replyTo?: string
  clarification?: PersonalTodoClarification
} {
  const inventory = input.personalTodos
  const authority = inventory && todoMessage(s, turn, input, output.authority)
  const command = unquotedOwnerText(authority?.text ?? '')
  const quote = unquotedOwnerText(output.authority.quote)
  const intent = output.action === 'clarify' ? output.intent : output.action
  const pending = inventory?.pending
  const continuing = pending?.intent === intent && authority && priorClarification(s, turn,
    s.projectedMessage(input.continuous?.messageIds[0] ?? turn.inputMessageId).sequence)?.authorizationMessageId === pending.authorizationMessageId
  const explicit = intent !== 'reopen' && explicitTodoAuthority(command, intent)
  const proposing = semanticTodo && !explicit && !continuing &&
    todoClauses(command).some(({ body }) => directiveBody(body) !== undefined)
  const confirmation = intent === 'add' ? addConfirmation : intent === 'reopen' ? reopenConfirmation : completeConfirmation
  const saveAddition = (content: string) => saveTodoAddition(s, turn, output.authority.messageId, content, content.replace(/\s+/gu, ' ').slice(0, 200))
  if (continuing && pending.proposal && confirmation.test(command) && quote && command.includes(quote) && !disclaimsTodoWrite(currentTurnText(s, turn.id))) {
    const proposal = pending.proposal
    if (proposal.action === 'add') {
      const content = readableDialogueMessage(s, proposal.content.messageId)
      if (content && !isMessageRetracted(s, proposal.content.messageId) && content.text?.includes(proposal.content.quote)) return saveAddition(proposal.content.quote)
    } else {
      const task = todos(s, turn.conversationId).find(row => row.id === proposal.taskId && row.version === proposal.version)
      if (task && task.status === (proposal.action === 'reopen' ? 'completed' : 'active')) {
        const changed = proposal.action === 'reopen' ? reopenPersonalTodo(s, task.id, proposal.version) : completePersonalTodo(s, task.id, proposal.version)
        return { text: `“${changed.title}”${proposal.action === 'reopen' ? '已重新打开。' : '已标为完成。'}`, replyTo: task.sourceSequence !== null ? task.receiptMessageId ?? undefined : undefined }
      }
    }
    return { text: '这条待办的信息已变化，请重新核对。' }
  }
  const propose = (proposal: NonNullable<PersonalTodoClarification['proposal']>, title: string) => ({
    text: intent === 'add' ? `要把“${title}”添加到个人待办吗？请回复“确认添加”。` : intent === 'reopen' ? `要把“${title}”重新打开吗？请回复“确认重开”。` : `要把“${title}”标为完成吗？请回复“确认完成”。`,
    clarification: { intent, authorizationMessageId: output.authority.messageId, proposal },
  })
  const clarify = () => ({
    text: intent === 'add' ? '要加到个人待办的是哪件事？' : intent === 'reopen' ? '你要重新打开哪条已完成的个人待办？可以直接告诉我事项名称。' : '你要完成哪条个人待办？可以直接告诉我事项名称。',
    ...((explicit || continuing) ? { clarification: { intent, authorizationMessageId: continuing ? pending.authorizationMessageId : output.authority.messageId } } : {}),
  })
  const turnText = unquotedOwnerText(currentTurnText(s, turn.id))
  if (!inventory || !quote || !command.includes(quote) || nonInstruction.test(command) || disclaimsTodoWrite(turnText) || (!explicit && !continuing && !proposing) ||
    (proposing && !authority) || (continuing && pending.proposal && !explicit) ||
    (continuing && !explicit && (/[？?]/u.test(command) || advisoryQuestion.test(command) ||
      /^(?:算了|不用了|别了|先不|往后再|取消|never mind|no thanks|cancel)/iu.test(command)))) {
    return { text: '我还没有修改个人待办。你可以直接告诉我要添加或完成哪一项。' }
  }
  if (output.action === 'clarify') return clarify()
  if (output.action === 'add') {
    if ((!explicit && !proposing && !(continuing && output.content.messageId === output.authority.messageId)) ||
      !todoMessage(s, turn, input, output.content, inventory)) return clarify()
    const goal = output.content.quote
    if (proposing) return propose({ action: 'add', content: output.content }, goal)
    return saveAddition(goal)
  }

  const candidate = inventory.tasks.find(task => task.id === output.taskId)
  const rows = todos(s, turn.conversationId)
  const task = rows.find(row => row.id === output.taskId)
  if (!candidate || !task || (!explicit && !proposing && !(continuing && output.reference === 'named'))) return clarify()
  const desiredStatus = output.action === 'reopen' ? 'completed' : 'active'
  const alone = task.sourceSequence !== null && rows.filter(row => row.status === desiredStatus &&
    row.sourceSequence !== null && row.sourceSequence >= input.inputSequence - 20).length <= 1
  const isRecent = task.id === inventory.recentTaskId && task.id === recentTodo(rows,input.inputSequence)?.id
  const target = output.target && normalized(output.target)
  const namedMatches = target && normalized(authority!.text!).includes(target) ? rows.filter(row => normalized(row.title).includes(target) || normalized(row.id) === target) : []
  const matchesNamed = namedMatches.length === 1 && namedMatches[0]!.id === task.id
  const quoted = quotedMessage(s, turn)
  const isQuoted = task.id === inventory.quotedTaskId && !!quoted && (task.receiptMessageId === quoted || task.sourceMessageId === quoted)
  const suggest = () => task.status === desiredStatus && candidate.version === task.version
    ? propose({ action: output.action, taskId: task.id, version: task.version }, task.title) : clarify()
  if (!output.reference) {
    // Missing model reference can produce a confirmation of an unambiguous
    // visible item, but cannot authorize completion or reopening on its own.
    return semanticTodo && (isQuoted || matchesNamed || alone && isRecent) ? suggest() : clarify()
  }
  if (output.reference === 'quoted') {
    if (!isQuoted) return clarify()
  }
  if (output.reference === 'recent') {
    if (!isRecent) return clarify()
    if (!recentReference.test(command) && !(alone && localReference.test(command))) {
      return semanticTodo && alone ? suggest() : clarify()
    }
  }
  if (output.reference === 'named') {
    if (!target || !matchesNamed) {
      const matchesTask = !!target && (normalized(task.title).includes(target) || normalized(task.id) === target)
      const namedByOwner = !!target && normalized(authority!.text!).includes(target)
      // For a putative semantic alias, a model-selected ID is only a
      // proposal. The owner must confirm the displayed, versioned title.
      // Literal ambiguity stays a clarification, without selecting one match.
      return semanticTodo && namedMatches.length === 0 && (namedByOwner || matchesTask) ? suggest() : clarify()
    }
    if (!explicit && !proposing && normalized(command).replace(/^(?:就(?:是)?|选|是)\s*/u, '').replace(/(?:那|这)(?:一)?(?:条|个|项)$|[。.!！]$/gu, '').trim() !== target) return clarify()
  }
  if (proposing || output.action==='reopen') return suggest()
  try {
    const completed = completePersonalTodo(s, task.id, candidate.version)
    return { text: `“${completed.title}”已标为完成。`, replyTo: task.sourceSequence !== null ? task.receiptMessageId ?? undefined : undefined }
  } catch (error) {
    if (!(error instanceof ApiError) || !['VERSION_CONFLICT', 'INVALID_STATE'].includes(error.code)) throw error
    return { text: '这条待办的状态已变化。请核对任务页后再决定是否标为完成。' }
  }
}
