import { expect, it } from 'vitest'
import { ChatWorker } from '../src/chat-worker.js'
import { parseOwnerSemanticRoute } from '../src/owner-semantic-route.js'
import { chatInputTokenBound } from '../src/chat-model-input.js'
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
  const classifier=async(input:{system:string;prompt:string;maxTokens:number})=>{
    const prompt=JSON.parse(input.prompt)
    expect(prompt.agents).toEqual(expect.arrayContaining([expect.objectContaining({id:s.specialist.id})]))
    expect(prompt.personalMemories).toEqual(expect.arrayContaining([expect.objectContaining({topic:'合成偏好'})]))
    expect(chatInputTokenBound(input.system,input.prompt)).toBeLessThanOrEqual(8000)
    expect(sent.turn.budget.maxTokens-chatInputTokenBound(input.system,input.prompt)-input.maxTokens).toBeGreaterThan(6000)
    return projectModelResult(JSON.stringify({kind:'chat',relevantDialogueIds:[],relevantMemoryIds:[],useActiveTopic:false}))
  }
  expect(await new ChatWorker(s.db,s.config,async()=>projectModelResult('可以按可读性和兼容性比较。'),undefined,Date.now,undefined,classifier).tick()).toBe(true)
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
