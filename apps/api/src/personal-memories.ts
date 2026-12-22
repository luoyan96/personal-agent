import { PersonalMemoryInput,PersonalMemorySettings,personalAssistantRoutes,type Contact,type Conversation,type ChatMessage,type RequestFor } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import { memoryBudget } from '@research-agent-platform/constitution'
import { fail } from './errors.js'
import type { ChatService,ChatRequest } from './chat.js'
import {contextTerms,relatedScore} from './dialogue-context.js'
import { findPersonalPreference, listPersonalPreferences, personalMemoryView, personalPreferencesFingerprint, preferenceSourceCurrent, preferenceTopicKey, readPersonalPreferences, revokePersonalPreference, writePersonalPreference } from './personal-preferences.js'
import { assistantProactiveSettings, rescheduleAssistantGreeting, updateAssistantProactiveSettings } from './assistant-greetings.js'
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
  return s.page(name as keyof typeof personalAssistantRoutes,req.query,ids,id=>{const value=memory(s,id);if(req.query.status!=='all'&&value.status!==req.query.status)fail('NOT_FOUND');return value})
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
const memoryRecord=(v:ReturnType<typeof confirmedPersonalCandidates>[number])=>({id:v.id,topic:v.topic,content:v.content,scope:v.scope,origin:v.origin})

/** A bounded set for the classifier to judge by meaning. Topic preferences
 * can be proposed even without lexical overlap. Source authority is checked
 * before their content is shown to the model. */
export function personalMemoryCandidates(s:ChatService,agent:Contact,group:Conversation,text:string){
 if(!ownLocalMemoryScope(s,agent,group))return []
 const candidates=confirmedPersonalCandidates(s,text)
 const lexical=candidates.filter(v=>behavioralPreference(v)||relatedScore(v.topic+' '+v.content,text)>0)
 const hits=new Set(lexical.map(v=>v.id)),nonlexical=candidates.filter(v=>!hits.has(v.id))
 return [...lexical.slice(0,4),...nonlexical.slice(0,4),...lexical.slice(4,12),...nonlexical.slice(4,12),...lexical.slice(12),...nonlexical.slice(12)].slice(0,24).map(memoryRecord)
}

export function personalMemoryContext(s:ChatService,agent:Contact,group:Conversation,text:string,selectedMemoryIds?:readonly string[]){
 if(!ownLocalMemoryScope(s,agent,group))return {fingerprint:null,records:[],omitted:false,addressPreferenceOmitted:false}
 const settings=memorySettings(s),fingerprint=personalPreferencesFingerprint(s.db,s.c.actor.id,settings.version,s)
 const match=(topic:string)=>{const target=(text+' '+agent.displayName+' '+agent.profile.capabilityDescription).normalize('NFKC').toLocaleLowerCase();return contextTerms(topic).some(term=>target.includes(term))}
 const selected=selectedMemoryIds===undefined?undefined:new Set(selectedMemoryIds)
 // Keep standing conversational preferences even when the classifier selects
 // no topical history. With an explicit selection, unrelated general facts
 // and lexically similar topic preferences are not automatically injected.
 const candidates=confirmedPersonalCandidates(s,text).filter(v=>selected?((behavioralPreference(v)&&v.scope==='general')||selected.has(v.id)):v.scope==='general'||match(v.topic)).map(memoryRecord)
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
export function memoryCommand(s:ChatService,text:string,message:ChatMessage,personalAssistant=false){
 const value=text.trim(),first=value.split(/[，,。;；\n]/)[0]!
 if(/[?？]$/.test(first)||/[，,。;；]\s*(?:但|不过|其实)?\s*(?:只是引用|只是举例|不要保存|别保存|不要记住|别记住|不是真的)/.test(value))return null
 const forget=/^(?:请)?(?:忘记|删除记忆)\s*[:：]?\s*(.+?)\s*[。.]?$/.exec(value)
 if(forget){
  const target=forget[1]!.trim(),direct=findPersonalPreference(s.db,s.c.actor.id,target)
  const topic=preferenceTopicKey(memoryTopic(target)??target)
  const matches=direct&&direct.status!=='revoked'&&preferenceSourceCurrent(s,direct)?[direct]:
   listPersonalPreferences(s,'all').filter(v=>v.status!=='revoked'&&preferenceTopicKey(v.topic)===topic)
  if(matches.length!==1)return {receipt:{operation:'clarify' as const,memoryId:null,topic:null,status:null,version:0,question:'请明确要忘记的记忆主题或编号。'},text:'请明确要忘记的记忆主题或编号；尚未修改。'}
  const saved=revokeMemory(s,matches[0]!.id)
  return {receipt:{operation:'forgotten' as const,memoryId:saved.id,topic:saved.topic,status:saved.status,version:saved.version,question:null},text:`已撤回本人记忆“${saved.topic}”。`}
 }
 const explicit=/^(?:请)?记住\s*[:：]?\s*(.+)$/.exec(value),correction=/^(?:请)?(?:纠正|更正)(?:我的)?(?:偏好|记忆)\s*[:：]\s*(.+)$/.exec(value),future=/^以后(?:请)?(?:回答|回复|称呼我|叫我|写作|分析|处理材料)[^?？]+$/.test(value)
 // A directly stated, durable reply preference can arrive in ordinary conversation.
 const statedStyle = personalAssistant && directlyStatedReplyStyle(value) && assistantProactiveSettings(s.db,s.c.actor.id).learnFromChat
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
