import { rewindCompanionMigrations } from './helpers/legacy-companion-migrations.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routes } from '@research-agent-platform/contracts'
import type { RouteName, Contact, ChatAction, Conversation } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { openDatabase, migrate, seed, transaction } from '../src/database.js'
import { provisionTestAccounts, passwordHash } from '../src/auth.js'
import { createServer } from '../src/server.js'
import { ChatWorker, reconcileChat } from '../src/chat-worker.js'
import { ExecutionWorker, serviceFor } from '../src/execution-worker.js'
import { ChatService } from '../src/chat.js'
import type { ModelCall } from '../src/execution-worker.js'
import { chatInputTokenBound } from '../src/chat-model-input.js'
import { researchConversationPolicy } from '../src/conversation-policy.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
// Business/ACL cases include multi-member groups and full authorized resources.
const budget = { maxTokens: 25000, maxSeconds: 30 }
const model = (value: unknown): ModelCall => async input => ({ text: JSON.stringify(input.system.startsWith('You are 群助理')?{answer:(value as {answer:string}).answer,requests:[]}:value), failure: null, inputTokens: 100, outputTokens: 200, elapsedMs: 20 })
const reply = (answer = '这是合成模型的普通问答。', actions: unknown[] = []) => ({ answer, waitingInput: false, group: null, actions })
const groupProfile = {displayName:'乙的文献助手',introduction:'合成简介',capabilityDescription:'仅整理当前群里的合成文字',personality:'简洁'}
function address(contacts:Contact[], text='你好，请分别回答。') {
  let prefix=''
  const mentions=contacts.map(contact=>{const start=prefix.length;prefix+=`@${contact.displayName} `;return {contactId:contact.id,start,end:prefix.length-1}})
  return {text:prefix+text,mentions}
}
async function colleagueGroup(s:Awaited<ReturnType<typeof setup>>) {
  await s.connect(s.human('member_B').id)
  const created=await s.call('imCreateGroup',{title:'同事讨论群',contactIds:[s.human('member_A').id],plan:null,sharedContext:{selectedText:null,artifactRefs:[]}}, {},1)
  expect(created.status,created.raw).toBe(200)
  const group=created.value.data as Conversation
  const agent=(await s.call('chatContact',null,{id:`group_assistant_${group.id}`})).value.data as Contact
  return {group,agents:[agent]}
}
function modelMessages(prompt:{messageColumns:string[];senderIds:string[];messages:unknown[][]}) {
  return prompt.messages.map(row=>{
    const value=Object.fromEntries(prompt.messageColumns.map((key,i)=>[key,row[i]]))
    return {...value,text:value.text as string|null,senderContactId:value.sender===null?null:prompt.senderIds[value.sender as number],mentions:value.mentions??[],resources:value.resources??[]}
  })
}
async function setup(enabled = true, representativeMembers = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'rap-chat-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const credential = join(dir, 'synthetic.key'); writeFileSync(credential, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(dir, 'chat.sqlite'), BLOB_ROOT: join(dir, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4173', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: credential })
  mkdirSync(config.blobRoot); const db = openDatabase(config.databasePath, true); cleanup.push(() => db.close()); migrate(db); seed(db, 'test')
  const accounts = (representativeMembers?['A','B'].slice(0,representativeMembers):['A', 'B', 'C']).map(letter => ({ memberId: representativeMembers?randomUUID():`member_${letter}`, username: `chat_${letter}`, password: randomBytes(24).toString('hex') }))
  if(representativeMembers) for(const [i,a] of accounts.entries()){
    db.prepare('INSERT INTO members(id,lab_id,display_name,is_synthetic) VALUES (?,?,?,1)').run(a.memberId,'lab_synthetic',i===0?'合成研究员甲':'合成研究员乙')
    db.prepare('INSERT INTO auth_accounts VALUES (?,?,?,0)').run(a.memberId,a.username,await passwordHash(a.password))
  } else await provisionTestAccounts(db, 'test', accounts)
  db.prepare('INSERT INTO lab_managers(lab_id,member_id,granted_at) VALUES (?,?,?)').run('lab_synthetic', accounts[0]!.memberId, new Date().toISOString())
  if(!representativeMembers)db.prepare("INSERT INTO public_capabilities VALUES (?,?,1,1,'member_A')").run('lab_synthetic', 'text-evidence-checklist')
  const app = createServer(config); cleanup.push(() => app.close())
  const clients: { cookie: string; csrf: string }[] = []
  for (const a of accounts) {
    const r = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: config.origin }, payload: { username: a.username, password: a.password } })
    expect(r.statusCode).toBe(200); const cookie = String(r.headers['set-cookie']).split(';')[0]!
    const session = await app.inject({ url: '/api/v1/auth/session', headers: { cookie } }); clients.push({ cookie, csrf: session.json().data.csrfToken })
  }
  async function call(name: RouteName, body: unknown = null, params: Record<string, string> = {}, actor = 0, query = '', key = randomUUID()) {
    const r = routes[name], client = clients[actor]!, url = r.path.replace(/\{(\w+)\}/g, (_, k: string) => params[k]!) + query
    const result = await app.inject({ method: r.method, url, headers: { origin: config.origin, cookie: client.cookie, 'x-csrf-token': client.csrf, 'idempotency-key': key }, ...(r.method !== 'GET' ? { payload: body as Record<string, unknown> } : {}) })
    return { status: result.statusCode, value: result.json(), raw: result.body }
  }
  if (enabled) expect((await call('updateLabAiSettings', { expectedVersion: 0, enabled: true, model: 'deepseek-flash', apiKey: 'sk-synthetic-chat-only-not-a-real-key' }, { id: 'lab_synthetic' })).status).toBe(200)
  const contacts = (await call('chatContacts')).value.data as Contact[]
  const human = (member: string) => contacts.find(c => c.identity.kind === 'human' && c.identity.memberId === member)!
  const agent = (member: string) => contacts.find(c => c.identity.kind === 'personal_agent' && c.identity.ownerMemberId === member)!
  const publicAgent = contacts.find(c => c.identity.kind === 'public_agent')!
  const personal = (await call('personalConversation', {})).value.data.conversation as Conversation
  async function ask(conversationId = personal.id, agentId = agent('member_A').id, context: unknown[] = [], text = '合成普通问题', actor = 0) {
    const groupAddress = agentId===`group_assistant_${conversationId}`
    const r = await call('sendChatMessage', { text:groupAddress?`@群助理 ${text}`:text, intent: 'ask_agent', agentContactId: agentId, budget, context,
      ...(groupAddress?{mentions:[{contactId:agentId,start:0,end:4}]}:{}) }, { id: conversationId }, actor)
    expect(r.status, r.raw).toBe(201); return r.value.data
  }
  async function groupProposal(contactIds = [human('member_B').id], initiallyInvite = false, context:unknown[] = []) {
    contactIds=contactIds.filter(id=>contacts.find(c=>c.id===id)?.identity.kind==='human');if(!contactIds.length)contactIds=[human('member_B').id]
    const sent = await ask(personal.id,agent('member_A').id,context)
    const output = { ...reply('建议审核两项合成工作。'), group: { title: '合成任务群', contactIds, sharedContext: { selectedText: '只分享这段合成目标。', artifactRefs: [] }, plan: { labId: 'lab_synthetic', goal: '合成目标', proposedItems: [
      { id: 'human_item', title: '待邀请工作', goal: '整理文字', deliverable: '文字清单', acceptanceCriteria: '可检查', allocation: initiallyInvite ? {kind:'invitation',memberId:'member_B'} : { kind: 'claim', audience: 'lab_members', summary: '合成待承接工作' }, dependencies: [], schedule, inputArtifactIds: [], budget: null },
      { id: 'ai_item', title: '本人负责工作', goal: '检查合成文字', deliverable: '证据清单', acceptanceCriteria: '引文可追溯', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null },
    ], unresolvedQuestions: [] } } }
    expect(await new ChatWorker(db, config, model(output)).tick()).toBe(true)
    const turn = await call('chatTurn', null, { id: sent.turn.id }); expect(turn.value.data.status, turn.raw).toBe('succeeded')
    const actions = await call('chatActions', null, { id: personal.id }); const action = actions.value.data[0] as ChatAction; expect(action.payload.kind).toBe('create_group')
    const command = { expectedVersion: action.version, expectedConversationVersion: personal.version, decision: 'confirm' }, key = randomUUID()
    const created = await call('decideChatAction', command, { id: action.id }, 0, '', key); expect(created.status, created.raw).toBe(200)
    const group = (await call('chatConversation', null, { id: created.value.data.conversationId })).value.data as Conversation
    return { group, action, command, key, receipt: created, tasks: created.value.data.resources.map((r: { ref: { id: string } }) => r.ref.id) as string[] }
  }
  async function proposeAction(group: Conversation, action: unknown, context: unknown[]) {
    await ask(group.id, publicAgent.id, context)
    await new ChatWorker(db, config, model(reply('请确认这项受控动作。', [action]))).tick()
    const actions = await call('chatActions', null, { id: group.id }); const value = actions.value.data[0] as ChatAction
    expect(value?.payload, actions.raw).toEqual(action)
    return value
  }
  async function connect(contactId:string, actor=0) {
    const requested=await call('requestContact',{}, {id:contactId},actor)
    expect(requested.status,requested.raw).toBe(200)
    if(requested.value.data.relationship.status==='pending_outbound') {
      const target=contacts.find(contact=>contact.id===contactId)!, owner=target.identity.kind==='human'?target.identity.memberId:target.identity.ownerMemberId,decider=['member_A','member_B','member_C'].indexOf(owner)
      expect((await call('decideContactRequest',{expectedVersion:requested.value.data.relationship.version,decision:'accept'},{id:requested.value.data.relationship.requestId},decider)).status).toBe(200)
    }
  }
  async function openConsultation(contactId:string, visitor=1) {
    const settings=await call('updateAgentConsultation',{expectedVersion:0,mode:'free'},{id:contactId})
    expect(settings.status,settings.raw).toBe(200)
    const model=await call('createPersonalModel',{name:'合成咨询模型',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey:'synthetic-consultation-model'},{},visitor)
    expect(model.status,model.raw).toBe(201)
    const direct=await call('createDirectConversation',{contactId},{},visitor)
    expect(direct.status,direct.raw).toBe(200)
    return direct.value.data as Conversation
  }
  return { dir, db, config, app, clients, accounts, call, contacts, human, agent, publicAgent, personal, ask, groupProposal, proposeAction, connect, openConsultation }
}

describe('local transcript change synchronization',()=>{
  it('does not run simultaneous model turns from different members of the same conversation', async () => {
    const s = await setup(), { group, agents } = await colleagueGroup(s)
    const first = await s.ask(group.id, agents[0]!.id, [], '合成群聊请求甲', 0)
    const second = await s.ask(group.id, agents[0]!.id, [], '合成群聊请求乙', 1)
    let release!: (value: Awaited<ReturnType<ModelCall>>) => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let calls = 0
    const call: ModelCall = async () => {
      calls++
      if (calls === 1) {
        entered()
        return new Promise(resolve => { release = resolve })
      }
      return { text: JSON.stringify({ answer: '乙的回答', requests: [] }), failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }
    }
    const worker = new ChatWorker(s.db, s.config, call)
    const separateConnection = openDatabase(s.config.databasePath)
    cleanup.push(() => separateConnection.close())
    const secondWorker = new ChatWorker(separateConnection, s.config, call)
    const running = worker.tick(true)
    try {
      await Promise.race([started, running])
      expect(calls).toBe(1)
      expect(await secondWorker.tick(true)).toBe(false)
      expect((await s.call('chatTurn', null, { id: second.turn.id }, 1)).value.data.status).toBe('queued')
    } finally {
      release?.({ text: JSON.stringify({ answer: '甲的回答', requests: [] }), failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 })
      await running
    }
    expect(await secondWorker.tick(true)).toBe(true)
    expect((await s.call('chatTurn', null, { id: first.turn.id }, 0)).value.data.status).toBe('succeeded')
    expect((await s.call('chatTurn', null, { id: second.turn.id }, 1)).value.data.status).toBe('succeeded')
    expect(calls).toBe(2)
  })
  it('returns only changed snapshots, keeps private turns requester-only, and never starts a model',async()=>{
    const s=await setup(),sent=await s.ask(s.personal.id,s.agent('member_A').id)
    const known=[{messageId:sent.message.id,revision:null}]
    const sync=(value:unknown,actor=0,id=s.personal.id)=>s.call('chatTranscriptSync',null,{id},actor,'?known='+encodeURIComponent(JSON.stringify(value)))
    const first=await sync(known)
    expect(first.status,first.raw).toBe(200)
    expect(first.value.data.changes).toHaveLength(1)
    const snapshot=first.value.data.changes[0]
    expect(snapshot.details.message).toMatchObject({id:sent.message.id,text:sent.message.text})
    expect(snapshot.turns.map((turn:{id:string})=>turn.id)).toEqual([sent.turn.id])
    expect(snapshot.revision).toMatch(/^[a-f0-9]{64}$/)
    expect((await sync([{messageId:sent.message.id,revision:snapshot.revision}])).value.data).toEqual({changes:[],unavailableIds:[]})
    expect((await sync(known,1)).status).toBe(404)
    expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('queued')
    expect(s.db.prepare('SELECT count(*) n FROM execution_jobs').get()!.n).toBe(0)
    const {group,agents}=await colleagueGroup(s)
    const addressed=address([agents[0]!]),asked=await s.call('sendChatMessage',{...addressed,intent:'ask_agent',agentContactId:agents[0]!.id,budget},{id:group.id})
    const shared=await sync([{messageId:asked.value.data.message.id,revision:null}],1,group.id)
    expect(shared.status,shared.raw).toBe(200)
    expect(shared.value.data.changes[0].requests).toHaveLength(1)
    expect(shared.value.data.changes[0].turns).toEqual([])
    expect(shared.value.data.changes[0].details.message.turnId).toBeNull()
  })
  it('synchronizes withdrawals and quoted source changes, then sends no unchanged bodies',async()=>{
    const s=await setup(),sent=await s.ask(s.personal.id,s.agent('member_A').id)
    const follow=await s.call('agentChatMessage',{text:'Synthetic follow-up',replyToMessageId:sent.message.id},{id:s.personal.id})
    const ids=[sent.message.id,follow.value.data.message.id]
    const sync=(known:unknown)=>s.call('chatTranscriptSync',null,{id:s.personal.id},0,'?known='+encodeURIComponent(JSON.stringify(known)))
    const first=await sync(ids.map(messageId=>({messageId,revision:null})))
    const known=first.value.data.changes.map((item:{details:{message:{id:string}};revision:string})=>({messageId:item.details.message.id,revision:item.revision}))
    expect((await s.call('withdrawChatMessage',{expectedVersion:1},{id:s.personal.id,messageId:sent.message.id})).status).toBe(200)
    const next=await sync(known)
    expect(next.status,next.raw).toBe(200);expect(next.value.data.changes).toHaveLength(2)
    const withdrawn=next.value.data.changes.find((item:{details:{message:{id:string}}})=>item.details.message.id===sent.message.id)
    expect(withdrawn.details).toMatchObject({withdrawn:true,message:{text:'这条消息已撤回',turnId:null}})
    const quoted=next.value.data.changes.find((item:{details:{message:{id:string}}})=>item.details.message.id===follow.value.data.message.id)
    expect(quoted.details.replyTo).toMatchObject({withdrawn:true,text:'这条消息已撤回'})
    expect((await sync(next.value.data.changes.map((item:{details:{message:{id:string}};revision:string})=>({messageId:item.details.message.id,revision:item.revision})))).value.data.changes).toEqual([])
  })
  it('bounds and validates batches, and reports unavailable message IDs without exposing their contents',async()=>{
    const s=await setup(),sync=(known:string)=>s.call('chatTranscriptSync',null,{id:s.personal.id},0,'?known='+encodeURIComponent(known))
    expect((await sync('not JSON')).status).toBe(400)
    expect((await sync(JSON.stringify(Array.from({length:41},(_,i)=>({messageId:'synthetic_'+i,revision:null}))))).status).toBe(400)
    expect((await sync(JSON.stringify([{messageId:'same',revision:null},{messageId:'same',revision:null}]))).status).toBe(400)
    expect((await sync(JSON.stringify([{messageId:'unknown_synthetic',revision:null}]))).value.data).toEqual({changes:[],unavailableIds:['unknown_synthetic']})
  })
})

describe('group Agent mentions and shared status',()=>{
  it('uses bounded plain conversation for addressed legacy groups and preserves a quoted support request across query words',{timeout:20000},async()=>{
    const s=await setup(),{group,agents}=await colleagueGroup(s)
    expect(s.db.prepare('SELECT 1 FROM social_groups WHERE conversation_id=?').get(group.id)).toBeUndefined()
    const chat=new ChatService(serviceFor(s.db,'member_A',s.config).c,s.config)
    for(let i=0;i<90;i++)chat.message(group.id,{senderContactId:s.human('member_B').id,origin:'human',text:`上下文和任务背景${i}：`+'之前的完整对话内容，需要按预算选择而不能全部挤进来。'.repeat(24),mentions:[],resources:[],actionIds:[],turnId:null})
    const source='合成同事需要你帮忙：\n核对实验条件。\n\n可以联系对方沟通。这条请求不会自动把任务分配给你。'
    const requests=['测试','这是什么任务','本轮上下文是怎么算的','只回复 1']
    for(const query of requests){
      const addressed=address([agents[0]!],query),text=addressed.text+'\n\n> 引用 合成助手：\n'+source.split('\n').map(v=>'> '+v).join('\n')
      const sent=await s.call('sendChatMessage',{...addressed,text,intent:'ask_agent',agentContactId:agents[0]!.id,budget:{maxTokens:16000,maxSeconds:90}},{id:group.id})
      expect(sent.status,sent.raw).toBe(201)
      let captured:Parameters<ModelCall>[0]|undefined
      expect(await new ChatWorker(s.db,s.config,async input=>{captured=input;return {text:JSON.stringify({answer:'这是一条协助请求，尚未自动分配任务。',requests:[]}),failure:null,inputTokens:100,outputTokens:80,elapsedMs:10}}).tick()).toBe(true)
      expect(captured).toBeDefined();expect(captured!.maxTokens).toBe(4096)
      const p=JSON.parse(captured!.prompt);expect(p.currentRequest.messageIds).toEqual([sent.value.data.message.id]);expect(modelMessages(p).at(-1)!.text).toBe(text);expect(p.context).toBeUndefined()
      expect(chatInputTokenBound(captured!.system,captured!.prompt)+captured!.maxTokens).toBeLessThanOrEqual(16000)
      expect((await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data).toMatchObject({status:'succeeded',budget:{maxTokens:16000,maxSeconds:90}})
    }
    expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n).toBe(0)
  })

  it('shares one group assistant status without exposing requester controls; exact replay never dispatches twice',async()=>{
 const s=await setup(),{group,agents}=await colleagueGroup(s),body={...address(agents),intent:'ask_agent',agentContactIds:agents.map(c=>c.id),budget},key=randomUUID();
 const sent=await s.call('sendChatMessage',body,{id:group.id},0,'',key);expect(sent.status,sent.raw).toBe(201);expect(sent.value.data.turns).toHaveLength(1);expect(sent.value.data.turn.budget).toEqual(budget);
 await new ChatWorker(s.db,s.config,model(reply('合成群回复'))).tick();
 const statuses=await s.call('chatMessageAgentStatuses',null,{id:group.id,messageId:sent.value.data.message.id},1);expect(statuses.value.data.requests).toHaveLength(1);expect(statuses.value.data.requests[0].status).toBe('succeeded');expect(statuses.raw).not.toContain('budget');
 expect((await s.call('sendChatMessage',body,{id:group.id},0,'',key)).value.data.turn.id).toBe(sent.value.data.turn.id);
 expect(s.db.prepare('SELECT count(*) n FROM chat_turns WHERE conversation_id=?').get(group.id)!.n).toBe(1);
 expect((await s.call('chatConversationContacts',null,{id:group.id},2)).status).toBe(404);
})
  it('rejects multiple/foreign assistants atomically before writing a group input',async()=>{
 const s=await setup(),{group,agents}=await colleagueGroup(s),other=s.agent('member_A'),targets=[agents[0]!,other];
 const count=()=>s.db.prepare('SELECT count(*) n FROM chat_messages WHERE conversation_id=?').get(group.id)!.n,before=count();
 const bad=await s.call('sendChatMessage',{...address(targets),intent:'ask_agent',agentContactIds:targets.map(c=>c.id),budget},{id:group.id});
 expect(bad.value.error.code).toBe('GROUP_AGENT_NOT_ALLOWED');expect(count()).toBe(before);
 expect((await s.call('sendChatMessage',{...address([other]),intent:'ask_agent',agentContactId:other.id,budget},{id:group.id})).status).toBe(422);
 expect(count()).toBe(before);
})
  it('keeps singular calls compatible and preserves explicit low budgets instead of pretending a reply succeeded',async()=>{
    const s=await setup(),{group,agents}=await colleagueGroup(s)
    const sent=await s.call('sendChatMessage',{...address([agents[0]!]),intent:'ask_agent',agentContactId:agents[0]!.id,budget:{maxTokens:1,maxSeconds:10}},{id:group.id})
    expect(sent.status,sent.raw).toBe(201);expect(sent.value.data.turns).toBeUndefined()
    await new ChatWorker(s.db,s.config,model(reply())).tick()
    const own=(await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data
    expect(own).toMatchObject({failure:'BUDGET_EXCEEDED',budget:{maxTokens:1,maxSeconds:10}})
    const other=(await s.call('chatMessageAgentStatuses',null,{id:group.id,messageId:sent.value.data.message.id},1)).value.data.requests[0]
    expect(other.failure).toBe('BUDGET_EXCEEDED');expect(other.budget).toBeUndefined();expect(other.allowedActions).toBeUndefined()
  })
  it('activating a private task does not create an assistant-only group',async()=>{
 const s=await setup(),agent=(await s.call('createPersonalAgent',groupProfile)).value.data;
 const proposed=(await s.call('createPersonalWorkTask',{title:'个人合成事项',goal:'本机工作',contactIds:[agent.id],agentContactId:agent.id})).value.data;
 const active=await s.call('activatePersonalWorkTask',{expectedVersion:proposed.version},{id:proposed.id});expect(active.status,active.raw).toBe(200);
 expect(active.value.data.conversationId).toBeNull();
 expect(s.db.prepare("SELECT count(*) n FROM chat_conversations WHERE kind='group'").get()!.n).toBe(0);
})
})

describe('CHAT1 real service with synthetic ModelCall', {timeout:15000}, () => {
  it('reconciles active turns across accounts with long terminal history', {timeout: 60000}, async () => {
    const s = await setup()
    const pending: { id: string; owner: string }[] = []
    for (const [index, account] of s.accounts.entries()) {
      const conversation = (await s.call('personalConversation', {}, {}, index)).value.data.conversation
      const sent = await s.ask(conversation.id, s.agent(account.memberId).id, [], '合成历史中的参考请求', index)
      // Build the history from actual legacy turn/request documents. These
      // synthetic terminal rows are outside the reconciliation sweep.
      transaction(s.db, () => s.db.prepare(`WITH RECURSIVE history(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<2000
      ) INSERT INTO chat_turns(id, conversation_id, owner_id, root_id, status, request_json, document)
        SELECT id||'-history-'||n, conversation_id, owner_id, id||'-history-'||n, 'succeeded', request_json,
          json_set(document,'$.id',id||'-history-'||n,'$.status','succeeded')
        FROM history, chat_turns WHERE id=?`).run(sent.turn.id))
      pending.push({ id: sent.turn.id, owner: account.memberId })
      for (let extra = 1; extra < 4; extra++) {
        const next = await s.ask(conversation.id, s.agent(account.memberId).id, [], `合成排队${extra}`, index)
        pending.push({ id: next.turn.id, owner: account.memberId })
      }
    }
    const benchmark = process.env.DEEPCHAT_CHAT_RECONCILE_BENCH === '1'
    if (benchmark) {
      const plan = (sql: string) => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail)
      console.log('CHAT_RECONCILE_PLAN', JSON.stringify({ active: plan("SELECT * FROM chat_turns WHERE status IN ('queued','running')"),
        attempts: plan("SELECT turn_id,usage_json FROM chat_attempts WHERE root_id='synthetic'"),
        latest: plan("SELECT id FROM chat_turns WHERE root_id='synthetic' ORDER BY rowid DESC LIMIT 1") }))
    }
    const prepare = vi.spyOn(s.db, 'prepare')
    try {
      const elapsed = []
      for (let run = 0; run < (benchmark ? 8 : 1); run++) {
        const started = performance.now()
        transaction(s.db, () => reconcileChat(s.db, s.config))
        elapsed.push(performance.now() - started)
      }
      if (benchmark) console.log('CHAT_RECONCILE_BENCH', JSON.stringify({ active: pending.length, terminal: 6000,
        preparedStatementsPerRun: prepare.mock.calls.length / elapsed.length,
        medianMs: elapsed.sort((a,b) => a-b)[Math.floor(elapsed.length / 2)] }))
      expect(prepare.mock.calls.some(([sql]) => /INSERT INTO chat_contact_profiles/.test(sql))).toBe(false)
    } finally { prepare.mockRestore() }
    expect(s.db.prepare("SELECT count(*) n FROM chat_turns WHERE status='queued'").get()?.n).toBe(pending.length)
    const expired = pending[0]!, revoked = pending.find(item => item.owner === s.accounts[1]!.memberId)!
    s.db.prepare("UPDATE chat_turns SET status='running',fence=3,lease_owner='expired',lease_until=0,document=json_set(document,'$.status','running') WHERE id=?").run(expired.id)
    transaction(s.db, () => reconcileChat(s.db, s.config))
    const status = (id: string) => s.db.prepare('SELECT status,fence,lease_owner,lease_until,json_extract(document,\'$.failure\') failure FROM chat_turns WHERE id=?').get(id)
    expect(status(expired.id)).toMatchObject({ status:'interrupted', fence:4, lease_owner:null, lease_until:null, failure:'LEASE_EXPIRED_USAGE_UNCERTAIN' })
    expect(s.db.prepare("SELECT count(*) n FROM chat_turns WHERE status='queued'").get()?.n).toBe(11)
    s.db.prepare('UPDATE auth_accounts SET disabled=1 WHERE member_id=?').run(revoked.owner)
    transaction(s.db, () => reconcileChat(s.db, s.config))
    expect(status(revoked.id)).toMatchObject({ status:'cancelled', fence:1, lease_owner:null, lease_until:null, failure:'AUTHORITY_CHANGED' })
    // Disabling a peer also changes the shared lab's coordinator roster;
    // queued prompts carrying the previous roster version must be fenced.
    for (const item of pending.filter(item => item.id !== expired.id && item.owner !== revoked.owner)) {
      expect(status(item.id)).toMatchObject({ status:'cancelled', fence:1, failure:'INPUT_CHANGED' })
    }
    expect(s.db.prepare("SELECT count(*) n FROM chat_turns WHERE status='succeeded'").get()?.n).toBe(6000)
    expect(s.db.prepare("SELECT count(*) n FROM chat_turns WHERE status='queued'").get()?.n).toBe(0)
  })
  it('initializes a missing legacy contact profile while preserving stored custom fields', async () => {
    const s = await setup()
    const chat = new ChatService(serviceFor(s.db, 'member_A', s.config).c, s.config)
    const coordinator = s.agent('member_A').id
    const human = s.human('member_A').id
    s.db.prepare('DELETE FROM chat_contact_profiles WHERE contact_id=?').run(human)
    expect(transaction(s.db, () => chat.directory.profile(human))).toMatchObject({ role: 'human', version: 1 })
    s.db.prepare('UPDATE chat_contact_profiles SET display_name=?,personality=?,version=5 WHERE contact_id=?').run('自定义合成名称','自定义合成偏好',coordinator)
    expect(transaction(s.db, () => chat.directory.profile(coordinator))).toMatchObject({ role:'coordinator', displayName:'自定义合成名称', personality:'自定义合成偏好', version:5 })
    expect(transaction(s.db, () => chat.directory.profile(coordinator))).toMatchObject({ displayName:'自定义合成名称', version:5 })
  })
  it('coordinates an accepted lab human through a real proposal and direct group membership, without personal memory in group model inputs',async()=>{
    const s=await setup();await s.connect(s.human('member_B').id)
    await s.call('createPersonalMemory',{topic:'回复方式',content:'OWNER_PERSONAL_PREF_NOT_GROUP',scope:'general'})
    const text='请安排和已添加的同事一起整理材料',sent=(await s.call('agentChatMessage',{text},{id:s.personal.id})).value.data
    const output={kind:'collaborate',answer:'先确认任务建议，同事仍需接受邀请。',group:{title:'合成协作',contactIds:[s.human('member_B').id],sharedContext:{selectedText:text,artifactRefs:[]},plan:{labId:'lab_synthetic',goal:text,proposedItems:[{id:'organize',title:'整理材料',goal:'整理提供文字',deliverable:'文字清单',acceptanceCriteria:'清单可检查',allocation:{kind:'invitation',memberId:'member_B'},dependencies:[],schedule,inputArtifactIds:[],budget:null}],unresolvedQuestions:[]}}}
    await new ChatWorker(s.db,s.config,async input=>{const p=JSON.parse(input.prompt);expect(p.collaboratingHumans.map((v:{id:string})=>v.id)).toContain(s.human('member_B').id);expect(p.collaboratingHumans.map((v:{id:string})=>v.id)).not.toContain(s.human('member_C').id);return {text:JSON.stringify(output),failure:null,inputTokens:100,outputTokens:200,elapsedMs:20}}).tick()
    const turn=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data;expect(turn.status).toBe('succeeded');expect(turn.assistantReceipt).toMatchObject({kind:'collaborate',planId:expect.any(String),actionIds:[expect.any(String)]})
    expect(s.db.prepare("SELECT count(*) n FROM chat_conversations WHERE kind='group'").get()!.n).toBe(0)
    const action=(await s.call('chatActions',null,{id:s.personal.id})).value.data[0]
    const decided=await s.call('decideChatAction',{expectedVersion:action.version,expectedConversationVersion:s.personal.version,decision:'confirm'},{id:action.id});expect(decided.status,decided.raw).toBe(200)
    const group=(await s.call('chatConversation',null,{id:decided.value.data.conversationId})).value.data
    expect(group.members.find((m:{contactId:string})=>m.contactId===s.human('member_B').id).status).toBe('joined')
    expect((await s.call('chatConversation',null,{id:group.id},1)).status).toBe(200)
    await s.ask(group.id,`group_assistant_${group.id}`,[],'合成群讨论')
    await new ChatWorker(s.db,s.config,async input=>{expect(input.prompt).not.toContain('OWNER_PERSONAL_PREF_NOT_GROUP');return {text:JSON.stringify(reply()),failure:null,inputTokens:100,outputTokens:200,elapsedMs:20}}).tick()
  })
  it.each([1,2])('reserves total budget for short chat with %i UUID members and keeps measured usage',async memberCount=>{
    const s=await setup(true,memberCount),total={maxTokens:4000,maxSeconds:30}
    const sent=(await s.call('sendChatMessage',{text:'hello 在吗',intent:'ask_agent',agentContactId:s.agent(s.accounts[0]!.memberId).id,budget:total},{id:s.personal.id})).value.data
    // Even the conservative byte upper bound for this complete JSON fits the
    // provider cap: the fixture cannot pretend a truncated response succeeded.
    const text=JSON.stringify(reply('Here.')),outputTokens=Buffer.byteLength(text,'utf8')
    let called=false
    await new ChatWorker(s.db,s.config,async input=>{
      called=true;const bound=chatInputTokenBound(input.system,input.prompt)
      expect(input.system).toContain(researchConversationPolicy)
      expect(bound+input.maxTokens).toBeLessThanOrEqual(total.maxTokens);expect(input.maxTokens).toBeGreaterThanOrEqual(64)
      expect(input.maxTokens).toBeLessThan(total.maxTokens);expect(input.system.length).toBeLessThan(3000);expect(outputTokens).toBeLessThanOrEqual(input.maxTokens)
      return {text,failure:null,inputTokens:500,outputTokens,elapsedMs:10}
    }).tick()
    const turn=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
    expect(called,JSON.stringify({failure:turn.failure})).toBe(true)
    expect(turn).toMatchObject({status:'succeeded',budget:total,usage:{inputTokens:500,outputTokens},remainingBudget:{maxTokens:total.maxTokens-500-outputTokens,maxSeconds:29}})
  })
  it.each(['tight','total_overflow','output_cap_overflow','unknown_usage'] as const)('fails closed for %s without saving an AI answer and retains actual usage',async kind=>{
    const s=await setup(true,1),total={maxTokens:kind==='tight'?1000:4000,maxSeconds:30}
    const sent=await s.call('sendChatMessage',{text:'hello 在吗',intent:'ask_agent',agentContactId:s.agent(s.accounts[0]!.memberId).id,budget:total},{id:s.personal.id})
    expect(sent.status,sent.raw).toBe(201)
    let called=false,actual:{inputTokens:number|null;outputTokens:number;elapsedMs:number}|null=null
    await new ChatWorker(s.db,s.config,async input=>{
      called=true;actual={inputTokens:kind==='unknown_usage'?null:kind==='total_overflow'?7360:10,outputTokens:kind==='total_overflow'?763:kind==='output_cap_overflow'?input.maxTokens+1:40,elapsedMs:10}
      return {text:JSON.stringify(reply('UNACCEPTED_SYNTHETIC_ANSWER')),failure:null,...actual}
    }).tick()
    const turn=(await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data
    expect(called).toBe(kind!=='tight');expect(turn.status).toBe('failed')
    expect(turn.failure).toBe(kind==='unknown_usage'?'MODEL_FAILED':'BUDGET_EXCEEDED');expect(turn.outputMessageId).toBeNull()
    expect(turn.budget).toEqual(total)
    expect((await s.call('chatMessages',null,{id:s.personal.id})).raw).not.toContain('UNACCEPTED_SYNTHETIC_ANSWER')
    expect(s.db.prepare('SELECT count(*) n FROM chat_attempts').get()!.n).toBe(kind==='tight'?0:1)
    if(kind==='tight')expect(turn.usage).toBeNull()
    else expect(turn.usage).toMatchObject(actual!)
    if(kind==='unknown_usage'||kind==='total_overflow'){expect(turn.remainingBudget).toBeNull();expect(turn.allowedActions).not.toContain('retry')}
  })
  it('keeps eight short historical messages and dispatches two successive UUID/Chinese-name chats within the default total budget',async()=>{
    const s=await setup(true,2),agent=s.agent(s.accounts[0]!.memberId),human=s.human(s.accounts[0]!.memberId),history:string[]=[],total={maxTokens:4000,maxSeconds:90}
    for(let i=0;i<4;i++){
      const question=`历史问题${i}：在吗？`,answer=`历史回复${i}：我在。`
      const old=await s.call('sendChatMessage',{text:question,intent:'ask_agent',agentContactId:agent.id,budget},{id:s.personal.id})
      expect(old.status,old.raw).toBe(201);await new ChatWorker(s.db,s.config,model(reply(answer))).tick()
      expect((await s.call('chatTurn',null,{id:old.value.data.turn.id})).value.data.status).toBe('succeeded');history.push(question,answer)
    }
    for(let i=0;i<2;i++){
      const text=`连续测试${i}：只回复可以继续。`,answer='可以继续。',json=JSON.stringify(reply(answer))
      const sent=await s.call('sendChatMessage',{text,intent:'ask_agent',agentContactId:agent.id,budget:total},{id:s.personal.id})
      expect(sent.status,sent.raw).toBe(201);let called=false,inspectionError:unknown
      await new ChatWorker(s.db,s.config,async input=>{
        called=true;const prompt=JSON.parse(input.prompt),messages=modelMessages(prompt),reserve=chatInputTokenBound(input.system,input.prompt)
        try {
        expect(messages.map(m=>m.text)).toEqual([...history,text])
        expect(messages[0]!.senderContactId).toBe(human.id);expect(messages[1]!.senderContactId).toBe(agent.id)
        expect(messages.at(-1)!.senderContactId).toBe(human.id)
        expect(input.system).not.toContain('invite_task');expect(input.system).not.toContain('run_task')
        expect(input.system).toContain('Group=');expect(input.system).toContain('expanded stable IDs')
        expect(input.maxTokens).toBeGreaterThanOrEqual(300);expect(Buffer.byteLength(json,'utf8')).toBeLessThanOrEqual(input.maxTokens)
        expect(reserve+input.maxTokens).toBeLessThanOrEqual(4000)
        } catch(error){inspectionError=error;throw error}
        // Synthetic provider usage includes reasoning allowance, not just the
        // visible JSON bytes. This is not a live-provider success assertion.
        return {text:json,failure:null,inputTokens:800,outputTokens:245,elapsedMs:10}
      }).tick()
      if(inspectionError)throw inspectionError
      const turn=(await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data
      const diagnostic=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.value.data.turn.id)!.request_json))
      expect(called,JSON.stringify({failure:turn.failure,input:diagnostic.modelInputDiagnostic})).toBe(true)
      expect(turn).toMatchObject({status:'succeeded',budget:total,usage:{inputTokens:800,outputTokens:245},remainingBudget:{maxTokens:2955,maxSeconds:89}})
      history.push(text,answer)
    }
  })
  it('deducts normalized cached input from the original total allowance and retry remainder',async()=>{
    const s=await setup(true,1),total={maxTokens:4000,maxSeconds:90},agent=s.agent(s.accounts[0]!.memberId)
    const sent=await s.call('sendChatMessage',{text:'缓存用量合成检查',intent:'ask_agent',agentContactId:agent.id,budget:total},{id:s.personal.id})
    expect(sent.status,sent.raw).toBe(201)
    // Runtime's real-adapter gate proves these disjoint counts are normalized;
    // the worker contract receives aggregate input, never uncached input alone.
    const inputTokens=233+640+128,outputTokens=100
    await new ChatWorker(s.db,s.config,async()=>({text:'',failure:'synthetic_after_usage_failure',inputTokens,outputTokens,elapsedMs:10})).tick()
    const failed=(await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data
    expect(failed).toMatchObject({status:'failed',budget:total,usage:{inputTokens:1001,outputTokens:100},remainingBudget:{maxTokens:2899,maxSeconds:89},allowedActions:['retry']})
    const retried=await s.call('retryChatTurn',{expectedVersion:failed.version,budget:failed.remainingBudget},{id:failed.id})
    expect(retried.status,retried.raw).toBe(202)
    const retryText=JSON.stringify(reply('Here.')),retryOutput=Buffer.byteLength(retryText,'utf8')
    let retryCap=0
    await new ChatWorker(s.db,s.config,async input=>{
      retryCap=input.maxTokens
      expect(chatInputTokenBound(input.system,input.prompt)+input.maxTokens).toBeLessThanOrEqual(2899)
      expect(retryOutput).toBeLessThanOrEqual(input.maxTokens)
      return {text:retryText,failure:null,inputTokens,outputTokens:retryOutput,elapsedMs:10}
    }).tick()
    const finished=(await s.call('chatTurn',null,{id:retried.value.data.id})).value.data
    const diagnostic=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(retried.value.data.id)!.request_json))
    expect(finished,JSON.stringify({failure:finished.failure,retryCap,input:diagnostic.modelInputDiagnostic})).toMatchObject({status:'succeeded',budget:total,usage:{inputTokens:1001,outputTokens:retryOutput},remainingBudget:{maxTokens:4000-1101-1001-retryOutput,maxSeconds:89}})
    expect(s.db.prepare('SELECT usage_json FROM chat_attempts').all().map(row=>JSON.parse(String(row.usage_json)))).toEqual([
      expect.objectContaining({inputTokens:1001,outputTokens:100}),expect.objectContaining({inputTokens:1001,outputTokens:retryOutput})
    ])
  })
  it('persists owned Agent profiles and authorizes consultation and human requests independently',async()=>{
    const s=await setup(),body={displayName:'合成文献助理',introduction:'整理合成文献',capabilityDescription:'方法介绍，不是已验证工具',personality:'先列证据再给结论'},key=randomUUID()
    const created=await s.call('createPersonalAgent',body,{},0,'',key);expect(created.status,created.raw).toBe(201)
    const specialist=created.value.data as Contact;expect(specialist.profile).toMatchObject({role:'specialist',personality:body.personality,version:1});expect(specialist.relationship.status).toBe('own')
    expect((await s.call('createPersonalAgent',body,{},0,'',key)).value.data.id).toBe(specialist.id)
    expect(s.db.prepare("SELECT count(*) n FROM chat_contacts WHERE kind='personal_agent' AND principal<>owner_id").get()!.n).toBe(1)
    const outsider=await s.call('chatContact',null,{id:specialist.id},1)
    expect(outsider.value.data.allowedActions).not.toContain('request')
    expect((await s.call('createDirectConversation',{contactId:specialist.id},{},1)).status).toBe(403)
    expect((await s.call('requestContact',{}, {id:specialist.id},1)).status).toBe(403)
    expect((await s.call('updateAgentConsultation',{expectedVersion:0,mode:'free'},{id:specialist.id},1)).status).toBe(403)
    const bDirect=await s.openConsultation(specialist.id)
    expect((await s.call('chatConversation',null,{id:bDirect.id})).status).toBe(404)
    const aDirect=(await s.call('createDirectConversation',{contactId:specialist.id})).value.data as Conversation
    expect(aDirect.id).not.toBe(bDirect.id)
    expect((await s.call('updateContactProfile',{...body,displayName:'越权名称',expectedVersion:1},{id:specialist.id},1)).status).toBe(403)
    expect((await s.call('updateContactProfile',{...body,displayName:'更新助理',expectedVersion:1},{id:specialist.id})).value.data.profile.version).toBe(2)
    expect((await s.call('updateContactProfile',{...body,expectedVersion:1},{id:specialist.id})).value.error.code).toBe('VERSION_CONFLICT')
    const humanBody={...body,displayName:'更新真人A'}
    expect((await s.call('updateContactProfile',{...humanBody,expectedVersion:1},{id:s.human('member_A').id})).status).toBe(200)
    expect(s.db.prepare("SELECT display_name FROM members WHERE id='member_A'").get()!.display_name).toBe('更新真人A')
    expect((await s.call('createDirectConversation',{contactId:s.human('member_C').id})).status).toBe(403)
    const humanRequest=(await s.call('requestContact',{}, {id:s.human('member_C').id})).value.data.relationship
    expect(humanRequest.status).toBe('pending_outbound')
    expect((await s.call('requestContact',{}, {id:s.human('member_C').id})).value.data.relationship.requestId).toBe(humanRequest.requestId)
    expect((await s.call('decideContactRequest',{expectedVersion:humanRequest.version,decision:'accept'},{id:humanRequest.requestId})).status).toBe(403)
    expect((await s.call('decideContactRequest',{expectedVersion:humanRequest.version,decision:'accept'},{id:humanRequest.requestId},1)).status).toBe(404)
    expect((await s.call('decideContactRequest',{expectedVersion:humanRequest.version,decision:'decline'},{id:humanRequest.requestId},2)).value.data.status).toBe('declined')
    expect((await s.call('createDirectConversation',{contactId:s.human('member_C').id})).status).toBe(403)
    await s.connect(s.human('member_C').id)
    expect((await s.call('chatContact',null,{id:s.human('member_A').id},2)).value.data.relationship.status).toBe('accepted')
    const publicRequest=await s.call('requestContact',{}, {id:s.publicAgent.id},1);expect(publicRequest.value.data.relationship.status).toBe('accepted')
    expect((await s.call('createDirectConversation',{contactId:s.publicAgent.id},{},1)).status).toBe(200)
    const coordinator=(await s.call('personalConversation',{})).value.data.agent as Contact;expect(coordinator.profile.role).toBe('coordinator')
    expect((await s.call('chatContacts',null,{},1,'?view=mine')).value.data.some((contact:Contact)=>contact.id===specialist.id)).toBe(false)
  })

  it('version-controls private and shared memories and rechecks active/mine/pending filters on saved cursors',async()=>{
    const s=await setup(),scope={scope:'private_agent',scopeId:s.agent('member_A').id},first=(await s.call('createChatMemory',{...scope,content:'第一条',source:'人工保存'})).value.data
    const second=(await s.call('createChatMemory',{...scope,content:'第二条',source:null})).value.data
    const query=`?scope=private_agent&scopeId=${scope.scopeId}&limit=1`,page=await s.call('chatMemories',null,{},0,query),remaining=[first,second].find(memory=>memory.id!==page.value.data[0].id)!
    expect(page.value.nextCursor).toBeTruthy()
    expect((await s.call('revokeChatMemory',{expectedVersion:remaining.version},{id:remaining.id})).value.data.status).toBe('revoked')
    expect((await s.call('chatMemories',null,{},0,`${query}&cursor=${page.value.nextCursor}`)).value.data).toEqual([])
    const active=[first,second].find(memory=>memory.id!==remaining.id)!,revised=await s.call('reviseChatMemory',{expectedVersion:1,content:'修订内容',source:null},{id:active.id})
    expect(revised.value.data.version).toBe(2)
    expect((await s.call('reviseChatMemory',{expectedVersion:1,content:'过期',source:null},{id:active.id})).value.error.code).toBe('VERSION_CONFLICT')
    expect((await s.call('chatMemoryHistory',null,{id:active.id})).value.data.revisions.map((memory:{content:string})=>memory.content)).toEqual([active.content,'修订内容'])
    expect((await s.call('chatMemories',null,{},1,query)).status).toBe(404)
    expect((await s.call('chatMemoryHistory',null,{id:active.id},1)).status).toBe(404)
    const created=await s.groupProposal(),groupId=created.group.id
    const shared=(await s.call('createChatMemory',{scope:'conversation',scopeId:groupId,content:'群共同记忆',source:null})).value.data
    // Directly added members can read group-scoped memory immediately, but the
    // owner-only edit authority is unchanged.
    expect((await s.call('chatMemories',null,{},1,`?scope=conversation&scopeId=${groupId}`)).value.data[0].allowedActions).toEqual([])
    expect((await s.call('reviseChatMemory',{expectedVersion:1,content:'非owner修改',source:null},{id:shared.id},1)).status).toBe(403)
    // Requests and contact lists are also live-filtered on saved ID snapshots.
    await s.call('requestContact',{}, {id:s.human('member_B').id});await s.call('requestContact',{}, {id:s.human('member_C').id})
    const requests=await s.call('contactRequests',null,{},0,'?limit=1'),all=(await s.call('contactRequests',null,{},0)).value.data,next=all.find((request:{id:string})=>request.id!==requests.value.data[0].id)
    await s.call('decideContactRequest',{expectedVersion:next.version,decision:'accept'},{id:next.id},next.deciderMemberId==='member_B'?1:2)
    expect((await s.call('contactRequests',null,{},0,`?limit=1&cursor=${requests.value.nextCursor}`)).value.data).toEqual([])
    await s.connect(s.human('member_B').id);await s.connect(s.human('member_C').id)
    const mine=await s.call('chatContacts',null,{},0,'?view=mine&limit=1'),toRevoke=(await s.call('chatContact',null,{id:s.human('member_B').id})).value.data
    await s.call('revokeContact',{expectedVersion:toRevoke.relationship.version},{id:toRevoke.id})
    let cursor=mine.value.nextCursor;const later:Contact[]=[]
    while(cursor){const page=await s.call('chatContacts',null,{},0,`?view=mine&limit=1&cursor=${cursor}`);later.push(...page.value.data);cursor=page.value.nextCursor}
    expect(later.some(contact=>contact.id===toRevoke.id)).toBe(false)
  })

  it('actually injects stable agent profile and permitted persistent memories after history truncation while isolating other-user/group scopes',async()=>{
    const s=await setup(),profile={displayName:'证据助理',introduction:'INTRO_SENTINEL',capabilityDescription:'CAPABILITY_SENTINEL',personality:'PERSONALITY_SENTINEL'},specialist=(await s.call('createPersonalAgent',profile)).value.data as Contact
    const ownerDirect=(await s.call('createDirectConversation',{contactId:specialist.id})).value.data as Conversation
    await s.call('createChatMemory',{scope:'private_agent',scopeId:specialist.id,content:'OWNER_PRIVATE_MEMORY_SENTINEL',source:'持续记忆'})
    await s.call('createChatMemory',{scope:'conversation',scopeId:ownerDirect.id,content:'OWNER_DIRECT_MEMORY_SENTINEL',source:null})
    await s.call('sendChatMessage',{text:'TRUNCATED_OWNER_HISTORY_SENTINEL'},{id:ownerDirect.id})
    for(let i=0;i<21;i++)await s.call('sendChatMessage',{text:`合成截断窗口${i}`},{id:ownerDirect.id})
    await s.ask(ownerDirect.id,specialist.id)
    await new ChatWorker(s.db,s.config,async(input,signal,credential)=>{
      const prompt=JSON.parse(input.prompt);expect(prompt.requestedAgent.profile).toMatchObject({role:'specialist',personality:profile.personality,capabilityDescription:profile.capabilityDescription})
      expect(prompt.memories.map((memory:{content:string})=>memory.content)).toEqual(expect.arrayContaining(['OWNER_PRIVATE_MEMORY_SENTINEL','OWNER_DIRECT_MEMORY_SENTINEL']))
      expect(input.prompt).not.toContain('TRUNCATED_OWNER_HISTORY_SENTINEL');expect(prompt.requestedAgent.relationship).toBeUndefined();expect(prompt.contactColumns).not.toContain('relationship');expect(prompt.contactColumns).not.toContain('allowedActions')
      return model(reply())(input,signal,credential)
    }).tick()
    const otherDirect=await s.openConsultation(specialist.id)
    expect((await s.call('createChatMemory',{scope:'conversation',scopeId:otherDirect.id,content:'OTHER_DIRECT_MEMORY_SENTINEL',source:null},{},1)).status).toBe(403)
    const consultation=await s.ask(otherDirect.id,specialist.id,[],'其他成员问题',1)
    expect(await new ChatWorker(s.db,s.config,async(input,_signal,credential)=>{
      expect(input.prompt).toContain('PERSONALITY_SENTINEL');expect(input.prompt).not.toMatch(/OWNER_PRIVATE_MEMORY_SENTINEL|OWNER_DIRECT_MEMORY_SENTINEL|OTHER_DIRECT_MEMORY_SENTINEL/)
      expect(credential.apiKey).toBe('synthetic-consultation-model')
      return {text:'合成咨询回复',failure:null,inputTokens:12,outputTokens:10,elapsedMs:20}
    }).tick()).toBe(true)
    expect((await s.call('chatTurn',null,{id:consultation.turn.id},1)).value.data.status).toBe('succeeded')
    const created=await s.groupProposal([specialist.id]),groupId=created.group.id
    await s.call('createChatMemory',{scope:'conversation',scopeId:groupId,content:'GROUP_SHARED_MEMORY_SENTINEL',source:null})
    await s.ask(groupId,`group_assistant_${groupId}`)
    await new ChatWorker(s.db,s.config,async(input,signal,credential)=>{expect(input.prompt).toContain('GROUP_SHARED_MEMORY_SENTINEL');expect(input.prompt).not.toContain('OWNER_PRIVATE_MEMORY_SENTINEL');expect(input.prompt).not.toContain('OWNER_DIRECT_MEMORY_SENTINEL');expect(input.prompt).not.toContain('OTHER_DIRECT_MEMORY_SENTINEL');return model(reply())(input,signal,credential)}).tick()
  })

  it('fences queued and late profile/memory results and preserves history when consultation closes',async()=>{
    const s=await setup(),profile={displayName:'迟到验收助理',introduction:'',capabilityDescription:'',personality:'原设定'},agent=(await s.call('createPersonalAgent',profile)).value.data as Contact,direct=(await s.call('createDirectConversation',{contactId:agent.id})).value.data as Conversation
    const memory=(await s.call('createChatMemory',{scope:'private_agent',scopeId:agent.id,content:'原记忆',source:null})).value.data
    const queued=await s.ask(direct.id,agent.id)
    await s.call('reviseChatMemory',{expectedVersion:1,content:'新记忆',source:null},{id:memory.id})
    expect((await s.call('chatTurn',null,{id:queued.turn.id})).value.data).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',outputMessageId:null})
    const runningTurn=await s.ask(direct.id,agent.id);let start!:()=>void,finish!:(result:Awaited<ReturnType<ModelCall>>)=>void
    const began=new Promise<void>(resolve=>{start=resolve}),pending=new Promise<Awaited<ReturnType<ModelCall>>>(resolve=>{finish=resolve}),running=new ChatWorker(s.db,s.config,async()=>{start();return pending}).tick();await began
    await s.call('updateContactProfile',{...profile,personality:'新设定',expectedVersion:1},{id:agent.id})
    finish({text:JSON.stringify(reply('LATE_PROFILE_RESULT_SENTINEL')),failure:null,inputTokens:12,outputTokens:34,elapsedMs:20});await running
    expect((await s.call('chatTurn',null,{id:runningTurn.turn.id})).value.data).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED',usage:{inputTokens:12,outputTokens:34}})
    expect((await s.call('chatMessages',null,{id:direct.id})).raw).not.toContain('LATE_PROFILE_RESULT_SENTINEL')
    const bDirect=await s.openConsultation(agent.id),key=randomUUID(),sendBody={text:'撤权前问题',intent:'ask_agent',agentContactId:agent.id,budget}
    const sent=await s.call('sendChatMessage',sendBody,{id:bDirect.id},1,'',key)
    expect(sent.status,sent.raw).toBe(201)
    expect((await s.call('updateAgentConsultation',{expectedVersion:1,mode:'closed'},{id:agent.id})).status).toBe(200)
    expect((await s.call('chatConversation',null,{id:bDirect.id},1)).status).toBe(200)
    expect((await s.call('sendChatMessage',sendBody,{id:bDirect.id},1,'',key)).status).toBe(403)
    const saved=JSON.parse(String(s.db.prepare('SELECT document FROM chat_turns WHERE id=?').get(sent.value.data.turn.id)!.document));expect(saved).toMatchObject({status:'cancelled',failure:'AUTHORITY_CHANGED'})
  })

  it('migrates existing 013 human pairs to accepted contacts and retains agent/profile/memory over real HTTP restart',async()=>{
    const s=await setup(false);await s.connect(s.human('member_B').id)
    const direct=(await s.call('createDirectConversation',{contactId:s.human('member_B').id})).value.data as Conversation
    await s.call('sendChatMessage',{text:'旧013真人聊天'},{id:direct.id});await s.call('updateChatPreferences',{expectedVersion:1,pinned:true},{id:direct.id})
    s.db.prepare('UPDATE chat_conversations SET scope_key=? WHERE id=?').run('direct:lab_synthetic:member_A:member_B',direct.id)
    const previous=s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(direct.id)!.document
    s.db.exec(rewindCompanionMigrations+'DROP TABLE IF EXISTS agent_consultations; DELETE FROM schema_migrations WHERE version=43; DROP TABLE IF EXISTS assistant_greetings; DELETE FROM schema_migrations WHERE version=42; DROP TABLE IF EXISTS assistant_topic_curator_jobs; DROP TABLE IF EXISTS assistant_topic_revisions; DROP TABLE IF EXISTS assistant_topics; DELETE FROM schema_migrations WHERE version=41; DROP TABLE IF EXISTS assistant_project_events; DROP TABLE IF EXISTS assistant_project_commitments; DROP TABLE IF EXISTS assistant_projects; DELETE FROM schema_migrations WHERE version=40; DROP VIEW IF EXISTS assistant_memory_index; DROP TABLE IF EXISTS assistant_memory_compression_jobs; DROP TABLE IF EXISTS assistant_memory_revisions; DROP TABLE IF EXISTS assistant_memories; DELETE FROM schema_migrations WHERE version>=37; DROP TABLE IF EXISTS assistant_feedback; DROP TABLE IF EXISTS group_dialogue_preferences; DELETE FROM schema_migrations WHERE version=36; DROP TABLE IF EXISTS group_notices; DROP TABLE IF EXISTS group_governance_events; DROP TABLE IF EXISTS group_retired_agents; DELETE FROM schema_migrations WHERE version=35; DROP TABLE IF EXISTS personal_work_rule_revisions; DROP TABLE IF EXISTS personal_work_rules; DELETE FROM schema_migrations WHERE version=34; DROP TABLE IF EXISTS team_library_repositories; DELETE FROM schema_migrations WHERE version=33; DROP TABLE IF EXISTS library_index_entries; DELETE FROM schema_migrations WHERE version=32; DROP TABLE task_handoffs; DELETE FROM schema_migrations WHERE version=31; DROP TABLE team_work; DROP TABLE work_executions; DROP TABLE work_devices; DELETE FROM schema_migrations WHERE version=30; DROP TABLE work_context_revisions; DROP TABLE work_context_records; DELETE FROM schema_migrations WHERE version=29; DROP TABLE chat_message_retractions; DROP TABLE chat_message_relations; DELETE FROM schema_migrations WHERE version=28; DROP TABLE deleted_personal_agents; DROP TABLE peer_library_signals; DROP TABLE peer_library_requests; DROP TABLE peer_library_devices; DROP TABLE chat_turn_lab_contexts; DROP TABLE research_collection_labs; DROP TABLE lab_member_invitations; DROP TABLE member_lab_contexts; DROP VIEW effective_lab_memberships; DROP TABLE lab_memberships; DROP TABLE feishu_library_sources; DROP TABLE feishu_previews; DROP TABLE feishu_connections; DROP TABLE feishu_oauth_states; DROP TABLE research_agent_bindings; DROP TABLE research_file_pages; DROP TABLE research_file_versions; DROP TABLE research_files; DROP TABLE research_collections; DROP TABLE installed_skill_uses; DROP TABLE installed_skill_versions; DROP TABLE installed_skills; DROP TABLE social_groups; DROP TABLE personal_work_participants; DROP TABLE personal_work_tasks; DROP TABLE capability_publications; DROP TABLE personal_followup_runs; DROP TABLE personal_followups; DROP TABLE personal_memory_revisions; DROP TABLE personal_memories; DROP TABLE personal_memory_settings; DROP TABLE agent_connections; DROP INDEX chat_contact_owner; DROP TABLE personal_model_settings; DROP TABLE personal_model_configurations; DROP TABLE personal_spaces; DROP TRIGGER im_queue_research_message; DROP TABLE im_callback_receipts; DROP TABLE im_message_outbox; DROP TABLE im_token_leases; DROP TABLE im_conversations; DROP TABLE im_identities; DROP TABLE chat_memory_revisions; DROP TABLE chat_memories; DROP TABLE chat_contact_requests; DROP TABLE chat_contact_profiles; DELETE FROM schema_migrations WHERE version>=14')
    migrate(s.db);migrate(s.db)
    expect(s.db.prepare('SELECT count(*) n FROM schema_migrations').get()!.n).toBe(77)
    expect(s.db.prepare('SELECT count(*) n FROM chat_contact_requests').get()!.n).toBe(1)
    expect(s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(direct.id)!.document).toBe(previous)
    expect((await s.call('chatContact',null,{id:s.human('member_B').id})).value.data.relationship.status).toBe('accepted')
    expect((await s.call('chatConversation',null,{id:direct.id},1)).status).toBe(200)
    const profile={displayName:'持久化助理',introduction:'长期介绍',capabilityDescription:'合成能力',personality:'持续性格'},agent=(await s.call('createPersonalAgent',profile)).value.data as Contact
    const memory=(await s.call('createChatMemory',{scope:'private_agent',scopeId:agent.id,content:'重启保留记忆',source:null})).value.data
    const url=await s.app.listen({port:0,host:'127.0.0.1'}),before=await fetch(`${url}/api/v1/chat/contacts/${agent.id}`,{headers:{cookie:s.clients[0]!.cookie}});expect(before.status).toBe(200)
    await s.app.close();const restarted=createServer(s.config);cleanup.push(()=>restarted.close());const next=await restarted.listen({port:0,host:'127.0.0.1'})
    const restored=await fetch(`${next}/api/v1/chat/contacts/${agent.id}`,{headers:{cookie:s.clients[0]!.cookie}});expect((await restored.json()).data.profile.personality).toBe(profile.personality)
    const memories=await fetch(`${next}/api/v1/chat/memories?scope=private_agent&scopeId=${agent.id}`,{headers:{cookie:s.clients[0]!.cookie}});expect((await memories.json()).data[0]).toMatchObject({id:memory.id,content:'重启保留记忆'})
  })

  it('upgrades a populated migration 012 chat database without rewriting existing conversations or messages', async () => {
    const s = await setup(false)
    await s.call('sendChatMessage', { text: '保留旧聊天记录' }, { id: s.personal.id })
    const previous = s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(s.personal.id)!.document
    const message = s.db.prepare('SELECT document FROM chat_messages WHERE conversation_id=?').get(s.personal.id)!.document
    // Reconstruct the exact 012 shape by removing only the new 013 table/history.
    // Existing applied checksums and all chat rows remain untouched.
    s.db.exec(rewindCompanionMigrations+'DROP TABLE IF EXISTS agent_consultations; DELETE FROM schema_migrations WHERE version=43; DROP TABLE IF EXISTS assistant_greetings; DELETE FROM schema_migrations WHERE version=42; DROP TABLE IF EXISTS assistant_topic_curator_jobs; DROP TABLE IF EXISTS assistant_topic_revisions; DROP TABLE IF EXISTS assistant_topics; DELETE FROM schema_migrations WHERE version=41; DROP TABLE IF EXISTS assistant_project_events; DROP TABLE IF EXISTS assistant_project_commitments; DROP TABLE IF EXISTS assistant_projects; DELETE FROM schema_migrations WHERE version=40; DROP VIEW IF EXISTS assistant_memory_index; DROP TABLE IF EXISTS assistant_memory_compression_jobs; DROP TABLE IF EXISTS assistant_memory_revisions; DROP TABLE IF EXISTS assistant_memories; DELETE FROM schema_migrations WHERE version>=37; DROP TABLE IF EXISTS assistant_feedback; DROP TABLE IF EXISTS group_dialogue_preferences; DELETE FROM schema_migrations WHERE version=36; DROP TABLE IF EXISTS group_notices; DROP TABLE IF EXISTS group_governance_events; DROP TABLE IF EXISTS group_retired_agents; DELETE FROM schema_migrations WHERE version=35; DROP TABLE IF EXISTS personal_work_rule_revisions; DROP TABLE IF EXISTS personal_work_rules; DELETE FROM schema_migrations WHERE version=34; DROP TABLE IF EXISTS team_library_repositories; DELETE FROM schema_migrations WHERE version=33; DROP TABLE IF EXISTS library_index_entries; DELETE FROM schema_migrations WHERE version=32; DROP TABLE task_handoffs; DELETE FROM schema_migrations WHERE version=31; DROP TABLE team_work; DROP TABLE work_executions; DROP TABLE work_devices; DELETE FROM schema_migrations WHERE version=30; DROP TABLE work_context_revisions; DROP TABLE work_context_records; DELETE FROM schema_migrations WHERE version=29; DROP TABLE chat_message_retractions; DROP TABLE chat_message_relations; DELETE FROM schema_migrations WHERE version=28; DROP TABLE deleted_personal_agents; DROP TABLE peer_library_signals; DROP TABLE peer_library_requests; DROP TABLE peer_library_devices; DROP TABLE chat_turn_lab_contexts; DROP TABLE research_collection_labs; DROP TABLE lab_member_invitations; DROP TABLE member_lab_contexts; DROP VIEW effective_lab_memberships; DROP TABLE lab_memberships; DROP TABLE feishu_library_sources; DROP TABLE feishu_previews; DROP TABLE feishu_connections; DROP TABLE feishu_oauth_states; DROP TABLE research_agent_bindings; DROP TABLE research_file_pages; DROP TABLE research_file_versions; DROP TABLE research_files; DROP TABLE research_collections; DROP TABLE installed_skill_uses; DROP TABLE installed_skill_versions; DROP TABLE installed_skills; DROP TABLE social_groups; DROP TABLE personal_work_participants; DROP TABLE personal_work_tasks; DROP TABLE capability_publications; DROP TABLE personal_followup_runs; DROP TABLE personal_followups; DROP TABLE personal_memory_revisions; DROP TABLE personal_memories; DROP TABLE personal_memory_settings; DROP TABLE agent_connections; DROP INDEX chat_contact_owner; DROP TABLE personal_model_settings; DROP TABLE personal_model_configurations; DROP TABLE personal_spaces; DROP TRIGGER im_queue_research_message; DROP TABLE im_callback_receipts; DROP TABLE im_message_outbox; DROP TABLE im_token_leases; DROP TABLE im_conversations; DROP TABLE im_identities; DROP TABLE chat_memory_revisions; DROP TABLE chat_memories; DROP TABLE chat_contact_requests; DROP TABLE chat_contact_profiles; DROP TABLE chat_viewer_states; DELETE FROM schema_migrations WHERE version>=13')
    migrate(s.db); migrate(s.db)
    expect(s.db.prepare('SELECT count(*) n FROM schema_migrations').get()!.n).toBe(77)
    expect(s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(s.personal.id)!.document).toBe(previous)
    expect(s.db.prepare('SELECT document FROM chat_messages WHERE conversation_id=?').get(s.personal.id)!.document).toBe(message)
    expect((await s.call('chatConversation', null, { id: s.personal.id })).value.data.viewerState).toEqual({ readSequence: 0, unreadCount: 0, pinned: true, version: 1 })
  })

  it('persists actor read and pin state over two real HTTP browser sessions, logout and server restart', async () => {
    const s = await setup(false); await s.connect(s.human('member_B').id)
    const direct = (await s.call('createDirectConversation', { contactId: s.human('member_B').id })).value.data as Conversation
    const url = await s.app.listen({ port: 0, host: '127.0.0.1' })
    async function loginHttp(actor = 1, base = url) {
      const account = s.accounts[actor]!, login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { origin: s.config.origin, 'content-type': 'application/json' }, body: JSON.stringify({ username: account.username, password: account.password }) })
      expect(login.status).toBe(200)
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!, session = await fetch(`${base}/api/v1/auth/session`, { headers: { cookie } })
      return { cookie, csrf: (await session.json()).data.csrfToken as string }
    }
    async function http(client: {cookie:string;csrf:string}, operation: 'read' | 'preferences', body: unknown, key = randomUUID(), base = url) {
      const response = await fetch(`${base}/api/v1/chat/conversations/${direct.id}/${operation}`, { method: 'POST', headers: { origin: s.config.origin, cookie: client.cookie, 'x-csrf-token': client.csrf, 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, value: await response.json() }
    }
    const browserOne = await loginHttp(), browserTwo = await loginHttp(), readKey = randomUUID()
    await s.call('sendChatMessage', { text: '发给 B 的第一条' }, { id: direct.id })
    await s.call('sendChatMessage', { text: 'B 自己发出的消息' }, { id: direct.id }, 1)
    await s.call('sendChatMessage', { text: '发给 B 的第二条' }, { id: direct.id })
    expect((await s.call('chatConversation', null, { id: direct.id }, 1)).value.data.viewerState).toEqual({ readSequence: 0, unreadCount: 2, pinned: false, version: 1 })
    // HTTP read does not itself mark history seen, and the viewer state is isolated.
    expect((await s.call('chatMessages', null, { id: direct.id }, 1)).value.data).toHaveLength(3)
    expect((await http(browserOne, 'read', { throughSequence: 1 }, readKey)).value.data).toMatchObject({ readSequence: 1, unreadCount: 1, version: 1 })
    const pin = await http(browserOne, 'preferences', { expectedVersion: 1, pinned: true })
    expect(pin.value.data).toMatchObject({ pinned: true, version: 2 })
    const reads = await Promise.all([http(browserTwo, 'read', { throughSequence: 3 }), http(browserOne, 'read', { throughSequence: 2 })])
    expect(reads.every(response => response.status === 200)).toBe(true)
    const replay = await http(browserOne, 'read', { throughSequence: 1 }, readKey)
    expect(replay.value.data).toEqual({ readSequence: 3, unreadCount: 0, pinned: true, version: 2 })
    expect((await http(browserOne, 'read', { throughSequence: 2 }, readKey)).value.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect((await http(browserTwo, 'read', { throughSequence: 4 })).value.error.code).toBe('VALIDATION_ERROR')
    expect((await s.call('chatConversation', null, { id: direct.id })).value.data.viewerState).toEqual({ readSequence: 0, unreadCount: 1, pinned: false, version: 1 })
    const logout = await fetch(`${url}/api/v1/auth/logout`, { method: 'POST', headers: { origin: s.config.origin, cookie: browserOne.cookie, 'x-csrf-token': browserOne.csrf, 'content-type': 'application/json' }, body: '{}' })
    expect(logout.status).toBe(200)
    expect((await http(browserOne, 'read', { throughSequence: 3 })).status).toBe(401)
    await s.app.close()
    const restarted = createServer(s.config); cleanup.push(() => restarted.close()); const nextUrl = await restarted.listen({ port: 0, host: '127.0.0.1' })
    const relogged = await loginHttp(1, nextUrl), restored = await fetch(`${nextUrl}/api/v1/chat/conversations/${direct.id}`, { headers: { cookie: relogged.cookie } })
    expect(restored.status).toBe(200)
    expect((await restored.json()).data.viewerState).toEqual({ readSequence: 3, unreadCount: 0, pinned: true, version: 2 })
    expect(s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(direct.id)!.document).not.toContain('viewerState')
  })

  it('projects the opposite direct participant, preserves personal-first sorting and rejects stale pin changes', async () => {
    const s = await setup(false), pinKey = randomUUID(); await s.connect(s.human('member_B').id)
    const aDirect = (await s.call('createDirectConversation', { contactId: s.human('member_B').id })).value.data as Conversation
    const bDirect = (await s.call('createDirectConversation', { contactId: s.human('member_A').id }, {}, 1)).value.data as Conversation
    expect(aDirect.id).toBe(bDirect.id); expect(aDirect.title).toBe('Synthetic B'); expect(bDirect.title).toBe('Synthetic A')
    s.db.prepare("UPDATE members SET display_name='Synthetic A updated',version=version+1 WHERE id='member_A'").run()
    expect((await s.call('chatConversation', null, { id: aDirect.id }, 1)).value.data.title).toBe('Synthetic A updated')
    expect(JSON.parse(String(s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(aDirect.id)!.document)).title).toBe('Synthetic B')
    await s.connect(s.human('member_C').id)
    const cDirect = (await s.call('createDirectConversation', { contactId: s.human('member_C').id })).value.data as Conversation
    await s.call('sendChatMessage', { text: '更新较新的会话' }, { id: cDirect.id })
    expect((await s.call('updateChatPreferences', { expectedVersion: 1, pinned: true }, { id: aDirect.id }, 0, '', pinKey)).value.data).toMatchObject({ pinned: true, version: 2 })
    expect((await s.call('chatConversations')).value.data.map((conversation:Conversation)=>conversation.id)).toEqual([s.personal.id, aDirect.id, cDirect.id])
    expect((await s.call('updateChatPreferences', { expectedVersion: 1, pinned: false }, { id: aDirect.id })).value.error.code).toBe('VERSION_CONFLICT')
    expect((await s.call('updateChatPreferences', { expectedVersion: 2, pinned: false }, { id: aDirect.id })).value.data).toMatchObject({ pinned: false, version: 3 })
    // Exact retry cannot restore an old preference after a newer user decision.
    expect((await s.call('updateChatPreferences', { expectedVersion: 1, pinned: true }, { id: aDirect.id }, 0, '', pinKey)).value.data).toMatchObject({ pinned: false, version: 3 })
    expect((await s.call('updateChatPreferences', { expectedVersion: 3, pinned: true }, { id: aDirect.id }, 0, '', pinKey)).value.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect((await s.call('updateChatPreferences', { expectedVersion: 1, pinned: false }, { id: s.personal.id })).value.error.code).toBe('INVALID_STATE')
    expect((await s.call('updateChatPreferences', { expectedVersion: 1, pinned: true }, { id: s.personal.id })).value.data).toMatchObject({ pinned: true, version: 1 })
    expect((await s.call('chatConversation', null, { id: aDirect.id })).value.data.version).toBe(aDirect.version)
    expect((await s.call('chatConversation', null, { id: aDirect.id }, 2)).status).toBe(404)
  })

  it('counts only authorized incoming group messages and hides state/cached receipts immediately after revoke', async () => {
    const s = await setup(), created = await s.groupProposal(), groupId = created.group.id
    // Selected members are joined at creation; a non-member stays rejected.
    expect((await s.call('markChatRead', { throughSequence: 0 }, { id: groupId }, 2)).status).toBe(404)
    const joined = (await s.call('chatConversation', null, { id: groupId }, 1)).value.data as Conversation
    await s.call('markChatRead', { throughSequence: joined.lastSequence }, { id: groupId }, 1)
    await s.call('sendChatMessage', { text: 'B 自己的群消息' }, { id: groupId }, 1)
    expect((await s.call('chatConversation', null, { id: groupId }, 1)).value.data.viewerState.unreadCount).toBe(0)
    const task = (await s.call('task', null, { id: created.tasks[1]! })).value.data.task
    await s.ask(groupId, `group_assistant_${groupId}`, [{ kind: 'task', ref: { id: task.id, version: task.version } }], '本人任务的合成问答')
    await new ChatWorker(s.db, s.config, model(reply('MODEL_PRIVATE_CONTEXT_SENTINEL'))).tick()
    const messages = (await s.call('chatMessages', null, { id: groupId }, 1)).value.data
    expect(messages.some((message:{text:string})=>message.text === 'MODEL_PRIVATE_CONTEXT_SENTINEL')).toBe(false)
    // The authorized human prompt is incoming, but its hidden model reply is not.
    expect((await s.call('chatConversation', null, { id: groupId }, 1)).value.data.viewerState.unreadCount).toBe(1)
    const readKey = randomUUID(), pinKey = randomUUID(), current = (await s.call('chatConversation', null, { id: groupId }, 1)).value.data as Conversation
    const readBody = { throughSequence: current.lastSequence }, pinBody = { expectedVersion: 1, pinned: true }
    await s.call('markChatRead', readBody, { id: groupId }, 1, '', readKey)
    await s.call('updateChatPreferences', pinBody, { id: groupId }, 1, '', pinKey)
    const group = (await s.call('chatConversation', null, { id: groupId })).value.data as Conversation, member = group.members.find(member=>member.contactId===s.human('member_B').id)!
    await s.call('revokeChatMember', { expectedVersion: member.version, expectedConversationVersion: group.version, reason: '合成退出' }, { id: groupId, contactId: member.contactId })
    expect((await s.call('markChatRead', readBody, { id: groupId }, 1, '', readKey)).status).toBe(404)
    expect((await s.call('updateChatPreferences', pinBody, { id: groupId }, 1, '', pinKey)).status).toBe(404)
    expect((await s.call('chatConversations', null, {}, 1)).value.data.some((conversation:Conversation)=>conversation.id===groupId)).toBe(false)
  })

  it('counts personal model replies without counting user prompts', async () => {
    const s = await setup(), sent = await s.ask()
    expect((await s.call('chatConversation', null, { id: s.personal.id })).value.data.viewerState).toMatchObject({ unreadCount: 0, pinned: true })
    await new ChatWorker(s.db, s.config, model(reply())).tick()
    const state = (await s.call('chatConversation', null, { id: s.personal.id })).value.data
    expect(state.viewerState.unreadCount).toBe(1)
    expect((await s.call('markChatRead', { throughSequence: sent.message.sequence }, { id: s.personal.id })).value.data.unreadCount).toBe(1)
    expect((await s.call('markChatRead', { throughSequence: state.lastSequence }, { id: s.personal.id })).value.data.unreadCount).toBe(0)
    expect(s.db.prepare('SELECT document FROM chat_conversations WHERE id=?').get(s.personal.id)!.document).not.toContain('viewerState')
  })

  it('persists missing-config messages, deduplicates, isolates private histories and leaves ordinary chat undispatched', async () => {
    const s = await setup(false), key = randomUUID()
    const body = { text: '保留这条消息', intent: 'ask_agent', agentContactId: s.agent('member_A').id, budget }
    const first = await s.call('sendChatMessage', body, { id: s.personal.id }, 0, '', key)
    expect(first.value.data.turn).toMatchObject({ status: 'unavailable', failure: 'MODEL_UNAVAILABLE' })
    expect((await s.call('sendChatMessage', body, { id: s.personal.id }, 0, '', key)).value.data.message.id).toBe(first.value.data.message.id)
    expect((await s.call('sendChatMessage', { ...body, text: '更改' }, { id: s.personal.id }, 0, '', key)).value.error.code).toBe('IDEMPOTENCY_CONFLICT')
    const ordinary = await s.call('sendChatMessage', { text: '普通聊天' }, { id: s.personal.id }); expect(ordinary.value.data.turn).toBeNull()
    expect(s.db.prepare('SELECT count(*) n FROM chat_turns').get()!.n).toBe(1)
    expect((await s.call('chatMessages', null, { id: s.personal.id }, 1)).status).toBe(404)
    const b = (await s.call('personalConversation', {}, {}, 1)).value.data.conversation
    expect(b.id).not.toBe(s.personal.id)
    expect((await s.call('chatMessages', null, { id: b.id }, 1)).value.data).toEqual([])
    expect((await s.call('personalConversation', {})).value.data.conversation.id).toBe(s.personal.id)
    const restarted = createServer(s.config); cleanup.push(() => restarted.close())
    const recovered=await restarted.inject({url:`/api/v1/chat/conversations/${s.personal.id}/messages`,headers:{cookie:s.clients[0]!.cookie}})
    expect(recovered.statusCode).toBe(200);expect(recovered.json().data.map((m:{text:string})=>m.text)).toEqual(['保留这条消息','普通聊天'])
    expect(await new ChatWorker(s.db, s.config, model(reply())).tick()).toBe(false)
  })

  it('answers ordinary questions through the injected model and preserves clarification and invalid-output states', async () => {
    const s = await setup(), sent = await s.ask(); let seen = false
    await new ChatWorker(s.db, s.config, async (input, _signal, credential) => { seen = true; expect(input.system).toContain('JSON only'); expect(credential.apiKey).toContain('synthetic'); return model(reply('合成模型提供的回答'))(input, _signal, credential) }).tick()
    expect(seen).toBe(true); const turn = (await s.call('chatTurn', null, { id: sent.turn.id })).value.data
    expect(turn).toMatchObject({ status: 'succeeded', usage: { inputTokens: 100, outputTokens: 200 } })
    expect((await s.call('chatMessages', null, { id: s.personal.id })).value.data[1]).toMatchObject({ origin: 'model', text: '合成模型提供的回答' })
    const clarify = await s.ask(); await new ChatWorker(s.db, s.config, model({ ...reply('需要补充哪些资料？'), waitingInput: true })).tick()
    expect((await s.call('chatTurn', null, { id: clarify.turn.id })).value.data.status).toBe('waiting_input')
    const invalid = await s.ask(); await new ChatWorker(s.db, s.config, model({ answer: '伪造', shell: 'bad' })).tick()
    expect((await s.call('chatTurn', null, { id: invalid.turn.id })).value.data).toMatchObject({ status: 'failed', failure: 'INVALID_MODEL_OUTPUT', outputMessageId: null })
  })

  it('atomically creates a group, separates commitment, and completes public work only after reviewing its current delivery revision', async () => {
    const s = await setup(); await s.call('sendChatMessage', { text: '私聊敏感合成片段不进群' }, { id: s.personal.id })
    const created = await s.groupProposal(), groupId = created.group.id
    expect((await s.call('decideChatAction', created.command, { id: created.action.id }, 0, '', created.key)).value.data.conversationId).toBe(groupId)
    expect(s.db.prepare("SELECT count(*) n FROM chat_conversations WHERE kind='group'").get()!.n).toBe(1)
    expect((await s.call('chatMessages', null, { id: groupId })).raw).not.toContain('私聊敏感')
    expect((await s.call('chatMessages', null, { id: groupId })).value.data.flatMap((m:{resources:unknown[]})=>m.resources)).toEqual(expect.arrayContaining(created.tasks.map(id=>({kind:'task',ref:{id,version:1}}))))
    expect((await s.call('chatMessages', null, { id: groupId }, 1)).status).toBe(200)
    expect((await s.call('chatMessages', null, { id: groupId }, 2)).status).toBe(404)
    expect((await s.call('chatInvitations', null, {}, 1)).value.data.filter((i:{conversationId:string})=>i.conversationId===groupId)).toEqual([])
    let group = (await s.call('chatConversation', null, { id: groupId })).value.data as Conversation
    const task = (await s.call('task', null, { id: created.tasks[0]! })).value.data.task
    const mentionText = `@${s.human('member_B').displayName} 请查看`
    const ordinary = await s.call('sendChatMessage', { text: mentionText, mentions: [{ contactId: s.human('member_B').id, start: 0, end: s.human('member_B').displayName.length + 1 }] }, { id: groupId })
    expect(ordinary.status, ordinary.raw).toBe(201)
    expect(ordinary.value.data.turn).toBeNull()
    const invitation=await s.call('invite',{expectedVersion:task.version,memberId:'member_B',scope:'整理合成材料',schedule},{id:task.id});expect(invitation.status,invitation.raw).toBe(201)
    const assignment=s.db.prepare('SELECT document FROM assignments WHERE id=?').get(invitation.value.data.id)!
    expect(JSON.parse(String(assignment.document))).toMatchObject({status:'pending',commitment:null})
    const humanTask = (await s.call('task', null, { id: task.id }, 1)).value.data
    expect((await s.call('invitationDecision', { expectedVersion: humanTask.pendingInvitation.version, expectedTaskVersion: humanTask.version, decision: 'accepted', comment: null }, { id: humanTask.pendingInvitation.id }, 1)).status).toBe(200)
    const aiTask = (await s.call('task', null, { id: created.tasks[1]! })).value.data.task
    const uploaded = await s.call('upload', { taskId: aiTask.id, expectedVersion: aiTask.version, filename: 'synthetic.txt', mediaType: 'text/plain', contentBase64: Buffer.from('Synthetic evidence is supplied.').toString('base64') })
    expect(uploaded.status, uploaded.raw).toBe(201)
    const currentTask = (await s.call('task', null, { id: aiTask.id })).value.data.task, artifact = uploaded.value.data
    group = (await s.call('chatConversation', null, { id: groupId })).value.data
    const cap = s.publicAgent.identity.kind === 'public_agent' ? s.publicAgent.identity.capability : null
    const runPayload = { kind: 'run_task', contactId: s.publicAgent.id, task: { id: currentTask.id, version: currentTask.version }, capability: cap, budget, inputArtifactRefs: [{ id: artifact.id, version: artifact.version }] }
    const key=randomUUID(),command={expectedVersion:currentTask.version,capability:cap,budget,inputArtifactIds:[artifact.id],conclusionRefs:[]}
    const ran=await s.call('run',command,{id:currentTask.id},0,'',key);expect(ran.status,ran.raw).toBe(202)
    expect((await s.call('run',command,{id:currentTask.id},0,'',key)).value.data.id).toBe(ran.value.data.id)
    const runId=ran.value.data.id
    // Existing public worker validates quotations against authorized artifact text.
    const result = { title: 'Synthetic evidence', items: [{ requirement: 'Evidence supplied', assessment: 'supported_by_input', citations: [{ artifactId: artifact.id, quote: 'Synthetic evidence is supplied.' }], gap: null }], limitations: ['Synthetic input only.'] }
    await new ExecutionWorker(s.db, s.config, model(result)).tick()
    const execution = (await s.call('getRun', null, { id: runId })).value.data
    expect(execution.status, JSON.stringify(execution)).toBe('succeeded')
    expect(execution.candidateDeliverableId).toBeNull()
    expect((await s.call('task', null, { id: aiTask.id })).value.data.task.status).toBe('in_progress')
    const delivered = await s.call('submitCandidate', { expectedVersion: execution.version, expectedTaskVersion: execution.taskVersion }, { id: runId })
    expect(delivered.status, delivered.raw).toBe(201)
    expect(delivered.value.data.review).toBeNull()
    expect((await s.call('chatMessages', null, { id: groupId })).raw).not.toContain(runId) // Group assistant does not auto-dispatch or broadcast private execution.
    let detail = (await s.call('task', null, { id: aiTask.id })).value.data
    expect(detail.task.status).toBe('in_review')
    const reviewBody = { expectedVersion: delivered.value.data.version, expectedTaskVersion: detail.task.version, revision: delivered.value.data.revision, decision: 'accepted', comment: '合成指定版本验收' }
    expect((await s.call('review', { ...reviewBody, revision: reviewBody.revision + 1 }, { id: delivered.value.data.id })).value.error.code).toBe('VERSION_CONFLICT')
    expect((await s.call('review', { ...reviewBody, expectedTaskVersion: detail.task.version - 1 }, { id: delivered.value.data.id })).value.error.code).toBe('VERSION_CONFLICT')
    expect((await s.call('review', { ...reviewBody, decision: 'changes_requested' }, { id: delivered.value.data.id })).status).toBe(200)
    detail = (await s.call('task', null, { id: aiTask.id })).value.data
    expect(detail.task.status).toBe('changes_requested')
    const revised = await s.call('submit', { expectedVersion: detail.task.version, summary: '合成修订交付', artifactRefs: [artifact.id], sources: [] }, { id: aiTask.id })
    expect(revised.status, revised.raw).toBe(201); expect(revised.value.data.revision).toBe(delivered.value.data.revision + 1)
    detail = (await s.call('task', null, { id: aiTask.id })).value.data
    const oldDelivery = detail.deliverables.find((d:{id:string}) => d.id === delivered.value.data.id)
    expect((await s.call('review', { ...reviewBody, expectedVersion: oldDelivery.version, expectedTaskVersion: detail.task.version }, { id: oldDelivery.id })).value.error.code).toBe('INVALID_STATE')
    expect((await s.call('review', { ...reviewBody, expectedVersion: revised.value.data.version, expectedTaskVersion: detail.task.version, revision: revised.value.data.revision }, { id: revised.value.data.id })).status).toBe(200)
    detail = (await s.call('task', null, { id: aiTask.id })).value.data
    expect(detail.task.status).toBe('completed')
    expect(detail.deliverables.map((d:{review:{decision:string;revision:number}}) => d.review)).toEqual([expect.objectContaining({decision:'changes_requested',revision:1}),expect.objectContaining({decision:'accepted',revision:2})])
    expect((await s.call('getRun', null, { id: runId })).value.data.status).toBe('succeeded')
  })

  it('keeps joined members chatting without task/material grants and filters historical resources after task revocation', async () => {
    const s = await setup(), created = await s.groupProposal(), groupId = created.group.id
    const privateTask = (await s.call('task', null, { id: created.tasks[1]! })).value.data.task
    const uploaded = await s.call('upload', { taskId: privateTask.id, expectedVersion: privateTask.version, filename: 'synthetic-private.txt', mediaType: 'text/plain', contentBase64: Buffer.from('PRIVATE_TASK_MATERIAL_SENTINEL').toString('base64') })
    expect(uploaded.status, uploaded.raw).toBe(201)
    const artifact = uploaded.value.data
    expect((await s.call('chatConversation', null, { id: groupId }, 1)).value.data.taskIds).toEqual([created.tasks[0]])
    expect((await s.call('task', null, { id: privateTask.id }, 1)).status).toBe(404)
    expect((await s.call('artifact', null, { id: artifact.id }, 1)).status).toBe(404)
    expect((await s.call('content', null, { id: artifact.id }, 1)).status).toBe(404)
    expect((await s.call('sendChatMessage', { text: '入群未承接也能聊天' }, { id: groupId }, 1)).status).toBe(201)
    const ordinaryAi = await s.ask(groupId, `group_assistant_${groupId}`, [], '入群未承接也能问 AI', 1)
    await new ChatWorker(s.db, s.config, async (input, signal, credential) => {
      const prompt = JSON.parse(input.prompt)
      expect(prompt.context??[]).toEqual([]); expect(prompt.conversation.taskIds).toEqual([created.tasks[0]])
      expect(input.prompt).not.toContain('PRIVATE_TASK_MATERIAL_SENTINEL'); expect(input.prompt).not.toContain(artifact.id)
      return model(reply('群内一般回答'))(input, signal, credential)
    }).tick()
    expect((await s.call('chatTurn', null, { id: ordinaryAi.turn.id }, 1)).value.data.status).toBe('succeeded')
    const before = Number(s.db.prepare('SELECT count(*) n FROM chat_messages WHERE conversation_id=?').get(groupId)!.n)
    for (const context of [[{kind:'task',ref:{id:created.tasks[0],version:1}}],[{kind:'artifact',ref:{id:artifact.id,version:artifact.version}}]]) {
      const denied = await s.call('sendChatMessage', { text: '不能把摘要或他人的材料当授权输入', intent: 'ask_agent', agentContactId: `group_assistant_${groupId}`, budget, context }, { id: groupId }, 1)
      expect([403,404]).toContain(denied.status)
    }
    expect(Number(s.db.prepare('SELECT count(*) n FROM chat_messages WHERE conversation_id=?').get(groupId)!.n)).toBe(before)
    const unrelated = await s.groupProposal([s.publicAgent.id])
    expect((await s.call('sendChatMessage', { text: '跨群任务不能混入', context: [{kind:'task',ref:{id:unrelated.tasks[1],version:1}}] }, { id: groupId })).value.error.code).toBe('FORBIDDEN')
    const summary = (await s.call('task', null, { id: created.tasks[0]! }, 1)).value.data
    expect((await s.call('claim', { expectedVersion: summary.version }, { id: summary.id }, 1)).status).toBe(200)
    const accepted = (await s.call('task', null, { id: summary.id }, 1)).value.data.task
    const taskAi = await s.ask(groupId, `group_assistant_${groupId}`, [{kind:'task',ref:{id:accepted.id,version:accepted.version}}], '承接后读本人任务', 1)
    await new ChatWorker(s.db, s.config, model(reply('B_TASK_DERIVED_SENTINEL'))).tick()
    expect((await s.call('chatTurn', null, { id: taskAi.turn.id }, 1)).value.data.status).toBe('succeeded')
    expect((await s.call('chatMessages', null, { id: groupId }, 1)).raw).toContain('B_TASK_DERIVED_SENTINEL')
    expect((await s.call('chatMessageAgentStatuses',null,{id:groupId,messageId:taskAi.message.id},1)).value.data.requests).toHaveLength(1)
    expect((await s.call('revokeAccess', { expectedVersion: accepted.version, memberId: 'member_B', reason: '合成任务撤权，不撤群关系' }, { id: accepted.id })).status).toBe(200)
    expect((await s.call('chatConversation', null, { id: groupId }, 1)).value.data.taskIds).toEqual([])
    const after = await s.call('chatMessages', null, { id: groupId }, 1)
    expect(after.status, after.raw).toBe(200); expect(after.raw).not.toContain('B_TASK_DERIVED_SENTINEL')
    expect(after.value.data.flatMap((m:{resources:unknown[]}) => m.resources)).toEqual([])
    expect((await s.call('chatMessageAgentStatuses',null,{id:groupId,messageId:taskAi.message.id},1)).value.data.requests).toEqual([])
    expect((await s.call('sendChatMessage', { text: '失去任务权限后仍在群内聊天' }, { id: groupId }, 1)).status).toBe(201)
  })

  it('rejects legacy business-action output from a group assistant without writing tasks or actions',async()=>{
 const s=await setup(),{group,agents}=await colleagueGroup(s),sent=await s.ask(group.id,agents[0]!.id),before=s.db.prepare('SELECT count(*) n FROM tasks').get()!.n;
 await new ChatWorker(s.db,s.config,async()=>({text:JSON.stringify(reply('不应执行',[{kind:'invite_contact',contactId:s.human('member_C').id}])),failure:null,inputTokens:12,outputTokens:20,elapsedMs:1})).tick();
 expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null});
 expect(s.db.prepare('SELECT count(*) n FROM tasks').get()!.n).toBe(before);expect(s.db.prepare('SELECT count(*) n FROM chat_actions WHERE conversation_id=?').get(group.id)!.n).toBe(0);
})

  it('rejects private-agent group enrollment and fences late replies when the requesting human leaves',async()=>{
 const s=await setup(),{group,agents}=await colleagueGroup(s);
 expect((await s.call('imInviteContact',{expectedConversationVersion:group.version,contactId:s.agent('member_B').id},{id:group.id})).value.error.code).toBe('GROUP_AGENT_NOT_ALLOWED');
 const asked=await s.ask(group.id,agents[0]!.id,[],'合成请求',0);
 await new ChatWorker(s.db,s.config,async()=>{const current=(await s.call('chatConversation',null,{id:group.id})).value.data,member=current.members.find((m:{contactId:string})=>m.contactId===s.human('member_A').id);expect((await s.call('revokeChatMember',{expectedVersion:member.version,expectedConversationVersion:current.version,reason:'synthetic'},{id:group.id,contactId:member.contactId},1)).status).toBe(200);return {text:JSON.stringify({answer:'LATE_GROUP_SENTINEL',requests:[]}),failure:null,inputTokens:11,outputTokens:12,elapsedMs:2}}).tick();
 expect((await s.call('chatMessages',null,{id:group.id},1)).raw).not.toContain('LATE_GROUP_SENTINEL');
 expect((await s.call('chatTurn',null,{id:asked.turn.id},0)).status).toBe(404);
})

  it('binds cursor to account and filter, preserves high water and denies old pages after revocation', async () => {
    const s = await setup(), created = await s.groupProposal(), groupId = created.group.id
    for (let i = 0; i < 3; i++) await s.call('sendChatMessage', { text: `合成消息${i}` }, { id: groupId })
    const first = await s.call('chatMessages', null, { id: groupId }, 1, '?limit=1'), cursor = first.value.nextCursor
    expect(cursor).toBeTruthy()
    await s.call('sendChatMessage', { text: 'NEW_HIGH_WATER_SENTINEL' }, { id: groupId })
    expect((await s.call('chatMessages', null, { id: groupId }, 0, `?limit=1&cursor=${cursor}`)).value.error.code).toBe('CURSOR_EXPIRED')
    expect((await s.call('chatMessages', null, { id: groupId }, 1, `?limit=2&cursor=${cursor}`)).value.error.code).toBe('CURSOR_EXPIRED')
    const next = await s.call('chatMessages', null, { id: groupId }, 1, `?limit=1&cursor=${cursor}`); expect(next.raw).not.toContain('NEW_HIGH_WATER')
    expect((await s.call('chatMessages', null, { id: groupId }, 1, '?afterSequence=1')).status).toBe(200)
    const group = (await s.call('chatConversation', null, { id: groupId })).value.data as Conversation, member = group.members.find(m => m.contactId === s.human('member_B').id)!
    await s.call('revokeChatMember', { expectedVersion: member.version, expectedConversationVersion: group.version, reason: '移除' }, { id: groupId, contactId: member.contactId })
    expect((await s.call('chatMessages', null, { id: groupId }, 1, `?limit=1&cursor=${cursor}`)).status).toBe(404)
  })

  it('recovers expired leases without publishing late output and fences cancellation', async () => {
    const s = await setup(), queued = await s.ask()
    const doc = { ...queued.turn, status: 'running' }
    s.db.prepare('UPDATE chat_turns SET status=?,lease_owner=?,lease_until=?,document=? WHERE id=?').run('running', 'dead_worker', Date.now() - 1, JSON.stringify(doc), queued.turn.id)
    s.db.prepare('INSERT INTO chat_attempts VALUES (?,?,?,NULL)').run(queued.turn.id,queued.turn.id,new Date().toISOString())
    transaction(s.db, () => reconcileChat(s.db, s.config))
    expect((await s.call('chatTurn', null, { id: queued.turn.id })).value.data).toMatchObject({ status: 'interrupted', failure: 'LEASE_EXPIRED_USAGE_UNCERTAIN',remainingBudget:null,allowedActions:[] })
    const sent = await s.ask(); const cancelled = await s.call('cancelChatTurn', { expectedVersion: sent.turn.version }, { id: sent.turn.id }); expect(cancelled.value.data.status).toBe('cancelled')
    expect(await new ChatWorker(s.db, s.config, model(reply('不得写入'))).tick()).toBe(false)
    expect((await s.call('chatMessages', null, { id: s.personal.id })).raw).not.toContain('不得写入')
  })

  it('publishes canonical pending invitation references when group creation already proposes a human assignment',async()=>{
    const s=await setup(),created=await s.groupProposal(undefined,true),groupId=created.group.id
    const messages=(await s.call('chatMessages',null,{id:groupId},1)).value.data
    const refs=messages.flatMap((m:{resources:{kind:string;ref:{id:string}}[]})=>m.resources)
    expect(refs.some((r:{kind:string;ref:{id:string}})=>r.kind==='task'&&r.ref.id===created.tasks[0])).toBe(true)
    expect(refs.some((r:{kind:string})=>r.kind==='assignment')).toBe(true)
    expect(refs.some((r:{ref:{id:string}})=>r.ref.id===created.tasks[1])).toBe(false)
    const summary=(await s.call('task',null,{id:created.tasks[0]!},1)).value.data
    expect(summary.projection).toBe('claim_summary');expect(summary.pendingInvitation).toBeTruthy()
  })

  it('fences task-version changes, protects private context outside group, and rolls back invalid group proposals',async()=>{
    const s=await setup(),created=await s.groupProposal(),groupId=created.group.id
    const task=(await s.call('task',null,{id:created.tasks[1]!})).value.data.task
    const sent=await s.ask(s.personal.id,s.agent('member_A').id,[{kind:'task',ref:{id:task.id,version:task.version}}])
    expect((await s.call('start',{expectedVersion:task.version},{id:task.id})).status).toBe(200)
    expect(await new ChatWorker(s.db,s.config,model(reply('STALE_TASK_SENTINEL'))).tick()).toBe(false)
    expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED'})
    const other=(await s.call('createPlan',{labId:'lab_synthetic',goal:'Private',proposedItems:[],unresolvedQuestions:[]})).value.data
    const forbidden=await s.call('sendChatMessage',{text:'请读取私人方案',intent:'ask_agent',agentContactId:`group_assistant_${groupId}`,budget,context:[{kind:'plan',ref:{id:other.id,version:other.version}}]},{id:groupId})
    expect(forbidden.status).toBe(403)
    const invalid=await s.ask();const before=s.db.prepare('SELECT count(*) n FROM plans').get()!.n
    await new ChatWorker(s.db,s.config,model({...reply(),group:{title:'Invalid',contactIds:['unknown_contact'],sharedContext:{selectedText:null,artifactRefs:[]},plan:{labId:'lab_synthetic',goal:'invalid',proposedItems:[],unresolvedQuestions:[]}}})).tick()
    expect((await s.call('chatTurn',null,{id:invalid.turn.id})).value.data.failure).toBe('INVALID_MODEL_OUTPUT')
    expect(s.db.prepare('SELECT count(*) n FROM plans').get()!.n).toBe(before)
  })

  it('projects cumulative retry budget, atomically rebinds input and prevents duplicate root jobs',async()=>{
    const s=await setup(),sent=await s.ask()
    await new ChatWorker(s.db,s.config,async()=>({text:'',failure:'synthetic_failure',inputTokens:100,outputTokens:200,elapsedMs:20})).tick()
    const old=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
    expect(old).toMatchObject({status:'failed',budget,remainingBudget:{maxTokens:budget.maxTokens-300,maxSeconds:29},allowedActions:['retry']})
    const key=randomUUID(),body={expectedVersion:old.version,budget:old.remainingBudget}
    const retry=await s.call('retryChatTurn',body,{id:old.id},0,'',key);expect(retry.status,retry.raw).toBe(202)
    expect(retry.value.data.id).not.toBe(old.id)
    expect((await s.call('retryChatTurn',body,{id:old.id},0,'',key)).value.data.id).toBe(retry.value.data.id)
    expect((await s.call('retryChatTurn',body,{id:old.id})).status).toBe(409)
    const messages=(await s.call('chatMessages',null,{id:s.personal.id})).value.data
    expect(messages.find((m:{id:string})=>m.id===sent.message.id).turnId).toBe(retry.value.data.id)
    await new ChatWorker(s.db,s.config,model(reply('重试后的真实模型替身回答'))).tick()
    const finished=(await s.call('chatTurn',null,{id:retry.value.data.id})).value.data
    expect(finished).toMatchObject({status:'succeeded',budget,remainingBudget:{maxTokens:budget.maxTokens-600,maxSeconds:29}})
    expect((await s.call('chatTurn',null,{id:old.id})).value.data.id).toBe(old.id)
    expect((await s.call('chatMessages',null,{id:s.personal.id})).raw).toContain('重试后的真实模型替身回答')
    const uncertain=await s.ask();await new ChatWorker(s.db,s.config,async()=>({text:'',failure:'network_unknown',inputTokens:null,outputTokens:null,elapsedMs:10})).tick()
    const unknown=(await s.call('chatTurn',null,{id:uncertain.turn.id})).value.data
    expect(unknown.remainingBudget).toBeNull();expect(unknown.allowedActions).not.toContain('retry')
    expect((await s.call('retryChatTurn',{expectedVersion:unknown.version,budget},{id:unknown.id})).status).toBe(409)
  })

  it('keeps explicit human mention IDs separate from the one fixed group assistant',async()=>{
 const s=await setup(),{group,agents}=await colleagueGroup(s),agent=agents[0]!,human=s.human('member_B'),input=address([human,agent]);
 const sent=await s.call('sendChatMessage',{...input,intent:'ask_agent',agentContactId:agent.id,budget},{id:group.id});expect(sent.status,sent.raw).toBe(201);
 await new ChatWorker(s.db,s.config,async args=>{const p=JSON.parse(args.prompt);expect(p.requestedAgent.id).toBe(agent.id);expect((modelMessages(p).at(-1)!.mentions as {contactId:string}[]).map((m:{contactId:string})=>m.contactId)).toEqual([human.id,agent.id]);return {text:JSON.stringify({answer:'合成回复',requests:[]}),failure:null,inputTokens:100,outputTokens:20,elapsedMs:2}}).tick();
})

  it('withdraws derived draft and pending assignment projections after source authority changes',async()=>{
    const s=await setup(),source=await s.groupProposal(),sourceTask=(await s.call('task',null,{id:source.tasks[1]!})).value.data.task
    const derived=await s.groupProposal(undefined,true,[{kind:'task',ref:{id:sourceTask.id,version:sourceTask.version}}])
    const initial=(await s.call('chatMessages',null,{id:derived.group.id},1)).value.data
    expect(initial.flatMap((m:{resources:{kind:string}[]})=>m.resources).some((r:{kind:string})=>r.kind==='assignment')).toBe(true)
    await s.call('start',{expectedVersion:sourceTask.version},{id:sourceTask.id})
    expect((await s.call('getPlan',null,{id:derived.action.payload.kind==='create_group'?derived.action.payload.plan.id:''})).status).toBe(404)
    expect((await s.call('task',null,{id:derived.tasks[0]!},1)).status).toBe(404)
    const messages=(await s.call('chatMessages',null,{id:derived.group.id},1)).value.data
    expect(messages.flatMap((m:{resources:{kind:string}[]})=>m.resources)).toEqual([])
  })
})

describe('message relationships and withdrawal',()=>{
  it('publishes only the authorized question link to other group members after an Agent answers',{timeout:20000},async()=>{
    const s=await setup(),{group,agents}=await colleagueGroup(s),input=address(agents.slice(0,1))
    const sent=await s.call('sendChatMessage',{...input,intent:'ask_agent',agentContactIds:[agents[0]!.id],budget},{id:group.id})
    expect(sent.status,sent.raw).toBe(201)
    await new ChatWorker(s.db,s.config,model(reply())).tick()
    const turn=(await s.call('chatTurn',null,{id:sent.value.data.turn.id})).value.data
    expect(turn.status).toBe('succeeded')
    const answer=await s.call('chatMessageDetails',null,{id:group.id,messageId:turn.outputMessageId},1)
    expect(answer.status,answer.raw).toBe(200)
    expect(answer.value.data.replyTo.messageId).toBe(sent.value.data.message.id)
    expect(answer.value.data.allowedActions).toEqual([])
    expect(answer.value.data).not.toHaveProperty('budget')
  })
  it('does not publish a late model answer after its input was withdrawn',{timeout:20000},async()=>{
    const s=await setup(),sent=await s.ask()
    await new ChatWorker(s.db,s.config,async(input,signal,credential)=>{
      const withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},{id:s.personal.id,messageId:sent.message.id})
      expect(withdrawn.status,withdrawn.raw).toBe(200)
      return model(reply())(input,signal,credential)
    }).tick()
    const turn=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
    expect(turn.status).toBe('cancelled');expect(turn.outputMessageId).toBeNull()
    expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE conversation_id=? AND json_extract(document,'$.origin')='model'").get(s.personal.id)!.n).toBe(0)
  })
  it('keeps legacy payloads strict, authorizes reply sources, and fences retracted input',{timeout:20000},async()=>{
    const s=await setup(),sent=await s.ask(),p={id:s.personal.id,messageId:sent.message.id}
    const detail=await s.call('chatMessageDetails',null,p)
    expect(detail.status,detail.raw).toBe(200)
    expect(detail.value.data.allowedActions).toEqual(['withdraw'])
    expect((await s.call('chatMessageDetails',null,p,1)).status).toBe(404)
    const follow=await s.call('agentChatMessage',{text:'请继续解释',replyToMessageId:sent.message.id},{id:s.personal.id})
    expect(follow.status,follow.raw).toBe(201)
    const relation=await s.call('chatMessageDetails',null,{id:s.personal.id,messageId:follow.value.data.message.id})
    expect(relation.value.data.replyTo.messageId).toBe(sent.message.id)
    const key=randomUUID(),withdrawn=await s.call('withdrawChatMessage',{expectedVersion:1},p,0,'',key)
    expect(withdrawn.status,withdrawn.raw).toBe(200)
    expect(withdrawn.value.data.message.text).toBe('这条消息已撤回')
    expect(withdrawn.value.data.message).not.toHaveProperty('withdrawn')
    expect((await s.call('withdrawChatMessage',{expectedVersion:1},p,0,'',key)).status).toBe(200)
    expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('cancelled')
    const source=await s.call('chatMessageDetails',null,{id:s.personal.id,messageId:follow.value.data.message.id})
    expect(source.value.data.replyTo.withdrawn).toBe(true)
    expect(source.value.data.replyTo.text).not.toContain('合成普通问题')
    expect((await s.call('agentChatMessage',{text:'再次回复',replyToMessageId:sent.message.id},{id:s.personal.id})).status).toBe(400)
  })
  it('withdraws one group input and all its pending Agents without granting other members control',{timeout:20000},async()=>{
    const s=await setup(),{group,agents}=await colleagueGroup(s),input=address(agents)
    const sent=await s.call('sendChatMessage',{...input,intent:'ask_agent',agentContactIds:agents.map(a=>a.id),budget},{id:group.id})
    expect(sent.status,sent.raw).toBe(201)
    const p={id:group.id,messageId:sent.value.data.message.id}
    expect((await s.call('chatMessageDetails',null,p,1)).value.data.allowedActions).toEqual([])
    expect((await s.call('withdrawChatMessage',{expectedVersion:1},p,1)).status).toBe(403)
    expect((await s.call('withdrawChatMessage',{expectedVersion:1},p)).status).toBe(200)
    for(const turn of sent.value.data.turns)expect((await s.call('chatTurn',null,{id:turn.id})).value.data.status).toBe('cancelled')
    expect((await s.call('chatMessageDetails',null,p,1)).value.data.withdrawn).toBe(true)
  })
  it('rejects cross-conversation reply links and expired withdrawal without writing a message',{timeout:20000},async()=>{
    const s=await setup(),sent=await s.ask(),other=(await s.call('personalConversation',{}, {},1)).value.data.conversation
    const before=s.db.prepare('SELECT count(*) n FROM chat_messages').get()!.n
    expect((await s.call('agentChatMessage',{text:'不能跨会话引用',replyToMessageId:sent.message.id},{id:other.id},1)).status).toBe(404)
    expect(s.db.prepare('SELECT count(*) n FROM chat_messages').get()!.n).toBe(before)
    const chat=new ChatService(serviceFor(s.db,'member_A',s.config).c,s.config,()=>Date.now()+121000)
    const detail=chat.run('chatMessageDetails',{params:{id:s.personal.id,messageId:sent.message.id},query:{},headers:{},body:null}) as any
    expect(detail.data.allowedActions).toEqual([])
  })
})
