import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { modelAgentProfile } from './agent-roles.js'
import { privateRelationshipMessage, relationshipSubjectClosed, safeRelationshipText, topicRelationshipSourcesCurrent } from './assistant-relationship-memory.js'
import type { ChatService } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { followupMessagePaused, progressScope, savedProgressPolicy } from './assistant-progress-policy.js'

const lifetimeMs = 48 * 60 * 60_000
const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')

const draftOutput = z.strictObject({
  purpose: z.enum(['ask', 'share', 'help']),
  messageId: z.string(),
  quote: z.string().trim().min(8).max(300),
  detail: z.string().trim().min(3).max(48),
  text: z.string().trim().min(8).max(180),
})

type Input = NonNullable<ReturnType<typeof outreachCuratorInput>>
type Draft = {
  member_id: string; assistant_id: string; conversation_id: string; source_message_id: string; anchor_message_id: string
  policy_version: number; profile_version: number; topic_id: string | null; topic_version: number | null
  context_key: string; detail: string; text: string; expires_at: string
}

export const outreachCuratorSystem = [
  '仅当输入带 outreach 时，才可另加 outreach 字段，独立于 action 和 relationship。没有值得发的内容就省略。',
  '设想一两天内，用户已经结束本轮聊天。挑一件此时主动开口确有用的事。仅给一个具体问题（ask）、一个可直接分享的想法（share）或一个可选择的帮忙提议（help）。',
  '不要求用户说过“提醒我”。例如用户担心组会两种条件的结果放在一张图里会混淆，可以问想让听众先看到哪一组、分享如何并排比较的想法，或提议先列一个两页讲法。选其中一个，结合具体细节说出来。',
  '优先考虑已明确的近期计划、障碍、兴趣或值得继续讨论的发现。已有答案、已完成或被更正、正在处理、不想再聊、已经作为提醒安排，或已经主动聊过的事，均省略。寒暄、泛泛问进度、单纯复述与“要接着聊某某吗”也省略。',
  '结构为 {"purpose":"ask|share|help","messageId":"...","quote":"...","detail":"...","text":"..."}。messageId 必须在 outreach.sourceMessageIds 内。quote 逐字引用该条原文。detail 是 quote 和 text 共有的具体短语。',
  'text 是实际发出的自然短句，按 outreach.personality 和用户使用的语言，只说一两句。用 detail 接到一个具体的下一点，不引述整段原话，不写问候、称谓或多条事项。',
  '只能用该条 quote 支持消息中的事实，其他消息只用于确认这件事是否已解决或已聊过。可明确给出建议，不编造结果、进度、感受、外部消息或已做过的工作，不假定何时发出，不要求用户回复。',
].join('\n')

function latestOwnerMessage(chat: ChatService, conversationId: string) {
  return chat.db.prepare(`SELECT id FROM chat_messages
    WHERE conversation_id=? AND json_extract(document,'$.origin')='human' AND json_extract(document,'$.senderContactId')=?
    ORDER BY sequence DESC LIMIT 1`).get(conversationId, chat.human().id)?.id
}

function chatSource(chat: ChatService, conversationId: string, id: string) {
  if (followupMessagePaused(chat.db, chat.c.actor.id, id)) return
  const source = chat.projectedMessage(id)
  if (source.conversationId === conversationId && source.origin === 'human' && source.senderContactId === chat.human().id &&
    !isMessageRetracted(chat, id) && privateRelationshipMessage(chat, source)) return source
}

export function outreachCuratorInput(chat: ChatService, conversationId: string, assistantId: string,
  sourceMessageIds: string[], anchorId: string, policyVersion: number) {
  const mode = chat.db.prepare('SELECT mode FROM assistant_proactive_settings WHERE member_id=?').get(chat.c.actor.id)?.mode ?? 'contextual'
  if (mode !== 'contextual' || savedProgressPolicy(chat.db, chat.c.actor.id)?.enabled === false ||
    followupMessagePaused(chat.db, chat.c.actor.id, anchorId) ||
    latestOwnerMessage(chat, conversationId) !== anchorId || !sourceMessageIds.includes(anchorId)) return undefined
  const assistant = chat.contact(assistantId)
  return { sourceMessageIds, anchorId, policyVersion, profileVersion: assistant.profile.version, personality: modelAgentProfile(assistant).personality }
}

export function applyOutreachCuration(chat: ChatService, conversationId: string, assistantId: string, input: Input, raw: unknown,
  topic: { id: string; version: number } | null, evidence: { id: string; text: string }[], now: number) {
  const parsed = draftOutput.safeParse(raw)
  if (!parsed.success) return
  const draft = parsed.data
  const source = input.sourceMessageIds.includes(draft.messageId) && chatSource(chat, conversationId, draft.messageId)
  const supplied = evidence.find(message => message.id === draft.messageId)?.text
  if (!source || !supplied?.includes(draft.quote) || !draft.quote.includes(draft.detail) || !draft.text.includes(draft.detail) ||
    !safeRelationshipText(draft.text) || /[\r\n]/.test(draft.text) || draft.text.includes(draft.quote) || key(draft.detail).length < 3) return
  if (relationshipSubjectClosed(chat, conversationId, assistantId, draft.detail, source.id)) return
  const expiresAt = Date.parse(source.createdAt) + lifetimeMs
  if (expiresAt <= now) return
  const contextKey = 'outreach:' + createHash('sha256').update(key(draft.detail)).digest('hex')
  chat.db.prepare(`INSERT INTO assistant_outreach_drafts
    (member_id,assistant_id,conversation_id,source_message_id,anchor_message_id,policy_version,profile_version,
      topic_id,topic_version,context_key,detail,text,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET
      assistant_id=excluded.assistant_id,conversation_id=excluded.conversation_id,source_message_id=excluded.source_message_id,
      anchor_message_id=excluded.anchor_message_id,policy_version=excluded.policy_version,profile_version=excluded.profile_version,
      topic_id=excluded.topic_id,topic_version=excluded.topic_version,context_key=excluded.context_key,detail=excluded.detail,
      text=excluded.text,expires_at=excluded.expires_at`).run(
    chat.c.actor.id, assistantId, conversationId, source.id, input.anchorId, input.policyVersion, input.profileVersion,
    topic?.id ?? null, topic?.version ?? null, contextKey, draft.detail, draft.text, new Date(expiresAt).toISOString(),
  )
}

export function currentOutreach(chat: ChatService, conversationId: string, assistantId: string, policyVersion: number, now: number) {
  const draft = chat.db.prepare('SELECT * FROM assistant_outreach_drafts WHERE member_id=? AND conversation_id=? AND assistant_id=? AND expires_at>?')
    .get(chat.c.actor.id, conversationId, assistantId, new Date(now).toISOString()) as Draft | undefined
  if (!draft || draft.policy_version !== policyVersion || draft.profile_version !== chat.contact(assistantId).profile.version ||
    latestOwnerMessage(chat, conversationId) !== draft.anchor_message_id || !chatSource(chat, conversationId, draft.source_message_id) ||
    (draft.anchor_message_id !== draft.source_message_id && !chatSource(chat, conversationId, draft.anchor_message_id))) return undefined
  if (relationshipSubjectClosed(chat, conversationId, assistantId, draft.detail, draft.source_message_id)) return undefined
  if (draft.topic_id) {
    if (progressScope(chat.db, chat.c.actor.id, 'topic', draft.topic_id).reduced) return undefined
    const topic = chat.db.prepare("SELECT version FROM assistant_topics WHERE id=? AND owner_id=? AND assistant_id=? AND state!='closed'")
      .get(draft.topic_id, chat.c.actor.id, assistantId)
    if (topic?.version !== draft.topic_version || !topicRelationshipSourcesCurrent(chat, draft.topic_id)) return undefined
  }
  return draft
}

export function expireOutreachDrafts(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM assistant_outreach_drafts WHERE expires_at<=?').run(new Date(now).toISOString())
}
