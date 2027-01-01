import { PersonalMemoryInput,PersonalMemorySettings,personalAssistantRoutes,type Contact,type Conversation,type ChatMessage,type RequestFor } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import { memoryBudget } from '@research-agent-platform/constitution'
import { fail } from './errors.js'
import type { ChatService,ChatRequest } from './chat.js'
import {contextTerms,relatedScore} from './dialogue-context.js'
import { findPersonalPreference, listPersonalPreferences, personalMemoryView, personalPreferenceKind, personalPreferencesFingerprint, preferenceSourceCurrent, preferenceTopicKey, readPersonalPreferences, revokePersonalPreference, writePersonalPreference } from './personal-preferences.js'
import { assistantProactiveSettings, rescheduleAssistantGreeting, updateAssistantProactiveSettings } from './assistant-greetings.js'
import { managementQuestion, memoryWriteRefused } from './personal-command-intent.js'
export const personalCommands=Object.keys(personalAssistantRoutes)
export function memorySettings(s:ChatService){
 if(!s.client.readOnly)s.db.prepare('INSERT INTO personal_memory_settings(member_id) VALUES(?) ON CONFLICT DO NOTHING').run(s.c.actor.id)
 const r=s.db.prepare('SELECT * FROM personal_memory_settings WHERE member_id=?').get(s.c.actor.id)
 return PersonalMemorySettings.parse({candidateLearning:r?.candidate_learning===1,timeZone:r?.time_zone??'Asia/Shanghai',quietHours:r?.quiet_hours_json?JSON.parse(String(r.quiet_hours_json)):null,version:r?.version??1})
}
function preference(s:ChatService,id:string) {
 const value=findPersonalPreference(s.db,s.c.actor.id,id)
 if(!value||!preferenceSourceCurrent(s,value))fail('NOT_FOUND')
 return value
}
export function memory(s:ChatService,id:string){return personalMemoryView(preference(s,id))}
export function revokeMemory(s:ChatService,id:string){return personalMemoryView(revokePersonalPreference(s,preference(s,id)))}
export function saveMemory(s:ChatService,value:unknown,origin:'explicit'|'feedback'|'inferred'='explicit',source:ChatMessage|null=null,id?:string,automaticHabit=false){
 const body=PersonalMemoryInput.parse(value)
 return personalMemoryView(writePersonalPreference(s,{...body,origin,status:origin==='inferred'?'candidate':'confirmed',
  current:id?preference(s,id):undefined,automaticHabit,independentOfMessage:!source&&!automaticHabit,
  source:source?{kind:'message',id:source.id,version:null,label:null}:undefined}))
}
export function handleMemory(s:ChatService,name:string,req:ChatRequest):unknown{
 if(name==='assistantProactiveSettings')return {data:assistantProactiveSettings(s.db,s.c.actor.id)}
 if(name==='updateAssistantProactiveSettings')return {data:updateAssistantProactiveSettings(s,req.body as RequestFor<'updateAssistantProactiveSettings'>['body'])}
 if(name==='personalMemorySettings')return {data:memorySettings(s)}
 if(name==='updatePersonalMemorySettings'){
  const current=memorySettings(s),b=req.body as PersonalMemorySettings&{expectedVersion:number}
  s.c.checkVersion(current.version,b.expectedVersion)
  s.db.prepare('UPDATE personal_memory_settings SET candidate_learning=?,time_zone=?,quiet_hours_json=?,version=version+1 WHERE member_id=?').run(b.candidateLearning?1:0,b.timeZone,b.quietHours?JSON.stringify(b.quietHours):null,s.c.actor.id)
  rescheduleAssistantGreeting(s.db,s.c.actor.id,s.clock())
  return {data:memorySettings(s)}
 }
 if(name==='personalMemories'){
  const ids=listPersonalPreferences(s,String(req.query.status??'all')).map(value=>value.id)
  return s.page(name as keyof typeof personalAssistantRoutes,req.query,ids,id=>{const value=preference(s,id);if(req.query.status!=='all'&&value.status!==req.query.status)fail('NOT_FOUND');return personalMemoryView(value,req.query.view==='provenance')})
 }
 if(name==='personalMemory')return {data:memory(s,req.params.id!)}
 if(name==='createPersonalMemory')return {data:saveMemory(s,req.body)}
 if(name==='updatePersonalMemory'){const b=req.body as {expectedVersion:number};s.c.checkVersion(memory(s,req.params.id!).version,b.expectedVersion);const {expectedVersion:_,...body}=req.body as Record<string,unknown>;return {data:saveMemory(s,body,'feedback',null,req.params.id)}}
 if(name==='decidePersonalMemory'){
  const value=preference(s,req.params.id!),b=req.body as {expectedVersion:number;decision:'confirm'|'revoke'}
  s.c.checkVersion(value.version,b.expectedVersion)
  if(b.decision==='revoke')return {data:personalMemoryView(revokePersonalPreference(s,value))}
  if(value.status!=='candidate')fail('INVALID_STATE')
  return {data:personalMemoryView(writePersonalPreference(s,{...value,current:value,status:'confirmed',origin:'feedback'}))}
 }
 return undefined
}
export function ownLocalMemoryScope(s:ChatService,agent:Contact,group:Conversation){return ['personal','direct'].includes(group.kind)&&agent.identity.kind==='personal_agent'&&agent.identity.ownerMemberId===s.c.actor.id&&!agent.agentRuntime}
/** 单次注入的条数上限。与字节预算分开管：条数上限防止长尾条目淹没上下文。 */
export const memoryRecordLimit = 12
const behavioralPreference=(value:{topic:string})=>['交流与工作习惯','回复方式','称呼','语言'].includes(preferenceTopicKey(value.topic))
const isAddress=(value:{topic:string})=>preferenceTopicKey(value.topic)==='称呼'

function confirmedPersonalCandidates(s:ChatService,text:string){
 return readPersonalPreferences(s.db,s.c.actor.id).effective.filter(v=>v.status==='confirmed'&&!v.conflict&&preferenceSourceCurrent(s,v))
  .sort((a,b)=>Number(isAddress(b))-Number(isAddress(a))||Number(behavioralPreference(b))-Number(behavioralPreference(a))||relatedScore(b.topic+' '+b.content,text)-relatedScore(a.topic+' '+a.content,text)||b.updatedAt.localeCompare(a.updatedAt)||a.id.localeCompare(b.id))
}
const memoryRecord=(v:ReturnType<typeof confirmedPersonalCandidates>[number])=>({id:v.id,topic:v.topic,content:v.content,scope:v.scope,origin:v.origin,preferenceKind:personalPreferenceKind(v)})

function generatedMemoryTopic(s:ChatService,value:ReturnType<typeof confirmedPersonalCandidates>[number]){
 // Unlabelled facts use either the whole content or a truncated content
 // prefix plus a digest as their stored title. An edit can retain that title
 // even after changing the body, so inspect the owner's prior revisions too.
 if(value.topic===value.content||/…[0-9a-f]{8}$/u.test(value.topic))return true
 if(value.version===1)return false
 const table=value.store==='personal'?'personal_memory_revisions':'assistant_memory_revisions'
 const path=value.store==='personal'?'$.content':'$.payload.value'
 return !!s.db.prepare(`SELECT 1 FROM ${table} WHERE memory_id=? AND json_extract(document,'$.topic')=? AND json_extract(document,?)=? LIMIT 1`)
  .get(value.id,value.topic,path,value.topic)
}

/** A bounded index for semantic selection. Full preference bodies are only
 * projected after selection, when the answer is prepared and authority is
 * checked again. Topic labels also support selection without lexical overlap. */
export function personalMemoryCandidates(s:ChatService,agent:Contact,group:Conversation,text:string){
 if(!ownLocalMemoryScope(s,agent,group))return []
 const normalize=(value:string)=>value.normalize('NFKC').toLocaleLowerCase()
 const request=normalize(text)
 const candidates=confirmedPersonalCandidates(s,text).flatMap(v=>{
  if(!generatedMemoryTopic(s,v))return [v]
  if(!request.includes(normalize(v.topic))&&!request.includes(normalize(v.content)))return []
  return [{...v,topic:'当前请求提及的个人事实'}]
 })
 const lexical=candidates.filter(v=>behavioralPreference(v)||relatedScore(v.topic+' '+v.content,text)>0)
 const hits=new Set(lexical.map(v=>v.id)),nonlexical=candidates.filter(v=>!hits.has(v.id))
 // Include old records across the full effective preference history even when
 // newer unrelated facts contain more words from the owner's query.
 const historical=[nonlexical[Math.floor(nonlexical.length/2)],nonlexical.at(-1),nonlexical[Math.floor(nonlexical.length/4)],nonlexical[Math.floor(nonlexical.length*3/4)]]
 const ordered=[...lexical.slice(0,4),...nonlexical.slice(0,4),...historical,...lexical.slice(4,12),...nonlexical,...lexical.slice(12)]
 // The caller fits these labels into its actual prompt budget. Keeping the
 // complete ordered index here avoids an independent arbitrary recall cutoff.
 return [...new Map(ordered.filter(v=>v!==undefined).map(v=>[v.id,v])).values()].map(v=>({id:v.id,topic:v.topic,scope:v.scope}))
}

export function personalMemoryContext(s:ChatService,agent:Contact,group:Conversation,text:string,selectedMemoryIds?:readonly string[]){
 if(!ownLocalMemoryScope(s,agent,group))return {fingerprint:null,records:[],omitted:false,addressPreferenceOmitted:false}
 const settings=memorySettings(s),fingerprint=personalPreferencesFingerprint(s.db,s.c.actor.id,settings.version,s)
 const match=(topic:string)=>{const target=(text+' '+agent.displayName+' '+agent.profile.capabilityDescription).normalize('NFKC').toLocaleLowerCase();return contextTerms(topic).some(term=>target.includes(term))}
 const selected=selectedMemoryIds===undefined?undefined:new Set(selectedMemoryIds)
 // Keep standing conversational preferences even when the classifier selects
 // no topical history. With an explicit selection, unrelated general facts
 // and lexically similar topic preferences are not automatically injected.
 const eligible=confirmedPersonalCandidates(s,text).filter(v=>selected?((behavioralPreference(v)&&v.scope==='general')||selected.has(v.id)):v.scope==='general'||match(v.topic))
 // Model-ranked preferences precede incidental lexical ordering. Standing
 // behavioral preferences remain mandatory and retain their existing priority.
 if(selectedMemoryIds)eligible.sort((a,b)=>Number(behavioralPreference(b)&&b.scope==='general')-Number(behavioralPreference(a)&&a.scope==='general')||selectedMemoryIds.indexOf(a.id)-selectedMemoryIds.indexOf(b.id))
 const candidates=eligible.map(memoryRecord)
 const records:typeof candidates=[];let bytes=0
 for(const record of candidates){const size=Buffer.byteLength(JSON.stringify(record),'utf8');if(records.length>=memoryRecordLimit||bytes+size>memoryBudget)continue;records.push(record);bytes+=size}
 return {fingerprint,records,omitted:records.length<candidates.length,addressPreferenceOmitted:candidates.some(isAddress)&&!records.some(isAddress)}
}
function memoryTopic(content:string){
 if(/称呼|叫我|名字/.test(content))return '称呼'
 if(/语言|中文|英文|英语|日语/.test(content))return '语言'
 if(/写作|行文|论文.{0,5}风格/.test(content))return '写作'
 if(/回答|回复|先.{0,8}结论|简短|详细/.test(content))return '回复方式'
 if(/(?:我在|我的)(?:.{1,40})(?:工作|任职)|工作单位|所在实验室/.test(content))return '工作单位'
 return null
}
export function directlyStatedReplyStyle(value:string) { return /^(?:我(?:更)?(?:喜欢|希望)你|我习惯你)(?:以后|平时)?(?:回复|回答|说话)(?:时)?[，, ]*(?:先说结论|先给结论|直接一点|简短一点|短一点|详细一点|口语一点|自然一点|别列清单)[。！!]?$/u.test(value) }
const normalizedMemoryText=(text:string)=>text.normalize('NFKC').trim().replace(/[。.!！]+$/u,'').trim()
const addressName=(text:string)=>/^(?:以后|今后)?\s*(?:请)?(?:称呼我(?:为)?|叫我)\s*(.+?)(?:的(?:要求|偏好|记忆))?$/u.exec(normalizedMemoryText(text))?.[1]?.trim()
function forgetsPreference(target:string,value:{topic:string;content:string}) {
 const normalized=normalizedMemoryText(target)
 if(preferenceTopicKey(normalized)===preferenceTopicKey(value.topic)||normalized===normalizedMemoryText(value.content))return true
 const name=addressName(normalized)
 return preferenceTopicKey(value.topic)==='称呼'&&name!==undefined&&name===addressName(value.content)
}
export function memoryCommand(s:ChatService,text:string,message:ChatMessage,personalAssistant=false){
 const value=text.trim()
 if(memoryWriteRefused(value)){
  // A question remains normal conversation. An apparent management command
  // with a conflicting limit must instead return an explicit no-write receipt.
  if(managementQuestion.test(value)||!/^(?:请)?(?:记住|忘记|删除记忆|(?:纠正|更正)(?:我的)?(?:偏好|记忆)|以后(?:请)?(?:回答|回复|称呼我|叫我|写作|分析|处理材料))/u.test(value))return null
  const question='这条消息包含临时、引用或不保存／不修改的要求。需要改动长期记忆时，请单独明确要保存或撤回的内容。'
  return {receipt:{operation:'clarify' as const,memoryId:null,topic:null,status:null,version:0,question},text:'这次没有改动任何长期记忆。'}
 }
 const forget=/^(?:请)?(?:忘记|删除记忆)\s*[:：]?\s*(.+?)\s*[。.]?$/.exec(value)
 if(forget){
  const reference=forget[1]!.trim(),versioned=/^(.+?)[，,\s]+(?:第)?(\d+)(?:个)?版本$|^(.+?)[，,\s]+版本\s*(\d+)$/u.exec(reference)
  const target=(versioned?.[1]??versioned?.[3]??reference).trim(),expectedVersion=versioned?Number(versioned[2]??versioned[4]):undefined
  const direct=findPersonalPreference(s.db,s.c.actor.id,target)
  const matches=(direct?[direct]:listPersonalPreferences(s,'all').filter(v=>forgetsPreference(target,v)))
   .filter(v=>v.status!=='revoked'&&preferenceSourceCurrent(s,v)&&(expectedVersion===undefined||expectedVersion===v.version))
  if(matches.length!==1)return {receipt:{operation:'clarify' as const,memoryId:null,topic:null,status:null,version:0,question:'请明确要忘记的记忆主题或编号。'},text:'请明确要忘记的记忆主题或编号；尚未修改。'}
  const saved=revokeMemory(s,matches[0]!.id)
  return {receipt:{operation:'forgotten' as const,memoryId:saved.id,topic:saved.topic,status:saved.status,version:saved.version,question:null},text:`已撤回本人记忆“${saved.topic}”。`}
 }
 const explicit=/^(?:请)?记住\s*[:：]?\s*(.+)$/.exec(value),correction=/^(?:请)?(?:纠正|更正)(?:我的)?(?:偏好|记忆)\s*[:：]\s*(.+)$/.exec(value),future=/^以后(?:请)?(?:回答|回复|称呼我|叫我|写作|分析|处理材料)[^?？]+$/.test(value)
 // A directly stated, durable reply preference can arrive in ordinary conversation.
 const statedStyle = personalAssistant && directlyStatedReplyStyle(value)
 const inferred=!statedStyle&&!explicit&&!correction&&!future&&/^(?:我通常|我一般|我习惯|我更喜欢)[^?？]+$/.test(value)&&memorySettings(s).candidateLearning
 if(!statedStyle&&!explicit&&!correction&&!future&&!inferred)return null
 let content=(explicit?.[1]??correction?.[1]??value).trim(),topic=statedStyle?'回复方式':memoryTopic(content),scope:'general'|'topic'='general'
 const labeled=/^\[([^\]]{1,80})\]\s*[:：]?\s*(.+)$/.exec(content);if(labeled){topic=labeled[1]!;content=labeled[2]!;scope='topic'}
 if(correction&&!topic)return {receipt:{operation:'clarify' as const,memoryId:null,topic:null,status:null,version:0,question:'还没确定要改哪条偏好。可以写“纠正记忆：[饮食] 我喜欢茶”，原记录会先保留。'},text:'这次还没改动记忆，先确认要改的那条内容。'}
 if(!content||content.length>1000)return {receipt:{operation:'clarify' as const,memoryId:null,topic:null,status:null,version:0,question:'请把要保存的单条偏好明确写在 1000 字内。'},text:'请把要保存的单条偏好明确写在 1000 字内；尚未保存。'}
 // Unclassified explicit facts are independent records, not one mutable bucket.
 // The suffix keeps different long facts with the same prefix distinct.
 topic??=content.length<=70?content:content.slice(0,60)+'…'+hash(content).slice(0,8)
 const existed=readPersonalPreferences(s.db,s.c.actor.id).effective.some(v=>v.status==='confirmed'&&preferenceTopicKey(v.topic)===preferenceTopicKey(topic)&&preferenceSourceCurrent(s,v)),saved=saveMemory(s,{topic,content,scope},inferred?'inferred':correction?'feedback':'explicit',message)
 return {receipt:{operation:inferred?'candidate' as const:existed?'corrected' as const:'saved' as const,memoryId:saved.id,topic:saved.topic,status:saved.status,version:saved.version,question:null},text:inferred?`已记为待确认候选“${topic}”，确认后才用于后续聊天。`:`已${existed?'更新':'保存'}本人长期记忆“${topic}”。`}
}
