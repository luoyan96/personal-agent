import {randomBytes,randomUUID,createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {routes,GroupAssistantOutput} from '@research-agent-platform/contracts'
import type {RouteName,Conversation,Contact} from '@research-agent-platform/contracts'
import {readConfig} from '../src/config.js'
import {openDatabase,migrate,seed,transaction,checkDatabase} from '../src/database.js'
import {provisionTestAccounts} from '../src/auth.js'
import {createServer} from '../src/server.js'
import {ChatService} from '../src/chat.js'
import {serviceFor} from '../src/execution-worker.js'
import {FeedbackWorker} from '../src/feedback-worker.js'
import { currentHabit } from '../src/feedback-queue.js'
import {ChatWorker} from '../src/chat-worker.js'
import {LibraryLearningWorker} from '../src/library-learning-worker.js'
import {GroupNoticeWorker,queueGroupNotice} from '../src/group-notices.js'
import {OpenImBridge} from '../src/openim-bridge.js'
import {conversationRulesContext} from '../src/constitution-context.js'
import {groupAssistantSharingMode} from '../src/group-sharing.js'

const clean:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{for(const f of clean.splice(0).reverse())await f()})
async function setup(legacy=false){
  const dir=mkdtempSync(join(tmpdir(),'rap-group35-'));clean.push(()=>rmSync(dir,{recursive:true,force:true}))
  const key=join(dir,'synthetic.key');writeFileSync(key,randomBytes(32).toString('hex'),{mode:0o600})
  const config=readConfig({NODE_ENV:'test',DATABASE_PATH:join(dir,'db.sqlite'),BLOB_ROOT:join(dir,'blobs'),APP_ORIGIN:'http://127.0.0.1:4173',B3_AI_ENABLED:'1',LAB_CREDENTIAL_KEY_FILE:key})
  mkdirSync(config.blobRoot);const db=openDatabase(config.databasePath,true);clean.push(()=>db.close())
  if(legacy){
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT')
    const base=new URL('../migrations/',import.meta.url)
    for(const file of readdirSync(base).filter(f=>/^\d{3}-/.test(f)&&f<'035').sort()){
      const sql=readFileSync(new URL(file,base),'utf8');transaction(db,()=>{db.exec(sql);db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(Number(file.slice(0,3)),createHash('sha256').update(sql).digest('hex'),'2026-11-01T00:00:00Z')})
    }
  }else migrate(db)
  seed(db,'test');await provisionTestAccounts(db,'test',['A','B','C'].map(x=>({memberId:`member_${x}`,username:`synthetic_${x}`,password:'synthetic-only-password-123'})))
  if(legacy)return {db,config} as never
  db.prepare("INSERT INTO lab_managers(lab_id,member_id,granted_at) VALUES ('lab_synthetic','member_A',?)").run(new Date().toISOString())
  const app=createServer(config);clean.push(()=>app.close())
  const clients: {cookie:string;csrf:string}[]=[]
  for(const x of ['A','B','C']){
    const login=await app.inject({method:'POST',url:routes.login.path,headers:{origin:config.origin},payload:{username:`synthetic_${x}`,password:'synthetic-only-password-123'}})
    expect(login.statusCode,login.body).toBe(200)
    const cookie=String(login.headers['set-cookie']).split(';')[0]!,session=await app.inject({url:routes.session.path,headers:{cookie}})
    clients.push({cookie,csrf:session.json().data.csrfToken})
  }
  async function call(name:RouteName,body:unknown=null,id?:string,actor=0,extra:Record<string,string>={},key=randomUUID()){
    const route=routes[name],c=clients[actor]!,params={id,...extra};const url=route.path.replace(/\{(\w+)\}/g,(_,n:string)=>params[n as keyof typeof params]!)
    const r=await app.inject({method:route.method,url,headers:{origin:config.origin,cookie:c.cookie,'x-csrf-token':c.csrf,'idempotency-key':key},...(route.method!=='GET'?{payload:body as object}:{})})
    return {status:r.statusCode,data:r.json().data,error:r.json().error,raw:r.body}
  }
  const chat=(actor=0)=>{const s=new ChatService(serviceFor(db,`member_${['A','B','C'][actor]}`,config).c,config);s.ensureContacts();return s}
  const contacts=(await call('chatContacts')).data as Contact[],human=(x:string)=>contacts.find(c=>c.identity.kind==='human'&&c.identity.memberId===`member_${x}`)!
  const create=async(labId?:string|null)=>{const r=await call('imCreateGroup',{title:'合成群',contactIds:[human('B').id,human('C').id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]},...(labId!==undefined?{labId}:{})});expect(r.status,r.raw).toBe(200);return r.data as Conversation}
  return {db,config,call,chat,human,create}
}

it('creates one fixed assistant atomically; rejects inviting/removing agents and preserves direct human chat',async()=>{
  const s=await setup(),g=await s.create(null),agent=s.chat().contact(`group_assistant_${g.id}`)
  expect(g.labId).toBeNull();expect(agent.identity).toMatchObject({kind:'public_agent',capability:null});expect(agent.labId).toBeNull()
  expect(g.members.filter(m=>m.status==='joined')).toHaveLength(4)
  expect((await s.call('chatConversation',null,g.id,1)).status).toBe(200)
  expect((await s.call('chatContacts')).data.some((c:Contact)=>c.id===agent.id)).toBe(false)
  expect((await s.call('updateContactProfile',{expectedVersion:agent.profile.version,displayName:'冒名',introduction:'',capabilityDescription:'',personality:''},agent.id)).error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
  const personal=(await s.call('personalConversation',{})).data.agent as Contact
  expect((await s.call('imInviteContact',{expectedConversationVersion:g.version,contactId:personal.id},g.id)).error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
  expect((await s.call('revokeChatMember',{expectedConversationVersion:g.version,expectedVersion:1,reason:'synthetic'},g.id,0,{contactId:agent.id})).error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
  const forbidden=await s.call('imCreateGroup',{title:'拒绝群',contactIds:[personal.id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  expect(forbidden.error.code).toBe('GROUP_AGENT_NOT_ALLOWED');expect(s.db.prepare("SELECT count(*) n FROM chat_conversations WHERE kind='group'").get()!.n).toBe(1)
})

it('keeps pre-join messages outside API and model context, permits explicit republication, and invalidates derived excerpts after withdrawal',async()=>{
  const s=await setup(),g=await s.create('lab_synthetic'),agent=`group_assistant_${g.id}`
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const remove=async()=>{
    const live=(await s.call('chatConversation',null,g.id)).data as Conversation
    expect((await s.call('revokeChatMember',{expectedConversationVersion:live.version,expectedVersion:live.members.find(m=>m.contactId===s.human('C').id)!.version,
      reason:'synthetic'},g.id,0,{contactId:s.human('C').id})).status).toBe(200)
  }
  await remove()
  const source=(await s.call('sendChatMessage',{intent:'chat',text:'SYNTHETIC_PRIVATE_PRE_JOIN'},g.id)).data.message
  const publication=await s.call('changeGroupSharing',{action:'publish',kind:'decision',text:'合成正式决定',sourceMessageIds:[source.id]},g.id)
  expect(publication.status,publication.raw).toBe(200)
  const entry={id:publication.data.id,version:1}
  expect((await s.call('groupSharing',null,g.id,2)).status).toBe(404)
  const live=(await s.call('chatConversation',null,g.id)).data as Conversation
  const joined=await s.call('imInviteContact',{expectedConversationVersion:live.version,contactId:s.human('C').id},g.id)
  expect(joined.status,joined.raw).toBe(200)
  expect((await s.call('groupHistoryBoundary',null,g.id,2)).data.messageFloor).toBeGreaterThanOrEqual(source.sequence)
  expect((await s.call('chatMessageDetails',null,g.id,2,{messageId:source.id})).status).toBe(404)
  expect((await s.call('chatMessages',null,g.id,2)).raw).not.toContain('SYNTHETIC_PRIVATE_PRE_JOIN')
  const delayed=(await s.call('sendChatMessage',{intent:'chat',text:'SYNTHETIC_DELAYED_NATIVE'},g.id)).data.message
  s.db.prepare('INSERT INTO group_native_message_times VALUES (?,?)').run(delayed.id,1)
  expect((await s.call('chatMessageDetails',null,g.id,2,{messageId:delayed.id})).status).toBe(404)
  expect((await s.call('chatMessages',null,g.id,2)).raw).not.toContain('SYNTHETIC_DELAYED_NATIVE')
  expect((await s.call('groupSharing',null,g.id,2)).data.entries).toEqual([])
  const reply=await s.call('sendChatMessage',{intent:'ask_agent',agentContactId:agent,text:'@群助理 有何新进展？',mentions:[{contactId:agent,start:0,end:4}],budget:{maxTokens:16000,maxSeconds:30}},g.id)
  expect(reply.status,reply.raw).toBe(201)
  let prompt=''
  await new ChatWorker(s.db,s.config,async input=>{
    prompt=input.prompt
    return {text:'只看到入群后的公开信息。',failure:null,inputTokens:100,outputTokens:25,elapsedMs:10}
  }).tick()
  expect(prompt).toBeTruthy();expect(prompt).not.toMatch(/SYNTHETIC_PRIVATE_PRE_JOIN|SYNTHETIC_DELAYED_NATIVE|合成正式决定/)
  expect((await s.call('changeGroupSharing',{action:'republish',entry},g.id,2)).status).toBe(404)
  expect((await s.call('changeGroupSharing',{action:'republish',entry},g.id)).status).toBe(200)
  const version={...entry,version:2}
  expect((await s.call('groupSharing',null,g.id,2)).data.entries).toMatchObject([{...version,text:'合成正式决定',sourceMessageIds:[],history:[]}])
  const confirm=await s.call('changeGroupSharing',{action:'confirm_personal',entry:version},g.id,2)
  expect(confirm.status,confirm.raw).toBe(200)
  const personal=(await s.call('chatMessages',null,confirm.data.conversationId,2)).data as {id:string;text:string}[]
  const quote=personal.find(message=>message.text?.includes('合成正式决定'))
  expect(quote).toBeTruthy()
  const followup=await s.call('agentChatMessage',{text:'请解释这条摘录。',replyToMessageId:quote!.id},confirm.data.conversationId,2)
  expect(followup.status,followup.raw).toBe(201)
  let personalPrompt=''
  await new ChatWorker(s.db,s.config,async input=>{
    personalPrompt=input.prompt
    return {text:'SYNTHETIC_PERSONAL_GROUP_ANSWER',failure:null,inputTokens:100,outputTokens:25,elapsedMs:10}
  }).tick()
  expect(personalPrompt).toContain('合成正式决定')
  expect(personalPrompt).not.toMatch(/SYNTHETIC_PRIVATE_PRE_JOIN|SYNTHETIC_DELAYED_NATIVE/)
  expect((await s.call('chatMessages',null,confirm.data.conversationId,2)).raw).toContain('SYNTHETIC_PERSONAL_GROUP_ANSWER')
  expect((await s.call('chatMessages',null,confirm.data.conversationId,1)).status).toBe(404)
  expect((await s.call('chatMessages',null,g.id)).raw).not.toContain('合成已编辑回群文字')
  const back=await s.call('changeGroupSharing',{action:'publish_back',entry:version,text:'合成已编辑回群文字'},g.id,2)
  expect(back.status,back.raw).toBe(200)
  expect((await s.call('chatMessages',null,g.id)).raw).toContain('合成已编辑回群文字')
  const invalidated=await s.call('withdrawChatMessage',{expectedVersion:1},g.id,0,{messageId:source.id})
  expect(invalidated.status,invalidated.raw).toBe(200)
  expect((await s.call('chatMessages',null,g.id)).raw).not.toContain('合成已编辑回群文字')
  expect((await s.call('chatMessages',null,confirm.data.conversationId,2)).raw).not.toMatch(/合成正式决定|SYNTHETIC_PERSONAL_GROUP_ANSWER/)
  expect((await s.call('personalGroupReferences',null,undefined,2)).data).toEqual([{id:entry.id,selectedVersion:2,currentVersion:null,groupId:null,groupTitle:null,text:null}])
})

it('organizes only on an explicit group mention, saves all four record kinds, and prepares a revocable task draft without invitations',async()=>{
  const s=await setup(),group=await s.create('lab_synthetic'),agent=`group_assistant_${group.id}`
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const plain=await s.call('sendChatMessage',{intent:'chat',text:'整理本群讨论。合成讨论内容。'},group.id)
  const ask=(text:string)=>s.call('sendChatMessage',{intent:'ask_agent',agentContactId:agent,text:`@群助理 ${text}`,mentions:[{contactId:agent,start:0,end:4}],budget:{maxTokens:25000,maxSeconds:30}},group.id)
  const kinds=['decision','constraint','open_question','next_step']
  const worker=new ChatWorker(s.db,s.config,async input=>{
    const prompt=JSON.parse(input.prompt)
    expect(prompt.organizationEvidence.some((item:{id:string})=>item.id===plain.data.message.id)).toBe(true)
    return {text:JSON.stringify({answer:'整理结果可在群共享记录查看。',entries:(input.system.includes('task_draft. Return ONLY')?['task_draft']:kinds)
      .map(kind=>({kind,text:`合成 ${kind}`,sourceMessageIds:[plain.data.message.id]}))}),failure:null,inputTokens:130,outputTokens:35,elapsedMs:2}
  })
  expect(await worker.tick()).toBe(false)
  expect((await s.call('sendChatMessage',{intent:'ask_agent',agentContactId:agent,text:'总结本群讨论',budget:{maxTokens:25000,maxSeconds:30}},group.id)).status).toBe(400)
  expect((await ask('请整理本群讨论中的决定和未决问题')).status).toBe(201)
  expect(await worker.tick()).toBe(true)
  expect((await s.call('groupSharing',null,group.id)).data.entries.map((entry:{kind:string})=>entry.kind).sort()).toEqual(kinds.sort())
  expect((await ask('请拟定任务草案')).status).toBe(201)
  expect(await worker.tick()).toBe(true)
  const draft=(await s.call('groupSharing',null,group.id)).data.entries.find((entry:{kind:string})=>entry.kind==='task_draft')
  expect(draft).toBeTruthy()
  const planCount=s.db.prepare('SELECT count(*) count FROM plans').get()!.count
  const taskCount=s.db.prepare('SELECT count(*) count FROM tasks').get()!.count
  const invitationCount=s.db.prepare('SELECT count(*) count FROM assignments').get()!.count
  expect((await s.call('changeGroupSharing',{action:'open_task_draft',entry:{id:draft.id,version:draft.version}},group.id,1)).status).toBe(403)
  const prepared=await s.call('changeGroupSharing',{action:'open_task_draft',entry:{id:draft.id,version:draft.version}},group.id)
  expect(prepared.status,prepared.raw).toBe(200)
  expect((await s.call('getPlan',null,prepared.data.id)).data.status).toBe('draft')
  expect(s.db.prepare('SELECT count(*) count FROM plans').get()!.count).toBe(Number(planCount)+1)
  expect(s.db.prepare('SELECT count(*) count FROM tasks').get()!.count).toBe(taskCount)
  expect(s.db.prepare('SELECT count(*) count FROM assignments').get()!.count).toBe(invitationCount)
  expect((await s.call('withdrawChatMessage',{expectedVersion:1},group.id,0,{messageId:plain.data.message.id})).status).toBe(200)
  expect((await s.call('getPlan',null,prepared.data.id)).status).toBe(404)
  expect((await s.call('plans')).raw).not.toContain(prepared.data.id)
  expect((await s.call('confirmPlan',{expectedVersion:1},prepared.data.id)).status).toBe(404)
})

it('treats explicit write prohibitions and questions about drafts as ordinary group questions',()=>{
  const assistantId='synthetic-assistant'
  const address='@小李 @群科研助理 '
  const mentions=[{contactId:'synthetic-human',start:0,end:3},{contactId:assistantId,start:4,end:10}]
  expect(groupAssistantSharingMode(address+'请把群聊决定整理一下',mentions,assistantId)).toBe('organize')
  expect(groupAssistantSharingMode(address+'整理讨论，但别写入群共享记录',mentions,assistantId)).toBeUndefined()
  expect(groupAssistantSharingMode(address+'任务草案是什么意思？',mentions,assistantId)).toBeUndefined()
  expect(groupAssistantSharingMode(address+'请把群聊决定整理一下',[],assistantId)).toBeUndefined()
})

it('organizes only inside the current authorized discussion, stays quiet, and cancels late model output on stop',async()=>{
  const s=await setup(), group=await s.create('lab_synthetic')
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const send=(text:string,actor=0)=>s.call('sendChatMessage',{intent:'chat',text},group.id,actor)
  expect((await send('PRE_AUTHORIZATION_CANARY')).status).toBe(201)
  let release!:()=>void, started!:()=>void
  const modelStarted=new Promise<void>(resolve=>{started=resolve})
  const waitForStop=new Promise<void>(resolve=>{release=resolve})
  let rounds=0
  const worker=new ChatWorker(s.db,s.config,async input=>{
    rounds++
    expect(input.system).toContain('Record a decision only when the participants actually agree')
    expect(input.prompt).not.toContain('PRE_AUTHORIZATION_CANARY')
    const {organizationEvidence,newMessageIds}=JSON.parse(input.prompt)
    const latest=organizationEvidence.at(-1)
    expect(newMessageIds).toContain(latest.id)
    if (latest.text==='运行中停止整理') { started(); await waitForStop }
    const additional=latest.text.includes('追加分工'), next=latest.text.includes('下一批分工')
    const entries = latest.text.includes('早上好') ? [] : [{kind:'task_draft',text:'拟分工与讨论时间',sourceMessageIds:[latest.id],assignments:[{
      title:next?'整理样品':additional?'检查图表':'核对记录',memberId:additional?'member_C':'member_B',scope:'核对三条观察记录',acceptanceCriteria:'列出偏差',timingNote:'下周一讨论',suggestedDate:null,
    }]}]
    return {text:JSON.stringify({answer:'',entries}),failure:null,inputTokens:100,outputTokens:30,elapsedMs:1}
  })
  expect(await worker.tick()).toBe(false)
  expect((await s.call('changeGroupSharing',{action:'start_organization',minutes:30},group.id,1)).status).toBe(403)
  const auth=await s.call('changeGroupSharing',{action:'start_organization',minutes:30},group.id)
  expect(auth.status,auth.raw).toBe(200)
  const memberRead=await s.call('groupOrganization',null,group.id,1)
  expect(memberRead.data).toMatchObject({session:{id:auth.data.id},canManage:false})
  expect(Date.parse(memberRead.data.session.endsAt)-Date.parse(memberRead.data.session.startedAt)).toBe(30*60000)
  const greeting=await send('早上好',1)
  expect(greeting.data.turn).toBeNull()
  expect(await worker.tick()).toBe(true)
  expect((await s.call('groupSharing',null,group.id)).data.entries).toEqual([])
  const a=await send('这版观察记录由小组成员核对，下周一讨论',1)
  expect((await s.call('chatMessageAgentStatuses',null,group.id,1,{messageId:a.data.message.id})).data.requests).toEqual([])
  expect(await worker.tick()).toBe(true)
  const current=(await s.call('groupSharing',null,group.id)).data.entries
  expect(current).toMatchObject([{kind:'task_draft',canManage:true,sourceMessageIds:[a.data.message.id]}])
  expect((await s.call('groupSharing',null,group.id,1)).data.entries[0].canManage).toBe(false)
  expect((await s.call('chatMessages',null,group.id)).data.some((m:{origin:string})=>m.origin==='model')).toBe(false)
  await send('复述上一项分工',2)
  expect(await worker.tick()).toBe(true)
  expect((await s.call('groupSharing',null,group.id)).data.entries).toEqual(current)
  const extra=await send('追加分工，另请一位成员检查图表',2)
  expect(await worker.tick()).toBe(true)
  const merged=(await s.call('groupSharing',null,group.id)).data.entries
  expect(merged).toMatchObject([{id:current[0].id,version:2,sourceMessageIds:[a.data.message.id,extra.data.message.id]}])
  const editable=(await s.call('groupAssignmentDraft',null,group.id,0,{entryId:current[0].id})).data
  expect(editable.assignments.map((item:{title:string})=>item.title)).toEqual(['核对记录','检查图表'])
  const dispatched=await s.call('changeGroupSharing',{action:'dispatch_group_assignment_draft',entry:editable.entry,assignments:editable.assignments},group.id)
  expect(dispatched.status,dispatched.raw).toBe(200)
  await send('重复确认已发出的记录分工',1)
  expect(await worker.tick()).toBe(true)
  expect((await s.call('groupSharing',null,group.id)).data.entries).toEqual(merged)
  await send('下一批分工，整理新样品',1)
  expect(await worker.tick()).toBe(true)
  const withNext=(await s.call('groupSharing',null,group.id)).data.entries
  expect(withNext).toHaveLength(2)
  expect((await s.call('groupAssignmentDraft',null,group.id,0,{entryId:withNext[0].id})).data).toMatchObject({sentCount:0,
    assignments:[{title:'整理样品'}]})
  await send('运行中停止整理',2)
  const running=worker.tick()
  await modelStarted
  const stop=await s.call('changeGroupSharing',{action:'stop_organization',sessionId:auth.data.id},group.id)
  release()
  expect(stop.status,stop.raw).toBe(200)
  await running
  expect((await s.call('groupOrganization',null,group.id,1)).data.session).toBeNull()
  expect((await s.call('groupSharing',null,group.id)).data.entries).toEqual(withNext)
  expect((await send('停止后继续聊天',1)).status).toBe(201)
  expect(await worker.tick()).toBe(false)
  expect(rounds).toBe(7)
  const next=await s.call('changeGroupSharing',{action:'start_organization',minutes:30},group.id)
  expect(next.status,next.raw).toBe(200)
  s.db.prepare('UPDATE group_organization_sessions SET started_at_ms=1,ends_at_ms=2 WHERE conversation_id=?').run(group.id)
  expect((await send('授权时间结束后聊天',1)).status).toBe(201)
  expect((await s.call('groupOrganization',null,group.id,1)).data.session).toBeNull()
  expect(await worker.tick()).toBe(false)
})

it('confirms an edited group draft once, fences new members and preserves soft timing and separate acceptance',async()=>{
  const s=await setup(), group=await s.create('lab_synthetic'), agent=`group_assistant_${group.id}`
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const source=await s.call('sendChatMessage',{intent:'chat',text:'拟由两人核对两份材料，下周一讨论'},group.id)
  await s.call('sendChatMessage',{intent:'ask_agent',agentContactId:agent,text:'@群助理 请起草分工草案',
    mentions:[{contactId:agent,start:0,end:4}],budget:{maxTokens:16000,maxSeconds:30}},group.id)
  const suggested=[{title:'核对甲材料',memberId:'member_B',scope:'核对甲材料',acceptanceCriteria:'附上查到的偏差',
    timingNote:'下周一讨论',suggestedDate:null},{title:'核对乙材料',memberId:'member_C',scope:'核对乙材料',acceptanceCriteria:'附上原始记录',
    timingNote:null,suggestedDate:{kind:'date',date:'2027-01-08',timezone:'Asia/Shanghai'}}]
  await new ChatWorker(s.db,s.config,async()=>({text:JSON.stringify({answer:'分工草案已整理。',entries:[{
    kind:'task_draft',text:'两份独立的核对工作',sourceMessageIds:[source.data.message.id],assignments:suggested,
  }]}),inputTokens:100,outputTokens:30,elapsedMs:1,failure:null})).tick()
  const {id,version}=(await s.call('groupSharing',null,group.id)).data.entries[0]
  const entry={id,version}
  const read=(actor=0)=>s.call('groupAssignmentDraft',null,group.id,actor,{entryId:id})
  expect((await read()).data).toMatchObject({entry,assignments:suggested,sentCount:0})
  expect((await read(1)).status).toBe(403)
  const legacy=await s.call('changeGroupSharing',{action:'open_task_draft',entry},group.id)
  expect(legacy.status,legacy.raw).toBe(200)
  const live=async()=>(await s.call('chatConversation',null,group.id)).data as Conversation
  expect((await s.call('leaveChatGroup',{expectedVersion:(await live()).version},group.id,2)).status).toBe(200)
  expect((await s.call('imInviteContact',{expectedConversationVersion:(await live()).version,contactId:s.human('C').id},group.id)).status).toBe(200)
  expect((await read()).data.members.map((member:{id:string})=>member.id)).toEqual(['member_B'])
  const write=(target=entry,assignments=suggested)=>s.call('changeGroupSharing',{action:'dispatch_group_assignment_draft',entry:target,assignments},group.id)
  expect((await write()).status).toBe(403)
  expect(s.db.prepare('SELECT count(*) n FROM tasks').get()!.n).toBe(0)
  expect((await s.call('changeGroupSharing',{action:'republish',entry},group.id)).status).toBe(200)
  const updated={id,version:version+1}, edited=[{...suggested[0]!,title:'复核甲材料'},suggested[1]!]
  const [first,duplicate]=await Promise.all([write(updated,edited),write(updated,edited)])
  expect(first.status,first.raw).toBe(200)
  expect(duplicate.data).toEqual(first.data)
  expect((await write(updated,[suggested[0]!])).status).toBe(409)
  expect((await read()).data.sentCount).toBe(2)
  expect((await s.call('changeGroupSharing',{action:'open_task_draft',entry:updated},group.id)).status).toBe(409)
  expect(s.db.prepare("SELECT json_extract(document,'$.status') status FROM plans WHERE id=?").get(legacy.data.id)?.status).toBe('superseded')
  expect((await s.call('confirmPlan',{expectedVersion:1},legacy.data.id)).status).toBe(404)
  const tasks=s.db.prepare('SELECT document FROM tasks WHERE plan_id=? ORDER BY item_id').all(first.data.id).map(row=>JSON.parse(String(row.document)))
  expect(tasks).toHaveLength(2)
  expect(tasks[0]).toMatchObject({title:'复核甲材料',goal:expect.stringContaining('下周一讨论'),leadId:null,status:'awaiting_acceptance',
    schedule:{suggested:null,hardDeadline:null,committed:null},access:{visibility:'participants'}})
  expect(tasks[1]).toMatchObject({schedule:{suggested:{value:suggested[1]!.suggestedDate,confirmed:false,source:'suggestion'},hardDeadline:null}})
  const invite=(await s.call('task',null,tasks[0].id,1)).data.pendingInvitation
  expect(invite).toMatchObject({scope:expect.stringContaining('下周一讨论')})
  expect((await s.call('task',null,tasks[0].id,2)).status).toBe(404)
  const accepted=await s.call('invitationDecision',{decision:'accepted',expectedVersion:invite.version,expectedTaskVersion:tasks[0].version,comment:null},invite.id,1)
  expect(accepted.status,accepted.raw).toBe(200)
  expect(s.db.prepare('SELECT member_id,status FROM assignments ORDER BY member_id').all()).toEqual([
    {member_id:'member_B',status:'accepted'},{member_id:'member_C',status:'pending'},
  ])
})

it('keeps a shared task and a larger group outside the small group grant across join, leave and withdrawal',async()=>{
  const s=await setup(), large=await s.create('lab_synthetic')
  const smallResult=await s.call('imCreateGroup',{title:'SMALL_GROUP_TITLE_CANARY',contactIds:[s.human('B').id],labId:'lab_synthetic',
    plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  expect(smallResult.status,smallResult.raw).toBe(200)
  const small=smallResult.data as Conversation
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const smallSource=(await s.call('sendChatMessage',{intent:'chat',text:'SMALL_RAW_CANARY'},small.id)).data.message
  const publish=await s.call('changeGroupSharing',{action:'publish',kind:'decision',text:'SMALL_DERIVED_CANARY',sourceMessageIds:[smallSource.id]},small.id)
  expect(publish.status,publish.raw).toBe(200)
  const entry={id:publish.data.id,version:1}
  const quote=await s.call('changeGroupSharing',{action:'confirm_personal',entry},small.id,1)
  expect(quote.status,quote.raw).toBe(200)
  const quoteMessage=(await s.call('chatMessages',null,quote.data.conversationId,1)).data.find((m:{text:string})=>m.text.includes('SMALL_DERIVED_CANARY'))
  const ai=await s.call('agentChatMessage',{text:'请解释这条摘录。',replyToMessageId:quoteMessage.id},quote.data.conversationId,1)
  expect(ai.status,ai.raw).toBe(201)
  await new ChatWorker(s.db,s.config,async()=>({text:'SMALL_PRIVATE_INFERENCE_CANARY',failure:null,inputTokens:70,outputTokens:20,elapsedMs:1})).tick()
  const inference=(await s.call('chatMessages',null,quote.data.conversationId,1)).data.find((m:{text:string})=>m.text==='SMALL_PRIVATE_INFERENCE_CANARY')
  expect(inference).toBeTruthy()
  const schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
  const plan=await s.call('createPlan',{labId:'lab_synthetic',goal:'公共任务',unresolvedQuestions:[],proposedItems:[{
    id:'common',title:'公共任务',goal:'准备共享结果',deliverable:'交付记录',acceptanceCriteria:'核对来源',allocation:{kind:'self'},dependencies:[],schedule,inputArtifactIds:[],budget:null,
  }]})
  const taskId=(await s.call('confirmPlan',{expectedVersion:plan.data.version},plan.data.id)).data.taskIds[0]
  for (const group of [small,large]) {
    const live=await s.call('chatConversation',null,group.id)
    expect((await s.call('changeTaskCommunication',{action:'link',groupId:group.id,expectedVersion:live.data.version},taskId)).status).toBe(200)
  }
  s.chat().c.grant(taskId,'member_B','full')
  s.chat().c.grant(taskId,'member_C','full')
  expect((await s.call('changeTaskCommunication',{action:'cite',entry},taskId)).status).toBe(200)
  expect((await s.call('taskCommunication',null,taskId,1)).raw).toContain('SMALL_DERIVED_CANARY')
  const noSmallScope = /SMALL_(RAW|DERIVED|GROUP_TITLE|PRIVATE_INFERENCE)_CANARY/
  expect((await s.call('taskCommunication',null,taskId,2)).raw).not.toMatch(noSmallScope)
  expect((await s.call('chatConversation',null,small.id,2)).status).toBe(404)
  expect((await s.call('groupSharing',null,large.id,2)).raw).not.toMatch(noSmallScope)
  const assistant=`group_assistant_${large.id}`
  const ask=await s.call('sendChatMessage',{intent:'ask_agent',agentContactId:assistant,text:'@群助理 这个任务有什么讨论？',
    mentions:[{contactId:assistant,start:0,end:4}],budget:{maxTokens:16000,maxSeconds:30}},large.id,2)
  expect(ask.status,ask.raw).toBe(201)
  await new ChatWorker(s.db,s.config,async input=>{
    expect(input.prompt).not.toMatch(noSmallScope)
    return {text:'当前大群讨论没有可引用记录。',failure:null,inputTokens:70,outputTokens:20,elapsedMs:1}
  }).tick()
  const leave=await s.call('leaveChatGroup',{expectedVersion:(await s.call('chatConversation',null,small.id,1)).data.version},small.id,1)
  expect(leave.status,leave.raw).toBe(200)
  expect((await s.call('taskCommunication',null,taskId,1)).raw).not.toMatch(noSmallScope)
  expect((await s.call('personalGroupReferences',null,undefined,1)).raw).not.toMatch(noSmallScope)
  expect((await s.call('chatMessages',null,quote.data.conversationId,1)).raw).not.toMatch(noSmallScope)
  expect((await s.call('imInviteContact',{expectedConversationVersion:(await s.call('chatConversation',null,small.id)).data.version,
    contactId:s.human('C').id},small.id)).status).toBe(200)
  expect((await s.call('groupSharing',null,small.id,2)).data.entries).toEqual([])
  expect((await s.call('chatMessageDetails',null,small.id,2,{messageId:smallSource.id})).status).toBe(404)
  expect((await s.call('taskCommunication',null,taskId,2)).raw).not.toMatch(/SMALL_(RAW|DERIVED|PRIVATE_INFERENCE)_CANARY/)
  const revoked=await s.call('withdrawChatMessage',{expectedVersion:1},small.id,0,{messageId:smallSource.id})
  expect(revoked.status,revoked.raw).toBe(200)
  expect((await s.call('taskCommunication',null,taskId)).raw).not.toContain('SMALL_DERIVED_CANARY')
  expect(s.db.prepare('SELECT body FROM group_shared_versions WHERE entry_id=?').get(entry.id)?.body).not.toContain('SMALL_DERIVED_CANARY')
  expect(s.db.prepare('SELECT document FROM chat_messages WHERE id=?').get(inference.id)?.document).not.toContain('SMALL_PRIVATE_INFERENCE_CANARY')
})

it('links existing task communication without expanding group access and shows corrections only through the original manager',async()=>{
  const s=await setup()
  const created=await s.call('imCreateGroup',{title:'合成沟通群',contactIds:[s.human('B').id],labId:'lab_synthetic',plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  const group=created.data as Conversation
  const schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
  const plan=await s.call('createPlan',{labId:'lab_synthetic',goal:'合成已存任务',unresolvedQuestions:[],proposedItems:[{
    id:'single',title:'合成任务',goal:'准备合成材料',deliverable:'合成报告',acceptanceCriteria:'核对来源',allocation:{kind:'self'},dependencies:[],schedule,inputArtifactIds:[],budget:null,
  }]})
  expect(plan.status,plan.raw).toBe(201)
  const taskId=(await s.call('confirmPlan',{expectedVersion:plan.data.version},plan.data.id)).data.taskIds[0]
  expect((await s.call('taskCommunication',null,taskId,1)).status).toBe(404)
  s.chat().c.grant(taskId,'member_C','full')
  const count=s.db.prepare("SELECT count(*) count FROM chat_conversations WHERE kind='group'").get()!.count
  expect((await s.call('changeTaskCommunication',{action:'link',groupId:group.id,expectedVersion:group.version},taskId)).status).toBe(200)
  expect((await s.call('changeTaskCommunication',{action:'add_note',kind:'decision',text:'任务页自有决定'},taskId)).status).toBe(200)
  expect(s.db.prepare("SELECT count(*) count FROM chat_conversations WHERE kind='group'").get()!.count).toBe(count)
  const message=(await s.call('sendChatMessage',{intent:'chat',text:'合成决定依据'},group.id)).data.message
  const result=await s.call('changeGroupSharing',{action:'publish',kind:'decision',text:'旧版合成决定',sourceMessageIds:[message.id]},group.id)
  expect(result.status,result.raw).toBe(200)
  const entry={id:result.data.id,version:1}
  expect((await s.call('changeTaskCommunication',{action:'cite',entry},taskId)).status).toBe(200)
  expect((await s.call('taskCommunication',null,taskId,2)).data).toMatchObject({groups:[],notes:[{kind:'reference',text:null,entry:null},{kind:'decision',text:'任务页自有决定'}]})
  expect((await s.call('chatMessages',null,group.id,2)).status).toBe(404)
  const proposal=await s.call('changeGroupSharing',{action:'propose_correction',entry,text:'修订后的合成决定'},group.id,1)
  expect(proposal.status,proposal.raw).toBe(200)
  const review={action:'review_correction',entry,correctionId:proposal.data.id,approve:true}
  expect((await s.call('changeGroupSharing',review,group.id,1)).status).toBe(403)
  const personal=await s.call('changeGroupSharing',{action:'confirm_personal',entry},group.id,1)
  expect(personal.status,personal.raw).toBe(200)
  expect((await s.call('changeGroupSharing',review,group.id)).status).toBe(200)
  expect((await s.call('groupSharing',null,group.id)).data.entries[0]).toMatchObject({version:2,text:'修订后的合成决定',history:[{version:1,text:'旧版合成决定'}]})
  expect((await s.call('taskCommunication',null,taskId)).data.notes[0]).toMatchObject({entry,currentVersion:2,text:'旧版合成决定'})
  expect((await s.call('personalGroupReferences',null,undefined,1)).data[0]).toMatchObject({selectedVersion:1,currentVersion:2})
  expect((await s.call('changeGroupSharing',{action:'publish_back',entry,text:'旧版本已变化'},group.id,1)).status).toBe(409)
  const live=(await s.call('chatConversation',null,group.id)).data as Conversation
  expect((await s.call('changeTaskCommunication',{action:'unlink',groupId:group.id,expectedVersion:live.version},taskId)).status).toBe(200)
  expect((await s.call('taskCommunication',null,taskId)).data.notes[0]).toMatchObject({entry:null,currentVersion:null,text:null})
})

it('uses real membership choices and primary lab, never selected space; switches column/document without changing IM IDs',async()=>{
  const s=await setup();s.db.prepare("INSERT INTO labs VALUES ('lab_second','合成第二组')").run();s.db.prepare("INSERT INTO lab_memberships VALUES ('lab_second','member_A','active',?,1)").run(new Date().toISOString())
  const choices=await s.call('groupLabChoices');expect(choices.data.primaryLabId).toBe('lab_synthetic');expect(choices.data.labs).toHaveLength(2)
  expect((await s.call('imCreateGroup',{title:'须选择',contactIds:[s.human('B').id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})).error.code).toBe('GROUP_LAB_REQUIRED')
  const g=await s.create(null),bridge=new OpenImBridge(s.db,s.config),before=bridge.mapping(s.chat(),g.id),contact=bridge.identity(s.chat(),`group_assistant_${g.id}`)
  expect((await s.call('updateGroupLab',{expectedVersion:g.version,labId:'lab_second'},g.id,1)).status).toBe(403)
  const changed=await s.call('updateGroupLab',{expectedVersion:g.version,labId:'lab_second'},g.id)
  expect(changed.status,changed.raw).toBe(200);expect(changed.data.labId).toBe('lab_second')
  expect(s.db.prepare('SELECT lab_id FROM chat_conversations WHERE id=?').get(g.id)!.lab_id).toBe('lab_second')
  expect(bridge.mapping(s.chat(),g.id).imConversationID).toBe(before.imConversationID);expect(bridge.identity(s.chat(),contact.contact.id).userID).toBe(contact.userID)
  expect(s.db.prepare('SELECT count(*) n FROM group_governance_events').get()!.n).toBe(1)
})

it('requires a human successor before owner leaves, replays leave, keeps remaining members and lab unchanged',async()=>{
  const s=await setup(),g=await s.create(null)
  expect((await s.call('leaveChatGroup',{expectedVersion:g.version},g.id)).error.code).toBe('GROUP_OWNER_TRANSFER_REQUIRED')
  const key=randomUUID(),body={expectedVersion:g.version,successorMemberId:'member_B'}
  expect((await s.call('leaveChatGroup',body,g.id,0,{},key)).status).toBe(200)
  expect((await s.call('leaveChatGroup',body,g.id,0,{},key)).status).toBe(200)
  expect((await s.call('chatConversation',null,g.id)).status).toBe(404)
  const left=await s.call('chatConversation',null,g.id,2);expect(left.status,left.raw).toBe(200);expect(left.data.ownerMemberId).toBe('member_B');expect(left.data.labId).toBeNull()
})

it('allows a bound-lab manager to replace an owner who left the lab without granting group history',async()=>{
  const s=await setup(),r=await s.call('imCreateGroup',{title:'待交接合成群',contactIds:[s.human('B').id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}})
  expect(r.status,r.raw).toBe(200);const g=r.data as Conversation
  s.db.prepare("UPDATE lab_managers SET member_id='member_C' WHERE lab_id='lab_synthetic'").run()
  const body={expectedVersion:g.version,memberId:'member_B'}
  expect((await s.call('transferGroupOwner',body,g.id,2)).status).toBe(403)
  s.db.prepare("INSERT INTO lab_memberships VALUES ('lab_synthetic','member_A','removed',?,1)").run(new Date().toISOString())
  expect((await s.call('chatConversation',null,g.id,2)).status).toBe(404)
  const result=await s.call('transferGroupOwner',body,g.id,2);expect(result.status,result.raw).toBe(200)
  expect(Object.keys(result.data).sort()).toEqual(['ownerMemberId','version']);expect(result.data.ownerMemberId).toBe('member_B')
  expect((await s.call('chatMessages',null,g.id,2)).status).toBe(404)
})

it('validates notices against the actual speaker; dedups 24h, enforces quota, delivers and acknowledges only explicit replies',async()=>{
  const s=await setup(),g=await s.create(null),a=`group_assistant_${g.id}`,chat=s.chat()
  const source=transaction(s.db,()=>chat.message(g.id,{senderContactId:s.human('A').id,origin:'human',text:'请问一下成员 B，合成材料齐了吗？',mentions:[],resources:[],actionIds:[],turnId:null}))
  const request={kind:'ask',to:'member_B',text:'合成材料齐了吗',dueAt:null,requiresAck:false}
  const queue=(raw:unknown)=>transaction(s.db,()=>queueGroupNotice(chat,g.id,source.id,a,raw))
  const quoted=transaction(s.db,()=>chat.message(g.id,{senderContactId:s.human('A').id,origin:'human',text:'文档里写了「请转告成员 B」',mentions:[],resources:[],actionIds:[],turnId:null}))
  expect(()=>transaction(s.db,()=>queueGroupNotice(chat,g.id,quoted.id,a,request))).toThrow()
  expect(()=>queue({...request,from:'member_C'})).toThrow();expect(()=>queue({...request,to:'not-in-group'})).toThrow();expect(()=>queue({...request,kind:'assign'})).toThrow()
  const n=queue(request).notice;expect(n.status).toBe('pending');expect(queue(request).duplicate).toBe(true)
  expect(s.db.prepare('SELECT count(*) n FROM group_notices').get()!.n).toBe(1)
  expect(new GroupNoticeWorker(s.db,s.config).tick()).toBe(true)
  const delivered=(await s.call('groupNotices',null,g.id)).data[0];expect(delivered.status).toBe('delivered');expect(delivered.fromMemberId).toBe('member_A')
  const personal=(await s.call('personalConversation',{},undefined,1)).data.conversation
  const reply=await s.call('sendChatMessage',{text:'合成回应，不回传私聊正文',intent:'chat',replyToMessageId:delivered.messageId},personal.id,1)
  expect(reply.status,reply.raw).toBe(201)
  expect((await s.call('groupNotices',null,g.id)).data[0].status).toBe('responded')
  for(let i=1;i<20;i++)queue({...request,text:`synthetic-${i}`})
  expect(()=>queue({...request,text:'over quota'})).toThrow()
  const list=(await s.call('groupNotices',null,g.id)).data,second=list.find((n:{status:string})=>n.status==='pending')
  expect((await s.call('withdrawGroupNotice',{},g.id,1,{noticeId:second.id})).status).toBe(403)
  expect((await s.call('withdrawGroupNotice',{},g.id,0,{noticeId:second.id})).data.status).toBe('withdrawn')
  expect(GroupAssistantOutput.safeParse({answer:'ok',requests:[{...request,from:'member_C'}]}).success).toBe(false)
})

it('injects only platform/group lab rules, same-group memory and title/status; model has no personal or write authority',async()=>{
  const s=await setup();expect((await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-group-only-no-live-key'},'lab_synthetic')).status).toBe(200)
  const g=await s.create(null),a=`group_assistant_${g.id}`
  const sent=await s.call('sendChatMessage',{text:'@群助理 请问一下成员 B，材料齐了吗？',intent:'ask_agent',agentContactId:a,mentions:[{contactId:a,start:0,end:4}],budget:{maxTokens:25000,maxSeconds:30}},g.id)
  expect(sent.status,sent.raw).toBe(201)
  expect(sent.data.turn.status,JSON.stringify(sent.data.turn)).toBe('queued');s.chat().checkTurnInput(sent.data.turn.id)
  let prompt='',system='';const worker=new ChatWorker(s.db,s.config,async input=>{prompt=input.prompt;system=input.system;return {text:JSON.stringify({answer:'合成群回复',requests:[{kind:'ask',to:'member_B',text:'合成询问',dueAt:null,requiresAck:false}]}),failure:null,inputTokens:100,outputTokens:20,elapsedMs:1}})
  expect(await worker.tick()).toBe(true)
  expect(system).toContain('strict JSON');expect(system).toContain('平台');expect(prompt).not.toContain('personalMemories')
  expect((await s.call('groupNotices',null,g.id)).data[0]).toMatchObject({status:'pending',fromMemberId:'member_A',toMemberId:'member_B'})
  expect(JSON.parse(prompt).groupContext.permissions).toEqual({approve:'deny',write:'request'})
  expect((await s.call('chatTurn',null,sent.data.turn.id)).data.status).toBe('succeeded')
  expect(conversationRulesContext(s.db,{id:g.id,kind:'group',labId:null},'member_A').rules.map(r=>r.layer)).toEqual(['system'])
})

it('reads only linked group work in the joined audience ACL and accepts a plain suggestion without writing', async()=>{
  const s=await setup(),chat=s.chat(),g=await s.create('lab_synthetic'),agentContactId=`group_assistant_${g.id}`
  expect((await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-group-only-no-live-key'},'lab_synthetic')).status).toBe(200)
  const schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
  const input={labId:'lab_synthetic',goal:'PRIVATE_PLAN_CANARY',unresolvedQuestions:[],
    proposedItems:['公开测试任务','RESTRICTED_TASK_CANARY','UNLINKED_TASK_CANARY'].map((title,index)=>({
      id:`item_${index}`,title,goal:'PRIVATE_GOAL_CANARY',deliverable:'合成测试报告',acceptanceCriteria:'核对记录',
      allocation:index===1?{kind:'self'}:{kind:'claim',audience:'lab_members',summary:'公开测试信息'},dependencies:[],schedule,inputArtifactIds:[],budget:null,
    }))}
  const plan=await s.call('createPlan',input)
  expect(plan.status,plan.raw).toBe(201)
  const confirmed=await s.call('confirmPlan',{expectedVersion:plan.data.version},plan.data.id)
  expect(confirmed.status,confirmed.raw).toBe(200)
  const [shared,restricted]=confirmed.data.taskIds as string[]
  expect(shared).toBeTruthy();expect(restricted).toBeTruthy()
  const projectId=randomUUID(),createdAt=new Date().toISOString()
  transaction(s.db,()=>{
    const current=chat.rawConversation(g.id)
    current.taskIds=[shared!,restricted!]
    chat.saveConversation(current)
    const node=s.db.prepare('INSERT INTO team_task_nodes (id,lab_id,parent_id,kind,title,draft,task_id,created_by,created_at,version) VALUES (?,?,?,?,?,?,?,?,?,?)')
    node.run(projectId,'lab_synthetic',null,'project','合成公开项目',null,null,'member_A',createdAt,1)
    node.run(randomUUID(),'lab_synthetic',projectId,'task',null,null,shared!,'member_A',createdAt,1)
    s.db.prepare(`UPDATE chat_contact_profiles SET capability_description='整理测试报告',introduction='PERSONAL_PROFILE_CANARY'
      WHERE contact_id=?`).run(s.human('B').id)
  })
  const send=()=>s.call('sendChatMessage',{text:'@群助理 这个项目有哪些任务，谁可以协助整理报告？',intent:'ask_agent',agentContactId,
    mentions:[{contactId:agentContactId,start:0,end:4}],budget:{maxTokens:25000,maxSeconds:30}},g.id)
  const sent=await send();expect(sent.status,sent.raw).toBe(201)
  const worker=new ChatWorker(s.db,s.config,async (input,_signal,_key,delta)=>{
    expect(delta).toBeUndefined()
    expect(JSON.parse(input.prompt).groupContext).toMatchObject({
      taskDirectory:[{id:shared,title:'公开测试任务',statusMeaning:'开放认领，尚未分配'}],projectDirectory:[{id:projectId,title:'合成公开项目',linkedTaskId:shared}],
      requester:{memberId:'member_A',displayName:s.human('A').displayName},
      labMembers:expect.arrayContaining([{displayName:s.human('B').displayName,expertise:'整理测试报告'}]),
    })
    expect(input.prompt).not.toMatch(/(?:PRIVATE_PLAN|PRIVATE_GOAL|RESTRICTED_TASK|UNLINKED_TASK|PERSONAL_PROFILE)_CANARY/u)
    return {text:'公开测试任务属于合成公开项目。可请擅长整理测试报告的成员协助。',failure:null,inputTokens:100,outputTokens:20,elapsedMs:1}
  })
  expect(await worker.tick()).toBe(true)
  expect((await s.call('chatTurn',null,sent.data.turn.id)).data).toMatchObject({status:'succeeded',failure:null})
  expect(s.db.prepare('SELECT count(*) n FROM group_notices').get()!.n).toBe(0)
  const next=await send();expect(next.status,next.raw).toBe(201)
  const revoking=new ChatWorker(s.db,s.config,async()=>{
    s.db.prepare("INSERT INTO lab_memberships VALUES ('lab_synthetic','member_B','removed',?,1)").run(createdAt)
    return {text:'先前范围下的答复。',failure:null,inputTokens:100,outputTokens:20,elapsedMs:1}
  })
  expect(await revoking.tick()).toBe(true)
  expect((await s.call('chatTurn',null,next.data.turn.id)).data).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',outputMessageId:null})
  const history=await s.call('chatMessages',null,g.id)
  expect(history.status,history.raw).toBe(200)
  expect(history.raw).not.toContain('公开测试任务属于合成公开项目')
  expect(history.raw).toContain('这条回复所用的课题组记录已不可读取')
})

it('uses a linked project rule only on matching work, fences revocation during the call, and redacts earlier output',async()=>{
  const s=await setup(),g=await s.create('lab_synthetic'),agentContactId=`group_assistant_${g.id}`
  expect((await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-rules'},'lab_synthetic')).status).toBe(200)
  const plan=await s.call('createPlan',{labId:'lab_synthetic',goal:'合成受限项目',unresolvedQuestions:[],proposedItems:[{
    id:'synthetic',title:'受限项目分析',goal:'核对合成材料',deliverable:'报告',acceptanceCriteria:'核对依据',allocation:{kind:'self'},
    dependencies:[],schedule:{suggested:null,hardDeadline:null,committed:null,checkpoint:null,estimatedHumanHours:null},inputArtifactIds:[],budget:null,
  }]})
  const {data:{taskIds:[taskId]}}=await s.call('confirmPlan',{expectedVersion:plan.data.version},plan.data.id)
  const chat=s.chat()
  chat.c.grant(taskId,'member_B','full');chat.c.grant(taskId,'member_C','full')
  expect((await s.call('changeTaskCommunication',{action:'link',groupId:g.id,expectedVersion:g.version},taskId)).status).toBe(200)
  const record=await s.call('saveWorkRule',{scope:'project',kind:'rule',title:'合成格式',content:'SYNTHETIC_SCOPED_FORMAT',recordId:null,expectedVersion:0,action:'save'},taskId,0,{kind:'research'})
  expect(record.status,record.raw).toBe(200)
  const send=(text:string)=>s.call('sendChatMessage',{intent:'ask_agent',agentContactId,text:`@群助理 ${text}`,
    mentions:[{contactId:agentContactId,start:0,end:4}],budget:{maxTokens:25000,maxSeconds:30}},g.id)
  const reply=(text:string)=>({text,failure:null,inputTokens:100,outputTokens:20,elapsedMs:1})
  await send('帮我解释紧凑表格有什么好处')
  await new ChatWorker(s.db,s.config,async input=>{
    expect(input.system).not.toContain('SYNTHETIC_SCOPED_FORMAT')
    return reply('表格可以把同类数据放在一起。')
  }).tick()
  const first=await send('受限项目分析使用哪种格式？请把格式转告给成员 B。')
  await new ChatWorker(s.db,s.config,async input=>{
    expect(input.system).toContain('SYNTHETIC_SCOPED_FORMAT')
    return reply(JSON.stringify({answer:'该项目的格式为 SYNTHETIC_SCOPED_FORMAT。',requests:[{kind:'notify',to:'member_B',
      text:'受限项目使用 SYNTHETIC_SCOPED_FORMAT。',dueAt:null,requiresAck:false}]}))
  }).tick()
  const firstTurn=await s.call('chatTurn',null,first.data.turn.id)
  expect(firstTurn.data.status).toBe('succeeded')
  expect(chat.projectedMessage(firstTurn.data.outputMessageId).text).toContain('SYNTHETIC_SCOPED_FORMAT')
  expect((await s.call('groupNotices',null,g.id)).data[0]).toMatchObject({status:'pending'})
  const second=await send('再解释受限项目分析的格式')
  await new ChatWorker(s.db,s.config,async input=>{
    expect(input.system).toContain('SYNTHETIC_SCOPED_FORMAT')
    s.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id='member_B'").run(taskId)
    return reply('不应发布的 SYNTHETIC_SCOPED_FORMAT')
  }).tick()
  expect((await s.call('chatTurn',null,second.data.turn.id)).data.outputMessageId).toBeNull()
  expect(chat.projectedMessage(firstTurn.data.outputMessageId).text).not.toContain('SYNTHETIC_SCOPED_FORMAT')
  expect(s.chat(1).projectedMessage(firstTurn.data.outputMessageId).text).not.toContain('SYNTHETIC_SCOPED_FORMAT')
  expect(new GroupNoticeWorker(s.db,s.config).tick()).toBe(true)
  expect((await s.call('groupNotices',null,g.id)).data[0]).toMatchObject({status:'cancelled',messageId:null})
  expect((await s.call('groupNotices',null,g.id)).raw).not.toContain('SYNTHETIC_SCOPED_FORMAT')
})

it('keeps personal workbench phrases in group chat without creating a private task',async()=>{
  const s=await setup(),group=await s.create(null),agentContactId=`group_assistant_${group.id}`
  for(const phrase of ['我想在工作台做一个网页修改','弄到工作台里面去']){
    expect((await s.call('agentChatMessage',{text:phrase},group.id)).status).toBe(403)
    const sent=await s.call('sendChatMessage',{text:`@群助理 ${phrase}`,intent:'ask_agent',agentContactId,
      mentions:[{contactId:agentContactId,start:0,end:4}],budget:{maxTokens:4000,maxSeconds:90}},group.id)
    expect(sent.status,sent.raw).toBe(201)
    expect(sent.data.turn).not.toHaveProperty('assistantReceipt')
  }
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n).toBe(0)
})

it('keeps learned private writing references out of a group and another account',async()=>{
  const t=await setup(), group=await t.create(null), agentContactId=`group_assistant_${group.id}`
  for(const actor of [0,1])expect((await t.call('createPersonalModel',{name:'Synthetic',provider:'deepseek',
    model:'deepseek-flash',enabled:true,apiKey:'synthetic-owner'},undefined,actor)).status).toBe(201)
  const evidence='PRIVATE_GUIDANCE_CANARY for formatting a synthetic service retrospective.'
  expect((await t.call('syncLearningSource',{expectedVersion:0,name:'Private references',upserts:[{
    id:'synthetic-guide',revision:'9'.repeat(64),relativePath:'guide.md',text:evidence}],removeIds:[]},randomUUID())).status).toBe(200)
  const learned=JSON.stringify({sourceKind:'guidance',skills:[{sourceRole:'instructions',title:'Private retrospective',description:'Draft a service retrospective.',
    appliesWhen:'Writing a service retrospective.',guidelines:[evidence],examples:[],references:[],evidence}]})
  await new LibraryLearningWorker(t.db,t.config,Date.now,async()=>({text:learned,failure:null,inputTokens:100,outputTokens:100,elapsedMs:10})).tick()
  expect((await t.call('learnedSkills')).data).toHaveLength(1)
  expect((await t.call('learnedSkills',null,undefined,1)).data).toEqual([])

  const question='帮我写一份故障复盘。'
  const posted=await t.call('sendChatMessage',{text:`@群助理 ${question}`,intent:'ask_agent',agentContactId,
    mentions:[{contactId:agentContactId,start:0,end:4}],budget:{maxTokens:16000,maxSeconds:90}},group.id)
  expect(posted.status,posted.raw).toBe(201)
  const privateConversation=(await t.call('personalConversation',{},undefined,1)).data.conversation
  const personal=await t.call('agentChatMessage',{text:question},privateConversation.id,1)
  expect(personal.status,personal.raw).toBe(201)
  let calls=0
  const worker=new ChatWorker(t.db,t.config,async input=>{
    calls++
    expect(input.prompt).not.toMatch(/PRIVATE_GUIDANCE_CANARY|Private retrospective/u)
    expect(input.system).not.toContain('Select relevant owner-private')
    const answer='可以梳理影响范围和后续改进。'
    return {text:calls===1?answer:JSON.stringify({kind:'reply',answer,recordWork:false}),failure:null,inputTokens:100,outputTokens:20,elapsedMs:10}
  })
  expect(await worker.tick()).toBe(true)
  expect(await worker.tick()).toBe(true)
  expect(calls).toBe(2)
  expect((await t.call('chatTurn',null,posted.data.turn.id)).data.status).toBe('succeeded')
  expect((await t.call('chatTurn',null,personal.data.turn.id,1)).data.status).toBe('succeeded')
})

it('learns group feedback only for its speaker and group', async () => {
  const s = await setup()
  await s.call('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'},'lab_synthetic')
  const group = await s.create(null), other = await s.create(null)
  const agent = 'group_assistant_' + group.id
  const send = (text:string, actor:number) => s.call('sendChatMessage',{text:'@群助理 '+text,intent:'ask_agent',agentContactId:agent,mentions:[{contactId:agent,start:0,end:4}],budget:{maxTokens:25000,maxSeconds:30}},group.id,actor)
  let prompt = ''
  const reply = new ChatWorker(s.db,s.config,async input => {
    prompt = input.prompt
    return {text:JSON.stringify({answer:'收到',requests:[]}),failure:null,inputTokens:50,outputTokens:10,elapsedMs:1}
  })
  const evidence = '以后对照方案时给我列出取舍依据'
  const summary = '对照方案时列出取舍依据'
  const learned=await send(evidence,0)
  expect(learned.status).toBe(201)
  await reply.tick()
  await new FeedbackWorker(s.db,s.config,async () => ({text:JSON.stringify({evidence,summary}),failure:null,inputTokens:50,outputTokens:10,elapsedMs:1})).tick()
  expect(currentHabit(s.db,'member_A',group.id).content).toBe(summary)
  for (const [member,scope] of [['member_A',''],['member_A',other.id],['member_B',group.id]] as const)
    expect(currentHabit(s.db,member,scope).content).toBe('')
  for (const actor of [0,1]) {
    expect((await send('对比这两个方案',actor)).status).toBe(201)
    await reply.tick()
    expect(JSON.parse(prompt).senderWorkPreferences).toBe(actor===0 ? summary : undefined)
  }
  const withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},group.id,0,{messageId:learned.data.message.id})
  expect(withdrawn.status,withdrawn.raw).toBe(200)
  expect(currentHabit(s.db,'member_A',group.id).content).toBe('')
  expect((await send('再次对比方案',0)).status).toBe(201)
  await reply.tick()
  expect(JSON.parse(prompt).senderWorkPreferences).toBeUndefined()
})

it('upgrades a populated 034 copy twice: retires group agents, preserves message bytes, task commitments, IM IDs and FK enforcement',async()=>{
  const {db,config}=await setup(true),at='2026-11-01T00:00:00Z'
  db.prepare("INSERT INTO personal_spaces VALUES ('lab_synthetic','member_A')").run()
  db.prepare("INSERT INTO chat_contacts VALUES ('old_human','lab_synthetic','human','member_A','member_A')").run()
  db.prepare("INSERT INTO chat_contacts VALUES ('old_agent','lab_synthetic','personal_agent','member_A','old_specialist')").run()
  const group={id:'old_group',labId:'lab_synthetic',kind:'group',title:'旧合成群',ownerMemberId:'member_A',version:2,members:[],taskIds:[],lastSequence:2,createdAt:at,updatedAt:at,allowedActions:[]}
  db.prepare('INSERT INTO chat_conversations VALUES (?,?,?,?,?,?)').run(group.id,group.labId,group.ownerMemberId,group.kind,null,JSON.stringify(group))
  db.prepare("INSERT INTO chat_members VALUES ('old_group','old_human','joined',1,'owner'),('old_group','old_agent','joined',1,'member')").run()
  const text=JSON.stringify({id:'old_message',conversationId:group.id,sequence:1,senderContactId:'old_human',origin:'human',text:'原始合成消息',mentions:[],resources:[],actionIds:[],turnId:null,createdAt:at})
  db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('old_message',group.id,1,text)
  const turn={id:'old_turn',conversationId:group.id,inputMessageId:'old_message',agentContactId:'old_agent',status:'succeeded',failure:null,availability:{status:'available',reason:null},outputMessageId:'old_answer',usage:null,budget:{maxTokens:1000,maxSeconds:10},remainingBudget:null,allowedActions:[],version:1,createdAt:at,updatedAt:at}
  const answer=JSON.stringify({...JSON.parse(text),id:'old_answer',sequence:2,senderContactId:'old_agent',origin:'model',text:'旧助手的合成回答',turnId:turn.id})
  db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('old_answer',group.id,2,answer)
  db.prepare('INSERT INTO chat_turns(id,conversation_id,owner_id,root_id,status,request_json,document) VALUES (?,?,?,?,?,?,?)').run(turn.id,group.id,'member_A',turn.id,'succeeded',JSON.stringify({budget:turn.budget,context:[],conversationVersion:2,inputSequence:1}),JSON.stringify(turn))
  db.prepare('INSERT INTO personal_work_tasks VALUES (?,?,?,?,?,?,?,?,?)').run('old_work','member_A','active',null,group.id,1,at,at,'{"synthetic":"unchanged"}')
  db.prepare("INSERT INTO personal_work_participants VALUES ('old_work','old_agent','accepted')").run()
  db.prepare('INSERT INTO im_conversations(conversation_id,lab_id,im_conversation_id,group_id,updated_at) VALUES (?,?,?,?,?)').run(group.id,'lab_synthetic','sg_stable','g_stable',at)
  const count=Number(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()!.n)
  migrate(db);migrate(db);checkDatabase(db)
  expect(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM schema_migrations').get()!.n).toBe(84)
  expect(Number(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()!.n)).toBe(count+106)
  for (const table of ['scoped_memory_scopes', 'scoped_memory_revisions', 'personal_memory_source_blocks', 'assistant_memory_source_links']) {
    expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0)
  }
  for (const table of ['outcome_publication_submissions', 'outcome_follow_up_tasks']) {
    expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0)
  }
  for (const table of ['personal_research_directions', 'lab_research_directions', 'assistant_literature_batches', 'workbench_literature_batches', 'workbench_literature_refreshes', 'literature_arxiv_request_gate', 'assistant_outreach_drafts', 'android_push_devices', 'android_assistant_push_jobs', 'assistant_chat_originals', 'team_task_nodes', 'task_chains', 'task_chain_points', 'personal_task_priorities', 'personal_priority_refreshes', 'personal_priority_progress', 'personal_priority_notices', 'task_progress_entries', 'assistant_progress_reviews', 'assistant_progress_deliveries', 'personal_task_home_defaults', 'personal_task_home_plans', 'team_review_sessions', 'personal_task_classification', 'personal_task_collaboration_plans', 'deliverable_dependency_versions', 'task_working_collections', 'task_working_file_names', 'assistant_topic_deletions', 'assistant_long_memory_revisions', 'group_join_boundaries', 'group_native_message_times', 'group_dialogue_preference_sources', 'group_shared_entries', 'group_shared_versions', 'group_shared_corrections', 'group_personal_references', 'group_shared_plan_sources', 'group_derived_message_sources', 'task_communication_notes', 'assistant_progress_preferences', 'assistant_progress_scopes', 'task_explorations', 'archived_task_outcomes', 'archived_outcome_reuses', 'library_learning_sources', 'library_learning_files', 'library_learning_chunks', 'learned_skills', 'learned_skill_categories', 'learned_skill_contributions', 'learned_skill_uses', 'learned_workbench_checks']) {
    expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0)
  }
  expect(db.prepare("SELECT lab_id,document FROM chat_conversations WHERE id='old_group'").get()).toMatchObject({lab_id:null})
  expect(db.prepare("SELECT status FROM chat_members WHERE contact_id='old_agent'").get()!.status).toBe('revoked')
  expect(db.prepare("SELECT status FROM personal_work_participants WHERE task_id='old_work'").get()!.status).toBe('accepted')
  expect(db.prepare("SELECT document FROM personal_work_tasks WHERE id='old_work'").get()!.document).toBe('{"synthetic":"unchanged"}')
  expect(db.prepare("SELECT document FROM chat_messages WHERE id='old_answer'").get()!.document).toBe(answer)
  const chat=new ChatService(serviceFor(db,'member_A',config).c,config)
  expect(chat.projectedMessage('old_answer').text).toBe('旧助手的合成回答')
  expect(new OpenImBridge(db,config).mapping(chat,group.id).imConversationID).toBe('sg_stable')
  db.prepare("UPDATE schema_migrations SET checksum='synthetic-invalid' WHERE version=35").run()
  expect(()=>migrate(db)).toThrow('checksum');expect(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1)
  expect(db.prepare("SELECT document FROM chat_messages WHERE id='old_answer'").get()!.document).toBe(answer)
})

it('rolls a failed parent-table rebuild back atomically and restores foreign key enforcement',async()=>{
  const {db}=await setup(true)
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO chat_members VALUES ('missing_group','missing_contact','joined',1,'member'); PRAGMA foreign_keys=ON")
  expect(()=>migrate(db)).toThrow('foreign key check failed')
  expect(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1)
  expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()!.v).toBe(34)
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='group_notices'").get()).toBeUndefined()
  expect(db.prepare('SELECT count(*) n FROM chat_members').get()!.n).toBe(1)
})

it('backs off delivery failures, leaves no partial recipient message, and stops after three attempts',async()=>{
  const s=await setup(),g=await s.create(null),chat=s.chat()
  const source=transaction(s.db,()=>chat.message(g.id,{senderContactId:s.human('A').id,origin:'human',text:'请转达合成通知给成员 B。',mentions:[],resources:[],actionIds:[],turnId:null}))
  const notice=transaction(s.db,()=>queueGroupNotice(chat,g.id,source.id,`group_assistant_${g.id}`,{kind:'notify',to:'member_B',text:'合成通知',dueAt:null,requiresAck:false})).notice
  const personal=(await s.call('personalConversation',{},undefined,1)).data.conversation.id
  // Fail the recipient insert, after personalConversation has already been read.
  s.db.exec(`CREATE TRIGGER synthetic_delivery_failure BEFORE INSERT ON chat_messages WHEN NEW.conversation_id='${personal}' BEGIN SELECT RAISE(ABORT,'synthetic delivery failure'); END`)
  const worker=new GroupNoticeWorker(s.db,s.config)
  for(let attempt=1;attempt<=3;attempt++){
    s.db.prepare("UPDATE group_notices SET next_attempt_at=NULL WHERE id=?").run(notice.id)
    expect(worker.tick()).toBe(true)
    const row=s.db.prepare('SELECT status,delivery_attempts,message_id FROM group_notices WHERE id=?').get(notice.id)!
    expect(row.delivery_attempts).toBe(attempt);expect(row.message_id).toBeNull();expect(row.status).toBe(attempt===3?'cancelled':'pending')
  }
  expect(worker.tick()).toBe(false)
  expect(s.db.prepare('SELECT count(*) n FROM chat_messages WHERE conversation_id=?').get(personal)!.n).toBe(0)
})
