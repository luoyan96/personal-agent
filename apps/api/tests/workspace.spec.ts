import { rewindCompanionMigrations } from './helpers/legacy-companion-migrations.js'
import {randomBytes,randomUUID,createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,it,expect,vi} from 'vitest'
import {routes,type RouteName,AgentTurn,PersonalWorkTask,WorkResult,WorkbenchCard} from '@research-agent-platform/contracts'
import {readConfig} from '../src/config.js'
import {migrate,openDatabase} from '../src/database.js'
import {createServer} from '../src/server.js'
import {ChatWorker} from '../src/chat-worker.js'
import {serviceFor,type ModelCall,type ModelResult} from '../src/execution-worker.js'
import {ChatService} from '../src/chat.js'
import {listTaskChains} from '../src/task-chain-read.js'
import { conversationDialoguePolicy, conversationDialogueStyle, researchConversationPolicy } from '../src/conversation-policy.js'
const clean:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{for(const f of clean.splice(0).reverse())await f()})
const model=(text:string,overrides:Partial<ModelResult>={}):ModelResult=>({text,inputTokens:80,outputTokens:90,elapsedMs:10,failure:null,...overrides})
const profile={displayName:'文稿助手',introduction:'讨论提供的文字',capabilityDescription:'分析结构与改写',personality:'简洁'}
async function setup(){
 const root=process.env.WORKSPACE_EVIDENCE_ROOT??tmpdir();mkdirSync(root,{recursive:true});const dir=mkdtempSync(join(root,'workspace-'));clean.push(()=>rmSync(dir,{recursive:true,force:true}))
 const key=join(dir,'key');writeFileSync(key,randomBytes(32).toString('hex'),{mode:0o600});const config=readConfig({NODE_ENV:'test',DATABASE_PATH:join(dir,'db.sqlite'),BLOB_ROOT:join(dir,'blobs'),APP_ORIGIN:'http://127.0.0.1:4493',B3_AI_ENABLED:'1',LAB_CREDENTIAL_KEY_FILE:key});mkdirSync(config.blobRoot);const db=openDatabase(config.databasePath,true);clean.push(()=>db.close());migrate(db)
 let app=createServer(config),url=await app.listen({host:'127.0.0.1',port:0});clean.push(()=>app.close());const people:{id:string;cookie:string;csrf:string;username:string}[]=[]
 const call=async(name:RouteName,body:unknown=null,params:Record<string,string>={},actor=0,query='',key=randomUUID(),modern=true,capabilities:Record<string,string>={})=>{const route=routes[name],res=await fetch(url+route.path.replace(/\{(\w+)\}/g,(_,k:string)=>params[k]!)+query,{method:route.method,headers:{origin:config.origin,'content-type':'application/json','idempotency-key':key,...(modern?{'x-acceptcat-task-files':'files-v1','x-acceptcat-personal-todo':'todo-v1','x-acceptcat-personal-todo-editing':'todo-v2'}:{}),...capabilities,...(people[actor]?{cookie:people[actor].cookie,'x-csrf-token':people[actor].csrf}:{})},...(route.method==='GET'?{}:{body:JSON.stringify(body)})}),text=await res.text();return {status:res.status,text,value:name==='researchFileContent'?text:JSON.parse(text),cookie:res.headers.get('set-cookie')?.split(';')[0]??''}}
 const ok=async(name:RouteName,body:unknown=null,params:Record<string,string>={},actor=0,query='',key=randomUUID())=>{const res=await call(name,body,params,actor,query,key);expect(res.status,res.text).toBeLessThan(300);return res.value.data}
 for(const actor of [0,1,2]){const username=`workspace_${actor}_${randomUUID().slice(0,8)}`,password='12345678';await ok('register',{username,password,displayName:`真实HTTP测试者${actor}`},{},actor);const login=await call('login',{username,password},{},actor);people[actor]={id:login.value.data.id,cookie:login.cookie,csrf:'',username};people[actor]!.csrf=(await ok('session',null,{},actor)).csrfToken;await ok('createPersonalModel',{name:'合成模型',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey:`synthetic-person-${actor}`},{},actor)}
 const own=async(actor=0)=>ok('personalConversation',{}, {},actor)
 const accept=async(contactId:string,requester=0,decider=1)=>{const c=await ok('requestContact',{}, {id:contactId},requester);return ok('decideContactRequest',{expectedVersion:c.relationship.version,decision:'accept'},{id:c.relationship.requestId},decider)}
 const human=async(actor:number)=>(await ok('chatContacts',null,{},0,`?scope=global&search=${people[actor]!.username}`)).find((c:{identity:{kind:string}})=>c.identity.kind==='human')
 const tick=(call:ModelCall)=>new ChatWorker(db,config,call).tick()
 return {db,config,people,call,ok,own,accept,human,tick,restart:async()=>{await app.close();app=createServer(config);url=await app.listen({host:'127.0.0.1',port:0})},chat:(actor=0)=>new ChatService(serviceFor(db,people[actor]!.id,config).c,config)}
}
describe('social workspace actual HTTP/SQLite; model and IM transport deliberately synthetic',{timeout:45000},()=>{
 it('lets a joined cross-space colleague invite their own assistant and contacts without granting task or lab access',async()=>{
  const s=await setup(),colleague=await s.human(1),third=await s.human(2)
  await s.accept(colleague.id);await s.accept(third.id,1,2)
  const assistant=await s.ok('createPersonalAgent',profile,{},1)
  let group=await s.ok('imCreateGroup',{title:'成员可以拉人和自己的助手',contactIds:[colleague.id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  expect((await s.ok('chatConversation',null,{id:group.id},1)).allowedActions).toContain('invite')
  expect((await s.call('chatConversation',null,{id:group.id},2)).status).toBe(404)
  expect((await s.call('imInviteContact',{contactId:assistant.id,expectedConversationVersion:group.version},{id:group.id},1)).value.error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
  expect(group.members.some((m:{contactId:string})=>m.contactId===assistant.id)).toBe(false)
  const command={contactId:third.id,expectedConversationVersion:group.version},key=randomUUID()
  group=await s.ok('imInviteContact',command,{id:group.id},1,'',key)
  expect((await s.ok('imInviteContact',command,{id:group.id},1,'',key)).version).toBe(group.version)
  expect((await s.ok('chatConversation',null,{id:group.id},2)).allowedActions).toEqual(['send','invite'])
  expect(group.members.filter((m:{status:string})=>m.status==='joined')).toHaveLength(4)
  expect(s.db.prepare('SELECT count(*) n FROM chat_invitations WHERE conversation_id=?').get(group.id)!.n).toBe(0)
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n).toBe(0)
  expect(s.db.prepare('SELECT lab_id FROM members WHERE id=?').get(s.people[2]!.id)!.lab_id).not.toBe(s.db.prepare('SELECT lab_id FROM members WHERE id=?').get(s.people[0]!.id)!.lab_id)
  // Friendship is still checked live: the whole route through this colleague
  // disappears after the owner withdraws it, including old idempotent receipts.
  const relationship=(await s.ok('chatContact',null,{id:colleague.id})).relationship
  await s.ok('revokeContact',{expectedVersion:relationship.version},{id:colleague.id})
  expect((await s.call('chatConversation',null,{id:group.id},1)).status).toBe(200)
  expect((await s.call('chatConversation',null,{id:group.id},2)).status).toBe(200)
  expect((await s.call('imInviteContact',command,{id:group.id},1,'',key)).status).toBe(200)
 })
 it('requires explicit publication and consultation settings; withdrawal invalidates cached discovery',async()=>{
  const s=await setup(),other=await s.own(1),agent=await s.ok('createPersonalAgent',profile,{},1)
  await s.ok('createPersonalMemory',{topic:'私有偏好',content:'PRIVATE_MEMORY_NEVER_PUBLIC',scope:'general'},{},1)
  expect(await s.ok('capabilityPublications')).toEqual([])
  const a=await s.ok('publishCapability',{contactId:agent.id,expectedVersion:0,tags:['写作']},{},1),h=await s.human(1)
  const b=await s.ok('publishCapability',{contactId:h.id,expectedVersion:0,tags:['协作']},{},1)
  const page=await s.call('capabilityPublications',null,{},0,'?limit=1'),cursor=page.value.nextCursor;expect(cursor).toBeTruthy();expect(page.text).not.toContain('PRIVATE_MEMORY_NEVER_PUBLIC');expect(page.text).not.toContain('synthetic-person-1');expect(page.text).not.toContain('encrypted_api_key')
  expect((await s.call('createDirectConversation',{contactId:agent.id})).status).toBe(403)
  await s.ok('updateAgentConsultation',{expectedVersion:0,mode:'free'},{id:agent.id},1)
  const direct=await s.ok('createDirectConversation',{contactId:agent.id});expect(direct.members.some((m:{contactId:string})=>m.contactId===agent.id)).toBe(true)
  const last=page.value.data[0].id===a.id?b:a;await s.ok('withdrawCapability',{expectedVersion:last.version},{id:last.id},1)
  expect((await s.ok('capabilityPublications',null,{},0,`?limit=1&cursor=${encodeURIComponent(cursor)}`))).toEqual([]);expect((await s.call('capabilityPublication',null,{id:last.id})).status).toBe(404);expect((await s.call('withdrawCapability',{expectedVersion:a.version},{id:a.id},2)).status).toBe(404)
  expect(other.agent.id).not.toBe(agent.id)
 })
 it('keeps invitations and versioned delivery inside the task without creating or sending into a chat',async()=>{
  const s=await setup(),foreign=await s.human(1),third=await s.human(2)
  await s.accept(foreign.id);await s.accept(third.id,0,2)
  const group=await s.ok('imCreateGroup',{title:'已有合成群',contactIds:[foreign.id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  const archived=await s.ok('sendChatMessage',{text:'旧聊天里的合成结果'},{id:group.id},1)
  const snapshot=()=>s.db.prepare('SELECT document FROM chat_messages ORDER BY id').all()
  const before=snapshot(),count=s.db.prepare('SELECT count(*) n FROM chat_conversations').get()!.n
  const task=await s.ok('createPersonalWorkTask',{title:'合成协作任务',goal:'分析合成段落',contactIds:[foreign.id]})
  const activation=randomUUID()
  let active=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id},0,'',activation)
  expect((await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id},0,'',activation)).conversationId).toBeNull()
  expect((await s.call('socialConversation',null,{id:task.id})).status).toBe(404)
  expect(await s.ok('personalWorkTask',null,{id:task.id},1)).toMatchObject({summaryOnly:true,goal:null,result:null,conversationId:null})
  expect((await s.ok('workbench',null,{},1,'?category=awaiting_me')).find((card:{taskId:string})=>card.taskId===task.id)).toMatchObject({summaryOnly:true,allowedActions:['accept','decline']})
  // Exercise a historical group link. Further task invitations cannot grant its ACL.
  s.db.prepare('UPDATE personal_work_tasks SET conversation_id=? WHERE id=?').run(group.id,task.id)
  s.db.prepare('INSERT INTO social_groups VALUES (?,?) ON CONFLICT(conversation_id) DO UPDATE SET task_id=excluded.task_id').run(group.id,task.id)
  s.db.prepare("UPDATE personal_work_tasks SET document=json_set(document,'$.resultMessageId',?) WHERE id=?").run(archived.message.id,task.id)
  expect((await s.ok('personalWorkTask',null,{id:task.id})).result).toMatchObject({messageId:archived.message.id,summary:'旧聊天里的合成结果'})
  active=await s.ok('invitePersonalWorkContact',{expectedVersion:active.version,contactId:third.id},{id:task.id})
  expect((await s.call('chatConversation',null,{id:group.id},2)).status).toBe(404)
  expect(await s.ok('chatInvitations',null,{},2)).toEqual([])
  const current=await s.ok('decidePersonalWorkTask',{expectedVersion:active.version,decision:'accept'},{id:task.id},2)
  expect(current).toMatchObject({summaryOnly:false,goal:'分析合成段落',conversationId:null,result:null})
  const key=randomUUID(),submission={expectedVersion:current.version,text:'合成任务结果'}
  const output=await s.ok('submitPersonalWorkResult',submission,{id:task.id},2,'',key)
  expect(output).toMatchObject({status:'awaiting_review',result:{accepted:false,messageId:null}})
  const deliverableId=output.result.deliverableId
  expect((await s.ok('submitPersonalWorkResult',submission,{id:task.id},2,'',key)).result.deliverableId).toBe(deliverableId)
  expect((await s.call('personalWorkContent',null,{id:task.id,contentId:deliverableId},1)).status).toBe(404)
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:output.version,deliverableId,decision:'accept'},{id:task.id},2)).status).toBe(403)
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:output.version,deliverableId:'wrong',decision:'accept'},{id:task.id})).status).toBe(409)
  const complete=await s.ok('reviewPersonalWorkResult',{expectedVersion:output.version,deliverableId,decision:'accept',comment:'核对通过'},{id:task.id})
  expect(complete).toMatchObject({status:'completed',result:{accepted:true,reviewComment:'核对通过'}})
  expect(s.db.prepare('SELECT count(*) n FROM chat_conversations').get()!.n).toBe(count)
  expect(snapshot()).toEqual(before)
  await s.restart()
  expect(await s.ok('personalWorkContent',null,{id:task.id,contentId:deliverableId},2)).toMatchObject({kind:'deliverable',text:'合成任务结果'})
  expect((await s.ok('workbench',null,{},2,'?category=completed')).some((c:{taskId:string})=>c.taskId===task.id)).toBe(true)
  const relationship=(await s.ok('chatContact',null,{id:third.id})).relationship;await s.ok('revokeContact',{expectedVersion:relationship.version},{id:third.id})
  expect((await s.call('chatConversation',null,{id:group.id},1)).status).toBe(200)
  expect((await s.call('personalWorkContent',null,{id:task.id,contentId:deliverableId},2)).status).toBe(404)
 })
 it('keeps social mentions explicit without personal memory or task creation',async()=>{
  const s=await setup(),foreign=await s.human(1);await s.accept(foreign.id);await s.ok('createPersonalMemory',{topic:'私有',content:'OWNER_PRIVATE_NOT_GROUP',scope:'general'});
  const group=await s.ok('imCreateGroup',{title:'纯社交群',contactIds:[foreign.id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}}),agentId=`group_assistant_${group.id}`;
  const ordinary=await s.ok('sendChatMessage',{text:'@群助理 你好',mentions:[{contactId:agentId,start:0,end:4}]},{id:group.id});expect(ordinary.turn).toBeNull();expect(await s.tick(async()=>model('不应调用'))).toBe(false);
  const sent=await s.ok('sendChatMessage',{text:'@群助理 请分析这句文字',intent:'ask_agent',agentContactId:agentId,mentions:[{contactId:agentId,start:0,end:4}],budget:{maxTokens:8000,maxSeconds:90}},{id:group.id});
  await s.tick(async input=>{
   expect(input.prompt).not.toContain('OWNER_PRIVATE_NOT_GROUP')
   expect(input.system).toContain(researchConversationPolicy)
   expect(input.system).toContain(conversationDialogueStyle)
   expect(input.system).toContain(conversationDialoguePolicy.group)
   expect(input.system).not.toContain(conversationDialoguePolicy.owner)
   expect(input.system).not.toContain(conversationDialoguePolicy.consultation)
   expect(input.system).not.toContain('dafeiyu_sticker')
   return model(JSON.stringify({answer:'合成讨论回复',requests:[]}))
  });expect((await s.ok('chatTurn',null,{id:sent.turn.id})).status).toBe('succeeded');
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n).toBe(0);
 })
 it('keeps mixed task activation silent and runs the selected owned Agent in a private task execution',async()=>{
  const s=await setup(),owned=await s.ok('createPersonalAgent',profile),human=await s.human(1),foreign=await s.ok('createPersonalAgent',{...profile,displayName:'好友的专家'},{},1)
  await s.accept(human.id);await s.ok('updateAgentConsultation',{expectedVersion:0,mode:'free'},{id:foreign.id},1)
  const body={title:'确认即可开始',goal:'分析当前合成文字',contactIds:[owned.id,human.id],agentContactId:owned.id}
  expect((await s.call('createPersonalWorkTask',{...body,contactIds:[...body.contactIds,foreign.id]})).status).toBe(403)
  const task=await s.ok('createPersonalWorkTask',body),active=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id})
  expect(active.conversationId).toBeNull()
  expect(s.db.prepare('SELECT count(*) n FROM chat_messages').get()!.n).toBe(0)
  expect(s.db.prepare('SELECT status FROM personal_work_participants WHERE task_id=? AND contact_id=?').get(task.id,owned.id)!.status).toBe('accepted')
  const accepted=await s.ok('decidePersonalWorkTask',{expectedVersion:active.version,decision:'accept'},{id:task.id},1)
  expect((await s.call('runPersonalWorkTask',{expectedVersion:accepted.version,agentContactId:owned.id},{id:task.id},1)).status).toBe(403)
  const run=await s.ok('runPersonalWorkTask',{expectedVersion:accepted.version,agentContactId:owned.id},{id:task.id})
  await s.tick(async()=>model('站内助理的合成结果'))
  expect((await s.ok('personalWorkTask',null,{id:task.id})).result.summary).toBe('站内助理的合成结果')
  expect(await s.ok('personalWorkTask',null,{id:task.id},1)).toMatchObject({conversationId:null,turnId:null,result:null})
  const conversationId=String(s.db.prepare('SELECT conversation_id FROM chat_turns WHERE id=?').get(run.turnId)!.conversation_id)
  expect((await s.ok('chatConversations')).some((conversation:{id:string})=>conversation.id===conversationId)).toBe(false)
  expect((await s.call('chatConversation',null,{id:conversationId},1)).status).toBe(404)
  expect((await s.call('imCreateGroup',{title:'禁止助手入群',contactIds:[owned.id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})).value.error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
 })
 it('assistant creates a real collaboration proposal and delegation work item, with no fake automatic membership/completion',async()=>{
  const s=await setup(),own=await s.own(),foreign=await s.human(1);await s.accept(foreign.id);const agent=await s.ok('createPersonalAgent',profile)
  const sent=await s.ok('agentChatMessage',{text:`请安排和好友 ${foreign.displayName} 一起修改论文`},{id:own.conversation.id});await s.tick(async input=>{expect(input.prompt).toContain(foreign.id);return model(JSON.stringify({kind:'team',title:'论文协作',contactIds:[foreign.id,agent.id]}))})
  const final=await s.ok('chatTurn',null,{id:sent.turn.id});expect(final.assistantReceipt).toMatchObject({kind:'work_task',status:'proposed',conversationId:null});expect(Number(s.db.prepare('SELECT count(*) n FROM social_groups').get()!.n)).toBe(0)
  const stored=JSON.parse(String(s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(sent.turn.id)!.document));expect(stored).not.toHaveProperty('assistantReceipt');expect(AgentTurn.omit({assistantReceipt:true}).safeParse(stored).success).toBe(true)
  const solo=await s.ok('agentChatMessage',{text:'帮我修改论文摘要'},{id:own.conversation.id});await s.tick(async()=>model(JSON.stringify({kind:'delegate',contactId:agent.id,profile:null})));const receipt=(await s.ok('chatTurn',null,{id:solo.turn.id})).assistantReceipt
  const cards=await s.ok('workbench');const work=cards.find((v:{source:string;conversationId:string})=>v.source==='personal_task'&&v.conversationId===receipt.conversationId);expect(work.status).toBe('running')
  await s.tick(async()=>model('真实合成修改结果'));const w=await s.ok('personalWorkTask',null,{id:work.taskId});expect(w.status).toBe('awaiting_review');expect(w.result.accepted).toBe(false)
  const authorizationEvidence='把分析结果保存为工作任务供我验收。'
  const directAnswer=await s.ok('agentChatMessage',{text:`请分析这两行合成文字，并${authorizationEvidence}`},{id:own.conversation.id})
  await s.tick(async()=>model(JSON.stringify({kind:'reply',answer:'本条真实合成分析结果',recordWork:true,authorizationEvidence})))
  const answered=await s.ok('chatTurn',null,{id:directAnswer.turn.id})
  expect(answered.assistantReceipt.kind).toBe('work_task')
  expect(await s.ok('personalWorkTask',null,{id:answered.assistantReceipt.taskId})).toMatchObject({status:'awaiting_review',result:{summary:'本条真实合成分析结果',accepted:false}})
 })
 it('cancels late task output atomically and preserves actual usage; foreign participants cannot cancel or add arbitrary peers',async()=>{
  const s=await setup(),agent=await s.ok('createPersonalAgent',profile),task=await s.ok('createPersonalWorkTask',{title:'迟到输出',goal:'当前要求',contactIds:[agent.id]}),active=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id});const current=await s.ok('personalWorkTask',null,{id:task.id}),run=await s.ok('runPersonalWorkTask',{expectedVersion:current.version,agentContactId:agent.id},{id:task.id})
  let release!:(r:ModelResult)=>void,entered!:()=>void;const enteredPromise=new Promise<void>(r=>{entered=r}),pending=s.tick(async()=>{entered();return new Promise<ModelResult>(r=>{release=r})});await enteredPromise
  expect((await s.call('cancelPersonalWorkTask',{expectedVersion:run.version},{id:task.id},1)).status).toBe(404);await s.ok('cancelPersonalWorkTask',{expectedVersion:run.version},{id:task.id});release(model('过时结果不得保存'));await pending
  const turn=await s.ok('chatTurn',null,{id:run.turnId});expect(turn).toMatchObject({status:'cancelled',outputMessageId:null,usage:{inputTokens:80,outputTokens:90}});expect((await s.ok('personalWorkTask',null,{id:task.id})).result).toBeNull();expect(Number(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='model'").get()!.n)).toBe(0)
  expect(active.conversationId).toBeNull()
 })

 it('submits downloadable personal files through existing originals, checks exact versions, and preserves released strict readers',async()=>{
  const s=await setup(),colleague=await s.human(1);await s.accept(colleague.id)
  const legacyResult=WorkResult.omit({sources:true,reviewComment:true,changesRequested:true}),legacyTask=PersonalWorkTask.omit({fileDeliverySupported:true}).extend({result:legacyResult.nullable()}),legacyCard=WorkbenchCard.extend({result:legacyResult.nullable()})
  const old=async(name:RouteName,body:unknown=null,params:Record<string,string>={},key=randomUUID())=>{const response=await s.call(name,body,params,0,'',key,false);expect(response.status,response.text).toBeLessThan(300);return response.value.data}
  // This durable task was created with the released response shape before opting in.
  let task=legacyTask.parse(await old('createPersonalWorkTask',{title:'Existing personal files',goal:'Deliver a synthetic Office original',contactIds:[colleague.id]}))
  task=legacyTask.parse(await old('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id}))
  expect((await s.ok('personalWorkTask',null,{id:task.id})).fileDeliverySupported).toBe(true)
  const collection=await s.ok('createResearchCollection',{name:'Personal task delivery',scope:'task_scoped',taskIds:[task.id]})
  const original=Buffer.from('synthetic Office original bytes'),sha256=createHash('sha256').update(original).digest('hex')
  const file=await s.ok('importResearchFile',{expectedCollectionVersion:collection.version,filename:'report.pptx',mediaType:'application/vnd.openxmlformats-officedocument.presentationml.presentation',contentBase64:original.toString('base64')},{id:collection.id})
  expect((await s.call('researchFile',null,{id:file.id},1)).status).toBe(404)
  task=await s.ok('decidePersonalWorkTask',{expectedVersion:task.version,decision:'accept'},{id:task.id},1)
  expect((await s.ok('researchFile',null,{id:file.id},1)).file.sha256).toBe(sha256)
  expect((await s.call('researchFileContent',null,{id:file.id},1,'?version=1')).text).toBe(original.toString())
  const source={kind:'note',locator:`research-library:${file.id}:v1:${sha256}`,label:'report.pptx'},submit={expectedVersion:task.version,text:'Submitted report.pptx',sources:[source]},key=randomUUID()
  expect((await s.call('submitPersonalWorkResult',{...submit,sources:[{...source,locator:`research-library:${file.id}:v1:${'0'.repeat(64)}`}]},{id:task.id})).status).toBe(409)
  let result=await s.ok('submitPersonalWorkResult',submit,{id:task.id},0,'',key)
  expect(result.result.sources).toEqual([source])
  expect((await s.call('submitPersonalWorkResult',{...submit,text:'Stale replacement'},{id:task.id})).status).toBe(409)
  legacyTask.parse(await old('submitPersonalWorkResult',submit,{id:task.id},key))
  legacyTask.parse(await old('personalWorkTask',null,{id:task.id}))
  for(const card of await old('workbench'))legacyCard.parse(card)
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:'wrong_result',decision:'accept'},{id:task.id})).status).toBe(409)
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:result.result.deliverableId,decision:'accept'},{id:task.id},1)).status).toBe(403)
  const returnedMessageId=result.result.deliverableId
  result=await s.ok('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:returnedMessageId,decision:'request_changes',comment:'Revise slide four and show the sample size'},{id:task.id})
  expect(result).toMatchObject({status:'ready',result:{deliverableId:returnedMessageId,changesRequested:true,reviewComment:'Revise slide four and show the sample size',sources:[source]}})
  expect(result.allowedActions).toContain('submit');expect(result.allowedActions).not.toContain('review')
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:returnedMessageId,decision:'accept'},{id:task.id})).value.error.code).toBe('INVALID_STATE')
  legacyTask.parse(await old('personalWorkTask',null,{id:task.id}));for(const card of await old('workbench'))legacyCard.parse(card)
  await s.restart();expect((await s.ok('personalWorkTask',null,{id:task.id},1)).result).toMatchObject({changesRequested:true,sources:[source],reviewComment:'Revise slide four and show the sample size'})
  const card=(await s.ok('workbench')).find((item:{taskId:string})=>item.taskId===task.id);expect(card.progress.label).toBe('待修改');expect(card.allowedActions).not.toContain('review')
  result=await s.ok('submitPersonalWorkResult',{expectedVersion:result.version,text:'Revised report.pptx',sources:[source]},{id:task.id})
  expect(result.result).toMatchObject({changesRequested:false,reviewComment:null,sources:[source]});expect(result.result.deliverableId).not.toBe(returnedMessageId)
  expect(result.allowedActions).toContain('review')
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:returnedMessageId,decision:'accept'},{id:task.id})).value.error.code).toBe('VERSION_CONFLICT')
  result=await s.ok('reviewPersonalWorkResult',{expectedVersion:result.version,deliverableId:result.result.deliverableId,decision:'accept',comment:'Verified the original file'},{id:task.id})
  expect(result.result.reviewComment).toBe('Verified the original file')
  legacyTask.parse(await old('personalWorkTask',null,{id:task.id}));for(const card of await old('workbench'))legacyCard.parse(card)
  await s.restart();expect((await s.ok('personalWorkTask',null,{id:task.id},1)).result.sources).toEqual([source])
  const relationship=(await s.ok('chatContact',null,{id:colleague.id})).relationship;await s.ok('revokeContact',{expectedVersion:relationship.version},{id:colleague.id})
  expect((await s.call('researchFile',null,{id:file.id},1)).status).toBe(404)
  expect((await s.call('researchFileContent',null,{id:file.id},1,'?version=1')).status).toBe(404)
 })

 it('keeps accepted personal outcomes private and linked to authorized original versions', async () => {
  const s = await setup()
  const task = await s.ok('createPersonalWorkTask', { title: '合成个人档案', goal: '核对合成文件', contactIds: [] })
  const params = { id: task.id }
  const ready = await s.ok('activatePersonalWorkTask', { expectedVersion: task.version }, params)
  expect(ready.conversationId).toBeNull()
  const collection = await s.ok('createResearchCollection', { name: '历史原件', scope: 'owner_private', taskIds: [] })
  const collectionParams = { id: collection.id }
  expect(await s.ok('researchCollection', null, collectionParams)).toMatchObject({ id: collection.id, scope: 'owner_private' })
  expect((await s.call('researchCollection', null, collectionParams, 1)).status).toBe(404)
  await s.ok('updateResearchCollection', { expectedVersion: collection.version,
    settings: { name: collection.name, description: '', scope: 'task_scoped', taskIds: [task.id] } }, collectionParams)
  const bytes = Buffer.from('synthetic personal original')
  const file = await s.ok('importResearchFile', { expectedCollectionVersion: collection.version + 1,
    filename: 'accepted.txt', mediaType: 'text/plain', contentBase64: bytes.toString('base64') }, collectionParams)
  const source = { kind: 'note', locator: `research-library:${file.id}:v${file.version}:${file.sha256}`, label: file.filename }
  const pending = await s.ok('submitPersonalWorkResult', { expectedVersion: ready.version, text: '合成交付内容', sources: [source] }, params)
  const rejectedVersion = pending.result.deliverableId
  const rejected = await s.ok('reviewPersonalWorkResult', { expectedVersion: pending.version, deliverableId: rejectedVersion,
    decision: 'request_changes', comment: '合成修改意见' }, params)
  const submitted = await s.ok('submitPersonalWorkResult', { expectedVersion: rejected.version, text: '合成个人文件交付', sources: [source] }, params)
  const approved = await s.ok('reviewPersonalWorkResult', { expectedVersion: submitted.version,
    deliverableId: submitted.result.deliverableId, decision: 'accept' }, params)
  expect(approved.conversationId).toBeNull()
  expect(await s.ok('archivedOutcomes')).toEqual([])
  const experimentCollection = await s.ok('createResearchCollection', { name: '合成实验记录', scope: 'owner_private', taskIds: [] })
  const experimentParams = { id: experimentCollection.id }
  const experimentFile = await s.ok('importResearchFile', { expectedCollectionVersion: experimentCollection.version,
    filename: 'synthetic experiment data.txt', mediaType: 'text/plain', contentBase64: Buffer.from('Synthetic observations v1').toString('base64') }, experimentParams)
  const experiment = { kind: 'data', id: experimentFile.id, version: experimentFile.version, sha256: experimentFile.sha256 }
  const cmd = { expectedTaskVersion: approved.version, source: { id: approved.result.deliverableId, version: approved.version },
    scope: 'owner_private', confirm: true, links: [experiment] }
  const archiveParams = { ...params, kind: 'personal' }
  expect((await s.call('archiveTaskOutcome', { ...cmd, confirm: false }, archiveParams)).status).toBe(400)
  expect((await s.call('archiveTaskOutcome', { ...cmd, source: { ...cmd.source, id: rejectedVersion } }, archiveParams)).status).toBe(409)
  expect((await s.call('archiveTaskOutcome', { ...cmd, scope: 'task_scoped' }, archiveParams)).status).toBe(403)
  expect((await s.call('archiveTaskOutcome', cmd, archiveParams, 1)).status).toBe(404)
  const key = randomUUID()
  const archive = await s.ok('archiveTaskOutcome', cmd, archiveParams, 0, '', key)
  expect(archive).toMatchObject({ taskKind: 'personal', taskId: task.id, source: { id: approved.result.deliverableId }, originals: [source], reuses: [] })
  const destination = { id: archive.id }
  expect((await s.call('archivedOutcome', null, destination, 1)).status).toBe(404)
  const manuscript = { kind: 'original', id: file.id, version: file.version, sha256: file.sha256 }
  const input = { sourceVersion: approved.version, manuscript, experiments: [experiment], kind: 'peer_revision',
    title: '合成投稿返修', instructions: '审稿人要求解释合成样本的纳入条件。', confirm: true }
  expect(await s.ok('getOutcomeContinuation', null, destination)).toMatchObject({ manuscripts: [manuscript], submissions: [], followUps: [] })
  expect((await s.call('createOutcomeFollowUp', input, destination)).status).toBe(400)
  expect((await s.call('getOutcomeContinuation', null, destination, 1)).status).toBe(404)
  const submissionInput = { sourceVersion: approved.version, manuscript, venue: 'Synthetic Journal', submittedOn: '2026-09-22', confirm: true }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-21T17:30:00Z'))
  let submission
  try {
    expect((await s.call('recordOutcomeSubmission', { ...submissionInput, submittedOn: '2026-09-23' }, destination)).status).toBe(400)
    submission = await s.ok('recordOutcomeSubmission', submissionInput, destination)
    expect(await s.ok('recordOutcomeSubmission', submissionInput, destination)).toEqual(submission)
  } finally {
    clock.mockRestore()
  }
  const peerReview = { ...input, submissionId: submission.id }
  expect((await s.call('createOutcomeFollowUp', { ...peerReview, experiments: [{ ...experiment, sha256: 'f'.repeat(64) }] }, destination)).status).toBe(404)
  const followUp = await s.ok('createOutcomeFollowUp', peerReview, destination)
  expect(await s.ok('createOutcomeFollowUp', peerReview, destination)).toEqual(followUp)
  const resubmission = await s.ok('createOutcomeFollowUp', { ...peerReview, kind: 'resubmission', title: '改投合成会议' }, destination)
  const derivative = await s.ok('createOutcomeFollowUp', { ...input, kind: 'derivative', title: '改写为专利', instructions: '引用这批合成实验。' }, destination)
  expect(new Set([task.id, followUp.taskId, resubmission.taskId, derivative.taskId]).size).toBe(4)
  expect((await s.ok('personalWorkTask', null, { id: followUp.taskId }))).toMatchObject({ notes: input.instructions, personalTodo: true, status: 'ready' })
  expect(await s.ok('personalWorkTask', null, params)).toEqual(approved)
  expect((await s.call('personalWorkTask', null, { id: followUp.taskId }, 1)).status).toBe(404)
  expect(await s.ok('getOutcomeFollowUpSource', null, { id: followUp.taskId }, 1)).toBeNull()
  const executionHeaders = { 'x-acceptcat-task-home': 'v1', 'x-acceptcat-task-execution': 'v1', 'x-acceptcat-outcome-follow-up': 'execution-v1' }
  const followUpParams = { id: followUp.taskId, kind: 'personal' }
  const execute = (name: RouteName, body: unknown = null, actor = 0, capabilities = executionHeaders) =>
    s.call(name, body, followUpParams, actor, '', randomUUID(), true, capabilities)
  const taskView = await s.call('personalWorkTask', null, { id: followUp.taskId }, 0, '', randomUUID(), true, executionHeaders)
  expect(taskView.value.data).toMatchObject({ outcomeFollowUp: true, personalWorkspace: true, allowedActions: expect.arrayContaining(['run']) })
  expect((await s.ok('personalWorkTask', null, { id: followUp.taskId })).outcomeFollowUp).toBeUndefined()
  await s.restart()
  const newExperimentCollection = await s.ok('researchCollection', null, experimentParams)
  const experimentV2 = await s.ok('importResearchFile', { expectedCollectionVersion: newExperimentCollection.version,
    fileId: experimentFile.id, expectedVersion: experimentFile.version, filename: experimentFile.filename, mediaType: 'text/plain',
    contentBase64: Buffer.from('Synthetic observations v2').toString('base64') }, experimentParams)
  expect(await s.ok('getOutcomeFollowUpSource', null, { id: followUp.taskId })).toMatchObject({ kind: 'peer_revision',
    source: { archiveId: archive.id, taskId: task.id, manuscript, experiments: [experiment], submission: { id: submission.id }, unavailableExperiments: 0 } })
  expect((await s.ok('getOutcomeFollowUpSource', null, { id: followUp.taskId }, 0, '?execution=v1')).source.fileLengths).toEqual([
    { id: manuscript.id, version: manuscript.version, sha256: manuscript.sha256, byteLength: bytes.length },
    { id: experiment.id, version: experiment.version, sha256: experiment.sha256, byteLength: Buffer.byteLength('Synthetic observations v1') },
  ])
  expect((await s.call('researchFileContent', null, { id: experiment.id }, 0, '?version=1')).text).toBe('Synthetic observations v1')
  const claim = { deviceId: 'synthetic_device', requestId: randomUUID(), expectedVersion: taskView.value.data.version }
  const materials = [manuscript, experiment].map(({ id, version }) => ({ kind: 'outcome_library', id, version }))
  const scope = { goal: input.instructions, taskVersion: claim.expectedVersion, materials,
    fingerprint: 'a'.repeat(64), writes: 'task_workspace', tools: [] }
  expect((await execute('claimWorkExecution', claim)).status).toBe(403)
  expect((await execute('claimWorkExecution', { ...claim, scope: { ...scope, materials: [materials[0]] } })).status).toBe(403)
  expect((await execute('claimWorkExecution', { ...claim, scope: { ...scope,
    materials: [materials[0], { ...materials[1], version: experimentV2.version }] } })).status).toBe(403)
  expect((await execute('claimWorkExecution', { ...claim, scope }, 1)).status).toBe(404)
  const accepted = await execute('claimWorkExecution', { ...claim, scope })
  expect(accepted.status, accepted.text).toBe(200)
  expect(accepted.value.data.scope.materials).toEqual(materials)
  expect((await execute('workExecution', null, 0, { ...executionHeaders, 'x-acceptcat-outcome-follow-up': '' })).value.data.execution.scope).toBeUndefined()
  const report = { executionId: accepted.value.data.id, turnId: claim.requestId,
    deviceId: claim.deviceId, requestId: claim.requestId, phase: 'running' }
  expect((await execute('reportWorkExecution', report)).status).toBe(200)
  await s.ok('withdrawResearchFile', { expectedVersion: experimentV2.version }, { id: experiment.id })
  expect((await execute('reportWorkExecution', report)).status).toBe(403)
  expect((await execute('claimWorkExecution', { ...claim, scope })).status).toBe(403)
  expect(await s.ok('getOutcomeFollowUpSource', null, { id: derivative.taskId })).toMatchObject({
    kind: 'derivative', source: { manuscript, experiments: [], unavailableExperiments: 1 } })
  expect((await s.call('researchFileContent', null, { id: experiment.id }, 0, '?version=1')).status).toBe(404)
  const reuse = await s.ok('createArchivedOutcomeReuse', { kind: 'method', title: '合成流程', content: '先核对原件，再记录结果。', confirm: true }, destination)
  expect((await s.ok('archivedOutcome', null, destination)).reuses).toMatchObject([{ id: reuse.id }])
  await s.ok('withdrawArchivedOutcomeReuse', {}, { ...destination, reuseId: reuse.id })
  expect((await s.ok('archivedOutcome', null, destination)).reuses).toEqual([])
  const raw = await s.call('researchFileContent', null, { id: file.id }, 0, '?version=1')
  expect(raw.text).toBe(bytes.toString())
  await s.ok('withdrawResearchFile', { expectedVersion: file.version }, { id: file.id })
  expect((await s.call('researchFileContent', null, { id: file.id }, 0, '?version=1')).status).toBe(404)
  expect((await s.call('archiveTaskOutcome', cmd, archiveParams, 0, '', key)).status).toBe(404)
  expect((await s.call('archivedOutcome', null, destination)).status).toBe(404)
  expect(await s.ok('getOutcomeFollowUpSource', null, { id: followUp.taskId })).toEqual({ kind: 'peer_revision', source: null })
  const taskAfterWithdrawal = await s.ok('personalWorkTask', null, { id: followUp.taskId })
  await s.ok('completePersonalTodo', { expectedVersion: taskAfterWithdrawal.version }, { id: followUp.taskId })
  expect(await s.ok('archivedOutcomes')).toEqual([])
  const freshCollection = await s.ok('researchCollection', null, collectionParams)
  await s.ok('withdrawResearchCollection', { expectedVersion: freshCollection.version }, collectionParams)
  expect((await s.call('researchCollection', null, collectionParams)).status).toBe(404)
 })

 it('a new personal run cannot inherit a returned result or its feedback',async()=>{
  const s=await setup(),agent=await s.ok('createPersonalAgent',profile)
  let task=await s.ok('createPersonalWorkTask',{title:'Restart after feedback',goal:'Produce a revised result',contactIds:[agent.id],agentContactId:agent.id})
  task=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id})
  task=await s.ok('submitPersonalWorkResult',{expectedVersion:task.version,text:'Original manual result'},{id:task.id})
  const oldDelivery=task.result.deliverableId
  task=await s.ok('reviewPersonalWorkResult',{expectedVersion:task.version,deliverableId:oldDelivery,decision:'request_changes',comment:'Old feedback must stay with the original'},{id:task.id})
  expect(task.result.changesRequested).toBe(true)
  task=await s.ok('runPersonalWorkTask',{expectedVersion:task.version,agentContactId:agent.id},{id:task.id})
  expect(task.result).toBeNull();expect(task.status).toBe('running')
  await s.tick(async()=>model('New synthetic model result'))
  task=await s.ok('personalWorkTask',null,{id:task.id})
  expect(task.result).toMatchObject({summary:'New synthetic model result',changesRequested:false,reviewComment:null,sources:[]})
  expect(task.result.messageId).not.toBe(oldDelivery)
  expect((await s.call('reviewPersonalWorkResult',{expectedVersion:task.version,deliverableId:oldDelivery,decision:'accept'},{id:task.id})).status).toBe(409)
 })
 it('task chain records personal work actions',async()=>{
  const s=await setup(),foreign=await s.human(1),third=await s.human(2);await s.accept(foreign.id);await s.accept(third.id,0,2)
  const task=await s.ok('createPersonalWorkTask',{title:'Synthetic personal work',goal:'Shared synthetic goal',contactIds:[foreign.id],agentContactId:null})
  expect(s.db.prepare('SELECT count(*) n FROM task_chains WHERE unit_id=?').get(task.id)!.n).toBe(0)
  let current=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id})
  const chain=s.db.prepare('SELECT id,scope,owner_id,lab_id,unit_id,source_version FROM task_chains WHERE unit_id=?').get(task.id) as {id:string;scope:string;owner_id:string;lab_id:string|null;unit_id:string;source_version:number}
  expect(chain).toMatchObject({scope:'personal',owner_id:s.people[0]!.id,lab_id:null,unit_id:task.id,source_version:current.version})
  const points=()=>s.db.prepare('SELECT action,node_ref,from_status,to_status,source_kind,source_id,source_version FROM task_chain_points WHERE chain_id=? ORDER BY seq').all(chain.id) as {action:string;node_ref:string;from_status:string|null;to_status:string|null;source_kind:string;source_id:string;source_version:number}[]
  expect(points()).toMatchObject([{action:'activated',node_ref:task.id,from_status:'proposed',to_status:'ready',source_kind:'personal_task',source_id:task.id}])
  current=await s.ok('invitePersonalWorkContact',{expectedVersion:current.version,contactId:third.id},{id:task.id})
  current=await s.ok('decidePersonalWorkTask',{expectedVersion:current.version,decision:'accept'},{id:task.id},1)
  current=await s.ok('submitPersonalWorkResult',{expectedVersion:current.version,text:'Synthetic personal result'},{id:task.id},1)
  expect(current.result).not.toBeNull()
  current=await s.ok('reviewPersonalWorkResult',{expectedVersion:current.version,deliverableId:current.result!.deliverableId!,decision:'accept',comment:'Synthetic acceptance'},{id:task.id})
  expect(current.status).toBe('completed')
  const recorded=points()
  expect(recorded.map(point=>point.action)).toEqual(['activated','invited','accepted','submitted','reviewed'])
  expect(recorded[1]).toMatchObject({from_status:'ready',to_status:'ready',source_kind:'personal_task'})
  expect(recorded[2]).toMatchObject({from_status:'ready',to_status:'ready',source_kind:'personal_task'})
  expect(recorded[3]).toMatchObject({from_status:'ready',to_status:'awaiting_review',source_kind:'personal_task'})
  expect(recorded[4]).toMatchObject({from_status:'awaiting_review',to_status:'completed',source_kind:'personal_task'})
  const view=await s.ok('taskChain',null,{id:chain.id})
  expect(view.route.points.find((point:{action:string})=>point.action==='submitted').contentRefs).toMatchObject([{kind:'deliverable',label:'个人任务结果'}])
  expect(view.route.points.find((point:{action:string})=>point.action==='reviewed').contentRefs).toMatchObject([{kind:'review',label:'验收意见'}])
 })
 it('keeps manual todo actions in the owner chain and supports preexisting todos without invented history',async()=>{
  const s=await setup(),todo=await s.ok('createPersonalTodo',{title:'Synthetic manual todo'})
  const id=todo.id,params={id}
  const created=await s.ok('taskChain',null,params,0,'?taskScope=personal&view=chain')
  expect(created.id).toBe(id)
  expect(created.route.points).toMatchObject([{action:'created',fromStatus:null,toStatus:'ready'}])
  const edited=await s.ok('updatePersonalTodo',{expectedVersion:todo.version,title:'Updated manual todo',dueDate:null,notes:''},params)
  const completed=await s.ok('completePersonalTodo',{expectedVersion:edited.version},params)
  const reopened=await s.ok('reopenPersonalTodo',{expectedVersion:completed.version},params)
  await s.ok('cancelPersonalWorkTask',{expectedVersion:reopened.version},params)
  const current=await s.ok('taskChain',null,params,0,'?view=chain')
  expect(current.route.nodes).toMatchObject([{id,title:'Updated manual todo',status:'cancelled'}])
  expect(current.route.points.map((point:{action:string})=>point.action)).toEqual(['created','edited','completed','reopened','cancelled'])
  expect((await s.call('taskChain',null,params,1,'?taskScope=personal&view=chain')).status).toBe(404)
  expect((await s.call('taskChain',null,params,1,'?view=chain')).status).toBe(404)

  const old=await s.ok('createPersonalTodo',{title:'Preexisting todo'}),oldParams={id:old.id}
  s.db.prepare('DELETE FROM task_chain_points WHERE chain_id=?').run(old.id)
  s.db.prepare('DELETE FROM task_chains WHERE id=?').run(old.id)
  const before=await s.ok('taskChain',null,oldParams,0,'?taskScope=personal&view=chain')
  expect(before.route.nodes).toMatchObject([{id:old.id,status:'ready'}])
  expect(before.route.points).toEqual([])
  expect((await s.ok('taskChains',null,{},0,'?scope=personal')).map((chain:{id:string})=>chain.id)).toContain(old.id)
  expect((await s.ok('taskChains',null,{},1,'?scope=personal')).map((chain:{id:string})=>chain.id)).not.toContain(old.id)
  expect((await s.call('taskChain',null,oldParams,1,'?taskScope=personal&view=chain')).status).toBe(404)
  await s.ok('completePersonalTodo',{expectedVersion:old.version},oldParams)
  const after=await s.ok('taskChain',null,oldParams,0,'?view=chain')
  expect(after.id).toBe(before.id)
  expect(after.route.points).toMatchObject([{action:'completed',fromStatus:'ready',toStatus:'completed'}])
 })
 it('task chain reads hide personal goals and history from invited and unrelated accounts',async()=>{
  const s=await setup(),foreign=await s.human(1);await s.accept(foreign.id)
  const task=await s.ok('createPersonalWorkTask',{title:'Synthetic private goal title',goal:'Owner private chain goal',contactIds:[foreign.id],agentContactId:null})
  const active=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id})
  const chainId=String((s.db.prepare('SELECT id FROM task_chains WHERE unit_id=?').get(task.id) as {id:string}).id)
  const owner=(await s.call('taskChain',null,{id:chainId},0)).value.data
  expect(owner.header.goal).toBe('Owner private chain goal')
  expect(owner.route.nodes).toEqual([expect.objectContaining({id:task.id,summaryOnly:false,displayStatus:'pending'})])
  expect(owner.route.points.map((point:{action:string})=>point.action)).toEqual(['activated'])
  const invited=(await s.call('taskChain',null,{id:chainId},1)).value.data
  expect(invited.header).toMatchObject({title:'Synthetic private goal title',goal:null})
  expect(invited.route.nodes).toEqual([expect.objectContaining({id:task.id,summaryOnly:true,displayStatus:'pending'})])
  expect(invited.route.points).toEqual([])
  expect((await s.ok('taskChains',null,{},1,'?scope=personal&limit=100')).some((chain:{id:string})=>chain.id===chainId)).toBe(true)
  await s.ok('decidePersonalWorkTask',{expectedVersion:active.version,decision:'accept'},{id:task.id},1)
  const full=(await s.call('taskChain',null,{id:chainId},1)).value.data
  expect(full.header.goal).toBe('Owner private chain goal')
  expect(full.route.nodes[0]).toMatchObject({summaryOnly:false})
  expect(full.route.points.map((point:{action:string})=>point.action)).toEqual(['activated','accepted'])
  expect((await s.call('taskChain',null,{id:chainId},2)).status).toBe(404)
  expect((await s.ok('taskChains',null,{},2,'?scope=personal&limit=100')).some((chain:{id:string})=>chain.id===chainId)).toBe(false)
 })
 it('task chain keeps each submitted delivery and review comment across resubmission',async()=>{
  const s=await setup(),foreign=await s.human(1);await s.accept(foreign.id)
  let task=await s.ok('createPersonalWorkTask',{title:'Synthetic revision',goal:'Check both versions',contactIds:[foreign.id],agentContactId:null})
  const id=task.id
  task=await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id})
  const summaryBefore=await s.ok('taskChain',null,{id},1,'?taskScope=personal')
  task=await s.ok('submitPersonalWorkResult',{expectedVersion:task.version,text:'Synthetic result one'},{id})
  const firstId=task.result.deliverableId
  const summaryAfter=await s.ok('taskChain',null,{id},1,'?taskScope=personal')
  expect(summaryAfter.header.updatedAt).toBe(summaryBefore.header.updatedAt)
  expect(summaryAfter.version).toBe(summaryBefore.version)
  expect(summaryAfter.route.points).toEqual([])
  task=await s.ok('reviewPersonalWorkResult',{expectedVersion:task.version,deliverableId:firstId,decision:'request_changes',comment:'Review of first result'},{id})
  const firstReviewId=String(s.db.prepare("SELECT message_ref_id FROM task_chain_points WHERE action='reviewed'").get()!.message_ref_id)
  task=await s.ok('submitPersonalWorkResult',{expectedVersion:task.version,text:'Synthetic result two'},{id})
  const secondId=task.result.deliverableId
  task=await s.ok('reviewPersonalWorkResult',{expectedVersion:task.version,deliverableId:secondId,decision:'accept'},{id})
  const view=await s.ok('taskChain',null,{id},0,'?taskScope=personal')
  expect(view.route.points.filter((point:{contentRefs?: unknown})=>point.contentRefs).map((point:{contentRefs:{id:string;label:string}[]})=>point.contentRefs[0])).toMatchObject([
   {id:firstId,label:'个人任务结果'},{id:firstReviewId,label:'修改意见'},{id:secondId,label:'个人任务结果'},{id:secondId,label:'验收结果'},
  ])
  expect(await s.ok('personalWorkContent',null,{id,contentId:firstReviewId})).toMatchObject({kind:'review',text:'Review of first result'})
  expect(await s.ok('personalWorkContent',null,{id,contentId:firstId})).toMatchObject({kind:'deliverable',text:'Synthetic result one'})
  // A legacy point has no immutable source proof. Never substitute the latest result.
  s.db.prepare('UPDATE task_chain_points SET message_ref_id=NULL,message_ref_label=NULL WHERE message_ref_id=?').run(firstId)
  s.db.prepare('UPDATE task_chain_points SET message_ref_id=NULL,message_ref_label=NULL WHERE message_ref_id=?').run(firstReviewId)
  const updated=await s.ok('taskChain',null,{id},0,'?taskScope=personal')
  expect(updated.route.points.filter((point:{action:string})=>point.action==='submitted')[0].contentRefs).toBeUndefined()
  expect(updated.route.points.filter((point:{action:string})=>point.action==='reviewed')[0].contentRefs).toBeUndefined()
 })
 it('task chain list selects visible indexes without reading each point or unrelated chain',async()=>{
  const s=await setup();await s.own()
  const task=await s.ok('createPersonalWorkTask',{title:'Visible index',goal:'Synthetic goal',contactIds:[],agentContactId:null})
  await s.ok('activatePersonalWorkTask',{expectedVersion:task.version},{id:task.id})
  const chainId=String(s.db.prepare('SELECT id FROM task_chains WHERE unit_id=?').get(task.id)!.id)
  const chat=s.chat()
  const prepare=vi.spyOn(s.db,'prepare')
  try {
   const original=listTaskChains(chat,{scope:'personal',limit:30})
   const queryCount=prepare.mock.calls.length
   expect(original.map(chain=>chain.id)).toEqual([chainId])
   const at='2099-01-01T00:00:00.000Z'
   const doc=String(s.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(task.id)!.document)
   for(let n=0;n<50;n++){
    const id=`unrelated_work_${n}`
    s.db.prepare('INSERT INTO personal_work_tasks VALUES (?,?,?,?,?,?,?,?,?)').run(id,s.people[2]!.id,'active',null,null,1,at,at,doc)
    s.db.prepare('INSERT INTO task_chains VALUES (?,?,?,?,?,?,?,?,?)').run(`unrelated_chain_${n}`,'personal',s.people[2]!.id,null,id,1,1,at,at)
   }
   const insert=s.db.prepare(`INSERT INTO task_chain_points (id,chain_id,seq,occurred_at,action,node_ref,source_kind,detail) VALUES (?,?,?,?,?,?,?,?)`)
   for(let n=2;n<=251;n++)insert.run(`synthetic_point_${n}`,chainId,n,at,'submitted',task.id,'personal_task','Synthetic result without proof')
   prepare.mockClear()
   const list=listTaskChains(chat,{scope:'personal',limit:30})
   expect(list.map(chain=>chain.id)).toEqual([chainId])
   expect(prepare.mock.calls.length).toBe(queryCount)
   expect(prepare.mock.calls.filter(([sql])=>sql.includes('FROM task_chain_points')).map(([sql])=>sql)).toEqual([expect.stringContaining('count(*) AS count')])
  } finally {prepare.mockRestore()}
 })
 it('020 adds only new tables/indexes and preserves all019 rows/checksums on repeated migration',async()=>{
  const s=await setup();await s.own();s.db.exec(rewindCompanionMigrations+'DROP TABLE IF EXISTS agent_consultations; DELETE FROM schema_migrations WHERE version=43; DROP TABLE IF EXISTS assistant_greetings; DELETE FROM schema_migrations WHERE version=42; DROP TABLE IF EXISTS assistant_topic_curator_jobs; DROP TABLE IF EXISTS assistant_topic_revisions; DROP TABLE IF EXISTS assistant_topics; DELETE FROM schema_migrations WHERE version=41; DROP TABLE IF EXISTS assistant_project_events; DROP TABLE IF EXISTS assistant_project_commitments; DROP TABLE IF EXISTS assistant_projects; DELETE FROM schema_migrations WHERE version=40; DROP VIEW IF EXISTS assistant_memory_index; DROP TABLE IF EXISTS assistant_memory_compression_jobs; DROP TABLE IF EXISTS assistant_memory_revisions; DROP TABLE IF EXISTS assistant_memories; DELETE FROM schema_migrations WHERE version>=37; DROP TABLE IF EXISTS assistant_feedback; DROP TABLE IF EXISTS group_dialogue_preferences; DELETE FROM schema_migrations WHERE version=36; DROP TABLE IF EXISTS group_notices; DROP TABLE IF EXISTS group_governance_events; DROP TABLE IF EXISTS group_retired_agents; DELETE FROM schema_migrations WHERE version=35; DROP TABLE IF EXISTS personal_work_rule_revisions; DROP TABLE IF EXISTS personal_work_rules; DELETE FROM schema_migrations WHERE version=34; DROP TABLE IF EXISTS team_library_repositories; DELETE FROM schema_migrations WHERE version=33; DROP TABLE IF EXISTS library_index_entries; DELETE FROM schema_migrations WHERE version=32; DROP TABLE task_handoffs; DELETE FROM schema_migrations WHERE version=31; DROP TABLE team_work; DROP TABLE work_executions; DROP TABLE work_devices; DELETE FROM schema_migrations WHERE version=30; DROP TABLE work_context_revisions; DROP TABLE work_context_records; DELETE FROM schema_migrations WHERE version=29; DROP TABLE chat_message_retractions; DROP TABLE chat_message_relations; DELETE FROM schema_migrations WHERE version=28; DROP TABLE deleted_personal_agents; DROP TABLE peer_library_signals; DROP TABLE peer_library_requests; DROP TABLE peer_library_devices; DROP TABLE chat_turn_lab_contexts; DROP TABLE research_collection_labs; DROP TABLE lab_member_invitations; DROP TABLE member_lab_contexts; DROP VIEW effective_lab_memberships; DROP TABLE lab_memberships; DROP TABLE feishu_library_sources; DROP TABLE feishu_previews; DROP TABLE feishu_connections; DROP TABLE feishu_oauth_states; DROP TABLE research_agent_bindings; DROP TABLE research_file_pages; DROP TABLE research_file_versions; DROP TABLE research_files; DROP TABLE research_collections; DROP TABLE installed_skill_uses; DROP TABLE installed_skill_versions; DROP TABLE installed_skills; DROP TABLE social_groups; DROP TABLE personal_work_participants; DROP TABLE personal_work_tasks; DROP TABLE capability_publications; DELETE FROM schema_migrations WHERE version>=20')
  const tables=s.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>String(r.name)),hashes=()=>Object.fromEntries(tables.map(t=>[t,createHash('sha256').update(JSON.stringify(s.db.prepare(`SELECT * FROM ${t} ${t==='schema_migrations'?'WHERE version<=19':''} ORDER BY rowid`).all())).digest('hex')]))
  const before=hashes();migrate(s.db);migrate(s.db);expect(hashes()).toEqual(before);expect(s.db.prepare('SELECT max(version) v FROM schema_migrations').get()!.v).toBe(84);expect(s.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
 })
})
