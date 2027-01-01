import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { AssistantStickerExtension, OpenImResearchPointer, personalStickerInputPrefix, routes } from '@research-agent-platform/contracts'
import type { Contact, Conversation, RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { openDatabase, migrate, seed, transaction, checkDatabase } from '../src/database.js'
import { provisionTestAccounts, authenticate } from '../src/auth.js'
import { createServer } from '../src/server.js'
import { OpenImClient, ImUnavailable } from '../src/openim-client.js'
import type { ImCall } from '../src/openim-client.js'
import { OpenImBridge } from '../src/openim-bridge.js'
import { OpenImWorker } from '../src/openim-worker.js'
import { AssistantGreetingWorker } from '../src/assistant-greetings.js'
import { AssistantProgressWorker } from '../src/assistant-progress-worker.js'
import { AndroidPushWorker } from '../src/android-push-worker.js'
import type { AndroidPushSend } from '../src/android-push-provider.js'
import { ChatWorker } from '../src/chat-worker.js'
import type { ModelCall } from '../src/execution-worker.js'
import { TopicCuratorWorker } from '../src/topic-curator-worker.js'
import { PersonalFollowupWorker } from '../src/personal-followups.js'
import { backup,restore } from '../src/recovery.js'

const cleanup:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn()})
const context={selectedText:null,artifactRefs:[]}
const greetingText = '早呀，给第一口热茶留点时间，别急着从第一件事开始。'
const anotherGreeting = '早呀，今天可以从一首歌开始，放一首听了会想跟着哼的。'
const greetingResult = (text: string) => ({ text, failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 })
const composeGreeting = (text = greetingText) => vi.fn<ModelCall>(async () => greetingResult(text))
const syntheticModel = { name: '合成早安模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-greeting-model-key' }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function setup(configured=true, androidPush=false){
  const dir=mkdtempSync(join(tmpdir(),'rap-im-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  const secret=join(dir,'synthetic-im.secret'),key=join(dir,'synthetic-callback.key'),credential=join(dir,'synthetic-model.key'),callbackKey=randomBytes(32).toString('hex')
  writeFileSync(secret,'synthetic-management-secret-not-real',{mode:0o600});writeFileSync(key,callbackKey,{mode:0o600});writeFileSync(credential,randomBytes(32).toString('hex'),{mode:0o600})
  const config=readConfig({NODE_ENV:'test',DATABASE_PATH:join(dir,'im.sqlite'),BLOB_ROOT:join(dir,'blobs'),APP_ORIGIN:'http://127.0.0.1:4317',B3_AI_ENABLED:'1',LAB_CREDENTIAL_KEY_FILE:credential,
    ...(androidPush ? { ANDROID_FCM_CREDENTIALS_FILE: join(dir, 'fake-fcm.json'), ANDROID_JPUSH_CREDENTIALS_FILE: join(dir, 'fake-jpush.json') } : {}),
    ...(configured?{OPENIM_API_URL:'http://127.0.0.1:15002',OPENIM_PUBLIC_API_URL:'http://127.0.0.1:15002',OPENIM_PUBLIC_WS_URL:'ws://127.0.0.1:15001',OPENIM_SECRET_FILE:secret,OPENIM_CALLBACK_KEY_FILE:key,OPENIM_POLICY_ENFORCED:'1'}:{})})
  mkdirSync(config.blobRoot);const db=openDatabase(config.databasePath,true);cleanup.push(()=>db.close());migrate(db);seed(db,'test')
  const accounts=['A','B','C'].map(letter=>({memberId:`member_${letter}`,username:`im_${letter}`,password:randomBytes(12).toString('hex')}))
  await provisionTestAccounts(db,'test',accounts)
  db.prepare("INSERT INTO lab_managers(lab_id,member_id,granted_at) VALUES ('lab_synthetic','member_A',?)").run(new Date().toISOString())
  db.prepare("INSERT INTO public_capabilities VALUES ('lab_synthetic','text-evidence-checklist',1,1,'member_A')").run()
  type B=Record<string,any>
  const calls:{path:string;body:B;operationID?:string}[]=[],users=new Map<string,B>(),groups=new Map<string,B[]>(),friends=new Map<string,string[]>(),sent:B[]=[]
  let failSend=false,afterSend=true,failManagement=false,skipProfileHook=false,onToken:(()=>Promise<void>)|null=null,onFriendList:(()=>Promise<void>)|null=null,friendListResult:Record<string,unknown>|null=null
  let app:ReturnType<typeof createServer>
  async function callback(command:string,body:B,keyValue=callbackKey,operator=body.msgFrom===100?{userID:String(body.sendID),platform:body.senderPlatformID===3?'Windows':'Web'}:{userID:'imAdmin',platform:'Admin'},operationID=String(body.operationID??'')){const response=await app.inject({method:'POST',url:`/api/v1/im/callback/${keyValue}/${command}`,headers:{'x-rap-openim-operator':operator.userID,'x-rap-openim-platform':operator.platform,'x-rap-openim-policy':'rap-auth-v1',operationID},payload:{...body,callbackCommand:command}});return {status:response.statusCode,value:response.json()}}
  async function before(command:string,body:B,operationID?:string){const response=await callback(command,body,callbackKey,undefined,operationID);if(response.status!==200||response.value.nextCode!==0)throw new ImUnavailable('provisioning_failed')}
  const call:ImCall=async(path,raw,_token,operationID)=>{
    const body=raw as B;calls.push({path,body,operationID})
    if(failManagement)throw new ImUnavailable('backend_unreachable')
    if(path==='/auth/get_admin_token')return {token:'synthetic-admin-token',expireTimeSeconds:3600}
    if(path==='/auth/force_logout')return {}
    if(path==='/auth/get_user_token'){if(onToken)await onToken();return {token:`synthetic-user-token-${randomUUID()}`,expireTimeSeconds:3600}}
    if(path==='/user/get_users_info')return {usersInfo:body.userIDs.flatMap((id:string)=>users.has(id)?[users.get(id)]:[])}
    if(path==='/user/user_register'){await before('callbackBeforeUserRegisterCommand',body);for(const u of body.users)users.set(u.userID,u);return {}}
    // Fixed Go v3.8.3-patch.15 callback.go takes nickname/faceURL pointers but leaves Ex nil.
    if(path==='/user/update_user_info'){if(!skipProfileHook)await before('callbackBeforeUpdateUserInfoCommand',{userID:body.userInfo.userID,nickName:body.userInfo.nickname,faceURL:body.userInfo.faceURL,ex:null},operationID);return {}}
    if(path==='/friend/import_friend'){await before('callbackBeforeImportFriendsCommand',body);friends.set(body.ownerUserID,[...new Set([...(friends.get(body.ownerUserID)??[]),...body.friendUserIDs])]);return {}}
    // Fixed Go FriendsDB2Pb returns nil for an empty list; Gin JSON retains total:0.
    if(path==='/friend/get_friend_list'){const ids=friends.get(body.userID)??[],result=friendListResult??{friendsInfo:ids.length?ids.map(userID=>({friendUser:{userID}})):null,total:ids.length};if(onFriendList)await onFriendList();return result}
    if(path==='/friend/delete_friend'){friends.set(body.ownerUserID,(friends.get(body.ownerUserID)??[]).filter(id=>id!==body.friendUserID));return {}}
    if(path==='/conversation/set_conversations')return {}
    if(path==='/group/get_groups_info')return {groupInfos:body.groupIDs.flatMap((groupID:string)=>groups.has(groupID)?[{groupID}]:[])}
    if(path==='/group/create_group'){
      const members=[{userID:body.ownerUserID,roleLevel:100},...body.memberUserIDs.map((userID:string)=>({userID,roleLevel:20}))]
      await before('callbackBeforeCreateGroupCommand',{...body.groupInfo,initMemberList:members})
      await before('callbackBeforeMembersJoinGroupCommand',{groupID:body.groupInfo.groupID,memberList:members})
      groups.set(body.groupInfo.groupID,members);return {}
    }
    if(path==='/group/get_group_member_list'){const members=groups.get(body.groupID)??[];return {members,total:members.length}}
    if(path==='/group/kick_group'){groups.set(body.groupID,groups.get(body.groupID)!.filter(m=>!body.kickedUserIDs.includes(m.userID)));await callback('callbackAfterKickGroupCommand',body);return {}}
    if(path==='/group/invite_user_to_group'){await before('callbackBeforeInviteJoinGroupCommand',body);await before('callbackBeforeMembersJoinGroupCommand',{groupID:body.groupID,memberList:body.invitedUserIDs.map((userID:string)=>({userID}))});groups.get(body.groupID)!.push(...body.invitedUserIDs.map((userID:string)=>({userID,roleLevel:20})));return {}}
    if(path==='/msg/send_msg'){
      const msg={...body,content:JSON.stringify(body.content),msgFrom:200,operationID,clientMsgID:randomUUID(),serverMsgID:randomUUID()};sent.push(msg)
      await before(body.groupID?'callbackBeforeSendGroupMsgCommand':'callbackBeforeSendSingleMsgCommand',msg)
      if(failSend)throw new ImUnavailable('backend_unreachable')
      if(afterSend)await callback(body.groupID?'callbackAfterSendGroupMsgCommand':'callbackAfterSendSingleMsgCommand',msg)
      return {serverMsgID:msg.serverMsgID}
    }
    throw new Error(`Unexpected synthetic management route ${path}`)
  }
  const client=new OpenImClient(config,call);app=createServer(config,{imClient:client});cleanup.push(()=>app.close())
  const clients:{cookie:string;csrf:string;token:string}[]=[]
  async function login(index:number,sessionIndex=index){
    const account=accounts[index]!
    const response=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:config.origin},payload:{username:account.username,password:account.password}})
    expect(response.statusCode, response.body).toBe(200)
    const cookie=String(response.headers['set-cookie']).split(';')[0]!,session=await app.inject({url:'/api/v1/auth/session',headers:{cookie}})
    clients[sessionIndex]={cookie,csrf:session.json().data.csrfToken,token:cookie.slice('rap_session='.length)}
  }
  for(let index=0;index<accounts.length;index++)await login(index)
  async function request(name:RouteName,body:unknown=null,params:Record<string,string>={},actor=0,keyValue:string=randomUUID(),headers:Record<string,string>={}){
    const route=routes[name],response=await app.inject({method:route.method,url:route.path.replace(/\{(\w+)\}/g,(_,k:string)=>params[k]!),headers:{origin:config.origin,cookie:clients[actor]!.cookie,'x-csrf-token':clients[actor]!.csrf,'idempotency-key':keyValue,...headers},...(route.method==='GET'?{}:{payload:body as B})})
    return {status:response.statusCode,value:response.json(),raw:response.body}
  }
  const contacts=(await request('chatContacts')).value.data as Contact[]
  const human=(member:string)=>contacts.find(c=>c.identity.kind==='human'&&c.identity.memberId===member)!,agent=(member:string)=>contacts.find(c=>c.identity.kind==='personal_agent'&&c.identity.ownerMemberId===member)!,publicAgent=contacts.find(c=>c.identity.kind==='public_agent')!
  const bridge=new OpenImBridge(db,config,client),actor=(index=0)=>authenticate(db,clients[index]!.token)
  const identity=(id:string,index=0)=>transaction(db,()=>bridge.identity(bridge.chat(actor(index)),id).userID)
  async function connect(id:string,index=0){const relation=(await request('requestContact',{}, {id},index)).value.data.relationship;if(relation.status==='pending_outbound'){const contact=contacts.find(c=>c.id===id)!,owner=contact.identity.kind==='human'?contact.identity.memberId:contact.identity.ownerMemberId;expect((await request('decideContactRequest',{expectedVersion:relation.version,decision:'accept'},{id:relation.requestId},['member_A','member_B','member_C'].indexOf(owner))).status).toBe(200)}}
  return {dir,db,config,app,clients,accounts,login,request,callback,bridge,client,calls,groups,friends,sent,contacts,human,agent,publicAgent,actor,identity,connect,setFailSend:(v:boolean)=>{failSend=v},setFailManagement:(v:boolean)=>{failManagement=v},setSkipProfileHook:(v:boolean)=>{skipProfileHook=v},setAfterSend:(v:boolean)=>{afterSend=v},setOnToken:(v:(()=>Promise<void>)|null)=>{onToken=v},setOnFriendList:(v:(()=>Promise<void>)|null)=>{onFriendList=v},setFriendListResult:(v:Record<string,unknown>|null)=>{friendListResult=v}}
}

describe('Android assistant push with synthetic providers', () => {
  const beforeMorning = '2026-11-11T20:00:00Z'
  const morning = '2026-11-12T09:00:00Z'
  const accepted: AndroidPushSend = async () => ({ outcome: 'accepted' })

  async function prepareMorning() {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date(beforeMorning))
    const s = await setup(false, true)
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    const id = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    return { ...s, id }
  }

  async function bind(s: Awaited<ReturnType<typeof prepareMorning>>, provider: 'fcm' | 'jpush', actor = 0,
    installationId = randomUUID(), generation = 1) {
    const registrationToken = provider === 'jpush' ? randomBytes(10).toString('hex') : `synthetic:${randomUUID()}`
    const response = await s.request('bindAndroidPushDevice', { installationId, generation, registrationToken, provider }, {}, actor)
    expect(response.status, response.raw).toBe(200)
    return { installationId, registrationToken, bindingId: String(response.value.data.bindingId) }
  }

  async function morningMessage(s: Awaited<ReturnType<typeof prepareMorning>>) {
    vi.setSystemTime(new Date(morning))
    expect(await new AssistantGreetingWorker(s.db, s.config, composeGreeting()).tick()).toBe(true)
    return String(s.db.prepare('SELECT message_id FROM assistant_proactive_deliveries WHERE member_id=?').get('member_A')!.message_id)
  }

  it('fans out the canonical unread message to same-account FCM and JPush registrations after session expiry', async () => {
    const s = await prepareMorning()
    const fcm = await bind(s, 'fcm'), jpush = await bind(s, 'jpush')
    await bind(s, 'fcm', 1)
    expect(s.db.prepare('SELECT count(*) n FROM android_assistant_push_jobs').get()?.n).toBe(0)
    const id = await morningMessage(s)
    expect(s.db.prepare('SELECT provider,message_id,binding_id FROM android_assistant_push_jobs ORDER BY provider').all()).toEqual([
      { provider: 'fcm', message_id: id, binding_id: fcm.bindingId },
      { provider: 'jpush', message_id: id, binding_id: jpush.bindingId },
    ])
    expect(s.db.prepare("SELECT count(*) n FROM sessions WHERE member_id='member_A' AND expires_at<=?").get(new Date().toISOString())?.n).toBe(1)
    const sendFcm = vi.fn(accepted), sendJPush = vi.fn(accepted)
    const worker = new AndroidPushWorker(s.db, s.config, { fcm: { authorize: async () => sendFcm }, jpush: { authorize: async () => sendJPush } })
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    const pointer = { type: 'deepchat.assistant.push.v1', conversationId: s.id, messageId: id }
    expect(sendFcm.mock.calls).toEqual([[fcm.registrationToken, { ...pointer, bindingId: fcm.bindingId }, 7200]])
    expect(sendJPush.mock.calls).toEqual([[jpush.registrationToken, { ...pointer, bindingId: jpush.bindingId }, 7200]])
    expect(s.db.prepare("SELECT count(*) n FROM android_assistant_push_jobs WHERE status='accepted'").get()?.n).toBe(2)
    await s.login(0)
    await s.login(1)
    expect((await s.request('chatMessageDetails', null, { id: s.id, messageId: id })).value.data.message.text).toBe(greetingText)
    expect((await s.request('chatMessageDetails', null, { id: s.id, messageId: id }, 1)).status).toBe(404)
  })

  it('reclaims an expired worker lease, fences its original sender, and respects retry time', async () => {
    const s = await prepareMorning()
    await bind(s, 'fcm')
    await morningMessage(s)
    const reopened = openDatabase(s.config.databasePath)
    cleanup.push(() => reopened.close())
    const gate = deferred<AndroidPushSend>()
    const stale = new AndroidPushWorker(s.db, s.config, { fcm: { authorize: () => gate.promise } })
    const send = vi.fn<AndroidPushSend>()
      .mockResolvedValueOnce({ outcome: 'retry', retryAfterMs: 150_000 })
      .mockResolvedValueOnce({ outcome: 'accepted' })
    const worker = new AndroidPushWorker(reopened, s.config, { fcm: { authorize: async () => send } }, Date.now, () => 0)
    const oldFlight = stale.tick()
    expect(await worker.tick()).toBe(false)
    vi.setSystemTime(Date.parse(morning) + 30_000)
    expect(await worker.tick()).toBe(true)
    const staleSend = vi.fn(accepted)
    gate.resolve(staleSend)
    expect(await oldFlight).toBe(true)
    expect(staleSend).not.toHaveBeenCalled()
    vi.setSystemTime(Date.parse(morning) + 179_999)
    expect(await worker.tick()).toBe(false)
    vi.setSystemTime(Date.parse(morning) + 180_000)
    expect(await worker.tick()).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0]?.slice(0, 2)).toEqual(send.mock.calls[1]?.slice(0, 2))
    expect(s.db.prepare('SELECT status,attempts FROM android_assistant_push_jobs').get()).toEqual({ status: 'accepted', attempts: 3 })
  })

  it.each(['read', 'disabled', 'mode off', 'logout', 'binding switched'] as const)('discards push when %s before provider submit', async condition => {
    const s = await prepareMorning()
    const device = await bind(s, 'fcm')
    const messageId = await morningMessage(s)
    await s.login(0)
    await s.login(1)
    const gate = deferred<AndroidPushSend>()
    const authorize = vi.fn(() => gate.promise)
    const worker = new AndroidPushWorker(s.db, s.config, { fcm: { authorize } })
    const flight = worker.tick()
    expect(authorize).toHaveBeenCalledOnce()
    if (condition === 'read') {
      const { sequence } = s.db.prepare('SELECT sequence FROM chat_messages WHERE id=?').get(messageId)!
      expect((await s.request('markChatRead', { throughSequence: sequence }, { id: s.id })).status).toBe(200)
    } else if (condition === 'disabled') {
      s.db.prepare("UPDATE auth_accounts SET disabled=1 WHERE member_id='member_A'").run()
    } else if (condition === 'mode off') {
      expect((await s.request('updateAssistantProactiveSettings', { mode: 'off', expectedVersion: 1 })).status).toBe(200)
    } else if (condition === 'logout') {
      // The queued registration belongs to the previous (naturally expired) session.
      s.db.prepare("UPDATE sessions SET revoked_at=? WHERE member_id='member_A' AND expires_at<=?")
        .run(new Date().toISOString(), new Date().toISOString())
    } else {
      await bind(s, 'jpush', 1, device.installationId, 2)
    }
    const send = vi.fn(accepted)
    gate.resolve(send)
    expect(await flight).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(s.db.prepare('SELECT status FROM android_assistant_push_jobs').get()?.status).toBe('discarded')
  })

  it('invalidates rejected registrations only when the notification binding is still current', async () => {
    const s = await prepareMorning()
    const device = await bind(s, 'fcm')
    const unchanged = await bind(s, 'fcm')
    await morningMessage(s)
    await s.login(1)
    const entered = deferred<void>(), release = deferred<void>()
    const send = vi.fn<AndroidPushSend>(async () => {
      entered.resolve()
      await release.promise
      return { outcome: 'unregistered' }
    })
    const worker = new AndroidPushWorker(s.db, s.config, { fcm: { authorize: async () => send } })
    const flight = worker.tick()
    await entered.promise
    const replacement = await bind(s, 'jpush', 1, device.installationId, 2)
    release.resolve()
    expect(await flight).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT binding_id FROM android_push_devices WHERE generation=2').get()?.binding_id).toBe(replacement.bindingId)
    expect(s.db.prepare('SELECT binding_id FROM android_push_devices WHERE generation=1').get()?.binding_id).toBeNull()
    expect(send.mock.calls.map(call => call[0])).toEqual([device.registrationToken, unchanged.registrationToken])
  })
})

describe('OpenIM bridge with explicit synthetic management adapter, not live server verification',{timeout:20000},()=>{
  it('publishes an autonomous follow-up on an unassigned team draft and denies it after membership loss', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T08:00:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    expect(session.status).toBe(200)
    const conversationId = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const labId = 'lab_synthetic'
    const projectTitle = 'Synthetic measurement project'
    const project = await s.request('createTeamTaskNode', { kind: 'project', title: projectTitle, parentId: null }, { id: labId })
    expect(project.status).toBe(201)
    const title = 'Synthetic instrument notes'
    const drafted = await s.request('createTeamTaskNode', { kind: 'task', title, parentId: project.value.data.id }, { id: labId })
    expect(drafted.status).toBe(201)
    const draft = drafted.value.data
    expect(draft).toMatchObject({ taskId: null, draft: { memberId: null } })
    const worker = new OpenImWorker(s.db, s.config, s.client)
    // Clear the first-run welcome from the normal transport queue.
    expect(await worker.tick()).toBe(true)
    vi.setSystemTime(new Date('2026-11-11T08:10:00Z'))
    let text = 'For the Synthetic instrument notes, I suggest noting the calibration date.'
    const outreachTimes: unknown[] = []
    const model: ModelCall = async input => {
      const { evidence, timing } = JSON.parse(input.prompt)
      outreachTimes.push(timing.recentGreetingAt)
      const item = evidence.find((evidence: {title?:string}) => evidence.title === title)
      expect(item).toMatchObject({ kind: 'team_task', assignment: 'unassigned', status: 'draft', projectTitle })
      return greetingResult(JSON.stringify({ kind: 'message', evidenceRef: item.ref, anchor: title, text, nextCheckAt: null }))
    }
    expect(await new AssistantProgressWorker(s.db, s.config, Date.now, model).tick()).toBe(true)
    const first = String(s.db.prepare('SELECT message_id FROM assistant_progress_deliveries').get()?.message_id)
    const outbox = (id: string) => s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(id)?.status
    // Token expiry is processed before messages. The next pass publishes the note.
    for (let attempt = 0; attempt < 3 && outbox(first) === 'pending'; attempt++) expect(await worker.tick()).toBe(true)
    expect(outbox(first)).toBe('sent')
    expect(outreachTimes[0]).toBe('2026-11-11T08:00:00.000Z')
    expect(s.sent).toContainEqual(expect.objectContaining({
      groupID: '', recvID: s.identity(s.human('member_A').id), sendID: s.identity(s.agent('member_A').id),
      content: expect.stringContaining(first),
    }))
    expect(s.bridge.chat(s.actor()).projectedMessage(first)).toMatchObject({ conversationId, text, actionIds: [], resources: [] })

    vi.setSystemTime(new Date('2026-11-12T13:00:00Z'))
    await s.login(0)
    const updated = await s.request('editTeamTaskNode', { expectedVersion: draft.version, draft: { goal: 'Confirm the new unit in the table.' } },
      { id: labId, nodeId: draft.id })
    expect(updated.status).toBe(200)
    text = 'For the Synthetic instrument notes, check whether the new unit is reflected in the table.'
    expect(await new AssistantProgressWorker(s.db, s.config, Date.now, model).tick()).toBe(true)
    const stale = String(s.db.prepare('SELECT message_id FROM assistant_progress_deliveries WHERE message_id<>?').get(first)?.message_id)
    expect(outbox(stale)).toBe('pending')
    s.db.prepare("INSERT INTO lab_memberships(lab_id,member_id,status,joined_at) VALUES (?,?,'removed',?)")
      .run(labId, 'member_A', new Date().toISOString())
    for (let attempt = 0; attempt < 3 && outbox(stale) === 'pending'; attempt++) expect(await worker.tick()).toBe(true)
    expect(outbox(stale)).toBe('denied')
    expect(s.db.prepare('SELECT status FROM assistant_progress_receipts WHERE message_id=?').get(stale)).toEqual({ status: 'abandoned' })
    expect(s.sent.some(value => String(value.content).includes(stale))).toBe(false)
    expect(s.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBe(0)
    expect(s.db.prepare('SELECT count(*) n FROM assignments').get()?.n).toBe(0)
    expect(s.db.prepare("SELECT task_id,json_extract(draft,'$.memberId') assigned FROM team_task_nodes WHERE id=?").get(draft.id))
      .toEqual({ task_id: null, assigned: null })
  })
  it('retries a pre-send outage and only exposes a follow-up after its uncertain receipt is confirmed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    const start = Date.parse('2026-11-11T13:00:00Z')
    vi.setSystemTime(start)
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    expect(session.status).toBe(200)
    const id = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const title = 'Synthetic calibration checks'
    expect((await s.request('createPersonalTodo', { title })).status).toBe(201)
    const worker = new OpenImWorker(s.db, s.config, s.client)
    expect(await worker.tick()).toBe(true)
    const review = new AssistantProgressWorker(s.db, s.config, Date.now, async input => {
      const { evidence } = JSON.parse(input.prompt)
      const item = evidence.find((item: { title?: string }) => item.title === title)
      return greetingResult(JSON.stringify({ kind: 'message', text: `The ${title} could use one cross-check.`,
        evidenceRef: item.ref, anchor: title, nextCheckAt: null }))
    })
    expect(await review.tick()).toBe(true)
    const [event] = s.db.prepare('SELECT message_id,event_key,status FROM assistant_progress_receipts').all()
    const messageId = String(event?.message_id)
    expect(event).toMatchObject({ status: 'queued' })
    const status = () => s.db.prepare('SELECT status FROM assistant_progress_receipts WHERE message_id=?').get(messageId)?.status
    const history = async () => (await s.request('chatMessages', null, { id })).value.data

    vi.spyOn(worker.bridge, 'syncConversation').mockRejectedValueOnce(new ImUnavailable('backend_unreachable'))
    expect(await worker.tick()).toBe(true)
    expect(status()).toBe('temporary_failure')
    expect(await history()).not.toContainEqual(expect.objectContaining({ id: messageId }))
    expect(await worker.tick()).toBe(false)

    vi.setSystemTime(start + 61_000)
    s.setFailSend(true)
    expect(await worker.tick()).toBe(true)
    expect(status()).toBe('unknown')
    const sent = s.sent.at(-1)!
    expect(sent.content).toContain(messageId)
    expect(await new OpenImWorker(s.db, s.config, s.client).tick()).toBe(false)
    expect(s.sent.filter(item => item.content.includes(messageId))).toHaveLength(1)
    expect(await history()).not.toContainEqual(expect.objectContaining({ id: messageId }))

    await s.callback('callbackAfterSendSingleMsgCommand', sent)
    expect(status()).toBe('delivered')
    expect(await history()).toContainEqual(expect.objectContaining({ id: messageId }))
  })
  it('records a trusted before-send revocation as abandoned even after the request was fenced', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T13:00:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    expect(session.status).toBe(200)
    const id = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const title = 'Synthetic calibration schedule'
    expect((await s.request('createPersonalTodo', { title })).status).toBe(201)
    const worker = new OpenImWorker(s.db, s.config, s.client)
    expect(await worker.tick()).toBe(true)
    expect(await new AssistantProgressWorker(s.db, s.config, Date.now, async input => {
      const item = JSON.parse(input.prompt).evidence.find((evidence: { title?: string }) => evidence.title === title)
      return greetingResult(JSON.stringify({ kind: 'message', text: `Check the ${title} against the worksheet.`,
        evidenceRef: item.ref, anchor: title, nextCheckAt: null }))
    }).tick()).toBe(true)
    const read = () => s.db.prepare('SELECT message_id,status FROM assistant_progress_receipts').get()
    const messageId = read()?.message_id
    expect(read()).toMatchObject({ status: 'queued' })
    const request = s.client.request.bind(s.client)
    vi.spyOn(s.client, 'request').mockImplementation(async (path, body, operationID) => {
      if (path === '/msg/send_msg') {
        const progress = await s.request('assistantProgressPolicy')
        expect(progress.status).toBe(200)
        const changed = await s.request('saveAssistantProgressPolicy', { enabled: false, intensity: 'balanced', focus: null,
          quietHours: null, timeZone: 'UTC', expectedVersion: progress.value.data.version })
        expect(changed.status, changed.raw).toBe(200)
      }
      return request(path, body, operationID)
    })
    expect(await worker.tick()).toBe(true)
    expect(read()).toMatchObject({ status: 'abandoned' })
    expect((await s.request('chatMessages', null, { id })).value.data).not.toContainEqual(expect.objectContaining({ id: messageId }))
    expect(await worker.tick()).toBe(false)
  })
  it('provisions a visitor-only consultation mapping and sends canonical pointers without importing a friend', async () => {
    const s = await setup(), target = s.agent('member_A')
    expect((await s.request('updateAgentConsultation', { expectedVersion: 0, mode: 'free' }, { id: target.id })).status).toBe(200)
    const direct = await s.request('createDirectConversation', { contactId: target.id }, {}, 1)
    expect(direct.status, direct.raw).toBe(200)
    const id = direct.value.data.id
    const sync = await s.request('imSyncConversation', {}, { id }, 1)
    expect(sync.status, sync.raw).toBe(200)
    const mapping = sync.value.data
    const self = s.identity(s.human('member_B').id, 1), peer = s.identity(target.id, 1)
    expect(mapping).toMatchObject({ transportStatus: 'ready', peerUserID: peer })
    expect(s.calls.filter(call => call.path === '/conversation/set_conversations')).toMatchObject([
      { body: { userIDs: [self], conversation: { conversationID: mapping.imConversationID, userID: peer } } },
    ])
    expect(s.calls.some(call => call.path === '/friend/import_friend')).toBe(false)
    expect((await s.request('createPersonalModel', {
      name: '访客合成模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-visitor-model-key',
    }, {}, 1)).status).toBe(201)
    const sent = await s.request('agentChatMessage', { text: '访客咨询' }, { id }, 1)
    expect(sent.status, sent.raw).toBe(201)
    const model = new ChatWorker(s.db, s.config, async () => ({
      text: '合成咨询回复', failure: null, inputTokens: 20, outputTokens: 8, elapsedMs: 5,
    }))
    expect(await model.tick()).toBe(true)
    const worker = new OpenImWorker(s.db, s.config, s.client)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(s.sent).toMatchObject([
      { sendID: self, recvID: peer, contentType: 110 },
      { sendID: peer, recvID: self, contentType: 110 },
    ])
    expect(String(s.sent[0]!.content)).not.toContain('访客咨询')
    expect(String(s.sent[1]!.content)).not.toContain('合成咨询回复')
    expect(s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(sent.value.data.message.id)).toMatchObject({ status: 'sent' })
    expect((await s.request('imSyncConversation', {}, { id })).status).toBe(404)
  })

  it('welcomes new and existing users once in their own private assistant history, even while IM is unavailable',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    cleanup.push(()=>vi.useRealTimers())
    vi.setSystemTime(new Date('2026-10-31T15:00:00Z'))
    const s=await setup(false)
    const personal=(await s.request('personalConversation',{})).value.data.conversation
    const manual=await s.request('sendChatMessage',{text:'原有聊天内容'},{id:personal.id})
    expect(manual.status,manual.raw).toBe(201)
    const requests=await Promise.all([
      s.request('imSession',{platformID:5},{},0,undefined,{'x-acceptcat-time-zone':'America/Los_Angeles'}),
      s.request('imSession',{platformID:3},{},0,undefined,{'x-acceptcat-time-zone':'Asia/Invalid'}),
      s.request('imSession',{platformID:5},{},1),
    ])
    expect(requests.map(request=>request.value.data.status)).toEqual(['unavailable','unavailable','unavailable'])
    expect(requests[0]!.value.data.coordinator.researchConversationId).toBe(personal.id)
    const state=s.db.prepare('SELECT * FROM assistant_greetings WHERE member_id=?')
    expect(state.get('member_A')).toMatchObject({device_time_zone:'America/Los_Angeles',last_greeting_date:'2026-10-31',next_daily_at:'2026-11-01T17:00:00.000Z'})
    expect(state.get('member_B')).toMatchObject({device_time_zone:null,last_greeting_date:'2026-10-31',next_daily_at:'2026-11-01T01:00:00.000Z'})
    expect(state.get('member_C')).toBeUndefined()
    const {data:messages}=(await s.request('chatMessages',null,{id:personal.id})).value
    expect(messages).toMatchObject([
      {id:manual.value.data.message.id,origin:'human',text:'原有聊天内容',sequence:1},
      {id:state.get('member_A')!.welcome_message_id,origin:'service',senderContactId:s.agent('member_A').id,text:'你好呀，以后咱们一起做研究。',sequence:2,turnId:null},
    ])
    expect((await s.request('chatMessages',null,{id:personal.id},1)).status).toBe(404)
    expect(s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(messages[1].id)?.status).toBe('pending')
    expect(s.db.prepare('SELECT count(*) n FROM chat_turns').get()!.n).toBe(0)
    const settings=await s.request('updatePersonalMemorySettings',{expectedVersion:1,candidateLearning:false,timeZone:'Asia/Tokyo',quietHours:null})
    expect(settings.status,settings.raw).toBe(200)
    expect(state.get('member_A')?.next_daily_at).toBe('2026-11-01T00:00:00.000Z')
    await s.request('imSession',{platformID:5},{},0,undefined,{'x-acceptcat-time-zone':'Europe/Paris'})
    expect(state.get('member_A')).toMatchObject({welcome_message_id:messages[1].id,device_time_zone:'Europe/Paris',next_daily_at:'2026-11-01T00:00:00.000Z'})
  })

  it('sends the daily greeting at local 09:00 through the durable IM outbox with no active login',async()=>{
    vi.useFakeTimers({toFake:['Date']})
    cleanup.push(()=>vi.useRealTimers())
    vi.setSystemTime(new Date('2026-10-31T15:00:00Z'))
    const s=await setup()
    const session=(await s.request('imSession',{platformID:5},{},0,undefined,{'x-acceptcat-time-zone':'America/Los_Angeles'})).value.data
    expect(session.status).toBe('available')
    const id=session.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const imWorker=new OpenImWorker(s.db,s.config,s.client)
    const compose = composeGreeting()
    const offline=new AssistantGreetingWorker(s.db,s.config,compose)
    expect(await imWorker.tick()).toBe(true)
    expect((await s.request('logout',{})).status).toBe(200)
    expect(await imWorker.tick()).toBe(true)
    expect(s.db.prepare('SELECT count(*) n FROM im_token_leases').get()!.n).toBe(0)
    const received=()=>s.db.prepare('SELECT id,document FROM chat_messages WHERE conversation_id=? ORDER BY sequence').all(id)
    vi.setSystemTime(new Date('2026-11-01T16:59:59Z'))
    expect(await offline.tick()).toBe(false)
    vi.setSystemTime(new Date('2026-11-01T17:00:00Z'))
    s.db.exec("CREATE TEMP TRIGGER fail_greeting_schedule BEFORE UPDATE ON assistant_greetings BEGIN SELECT RAISE(ABORT,'synthetic schedule write fault'); END")
    await expect(offline.tick()).rejects.toThrow('synthetic schedule write fault')
    expect(received()).toHaveLength(1)
    expect(compose).not.toHaveBeenCalled()
    expect(s.db.prepare('SELECT count(*) n FROM im_message_outbox').get()!.n).toBe(1)
    s.db.exec('DROP TRIGGER fail_greeting_schedule')
    const reopened=openDatabase(s.config.databasePath)
    cleanup.push(()=>reopened.close())
    expect(await Promise.all([offline.tick(),new AssistantGreetingWorker(reopened,s.config,compose).tick()])).toEqual([true,false])
    expect(compose).toHaveBeenCalledTimes(1)
    const [input, , credential] = compose.mock.calls[0]!
    expect(input).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash', maxTokens: 140 })
    expect(JSON.parse(input.prompt)).toEqual({ dayOfWeek: '星期日', roleStyle: expect.stringContaining('老大~') })
    expect(credential.apiKey).toBe(syntheticModel.apiKey)
    expect(received()).toHaveLength(2)
    const greeting=JSON.parse(String(received()[1]!.document))
    expect(greeting).toMatchObject({origin:'service',senderContactId:s.agent('member_A').id,text:greetingText,turnId:null,sequence:2})
    expect(await imWorker.tick()).toBe(true)
    expect(s.sent).toHaveLength(2)
    expect(s.sent[1]).toMatchObject({sendID:session.coordinator.peerUserID,recvID:session.user.userID,isOnlineOnly:false,sessionType:1})
    expect(JSON.parse(JSON.parse(s.sent[1]!.content).data)).toMatchObject({conversationId:id,messageId:greeting.id,sequence:2})
    expect(s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(greeting.id)?.status).toBe('sent')
    expect(await imWorker.tick()).toBe(false)
    vi.setSystemTime(new Date('2026-11-03T05:00:00Z')) // 21:00 on Nov 2 in Los Angeles.
    expect(await offline.tick()).toBe(true)
    expect(received()).toHaveLength(2)
    expect(s.db.prepare('SELECT next_daily_at FROM assistant_greetings WHERE member_id=?').get('member_A')?.next_daily_at).toBe('2026-11-03T17:00:00.000Z')
  })

  it('applies an account-wide morning message policy and defers past quiet hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup()
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'Europe/Paris' })
    const id = session.value.data.coordinator.researchConversationId
    const messageCount = () => s.db.prepare('SELECT count(*) n FROM chat_messages WHERE conversation_id=?').get(id)!.n
    const next = () => s.db.prepare('SELECT next_daily_at FROM assistant_greetings WHERE member_id=?').get('member_A')!.next_daily_at
    const compose = composeGreeting(anotherGreeting).mockResolvedValueOnce(greetingResult(greetingText))
    const worker = new AssistantGreetingWorker(s.db, s.config, compose)
    expect((await s.request('assistantProactiveSettings')).value).toEqual({ data: { mode: 'contextual', learnFromChat: true, version: 1 } })
    expect((await s.request('updatePersonalMemorySettings', {
      expectedVersion: 1, timeZone: 'UTC', quietHours: { start: '22:00', end: '10:15' }, candidateLearning: false,
    })).status).toBe(200)
    expect(next()).toBe('2026-11-12T10:15:00.000Z')
    vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
    expect(await worker.tick()).toBe(false)
    expect(messageCount()).toBe(1)
    vi.setSystemTime(new Date('2026-11-12T10:15:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(messageCount()).toBe(2)
    const pendingGreeting = String(s.db.prepare('SELECT message_id FROM assistant_proactive_deliveries').get()!.message_id)
    const imWorker = new OpenImWorker(s.db, s.config, s.client)
    expect(() => imWorker.snapshot(pendingGreeting)).not.toThrow()

    await s.login(0)
    await s.login(1)
    const key = randomUUID()
    const off = { mode: 'off', learnFromChat: true, expectedVersion: 1 }
    expect((await s.request('updateAssistantProactiveSettings', off, {}, 0, key)).value).toEqual({ data: { mode: 'off', learnFromChat: true, version: 2 } })
    expect(() => imWorker.snapshot(pendingGreeting)).toThrow('FORBIDDEN')
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'contextual', expectedVersion: 1 })).status).toBe(409)
    await s.request('imSession', { platformID: 3 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'Asia/Tokyo' })
    expect((await s.request('assistantProactiveSettings')).value).toEqual({ data: { mode: 'off', learnFromChat: true, version: 2 } })
    expect((await s.request('assistantProactiveSettings', null, {}, 1)).value).toEqual({ data: { mode: 'contextual', learnFromChat: true, version: 1 } })
    vi.setSystemTime(new Date('2026-11-13T10:15:00Z'))
    expect(await worker.tick()).toBe(false)
    expect(messageCount()).toBe(2)
    await s.login(0)
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'greeting', expectedVersion: 2 })).status).toBe(200)
    expect((await s.request('updateAssistantProactiveSettings', off, {}, 0, key)).value).toEqual({ data: { mode: 'greeting', learnFromChat: true, version: 3 } })
    expect(s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(pendingGreeting)?.status).toBe('denied')
    expect(await worker.tick()).toBe(true)
    expect(messageCount()).toBe(3)
    expect(compose).toHaveBeenCalledTimes(2)
  })

  it('keeps morning-only input private and skips boilerplate, repeated greetings and provider errors', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    const id = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'greeting', expectedVersion: 1 })).status).toBe(200)
    expect((await s.request('sendChatMessage', { text: '私下聊的合成实验名称，供隔离测试。' }, { id })).status).toBe(201)
    const accountWithoutModel = await s.request('imSession', { platformID: 5 }, {}, 1, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    expect(accountWithoutModel.status).toBe(200)
    const compose = composeGreeting(anotherGreeting)
      .mockResolvedValueOnce(greetingResult('早上好。'))
      .mockResolvedValueOnce(greetingResult('早上好！祝你今天研究顺利。手头有什么想法，随时和我聊聊。'))
      .mockResolvedValueOnce(greetingResult(greetingText))
      .mockResolvedValueOnce(greetingResult(greetingText.replace('。', '！')))
      .mockResolvedValueOnce({ ...greetingResult(anotherGreeting), failure: 'MODEL_UNAVAILABLE' })
    const worker = new AssistantGreetingWorker(s.db, s.config, compose)
    const deliveries = () => s.db.prepare(`SELECT d.member_id,json_extract(m.document,'$.text') text FROM assistant_proactive_deliveries d
      JOIN chat_messages m ON m.id=d.message_id ORDER BY m.sequence`).all()
    for (let day = 12; day <= 17; day++) {
      vi.setSystemTime(new Date(`2026-11-${day}T09:00:00Z`))
      expect(await worker.tick()).toBe(true)
      expect(await worker.tick()).toBe(true) // No personal model for the other account.
      expect(await worker.tick()).toBe(false)
      expect(compose).toHaveBeenCalledTimes(day - 11)
      const [input, , credential] = compose.mock.calls[day - 12]!
      expect(Object.keys(JSON.parse(input.prompt)).sort()).toEqual(['dayOfWeek', 'roleStyle'])
      expect(credential.apiKey).toBe(syntheticModel.apiKey)
    }
    expect(deliveries()).toEqual([{ member_id: 'member_A', text: greetingText }, { member_id: 'member_A', text: anotherGreeting }])
  })

  it('honors a confirmed personal form of address in the private morning prompt and discards an outdated draft', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup()
    const utc = { 'x-acceptcat-time-zone': 'UTC' }
    expect((await s.request('imSession', { platformID: 5 }, {}, 0, undefined, utc)).status).toBe(200)
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'greeting', expectedVersion: 1 })).status).toBe(200)
    const preference = { topic: '称呼', content: '请称呼我小白。', scope: 'general' }
    const saved = await s.request('createPersonalMemory', preference)
    expect(saved.status).toBe(201)
    expect((await s.request('createPersonalMemory', { topic: '实验方向', content: 'UNRELATED_PRIVATE_RESEARCH', scope: 'general' })).status).toBe(201)
    expect((await s.request('createPersonalMemory', { ...preference, content: 'FOREIGN_PRIVATE_ADDRESS' }, {}, 1)).status).toBe(201)

    vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
    await s.login(0)
    const draft = deferred<ReturnType<typeof greetingResult>>()
    const compose = vi.fn<ModelCall>(() => draft.promise)
    const flight = new AssistantGreetingWorker(s.db, s.config, compose).tick()
    expect(compose).toHaveBeenCalledOnce()
    const [input] = compose.mock.calls[0]!
    expect(input.system).toContain('称呼以 userAddressPreference')
    expect(input.system).not.toContain('熟悉的同伴')
    expect(JSON.parse(input.prompt)).toMatchObject({ userAddressPreference: preference.content, roleStyle: expect.any(String) })
    expect(input.prompt).not.toContain('UNRELATED_PRIVATE_RESEARCH')
    expect(input.prompt).not.toContain('FOREIGN_PRIVATE_ADDRESS')
    const changed = await s.request('updatePersonalMemory', { ...preference, content: '请称呼我小罗。', expectedVersion: saved.value.data.version }, { id: saved.value.data.id })
    expect(changed.status).toBe(200)
    draft.resolve(greetingResult('小白，早呀，给第一口热茶留点时间。'))
    expect(await flight).toBe(true)
    expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries').all()).toEqual([])

    vi.setSystemTime(new Date('2026-11-13T09:00:00Z'))
    const worker = new AssistantGreetingWorker(s.db, s.config, async input => {
      expect(JSON.parse(input.prompt).userAddressPreference).toBe('请称呼我小罗。')
      return greetingResult('小罗，早呀，给第一口热茶留点时间。')
    })
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries').all()).toHaveLength(1)
  })

  it('does not send an in-flight morning draft after policy changes or buy a second draft on the same day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    expect(session.status).toBe(200)
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
    await s.login(0)
    let finish!: (result: ReturnType<typeof greetingResult>) => void
    const compose = vi.fn<ModelCall>(() => new Promise(resolve => { finish = resolve }))
    const flight = new AssistantGreetingWorker(s.db, s.config, compose).tick()
    expect(compose).toHaveBeenCalledTimes(1)
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'off', expectedVersion: 1 })).status).toBe(200)
    expect((await s.request('updateAssistantProactiveSettings', { mode: 'greeting', expectedVersion: 2 })).status).toBe(200)
    const reopened = openDatabase(s.config.databasePath)
    cleanup.push(() => reopened.close())
    expect(await new AssistantGreetingWorker(reopened, s.config, compose).tick()).toBe(true)
    expect(compose).toHaveBeenCalledTimes(1)
    finish(greetingResult(greetingText))
    expect(await flight).toBe(true)
    expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries').all()).toEqual([])
  })

  it('revisits a weeks-old decision when new evidence arrives, then continues and closes it through the Android HTTP contract', { timeout: 45000 }, async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z')) // Monday
    const s = await setup()
    const desktop = 0, otherOwner = 1, phone = s.accounts.length
    const utc = { 'x-acceptcat-time-zone': 'UTC' }
    const local = await s.request('imSession', { platformID: 3 }, {}, desktop, undefined, utc)
    expect(local.status, local.raw).toBe(200)
    const id = local.value.data.coordinator.researchConversationId
    const subject = '相位对照第二张图'
    const quote = subject + '先别上组会，样本量才 4 例。'
    expect((await s.request('createPersonalModel', syntheticModel)).status).toBe(201)
    const sent = await s.request('agentChatMessage', { text: quote }, { id })
    expect(sent.status, sent.raw).toBe(201)
    const sourceMessageId = sent.value.data.message.id
    const answer = '我也会先撤下来。4 例先留在草稿里，有独立批次再比较趋势。'
    expect(await new ChatWorker(s.db, s.config, async () => greetingResult(answer)).tick()).toBe(true)
    const remember = vi.fn<ModelCall>(async input => {
      expect(input.prompt).toContain(sourceMessageId)
      expect(input.prompt).toContain(quote)
      return greetingResult(JSON.stringify({
        action: 'no_change', relationship: { remember: [{ kind: 'research_decision', subject, quote, messageId: sourceMessageId }] },
      }))
    })
    expect(await new TopicCuratorWorker(s.db, s.config, Date.now, remember).tick()).toBe(true)
    expect(remember).toHaveBeenCalledOnce()
    const decisions = async (actor: number) => {
      const result = await s.request('assistantRelationshipMemories', null, {}, actor)
      expect(result.status, result.raw).toBe(200)
      return routes.assistantRelationshipMemories.response.parse(result.value).data
    }
    const [decision] = await decisions(desktop)
    expect(decision).toMatchObject({ subject, text: quote, status: 'active', source: { conversationId: id, messageId: sourceMessageId } })

    const progress = subject + '有新数据：刚跑完独立验证，样本从 4 增到 24 例，两批趋势同向。'
    const suggestion = subject + '之前因样本少撤下。你说「' + progress + '」这次要不要把两批分开画，看看该不该放回正文？'
    expect((await s.request('createPersonalMemory', { topic: '称呼', content: '请称呼我小白。', scope: 'general' })).status).toBe(201)
    const compose = vi.fn<ModelCall>(async input => {
      expect(JSON.parse(input.prompt)).toMatchObject({
        roleStyle: expect.stringContaining('老大~'),
        userAddressPreference: '请称呼我小白。',
        researchDecision: { subject, quote },
        evidence: { quote: progress },
      })
      return greetingResult(suggestion)
    })
    const worker = new AssistantGreetingWorker(s.db, s.config, compose)
    const deliveries = () => s.db.prepare('SELECT * FROM assistant_proactive_deliveries WHERE context_key IS NOT NULL ORDER BY recorded_at').all()
    vi.setSystemTime(new Date('2026-11-16T14:15:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(compose).not.toHaveBeenCalled()
    expect(deliveries()).toEqual([])

    vi.setSystemTime(new Date('2026-11-23T10:00:00Z'))
    await s.login(desktop)
    expect((await decisions(desktop))[0]).toEqual(decision)
    const update = await s.request('sendChatMessage', { text: progress }, { id })
    expect(update.status, update.raw).toBe(201)
    const progressMessageId = update.value.data.message.id
    expect(progressMessageId).toEqual(expect.any(String))

    vi.setSystemTime(new Date('2026-11-23T14:15:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(compose).toHaveBeenCalledOnce()
    const [delivered, ...extra] = deliveries()
    expect(extra).toEqual([])
    expect(delivered).toMatchObject({ member_id: 'member_A', source_message_id: sourceMessageId, context_key: expect.stringMatching(/^research-decision:/) })
    expect(await worker.tick()).toBe(false)
    const messageId = String(delivered!.message_id)

    await s.login(desktop, phone)
    expect(s.clients[phone]!.cookie).not.toBe(s.clients[desktop]!.cookie)
    const mobile = await s.request('chatConversations', null, {}, phone)
    expect(mobile.status, mobile.raw).toBe(200)
    expect(mobile.value.data[0]).toMatchObject({ id, kind: 'personal', ownerMemberId: 'member_A' })
    const detail = await s.request('chatMessageDetails', null, { id, messageId }, phone)
    expect(detail.status, detail.raw).toBe(200)
    expect(detail.value.data).toMatchObject({
      message: { id: messageId, origin: 'service', conversationId: id, text: suggestion, turnId: null },
      replyTo: { messageId: progressMessageId },
    })
    expect((await s.request('chatMessages', null, { id }, phone)).value.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sourceMessageId }), expect.objectContaining({ id: messageId }),
    ]))
    const im = new OpenImWorker(s.db, s.config, s.client)
    const outboxStatus = () => s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(messageId)?.status
    for (let tick = 0; tick < 8 && outboxStatus() !== 'sent'; tick++) expect(await im.tick()).toBe(true)
    expect(outboxStatus()).toBe('sent')
    expect(s.sent.filter(message => JSON.parse(JSON.parse(message.content).data).messageId === messageId)).toMatchObject([
      { recvID: local.value.data.user.userID },
    ])

    // Fill the recent-message window with unrelated owner chat. The old decision must be recalled from its own source record.
    for (let index = 0; index < 80; index++) {
      const message = await s.request('sendChatMessage', { text: '随手记的合成日常 ' + index }, { id }, phone)
      expect(message.status, message.raw).toBe(201)
    }
    const follow = await s.request('agentChatMessage', { text: subject + '现在适合放回去吗？', continuous: true }, { id }, phone)
    expect(follow.status, follow.raw).toBe(201)
    vi.setSystemTime(new Date('2026-11-23T14:15:02Z'))
    const recall = vi.fn<ModelCall>(async input => {
      const { messages, messageColumns, relationshipMemories } = JSON.parse(input.prompt)
      expect(messages.length).toBeGreaterThan(0)
      expect(messages.map((row: unknown[]) => row[messageColumns.indexOf('id')])).not.toContain(sourceMessageId)
      expect(relationshipMemories).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'research_decision', subject, text: quote, status: 'active', sourceMessageId }),
      ]))
      return greetingResult('是时候重看这张图了。我会先按同一坐标分批绘图，确认两批同向后再决定是否放回正文。')
    })
    expect(await new ChatWorker(s.db, s.config, recall).tick()).toBe(true)
    expect(recall).toHaveBeenCalledOnce()
    const followed = await s.request('chatTurn', null, { id: follow.value.data.turn.id }, desktop)
    expect(followed.value.data.status).toBe('succeeded')

    await s.login(otherOwner)
    expect((await s.request('chatMessageDetails', null, { id, messageId }, otherOwner)).status).toBe(404)
    expect(await decisions(otherOwner)).toEqual([])
    expect((await s.request('updateAssistantRelationshipMemory', { operation: 'resolve', expectedVersion: decision!.version }, { id: decision!.id }, otherOwner)).status).toBe(404)
    expect((await s.request('createPersonalModel', syntheticModel, {}, otherOwner)).status).toBe(201)
    const another = await s.request('personalConversation', {}, {}, otherOwner)
    const otherId = another.value.data.conversation.id
    expect(otherId).not.toBe(id)
    const other = await s.request('agentChatMessage', { text: '刚才那个方案怎么接着做？' }, { id: otherId }, otherOwner)
    expect(other.status, other.raw).toBe(201)
    const isolated = vi.fn<ModelCall>(async input => {
      for (const restricted of [subject, sourceMessageId, progressMessageId, messageId]) expect(input.prompt).not.toContain(restricted)
      return greetingResult('你说的是哪个方案？')
    })
    expect(await new ChatWorker(s.db, s.config, isolated).tick()).toBe(true)
    expect(isolated).toHaveBeenCalledOnce()
    expect((await s.request('chatTurn', null, { id: other.value.data.turn.id }, otherOwner)).value.data.status).toBe('succeeded')

    const completed = await s.request('agentChatMessage', { text: subject + '这件事已经处理完了，不用再跟进。', continuous: true }, { id }, phone)
    expect(completed.status, completed.raw).toBe(201)
    vi.setSystemTime(new Date('2026-11-23T14:15:04Z'))
    expect(await new ChatWorker(s.db, s.config, async () => greetingResult('好，这件事收尾了。')).tick()).toBe(true)
    expect(await decisions(desktop)).toEqual([expect.objectContaining({ id: decision!.id, status: 'resolved' })])

    vi.setSystemTime(new Date('2026-11-24T10:00:00Z'))
    await s.login(desktop)
    expect((await s.request('sendChatMessage', { text: subject + '有新结果：第三批实测 30 例，趋势仍同向。' }, { id })).status).toBe(201)
    vi.setSystemTime(new Date('2026-11-24T14:15:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(compose).toHaveBeenCalledOnce()
    expect(deliveries()).toEqual([delivered])
  })

  it.each([
    { window: 'next morning', sourceAt: '2026-11-11T21:15:00Z', deliveryAt: '2026-11-12T09:00:00Z' },
    { window: 'same afternoon', sourceAt: '2026-11-12T12:15:00Z', deliveryAt: '2026-11-12T14:15:00Z' },
  ])('shares a concrete idea from the ordinary curator the $window', async ({ window, sourceAt, deliveryAt }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup(true, true)
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    const id = session.value.data.coordinator.researchConversationId
    const compose = composeGreeting()
    const worker = new AssistantGreetingWorker(s.db, s.config, compose)
    if (window === 'same afternoon') {
      vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
      expect(await worker.tick()).toBe(true)
    }
    const subject = '双条件对照图'
    const quote = `明天组会要解释${subject}，放在同一页怕听众分不清对照组。`
    const suggestion = `${subject}可以按同一纵轴做成并排两栏，把对照组和实验组的标签各放在栏标题里。`
    vi.setSystemTime(new Date(sourceAt))
    await s.login(0)
    await s.login(1)
    const registrationToken = `synthetic:${randomUUID()}`
    const binding = await s.request('bindAndroidPushDevice', { installationId: randomUUID(), generation: 1, registrationToken })
    expect(binding.status, binding.raw).toBe(200)
    expect((await s.request('createPersonalModel', {
      name: '合成模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-outreach-model-key',
    })).status).toBe(201)
    const source = await s.request('agentChatMessage', { text: quote }, { id })
    expect(source.status, source.raw).toBe(201)
    const sourceId = source.value.data.message.id
    const answer = { failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }
    expect(await new ChatWorker(s.db, s.config, async () => ({ ...answer, text: '可以先想想两组要共用的标注。' })).tick()).toBe(true)
    const curate = vi.fn(async input => {
      expect(JSON.parse(input.prompt).outreach).toMatchObject({ sourceMessageIds: [sourceId], personality: expect.any(String) })
      expect(input.system).toContain('一个可直接分享的想法')
      return { ...answer, text: JSON.stringify({
        action: 'no_change', outreach: { purpose: 'share', messageId: sourceId, quote, detail: subject, text: suggestion },
      }) }
    })
    expect(await new TopicCuratorWorker(s.db, s.config, Date.now, curate).tick()).toBe(true)
    expect(curate).toHaveBeenCalledTimes(1)
    expect(s.db.prepare('SELECT detail,text FROM assistant_outreach_drafts').get()).toEqual({ detail: subject, text: suggestion })

    if (window === 'same afternoon') {
      vi.setSystemTime(new Date('2026-11-12T14:00:00Z'))
      expect(await worker.tick()).toBe(true)
      expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries WHERE context_key IS NOT NULL').all()).toEqual([])
      expect(s.db.prepare('SELECT next_daily_at FROM assistant_greetings WHERE member_id=?').get('member_A')!.next_daily_at).toBe('2026-11-12T14:15:00.000Z')
    }
    vi.setSystemTime(new Date(deliveryAt))
    s.db.exec("CREATE TEMP TRIGGER fail_push_queue BEFORE INSERT ON android_assistant_push_jobs BEGIN SELECT RAISE(ABORT,'synthetic push queue fault'); END")
    await expect(worker.tick()).rejects.toThrow('synthetic push queue fault')
    s.db.exec('DROP TRIGGER fail_push_queue')
    expect(s.db.prepare('SELECT count(*) n FROM assistant_proactive_deliveries').get()?.n).toBe(0)
    expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.text')=?").get(suggestion)?.n).toBe(0)
    const reopened = openDatabase(s.config.databasePath)
    cleanup.push(() => reopened.close())
    expect(await Promise.all([worker.tick(), new AssistantGreetingWorker(reopened, s.config).tick()])).toEqual([true, false])
    expect(compose).not.toHaveBeenCalled()
    const contextual = () => s.db.prepare('SELECT * FROM assistant_proactive_deliveries WHERE context_key IS NOT NULL').all()
    const logged = contextual()
    expect(logged).toMatchObject([{ member_id: 'member_A', local_date: '2026-11-12', source_message_id: sourceId }])
    const messageId = String(logged[0]!.message_id)
    const detail = await s.request('chatMessageDetails', null, { id, messageId })
    expect(detail.value.data).toMatchObject({
      message: { origin: 'service', senderContactId: s.agent('member_A').id, text: suggestion, turnId: null },
      replyTo: { messageId: sourceId },
    })
    expect((await s.request('chatMessageDetails', null, { id, messageId }, 1)).status).toBe(404)
    expect(s.db.prepare('SELECT count(*) n FROM chat_turns').get()!.n).toBe(1)
    const notify = vi.fn<AndroidPushSend>().mockResolvedValue({ outcome: 'accepted' })
    const push = new AndroidPushWorker(s.db, s.config, { fcm: { authorize: async () => notify } })
    expect(await push.tick()).toBe(true)
    expect(notify.mock.calls).toEqual([[registrationToken, {
      type: 'deepchat.assistant.push.v1', conversationId: id, messageId, bindingId: binding.value.data.bindingId,
    }, 7200]])
    const imWorker = new OpenImWorker(s.db, s.config, s.client)
    expect(() => imWorker.snapshot(messageId)).not.toThrow()
    const status = () => s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(messageId)?.status
    for (let tick = 0; tick < 8 && status() !== 'sent'; tick++) expect(await imWorker.tick()).toBe(true)
    expect(status()).toBe('sent')
    expect(s.sent.some(message => JSON.parse(JSON.parse(message.content).data).messageId === messageId)).toBe(true)

    vi.setSystemTime(new Date('2026-11-13T09:00:00Z'))
    expect(await worker.tick()).toBe(true)
    vi.setSystemTime(new Date('2026-11-13T14:15:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(contextual()).toEqual(logged)
    s.db.prepare('INSERT INTO chat_message_retractions VALUES (?,?,?)').run(sourceId, 'member_A', new Date().toISOString())
    expect(() => imWorker.snapshot(messageId)).toThrow('FORBIDDEN')
  })

  it.each(['new message', 'forget', 'model abstains'])('stays silent that afternoon when %s', async change => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T17:30:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    const id = session.value.data.coordinator.researchConversationId
    expect((await s.request('createPersonalModel', {
      name: '合成模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-outreach-model-key',
    })).status).toBe(201)
    const subject = '组会用的对照图'
    const quote = `我的${subject}还没改好，想等组会上讲明白差异。`
    const suggested = `${subject}要不要先用一句话说明哪条曲线是基准？`
    const source = await s.request('agentChatMessage', { text: quote }, { id })
    expect(source.status, source.raw).toBe(201)
    const messageId = source.value.data.message.id
    const answer = { failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }
    expect(await new ChatWorker(s.db, s.config, async () => ({ ...answer, text: '看图前可以先交代怎么读图。' })).tick()).toBe(true)
    expect(await new TopicCuratorWorker(s.db, s.config, Date.now, async () => ({
      ...answer, text: JSON.stringify({
        action: 'no_change',
        relationship: { remember: [{ kind: 'open_thread', messageId, subject, quote }] },
        ...(change !== 'model abstains' ? { outreach: { purpose: 'ask', messageId, quote, detail: subject, text: suggested } } : {}),
      }),
    })).tick()).toBe(true)
    expect(s.db.prepare('SELECT text FROM assistant_outreach_drafts').get()?.text).toBe(change === 'model abstains' ? undefined : suggested)
    vi.setSystemTime(new Date('2026-11-11T20:00:00Z'))
    if (change === 'forget') {
      const memory = (await s.request('assistantRelationshipMemories')).value.data[0]
      expect((await s.request('updateAssistantRelationshipMemory', { operation: 'forget', expectedVersion: memory.version }, { id: memory.id })).status).toBe(200)
      expect(s.db.prepare('SELECT text FROM assistant_outreach_drafts').get()).toBeUndefined()
    } else if (change === 'new message') {
      expect((await s.request('sendChatMessage', { text: '组会取消了，组会用的对照图也不需要了。' }, { id })).status).toBe(201)
    }
    vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
    const worker = new AssistantGreetingWorker(s.db, s.config, composeGreeting())
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries').all()).toMatchObject([{ context_key: null }])
    vi.setSystemTime(new Date('2026-11-12T14:00:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT * FROM assistant_proactive_deliveries').all()).toMatchObject([{ context_key: null }])
  })

  it('leaves a matched explicit reminder to its worker even when the curator offers to help', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanup.push(() => vi.useRealTimers())
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    const s = await setup()
    const session = await s.request('imSession', { platformID: 5 }, {}, 0, undefined, { 'x-acceptcat-time-zone': 'UTC' })
    const id = session.value.data.coordinator.researchConversationId
    vi.setSystemTime(new Date('2026-11-12T10:00:00Z'))
    await s.login(0)
    const subject = '合成实验质控表'
    const quote = `「${subject}」还没做完，批次信息有点多，不确定要怎么分组。`
    expect((await s.request('createPersonalModel', {
      name: '合成模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-outreach-model-key',
    })).status).toBe(201)
    const source = await s.request('agentChatMessage', { text: quote }, { id })
    expect(source.status, source.raw).toBe(201)
    const answer = { failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }
    expect(await new ChatWorker(s.db, s.config, async () => ({ ...answer, text: '先想一下复核人最关心什么。' })).tick()).toBe(true)
    expect(await new TopicCuratorWorker(s.db, s.config, Date.now, async () => ({
      ...answer, text: JSON.stringify({
        action: 'no_change', outreach: { purpose: 'help', messageId: source.value.data.message.id, quote, detail: subject,
          text: `有空的话，我可以先帮你给${subject}列三个要核对的栏位。` },
      }),
    })).tick()).toBe(true)
    expect(s.db.prepare('SELECT detail FROM assistant_outreach_drafts').get()?.detail).toBe(subject)
    const dueAt = '2026-11-12T14:10:00.000Z'
    expect((await s.request('createPersonalFollowup', { title: `整理${subject}`, body: '核对批次', dueAt, timeZone: 'UTC' })).status).toBe(201)
    const worker = new AssistantGreetingWorker(s.db, s.config)
    vi.setSystemTime(new Date('2026-11-12T14:00:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT count(*) n FROM assistant_proactive_deliveries WHERE context_key IS NOT NULL').get()!.n).toBe(0)
    vi.setSystemTime(new Date(dueAt))
    const reminders = new PersonalFollowupWorker(s.db, s.config)
    expect(await reminders.tick()).toBe(true)
    expect(await reminders.tick()).toBe(false)
    expect(s.db.prepare('SELECT count(*) n FROM personal_followup_runs').get()!.n).toBe(1)

    vi.setSystemTime(new Date('2026-11-13T14:00:00Z'))
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT count(*) n FROM assistant_proactive_deliveries WHERE context_key IS NOT NULL').get()!.n).toBe(0)
  })

  it('reconciles native withdrawals after and before send callbacks without trusting another actor',async()=>{
    const s=await setup(),session=(await s.request('imSession',{platformID:5})).value.data
    await s.request('imSession',{platformID:5},{},1)
    const operator={userID:session.user.userID,platform:'Web'},conversationID=session.coordinator.imConversationID,id=session.coordinator.researchConversationId
    const send={sendID:operator.userID,recvID:session.coordinator.peerUserID,senderPlatformID:5,msgFrom:100,contentType:101,content:JSON.stringify({content:'撤回的普通 IM 消息'}),clientMsgID:'native-revoke-1'}
    const revoke={userID:operator.userID,sendID:operator.userID,conversationID,seq:12,clientMsgID:send.clientMsgID}
    await s.callback('callbackAfterSendSingleMsgCommand',send)
    const message=JSON.parse(String(s.db.prepare("SELECT document FROM chat_messages WHERE json_extract(document,'$.origin')='human'").get()!.document))
    for(const [body,op] of [[revoke,{userID:s.identity(s.human('member_B').id),platform:'Web'}],[{...revoke,conversationID:'unknown'},operator],[{...revoke,sendID:session.coordinator.peerUserID},operator]] as const)await s.callback('callbackBeforeAfterMsgCommand',body,undefined,op)
    expect(s.db.prepare('SELECT count(*) n FROM chat_message_retractions').get()!.n).toBe(0)
    for(let i=0;i<2;i++)expect((await s.callback('callbackBeforeAfterMsgCommand',revoke,undefined,operator)).value).toEqual({errCode:0,errMsg:''})
    const detail=await s.request('chatMessageDetails',null,{id,messageId:message.id})
    expect(detail.status,detail.raw).toBe(200);expect(detail.value.data.withdrawn).toBe(true)
    expect(s.db.prepare('SELECT count(*) n FROM chat_message_retractions').get()!.n).toBe(1)
    // Delivery order is independent: a successful revoke may beat asynchronous mirroring.
    await s.callback('callbackBeforeAfterMsgCommand',{...revoke,clientMsgID:'native-revoke-2',seq:13},undefined,operator)
    await s.callback('callbackAfterSendSingleMsgCommand',{...send,clientMsgID:'native-revoke-2'})
    expect(s.db.prepare('SELECT count(*) n FROM chat_message_retractions').get()!.n).toBe(2)
    await s.callback('callbackAfterSendSingleMsgCommand',{...send,clientMsgID:'native-revoke-2'})
    expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='human'").get()!.n).toBe(2)
    // An upstream-only callback without the trusted original ID cannot retract by sequence.
    await s.callback('callbackAfterSendSingleMsgCommand',{...send,clientMsgID:'native-keep'})
    await s.callback('callbackBeforeAfterMsgCommand',{...revoke,clientMsgID:undefined},undefined,operator)
    expect(s.db.prepare('SELECT count(*) n FROM chat_message_retractions').get()!.n).toBe(2)
  })
  it('binds the staged Markdown upload to authenticated OpenIM retractions, including a withdrawal racing the API',async()=>{
    const s=await setup(),session=(await s.request('imSession',{platformID:5})).value.data
    const other=(await s.request('imSession',{platformID:5},{},1)).value.data
    const operator={userID:session.user.userID,platform:'Web'},id=session.coordinator.researchConversationId
    const clientMsgID='synthetic-staged-markdown',draft=Buffer.from('# Synthetic study\r\n这份原件保留换行。\r\n')
    const sha256=createHash('sha256').update(draft).digest('hex')
    const payload={filename:'合成研究.md',mediaType:'text/markdown',contentBase64:draft.toString('base64')}
    const upload=(nativeId:string,purpose='send-')=>s.request('agentFileMessage',payload,{id},0,
      `agent-file-${purpose}sdk-${createHash('sha256').update(nativeId).digest('hex')}`)
    const native={sendID:operator.userID,recvID:session.coordinator.peerUserID,senderPlatformID:5,msgFrom:100,contentType:105,
      content:JSON.stringify({fileName:payload.filename,fileSize:draft.length}),clientMsgID,seq:12}
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',native)).value.nextCode).toBe(0)
    expect((await s.callback('callbackAfterSendSingleMsgCommand',native)).value.errCode).toBe(0)
    const attached=await upload(clientMsgID)
    expect(attached.status,attached.raw).toBe(201)
    expect((await upload(clientMsgID)).value.data.message.id).toBe(attached.value.data.message.id)
    const selected=await s.request('agentChatMessage',{text:'我想在工作台做一个文档修改查看的任务，帮我创立一个'},{id})
    expect(selected.value.data.turn.assistantReceipt).toMatchObject({kind:'work_task',status:'ready'})
    const taskId=selected.value.data.turn.assistantReceipt.taskId,messageId=attached.value.data.message.id
    expect((await s.request('assistantWorkbenchChatSource',null,{id:taskId,messageId})).value.data).toMatchObject({filename:payload.filename,sha256})
    const revoke={userID:operator.userID,sendID:operator.userID,conversationID:session.coordinator.imConversationID,seq:12,clientMsgID}
    await s.callback('callbackBeforeAfterMsgCommand',revoke,undefined,{userID:other.user.userID,platform:'Web'})
    expect((await s.request('assistantWorkbenchChatSource',null,{id:taskId,messageId})).status).toBe(200)
    await s.callback('callbackBeforeAfterMsgCommand',revoke,undefined,operator)
    expect((await s.request('assistantWorkbenchChatSource',null,{id:taskId,messageId})).status).toBe(404)
    expect((await s.request('chatMessageDetails',null,{id,messageId})).value.data.withdrawn).toBe(true)
    expect((await upload(clientMsgID)).status).toBe(403)
    const racingId='synthetic-staged-racing-markdown'
    await s.callback('callbackBeforeAfterMsgCommand',{...revoke,clientMsgID:racingId},undefined,operator)
    expect((await upload(racingId)).status).toBe(403)
    expect((await upload(racingId,'')).status).toBe(403)
  })
  it('requires sessions/CSRF and returns honest unavailable without credentials',async()=>{
    const s=await setup(false),response=await s.request('imSession',{platformID:5})
    expect(response.value.data).toMatchObject({status:'unavailable',reason:'not_configured',user:null,configuration:null})
    expect(s.calls).toEqual([])
    expect((await s.app.inject({method:'POST',url:routes.imSession.path,headers:{origin:s.config.origin,cookie:s.clients[0]!.cookie},payload:{platformID:5}})).statusCode).toBe(403)
    expect((await s.app.inject({url:routes.imContacts.path})).statusCode).toBe(401)
    expect((await s.callback('callbackBeforeUserRegisterCommand',{users:[]},'0'.repeat(64))).status).toBe(403)
  })
  it('provisions only own human token and coordinator, persists mapping, and fences revoked sessions',async()=>{
    const s=await setup(),session=await s.request('imSession',{platformID:5});expect(session.status,session.raw).toBe(200)
    const data=session.value.data;expect(data.status).toBe('available');expect(data.coordinator).toMatchObject({kind:'personal',pinned:true,transportStatus:'ready'})
    expect(data.user.userID).toBe(s.identity(s.human('member_A').id));expect(s.calls.filter(c=>c.path==='/auth/get_user_token').map(c=>c.body.userID)).toEqual([data.user.userID])
    expect(s.calls.filter(c=>c.path==='/auth/force_logout')).toHaveLength(1)
    const message={sendID:data.user.userID,recvID:data.coordinator.peerUserID,senderPlatformID:5,msgFrom:100,contentType:101,content:JSON.stringify({content:'普通问题不调用模型'}),clientMsgID:'ordinary_1',serverMsgID:'server_1'}
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',message)).value.nextCode).toBe(0)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',message,undefined,{userID:'',platform:''})).value.nextCode).toBe(1)
    expect((await s.callback('callbackBeforeMsgModifyCommand',message)).value.nextCode).toBe(0)
    expect((await s.callback('callbackAfterSendSingleMsgCommand',message)).status).toBe(200)
    await s.callback('callbackAfterSendSingleMsgCommand',message)
    expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='human'").get()!.n).toBe(1);expect(s.db.prepare('SELECT count(*) n FROM chat_turns').get()!.n).toBe(0)
    expect((await s.callback('callbackAfterSendSingleMsgCommand',{...message,content:'{"content":"different"}'})).status).toBe(409)
    await s.callback('callbackAfterSendSingleMsgCommand',{...message,clientMsgID:'ordinary_at_1',contentType:106,content:'{"text":"@助理 普通提及","atUserList":[]}'});expect(s.db.prepare('SELECT count(*) n FROM chat_turns').get()!.n).toBe(0)
    for(const type of [102,103,105])await s.callback('callbackAfterSendSingleMsgCommand',{...message,clientMsgID:`media_${type}`,contentType:type,content:'{}'})
    expect(s.db.prepare('SELECT count(*) n FROM artifacts').get()!.n).toBe(0);expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='human'").get()!.n).toBe(2)
    const reopened=openDatabase(s.config.databasePath);expect(reopened.prepare('SELECT count(*) n FROM im_conversations').get()!.n).toBe(1);reopened.close()
    expect((await s.request('logout',{})).status).toBe(200)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',message)).value).toMatchObject({nextCode:1,errCode:1002})
    await new OpenImWorker(s.db,s.config,s.client).tick();expect(s.db.prepare('SELECT count(*) n FROM im_token_leases').get()!.n).toBe(0)
  })
  it('requires accepted relationships and blocks revoked contacts, expired leases and disabled accounts',async()=>{
    const s=await setup();await s.request('imSession',{platformID:5});await s.request('imSession',{platformID:3},{},1)
    const msg={sendID:s.identity(s.human('member_A').id),recvID:s.identity(s.human('member_B').id),senderPlatformID:5,msgFrom:100,contentType:101,content:'{"content":"hello"}'}
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg)).value.nextCode).toBe(1)
    await s.connect(s.human('member_B').id)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg)).value.nextCode).toBe(0)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg,undefined,{userID:msg.recvID,platform:'Windows'})).value.nextCode).toBe(1)
    await s.request('imSync',{})
    expect(s.friends.get(msg.sendID)).toContain(msg.recvID)
    const relationship=(await s.request('chatContact',null,{id:s.human('member_B').id})).value.data.relationship
    expect((await s.request('revokeContact',{expectedVersion:relationship.version},{id:s.human('member_B').id})).status).toBe(200)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg)).value.nextCode).toBe(1)
    await s.request('imSync',{});expect(s.friends.get(msg.sendID)).not.toContain(msg.recvID)
    await s.connect(s.human('member_B').id)
    s.db.prepare("UPDATE im_token_leases SET expires_at='2000-01-01T00:00:00Z' WHERE member_id='member_A'").run()
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg)).value.nextCode).toBe(1)
    await s.request('imSession',{platformID:5});s.db.prepare("UPDATE auth_accounts SET disabled=1 WHERE member_id='member_A'").run()
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',msg)).value.nextCode).toBe(1)
  })
  it('reads actual friends before importing across sessions, sync and worker sends, and heals missing remote relationships',async()=>{
    const s=await setup();await s.connect(s.human('member_B').id)
    const direct=(await s.request('createDirectConversation',{contactId:s.human('member_B').id})).value.data
    expect((await s.request('imSession',{platformID:5})).value.data.status).toBe('available')
    expect((await s.request('imSync',{})).value.data.status).toBe('available')
    const imports=()=>s.calls.filter(c=>c.path==='/friend/import_friend'),count=imports().length
    expect(count).toBeGreaterThan(0)
    const personal=(await s.request('personalConversation',{})).value.data.conversation
    for(let i=0;i<2;i++){
      expect((await s.request('imSession',{platformID:5})).value.data.status).toBe('available')
      expect((await s.request('imSyncConversation',{}, {id:direct.id})).value.data.transportStatus).toBe('ready')
      expect((await s.request('imSync',{})).value.data.status).toBe('available')
    }
    await s.request('sendChatMessage',{text:'科研记录并不重复添加好友',intent:'chat',agentContactId:null,budget:null,context:[]},{id:personal.id})
    const worker=new OpenImWorker(s.db,s.config,s.client)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(imports()).toHaveLength(count)
    const self=s.identity(s.human('member_A').id),coordinator=s.identity(s.agent('member_A').id)
    s.friends.set(self,s.friends.get(self)!.filter(id=>id!==coordinator))
    expect((await s.request('imSession',{platformID:5})).value.data.status).toBe('available')
    expect(imports()).toHaveLength(count+1);expect(imports().at(-1)!.body.friendUserIDs).toEqual([coordinator])
    s.friends.get(self)!.push('unauthorized_remote_friend')
    expect((await s.request('imSync',{})).value.data.status).toBe('available')
    expect(s.friends.get(self)).not.toContain('unauthorized_remote_friend');expect(imports()).toHaveLength(count+1)
  })
  it('rechecks contact authority after an asynchronous friend-list read and fails closed on incomplete lists',async()=>{
    const s=await setup();await s.connect(s.human('member_B').id)
    const relationship=(await s.request('chatContact',null,{id:s.human('member_B').id})).value.data.relationship
    s.setOnFriendList(async()=>{s.setOnFriendList(null);expect((await s.request('revokeContact',{expectedVersion:relationship.version},{id:s.human('member_B').id})).status).toBe(200)})
    expect((await s.request('imSync',{})).status).toBe(403)
    expect(s.calls.filter(c=>c.path==='/friend/import_friend')).toEqual([])
    for(const result of [{friendsInfo:[],total:1001},{friendsInfo:[{friendUser:{}}],total:1},{friendsInfo:null,total:1},{friendsInfo:[]},{friendsInfo:[{friendUser:{userID:s.identity(s.human('member_B').id)}}]}]){
      s.setFriendListResult(result)
      expect((await s.request('imSession',{platformID:5})).value.data).toMatchObject({status:'unavailable',reason:'provisioning_failed',user:null})
    }
    expect(s.calls.filter(c=>c.path==='/friend/import_friend')).toEqual([])
    expect(s.calls.filter(c=>c.path==='/auth/get_user_token')).toEqual([])
  })
  it('creates and invites without AI, with authorized idempotent replay and direct joined membership',async()=>{
    const s=await setup(false),body={title:'真实讨论群',contactIds:[s.human('member_B').id],sharedContext:context,plan:null},key=randomUUID()
    const created=await s.request('imCreateGroup',body,{},0,key);expect(created.status,created.raw).toBe(200)
    let group=created.value.data as Conversation;expect(group.taskIds).toEqual([]);expect(s.db.prepare('SELECT count(*) n FROM tasks').get()!.n).toBe(0)
    expect((await s.request('imCreateGroup',body,{},0,key)).value.data.id).toBe(group.id)
    expect((await s.request('imCreateGroup',{...body,title:'changed'}, {},0,key)).status).toBe(409)
    // Selecting an Agent joins only that Agent; its owner stays outside the group.
    expect((await s.request('chatConversation',null,{id:group.id},2)).status).toBe(404)
    group=(await s.request('chatConversation',null,{id:group.id})).value.data
    expect(group.members.every(member=>member.status==='joined')).toBe(true)
    expect((await s.request('chatInvitations',null,{},1)).value.data).toEqual([])
    expect((await s.request('imConversations',null,{},2)).value.data.conversations).toEqual([])
    expect((await s.request('imInviteContact',{contactId:s.human('member_C').id,expectedConversationVersion:group.version+1},{id:group.id})).status).toBe(409)
    group=(await s.request('chatConversation',null,{id:group.id})).value.data
    const memberView=(await s.request('chatConversation',null,{id:group.id},1)).value.data as Conversation
    expect(memberView.allowedActions).toContain('invite')
    expect(memberView.allowedActions).not.toContain('manage')
    const inviteKey=randomUUID(),command={contactId:s.human('member_C').id,expectedConversationVersion:group.version}
    expect((await s.request('imInviteContact',command,{id:group.id},1,inviteKey)).status).toBe(200)
    expect((await s.request('imInviteContact',command,{id:group.id},1,inviteKey)).status).toBe(200)
    expect(s.db.prepare('SELECT count(*) n FROM chat_invitations WHERE conversation_id=?').get(group.id)!.n).toBe(0)
  })
  it('lets joined humans invite colleagues but rejects private agents, with member-scoped replay',async()=>{
    const s=await setup();let group=(await s.request('imCreateGroup',{title:'单群助理',contactIds:[s.human('member_B').id],sharedContext:context,plan:null})).value.data as Conversation
    expect((await s.request('imInviteContact',{contactId:s.agent('member_B').id,expectedConversationVersion:group.version},{id:group.id},1)).value.error.code).toBe('GROUP_AGENT_NOT_ALLOWED')
    const key=randomUUID(),command={contactId:s.human('member_C').id,expectedConversationVersion:group.version}
    const added=await s.request('imInviteContact',command,{id:group.id},1,key);expect(added.status,added.raw).toBe(200);group=added.value.data
    expect((await s.request('imInviteContact',command,{id:group.id},1,key)).value.data.version).toBe(group.version)
    const mapped=(await s.request('imSyncConversation',{}, {id:group.id},1)).value.data;expect(mapped.transportStatus).toBe('ready')
    expect(s.groups.get(mapped.groupID)!.some(m=>m.userID===s.identity(`group_assistant_${group.id}`,1))).toBe(true)
    const member=group.members.find(m=>m.contactId===s.human('member_B').id)!
    expect((await s.request('revokeChatMember',{expectedVersion:member.version,expectedConversationVersion:group.version,reason:'明确退群'},{id:group.id,contactId:member.contactId})).status).toBe(200)
    expect((await s.request('imInviteContact',command,{id:group.id},1,key)).status).toBe(404)
  })
  it('uses admin-only IM owner, reconciles joined recipients and rejects native role/registration bypasses',async()=>{
    const s=await setup();await s.request('imSession',{platformID:5});await s.request('imSession',{platformID:5},{},1)
    const created=await s.request('imCreateGroup',{title:'权限群',contactIds:[s.human('member_B').id],sharedContext:context,plan:null});expect(created.status,created.raw).toBe(200)
    let group=created.value.data as Conversation,mapped=(await s.request('imSyncConversation',{}, {id:group.id})).value.data
    expect(mapped.transportStatus).toBe('ready');expect(s.groups.get(mapped.groupID)!.map(m=>m.userID)).toEqual(expect.arrayContaining(['imAdmin',s.identity(s.human('member_A').id),s.identity(`group_assistant_${group.id}`)]))
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',{groupID:mapped.groupID,sendID:'imAdmin',senderPlatformID:0,msgFrom:200,contentType:1501,content:'{}'})).value.nextCode).toBe(0)
    expect(s.groups.get(mapped.groupID)!.find(m=>m.userID===s.identity(s.human('member_A').id))!.roleLevel).toBe(20)
    const msg={groupID:mapped.groupID,sendID:s.identity(s.human('member_B').id),senderPlatformID:5,msgFrom:100,contentType:101,content:'{"content":"hello"}'}
    // Joined at creation: the first group message needs no invitation round.
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',msg)).value.nextCode).toBe(0)
    // A real IM identity that is not a member of this group still cannot send into it.
    const outsider=await s.request('imCreateGroup',{title:'没有乙的群',contactIds:[s.human('member_C').id],sharedContext:context,plan:null});expect(outsider.status,outsider.raw).toBe(200)
    const outsiderMapping=(await s.request('imSyncConversation',{}, {id:outsider.value.data.id})).value.data
    expect(outsiderMapping.transportStatus).toBe('ready')
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',{...msg,groupID:outsiderMapping.groupID})).value.nextCode).toBe(1)
    mapped=(await s.request('imSyncConversation',{}, {id:group.id})).value.data;expect(mapped.transportStatus).toBe('ready')
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',msg)).value.nextCode).toBe(0)
    s.db.prepare("UPDATE auth_accounts SET disabled=1 WHERE member_id='member_B'").run()
    const ownMsg={...msg,sendID:s.identity(s.human('member_A').id)}
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',ownMsg)).value.nextCode).toBe(1)
    expect((await s.request('imSyncConversation',{}, {id:group.id})).value.data.transportStatus).toBe('ready')
    expect(s.groups.get(mapped.groupID)!.some(m=>m.userID===msg.sendID)).toBe(false)
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',ownMsg)).value.nextCode).toBe(0)
    s.db.prepare("UPDATE auth_accounts SET disabled=0 WHERE member_id='member_B'").run()
    expect((await s.callback('callbackBeforeSetGroupMemberInfoCommand',{groupID:mapped.groupID,userID:msg.sendID,roleLevel:60})).value.nextCode).toBe(1)
    expect((await s.callback('callbackBeforeUserRegisterCommand',{users:[{userID:'unmapped',nickname:'x'}]})).value.nextCode).toBe(1)
    expect((await s.callback('callbackBeforeUpdateUserInfoExCommand',{userID:msg.sendID,nickName:{value:'forged'}})).value.nextCode).toBe(1)
    expect((await s.callback('callbackBeforeSetGroupInfoExCommand',{groupID:mapped.groupID,needVerification:{value:0}})).value.nextCode).toBe(1)
    group=(await s.request('chatConversation',null,{id:group.id})).value.data
    const member=group.members.find(m=>m.contactId===s.human('member_B').id)!
    await s.request('revokeChatMember',{expectedConversationVersion:group.version,expectedVersion:member.version,reason:'测试撤权'},{id:group.id,contactId:member.contactId})
    await s.request('imSyncConversation',{}, {id:group.id});expect(s.groups.get(mapped.groupID)!.some(m=>m.userID===msg.sendID)).toBe(false)
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',msg)).value.nextCode).toBe(1)
    await s.callback('callbackAfterDisMissGroupCommand',{groupID:mapped.groupID});expect(s.db.prepare('SELECT status FROM im_conversations WHERE conversation_id=?').get(group.id)!.status).toBe('pending')
  })
  it('organizes opted-in native group messages without including delayed pre-authorization chat',async()=>{
    const s=await setup()
    expect((await s.request('imSession',{platformID:5},{},1)).value.data.status).toBe('available')
    const create=await s.request('imCreateGroup',{title:'整理范围群',contactIds:[s.human('member_B').id],labId:'lab_synthetic',sharedContext:context,plan:null})
    const group=create.value.data as Conversation
    expect(create.status,create.raw).toBe(200)
    const mapped=(await s.request('imSyncConversation',{}, {id:group.id})).value.data
    expect(mapped.transportStatus).toBe('ready')
    expect((await s.request('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'}, {id:'lab_synthetic'})).status).toBe(200)
    const joinedAt=Number(s.db.prepare('SELECT max(joined_at_ms) boundary FROM group_join_boundaries WHERE conversation_id=?').get(group.id)?.boundary)
    const authorizedAt=Math.max(Date.now(),joinedAt)+10000
    vi.useFakeTimers({toFake:['Date']})
    cleanup.push(()=>vi.useRealTimers())
    vi.setSystemTime(authorizedAt)
    expect((await s.request('changeGroupSharing',{action:'start_organization',minutes:30},{id:group.id})).status).toBe(200)
    const state=(await s.request('groupOrganization',null,{id:group.id})).value.data
    const start=Date.parse(state.session.startedAt)
    expect(start).toBe(authorizedAt)
    vi.setSystemTime(start+2000)
    const msg={groupID:mapped.groupID,sendID:s.identity(s.human('member_B').id),senderPlatformID:5,msgFrom:100,contentType:101}
    const delayed={...msg,sendTime:start-5000,clientMsgID:'native-delayed',content:JSON.stringify({content:'DELAYED_CANARY'})}
    expect((await s.callback('callbackAfterSendGroupMsgCommand',delayed)).status).toBe(200)
    const untimed={...msg,clientMsgID:'native-untimed',content:JSON.stringify({content:'UNTIMED_CANARY'})}
    const invalid={...msg,sendTime:'invalid',clientMsgID:'native-invalid-time',content:JSON.stringify({content:'INVALID_TIME_CANARY'})}
    for (const message of [untimed,invalid]) expect((await s.callback('callbackAfterSendGroupMsgCommand',message)).status).toBe(200)
    expect(s.db.prepare('SELECT count(*) n FROM chat_turns WHERE conversation_id=?').get(group.id)?.n).toBe(0)
    const current={...msg,sendTime:Date.now(),clientMsgID:'native-current',content:JSON.stringify({content:'需要确认仪器预约时间'})}
    expect((await s.callback('callbackBeforeSendGroupMsgCommand',current)).value.nextCode).toBe(0)
    expect((await s.callback('callbackAfterSendGroupMsgCommand',current)).status).toBe(200)
    expect((await s.callback('callbackAfterSendGroupMsgCommand',current)).status).toBe(200)
    expect(s.db.prepare('SELECT count(*) n FROM chat_turns WHERE conversation_id=?').get(group.id)?.n).toBe(1)
    const local=await s.request('sendChatMessage',{intent:'chat',text:'需要本地确认材料清单'},{id:group.id})
    expect(local.status,local.raw).toBe(201)
    const call=vi.fn<ModelCall>(async input=>{
      expect(input.prompt).not.toMatch(/DELAYED_CANARY|UNTIMED_CANARY|INVALID_TIME_CANARY/)
      const {organizationEvidence}=JSON.parse(input.prompt)
      expect(organizationEvidence).toMatchObject([{text:'需要确认仪器预约时间'},{text:'需要本地确认材料清单'}])
      return {text:JSON.stringify({answer:'',entries:[{kind:'open_question',text:'确认仪器预约时间',sourceMessageIds:[organizationEvidence[0].id]}]}),
        failure:null,inputTokens:80,outputTokens:20,elapsedMs:1}
    })
    const worker=new ChatWorker(s.db,s.config,call)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(1)
    expect((await s.request('groupSharing',null,{id:group.id},1)).value.data.entries).toMatchObject([{kind:'open_question',text:'确认仪器预约时间'}])
    expect((await s.request('chatMessages',null,{id:group.id})).value.data.some((message:{origin:string})=>message.origin==='model')).toBe(false)
  })
  it('mirrors controlled research messages as authorized pointers, never copies AI private answer, and handles unknown send outcomes',async()=>{
    const s=await setup()
    const settings=await s.request('updateLabAiSettings',{expectedVersion:0,enabled:true,model:'deepseek-flash',apiKey:'sk-synthetic-only'}, {id:'lab_synthetic'})
    expect(settings.status,settings.raw).toBe(200)
    const personal=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'显式科研请求',intent:'ask_agent',agentContactId:s.agent('member_A').id,budget:{maxTokens:25000,maxSeconds:10},context:[]},{id:personal.id})
    await new ChatWorker(s.db,s.config,async()=>({text:JSON.stringify({answer:'PRIVATE SYNTHETIC ANSWER',waitingInput:false,group:null,actions:[]}),failure:null,inputTokens:4,outputTokens:6,elapsedMs:10})).tick()
    const worker=new OpenImWorker(s.db,s.config,s.client);expect(await worker.tick()).toBe(true);expect(await worker.tick()).toBe(true)
    expect(s.sent).toHaveLength(2);expect(JSON.stringify(s.sent)).not.toContain('PRIVATE SYNTHETIC ANSWER')
    const reply=s.sent.find(msg=>msg.sendID===s.identity(s.agent('member_A').id))!;expect(reply.recvID).toBe(s.identity(s.human('member_A').id))
    expect(await worker.tick()).toBe(false)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',{...reply,operationID:randomUUID()})).value.nextCode).toBe(1)
    await s.request('sendChatMessage',{text:'普通科研入口消息',intent:'chat',agentContactId:null,budget:null,context:[]},{id:personal.id})
    s.setFailSend(true);await worker.tick();const last=s.sent.at(-1)!;expect(s.db.prepare("SELECT count(*) n FROM im_message_outbox WHERE status='uncertain'").get()!.n).toBe(1)
    const sends=s.sent.length;expect(await worker.tick()).toBe(false);expect(s.sent).toHaveLength(sends)
    await s.callback('callbackAfterSendSingleMsgCommand',last);expect(s.db.prepare("SELECT count(*) n FROM im_message_outbox WHERE status='uncertain'").get()!.n).toBe(0)
  })
  it('delivers one assistant sticker through the authorized pointer with readable legacy history',async()=>{
    const s=await setup()
    const model=await s.request('createPersonalModel',{name:'合成模型',provider:'deepseek',model:'deepseek-flash',apiKey:'synthetic-sticker-model',enabled:true})
    expect(model.status,model.raw).toBe(201)
    const personal=(await s.request('personalConversation',{})).value.data.conversation
    const stickerInput=`${personalStickerInputPrefix}挥手打招呼`
    const request=await s.request('agentChatMessage',{text:stickerInput},{id:personal.id})
    expect(request.status,request.raw).toBe(201)
    const turnId=request.value.data.turn.id
    await new ChatWorker(s.db,s.config,async input=>{
      expect(input.system).toContain('wave=打招呼')
      expect(input.system).toContain(personalStickerInputPrefix.trim())
      expect(input.prompt).toContain(stickerInput)
      return {text:JSON.stringify({kind:'dafeiyu_sticker',id:'wave',answer:null}),failure:null,inputTokens:100,outputTokens:40,elapsedMs:10}
    }).tick()
    const progress=(await s.request('chatTurnProgress',null,{id:turnId})).value.data
    expect(progress).toMatchObject({phase:'final',text:'[大肥鱼表情] 打招呼'})
    const history=(await s.request('chatMessages',null,{id:personal.id})).value.data
    expect(history).toHaveLength(2)
    expect(history[0]).toMatchObject({origin:'human',text:stickerInput})
    expect(history[1]).toMatchObject({id:progress.finalMessageId,origin:'model',text:progress.text})
    expect(history[1]).not.toHaveProperty('assistantSticker')
    expect((await s.request('chatMessages',null,{id:personal.id},1)).status).toBe(404)

    const worker=new OpenImWorker(s.db,s.config,s.client)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(s.sent).toHaveLength(2)
    const [original,reply]=s.sent.map(message=>JSON.parse(message.content))
    expect(original.extension).toBe('')
    expect(OpenImResearchPointer.parse(JSON.parse(reply.data))).toMatchObject({conversationId:personal.id,messageId:history[1].id,sequence:history[1].sequence})
    expect(AssistantStickerExtension.parse(JSON.parse(reply.extension))).toEqual({type:'dafeiyu_sticker',version:1,id:'wave'})
    expect(s.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(progress.finalMessageId)?.status).toBe('sent')
  })
  it('reauthorizes after asynchronous token calls and prevents transaction-held callback deadlocks',async()=>{
    const s=await setup();s.setOnToken(async()=>{expect((await s.request('logout',{})).status).toBe(200)})
    const response=await s.request('imSession',{platformID:5});expect(response.status,response.raw).toBe(401)
    expect(s.db.prepare("SELECT count(*) n FROM im_token_leases WHERE state='ready'").get()!.n).toBe(0)
    expect(s.calls.some(c=>c.path==='/user/user_register')).toBe(true) // provider awaited real callbacks on a second connection
  })
  it('backs off unavailable remote transport while retaining unsent authority pointers',async()=>{
    const s=await setup(),group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'待发送消息'},{id:group.id});s.setFailManagement(true)
    const worker=new OpenImWorker(s.db,s.config,s.client);expect(await worker.tick()).toBe(false)
    const calls=s.calls.length;expect(await worker.tick()).toBe(false);expect(s.calls).toHaveLength(calls)
    expect(s.db.prepare("SELECT status FROM im_message_outbox").get()!.status).toBe('pending')
  })
  it('does not submit when operation persistence fails and releases only its unsubmitted claim',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成未提交消息'},{id:group.id})
    s.db.exec("CREATE TEMP TRIGGER fail_im_operation BEFORE UPDATE OF operation_id ON im_message_outbox WHEN NEW.operation_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic persistence fault'); END")
    expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(false)
    expect(s.sent).toHaveLength(0)
    expect(s.db.prepare('SELECT status,attempts,operation_id,lease_until FROM im_message_outbox').get()).toMatchObject({status:'pending',attempts:1,operation_id:null,lease_until:null})
    s.db.exec('DROP TRIGGER fail_im_operation')
    expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(true)
    expect(s.sent).toHaveLength(1)
    expect(s.db.prepare('SELECT status,attempts FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:2})
  })
  it('retries a transient snapshot database busy without permanently denying the pending message',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成快照忙'},{id:group.id})
    const worker=new OpenImWorker(s.db,s.config,s.client),busy=Object.assign(new Error('synthetic SQLite busy'),{code:'ERR_SQLITE_ERROR',errcode:5})
    vi.spyOn(worker,'snapshot').mockImplementationOnce(()=>{throw busy})
    expect(await worker.tick()).toBe(true)
    expect(s.db.prepare('SELECT status,attempts,operation_id FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:1,operation_id:s.sent[0]!.operationID})
    expect(s.sent).toHaveLength(1)
  })
  it('preserves the positive callback server ID when the send response omits it',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成空响应编号'},{id:group.id})
    const request=s.client.request.bind(s.client)
    vi.spyOn(s.client,'request').mockImplementation(async(path,body,operationID)=>{const response=await request(path,body,operationID);if(path!=='/msg/send_msg')return response
      expect(s.db.prepare('SELECT status,lease_until FROM im_message_outbox').get()).toMatchObject({status:'sent',lease_until:null});return {}})
    expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(true)
    expect(s.db.prepare('SELECT status,server_message_id FROM im_message_outbox').get()).toMatchObject({status:'sent',server_message_id:s.sent[0]!.serverMsgID})
  })
  it('retains a successful send receipt across a competing writer without submitting a second message',async()=>{
    const s=await setup();s.setAfterSend(false)
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成已接收消息的回执写锁'},{id:group.id})
    const writer=openDatabase(s.config.databasePath)
    s.db.exec('PRAGMA busy_timeout=1')
    let unlock:ReturnType<typeof setTimeout>|undefined
    const request=s.client.request.bind(s.client)
    vi.spyOn(s.client,'request').mockImplementation(async(path,body,operationID)=>{
      const response=await request(path,body,operationID)
      if(path==='/msg/send_msg'){
        writer.exec('BEGIN IMMEDIATE')
        unlock=setTimeout(()=>writer.exec('ROLLBACK'),450)
      }
      return response
    })
    try{
      const worker=new OpenImWorker(s.db,s.config,s.client)
      expect(await worker.tick()).toBe(true)
      expect(s.sent).toHaveLength(1)
      expect(s.db.prepare('SELECT status,attempts,operation_id,server_message_id,lease_until FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:1,operation_id:s.sent[0]!.operationID,server_message_id:s.sent[0]!.serverMsgID,lease_until:null})
      expect(await worker.tick()).toBe(false)
      expect(s.sent).toHaveLength(1)
    }finally{clearTimeout(unlock);writer.close()}
  })
  it('completes the unsubmitted claim after a real transient SQLite write lock during transport preparation',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成领取后写锁'},{id:group.id})
    const lock=openDatabase(s.config.databasePath);s.db.exec('PRAGMA busy_timeout=1')
    let unlock:ReturnType<typeof setTimeout>|undefined
    const worker=new OpenImWorker(s.db,s.config,s.client),sync=worker.bridge.syncConversation.bind(worker.bridge)
    vi.spyOn(worker.bridge,'syncConversation').mockImplementation(async(...args)=>{const mapped=await sync(...args);lock.exec('BEGIN IMMEDIATE');unlock=setTimeout(()=>lock.exec('ROLLBACK'),450);return mapped})
    try{
      expect(await worker.tick()).toBe(true)
      expect(s.sent).toHaveLength(1)
      expect(s.db.prepare('SELECT status,attempts,operation_id,lease_until FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:1,operation_id:s.sent[0]!.operationID,lease_until:null})
    }finally{clearTimeout(unlock);lock.close()}
  })
  it('rechecks the sender authorization after waiting for a write lock before submitting a pointer',async()=>{
    const s=await setup(),group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成领取后账号撤权'},{id:group.id})
    const lock=openDatabase(s.config.databasePath);s.db.exec('PRAGMA busy_timeout=1')
    let unlock:ReturnType<typeof setTimeout>|undefined
    const worker=new OpenImWorker(s.db,s.config,s.client),sync=worker.bridge.syncConversation.bind(worker.bridge)
    vi.spyOn(worker.bridge,'syncConversation').mockImplementation(async(...args)=>{
      const mapped=await sync(...args)
      lock.exec('BEGIN IMMEDIATE');lock.prepare("UPDATE auth_accounts SET disabled=1 WHERE member_id='member_A'").run()
      unlock=setTimeout(()=>lock.exec('COMMIT'),450)
      return mapped
    })
    try{
      expect(await worker.tick()).toBe(false)
      expect(s.sent).toHaveLength(0)
      expect(s.db.prepare('SELECT status,attempts,operation_id,lease_until FROM im_message_outbox').get()).toMatchObject({status:'pending',attempts:1,operation_id:null,lease_until:null})
      expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(true)
      expect(s.db.prepare('SELECT status,operation_id FROM im_message_outbox').get()).toMatchObject({status:'denied',operation_id:null})
      expect(s.sent).toHaveLength(0)
    }finally{clearTimeout(unlock);lock.close()}
  })
  it.each(['remote','database_busy'] as const)('releases the unsubmitted claim promptly on %s during transport preparation',async failure=>{
    const s=await setup(),group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成准备失败时的领取释放'},{id:group.id})
    const lock=openDatabase(s.config.databasePath);s.db.exec('PRAGMA busy_timeout=1')
    let unlock:ReturnType<typeof setTimeout>|undefined
    const worker=new OpenImWorker(s.db,s.config,s.client)
    vi.spyOn(worker.bridge,'syncConversation').mockImplementationOnce(async()=>{
      lock.exec('BEGIN IMMEDIATE');unlock=setTimeout(()=>lock.exec('ROLLBACK'),450)
      if(failure==='database_busy')s.db.exec('BEGIN IMMEDIATE')
      throw new ImUnavailable('backend_unreachable')
    })
    try{
      expect(await worker.tick()).toBe(false)
      expect(s.sent).toHaveLength(0)
      expect(s.db.prepare('SELECT status,attempts,operation_id,lease_until FROM im_message_outbox').get()).toMatchObject({status:'pending',attempts:1,operation_id:null,lease_until:null})
      if(failure==='remote'){
        expect(await worker.tick()).toBe(false)
        expect(s.sent).toHaveLength(0)
        expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(true)
      }else expect(await worker.tick()).toBe(true)
      expect(s.sent).toHaveLength(1)
      expect(s.db.prepare('SELECT status,attempts FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:2})
    }finally{clearTimeout(unlock);lock.close()}
  })
  it('reclaims an expired no-operation claim from a stopped worker',async()=>{
    const s=await setup(),group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成已中止的未提交领取'},{id:group.id})
    s.db.prepare("UPDATE im_message_outbox SET status='sending',attempts=1,lease_until=?").run(Date.now()-1)
    expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(true)
    expect(s.sent).toHaveLength(1)
    expect(s.db.prepare('SELECT status,attempts,lease_until FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:2,lease_until:null})
  })
  it('fences a suspended worker before HTTP after another worker reclaims its expired unsubmitted lease',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成并发领取'},{id:group.id})
    const second=openDatabase(s.config.databasePath);cleanup.push(()=>second.close())
    const slow=new OpenImWorker(s.db,s.config,s.client),sync=slow.bridge.syncConversation.bind(slow.bridge)
    let entered!:()=>void,resume!:()=>void
    const paused=new Promise<void>(resolve=>{entered=resolve}),released=new Promise<void>(resolve=>{resume=resolve})
    vi.spyOn(slow.bridge,'syncConversation').mockImplementation(async(...args)=>{const mapped=await sync(...args);entered();await released;return mapped})
    const first=slow.tick();await paused
    s.db.prepare('UPDATE im_message_outbox SET lease_until=?').run(Date.now()-1)
    try{expect(await new OpenImWorker(second,s.config,s.client).tick()).toBe(true)}finally{resume()}
    expect(await first).toBe(false)
    expect(s.sent).toHaveLength(1)
    expect(s.db.prepare('SELECT status,attempts,operation_id,server_message_id FROM im_message_outbox').get()).toMatchObject({status:'sent',attempts:2,operation_id:s.sent[0]!.operationID,server_message_id:s.sent[0]!.serverMsgID})
  })
  it('keeps an expired submitted request uncertain and never replays an unknown HTTP outcome',async()=>{
    const s=await setup();s.setAfterSend(false)
    const group=(await s.request('personalConversation',{})).value.data.conversation
    await s.request('sendChatMessage',{text:'合成响应丢失'},{id:group.id})
    const request=s.client.request.bind(s.client)
    let entered!:()=>void,resume!:()=>void
    const submitted=new Promise<void>(resolve=>{entered=resolve}),released=new Promise<void>(resolve=>{resume=resolve})
    vi.spyOn(s.client,'request').mockImplementation(async(path,body,operationID)=>{const response=await request(path,body,operationID);if(path==='/msg/send_msg'){entered();await released;throw new ImUnavailable('backend_unreachable')}return response})
    const first=new OpenImWorker(s.db,s.config,s.client).tick();await submitted
    expect(s.db.prepare('SELECT status,operation_id FROM im_message_outbox').get()).toMatchObject({status:'sending',operation_id:s.sent[0]!.operationID})
    s.db.prepare('UPDATE im_message_outbox SET lease_until=?').run(Date.now()-1)
    try{expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(false)}finally{resume()}
    await first
    expect(s.db.prepare('SELECT status,operation_id,attempts FROM im_message_outbox').get()).toMatchObject({status:'uncertain',operation_id:s.sent[0]!.operationID,attempts:1})
    expect(await new OpenImWorker(s.db,s.config,s.client).tick()).toBe(false)
    expect(s.sent).toHaveLength(1)
    await s.callback('callbackAfterSendSingleMsgCommand',s.sent[0]!)
    expect(s.db.prepare('SELECT status FROM im_message_outbox').get()!.status).toBe('sent')
  })
  it('never reactivates restored or historical uncertain rows with missing submission IDs',async()=>{
    const s=await setup()
    const group=(await s.request('personalConversation',{})).value.data.conversation
    for(const status of ['pending','sending','uncertain']){
      await s.request('sendChatMessage',{text:`合成恢复隔离${status}`},{id:group.id})
      s.db.prepare('UPDATE im_message_outbox SET status=?,lease_until=?,attempts=1 WHERE message_id=(SELECT message_id FROM im_message_outbox ORDER BY rowid DESC LIMIT 1)').run(status,Date.now()-1)
    }
    await s.app.close()
    const saved=join(s.dir,'saved'),restored=join(s.dir,'restored')
    backup(s.config,saved,'synthetic-operator','a'.repeat(40),'synthetic-revision');restore(saved,restored,'synthetic-operator')
    const config={...s.config,databasePath:join(restored,'platform.sqlite'),blobRoot:join(restored,'blobs')},db=openDatabase(config.databasePath);cleanup.push(()=>db.close())
    const worker=new OpenImWorker(db,config,s.client)
    for(let index=0;index<3;index++)await worker.tick()
    expect(db.prepare('SELECT status,operation_id,attempts FROM im_message_outbox ORDER BY rowid').all()).toEqual(Array.from({length:3},()=>expect.objectContaining({status:'uncertain',operation_id:null,attempts:1})))
    expect(s.sent).toHaveLength(0)
  })
  it('requires actual trusted policy callback proof before declaring a cached mapping ready',async()=>{
    const s=await setup();expect((await s.request('imSession',{platformID:5})).value.data.status).toBe('available')
    s.setSkipProfileHook(true)
    const response=await s.request('imSession',{platformID:5});expect(response.value.data).toMatchObject({status:'unavailable',reason:'policy_not_configured',user:null})
    expect(s.calls.filter(c=>c.path==='/auth/get_user_token')).toHaveLength(1)
  })
  it('accepts fixed Go nil profile fields without permitting metadata injection or forged operators',async()=>{
    const s=await setup(),session=(await s.request('imSession',{platformID:5})).value.data
    expect(session.status).toBe('available') // Real Go-shaped ex:null also passes the policy proof.
    const userID=session.user.userID,name=s.human('member_A').displayName,operator={userID,platform:'Web'}
    for(const command of ['callbackBeforeUpdateUserInfoCommand','callbackBeforeUpdateUserInfoExCommand']){
      const nil={userID,nickName:null,faceURL:null,ex:null}
      expect((await s.callback(command,nil,undefined,operator)).value).toMatchObject({nextCode:0,errCode:0})
      const supplied={userID,nickName:command.endsWith('ExCommand')?{value:name}:name,faceURL:'',ex:''}
      expect((await s.callback(command,supplied,undefined,operator)).value.nextCode).toBe(0)
      for(const change of [{ex:'injected-private-metadata'},{ex:{value:'injected-private-metadata'}},{faceURL:'https://unapproved.example/avatar'},{nickName:'forged-name'},{nickName:{value:'forged-name'}},{ex:{value:null}},{userID:'unmapped-user'}]){
        expect((await s.callback(command,{...nil,...change},undefined,operator)).value).toMatchObject({nextCode:1,errCode:1002})
      }
      expect((await s.callback(command,nil,undefined,{userID:s.identity(s.human('member_B').id),platform:'Web'})).value.nextCode).toBe(1)
      expect((await s.callback(command,nil,undefined,{userID,platform:'Linux'})).value.nextCode).toBe(1)
      expect((await s.callback(command,nil,undefined,{userID:'',platform:''})).value.nextCode).toBe(1)
    }
  })
  it('keeps stable IM identities and mapping projections isolated by laboratory',async()=>{
    const s=await setup();s.db.prepare("INSERT INTO labs VALUES ('other_lab','Other synthetic lab')").run();s.db.prepare("UPDATE members SET lab_id='other_lab' WHERE id='member_C'").run()
    const a=(await s.request('imSession',{platformID:5})).value.data,c=(await s.request('imSession',{platformID:5},{},2)).value.data
    expect(c.status).toBe('available');expect((await s.request('imConversations',null,{},0)).value.data.conversations.some((m:any)=>m.researchConversationId===c.coordinator.researchConversationId)).toBe(false)
    expect((await s.request('imSyncConversation',{}, {id:c.coordinator.researchConversationId})).status).toBe(404)
    expect((await s.callback('callbackBeforeSendSingleMsgCommand',{sendID:a.user.userID,recvID:c.user.userID,senderPlatformID:5,msgFrom:100,contentType:101,content:'{}'})).value.nextCode).toBe(1)
  })
  it('upgrades 014 to 015 repeatedly without broadcasting existing history',()=>{
    const dir=mkdtempSync(join(tmpdir(),'rap-im-upgrade-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));const db=openDatabase(join(dir,'old.sqlite'),true);cleanup.push(()=>db.close())
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT')
    const names=['001-foundation.sql','002-collaboration.sql','003-invitation-decisions.sql','004-discovery.sql','005-coordination.sql','006-execution.sql','007-authorized-reuse.sql','008-pilot-operations.sql','009-invite-registration.sql','010-lab-invite-management.sql','011-lab-ai-settings.sql','012-research-chat.sql','013-chat-viewer-state.sql','014-agent-contacts.sql']
    for(const [index,name] of names.entries()){const sql=readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8');db.exec(sql);db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(index+1,createHash('sha256').update(sql).digest('hex'),'2026-01-01T00:00:00Z')}
    seed(db,'test');db.prepare("INSERT INTO chat_conversations VALUES ('old','lab_synthetic','member_A','personal','old_scope','{}')").run();db.prepare("INSERT INTO chat_messages VALUES ('old_message','old',1,'{}')").run()
    migrate(db);migrate(db);checkDatabase(db);expect(db.prepare('SELECT count(*) n FROM schema_migrations').get()!.n).toBe(83)
    expect(db.prepare('SELECT count(*) n FROM chat_messages').get()!.n).toBe(1);expect(db.prepare('SELECT count(*) n FROM im_message_outbox').get()!.n).toBe(0)
  }, 60_000)
})
