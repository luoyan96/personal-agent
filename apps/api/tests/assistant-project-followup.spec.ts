import { describe, expect, it } from 'vitest'
import { AssistantProjectWorker, assistantProject, authorizeProjectFollowupDelivery, createAssistantProject, resolveAssistantProjectDecision, stopAssistantProjectFollowup } from '../src/assistant-projects.js'
import { openDatabase, transaction } from '../src/database.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'
import { authorizeAssistantProactiveDelivery } from '../src/personal-priority-worker.js'

type Fixture = Awaited<ReturnType<typeof setupAssistantProject>>

async function projectWithDeadline(t:Fixture,text:string,now:number){
 const source=await t.send(text)
 await t.tick(async()=>projectModelResult('收到。'))
 const dueDate=new Date(now+5*86400000).toISOString().slice(0,10)
 const project=transaction(t.db,()=>createAssistantProject(t.s,{
  title:'合成稿件核对',goal:'核对已有文字中所述日期。',dueAt:null,dueDate,timeZone:'Asia/Shanghai',authorizationEvidence:text,
  commitments:[{title:'核对日期',contactId:t.own.agent.id,kind:'agent',instructions:'核对原稿的日期。',acceptanceCriteria:'忠实转述原稿。',dueAt:null}],
 },{turnId:source.turn.id,conversationId:t.own.conversation.id,messageId:source.message.id},now))
 return {project,source,dueDate}
}

const timed=(t:Fixture,id:string)=>t.db.prepare("SELECT event_key,message_id,created_at FROM assistant_project_events WHERE project_id=? AND kind='decision' AND (event_key='deadline' OR event_key LIKE 'advance-check:%' OR json_extract(document,'$.timedFollowup')=1)").all(id)

describe('authorized project follow-up',()=>{
 it('pauses and resumes timed notices for one personal project without interrupting its authorized work',async()=>{
  const t=await setupAssistantProject(),now=Date.now()
  const {project}=await projectWithDeadline(t,'请持续跟进本轮合成稿件核对，材料按原稿处理。',now)
  const params={kind:'personal_project',id:project.workTaskId}
  const pause=await t.call('saveAssistantProgressScope',{expectedVersion:0,reduced:true},params)
  expect(pause.status).toBe(200)
  await new AssistantProjectWorker(t.db,t.config,()=>now).tick()
  expect(assistantProject(t.s,project.id).commitments[0]?.status).toBe('running')
  const due=Date.parse(project.checkAt!)+60_000
  const worker=new AssistantProjectWorker(t.db,t.config,()=>due)
  await worker.tick()
  expect(timed(t,project.id)).toEqual([])
  const resume=await t.call('saveAssistantProgressScope',{expectedVersion:pause.value.data.version,reduced:false},params)
  expect(resume.status).toBe(200)
  await worker.tick()
  const notice=String(timed(t,project.id)[0]?.message_id)
  const message=t.s.projectedMessage(notice)
  expect(message.text).toContain('还有 1 项待交付')
  expect(()=>authorizeAssistantProactiveDelivery(t.s,message,due)).not.toThrow()
  expect((await t.call('saveAssistantProgressScope',{expectedVersion:resume.value.data.version,reduced:true},params)).status).toBe(200)
  expect(()=>authorizeAssistantProactiveDelivery(t.s,message,due)).toThrow('FORBIDDEN')
 })

 it('uses a local date-end checkpoint, waits through quiet hours after restart, and records one update from pending work',async()=>{
  const t=await setupAssistantProject(),now=Date.now()
  const settings=(await t.call('personalMemorySettings')).value.data
  expect((await t.call('updatePersonalMemorySettings',{...settings,version:undefined,expectedVersion:settings.version,quietHours:{start:'22:00',end:'07:00'}})).status).toBe(200)
  const {project,dueDate}=await projectWithDeadline(t,'请持续跟进本轮合成稿件核对，材料按原稿处理。',now)
  expect(project.checkAt).toBe(`${dueDate}T15:59:00.000Z`)
  await new AssistantProjectWorker(t.db,t.config,()=>now).tick()
  expect(assistantProject(t.s,project.id).commitments[0]?.status).toBe('running')
  const reopened=openDatabase(t.config.databasePath,true)
  try{
   await new AssistantProjectWorker(reopened,t.config,()=>Date.parse(`${dueDate}T16:00:00Z`)).tick()
   expect(timed(t,project.id)).toEqual([])
   const morning=Date.parse(`${dueDate}T23:00:00Z`)
   const worker=new AssistantProjectWorker(reopened,t.config,()=>morning)
   await worker.tick();await worker.tick()
   expect(timed(t,project.id)).toEqual([expect.objectContaining({event_key:'deadline',created_at:new Date(morning).toISOString()})])
   const notice=t.s.projectedMessage(String(timed(t,project.id)[0]?.message_id))
   expect(notice.text).toContain('还有 1 项待交付')
   expect(notice.conversationId).toBe(t.own.conversation.id)
  }finally{reopened.close()}
 })

 it.each(['stop','cancel','withdraw','one-shot'] as const)('suppresses timed messages after %s without inventing completion',async condition=>{
  const t=await setupAssistantProject(),now=Date.now()
  const text=condition==='one-shot'?'请核对原稿里的日期，交回核对结果。':'请持续跟进本轮合成稿件核对。'
  const {project,source}=await projectWithDeadline(t,text,now)
  await new AssistantProjectWorker(t.db,t.config,()=>now).tick()
  const due=Date.parse(project.checkAt!)+1000
  const projectWorker=new AssistantProjectWorker(t.db,t.config,()=>due)
  if(condition==='stop'){
   await projectWorker.tick()
   const notice=String(timed(t,project.id)[0]?.message_id)
   const stop=await t.send('先别提醒我了。')
   const result=transaction(t.db,()=>stopAssistantProjectFollowup(t.s,project.id,{turnId:stop.turn.id,messageId:stop.message.id},due))
   expect(result.stopped).toBe(true)
   expect(result.project.commitments[0]?.status).toBe('running')
   expect(t.db.prepare('SELECT status FROM im_message_outbox WHERE message_id=?').get(notice)?.status).toBe('denied')
   expect(()=>authorizeProjectFollowupDelivery(t.s,notice)).toThrow('FORBIDDEN')
  }else if(condition==='cancel'){
   const task=(await t.call('personalWorkTask',null,{id:project.workTaskId})).value.data
   expect((await t.call('cancelPersonalWorkTask',{expectedVersion:task.version},{id:task.id})).status).toBe(200)
  }else if(condition==='withdraw'){
   expect((await t.call('withdrawChatMessage',{expectedVersion:1},{id:source.message.conversationId,messageId:source.message.id})).status).toBe(200)
  }
  await projectWorker.tick();await projectWorker.tick()
  expect(timed(t,project.id)).toHaveLength(condition==='stop'?1:0)
  expect(assistantProject(t.s,project.id).status).toBe(condition==='cancel'||condition==='withdraw'?'cancelled':'active')
 })

 it.each([false,true])('honors a validated continuing-ownership mandate and an explicit reminder veto (%s)',async veto=>{
  const t=await setupAssistantProject(),instruction='这项工作由你负责到交付',outcome='核对原稿记载的日期并交回核对稿'
  const text=`${instruction}，${outcome}。${veto?'不必提醒我。':''}`
  const source=await t.send(text),dueAt=new Date(Date.now()+7200000).toISOString()
  const proposal={kind:'project',requiredCapability:'text',mandate:{kind:'continuing_ownership',instruction,outcome},project:{
   title:'合成日期核对稿',goal:outcome,dueAt,timeZone:'Asia/Shanghai',authorizationEvidence:text,coordinatorFallbackReason:'负责人委托协调助理直接核对。',
   commitments:[{title:'核对日期',contactId:t.own.agent.id,kind:'agent',instructions:outcome,acceptanceCriteria:'忠实转述原稿文字。',dueAt}],
  }}
  await t.tick(async()=>projectModelResult(JSON.stringify(proposal)))
  expect(t.s.turn(source.turn.id).assistantReceipt?.kind).toBe('work_task')
  const stored=t.db.prepare('SELECT id,document FROM assistant_projects WHERE source_turn_id=?').get(source.turn.id)!
  expect(JSON.parse(String(stored.document)).trackingMandate).toMatchObject({instruction,outcome})
  await new AssistantProjectWorker(t.db,t.config).tick()
  await new AssistantProjectWorker(t.db,t.config,()=>Date.parse(dueAt)+2000).tick()
  expect(timed(t,String(stored.id))).toHaveLength(veto?0:1)
 })

 it('resumes a known pre-call model block on a fresh owner instruction and preserves the original execution brief',async()=>{
  const t=await setupAssistantProject(),{source,project}=await t.create()
  const model=(await t.call('personalModels')).value.data.configurations[0]
  const update=(m:typeof model,enabled:boolean)=>t.call('updatePersonalModel',{name:m.name,provider:m.provider,model:m.model,enabled,expectedVersion:m.version},{id:m.id})
  const disabled=await update(model,false)
  expect(disabled.status).toBe(200)
  await t.projectTick();await t.projectTick()
  const blocked=assistantProject(t.s,project.id).commitments[0]!
  expect(blocked).toMatchObject({failure:'MODEL_UNAVAILABLE',turnId:null})
  expect((await update(disabled.value.data,true)).status).toBe(200)
  const command='请继续做这项核对。',owner=await t.send(command)
  await t.tick(async()=>projectModelResult('收到。'))
  const resolve=()=>transaction(t.db,()=>resolveAssistantProjectDecision(t.s,project.id,{turnId:owner.turn.id,messageId:owner.message.id},
   {commitmentId:blocked.id,mode:'retry',instructions:'未经授权的替代指令',authorizationEvidence:command}))
  expect(resolve().workTaskId).toBe(project.workTaskId)
  expect(resolve().commitments).toHaveLength(2)
  const worker=new AssistantProjectWorker(t.db,t.config,()=>Date.now()+31_000)
  await worker.tick()
  let ran=false
  await t.tick(async input=>{
   const prompt=JSON.parse(input.prompt)
   expect(prompt.instruction).toBe(blocked.instructions)
   expect(prompt.sources.some((item:{messageId:string})=>item.messageId===source.message.id)).toBe(true)
   expect(JSON.stringify(prompt)).not.toContain('未经授权的替代指令')
   ran=true
   return projectModelResult('合成方案的变更依据已写进核对稿。')
  })
  expect(ran).toBe(true)
 })

 it('preserves an uncertain provider attempt and declines to replay it on a generic owner continuation',async()=>{
  const t=await setupAssistantProject(),{project}=await t.create()
  await t.projectTick()
  await t.tick(async()=>({text:'',failure:'MODEL_FAILED',inputTokens:null,outputTokens:null,elapsedMs:10}))
  await t.projectTick();await t.projectTick()
  const blocked=assistantProject(t.s,project.id).commitments[0]!
  expect(blocked.failure).toBe('MODEL_FAILED')
  expect(t.db.prepare('SELECT 1 FROM chat_attempts WHERE turn_id=?').get(blocked.turnId!)).toBeTruthy()
  const command='请继续做这项核对。',owner=await t.send(command)
  expect(()=>transaction(t.db,()=>resolveAssistantProjectDecision(t.s,project.id,{turnId:owner.turn.id,messageId:owner.message.id},
   {commitmentId:blocked.id,mode:'retry',instructions:'',authorizationEvidence:command}))).toThrow('INVALID_STATE')
  expect(assistantProject(t.s,project.id).commitments).toHaveLength(1)
 })
})
