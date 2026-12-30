import { createHash } from 'node:crypto'
import { Deliverable, LibraryIndexEntry, type Conversation } from '@research-agent-platform/contracts'
import { z } from 'zod'
import { recentLiteratureRecommendations } from './assistant-literature.js'
import { privateRelationshipMessage, researchDecisionMemories, safeRelationshipText } from './assistant-relationship-memory.js'
import type { ChatService } from './chat.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { Collaboration } from './collaboration.js'
import { ApiError } from './errors.js'
import { hasLabMembership, selectedLab } from './lab-access.js'
import { ResearchLibraryService } from './research-library.js'
import { followupMessagePaused, taskProjectFollowupPaused } from './assistant-progress-policy.js'

const lifetime = 48 * 60 * 60_000
const prefix = 'research-decision:'
const quotedOrPlanned = /```|^\s*(?:>|[「『“"'])|(?:假设|如果|比如|例如|举例|示例|预计|计划|转述|引用)|\b(?:hypothetical(?:ly)?|suppose|for example|expect to|plan to)\b/iu
const progress = /有(?:新的?|了新)(?:数据|结果|进展)|(?:刚|已经?|本轮)(?:跑完|跑出|验证完|测完)|(?:从|由).{0,25}(?:增|降|升|变)到|新(?:数据|结果|一轮验证|增样本)|本轮结果|实测|测得|独立验证|\b(?:new (?:results?|data)|measured|we (?:ran|found|completed)|result(?:ed)? in|hold[- ]out (?:results?|accuracy))\b/iu
const finding = /\d+(?:[.,]\d+)?\s*(?:%|％|例|组|次|ms\b|s\b|fold\b|points?\b|samples?\b)|\d+[.,]\d+|收敛|复现|同向|反转|伪影|异常|通过(?:了|验证)|\b(?:converged|reproduced|passed|failed)\b/iu
const genericSubjects = new Set(['研究方向', '研究课题', '相关研究', '最新论文', '实验结果', '实验进展', '研究进展', '实验数据', '数据分析', 'machine learning', 'artificial intelligence', 'research project', 'experiment results'])
const proceduralTerms = new Set('研究 实验 组会 论文 文献 结果 数据 样本 小样本 样本量 模型 方法 分析 验证 今天 明天 下一步 这次 因为 暂时 讨论 处理 完成 模版 计划 对比 提升 趋势 重要 有限 需要 测试 about after avoid because before have leave keep use using today later work figure paper plan results result research sample samples size small data fewer missing study studies experimental experiment conditional baseline analysis want needed focus report validation method model'.split(' '))
const segmenter = new Intl.Segmenter('zh', {granularity:'word'})

const EvidenceKind = z.enum(['progress', 'task', 'library', 'index', 'arxiv'])
const Provenance = z.tuple([z.string(), z.number().int(), EvidenceKind, z.string(), z.string(), z.string(), z.number().int(), z.number().int()])
type EvidenceKind = z.infer<typeof EvidenceKind>
type Decision = ReturnType<typeof researchDecisionMemories>[number]
type Evidence = {
  kind: EvidenceKind; id: string; identity: string; createdAt: string; quote: string; match: string; link?: string
  replyTo?: string; replyDecisionSource?: string
}

function quote(value: string, max = 200) {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, ' ').trim()
  if (!text || !safeRelationshipText(text)) return undefined
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

function normalized(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

function matchesSubject(value: string, subject: string) {
  const term = normalized(subject)
  if (genericSubjects.has(term)) return false
  const normalizedValue = normalized(value)
  if (/\p{Script=Han}/u.test(term)) return term.replace(/ /gu, '').length >= 4 && normalizedValue.includes(term)
  return (term.includes(' ') || /\d/.test(term)) && term.length >= 6 && ` ${normalizedValue} `.includes(` ${term} `)
}

function researchAnchors(value: string) {
  const anchors = new Set<string>()
  // Prefer exact method/experiment terms and explicitly named aliases. Ordinals,
  // milestone labels, and generic observations about small samples are not anchors.
  for (const phrase of value.toLowerCase().normalize('NFKC').split(/[，。；;:：,！!？?\n]+/u)) {
    const words = Array.from(segmenter.segment(phrase), word => word.isWordLike ? word.segment : '')
      .filter(Boolean)
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!, next = words[i + 1] ?? ''
      if (proceduralTerms.has(word)) continue
      if (/^[a-z][a-z_-]{1,30}\d[a-z0-9_-]*$/u.test(word) || /^\p{Script=Han}{4,12}$/u.test(word)) anchors.add(word)
      if (proceduralTerms.has(next)) continue
      if (/^\p{Script=Han}{2,6}$/u.test(word) && /^\p{Script=Han}{2,6}$/u.test(next)) anchors.add(word+next)
      if (/^[a-z]{3,30}$/u.test(word) && /^[a-z]{3,30}$/u.test(next) && word.length+next.length>=10) anchors.add(`${word} ${next}`)
    }
  }
  return [...anchors]
}

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function arxivId(value: string) {
  return /^((?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7}))(?:v\d+)?$/i.exec(value)?.[1]?.toLowerCase()
}

function paperId(doi: string | null) {
  const value = doi?.replace(/^https?:\/\/doi\.org\//i, '').trim().toLowerCase()
  if (!value || !/^10\.\d{4,9}\/[a-z0-9._;:/()-]+$/i.test(value)) return undefined
  const arxivDoi = '10.48550/arxiv.'
  const translated = value.startsWith(arxivDoi) ? arxivId(value.slice(arxivDoi.length)) : undefined
  return translated ? { identity:`arxiv:${translated}`,link:`https://arxiv.org/abs/${translated}` }
    : { identity:`doi:${value}`,link:`https://doi.org/${encodeURIComponent(value).replace(/%2F/g, '/').replace(/[()]/g, encodeURIComponentParens)}` }
}

function encodeURIComponentParens(value: string) { return value === '(' ? '%28' : '%29' }

function progressEvidence(s: ChatService, conversationId: string, since: string, id?: string): Evidence[] {
  const rows = s.db.prepare(`SELECT m.id,prior.id reply_to_id,delivery.source_message_id FROM chat_messages m
    LEFT JOIN chat_message_relations relation ON relation.message_id=m.id
    LEFT JOIN chat_messages prior ON prior.id=relation.reply_to_id AND prior.conversation_id=m.conversation_id
      AND NOT EXISTS(SELECT 1 FROM chat_message_retractions WHERE message_id=prior.id)
    LEFT JOIN assistant_proactive_deliveries delivery ON delivery.message_id=prior.id AND delivery.member_id=?
      AND delivery.context_key LIKE 'research-decision:%'
    WHERE m.conversation_id=?
    AND json_extract(m.document,'$.origin')='human' AND json_extract(m.document,'$.senderContactId')=?
    AND json_extract(m.document,'$.createdAt')>=? AND (? IS NULL OR m.id=?)
    AND NOT EXISTS(SELECT 1 FROM chat_message_retractions WHERE message_id=m.id)
    ORDER BY m.sequence DESC LIMIT 60`).all(s.c.actor.id,conversationId,s.human().id,since,id??null,id??null)
  return rows.flatMap(row => {
    const message = s.projectedMessage(String(row.id))
    if (!privateRelationshipMessage(s, message) || !message.text || message.text.length > 400 ||
      quotedOrPlanned.test(message.text) || !progress.test(message.text) || !finding.test(message.text)) return []
    const line = quote(message.text, 300)
    return line ? [{ kind: 'progress' as const, id: message.id, identity: `progress:${fingerprint(normalized(line))}`,
      createdAt: message.createdAt, quote: line, match: line, replyTo: row.reply_to_id ? String(row.reply_to_id) : undefined,
      replyDecisionSource: row.source_message_id ? String(row.source_message_id) : undefined }] : []
  })
}

function libraryEvidence(s: ChatService, assistantId: string, since: string, id?: string): Evidence[] {
  const library = new ResearchLibraryService(s.db, s.c.actor)
  return library.recentPaperMetadata(assistantId, since, id).flatMap(({id,createdAt,metadata,sha256}) => {
    const line = quote(metadata.title)
    if (!line) return []
    const named = paperId(metadata.doi)
    return [{kind:'library' as const,id,createdAt,quote:line,match:`${line} ${metadata.tags.join(' ')}`,
      identity:named?.identity??`library:${sha256}`,link:named?.link}]
  })
}

function indexEvidence(s: ChatService, labId: string, since: string, id?: string): Evidence[] {
  if (!hasLabMembership(s.db,s.c.actor.id,labId)) return []
  return s.db.prepare(`SELECT document FROM library_index_entries WHERE lab_id=? AND status='active'
    AND json_extract(document,'$.createdAt')>=? AND json_extract(document,'$.purpose')='reference'
    AND json_extract(document,'$.maintainerId')=? AND json_extract(document,'$.recommended')=1
    AND (? IS NULL OR id=?) ORDER BY updated_at DESC,id LIMIT 40`).all(labId,since,s.c.actor.id,id??null,id??null).flatMap(row => {
    const entry = LibraryIndexEntry.parse(JSON.parse(String(row.document)))
    const line = quote(entry.name)
    const doi = /\b(?:doi:\s*|https?:\/\/doi\.org\/)(10\.\d{4,9}\/[a-z0-9._;:/()\-]+)/i.exec(entry.summary)?.[1]
    const arxiv = /(?:arxiv:\s*|https?:\/\/arxiv\.org\/abs\/)((?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?)/i.exec(entry.summary)?.[1]
    const base = arxiv && arxivId(arxiv)
    const named = base ? {identity:`arxiv:${base}`,link:`https://arxiv.org/abs/${base}`} : paperId(doi??null)
    return line && named ? [{kind:'index' as const,id:entry.id,createdAt:entry.createdAt,quote:line,match:`${line} ${entry.project}`, ...named}] : []
  })
}

function recommendedEvidence(s: ChatService, conversationId: string, since: string, id?: string): Evidence[] {
  return recentLiteratureRecommendations(s.db,s.c.actor,conversationId,since,id).flatMap(batch => batch.items.flatMap(item => {
    const base = arxivId(item.id), line = quote(item.title)
    return base && line ? [{kind:'arxiv' as const,id:batch.id,identity:`arxiv:${base}`,createdAt:batch.createdAt,
      quote:line,match:line,link:`https://arxiv.org/abs/${item.id}`}] : []
  }))
}

function taskEvidence(s: ChatService, labId: string, since: string, id?: string): Evidence[] {
  const c = new Collaboration(s.db, {...s.c.actor,teamLabId:labId})
  const visibility = c.visible('mine')
  return s.db.prepare(`SELECT d.task_id,d.document FROM deliverables d
    JOIN (SELECT t.id ${visibility.sql}
      AND acl.access='full' AND t.status NOT IN ('cancelled','changes_requested')
      AND json_extract(t.document,'$.taskType')='experiment') task ON task.id=d.task_id
    WHERE d.id=(SELECT newest.id FROM deliverables newest WHERE newest.task_id=d.task_id ORDER BY newest.revision DESC LIMIT 1)
    AND json_extract(d.document,'$.submittedAt')>=? AND (? IS NULL OR d.id=?)
    ORDER BY json_extract(d.document,'$.submittedAt') DESC,d.id LIMIT 40`)
    .all(...visibility.values,since,id??null,id??null).flatMap(row => {
      const result = Deliverable.parse(JSON.parse(String(row.document)))
      if (result.review?.decision === 'changes_requested') return []
      const task = c.task(String(row.task_id))
      if (taskProjectFollowupPaused(s.db, s.c.actor.id, task.id, labId)) return []
      const line = quote(result.summary)
      return line && !quotedOrPlanned.test(result.summary) && finding.test(line)
        ? [{kind:'task' as const,id:result.id,identity:`task:${result.id}`,createdAt:result.submittedAt,
          quote:line,match:`${task.title} ${line}`}]
        : []
    })
}

function evidence(s: ChatService, conversationId: string, assistantId: string, at: number, kind?: EvidenceKind, id?: string) {
  const since = new Date(at - lifetime).toISOString(), lab = selectedLab(s.db, s.c.actor.id, s.c.actor.labId)
  const readers = {
    progress: () => progressEvidence(s,conversationId,since,id), task: () => taskEvidence(s,lab,since,id),
    library: () => libraryEvidence(s,assistantId,since,id), index: () => indexEvidence(s,lab,since,id),
    arxiv: () => recommendedEvidence(s,conversationId,since,id),
  }
  return (kind ? readers[kind]() : Object.values(readers).flatMap(read => read()))
    .filter(item => Date.parse(item.createdAt) <= at)
}

function matches(s: ChatService, decision: Decision, item: Evidence) {
  if (followupMessagePaused(s.db, s.c.actor.id, decision.source.messageId)) return false
  const source = s.projectedMessage(decision.source.messageId)
  if (decision.status !== 'active' || Date.parse(item.createdAt) <= Date.parse(source.createdAt) || !quote(decision.text,600)) return false
  if (item.replyTo === source.id || item.replyDecisionSource === source.id || matchesSubject(item.match,decision.subject)) return true
  return researchAnchors(`${decision.subject}。${decision.text}`).some(anchor=>matchesSubject(item.match,anchor))
}

function continuation(decision: Decision, item: Evidence, policyVersion: number, profileVersion: number) {
  const provenance: z.infer<typeof Provenance> = [decision.id,decision.version,item.kind,item.id,item.identity,
    fingerprint(JSON.stringify([item.quote,item.link??null])),policyVersion,profileVersion]
  return {
    context_key: prefix + JSON.stringify(provenance), source_message_id: decision.source.messageId,
    replyTo: item.kind === 'progress' ? item.id : decision.source.messageId,
    detail: decision.subject, researchDecision: {subject:decision.subject,quote:quote(decision.text,600)!},
    evidence: {kind:item.kind,quote:item.quote}, link: item.link,
  }
}

export function nextResearchContinuation(s: ChatService, conversation: Conversation, assistantId: string, policyVersion: number, at: number) {
  const decisions = researchDecisionMemories(s,conversation,assistantId,at).filter(value => value.status === 'active')
  if (!decisions.length) return
  const seen = new Set(s.db.prepare(`SELECT json_extract(substr(context_key,?), '$[4]') identity FROM assistant_proactive_deliveries
    WHERE member_id=? AND context_key LIKE 'research-decision:%'`).all(prefix.length+1,s.c.actor.id).map(row => row.identity))
  const fresh = evidence(s,conversation.id,assistantId,at).sort((a,b) => b.createdAt.localeCompare(a.createdAt))
  for (const item of fresh) {
    if (seen.has(item.identity)) continue
    const decision = decisions.find(value => matches(s,value,item))
    if (decision) return continuation(decision,item,policyVersion,s.contact(assistantId).profile.version)
  }
}

export function isResearchContinuation(contextKey: string) { return contextKey.startsWith(prefix) }

export function groundedContinuationText(text: string, pending: ReturnType<typeof continuation>) {
  if (!text.includes(pending.detail) || /(?:看过|读过|已读完|看完|读了全文|全文读完|\bI (?:have )?read the (?:full )?(?:paper|article)\b)/iu.test(text)) return false
  const source = pending.evidence.quote
  // Keep all stated numerical data traceable to either the old decision or the
  // fresh evidence. A short copied finding can be enough for long reports.
  const numbers = (value:string) => value.normalize('NFKC').match(/\d+(?:[.,]\d+)?(?:\s*%)?/gu) ?? []
  const known = new Set(numbers(`${pending.researchDecision.quote} ${source}`).map(value=>value.replace(/\s/gu,'')))
  if (numbers(text).some(value=>!known.has(value.replace(/\s/gu,'')))) return false
  if (text.includes(source)) return true
  if (pending.evidence.kind !== 'progress' && pending.evidence.kind !== 'task') {
    return researchAnchors(source).some(anchor => matchesSubject(text,anchor) && !matchesSubject(pending.detail,anchor))
  }
  const chars = Array.from(source)
  const excerptLength = /\p{Script=Han}/u.test(source) ? 10 : 18
  return chars.some((_,index) => {
    const excerpt = chars.slice(index,index+excerptLength).join('')
    return excerpt.length >= excerptLength && finding.test(excerpt) && text.includes(excerpt) && !pending.researchDecision.quote.includes(excerpt)
  })
}

export function currentResearchContinuation(s: ChatService, conversation: Conversation, assistantId: string, policyVersion: number, at: number, contextKey: string) {
  try {
    const parsed = Provenance.safeParse(JSON.parse(contextKey.slice(prefix.length)))
    if (!parsed.success) return
    const [decisionId,version,kind,id,identity] = parsed.data
    const decision = researchDecisionMemories(s,conversation,assistantId,at).find(value => value.id === decisionId && value.version === version)
    if (!decision) return
    const item = evidence(s,conversation.id,assistantId,at,kind,id).find(item => item.identity === identity)
    if (!item || !matches(s,decision,item) || isMessageRetracted(s,decision.source.messageId)) return
    const current = continuation(decision,item,policyVersion,s.contact(assistantId).profile.version)
    if (current.context_key === contextKey) return current
  } catch (error) {
    if (!(error instanceof ApiError) && !(error instanceof SyntaxError)) throw error
  }
}
