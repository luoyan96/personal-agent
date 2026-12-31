import { expect, it } from 'vitest'
import { personalModelCapabilityHeader, personalModelCapabilityVersion } from '@research-agent-platform/contracts'
import { ChatWorker } from '../src/chat-worker.js'
import { ownerSemanticRouteSystem, parseOwnerSemanticRoute } from '../src/owner-semantic-route.js'
import { chatInputTokenBound } from '../src/chat-model-input.js'
import type { ModelCall, ModelInput } from '../src/execution-worker.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

it('accepts only context IDs presented to the classifier and keeps the valid intent', () => {
  const result = projectModelResult(JSON.stringify({
    kind:'read', relevantDialogueIds:['visible','invented','visible'],
    relevantMemoryIds:['revoked'], useActiveTopic:true,
  }))
  expect(parseOwnerSemanticRoute(result,[],['visible'],[])).toEqual({
    kind:'read', relevantDialogueIds:['visible'], relevantMemoryIds:[],useActiveTopic:false,
  })
  expect(parseOwnerSemanticRoute(projectModelResult('{"kind":"todo"}'),[])).toEqual({kind:'read'})
})

it('requires an authoritative task read when the file-capable classifier mistakes a task question for attachment reading', async () => {
  const s=await setupAssistantProject({'x-acceptcat-file-delegation':'files-v1','x-acceptcat-owner-file-routing':'semantic-v1'})
  const task=await s.call('createPersonalTodo',{title:'合成测试：核对试验数据'})
  expect(task.status).toBe(201)
  const sent=await s.send('我目前有哪些待办？')
  let calls=0
  const classify=async(input:{prompt:string})=>{
    expect(JSON.parse(input.prompt).files).toEqual([])
    return projectModelResult('{"kind":"chat","fileUsage":"read"}')
  }
  const answer=async(input:{prompt:string;ownerReadSchema?:Record<string,unknown>})=>{
    if(++calls===1){
      expect(input.ownerReadSchema).toBeDefined()
      return projectModelResult('{"kind":"read","request":{"kind":"search_tasks","query":""}}')
    }
    expect(JSON.parse(input.prompt).readResults[0].data.records).toEqual(expect.arrayContaining([expect.objectContaining({title:'合成测试：核对试验数据'})]))
    return projectModelResult('当前需要核对试验数据。')
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect(calls).toBe(2)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('succeeded')
})

it('uses selected speaker history across a correction and excludes it on a topic shift', async () => {
  const s = await setupAssistantProject()
  const old = await s.send('UNRELATED_DIALOGUE_CANARY：上周说过的数据。')
  await s.tick(async()=>projectModelResult('旧讨论。'))
  const question = await s.send('合成讨论：路线A与路线B有什么差别？')
  await s.tick(async()=>projectModelResult('路线A侧重速度，路线B侧重准确性。'))
  const priorTurn = (await s.call('chatTurn',null,{id:question.turn.id})).value.data
  const correction = await s.send('不是，我指的是第二种的可复现性。')
  const classify = async (input: {prompt:string}) => {
    const prompt = JSON.parse(input.prompt)
    expect(prompt.recentOwnerDialogue).toEqual(expect.arrayContaining([
      expect.objectContaining({ id:question.message.id,origin:'human' }),
      expect.objectContaining({ id:priorTurn.outputMessageId,origin:'model',text:expect.stringContaining('路线B') }),
    ]))
    return projectModelResult(JSON.stringify({
      kind:'chat',relevantDialogueIds:[question.message.id,priorTurn.outputMessageId],
      relevantMemoryIds:[],useActiveTopic:false,
    }))
  }
  const answer = async (input:{prompt:string}) => {
    expect(input.prompt).toContain('路线A与路线B')
    expect(input.prompt).toContain('路线B侧重准确性')
    expect(input.prompt).toContain('可复现性')
    expect(input.prompt).not.toContain('UNRELATED_DIALOGUE_CANARY')
    expect(input.prompt).not.toContain(old.message.id)
    return projectModelResult('评估路线B的可复现性需要确认参数与输入的一致性。')
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect((await s.call('chatTurn',null,{id:correction.turn.id})).value.data.status).toBe('succeeded')
  const next = await s.send('现在谈谈如何起草个人简介。')
  const newAnswer = async (input:{prompt:string}) => {
    expect(input.prompt).toContain('个人简介')
    expect(input.prompt).not.toContain('路线B')
    expect(input.prompt).not.toContain('UNRELATED_DIALOGUE_CANARY')
    return projectModelResult('可以先确定个人简介的读者。')
  }
  expect(await new ChatWorker(s.db,s.config,newAnswer,undefined,Date.now,undefined,async()=>projectModelResult(
    JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[],useActiveTopic:false}))).tick()).toBe(true)
  expect((await s.call('chatTurn',null,{id:next.turn.id})).value.data.status).toBe('succeeded')
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()?.n).toBe(0)
})

it('passes the explicitly quoted older dialogue to the answer even when the classifier omits its ID',async()=>{
  const s=await setupAssistantProject({'X-AcceptCat-File-Delegation':'files-v1','X-AcceptCat-Owner-File-Routing':'semantic-v1'})
  const original=await s.send('合成原话：独立标注流程包含三步。')
  await s.tick(async()=>projectModelResult('先分发匿名编号，然后独立标注，最后汇总差异。'))
  const earlier=(await s.call('chatTurn',null,{id:original.turn.id})).value.data
  for(let i=0;i<85;i++)s.s.message(s.own.conversation.id,{senderContactId:s.s.human().id,origin:'human',text:`无关的对话 ${i}`,mentions:[],resources:[],actionIds:[],turnId:null})
  const followup=(await s.call('agentChatMessage',{text:'继续解释一下第二步。',replyToMessageId:earlier.outputMessageId},{id:s.own.conversation.id})).value.data
  expect(followup.turn.status).toBe('queued')
  const classify=async(input:{prompt:string})=>{
    const prompt=JSON.parse(input.prompt)
    expect(prompt.replyToMessageIds).toEqual([earlier.outputMessageId])
    expect(prompt.recentOwnerDialogue).toContainEqual(expect.objectContaining({id:earlier.outputMessageId}))
    return projectModelResult(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[]}))
  }
  const answer=async(input:{prompt:string})=>{
    const prompt=JSON.parse(input.prompt)
    expect(prompt.currentRequest.messageIds).toEqual([followup.message.id])
    expect(prompt.replyToMessageIds).toEqual([earlier.outputMessageId])
    expect(prompt.messages).toContainEqual([earlier.outputMessageId,'model',1,'先分发匿名编号，然后独立标注，最后汇总差异。'])
    expect(input.prompt).not.toContain('无关的对话')
    return projectModelResult('第二步应由标注员独立完成。')
  }
  await new ChatWorker(s.db,s.config,answer,undefined,Date.now,undefined,classify).tick()
  expect((await s.call('chatTurn',null,{id:followup.turn.id})).value.data).toMatchObject({status:'succeeded'})
})

it('keeps semantic continuation with a missing named target out of unrelated work', async () => {
  const s = await setupAssistantProject()
  await s.create()
  const request = await s.send('把那个未建档的气候报告再往前推。')
  const reply = async (input:{prompt:string}) => {
    expect(input.prompt).not.toContain('合成研究方案核对')
    return projectModelResult('请指出气候报告的原记录。')
  }
  const classifier = async()=>projectModelResult(JSON.stringify({
    kind:'continue',query:'气候报告',evidence:'把那个未建档的气候报告再往前推。',
    relevantDialogueIds:[],relevantMemoryIds:[],useActiveTopic:false,
  }))
  expect(await new ChatWorker(s.db,s.config,reply,undefined,Date.now,undefined,classifier).tick()).toBe(true)
  const turn=(await s.call('chatTurn',null,{id:request.turn.id})).value.data
  expect(turn.status).toBe('succeeded')
  const details=(await s.call('chatMessageDetails',null,{id:turn.conversationId,messageId:turn.outputMessageId})).value.data
  expect(details.message.text).toBe('请指出气候报告的原记录。')
  const stored=JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(turn.id)?.request_json))
  expect(stored.assistantContinuation).toBeUndefined()
})

it('reserves classifier budget for memory, agent candidates and the response with long history', async () => {
  const s = await setupAssistantProject()
  const memory = await s.call('createPersonalMemory',{topic:'合成偏好',content:'使用开放格式',scope:'general'})
  expect(memory.status).toBe(201)
  for(let i=0;i<16;i++){
    s.s.message(s.own.conversation.id,{senderContactId:s.s.human().id,origin:'human',
      text:`过去的记录${i} `+'讨论文字'.repeat(140),mentions:[],resources:[],actionIds:[],turnId:null})
  }
  const sent=await s.send('可以讨论一下输出格式吗？')
  const calls:ModelInput[]=[]
  const classifier:ModelCall=async input=>{
    calls.push(input)
    return projectModelResult(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[],useActiveTopic:false}))
  }
  expect(await new ChatWorker(s.db,s.config,async()=>projectModelResult('可以按可读性和兼容性比较。'),undefined,Date.now,undefined,classifier).tick()).toBe(true)
  expect(calls).toHaveLength(1)
  const input=calls[0]!
  const {researchCatalog,learnedCandidates,...routingContext}=JSON.parse(input.prompt)
  expect(routingContext.agents).toEqual(expect.arrayContaining([expect.objectContaining({id:s.specialist.id})]))
  expect(routingContext.personalMemories).toEqual(expect.arrayContaining([expect.objectContaining({topic:'合成偏好'})]))
  expect(chatInputTokenBound(ownerSemanticRouteSystem,JSON.stringify(routingContext))).toBeLessThanOrEqual(8000)
  expect(sent.turn.budget.maxTokens-chatInputTokenBound(input.system,input.prompt)-input.maxTokens).toBeGreaterThan(6000)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('succeeded')
})

it('admits all 24 short visible memory labels when the routing budget permits',async()=>{
  const s=await setupAssistantProject()
  const ids:string[]=[]
  for(let i=0;i<24;i++){
    const memory=await s.call('createPersonalMemory',{topic:`合成主题 ${i}`,content:`合成事实 ${i}`,scope:'general'})
    expect(memory.status).toBe(201)
    ids.push(memory.value.data.id)
  }
  const sent=await s.send('今天讨论实验安排。')
  const calls:ModelInput[]=[]
  const classifier:ModelCall=async input=>{
    calls.push(input)
    return projectModelResult(JSON.stringify({kind:'chat',relevantMemoryIds:[],relevantDialogueIds:[]}))
  }
  await new ChatWorker(s.db,s.config,async()=>projectModelResult('可以先确定实验的时间和设计。'),undefined,Date.now,undefined,classifier).tick()
  expect(calls).toHaveLength(1)
  const input=calls[0]!
  const {researchCatalog,learnedCandidates,...routingContext}=JSON.parse(input.prompt)
  const candidates=routingContext.personalMemories as {id:string}[]
  expect(candidates.map(candidate=>candidate.id)).toEqual(expect.arrayContaining(ids))
  expect(chatInputTokenBound(ownerSemanticRouteSystem,JSON.stringify(routingContext))).toBeLessThanOrEqual(8000)
  expect(sent.turn.budget.maxTokens-chatInputTokenBound(input.system,input.prompt)-input.maxTokens).toBeGreaterThan(6000)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('succeeded')
})

it('does not dispatch with a personal memory revoked during semantic classification', async () => {
  const s=await setupAssistantProject()
  const memory=(await s.call('createPersonalMemory',{topic:'合成研究习惯',content:'保留实验原始日志',scope:'topic'})).value.data
  const sent=await s.send('这次实验该保留哪些记录？')
  let dispatched=false
  const classify=async (input:{prompt:string})=>{
    expect(JSON.parse(input.prompt).personalMemories).toEqual(expect.arrayContaining([expect.objectContaining({id:memory.id})]))
    expect((await s.call('decidePersonalMemory',{expectedVersion:memory.version,decision:'revoke'},{id:memory.id})).status).toBe(200)
    return projectModelResult(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[memory.id],useActiveTopic:false}))
  }
  expect(await new ChatWorker(s.db,s.config,async()=>{
    dispatched=true
    return projectModelResult('旧记忆不应进入回答。')
  },undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect(dispatched).toBe(false)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'cancelled',failure:'INPUT_CHANGED'})
})

it.each([1800,2600])('preserves the original request and read protocol with %s characters of background',async length=>{
  const s=await setupAssistantProject()
  const text='背景：'+'研'.repeat(length)+'。请问我目前有哪些待办？'
  const sent=await s.send(text)
  let classifiers=0,answers=0
  const classify=async(input:{prompt:string})=>{
    classifiers++
    expect(JSON.parse(input.prompt).currentRequest).toBe(text)
    return projectModelResult('{"kind":"read","taskSearchScope":"inventory"}')
  }
  const answer=async(input:{prompt:string;ownerReadSchema?:Record<string,unknown>})=>{
    const prompt=JSON.parse(input.prompt)
    expect(prompt.messages.some((message:unknown[])=>message.includes(text))).toBe(true)
    if (++answers===1){
      expect(input.ownerReadSchema).toBeDefined()
      return projectModelResult('{"kind":"read","request":{"kind":"search_tasks","query":""}}')
    }
    expect(prompt.readResults).toHaveLength(1)
    return projectModelResult('已查询当前待办。')
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,Date.now,undefined,classify).tick()).toBe(true)
  const turn=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(classifiers).toBe(1)
  expect(answers,JSON.stringify(JSON.parse(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)?.request_json)).modelInputDiagnostic)).toBe(2)
  expect(turn.status).toBe('succeeded')
})

it('retries malformed classification once without admitting unclassified output',async()=>{
  const s=await setupAssistantProject(),text='请帮我检查一下当前待办。',sent=await s.send(text)
  let classifiers=0,answers=0
  const classify=async(input:{prompt:string})=>{
    expect(JSON.parse(input.prompt).currentRequest).toBe(text)
    classifiers++
    return projectModelResult('格式错误')
  }
  expect(await new ChatWorker(s.db,s.config,async()=>{
    answers++
    return projectModelResult('你没有待办。')
  },undefined,Date.now,undefined,classify).tick()).toBe(true)
  const turn=(await s.call('chatTurn',null,{id:sent.turn.id})).value.data
  expect(classifiers).toBe(2)
  expect(answers).toBe(0)
  expect(turn).toMatchObject({status:'failed',failure:'INVALID_MODEL_OUTPUT',outputMessageId:null,usage:{inputTokens:200,outputTokens:200}})
})

it('recovers a valid classification only after one bounded format correction',async()=>{
  const s=await setupAssistantProject(),sent=await s.send('天空为什么是蓝色的？')
  let classifiers=0,answers=0
  const classify=async(input:{system:string;prompt:string})=>{
    expect(JSON.parse(input.prompt).currentRequest).toBe('天空为什么是蓝色的？')
    if (++classifiers===1) return projectModelResult('格式错误')
    expect(input.system).toContain('The previous classification was invalid')
    return projectModelResult('{"kind":"chat"}')
  }
  expect(await new ChatWorker(s.db,s.config,async()=>{
    answers++
    return projectModelResult('由于大气对短波长光的散射。')
  },undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect(classifiers).toBe(2)
  expect(answers).toBe(1)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'succeeded',usage:{inputTokens:300,outputTokens:300}})
})

it.each([
  { provider: 'deepseek', model: 'deepseek-flash', firstTimeout: 15_000, firstElapsed: 8000, retryTimeout: 15_000 },
  { provider: 'qwen', model: 'qwen-plus', firstTimeout: 45_000, firstElapsed: 24_000, retryTimeout: 21_000 },
  { provider: 'doubao', model: 'ep-synthetic', firstTimeout: 45_000, firstElapsed: 24_000, retryTimeout: 21_000 },
  { provider: 'custom', model: 'deepseek-v4-pro', baseUrl: 'https://models.example.test/v1', firstTimeout: 45_000, firstElapsed: 24_000, retryTimeout: 21_000 },
])('shares time across $provider classification, format correction and answer', async ({ provider, model, baseUrl, firstTimeout, firstElapsed, retryTimeout }) => {
  const s = await setupAssistantProject({ [personalModelCapabilityHeader]: personalModelCapabilityVersion })
  if (provider !== 'deepseek') {
    const configuration = await s.call('createPersonalModel', {
      name: '合成兼容模型', provider, model, ...(baseUrl ? { baseUrl } : {}), enabled: true, apiKey: 'synthetic-compatible-key',
    })
    expect(configuration.status, JSON.stringify(configuration.value)).toBe(201)
    const settings = (await s.call('personalModels')).value.data
    expect((await s.call('defaultPersonalModel', { configurationId: configuration.value.data.id, expectedVersion: settings.version })).status).toBe(200)
  }
  const sent = await s.send('天空为什么是蓝色的？')
  const classifierOutput = provider === 'deepseek' ? 100 : 900
  const budgets: number[] = []
  const classify: ModelCall = async input => {
    expect(input).toMatchObject({ provider, model, maxTokens: provider === 'deepseek' ? 512 : 2048 })
    expect(input.reasoningEffort).toBe(provider === 'deepseek' ? 'off' : undefined)
    expect(input.ownerSemanticRouting).toBe(provider === 'qwen' || provider === 'custom' ? true : undefined)
    budgets.push(input.timeoutMs)
    return budgets.length === 1 ? { ...projectModelResult('格式错误'), elapsedMs: firstElapsed } :
      { ...projectModelResult('{"kind":"chat"}'), elapsedMs: 2000, outputTokens: classifierOutput }
  }
  const answer: ModelCall = async input => {
    expect(input).toMatchObject({ provider, model, timeoutMs: 90_000 - firstElapsed - 2000 })
    expect(input.ownerSemanticRouting).toBeUndefined()
    return projectModelResult('由于大气对短波长光的散射。')
  }
  expect(await new ChatWorker(s.db, s.config, answer, undefined, Date.now, undefined, classify).tick()).toBe(true)
  expect(budgets).toEqual([firstTimeout, retryTimeout])
  expect((await s.call('chatTurn', null, { id: sent.turn.id })).value.data).toMatchObject({
    status: 'succeeded', budget: { maxTokens: 16_000, maxSeconds: 90 },
    usage: { inputTokens: 300, outputTokens: 200 + classifierOutput, elapsedMs: firstElapsed + 2010 },
  })
})

it('fails an eligible request before calling a model when its original text cannot fit the classifier budget',async()=>{
  const s=await setupAssistantProject(),sent=await s.send('请问我有哪些待办？')
  s.db.prepare("UPDATE chat_turns SET request_json=json_set(request_json,'$.budget.maxTokens',1000) WHERE id=?").run(sent.turn.id)
  let calls=0
  const model=async()=>{calls++;return projectModelResult('你没有待办。')}
  expect(await new ChatWorker(s.db,s.config,model,undefined,Date.now,undefined,model).tick()).toBe(true)
  expect(calls).toBe(0)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data).toMatchObject({status:'failed',failure:'BUDGET_EXCEEDED',outputMessageId:null})
})

it('sends only memory labels to classification, and projects authorized content after selection',async()=>{
  const s=await setupAssistantProject()
  const unrelated=(await s.call('createPersonalMemory',{topic:'午饭习惯',content:'UNRELATED_MEAL_CANARY',scope:'topic'})).value.data
  const relevant=(await s.call('createPersonalMemory',{topic:'写作规范',content:'RELATED_WRITING_CANARY',scope:'topic'})).value.data
  const sent=await s.send('我应该怎样准备论文的写作格式？')
  const classify=async(input:{prompt:string})=>{
    expect(input.prompt).not.toMatch(/UNRELATED_MEAL_CANARY|RELATED_WRITING_CANARY/)
    expect(JSON.parse(input.prompt).personalMemories).toEqual(expect.arrayContaining([
      {id:unrelated.id,topic:'午饭习惯',scope:'topic'}, {id:relevant.id,topic:'写作规范',scope:'topic'},
    ]))
    return projectModelResult(JSON.stringify({kind:'chat',relevantMemoryIds:[relevant.id]}))
  }
  const answer=async(input:{prompt:string})=>{
    expect(input.prompt).not.toContain('UNRELATED_MEAL_CANARY')
    expect(input.prompt).toContain('RELATED_WRITING_CANARY')
    return projectModelResult('按相关规范准备。')
  }
  expect(await new ChatWorker(s.db,s.config,answer,undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect((await s.call('chatTurn',null,{id:sent.turn.id})).value.data.status).toBe('succeeded')
})

it('keeps automatic fact titles and prior memory commands out of unrelated classification',async()=>{
  const s=await setupAssistantProject(),short='SHORT_MEMORY_BODY_CANARY',long='LONG_MEMORY_BODY_CANARY_'.repeat(4)
  const first=await s.send(`记住：${short}`),second=await s.send(`记住：${long}`)
  const oldTitle=(await s.call('personalMemory',null,{id:first.turn.memoryReceipt.memoryId})).value.data
  const edited=await s.call('updatePersonalMemory',{topic:oldTitle.topic,scope:'general',content:'EDITED_MEMORY_BODY_CANARY',expectedVersion:oldTitle.version},{id:oldTitle.id})
  expect(edited.status).toBe(200)
  expect(second.turn.memoryReceipt.operation).toBe('saved')
  await s.send('调整你的交流方式：STYLE_MEMORY_BODY_CANARY')
  const sky=await s.send('天空为什么是蓝色的？')
  const classify=async(input:{prompt:string})=>{
    expect(input.prompt).not.toMatch(/SHORT_MEMORY_BODY_CANARY|LONG_MEMORY_BODY_CANARY|EDITED_MEMORY_BODY_CANARY|STYLE_MEMORY_BODY_CANARY/)
    const ids=JSON.parse(input.prompt).personalMemories.map((candidate:{id:string})=>candidate.id)
    expect(ids).not.toContain(oldTitle.id)
    expect(ids).not.toContain(second.turn.memoryReceipt.memoryId)
    return projectModelResult('{"kind":"chat"}')
  }
  expect(await new ChatWorker(s.db,s.config,async()=>projectModelResult('短波散射。'),undefined,Date.now,undefined,classify).tick()).toBe(true)
  expect((await s.call('chatTurn',null,{id:sky.turn.id})).value.data.status).toBe('succeeded')
  const specific=await s.send(`查一下原来记的 ${short}`)
  const mention=async(input:{prompt:string})=>{
    const candidates=JSON.parse(input.prompt).personalMemories
    expect(candidates).toContainEqual({id:oldTitle.id,topic:'当前请求提及的个人事实',scope:'general'})
    expect(JSON.stringify(candidates)).not.toMatch(/SHORT_MEMORY_BODY_CANARY|LONG_MEMORY_BODY_CANARY|EDITED_MEMORY_BODY_CANARY/)
    return projectModelResult('{"kind":"chat"}')
  }
  expect(await new ChatWorker(s.db,s.config,async()=>projectModelResult('收到。'),undefined,Date.now,undefined,mention).tick()).toBe(true)
  expect((await s.call('chatTurn',null,{id:specific.turn.id})).value.data.status).toBe('succeeded')
})
