import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import {agentStyleInstruction,type ChatMessage,type Conversation} from '@research-agent-platform/contracts'
import type {ChatService} from './chat.js'
import {hash} from './auth.js'
import {personalWork} from './workspace.js'
import {libraryHistoryCurrent} from './research-chat-context.js'
import { findPersonalPreference, personalPreferencesFingerprint, preferenceSourceCurrent, readPersonalPreferences } from './personal-preferences.js'
import { relationshipSourceSuppressed, relationshipDerivedContextCurrent, type RelationshipSource } from './assistant-relationship-memory.js'
import { scopedMemoryReferencesCurrent, type ScopedMemoryRef } from './scoped-memory-context.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { ApiError } from './errors.js'
import { isPersonalGroupDerivedMessage } from './group-sharing-sources.js'
import { privateLearnedSkillMessage } from './learned-skill-context.js'
import { assistantMemoryMessagesCurrent } from './personal-memory-source-blocks.js'
import { longMemoryRefsCurrent } from './assistant-long-memory.js'

// Derived only from durable, currently readable messages. The owner semantic
// classifier can select bounded candidates without a second permanent copy.
export type DialogueMessage=Pick<ChatMessage,'id'|'sequence'|'origin'|'text'|'senderContactId'|'mentions'|'resources'>
export type DialogueQuote={messageId:string;sequence:number;origin:ChatMessage['origin'];senderContactId:string|null;kind:'decision'|'open_question'|'request'|'discussion';text:string;partial:boolean}
export type DialogueNotes={method:'source_quotes';scope:'current_conversation';summary:DialogueQuote[];recalled:DialogueQuote[]}
export type DialogueSource={id:string;fingerprint:string}
export type TaskSource={id:string;version:number}
export type DialogueSelection={dialogueSources?:DialogueSource[];dialogueTaskSources?:TaskSource[];memoryContextSources?:{id:string;version:number;kind:'personal'|'agent'|'assistant'|'assistant_personal'}[];relationshipLearningVersion?:number;relationshipMemorySources?:RelationshipSource[];relationshipTopicIds?:string[];scopedMemoryRefs?:ScopedMemoryRef[];contextAudit?:{version:1;recentMessages:number;summaryQuotes:number;recalledQuotes:number;taskStates:number;earlierMessagesOmitted:boolean}}
const stop=new Set(['帮我','给我','为我','一个','这个','那个','什么','怎么','一下','现在','之前','还是','已经','我们','你们','时候','请你','看看','继续','分析','研究','项目','任务','整理','帮助','工作','内容','问题','能力','智能','个人','助手','the','and','that','this','with','please','what'])
export function contextTerms(text:string){
 const value=text.normalize('NFKC').toLocaleLowerCase(),terms=new Set(value.match(/[a-z0-9_][a-z0-9_-]{1,47}/g)??[])
 for(const phrase of value.match(/[\p{Script=Han}]{2,}/gu)??[])for(let i=0;i<phrase.length-1;i++)terms.add(phrase.slice(i,i+2))
 return [...terms].filter(t=>!stop.has(t)).slice(0,96)
}
export function relatedScore(text:string,query:string){
 const value=text.normalize('NFKC').toLocaleLowerCase(),terms=contextTerms(query)
 return terms.reduce((score,term)=>score+(value.includes(term)?term.length>2?3:1:0),0)
}
// Earlier read loops persisted this platform fallback as a model answer. Keep
// the visible transcript intact, but never learn from or re-inject that text.
export function legacyOwnerReadFallback(message:Pick<ChatMessage,'origin'|'text'>){
 return message.origin==='model'&&message.text==='这次查询没有完成。请补充你想查的具体记录或范围。'
}
export function dialogueMemorySourcesCurrent(s:ChatService,input:DialogueSelection&{personalMemoryFingerprint?:string},ownerId:unknown){
 let effectivePersonal:ReturnType<typeof readPersonalPreferences>['effective']|undefined
 for(const source of input.memoryContextSources??[]){
  if(source.kind==='personal'||source.kind==='assistant_personal'){
   effectivePersonal??=readPersonalPreferences(s.db,s.c.actor.id).effective
   if(!effectivePersonal.some(value=>value.id===source.id&&value.store===source.kind&&value.version===source.version&&value.status==='confirmed'&&preferenceSourceCurrent(s,value)))return false
   continue
  }
  const r=source.kind==='assistant'
   ?s.db.prepare("SELECT status,version,subject_id FROM assistant_memories WHERE id=? AND owner_id=? AND scope='agent'").get(source.id,s.c.actor.id)
   :s.db.prepare('SELECT status,version FROM chat_memories WHERE id=?').get(source.id)
  if(!r||r.version!==source.version||r.status!==(source.kind==='agent'?'active':'confirmed'))return false
  if(source.kind==='assistant'){
   if(!assistantMemoryMessagesCurrent(s.db,s.c.actor.id,source.id))return false
   s.directory.memoryScope('private_agent',String(r.subject_id))
  }
 }
 // Legacy replies did not record individual dependencies.
 if(!input.memoryContextSources&&input.personalMemoryFingerprint&&ownerId===s.c.actor.id){
  const settings=s.db.prepare('SELECT version FROM personal_memory_settings WHERE member_id=?').get(s.c.actor.id)
  return personalPreferencesFingerprint(s.db,s.c.actor.id,Number(settings?.version??1),s)===input.personalMemoryFingerprint
 }
 return true
}
export function readableDialogueMessage(s:ChatService,id:string,fileMessageId?:string):DialogueMessage|null{
 try{
  if(isMessageRetracted(s,id)||isPersonalGroupDerivedMessage(s.db,id)||privateLearnedSkillMessage(s.db,id))return null
  const m=s.projectedMessage(id)
  if(legacyOwnerReadFallback(m)||relationshipSourceSuppressed(s,id))return null
  // Memory management/candidate receipts must never teach a revoked, corrected,
  // or unconfirmed preference again through ordinary history retrieval.
  const receipt=m.turnId?s.db.prepare('SELECT owner_id,request_json FROM chat_turns WHERE id=?').get(m.turnId):null
  if(receipt){
   const input=JSON.parse(String(receipt.request_json))
   // Attachment-derived messages belong to their selected document. Keep the
   // durable transcript intact, but do not feed old file answers/instructions
   // to an unrelated new task. Required current input bypasses this filter.
   if(input.fileSource&&input.fileSource.messageId!==fileMessageId)return null
   if(input.memoryReceipt)return null
   if(input.librarySnapshot&&!libraryHistoryCurrent(s,input))return null
   if(m.origin==='model'){
    // Read-loop answers can summarize team-scoped records. Reacquire those records
    // on demand; do not implicitly carry their contents into another model turn.
    if(input.ownerReadReceipts?.length || s.db.prepare('SELECT 1 FROM assistant_progress_deferred WHERE reply_message_id=?').get(id))return null
    if(!relationshipDerivedContextCurrent(s,input))return null
    if(input.scopedMemoryRefs?.length&&!scopedMemoryReferencesCurrent(s,input.scopedMemoryRefs))return null
    if(input.longMemoryRefs?.length&&(!m.senderContactId||!longMemoryRefsCurrent(s,m.senderContactId,input.longMemoryRefs)))return null
    if(!dialogueMemorySourcesCurrent(s,input,receipt.owner_id))return null
   }
  }
  if(!m.text||m.origin==='service')return null
  return {id:m.id,sequence:m.sequence,origin:m.origin,text:m.text,senderContactId:m.senderContactId,mentions:m.mentions,resources:m.resources}
 }catch{return null}
}
export function recentDialogue(s:ChatService,conversationId:string,through:number,requiredIds:string[],fileMessageId?:string){
 const ids=s.db.prepare('SELECT id FROM chat_messages WHERE conversation_id=? AND sequence<=? ORDER BY sequence DESC LIMIT 80').all(conversationId,through).map(r=>String(r.id))
 const required=new Set(requiredIds)
 // Required current/scheduled messages are lossless even with >80 supplements.
 return [...new Set([...ids,...requiredIds])].flatMap(id=>{
  if(!required.has(id)){const m=readableDialogueMessage(s,id,fileMessageId);return m?[m]:[]}
  const m=s.projectedMessage(id)
  return m.conversationId===conversationId&&m.sequence<=through?[{id:m.id,sequence:m.sequence,origin:m.origin,text:m.text,senderContactId:m.senderContactId,mentions:m.mentions,resources:m.resources}]:[]
 }).sort((a,b)=>a.sequence-b.sequence)
}

/** Provide both lexical archive hits and nonlexical candidates for the owner
 * semantic classifier. They are candidates, not assumed related history. */
export function ownerRecallCandidates(s:ChatService,conversationId:string,through:number,currentIds:string[],query:string):DialogueMessage[]{
 const group=s.conversation(conversationId,false)
 if(group.kind!=='personal'||group.ownerMemberId!==s.c.actor.id)return []
 const human=s.human().id,senders=new Set(group.members.filter(member=>member.status==='joined').map(member=>member.contactId))
 const {legacy,assistant}=readPersonalPreferences(s.db,s.c.actor.id)
 const memorySources=new Set([...legacy,...assistant].flatMap(value=>value.source.kind==='message'&&value.source.id?[value.source.id]:[]))
 const required=new Set(currentIds),seen=new Set<string>()
 const load=(rows:Record<string,unknown>[])=>rows.flatMap(row=>{
  const id=String(row.id)
  if(required.has(id)||seen.has(id))return []
  seen.add(id)
  const receipt=s.db.prepare(`SELECT t.request_json FROM chat_messages m JOIN chat_turns t ON t.id=json_extract(m.document,'$.turnId') WHERE m.id=?`).get(id)
  if(receipt){
   const input=JSON.parse(String(receipt.request_json))
   if(input.pageContext||input.fileSource||input.fileDocument||input.context?.length||input.skill||input.purpose||input.workTaskId||input.scheduledFollowupId||input.externalAgent||input.externalConsent||input.delegatedByTurnId||input.projectExecution||input.assistantReceipt||input.assistantMode||input.pendingFileDelegation)return []
  }
  const message=readableDialogueMessage(s,id)
  if(!message?.text||message.resources.length||!message.senderContactId||!senders.has(message.senderContactId)||
    (message.origin==='human'?message.senderContactId!==human:message.origin!=='model'))return []
  // Personal preference bodies already have a source-fenced read path. A
  // management message (including separate agent style commands without a
  // personal memory receipt) must not indirectly restore it to preflight.
  if(message.origin==='human'&&(memorySources.has(message.id)||agentStyleInstruction(message.text)))return []
  return [message]
 })
 const archive=`SELECT id,document,sequence FROM chat_messages WHERE conversation_id=? AND sequence<=? AND id NOT IN (SELECT value FROM json_each(?))
   AND json_extract(document,'$.origin') IN ('human','model') AND NOT EXISTS(SELECT 1 FROM chat_message_retractions WHERE message_id=chat_messages.id)`
 const args=[conversationId,through,JSON.stringify(currentIds)] as const
 const terms=contextTerms(query).slice(0,24)
 const rank=terms.map(term=>`CASE WHEN instr(lower(json_extract(document,'$.text')),?)>0 THEN ${term.length>2?3:1} ELSE 0 END`).join('+')
 const recent=s.db.prepare(`SELECT id FROM (${archive}) ORDER BY sequence DESC LIMIT 8`).all(...args)
 const hits=terms.length?s.db.prepare(`SELECT id,(${rank}) relevance FROM (${archive}) WHERE relevance>0 ORDER BY relevance DESC,sequence DESC LIMIT 8`).all(...terms,...args):[]
 const explicit=s.db.prepare(`SELECT DISTINCT m.id,m.sequence FROM chat_message_relations relation JOIN chat_messages m ON m.id=relation.reply_to_id
  WHERE relation.message_id IN (SELECT value FROM json_each(?)) AND m.conversation_id=? AND m.sequence<? ORDER BY m.sequence DESC LIMIT 8`).all(JSON.stringify(currentIds),conversationId,through)
 const archiveIds=s.db.prepare(`SELECT id FROM (${archive}) ORDER BY sequence DESC LIMIT 160`).all(...args)
 // Reserve room for continuations and semantic paraphrases whose words have
 // no overlap with archive facts. Explicit history reads can search beyond
 // this small preflight window.
 const count=Number(s.db.prepare(`SELECT count(*) n FROM (${archive})`).get(...args)?.n??0)
 const oldOffsets=[Math.floor(count/2),Math.floor(count/4),Math.floor(count*3/4),count-1].filter(offset=>offset>=160)
 const sampleAt=s.db.prepare(`SELECT id FROM (${archive}) ORDER BY sequence DESC LIMIT 1 OFFSET ?`)
 const oldSamples=[...new Set(oldOffsets)].flatMap(offset=>{const row=sampleAt.get(...args,offset);return row?[row]:[]})
 const samples=[8,12,20,32,48,80,120,159].flatMap(index=>archiveIds[index]?[archiveIds[index]!]:[])
 // Sample distant history before exhausting the newest lexical matches. This
 // admits older paraphrase candidates without assuming they match by meaning.
 return withDialogueFingerprintCache(s,()=>load([...explicit,...recent,...hits.slice(0,4),...oldSamples,...samples,...hits.slice(4)]).slice(0,24))
}
function quote(m:DialogueMessage,query:string,limit=420):DialogueQuote{
 const value=m.text!,terms=contextTerms(query)
 // Return an exact contiguous source excerpt; no generated conclusion or claim
 // of complete recall. NFKC can change offsets, so verify positions on raw text.
 let best=0,score=-1
 const raw=value.toLocaleLowerCase()
 for(const term of terms){const at=raw.indexOf(term);if(at<0)continue;const start=Math.max(0,at-80),candidate=value.slice(start,start+limit),rank=relatedScore(candidate,query);if(rank>score){score=rank;best=start}}
 const text=value.length<=limit?value:value.slice(best,best+limit)
 const kind=/决定|确定|就按|改为|改成|达成|同意|decided|agreed/i.test(text)?'decision':/[?？]|待确认|未解决|尚缺|需要确认/.test(text)?'open_question':m.origin==='human'&&/想要|希望|目标|需求|请|帮我|任务|want|need/i.test(text)?'request':'discussion'
 return {messageId:m.id,sequence:m.sequence,origin:m.origin,senderContactId:m.senderContactId,kind,text,partial:text!==value}
}
export function olderDialogue(s:ChatService,conversationId:string,through:number,recent:DialogueMessage[],query:string,fileMessageId?:string):DialogueNotes{
 const before=recent[0]?.sequence??through+1,terms=contextTerms(query)
 // Search the entire same-conversation archive, not just the recent window.
 // Bound projected candidates, parameters and output. SQL rows are never used
 // as readable content before the canonical per-message ACL projection.
 const sqlTerms=terms.slice(0,24),checks=sqlTerms.map(()=>"instr(lower(json_extract(document,'$.text')),?)>0")
 const rank=sqlTerms.map(term=>`CASE WHEN instr(lower(json_extract(document,'$.text')),?)>0 THEN ${term.length>2?3:1} ELSE 0 END`).join('+')
 const rows=checks.length?s.db.prepare(`SELECT id,(${rank}) relevance FROM chat_messages WHERE conversation_id=? AND sequence<=? AND (${checks.join(' OR ')}) ORDER BY relevance DESC,sequence DESC LIMIT 256`).all(...sqlTerms,conversationId,through,...sqlTerms):[]
 const candidates=rows.flatMap(r=>{const m=readableDialogueMessage(s,String(r.id),fileMessageId);return m?[m]:[]})
 const recalled=candidates.map(m=>({m,score:relatedScore(m.text!,query)})).filter(v=>v.score>0).sort((a,b)=>b.score-a.score||b.m.sequence-a.m.sequence).slice(0,8).map(v=>quote(v.m,query))
 // The rolling digest covers a bounded older section. Quotes keep decisions,
 // open questions and requests attributable; they are not confirmed memories.
 const archive=s.db.prepare('SELECT id FROM chat_messages WHERE conversation_id=? AND sequence<? ORDER BY sequence DESC LIMIT 320').all(conversationId,before).flatMap(r=>{const m=readableDialogueMessage(s,String(r.id),fileMessageId);return m?[quote(m,'',240)]:[]})
 const recalledIds=new Set(recalled.map(q=>q.messageId))
 const categoryWeight={decision:4,open_question:3,request:2,discussion:1}
 const summary=archive.filter(q=>!recalledIds.has(q.messageId)).sort((a,b)=>categoryWeight[b.kind]-categoryWeight[a.kind]||b.sequence-a.sequence).slice(0,8).sort((a,b)=>a.sequence-b.sequence)
 return {method:'source_quotes',scope:'current_conversation',summary,recalled}
}
// Derived replies can refer to overlapping earlier messages. Memoize only
// during one synchronous source validation, never across transactions or turns.
const fingerprintCaches=new WeakMap<ChatService,Map<string,string|null>>()
function withDialogueFingerprintCache<T>(s:ChatService,check:()=>T):T{
 if(fingerprintCaches.has(s))return check()
 fingerprintCaches.set(s,new Map())
 try{return check()}finally{fingerprintCaches.delete(s)}
}
export function dialogueSources(s:ChatService,ids:string[]):DialogueSource[]{
 return withDialogueFingerprintCache(s,()=>[...new Set(ids)].map(id=>({id,fingerprint:sourceFingerprint(s,id)})))
}
function sourceFingerprint(s:ChatService,id:string):string{
 const cache=fingerprintCaches.get(s)
 const known=cache?.get(id)
 if(known===null)throw new ApiError('VERSION_CONFLICT')
 if(known!==undefined)return known
 cache?.set(id,null)
 const fingerprint=computeSourceFingerprint(s,id)
 cache?.set(id,fingerprint)
 return fingerprint
}
function computeSourceFingerprint(s:ChatService,id:string){
 const m=s.projectedMessage(id)
 const receipt=m.turnId?s.db.prepare('SELECT owner_id,request_json FROM chat_turns WHERE id=?').get(m.turnId):null
 const libraryCurrent=receipt?libraryHistoryCurrent(s,JSON.parse(String(receipt.request_json))):true
 const relationshipCurrent=!relationshipSourceSuppressed(s,id) && (m.origin!=='model'||!receipt||relationshipDerivedContextCurrent(s,JSON.parse(String(receipt.request_json))))
 const refs=receipt&&m.origin==='model'?(JSON.parse(String(receipt.request_json)) as DialogueSelection).scopedMemoryRefs:undefined
 const scopeCurrent=!refs?.length||scopedMemoryReferencesCurrent(s,refs)
 const memoryCurrent=m.origin!=='model'||!receipt||dialogueMemorySourcesCurrent(s,JSON.parse(String(receipt.request_json)),receipt.owner_id)
 return hash(JSON.stringify({id:m.id,conversationId:m.conversationId,sequence:m.sequence,origin:m.origin,senderContactId:m.senderContactId,text:m.text,mentions:m.mentions,resources:m.resources,...(!libraryCurrent?{libraryCurrent:false}:{}),...(!relationshipCurrent?{relationshipCurrent:false}:{}),...(!scopeCurrent?{scopeCurrent:false}:{}),...(!memoryCurrent?{memoryCurrent:false}:{})}))
}
export function dialogueSourcesCurrent(s:ChatService,sources:DialogueSource[]){return withDialogueFingerprintCache(s,()=>sources.every(source=>sourceFingerprint(s,source.id)===source.fingerprint))}

export function dialogueTaskState(s:ChatService,group:Conversation,query:string){
 const rows=group.kind==='personal'&&group.ownerMemberId===s.c.actor.id?
  s.db.prepare('SELECT id,version FROM personal_work_tasks WHERE owner_id=? AND (conversation_id=? OR json_extract(document,\'$.sourceConversationId\')=?) ORDER BY updated_at DESC LIMIT 40').all(s.c.actor.id,group.id,group.id):
  s.db.prepare('SELECT id,version FROM personal_work_tasks WHERE conversation_id=? ORDER BY updated_at DESC LIMIT 20').all(group.id)
 const tasks=rows.flatMap(row=>{
  try{const t=personalWork(s,String(row.id));if(t.summaryOnly)return [];const result=t.result?.messageId?readableDialogueMessage(s,t.result.messageId):null;return [{source:{id:t.id,version:Number(row.version)},value:{id:t.id,title:t.title,goal:t.goal,status:t.status,participants:t.participants,nextStep:t.status==='proposed'?'owner_confirmation':t.status==='awaiting_review'?'owner_review':t.status==='running'?'await_current_reply':t.status==='blocked'?'resolve_failure':t.status==='completed'?(t.personalTodo?'completed':'accepted'):t.status==='cancelled'?'cancelled':'provide_input_or_start',...(t.result?{result:{messageId:t.result.messageId,accepted:t.result.accepted,...(result?.text?{excerpt:result.text.slice(0,600),partial:result.text.length>600}:{contentAvailable:false})}}:{})}}]}catch{return []}
 }).sort((a,b)=>relatedScore(b.value.title+' '+b.value.goal,query)-relatedScore(a.value.title+' '+a.value.goal,query)).slice(0,5)
 return tasks
}
export function taskSourcesCurrent(s:ChatService,sources:TaskSource[]){
 return sources.every(source=>{const task=personalWork(s,source.id);return !task.summaryOnly&&task.version===source.version})
}

export type DialogueTask=ReturnType<typeof dialogueTaskState>[number]
export type DialogueLayers={messages:DialogueMessage[];notes:DialogueNotes;tasks:DialogueTask[]}
export function packDialogueLayers(recent:DialogueMessage[],required:Set<string>,notes:DialogueNotes,tasks:DialogueTask[],fits:(layers:DialogueLayers)=>boolean,prioritizeRecall=false):DialogueLayers{
 let selected:DialogueLayers={messages:recent.filter(m=>required.has(m.id)),notes:{method:'source_quotes',scope:'current_conversation',summary:[],recalled:[]},tasks:[]}
 const attempt=(next:DialogueLayers)=>{if(fits(next)){selected=next;return true}return false}
 const addMessage=(m:DialogueMessage)=>{
  if(selected.messages.some(row=>row.id===m.id))return
  attempt({...selected,messages:[...selected.messages,m].sort((a,b)=>a.sequence-b.sequence),notes:{...selected.notes,summary:selected.notes.summary.filter(q=>q.messageId!==m.id),recalled:selected.notes.recalled.filter(q=>q.messageId!==m.id)}})
 }
 // Current text/file content is already in the base. Task truth and recent
 // exchanges precede archive recall; older originals use only spare room.
 for(const t of tasks)attempt({...selected,tasks:[...selected.tasks,t]})
 // Coordinating a small bounded request must preserve its relevant source
 // quote before unrelated recent small talk consumes the extra protocol room.
 if(prioritizeRecall)for(const q of notes.recalled){if(selected.messages.some(m=>m.id===q.messageId))continue;attempt({...selected,notes:{...selected.notes,recalled:[...selected.notes.recalled,q]}})}
 const optional=recent.filter(m=>!required.has(m.id)).reverse()
 for(const m of optional.slice(0,4))addMessage(m)
 for(const kind of ['recalled','summary'] as const)for(const q of notes[kind]){
  if(selected.messages.some(m=>m.id===q.messageId)||selected.notes[kind].some(old=>old.messageId===q.messageId))continue
  attempt({...selected,notes:{...selected.notes,[kind]:[...selected.notes[kind],q]}})
 }
 for(const m of optional.slice(4))addMessage(m)
 return selected
}
export function saveDialogueSelection(s:ChatService,turnId:string,input:DialogueSelection,layers:DialogueLayers,earlierMessagesOmitted:boolean){
 input.dialogueSources=dialogueSources(s,[...layers.messages.map(m=>m.id),...layers.notes.summary.map(q=>q.messageId),...layers.notes.recalled.map(q=>q.messageId),...layers.tasks.flatMap(t=>t.value.result?.messageId&&'excerpt' in t.value.result?[t.value.result.messageId]:[])])
 input.dialogueTaskSources=layers.tasks.map(t=>t.source)
 input.contextAudit={version:1,recentMessages:layers.messages.length,summaryQuotes:layers.notes.summary.length,recalledQuotes:layers.notes.recalled.length,taskStates:layers.tasks.length,earlierMessagesOmitted}
 s.db.prepare('UPDATE chat_turns SET request_json=? WHERE id=?').run(JSON.stringify(input),turnId)
}
export function memoryContextSources(s:ChatService,personal:{id:string}[],agent:{id:string;version:number}[]):NonNullable<DialogueSelection['memoryContextSources']>{
 return [...personal.map(m=>{
  const value=findPersonalPreference(s.db,s.c.actor.id,m.id)!
  return {id:m.id,version:value.version,kind:value.store}
 }),...agent.map(m=>({id:m.id,version:m.version,kind:s.db.prepare("SELECT 1 FROM assistant_memories WHERE id=? AND owner_id=? AND scope='agent'").get(m.id,s.c.actor.id)?'assistant' as const:'agent' as const}))]
}

export const dialogueContextSystem = PERSONAL_ASSISTANT_PROMPTS.dialogue
