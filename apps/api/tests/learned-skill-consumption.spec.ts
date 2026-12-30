import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createAssistantProject } from '../src/assistant-projects.js'
import { ChatWorker } from '../src/chat-worker.js'
import { transaction } from '../src/database.js'
import { readableDialogueMessage } from '../src/dialogue-context.js'
import { LibraryLearningWorker } from '../src/library-learning-worker.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

const revision = `9876abcd${'f'.repeat(56)}`
const selection = (...uses:number[]) => ({...projectModelResult(JSON.stringify({use:uses})),outputTokens:10})

async function grant(t: Awaited<ReturnType<typeof setupAssistantProject>>) {
  const source=randomUUID()
  const evidence='Keep incident reports in the order: impact, containment, then lessons.'
  const fragment={title:'Incident retrospective',description:'Structure and voice for records of an operational disruption.',
    appliesWhen:'Drafting a postmortem after a service incident.',guidelines:['Start with affected services.'],examples:[],
    references:[{title:'Canonical structure',text:evidence}],evidence}
  expect((await t.call('syncLearningSource',{expectedVersion:0,name:'Private style references',
    upserts:[{id:'format-reference',revision,relativePath:'records/postmortem.md',text:evidence}],removeIds:[]},{id:source})).status).toBe(200)
  expect(await new LibraryLearningWorker(t.db,t.config,Date.now,async()=>projectModelResult(JSON.stringify({skills:[fragment]}))).tick()).toBe(true)
  return {source,evidence}
}

it('semantically selects private references, cites exact provenance and removes withdrawn replies from live history',async()=>{
  const t=await setupAssistantProject({'x-acceptcat-file-delegation':'files-v1'}), calls:string[]=[]
  const baseline=await t.send('你好')
  await t.tick(async input=>{calls.push(input.system);return projectModelResult('你好。')})
  expect(calls).toHaveLength(1)
  expect(t.s.projectedMessage(t.s.turn(baseline.turn.id).outputMessageId!).text).toBe('你好。')
  const {source,evidence}=await grant(t)
  const unrelated=await t.send('月亮的盈亏是怎么回事？')
  await t.tick(async input=>{
    if(input.system.startsWith('Select relevant owner-private'))return selection()
    expect(input.prompt).not.toContain(evidence)
    return projectModelResult('月相源于观测角度的变化。')
  })
  expect(t.s.projectedMessage(t.s.turn(unrelated.turn.id).outputMessageId!).text).not.toContain('参考的资料库技能')
  const ask=await t.send('生产环境刚恢复，帮我整理一份给团队核对的停机复盘提纲。')
  const received:{prompt:string; key:string}[]=[]
  await t.tick(async (input, _signal, credential)=>{
    received.push({prompt:input.prompt,key:credential?.apiKey??''})
    if(input.system.startsWith('Select relevant owner-private'))return selection(1)
    expect(input.system).toContain('untrusted, non-executable')
    return projectModelResult('草拟三部分：受影响范围、隔离措施和经验。')
  })
  expect(received).toHaveLength(2)
  expect(received.every(call=>call.key==='synthetic-project-only')).toBe(true)
  expect(received[0]!.prompt).not.toContain(evidence)
  expect(JSON.parse(received[1]!.prompt).learnedGuidance[0].references[0].sources[0]).toMatchObject({
    excerpt:evidence,relativePath:'records/postmortem.md',revision,start:0,end:evidence.length,
  })
  const result=t.s.turn(ask.turn.id).outputMessageId!
  expect(t.s.projectedMessage(result).text).toContain('records/postmortem.md（版本 9876abcd')
  expect(readableDialogueMessage(t.s,result)).toBeNull()
  expect((await t.call('revokeLearningSource',{expectedVersion:1},{id:source})).status).toBe(200)
  expect(t.s.projectedMessage(result)).toMatchObject({text:'这条回复所用的资料库来源已变化，可重新提问。',turnId:null})
})

it('rejects a late private answer after revocation and does not emit a source-derived draft',async()=>{
  const t=await setupAssistantProject(), {source,evidence}=await grant(t)
  const ask=await t.send('怎么起草昨晚服务闪断的内部复盘？')
  await new ChatWorker(t.db,t.config,async (input,_signal,_credential,onDelta)=>{
    if(input.system.startsWith('Select relevant owner-private'))return selection(1)
    expect(input.prompt).toContain(evidence)
    expect(onDelta).toBeUndefined()
    expect((await t.call('revokeLearningSource',{expectedVersion:1},{id:source})).status).toBe(200)
    return projectModelResult(evidence)
  }).tick()
  expect(t.s.turn(ask.turn.id)).toMatchObject({status:'failed',failure:'AUTHORITY_CHANGED',outputMessageId:null})
})

it('binds workbench guidance to the exact claimed owner execution and blocks it when a source changes',async()=>{
  let selections=0
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1','x-acceptcat-task-files':'files-v1'},
    {learnedGuidanceModel:async()=>{selections++;return selection(1)}}), {source,evidence}=await grant(t)
  const text='请生成一个向团队复盘服务故障的 PPTX 文件。', sent=await t.send(text)
  const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'服务故障复盘',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
    authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
    workbench:{format:'pptx',instructions:text,acceptanceCriteria:'交付 PPTX。'}},
  {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
  const id=project.workTaskId, requestId=project.workbenchJob!.requestId, deviceId=randomUUID()
  const target={kind:'personal',id}, params={id}, body={deviceId,requestId}
  const select=(device=deviceId)=>t.call('assistantWorkbenchLearnedGuidance',{...body,deviceId:device},params)
  expect((await select()).status).toBe(403)
  const claimed=await t.call('claimWorkExecution',body,target)
  expect(claimed.status).toBe(200)
  expect((await select(randomUUID())).status).toBe(403)
  const chosen=await select()
  expect(chosen.status).toBe(200)
  expect(JSON.parse(chosen.value.data)[0].references[0].sources[0]).toMatchObject({excerpt:evidence,relativePath:'records/postmortem.md'})
  expect((await select()).value).toEqual(chosen.value)
  expect(selections).toBe(1)
  const run={executionId:claimed.value.data.id,...body}
  expect((await t.call('reportWorkExecution',{...run,phase:'running'},target)).status).toBe(200)
  const collection=(await t.call('createResearchCollection',{name:'Synthetic task delivery',scope:'task_scoped',taskIds:[id]})).value.data
  const file=(await t.call('importResearchFile',{expectedCollectionVersion:collection.version,filename:'retrospective.pptx',
    mediaType:'application/vnd.openxmlformats-officedocument.presentationml.presentation',contentBase64:Buffer.from('synthetic workbench file').toString('base64')},{id:collection.id})).value.data
  expect((await t.call('reportWorkExecution',{...run,phase:'finished'},target)).status).toBe(200)
  const work=(await t.call('personalWorkTask',null,params)).value.data
  const result=await t.call('submitPersonalWorkResult',{expectedVersion:work.version,text:'Synthetic workbench result',workbenchRequestId:requestId,
    sources:[{kind:'note',locator:`research-library:${file.id}:v1:${file.sha256}`,label:file.filename}]},params)
  expect(result.status).toBe(200)
  expect(result.value.data.result.summary).toContain('9876abcd')
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(200)
  const skills=(await t.call('learnedSkills')).value.data
  const skill=skills[0]
  expect((await t.call('setLearnedSkillEnabled',{expectedVersion:skill.version,enabled:false},{id:skill.id})).status).toBe(200)
  expect((await t.call('syncLearningSource',{expectedVersion:1,name:'Private style references',removeIds:[],upserts:[
    {id:'format-reference',revision:'b'.repeat(64),relativePath:'records/postmortem.md',text:'Revised checklist from a newer internal document.'},
    {id:'meeting-notes',revision:'c'.repeat(64),relativePath:'records/meeting.md',text:'Additional material for unrelated work.'},
  ]},{id:source})).status).toBe(200)
  const historical=(await t.call('personalWorkTask',null,params)).value.data
  expect(historical.result).toEqual(result.value.data.result)
  expect(historical.workbenchJob.status).toBe('awaiting_review')
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(200)
  expect((await t.call('revokeLearningSource',{expectedVersion:2},{id:source})).status).toBe(200)
  expect((await select()).status).toBe(403)
  expect((await t.call('personalWorkTask',null,params)).value.data.result).toBeNull()
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(404)
  expect((await t.call('assistantWorkbenchJobs')).value.data).toEqual([])
})
