import { AgentTurnProgress, MODEL_REPLY_TEXT_LIMIT } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { instant } from './ai.js'
import { fail } from './errors.js'
import { isDatabaseBusy } from './worker-database.js'

export type ContinuousInput = {
  messageIds:string[]; firstAt:number; lastAt:number; dueAt:number;
  revision:number; text:string; supersededBy?:string; structuredSuppressed?:boolean; updatedAt:string;
}
// Process-local cancellation is only a latency optimization. Every write and
// final commit also checks the durable SQLite lease/fence across processes.
const active = new Map<string,AbortController>()
export function registerChatCall(id:string,controller:AbortController){active.set(id,controller);return()=>{if(active.get(id)===controller)active.delete(id)}}
export function abortChatCall(id:string){active.get(id)?.abort()}
export function startContinuous(messageId:string,now=Date.now()):ContinuousInput{return {messageIds:[messageId],firstAt:now,lastAt:now,dueAt:now+1200,revision:1,text:'',updatedAt:instant()}}
export function extendContinuous(old:ContinuousInput,messageId:string,now=Date.now()):ContinuousInput{
  const lastAt=Math.max(now,old.lastAt)
  return {...old,messageIds:[...old.messageIds,messageId],lastAt,dueAt:Math.min(old.firstAt+4000,lastAt+1200),revision:old.revision+1,text:'',updatedAt:instant()}
}
export function currentTurnText(s:ChatService,turnId:string){
  const row=s.db.prepare('SELECT document,request_json FROM chat_turns WHERE id=? AND owner_id=?').get(turnId,s.c.actor.id);if(!row)fail('NOT_FOUND')
  const turn=JSON.parse(String(row.document)),input=JSON.parse(String(row.request_json)) as TurnInput
  const ids=input.continuous?.messageIds??[turn.inputMessageId]
  const messages=ids.map(id=>{
    const message=s.projectedMessage(id)
    const scheduled=input.scheduledFollowupId&&input.scheduledRunId?s.db.prepare('SELECT r.message_id,r.turn_id,f.member_id FROM personal_followup_runs r JOIN personal_followups f ON f.id=r.followup_id WHERE r.id=? AND r.followup_id=?').get(input.scheduledRunId,input.scheduledFollowupId):null
    const authorizedSchedule=scheduled?.turn_id===turnId&&scheduled.member_id===s.c.actor.id&&scheduled.message_id===message.id&&message.origin==='service'&&message.senderContactId===turn.agentContactId
    if(message.conversationId!==turn.conversationId||message.sequence>input.inputSequence||!authorizedSchedule&&(message.origin!=='human'||message.senderContactId!==s.human().id))fail('FORBIDDEN')
    return message
  })
  // Only actual user submissions or the exact persisted owner-authorized
  // scheduled occurrence qualify; history, files and model answers never do.
  return messages.map(message=>message.text??'').join('\n')
}
export function supersedeTurn(s:ChatService,id:string,replacement?:string){
  const row=s.db.prepare('SELECT * FROM chat_turns WHERE id=? AND owner_id=?').get(id,s.c.actor.id);if(!row)return
  const input=JSON.parse(String(row.request_json)) as TurnInput,turn=s.materializedTurn(row)
  if(!['queued','running','waiting_input'].includes(turn.status))return
  if(input.continuous){input.continuous={...input.continuous,text:'',revision:input.continuous.revision+1,updatedAt:instant(),...(replacement?{supersededBy:replacement}:{})};s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(input),id)}
  turn.status='cancelled';turn.failure='INPUT_CHANGED';turn.version++;turn.updatedAt=instant();s.saveTurn(turn)
  s.db.prepare('UPDATE chat_turns SET fence=fence+1,lease_owner=NULL,lease_until=NULL WHERE id=?').run(id)
  abortChatCall(id)
}
export function turnProgress(s:ChatService,id:string,includeActivity=false,turn=s.turn(id)){
  const row=s.db.prepare('SELECT request_json,lease_until FROM chat_turns WHERE id=?').get(id)!,input=JSON.parse(String(row.request_json)) as TurnInput,c=input.continuous
  let phase:'queued'|'streaming'|'final'|'superseded'|'stopped'=turn.status==='succeeded'||turn.status==='waiting_input'&&turn.outputMessageId?'final':turn.status==='queued'?'queued':turn.status==='running'?'streaming':'stopped'
  // Match reconciliation's lease fence. Hide provisional output when the
  // worker has lost its lease, even if it has not yet persisted interruption.
  if(phase==='streaming'&&Number(row.lease_until)<=Date.now())phase='stopped'
  if(c?.supersededBy)phase='superseded'
  let authorized=true
  try{s.checkTurnInput(id);currentTurnText(s,id)}catch{authorized=false;if(phase!=='superseded')phase='stopped'}
  const final=authorized&&phase==='final'&&turn.outputMessageId?s.projectedMessage(turn.outputMessageId):null
  const activity=authorized&&phase==='streaming'&&includeActivity?input.ownerReadProgress?.activity:undefined
  return AgentTurnProgress.parse({turnId:id,conversationId:turn.conversationId,inputMessageIds:c?.messageIds??[turn.inputMessageId],revision:(c?.revision??0)+turn.version+(input.ownerReadProgress?.revision??0),phase,...(activity?{activity}:{}),text:authorized&&phase==='streaming'?c?.text??'':final?.text??'',finalMessageId:final?.id??null,supersededByTurnId:c?.supersededBy??null,updatedAt:[c?.updatedAt,input.ownerReadProgress?.updatedAt,turn.updatedAt].filter(Boolean).sort().at(-1)})
}
export function saveChatDelta(s:ChatService,id:string,fence:number,text:string){
  const row=s.db.prepare('SELECT * FROM chat_turns WHERE id=? AND owner_id=?').get(id,s.c.actor.id)
  if(!row||row.status!=='running'||row.fence!==fence||Number(row.lease_until)<=Date.now())return false
  const {input}=s.checkTurnInputRow(row)
  if(!input.continuous||text.length>MODEL_REPLY_TEXT_LIMIT)return false
  if(input.continuous.text===text)return true
  input.continuous={...input.continuous,text,revision:input.continuous.revision+1,updatedAt:instant()}
  s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=? AND fence=? AND status=\'running\'').run(JSON.stringify(input),id,fence)
  return true
}

const internalTags = ['think', 'thinking', 'analysis', 'reasoning', 'tool', 'tool_call', 'tool_calls',
  'function_call', 'function_calls', '|analysis|', '|reasoning|', '｜dsml｜']
const protocolFields = ['kind', 'request', 'answer', 'actions', 'arguments', 'tool', 'tool_call', 'tool_calls',
  'function_call', 'function_calls', 'waitinginput', 'authorizationevidence', 'recordwork']
const leadingEnvelope = /^\s*(?:\{\s*(?:["']|$)|\[\s*(?:[\[{"']|$))/u
const quotedMarkdownLink = /^\s*\[\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*\]\(/u
const fieldCandidate = /(?:\[\s*\{?|\{|,(?=\s*["']))\s*(?:("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')\s*(?::|$)|["']([^"'\r\n]*)$|$)/gu

function visibleDraft(text:string){
  // A bare JSON object/array may be an older reply envelope. Markdown or prose
  // can contain public examples, so inspect reserved fields there individually.
  if (leadingEnvelope.test(text) && !quotedMarkdownLink.test(text)) return ''
  for (const match of text.matchAll(/<\s*\/?([a-z0-9_|｜-]*)/giu)) {
    const name = match[1]!.toLowerCase()
    const incomplete = match.index + match[0].length === text.length
    if (internalTags.some(tag => name === tag || incomplete && tag.startsWith(name)) || name.startsWith('｜dsml｜')) {
      text = text.slice(0, match.index)
      break
    }
  }
  for (const match of text.matchAll(fieldCandidate)) {
    const field = match[1]?.slice(1, -1).replace(/\\u([0-9a-f]{4})/giu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16))).toLowerCase()
    const partial = match[2]?.toLowerCase() ?? ''
    if (field ? protocolFields.includes(field) : partial.includes('\\') || protocolFields.some(key => key.startsWith(partial))) {
      text = text.slice(0, match.index)
      break
    }
  }
  // A discarded internal payload may leave only its leading fence header.
  if (!text.trim() || /^\s*(?:`{3,}|~{3,})[^\r\n]*\s*$/u.test(text)) return ''
  // Incomplete UTF-16 pairs must wait for the following public text delta.
  return /[\uD800-\uDBFF]$/u.test(text)?text.slice(0,-1):text
}

export function chatDraftPublisher(controller:AbortController,save:(text:string)=>boolean){
  const interval=80
  let draft='',published='',lastPublished=-Infinity,closed=false
  let timer:ReturnType<typeof setTimeout>|undefined
  const schedule=(delay:number)=>{
    timer??=setTimeout(()=>{timer=undefined;publish()},delay)
  }
  const publish=()=>{
    if(closed||controller.signal.aborted)return
    const text=visibleDraft(draft)
    if(!text||text===published)return
    const remaining=interval-(performance.now()-lastPublished)
    if(remaining>0){schedule(remaining);return}
    try{
      if(!save(text)){controller.abort();return}
      published=text
      lastPublished=performance.now()
    }catch(error){
      // A busy writer can prevent this delta from being persisted. Retry only
      // the latest bounded snapshot, even if the provider sends no more text.
      if(isDatabaseBusy(error))schedule(interval)
      else controller.abort()
    }
  }
  return {
    onDelta(text:string){
      if(closed||controller.signal.aborted||typeof text!=='string'||!text)return
      if(draft.length<MODEL_REPLY_TEXT_LIMIT){
        draft+=(text.slice(0,MODEL_REPLY_TEXT_LIMIT-draft.length))
        if(!timer)publish()
      }
    },
    close(){closed=true;if(timer)clearTimeout(timer)}
  }
}
