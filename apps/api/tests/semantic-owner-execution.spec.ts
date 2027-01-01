import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { setupAssistantProject, projectModelResult as result } from './helpers/assistant-project-fixture.js'
import { ChatWorker } from '../src/chat-worker.js'
import type { OwnerSemanticRoute } from '../src/owner-semantic-route.js'
import type { ModelCall, ModelInput } from '../src/execution-worker.js'
import { personalModelCapabilityHeader, personalModelCapabilityVersion } from '@research-agent-platform/contracts'

const headers = {'X-AcceptCat-File-Delegation':'files-v1','X-AcceptCat-Owner-File-Routing':'semantic-v1','X-AcceptCat-Workbench-Edit':'html-v1','X-AcceptCat-Task-Files':'files-v1','X-AcceptCat-Workbench-Jobs':'jobs-v1'}

it.each(['success', 'unknown usage', 'invalid prerequisite'] as const)('shares the exact remaining GLM preview budget and records %s', async outcome => {
  const a = await setupAssistantProject({ ...headers, [personalModelCapabilityHeader]: personalModelCapabilityVersion, 'x-acceptcat-team-tree': 'preview-v1' })
  const model = 'ZHIPU/GLM-5.3-Flash'
  const baseUrl = 'https://synthetic.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
  const created = await a.call('createPersonalModel', { name: '合成测试模型', provider: 'custom', model, baseUrl, enabled: true, apiKey: 'synthetic-compatible-only' })
  expect(created.status).toBe(201)
  const settings = (await a.call('personalModels')).value.data
  expect((await a.call('defaultPersonalModel', { configurationId: created.value.data.id, expectedVersion: settings.version })).status).toBe(200)
  const lab = (await a.call('createLab', { name: '合成课题组' })).value.data
  expect((await a.call('selectLab', { labId: lab.id })).status).toBe(200)
  const request = '请在当前课题组把“秋季读书会”拆成两项团队任务。第一项整理两条阅读礼仪，第二项用第一项的成果撰写群通知，明确第二项依赖第一项。根据组员公开能力推荐同伴，没资料就说没资料。只生成分工预览，等我确认再分配。'
  const sent = await a.call('agentChatMessage', { text: request, continuous: true }, { id: a.own.conversation.id })
  expect(sent.status).toBe(201)
  const turnId = sent.value.data.turn.id
  const classify = vi.fn(async (input: ModelInput) => {
    expect(input).toMatchObject({ provider: 'custom', model, baseUrl, ownerSemanticRouting: true, maxTokens: 2048, timeoutMs: 45000 })
    expect(JSON.parse(input.prompt).currentRequest).toBe(request)
    const route = outcome === 'success' ? { kind: 'tree', labDirectory: 'capabilities' } : { kind: 'handoff' }
    return { ...result(JSON.stringify(route)), elapsedMs: 18_425 }
  })
  const preview = vi.fn<ModelCall>(async (input, _signal, _credential, onTextDelta) => {
    expect(input).toMatchObject({ provider: 'custom', model, baseUrl, teamTaskPreview: true, maxTokens: 4096, timeoutMs: 71_575 })
    expect(input.ownerSemanticRouting).toBeUndefined()
    expect(onTextDelta).toBeUndefined()
    expect(JSON.parse(input.prompt)).toMatchObject({ currentRequest: request, selectedTeam: { name: '合成课题组' } })
    if (outcome === 'unknown usage') return { text: '', failure: 'TIMEOUT', inputTokens: null, outputTokens: null, elapsedMs: input.timeoutMs }
    const nodes = [
      { kind: 'project', title: '秋季读书会', parent: null },
      { kind: 'task', title: '整理两条阅读礼仪', parent: 0 },
      { kind: 'task', title: '撰写群通知', parent: 0, dependsOn: [outcome === 'invalid prerequisite' ? 0 : 1] },
    ]
    return { ...result(JSON.stringify({ nodes, recommendations: [] })), elapsedMs: 71_500 }
  })
  await new ChatWorker(a.db, a.config, preview, undefined, () => Date.now() + 2000, undefined, classify).tick()
  expect(classify).toHaveBeenCalledOnce()
  expect(preview).toHaveBeenCalledOnce()
  const live = await a.call('chatTurnLive', null, { id: turnId })
  expect(live.status).toBe(200)
  const { turn, progress } = live.value.data
  expect(turn.budget).toEqual({ maxTokens: 16_000, maxSeconds: 90 })
  if (outcome === 'unknown usage') {
    expect(turn).toMatchObject({ status: 'failed', failure: 'MODEL_FAILED', allowedActions: [], remainingBudget: null,
      outputMessageId: null, usage: { inputTokens: null, outputTokens: null, elapsedMs: 90_000 } })
    expect(turn).not.toHaveProperty('assistantReceipt')
    expect(progress).toMatchObject({ phase: 'stopped', text: '', finalMessageId: null })
  } else if (outcome === 'invalid prerequisite') {
    expect(turn).toMatchObject({ status: 'failed', failure: 'INVALID_MODEL_OUTPUT', outputMessageId: null,
      usage: { inputTokens: 200, outputTokens: 200, elapsedMs: 89_925 } })
    expect(turn).not.toHaveProperty('assistantReceipt')
    expect(progress).toMatchObject({ phase: 'stopped', text: '', finalMessageId: null })
  } else {
    expect(turn).toMatchObject({ status: 'succeeded', assistantReceipt: { kind: 'team_tree', preview: { labId: lab.id, nodes: [
      { title: '秋季读书会' }, { title: '整理两条阅读礼仪' }, { title: '撰写群通知' },
    ] } },
      usage: { inputTokens: 200, outputTokens: 200, elapsedMs: 89_925 } })
    expect(progress).toMatchObject({ phase: 'final', finalMessageId: turn.outputMessageId })
  }
  expect(a.db.prepare('SELECT count(*) AS n FROM team_task_nodes').get()?.n).toBe(0)
})

it('reads the human roster when collaboration conflicts with a directory lookup', async () => {
  const a = await setupAssistantProject(headers)
  const lab = (await a.call('createLab', { name: '合成课题组' })).value.data
  expect((await a.call('selectLab', { labId: lab.id })).status).toBe(200)
  const request = '想请人搭把手，可以先告诉我本课题组有哪些人吗？'
  const sent = await a.send(request)
  const classify = vi.fn(async () => result(JSON.stringify({ kind: 'collaborate', labDirectory: 'roster',
    evidence: '请人搭把手', agentIds: [a.specialist.id] })))
  const answer = vi.fn(async (input: ModelInput) => {
    const prompt = JSON.parse(input.prompt)
    expect(prompt).not.toHaveProperty('localSpecialists')
    expect(prompt.readResults).toMatchObject([{ request: { kind: 'read_lab_directory', view: 'roster' },
      data: { labName: '合成课题组', totalCount: 1, records: [['合成项目负责人', 'No published description']] } }])
    return result(JSON.stringify({ kind: 'delegate', contactId: a.specialist.id, authorizationEvidence: request }))
  })
  await new ChatWorker(a.db, a.config, answer, undefined, Date.now, undefined, classify).tick()
  expect(classify).toHaveBeenCalledOnce()
  expect(answer).toHaveBeenCalledOnce()
  const turn = (await a.call('chatTurn', null, { id: sent.turn.id })).value.data
  expect(turn).toMatchObject({ status: 'succeeded', failure: null })
  expect(turn).not.toHaveProperty('assistantReceipt')
  const message = (await a.call('chatMessageDetails', null, { id: a.own.conversation.id, messageId: turn.outputMessageId })).value.data.message
  expect(message.text).toContain('合成项目负责人')
  expect(message.text).not.toContain(a.specialist.displayName)
  expect(a.db.prepare('SELECT count(*) AS n FROM chat_turns').get()?.n).toBe(1)
})

it.each(['qwen','doubao'] as const)('classifies private dialogue and bounded delegation with the selected %s runtime', async provider=>{
  const a=await setupAssistantProject(headers)
  const model=(await a.call('createPersonalModel',{name:`Synthetic ${provider}`,provider,model:'synthetic-model',enabled:true,apiKey:'synthetic-provider-only'})).value.data
  const settings=(await a.call('personalModels')).value.data
  expect((await a.call('defaultPersonalModel',{configurationId:model.id,expectedVersion:settings.version})).status).toBe(200)
  const casual='帮我研究一下群体的空间安排如何影响实验结果？'
  const sent=await a.send(casual)
  expect(sent.turn.status).toBe('queued')
  const routeCall=vi.fn(async(input:ModelInput)=>{
    expect(input.provider).toBe(provider)
    expect(input.model).toBe('synthetic-model')
    expect(input.reasoningEffort).toBeUndefined()
    expect(JSON.parse(input.prompt).currentRequest).toBe(casual)
    return result(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[]}))
  })
  const answer=vi.fn(async(input:ModelInput)=>{
    expect(input.provider).toBe(provider)
    expect(JSON.parse(input.prompt)).not.toHaveProperty('localSpecialists')
    expect(input.system).not.toContain('kind:"delegate"')
    return result('可以比较不同空间安排下的实验结果。')
  })
  await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,routeCall).tick()
  expect(routeCall).toHaveBeenCalledOnce();expect(answer).toHaveBeenCalledOnce()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(turn).toMatchObject({status:'succeeded'})
  expect(turn).not.toHaveProperty('assistantReceipt')
  const request='交由最擅长比较研究方案的同事，核对当前两个方案的差异。'
  const delegated=await a.send(request)
  const classify=vi.fn(async(input:ModelInput)=>{
    expect(input.provider).toBe(provider)
    expect(JSON.parse(input.prompt).agents).toContainEqual(expect.objectContaining({id:a.specialist.id}))
    return result(JSON.stringify({kind:'collaborate',agentIds:[a.specialist.id],evidence:request}))
  })
  const plan=vi.fn(async(input:ModelInput)=>{
    expect(input.provider).toBe(provider)
    expect(JSON.parse(input.prompt).localSpecialists.map((agent:{id:string})=>agent.id)).toEqual([a.specialist.id])
    return result(JSON.stringify({kind:'delegate',contactId:a.specialist.id,profile:null,authorizationEvidence:request,requiredCapability:'text'}))
  })
  await new ChatWorker(a.db,a.config,plan,undefined,Date.now,undefined,classify).tick()
  expect(classify).toHaveBeenCalledOnce();expect(plan).toHaveBeenCalledOnce()
  expect((await a.call('chatTurn',null,{id:delegated.turn.id})).value.data).toMatchObject({status:'succeeded',assistantReceipt:{kind:'delegate',contactId:a.specialist.id}})
})

it('uses the current semantic file commission and never commits rejected, quoted or failed requests', async () => {
  const a = await setupAssistantProject(headers)
  const count = () => a.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n
  for(const [text, fileUsage] of [
    ['不是请你做，只是问问能否生成 Word 文件','create'],
    ['不要把这段内容做成 Word 文档','create'],
    ['比如“给我一份报告”只是举例说明','create'],
    ['不要创建论文写作工作区','workspace'],
    ['你支持生成 Word 吗？','create'],
  ] as const){
    const sent=await a.send(text)
    expect(sent.turn.status).toBe('queued')
    const answer=vi.fn(async()=>result('意外执行'))
    await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'file',fileUsage,format:'docx',evidence:text,fileSource:'none'}))).tick()
    expect((await a.call('chatTurn',null,{id:sent.turn.id})).value.data).not.toHaveProperty('assistantReceipt')
    expect(answer).not.toHaveBeenCalled()
    expect(count()).toBe(0)
  }
  const request='A printable edition of the morning agenda would be perfect.'
  const sent=await a.send(request)
  const answer=vi.fn(async()=>result('意外执行'))
  await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'file',fileUsage:'create',format:'pdf',fileSource:'none',evidence:request}))).tick()
  expect(answer).not.toHaveBeenCalled()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  expect((await a.call('personalWorkTask',null,{id:turn.assistantReceipt.taskId})).value.data).toMatchObject({goal:request,workbenchJob:{format:'pdf',delegation:true}})
  expect(count()).toBe(1)

  const failed=await a.send('Make a second printable edition.')
  await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>({...result(''),failure:'MODEL_FAILED'})).tick()
  expect((await a.call('chatTurn',null,{id:failed.turn.id})).value.data).not.toHaveProperty('assistantReceipt')
  expect(count()).toBe(1)
})

it('authorizes selected attachment metadata for semantic read and revision, then omits it when changing topic', async () => {
  const a=await setupAssistantProject(headers)
  const secret='SYNTHETIC_ATTACHMENT_CONTENT_0123456789'
  const file=await a.file('notes.txt',secret)
  const messages=[
    {request:'把上面那份东西的要点归纳给我', route:{kind:'chat',fileUsage:'read',fileSource:'attachment',fileMessageId:file.id},includesFile:true},
    {request:'换个话题，今晚吃啥？',route:{kind:'chat'},includesFile:false},
  ] satisfies {request:string;route:OwnerSemanticRoute;includesFile:boolean}[]
  for(const {request,route,includesFile} of messages){
    const sent=await a.send(request)
    const semantic=vi.fn(async(input:ModelInput)=>{
      expect(JSON.parse(input.prompt).files).toContainEqual(expect.objectContaining({id:file.id,filename:'notes.txt'}))
      expect(input.prompt).not.toContain(secret)
      return result(JSON.stringify(route))
    })
    const answer=vi.fn(async(input:ModelInput)=>{
      expect(input.prompt.includes(secret)).toBe(includesFile)
      return result('收到，按本轮要求回答。')
    })
    await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,semantic).tick()
    expect(semantic).toHaveBeenCalledOnce();expect(answer).toHaveBeenCalledOnce()
    expect((await a.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'succeeded'})
  }
  const request='把刚才材料重排成各段小标题，每段另附一行要点，交一份可打印版本。'
  const sent=await a.send(request)
  await new ChatWorker(a.db,a.config,async()=>result('Unexpected model call'),undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'file',fileUsage:'revise',fileSource:'attachment',fileMessageId:file.id,format:'pdf',evidence:request}))).tick()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  expect((await a.call('personalWorkTask',null,{id:turn.assistantReceipt.taskId})).value.data.workbenchJob).toMatchObject({format:'pdf',delegation:true})
})

it('accepts a team writing preference but requires an explicitly requested team template', async () => {
  const a = await setupAssistantProject(headers)
  const file = await a.file('research-note.txt','Synthetic observations for the report.')
  const normal = '请根据这次上传的论文，按我们课题组平时的写法，重新写一份完整的中文报告，做好后把可编辑的 Word 文档发给我。'
  const explicit = '请根据这次上传的论文，使用课题组统一模板写报告，做好后把可编辑的 Word 文档发给我。'
  const concrete = '请用实验室去年的定稿作为排版底稿，根据这次上传的论文写报告并把 Word 文档发给我。'
  const decline = '不要用实验室去年的定稿作为排版底稿，根据这次上传的论文写报告并把 Word 文档发给我。'
  const cases = [
    {request: normal, needsGroupTemplate: true, groupTemplateEvidence: '按我们课题组平时的写法', blocked: false},
    {request: explicit, needsGroupTemplate: false, groupTemplateEvidence: undefined, blocked: true},
    {request: concrete, needsGroupTemplate: true, groupTemplateEvidence: '用实验室去年的定稿作为排版底稿', blocked: true},
    {request: decline, needsGroupTemplate: true, groupTemplateEvidence: '用实验室去年的定稿作为排版底稿', blocked: false},
  ]
  const answer = vi.fn(async () => result('Unexpected model call'))
  for (const {request, needsGroupTemplate, groupTemplateEvidence, blocked} of cases) {
    const sent = await a.send(request)
    const classify = vi.fn(async (input: ModelInput) => {
      expect(input.system).toContain("A team's usual writing style or conventions are preferences.")
      return result(JSON.stringify({kind:'file',fileUsage:'create',format:'docx',fileSource:'attachment',fileMessageId:file.id,
        evidence:request,needsGroupTemplate,groupTemplateEvidence}))
    })
    expect(await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,classify).tick()).toBe(true)
    expect(classify).toHaveBeenCalledOnce()
    const {value:{data:turn}} = await a.call('chatTurn',null,{id:sent.turn.id})
    expect(turn.status).toBe('succeeded')
    if (blocked) {
      expect(turn).not.toHaveProperty('assistantReceipt')
      const {value:{data:{message}}} = await a.call('chatMessageDetails',null,{id:a.own.conversation.id,messageId:turn.outputMessageId})
      expect(message.text).toContain('先从团队资料里选择有权使用的模板')
    } else {
      expect(turn).toMatchObject({assistantReceipt:{kind:'work_task'}})
      const work = (await a.call('personalWorkTask',null,{id:turn.assistantReceipt.taskId})).value.data
      expect(work).toMatchObject({goal:request,workbenchJob:{format:'docx',delegation:true,
        chatSource:{messageId:file.id,filename:'research-note.txt'}}})
    }
  }
  expect(answer).not.toHaveBeenCalled()
  expect(a.db.prepare('SELECT count(*) AS n FROM personal_work_tasks').get()?.n).toBe(2)
})

it('limits semantic specialist selection to the model-selected authorized role and rejects denied collaboration',async()=>{
  const a=await setupAssistantProject(headers)
  const other=(await a.call('createPersonalAgent',{displayName:'文字编辑助理',introduction:'修订文字',capabilityDescription:'编辑标题及通顺度',personality:'直接'})).value.data
  for(const [request,selected,proposed] of [
    ['让最懂方案比较的同事复核我们的选择。',a.specialist.id,other.id],
    ['不要让其他助理参与这项工作。',a.specialist.id,a.specialist.id],
  ] as const){
    const sent=await a.send(request)
    const answer=vi.fn(async(input:ModelInput)=>{
      return result(JSON.stringify({kind:'delegate',contactId:proposed,profile:null,authorizationEvidence:request,requiredCapability:'text'}))
    })
    await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'collaborate',agentIds:[selected],evidence:request}))).tick()
    expect(answer).toHaveBeenCalledOnce()
    expect(JSON.parse(answer.mock.calls[0]![0].prompt).localSpecialists.map((x:{id:string})=>x.id)).toEqual([selected])
    expect((await a.call('chatTurn',null,{id:sent.turn.id})).value.data).not.toHaveProperty('assistantReceipt')
  }
  const request='交由最擅长比较研究方案的同事，核对当前两个方案的差异。'
  const sent=await a.send(request)
  const answer=vi.fn(async(input:ModelInput)=>result(JSON.stringify({kind:'delegate',contactId:a.specialist.id,profile:null,authorizationEvidence:request,requiredCapability:'text'})))
  await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'collaborate',agentIds:[a.specialist.id],evidence:request}))).tick()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'delegate',contactId:a.specialist.id,status:'queued'}})
  expect(JSON.parse(answer.mock.calls[0]![0].prompt).localSpecialists.map((x:{id:string})=>x.id)).toEqual([a.specialist.id])
  const child=a.db.prepare('SELECT root_id,document FROM chat_turns WHERE id=?').get(turn.assistantReceipt.turnId)!
  expect(child.root_id).toBe(sent.turn.id)
  expect(JSON.parse(String(child.document)).agentContactId).toBe(a.specialist.id)
})

it('keeps the actual HTML original and preserves scoped edit instructions',async()=>{
  const a=await setupAssistantProject(headers)
  const original=Buffer.from('<h1 style="color:blue">冬季读书会</h1>\n<p>Keep this</p>')
  const sha256=createHash('sha256').update(original).digest('hex')
  const request='把这个网页上“冬季读书会”的蓝色标题改成紫色（#7C3AED），其他地方保持原样。'
  const sent=(await a.call('agentFileMessage',{filename:'winter.html',text:request,mediaType:'text/html',contentBase64:original.toString('base64')},{id:a.own.conversation.id})).value.data
  expect(sent.turn.status).toBe('queued')
  const answer=vi.fn(async()=>result('Unexpected model call'))
  const run=async(text:string,fileMessageId:string)=>new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,async()=>result(JSON.stringify({kind:'file',fileUsage:'revise',format:'html',fileSource:'attachment',fileMessageId,evidence:text}))).tick()
  await run(request,sent.message.id)
  const first=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(first).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  const checkTask=(taskId:string,text:string)=>{
    const doc=JSON.parse(String(a.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(taskId)!.document))
    expect(doc.goal).toBe(text)
    expect(doc.workspaceSetup).toMatchObject({chatOriginal:{messageId:sent.message.id,sha256,html:true},automaticEdit:{delegation:{format:'html'}}})
  }
  checkTask(first.assistantReceipt.taskId,request)
  const nextText='标题紫色再深一档，其他地方别动，不要修改其他地方。'
  const next=(await a.call('agentChatMessage',{text:nextText,fileSelection:{messageId:sent.message.id}},{id:a.own.conversation.id})).value.data
  await run(nextText,sent.message.id)
  const second=(await a.call('chatTurn',null,{id:next.turn.id})).value.data
  expect(second).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  checkTask(second.assistantReceipt.taskId,nextText)
  expect(answer).not.toHaveBeenCalled()
})

it.each(['', '取消吧。'])('keeps separately quoted text steps independent of a mistaken file suggestion, respecting cancellation %s',async suffix=>{
  const a=await setupAssistantProject(headers)
  const instruction='请你持续跟进这次星空科普文案项目，拆成两个独立步骤并由你自己依次执行，完成后交给我验收。'
  const outcome='第一步列出两条观星注意事项，第二步写成活动提示。'
  const sent=await a.send(instruction+outcome+'只交付文字，不要生成文件。'+suffix)
  const classify=async()=>result(JSON.stringify({kind:'collaborate',format:'docx',fileUsage:'create',evidence:instruction}))
  const answer=async()=>result(JSON.stringify({kind:'project',requiredCapability:'text',
    mandate:{kind:'continuing_ownership',instruction,outcome},
    project:{title:'星空科普文案项目',goal:outcome,dueAt:null,timeZone:'Asia/Shanghai',authorizationEvidence:instruction,
      coordinatorFallbackReason:'用户要求本人执行两个步骤',
      commitments:['列出两条观星注意事项','写成活动提示'].map(title=>({title,kind:'agent',contactId:null,instructions:title,acceptanceCriteria:'核对文字说明',dueAt:null}))}}))
  await new ChatWorker(a.db,a.config,answer,undefined,Date.now,undefined,classify).tick()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  if(!suffix)expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  expect(a.db.prepare('SELECT count(*) n FROM assistant_project_commitments').get()!.n).toBe(suffix?0:2)
})

it.each(['matching','conflicting','invented'] as const)('validates %s repeated evidence in a two-step project envelope',async mode=>{
  const a=await setupAssistantProject(headers)
  const instruction='由你全程负责，分两步按顺序自己完成'
  const outcome='先整理两条现场阅读礼仪，再把这两条写成一则八十字左右的群通知'
  const request=`这回的读书会通知${instruction}，做完给我验收。${outcome}。只给文字，不用生成文件。`
  const sent=await a.send(request)
  const nested=mode==='invented'?`${request}额外委托未发送给你的安排。`:request
  const project={title:'读书会通知',goal:outcome,dueAt:null,timeZone:'Asia/Shanghai',authorizationEvidence:nested,sourceMessageIds:[sent.message.id],
    commitments:['整理两条现场阅读礼仪','写成八十字左右的群通知'].map(title=>({title,kind:'agent',contactId:null,instructions:title,acceptanceCriteria:'核对文字说明',dueAt:null}))}
  const first=JSON.stringify({kind:'project',requiredCapability:'text',authorizationEvidence:mode==='conflicting'?`${request}另一条指令。`:nested,
    mandate:{kind:'continuing_ownership',instruction,outcome},project})
  const reply=`${first.slice(0,-1)},"project":${JSON.stringify({...project,coordinatorFallbackReason:'用户明确要求个人助理执行'})}}`
  const classify=async()=>result(JSON.stringify({kind:'collaborate',evidence:request}))
  await new ChatWorker(a.db,a.config,async()=>result(reply),undefined,Date.now,undefined,classify).tick()
  const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
  if(mode==='matching')expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
  else expect(turn).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null})
  expect(a.db.prepare('SELECT count(*) n FROM assistant_project_commitments').get()!.n).toBe(mode==='matching'?2:0)
})

it('accepts either outer coordinator explanation spelling and repeated evidence without loosening the project envelope',async()=>{
  const a=await setupAssistantProject(headers)
  const instruction='由你全程负责并按顺序执行'
  const outcome='先整理读书会礼仪，再写一则群通知'
  const request=`本次${instruction}。${outcome}。完成后给我验收，只给文字。`
  const reason='用户明确要求个人助理执行两个步骤'
  const expectedCount=()=>a.db.prepare('SELECT count(*) n FROM assistant_project_commitments').get()!.n
  for(const variant of ['conflicting reason','unlisted field','compatible','compatible qualified'] as const){
    const sent=await a.send(request)
    const project={title:'读书会通知',goal:outcome,dueAt:null,timeZone:'Asia/Shanghai',authorizationEvidence:request,sourceMessageIds:[sent.message.id],
      ...(variant==='conflicting reason'?{coordinatorFallbackReason:'不同的项目说明'}:{}),
      commitments:['整理读书会礼仪','写一则群通知'].map(title=>({title,kind:'agent',contactId:null,instructions:title,acceptanceCriteria:'核对文字交付',dueAt:null}))}
    const reasonProperty=variant==='compatible qualified'?'project.coordinatorFallbackReason':'coordinatorFallbackReason'
    const answer={kind:'project',requiredCapability:'text',authorizationEvidence:request,[reasonProperty]:reason,
      mandate:{kind:'continuing_ownership',instruction,outcome},project,...(variant==='unlisted field'?{actions:[]}:{} )}
    const classify=async()=>result(JSON.stringify({kind:'collaborate',evidence:request,agentIds:[a.specialist.id]}))
    await new ChatWorker(a.db,a.config,async input=>{
      expect(JSON.parse(input.prompt).localSpecialists).toContainEqual(expect.objectContaining({id:a.specialist.id}))
      return result(JSON.stringify(answer))
    },undefined,Date.now,undefined,classify).tick()
    const turn=(await a.call('chatTurn',null,{id:sent.turn.id})).value.data
    if(variant.startsWith('compatible'))expect(turn).toMatchObject({status:'succeeded',assistantReceipt:{kind:'work_task'}})
    else expect(turn).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null})
    expect(expectedCount()).toBe(variant==='compatible qualified'?4:variant==='compatible'?2:0)
  }
})
