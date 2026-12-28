import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { AgentTurn, Conversation } from '@research-agent-platform/contracts'
import { unquotedOwnerText } from './assistant-workbench-intent.js'
import { isMessageRetracted } from './chat-message-actions.js'
import type { ChatService, TurnInput } from './chat.js'

export const assistantOwnerIntakeSystem = PERSONAL_ASSISTANT_PROMPTS.intake

export const assistantTeamProposalSystem = PERSONAL_ASSISTANT_PROMPTS.teamProposal

const bareSchedule = /^[\p{N}\s./:\-–—年月日号时分点星期周一二三四五六七八九十天今明后本下上下个]+$/u
const wrappedData = /^\s*<[^>]+>[\s\S]*?<\/[^>]+>\s*$/gmu
const withdrawnMandate = /\b(?:do not|don't|never|no need to)\s+(?:delegate|assign|take ownership|track|continue|create)\b|(?:别|不(?:要|用|必|想|能|会)|无需|取消|停止)\s*[^，。！？；\n]{0,12}(?:交给|跟进|推进|负责|处理|持续)/iu
// Compatibility for the original proposal without a mandate. It covers only
// clear ownership/continuation wording; new phrasings use semantic evidence.
export function legacyProjectMandate(text: string) {
  const request = unquotedOwnerText(text)
  return /交给你|持续(?:跟进|推进|负责|整理|处理|盯)|\b(?:take ownership|keep tracking|continue (?:tracking|leading))\b/iu.test(request)
}

export function ownerIntakeEvidence(
  s: ChatService, group: Conversation, turn: AgentTurn, input: TurnInput, evidence: string, provenanceOnly = false,
) {
  if (!input.assistantProjectEntry || !input.dailyChat || input.continuous?.structuredSuppressed ||
      input.scheduledFollowupId || input.projectExecution || group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id) return false
  const agent = s.joinedAgent(group, turn.agentContactId)
  if (agent.identity.kind !== 'personal_agent' || agent.identity.ownerMemberId !== s.c.actor.id ||
      agent.profile.role !== 'coordinator' || agent.agentRuntime) return false
  const quote = unquotedOwnerText(evidence.replace(wrappedData, ''), true)
  if (!quote || bareSchedule.test(quote.replace(/[\p{P}\s]+$/gu, ''))) return false
  return (input.continuous?.messageIds ?? [turn.inputMessageId]).some(id => {
    if (isMessageRetracted(s, id)) return false
    const message = s.projectedMessage(id)
    if (message.conversationId !== turn.conversationId || message.sequence > input.inputSequence ||
        message.origin !== 'human' || message.senderContactId !== s.human().id || !message.text?.includes(evidence)) return false
    const ownerText = unquotedOwnerText(message.text.replace(wrappedData, ''), true)
    if (!ownerText.includes(quote)) return false
    if (provenanceOnly) return true
    if (withdrawnMandate.test(ownerText)) return false
    // Evidence within an interrogative sentence is insufficient to commit work.
    // A separate direct instruction still qualifies in a mixed message.
    const sentences = ownerText.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/gu) ?? []
    return sentences.some(sentence => {
      if (/[？?]\s*$/u.test(sentence)) return false
      const statement = sentence.trim().replace(/[。！!；;]$/u, '')
      return /\p{L}/u.test(statement) && (quote.includes(statement) || sentence.includes(quote))
    })
  })
}

// A negative file constraint can only remove authority. It never selects
// an executor or grants a text commission.
const fileVeto=/(?:^|[，,。；;\n])\s*(?:(?:请|先)?(?:不用|不要|别|不必|无需|不需要)(?:再)?(?:生成|制作|创建|输出|交付|导出)?(?:任何)?文件|no files?|without (?:a )?file)\s*(?=[。！!，,；;\n]|$)/iu
export function declinesFile(text:string) {
  return fileVeto.test(unquotedOwnerText(text,true))
}

// Semantic choice still needs a current, unquoted instruction. These are
// negative authorization checks, not a vocabulary of recognized commissions.
// A polite imperative can end with a question mark; capability questions,
// examples and withdrawn requests cannot authorize a write.
export function ownerSemanticCommissionEvidence(s:ChatService,group:Conversation,turn:AgentTurn,input:TurnInput,evidence:string,textProject=false) {
  if(!ownerIntakeEvidence(s,group,turn,input,evidence,true))return false
  const quote=unquotedOwnerText(evidence,true)
  const original=unquotedOwnerText((input.continuous?.messageIds??[turn.inputMessageId]).map(id=>s.projectedMessage(id).text??'').join('\n'),true)
  const current=textProject ? original.split(/(?<=[，,。；;\n])/u).filter(part=>!fileVeto.test(part)).join('') : original
  const deniedAction='(?:把|将|做|制作|生成|创建|建立|交付|导出|安排|委托|让|交给|开|执行|(?:修改|编辑)(?!\\s*(?:其他|其它|其余|剩余|别的|原件)))'
  const denies=new RegExp(`(?:^|[，,。；;\\n])\\s*(?:(?:但|不过|只是|其实|先|暂时|请)\\s*)*(?:不用|不要|别|不必|无需|取消|停止)\\s*${deniedAction}|不是(?:请|让|要)\\s*(?:你|真的)?\\s*(?:做|制作|生成|创建|安排|执行|修改|委托)|\\b(?:do not|don't|never|no need to|not asking you to)\\s+(?:make|create|generate|delegate|assign|open|produce|export|deliver|(?:edit|revise)(?!\\s+(?:other|anything else|the original)\\b))\\b`, 'iu')
  const hypothetical=/^(?:(?:我想|我只是|我)[问想]?\s*)?(?:假如|如果|假设|比如|例如|举个例子|只是举例|只(?:想|是)\s*(?:问|讨论|了解)|请问|你(?:是否|会不会|会|能不能|能|可以)(?!\s*(?:帮我|替我|为我|把|将))|怎么|如何)|\b(?:for example|example request|suppose|hypothetically|just asking|how to|what if|do you support)\b/iu
  const polite=/^(?:(?:请问)?(?:你)?(?:能否|能不能|能|可以)\s*(?:帮我|替我|为我|把|将)|(?:can|could|would)\s+you\s+(?:please\s+)?(?:help me|make|create|generate|edit|revise|delegate|produce|export|deliver)\b)/iu
  const cancellation=/(?:^|[，,。；;\n])\s*(?:算了|先不做|先不改|不做了|不改了|不用了|取消吧|never mind|cancel it)\s*(?=[。！!，,；;\n]|$)/iu
  // Declining a file cannot cancel a separate text-only assignment.
  if(!textProject && fileVeto.test(current))return false
  if(denies.test(current)||cancellation.test(current)||hypothetical.test(current)&&!polite.test(current)||hypothetical.test(quote)&&!polite.test(quote))return false
  if(/[?？]\s*$/u.test(current)&&!polite.test(current)&&!ownerIntakeEvidence(s,group,turn,input,evidence))return false
  return true
}

export function projectAssignmentLines(
  commitments: { contactId: string | null; title: string; dueDate?: string | null; dueAt: string | null }[],
  coordinatorId: string, displayName: (id: string) => string,
) {
  const byAssignee = new Map<string, string[]>()
  for (const commitment of commitments) {
    const id = commitment.contactId ?? coordinatorId
    const due = commitment.dueDate ?? commitment.dueAt
    const titles = byAssignee.get(id) ?? []
    titles.push(due ? `${commitment.title}（${due}）` : commitment.title)
    byAssignee.set(id, titles)
  }
  return [...byAssignee].map(([id, titles]) => `${displayName(id)}：${titles.join('；')}`)
}
