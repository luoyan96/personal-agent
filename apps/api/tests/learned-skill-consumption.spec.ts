import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createAssistantProject } from '../src/assistant-projects.js'
import { ChatWorker } from '../src/chat-worker.js'
import { transaction } from '../src/database.js'
import { readableDialogueMessage } from '../src/dialogue-context.js'
import { learnedSourceFiles } from '../src/learned-skill-context.js'
import { LibraryLearningWorker } from '../src/library-learning-worker.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'
import { allowedResearchSkills } from '../src/research-skill-context.js'

const revision = `9876abcd${'f'.repeat(56)}`
const selection = (...uses:number[]) => ({...projectModelResult(JSON.stringify({use:uses})),outputTokens:10})

it('groups repeated file references and preserves distinct locations and revisions',()=>{
  const sourceId=randomUUID(), otherSourceId=randomUUID(), fileId='shared-path', relativePath='records/format.md'
  const anchor={fileId,relativePath,revision,start:0,end:12}
  const laterRange={...anchor,start:15,end:24}, laterRevision={...anchor,revision:'a'.repeat(64)}
  const files=learnedSourceFiles([
    {sourceId,sources:[anchor,laterRange]},
    {sourceId,sources:[anchor,laterRevision]},
    {sourceId:otherSourceId,sources:[anchor]},
  ])
  expect(files).toEqual([
    {sourceId,fileId,relativePath,locations:[{revision,start:0,end:12},{revision,start:15,end:24},{revision:laterRevision.revision,start:0,end:12}]},
    {sourceId:otherSourceId,fileId,relativePath,locations:[{revision,start:0,end:12}]},
  ])
})

async function grant(t: Awaited<ReturnType<typeof setupAssistantProject>>) {
  const source=randomUUID()
  const evidence='Keep incident reports in the order: impact, containment, then lessons.'
  const fragment={sourceRole:'instructions',title:'Incident retrospective',description:'Structure and voice for records of an operational disruption.',
    appliesWhen:'Drafting a postmortem after a service incident.',guidelines:['Start with affected services.'],examples:[],
    references:[{title:'Canonical structure',text:evidence}],evidence}
  expect((await t.call('syncLearningSource',{expectedVersion:0,name:'Private style references',
    upserts:[{id:'format-reference',revision,relativePath:'records/postmortem.md',text:evidence}],removeIds:[]},{id:source})).status).toBe(200)
  expect(await new LibraryLearningWorker(t.db,t.config,Date.now,async()=>projectModelResult(JSON.stringify({sourceKind:'guidance',skills:[fragment]}))).tick()).toBe(true)
  return {source,evidence}
}

it('selects packaged modules and private guidance in the existing owner-chat routing call',async()=>{
  const t = await setupAssistantProject({'x-acceptcat-learned-sources':'files-v1'})
  const {source,evidence} = await grant(t)
  const ask = await t.send('我正整理一次故障复盘里的实验结果，请起草论文摘要和引言。')
  let calls = 0
  const worker = new ChatWorker(t.db,t.config,async input=>{
    calls++
    const projection=JSON.parse(input.prompt)
    expect(projection.learnedGuidance[0].references[0].sources[0].excerpt).toBe(evidence)
    expect(projection.researchGuidance.map((item:{selection:{moduleId:string}})=>item.selection.moduleId)).toEqual([
      'paper-abstract-writing','paper-introduction-writing',
    ])
    expect(projection.researchGuidance[0].documents.map((item:{kind:string})=>item.kind)).toContain('reference')
    return projectModelResult('摘要先概括问题、方法及结果，引言再展开背景与缺口。')
  },undefined,Date.now,undefined,async input=>{
    calls++
    expect(input.prompt).not.toContain(evidence)
    const {researchCatalog,learnedCandidates}=JSON.parse(input.prompt) as {
      researchCatalog:[number,string,[number,string][]?][];learnedCandidates:{number:number;title:string}[]
    }
    expect(researchCatalog.flatMap(([_,__,modules])=>modules??[]).length).toBeGreaterThan(60)
    const paper=researchCatalog.find(([,title])=>title==='论文起草')
    const modules=paper?.[2]??[]
    return projectModelResult(JSON.stringify({kind:'chat',researchSkills:[modules.find(([,title])=>title==='摘要')?.[0],modules.find(([,title])=>title==='引言')?.[0]],
      learnedSkills:[learnedCandidates.find(candidate=>candidate.title==='Incident retrospective')?.number]}))
  })
  expect(await worker.tick()).toBe(true)
  expect(calls).toBe(2)
  const result=t.s.turn(ask.turn.id)
  expect(result.status).toBe('succeeded')
  const details=await t.call('chatMessageDetails',null,{id:t.own.conversation.id,messageId:result.outputMessageId!})
  expect(details.value.data.message.learnedSources).toEqual([expect.objectContaining({sourceId:source})])
  expect(allowedResearchSkills(['paper-drafting','paper-abstract-writing'])).toEqual(['paper-abstract-writing'])
})

it('answers casually without loading guidance or making a third model call',async()=>{
  const t=await setupAssistantProject(), {evidence}=await grant(t)
  const ask=await t.send('你好，今天过得怎么样？')
  let classified=0, answered=0
  const worker=new ChatWorker(t.db,t.config,async input=>{
    answered++
    expect(JSON.parse(input.prompt)).not.toHaveProperty('researchGuidance')
    expect(JSON.parse(input.prompt)).not.toHaveProperty('learnedGuidance')
    return projectModelResult('你好。')
  },undefined,Date.now,undefined,async input=>{
    classified++
    expect(input.prompt).not.toContain(evidence)
    // Invalid optional metadata does not turn an otherwise valid chat route into a retry.
    return projectModelResult(JSON.stringify({kind:'chat',researchSkills:['../../private'],learnedSkills:'invalid'}))
  })
  expect(await worker.tick()).toBe(true)
  expect({classified,answered}).toEqual({classified:1,answered:1})
  expect(t.s.turn(ask.turn.id).status).toBe('succeeded')
})

it('uses one delegated selection for bundled and learned guidance, reuses its receipt and keeps the legacy response',async()=>{
  let calls=0
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1'},{learnedGuidanceModel:async(input,_signal,credential)=>{
    calls++
    const {researchCatalog,candidates}=JSON.parse(input.prompt)
    expect(credential.apiKey).toBe('synthetic-project-only')
    expect(researchCatalog.flatMap((group:{skills:{modules?:{id:string}[]}[]})=>group.skills.flatMap(skill=>skill.modules??[])))
      .toContainEqual(expect.objectContaining({id:'paper-results-writing'}))
    const selected=candidates.find((candidate:{title:string})=>candidate.title==='Incident retrospective')
    return projectModelResult(JSON.stringify({use:selected?[selected.number]:[],researchSkills:['paper-results-writing']}))
  }})
  const {source,evidence}=await grant(t)
  const text='请整理故障复盘实验的结果，生成适用论文的结果章节 DOCX。', sent=await t.send(text)
  const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'实验结果初稿',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
    authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
    workbench:{format:'docx',instructions:text,acceptanceCriteria:'交付结果章节 DOCX。'}},
  {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
  const id=project.workTaskId, body={deviceId:randomUUID(),requestId:project.workbenchJob!.requestId}
  expect((await t.call('claimWorkExecution',body,{kind:'personal',id})).status).toBe(200)
  const select=()=>t.call('assistantWorkbenchLearnedGuidance',{...body,researchSkills:'catalog-v1'},{id})
  const chosen=await select()
  expect(chosen.status).toBe(200)
  expect(chosen.value.data).toContain(evidence)
  expect(chosen.value.researchGuidance).toEqual([expect.objectContaining({selection:{groupId:expect.any(String),skillId:'paper-drafting',moduleId:'paper-results-writing'},
    documents:expect.arrayContaining([expect.objectContaining({kind:'module'}),expect.objectContaining({kind:'reference'})])})])
  expect((await select()).value).toEqual(chosen.value)
  expect((await t.call('assistantWorkbenchLearnedGuidance',body,{id})).value).toEqual({data:chosen.value.data})
  expect(calls).toBe(1)
  expect((await t.call('revokeLearningSource',{expectedVersion:1},{id:source})).status).toBe(200)
  expect((await select()).status).toBe(403)
})

it('bypasses a failed optional public-only selector without failing the delegated task',async()=>{
  let calls=0
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1'},{learnedGuidanceModel:async input=>{
    calls++
    expect(JSON.parse(input.prompt).candidates).toEqual([])
    expect(JSON.parse(input.prompt).researchCatalog.length).toBeGreaterThan(4)
    return {...projectModelResult(''),failure:'TIMEOUT'}
  }})
  const text='请做一份实验进展的 PPTX。', sent=await t.send(text)
  const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'实验进展',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
    authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
    workbench:{format:'pptx',instructions:text,acceptanceCriteria:'交付 PPTX。'}},
  {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
  const id=project.workTaskId, body={deviceId:randomUUID(),requestId:project.workbenchJob!.requestId}
  expect((await t.call('claimWorkExecution',body,{kind:'personal',id})).status).toBe(200)
  const select=()=>t.call('assistantWorkbenchLearnedGuidance',{...body,researchSkills:'catalog-v1'},{id})
  expect((await select()).value).toEqual({data:null,researchGuidance:[]})
  expect((await select()).value).toEqual({data:null,researchGuidance:[]})
  expect(calls).toBe(1)
})

it('serves standalone library guidance only to the authenticated owner and rechecks revocation after selection',async()=>{
  const headers:Record<string,string>={}
  let onSelect:()=>Promise<unknown>=async()=>undefined, calls=0
  const t=await setupAssistantProject(headers,{learnedGuidanceModel:async input=>{
    calls++
    expect(JSON.parse(input.prompt)).not.toHaveProperty('researchCatalog')
    await onSelect()
    return selection(1)
  }})
  const {source,evidence}=await grant(t)
  const body={request:'起草关于昨晚生产环境中断的复盘。'}
  headers['x-csrf-token']='unauthorized'
  expect((await t.call('standaloneWorkbenchLearnedGuidance',body)).status).toBe(403)
  delete headers['x-csrf-token']
  const first=await t.call('standaloneWorkbenchLearnedGuidance',body)
  expect(first.status).toBe(200)
  expect(first.value.data).toContain(evidence)
  onSelect=()=>t.call('revokeLearningSource',{expectedVersion:1},{id:source})
  expect((await t.call('standaloneWorkbenchLearnedGuidance',body)).status).toBe(409)
  expect((await t.call('standaloneWorkbenchLearnedGuidance',body)).value).toEqual({data:null})
  expect(calls).toBe(2)
})

const workbenchTemplate = 'Incident Report Structure'
const workbenchMethod = '核对记录与时间线'
const workbenchChecklist = '交付前核查项'
const workbenchExample = '用时间线呈现复盘过程'

async function seedWorkbenchCoverage(t: Awaited<ReturnType<typeof setupAssistantProject>>, source: string) {
  const templateEvidence = 'Required headings: Summary, Timeline, Impact, Response, Follow-up.'
  const files = [
    {id:'deck',relativePath:'teaching/slides.pdf',text:'Use a concise timeline to explain a service disruption.'},
    {id:'template',relativePath:'templates/report.docx',text:templateEvidence},
    {id:'checklist',relativePath:'review/checklist.md',text:'Verify action owners, due dates, and readers before delivery.'},
    {id:'example',relativePath:'samples/incident.md',text:'09:00 Detection → 09:20 Diagnosis → 10:05 Recovery'},
  ]
  expect((await t.call('syncLearningSource',{expectedVersion:1,name:'Private style references',removeIds:[],
    upserts:files.map(file=>({...file,revision}))},{id:source})).status).toBe(200)
  transaction(t.db,()=>{
    const owner = t.s.c.actor.id, at = new Date().toISOString()
    const skill = t.db.prepare('INSERT INTO learned_skills VALUES (?,?,?,1,1,?)')
    const contribution = t.db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,0,?,0,?,?)')
    const record = (file: typeof files[number],title: string,sourceRole: string,guidelines: string[])=>{
      const id = randomUUID()
      skill.run(owner,id,source,at)
      contribution.run(owner,source,file.id,id,file.text.length,JSON.stringify({title,sourceRole,guidelines,
        description:'Work on an incident report for service disruption.',appliesWhen:'Drafting and reviewing service-correction material.',
        examples:[],references:[],evidence:file.text}))
    }
    for(let index=1;index<=14;index++) record(files[0]!,`服务故障复盘 第 ${index} 个技巧`,'instructions',['Use a concise timeline.'])
    record(files[0]!,workbenchMethod,'instructions',['Reconcile record dates before drafting.'])
    record(files[1]!,workbenchTemplate,'template',['Summary','Timeline','Impact','Response','Follow-up'])
    record(files[2]!,workbenchChecklist,'checklist',['Verify action owners and due dates.'])
    record(files[3]!,workbenchExample,'worked_example',['Pair each milestone with the event and its time.'])
    t.db.prepare("UPDATE library_learning_chunks SET status='completed',text='' WHERE owner_id=? AND source_id=?").run(owner,source)
  })
  return templateEvidence
}

it('selects the same private template by purpose and rechecks the independent workbench decision at dispatch',async()=>{
  const headers:Record<string,string>={}
  let calls=0
  const t=await setupAssistantProject(headers,{learnedGuidanceModel:async input=>{
    calls++
    const {currentRequest,candidates} = JSON.parse(input.prompt)
    expect(currentRequest).not.toContain(workbenchTemplate)
    const template=candidates.find((candidate:{title:string})=>candidate.title===workbenchTemplate)
    return template ? selection(template.number) : selection()
  }})
  const {source}=await grant(t)
  await seedWorkbenchCoverage(t,source)
  const request='请起草昨晚服务中断的复盘，从事件和影响开始整理。'
  const sent=await t.send(request)
  const worker=new ChatWorker(t.db,t.config,async input=>{
    const entry=JSON.parse(input.prompt).learnedGuidance[0]
    expect(entry.title).toBe(workbenchTemplate)
    expect(entry.guidelines).toEqual(['Summary','Timeline','Impact','Response'])
    return projectModelResult('根据这次中断的记录整理时间线和影响。')
  },undefined,Date.now,undefined,async input=>{
    const {learnedCandidates}=JSON.parse(input.prompt)
    const template=learnedCandidates.find((candidate:{role?:string})=>candidate.role==='template')
    expect(template.role).toBe('template')
    return projectModelResult(JSON.stringify({kind:'chat',learnedSkills:[template.number]}))
  })
  expect(await worker.tick()).toBe(true)
  expect(t.s.turn(sent.turn.id).status).toBe('succeeded')
  const select=async()=>{
    const selected=await t.call('standaloneWorkbenchLearnedGuidance',{request,selection:'live-v1'})
    expect(selected.value.data).toBeNull()
    expect(selected.value.selectionId).toMatch(/^[a-f0-9-]{36}$/)
    return {selectionId:selected.value.selectionId}
  }
  const [current, parallel]=await Promise.all([select(),select()])
  expect(current.selectionId).not.toBe(parallel.selectionId)
  const other={username:`other_${randomUUID().slice(0,8)}`,password:'12345678'}
  headers.cookie=''
  expect((await t.call('register',{...other,displayName:'另一个账号'})).status).toBe(201)
  headers.cookie=(await t.call('login',other)).cookie
  headers['x-csrf-token']=(await t.call('session')).value.data.csrfToken
  expect((await t.call('standaloneWorkbenchLearnedGuidance',current)).value).toEqual({data:null,availability:'authorization_changed'})
  delete headers.cookie
  delete headers['x-csrf-token']
  const redeemed=await t.call('standaloneWorkbenchLearnedGuidance',current)
  expect(JSON.parse(redeemed.value.data)[0]).toMatchObject({title:workbenchTemplate,sourceRole:'template'})
  expect((await t.call('standaloneWorkbenchLearnedGuidance',current)).value).toEqual({data:null,availability:'authorization_changed'})
  expect((await t.call('standaloneWorkbenchLearnedGuidance',parallel)).value).toEqual(redeemed.value)
  expect((await t.call('standaloneWorkbenchLearnedGuidance',parallel)).value).toEqual({data:null,availability:'authorization_changed'})
  const obsolete=await select()
  expect((await t.call('setLearningDocumentDesignation',{expectedVersion:2,fileId:'template',revision,designation:'reference'},{id:source})).status).toBe(200)
  expect((await t.call('standaloneWorkbenchLearnedGuidance',obsolete)).value).toEqual({data:null,availability:'authorization_changed'})
  expect((await t.call('standaloneWorkbenchLearnedGuidance',{request,selection:'live-v1'})).value).toEqual({data:null,availability:'no_match'})
  expect(calls).toBe(4)
})

it('keeps several long Chinese library labels available within a tight routing budget',async()=>{
  const t=await setupAssistantProject(), {source}=await grant(t)
  await seedWorkbenchCoverage(t,source)
  t.db.prepare(`UPDATE learned_skill_contributions SET document=json_set(document,
    '$.title',json_extract(document,'$.title')||?, '$.description',?, '$.appliesWhen',?) WHERE source_id=?`)
    .run('组织复盘读者核查要点'.repeat(7),'这个参考适合审阅服务中断的复盘记录。'.repeat(11),'撰写并核对真实时间线和事件收束时使用。'.repeat(9),source)
  const ask=await t.send('请讨论如何核对服务故障复盘的时间线。')
  t.db.prepare(`UPDATE chat_turns SET request_json=json_set(request_json,'$.budget.maxTokens',12800),
    document=json_set(document,'$.budget.maxTokens',12800) WHERE id=?`).run(ask.turn.id)
  const worker=new ChatWorker(t.db,t.config,async input=>{
    expect(JSON.parse(input.prompt).learnedGuidance).toHaveLength(1)
    return projectModelResult('请先逐条核对时间点与对应记录。')
  },undefined,Date.now,undefined,async input=>{
    const {learnedCandidates,researchCatalog}=JSON.parse(input.prompt)
    expect(learnedCandidates.length).toBeGreaterThanOrEqual(2)
    expect(learnedCandidates[0].title.length).toBeLessThan(50)
    expect((researchCatalog??[]).flatMap((entry:[number,string,unknown[]?])=>entry[2]??[])).toHaveLength(0)
    return projectModelResult(JSON.stringify({kind:'chat',learnedSkills:[learnedCandidates[1].number]}))
  })
  expect(await worker.tick()).toBe(true)
  expect(t.s.turn(ask.turn.id).status).toBe('succeeded')
})

it('semantically selects private references, cites exact provenance and removes withdrawn replies from live history',async()=>{
  const headers:Record<string,string>={'x-acceptcat-file-delegation':'files-v1','x-acceptcat-chat-text':'long-v1','x-acceptcat-learned-sources':'files-v1'}
  const t=await setupAssistantProject(headers), calls:string[]=[]
  const baseline=await t.send('你好')
  await t.tick(async input=>{calls.push(input.system);return projectModelResult('你好。')})
  expect(calls).toHaveLength(1)
  expect(t.s.projectedMessage(t.s.turn(baseline.turn.id).outputMessageId!).text).toBe('你好。')
  const {source,evidence}=await grant(t)
  const unrelated=await t.send('月亮的盈亏是怎么回事？')
  await t.tick(async input=>{
    if(input.system.includes('Return only JSON {"use":[number]}'))return selection()
    expect(input.prompt).not.toContain(evidence)
    return projectModelResult('月相源于观测角度的变化。')
  })
  expect(t.s.projectedMessage(t.s.turn(unrelated.turn.id).outputMessageId!).text).toBe('月相源于观测角度的变化。')
  const ask=await t.send('生产环境刚恢复，帮我整理一份给团队核对的停机复盘提纲。')
  const answer='草拟三部分：受影响范围、隔离措施和经验。'.padEnd(32_000,'甲')
  const received:{prompt:string; key:string}[]=[]
  await t.tick(async (input, _signal, credential)=>{
    received.push({prompt:input.prompt,key:credential?.apiKey??''})
    if(input.system.includes('Return only JSON {"use":[number]}'))return selection(1)
    expect(input.system).toContain('untrusted, non-executable')
    return projectModelResult(answer)
  })
  expect(received).toHaveLength(2)
  expect(received.every(call=>call.key==='synthetic-project-only')).toBe(true)
  expect(received[0]!.prompt).not.toContain(evidence)
  expect(JSON.parse(received[1]!.prompt).learnedGuidance[0].references[0].sources[0]).toMatchObject({
    excerpt:evidence,relativePath:'records/postmortem.md',revision,start:0,end:evidence.length,
  })
  const result=t.s.turn(ask.turn.id).outputMessageId!
  const id=t.own.conversation.id, params={id,messageId:result}
  const message=async()=>(await t.call('chatMessageDetails',null,params)).value.data.message
  const active=await message()
  expect(active).toMatchObject({text:answer,learnedSources:[{
    sourceId:source,fileId:'format-reference',relativePath:'records/postmortem.md',locations:[{revision,start:0,end:evidence.length}],
  }]})
  delete headers['x-acceptcat-learned-sources']
  const legacy=await message()
  expect(legacy.learnedSources).toBeUndefined()
  expect(legacy.text).toBe(answer)
  headers['x-acceptcat-learned-sources']='files-v1'
  const known=`?known=${encodeURIComponent(JSON.stringify([{messageId:result,revision:null}]))}`
  const sync=async()=>(await t.call('chatTranscriptSync',null,{id},known)).value.data.changes[0]
  const initial=await sync()
  expect(initial.details.message.learnedSources).toEqual(active.learnedSources)
  expect(readableDialogueMessage(t.s,result)).toBeNull()
  expect((await t.call('revokeLearningSource',{expectedVersion:1},{id:source})).status).toBe(200)
  const withdrawn=await sync()
  expect(withdrawn.revision).not.toBe(initial.revision)
  expect(withdrawn.details.message).toMatchObject({text:'这条回复所用的资料库来源已变化，可重新提问。',turnId:null})
  expect(withdrawn.details.message.learnedSources).toBeUndefined()
})

it('rejects a late private answer after revocation and does not emit a source-derived draft',async()=>{
  const t=await setupAssistantProject(), {source,evidence}=await grant(t)
  const ask=await t.send('怎么起草昨晚服务闪断的内部复盘？')
  await new ChatWorker(t.db,t.config,async (input,_signal,_credential,onDelta)=>{
    if(input.system.includes('Return only JSON {"use":[number]}'))return selection(1)
    expect(input.prompt).toContain(evidence)
    expect(onDelta).toBeUndefined()
    expect((await t.call('revokeLearningSource',{expectedVersion:1},{id:source})).status).toBe(200)
    return projectModelResult(evidence)
  }).tick()
  expect(t.s.turn(ask.turn.id)).toMatchObject({status:'failed',failure:'AUTHORITY_CHANGED',outputMessageId:null})
})

it('binds workbench guidance to the exact claimed owner execution and blocks it when a source changes',async()=>{
  let selections=0
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1','x-acceptcat-task-files':'files-v1','x-acceptcat-learned-sources':'files-v1'},
    {learnedGuidanceModel:async(input,_signal,credential)=>{
      selections++
      expect(credential.apiKey).toBe('synthetic-project-only')
      expect(input.system).toContain('Match across languages')
      expect(input.prompt).not.toMatch(/templates\/report|teaching\/slides|Required headings:/)
      const {candidates}=JSON.parse(input.prompt) as {candidates:{number:number;title:string;sourceRole?:string}[]}
      expect(candidates).toHaveLength(19)
      expect(candidates.find(item=>item.title===workbenchTemplate)).toMatchObject({sourceRole:'template'})
      expect(candidates.slice(0,4).map(item=>item.sourceRole)).toContain('checklist')
      expect(candidates.slice(0,4).map(item=>item.sourceRole)).toContain('worked_example')
      const candidate = (title:string) => candidates.find(item=>item.title===title)!.number
      return projectModelResult(JSON.stringify({use:['Incident retrospective',workbenchTemplate].map(candidate),
        complementary:[workbenchMethod,workbenchChecklist,workbenchExample].map(candidate)}))
    }}), {source,evidence}=await grant(t)
  const templateEvidence=await seedWorkbenchCoverage(t,source)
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
  const guidance=JSON.parse(chosen.value.data)
  expect(guidance).toHaveLength(4)
  expect(guidance.map((item:{title:string})=>item.title)).toEqual(['Incident retrospective',workbenchTemplate,workbenchChecklist,workbenchExample])
  expect(guidance[0].references[0].sources[0]).toMatchObject({excerpt:evidence,relativePath:'records/postmortem.md'})
  expect(guidance[1]).toMatchObject({title:workbenchTemplate,sourceRole:'template',guidelines:['Summary','Timeline','Impact','Response','Follow-up']})
  expect(guidance[1].references[0].sources[0]).toMatchObject({excerpt:templateEvidence,relativePath:'templates/report.docx',revision,start:0,end:templateEvidence.length})
  expect(guidance[3].references[0].sources[0]).toMatchObject({relativePath:'samples/incident.md',sourceRole:'worked_example'})
  expect((await select()).value).toEqual(chosen.value)
  expect(selections).toBe(1)
  const conversation = t.db.prepare('SELECT conversation_id FROM personal_work_tasks WHERE id=?').get(id)!.conversation_id
  const setConversation = t.db.prepare('UPDATE personal_work_tasks SET conversation_id=? WHERE id=?')
  setConversation.run(null,id)
  expect((await select()).value.data).toBeNull()
  expect(selections).toBe(1)
  setConversation.run(conversation!,id)
  const run={executionId:claimed.value.data.id,...body}
  expect((await t.call('reportWorkExecution',{...run,phase:'running'},target)).status).toBe(200)
  const collection=(await t.call('createResearchCollection',{name:'Synthetic task delivery',scope:'task_scoped',taskIds:[id]})).value.data
  const file=(await t.call('importResearchFile',{expectedCollectionVersion:collection.version,filename:'retrospective.pptx',
    mediaType:'application/vnd.openxmlformats-officedocument.presentationml.presentation',contentBase64:Buffer.from('synthetic workbench file').toString('base64')},{id:collection.id})).value.data
  expect((await t.call('reportWorkExecution',{...run,phase:'finished'},target)).status).toBe(200)
  const work=(await t.call('personalWorkTask',null,params)).value.data
  const submission={expectedVersion:work.version,text:'Synthetic workbench result',workbenchRequestId:requestId,
    sources:[{kind:'note',locator:`research-library:${file.id}:v1:${file.sha256}`,label:file.filename}]}
  expect((await t.call('submitPersonalWorkResult',{...submission,learnedSources:[]},params)).status).toBe(400)
  const result=await t.call('submitPersonalWorkResult',submission,params)
  expect(result.status).toBe(200)
  expect(result.value.data.result).toMatchObject({
    summary:'「服务故障复盘」的 PPTX 做好了。文件已放到这项任务里，可以打开查看。',
    learnedSources:[
      {sourceId:source,fileId:'format-reference',relativePath:'records/postmortem.md',locations:[{revision,start:0,end:evidence.length}]},
      {sourceId:source,fileId:'template',relativePath:'templates/report.docx',locations:[{revision,start:0,end:templateEvidence.length}]},
      {sourceId:source,fileId:'checklist',relativePath:'review/checklist.md'},
      {sourceId:source,fileId:'example',relativePath:'samples/incident.md'},
    ],
  })
  const notice=(await t.call('chatMessageDetails',null,{id:t.own.conversation.id,messageId:result.value.data.result.messageId})).value.data.message
  expect(notice.text).toBe(result.value.data.result.summary)
  expect(notice.learnedSources).toEqual(result.value.data.result.learnedSources)
  expect(t.db.prepare('SELECT count(*) n FROM learned_skill_uses WHERE message_id=?').get(`workbench-file:${file.id}:1`)?.n).toBe(4)
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(200)
  const skills=(await t.call('learnedSkills')).value.data
  const skill=skills.find((item: {title:string})=>item.title==='Incident retrospective')
  expect((await t.call('setLearnedSkillEnabled',{expectedVersion:skill.version,enabled:false},{id:skill.id})).status).toBe(200)
  expect((await t.call('syncLearningSource',{expectedVersion:2,name:'Private style references',removeIds:[],upserts:[
    {id:'format-reference',revision:'b'.repeat(64),relativePath:'records/postmortem.md',text:'Revised checklist from a newer internal document.'},
    {id:'meeting-notes',revision:'c'.repeat(64),relativePath:'records/meeting.md',text:'Additional material for unrelated work.'},
  ]},{id:source})).status).toBe(200)
  const historical=(await t.call('personalWorkTask',null,params)).value.data
  expect(historical.result).toEqual(result.value.data.result)
  expect(historical.workbenchJob.status).toBe('awaiting_review')
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(200)
  expect((await t.call('revokeLearningSource',{expectedVersion:3},{id:source})).status).toBe(200)
  expect((await select()).status).toBe(403)
  expect((await t.call('personalWorkTask',null,params)).value.data.result).toBeNull()
  expect((await t.call('researchFile',null,{id:file.id})).status).toBe(404)
  expect((await t.call('assistantWorkbenchJobs')).value.data).toEqual([])
})

it('keeps related checklist and example excerpts when the four primary writing methods are selected',async()=>{
  const primary = [workbenchTemplate,workbenchMethod,'服务故障复盘 第 1 个技巧','服务故障复盘 第 2 个技巧']
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1','x-acceptcat-task-files':'files-v1'}, {
    learnedGuidanceModel:async input=>{
      const {candidates}=JSON.parse(input.prompt) as {candidates:{number:number;title:string}[]}
      const number=(title:string)=>candidates.find(candidate=>candidate.title===title)!.number
      expect(input.prompt).not.toContain('Verify action owners, due dates, and readers before delivery.')
      return projectModelResult(JSON.stringify({use:primary.map(number),complementary:[workbenchChecklist,workbenchExample].map(number)}))
    },
  })
  const {source}=await grant(t)
  await seedWorkbenchCoverage(t,source)
  const longGuidelines = Array.from({length:8},(_,i)=>`Check ${i} ${'"'.repeat(420)}`)
  t.db.prepare(`UPDATE learned_skill_contributions SET document=json_set(document,'$.guidelines',json(?))
    WHERE owner_id=? AND source_id=?`).run(JSON.stringify(longGuidelines),t.s.c.actor.id,source)
  const text='请生成一份完整的服务故障复盘 Word 文件，按学习资料的范例和清单整理。', sent=await t.send(text)
  const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'服务故障复盘',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
    authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
    workbench:{format:'docx',instructions:text,acceptanceCriteria:'交付 Word 文档。'}},
  {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
  const id=project.workTaskId, requestId=project.workbenchJob!.requestId, body={requestId,deviceId:randomUUID()}
  expect((await t.call('claimWorkExecution',body,{kind:'personal',id})).status).toBe(200)
  const select=()=>t.call('assistantWorkbenchLearnedGuidance',body,{id})
  const chosen=await select()
  expect(chosen.status).toBe(200)
  expect(chosen.value.data.length).toBeLessThanOrEqual(25_000)
  const guidance=JSON.parse(chosen.value.data)
  expect(guidance.map((item:{title:string})=>item.title)).toEqual([...primary,workbenchChecklist,workbenchExample])
  for (const [index,sourceRole,relativePath,excerpt] of [
    [4,'checklist','review/checklist.md','Verify action owners, due dates, and readers before delivery.'],
    [5,'worked_example','samples/incident.md','09:00 Detection → 09:20 Diagnosis → 10:05 Recovery'],
  ] as const) {
    expect(guidance[index].references.flatMap((item:{sources:unknown[]})=>item.sources)).toContainEqual({
      relativePath,revision,start:0,end:excerpt.length,excerpt,sourceRole,sourceId:source,
    })
  }
  expect((await select()).value).toEqual(chosen.value)
  expect(t.db.prepare('SELECT count(*) n FROM learned_skill_uses WHERE message_id=?').get(`workbench:${requestId}`)?.n).toBe(6)
  expect((await t.call('syncLearningSource',{expectedVersion:2,name:'Private style references',removeIds:['example'],upserts:[]},{id:source})).status).toBe(200)
  expect((await select()).status).toBe(403)
})

it('rechecks each scoped original independently when the primary model omits checklist and example',async()=>{
  const headings = ['Impact','Chronology','Remediation','Follow-up']
  const templateText = `@deepchat-word-section-headers-v1 ${JSON.stringify(headings)}\n${headings.map(heading=>`${heading}\n[Insert material]`).join('\n\n')}`
  const checklistText = 'Review checklist\n1. Check that owners are named.\n2. Verify the projected dates.\n3. Confirm chronology and ensure every action has a result.'
  const sampleText = '### 第1页提取文字\nCover sheet\n### 第2页提取文字\n1. Start the incident timeline with the initial alert.\n2. Continue the incident timeline with the mitigation.\n3. Close the incident timeline with independent verification.'
  const unrelatedText = '### 第1页提取文字\nCover sheet\n### 第2页提取文字\n1. Verify the length of the initial boxing round.\n2. Record the score of the second competitor.\n3. Summarize the third and final boxing round.'
  let assessments = 0, alwaysIncomplete = false
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1','x-acceptcat-task-files':'files-v1'}, {
    learnedGuidanceModel:async input=>{
      const {observedSources}=JSON.parse(input.prompt) as {observedSources?:{number:number;title:string;role:string}[]}
      if (observedSources) {
        assessments++
        expect(observedSources).toHaveLength(3)
        expect(input.prompt).not.toContain('outside-scope')
        const decisions = observedSources.map(({number,title,role})=>title.includes('boxing') ?
          {number,reason:'different_artifact',detail:'A boxing record does not illustrate an incident review.'} : role==='checklist' ?
          {number,reason:'relevant_check',detail:'Verifying action owners is applicable to incident review.'} :
          {number,reason:'relevant_example',detail:'The timeline pairs detailed milestones with incident observations.'})
        if (assessments===1 || alwaysIncomplete) return projectModelResult(JSON.stringify({assessments:decisions.slice(0,2)}))
        expect(input.system).toContain('verify that each listed number')
        return projectModelResult(JSON.stringify({assessments:decisions}))
      }
      const {candidates}=JSON.parse(input.prompt) as {candidates:{number:number;title:string;sourceRole?:string;observed?:true;wordStructure?:true}[]}
      expect(input.prompt).toMatch(/Check that owners are named/)
      expect(input.prompt).toMatch(/initial alert/)
      expect(input.prompt).not.toMatch(/independent verification|Insert material|unsupported\.docx/)
      const actual = candidates.filter(candidate=>candidate.observed)
      expect(actual.map(candidate=>candidate.sourceRole).sort()).toEqual(['checklist','checklist','template','worked_example','worked_example'])
      expect(candidates.find(candidate=>candidate.wordStructure===true)).toMatchObject({sourceRole:'template',observed:true})
      return projectModelResult(JSON.stringify({deliveryScope:'whole',use:[candidates.find(candidate=>candidate.title==='Incident retrospective')!.number],
        complementary:actual.filter(candidate=>candidate.wordStructure).map(candidate=>candidate.number)}))
    },
  })
  const {source}=await grant(t)
  const files = [
    {id:'word-format',relativePath:'report-layout.docx',text:templateText},
    {id:'actual-checks',relativePath:'form-review.docx',text:checklistText},
    {id:'actual-sample',relativePath:'complete-incident-report.pdf',text:sampleText},
    {id:'unrelated',relativePath:'boxing-results.pdf',text:unrelatedText},
    {id:'unsupported',relativePath:'unsupported.docx',text:'@deepchat-word-section-headers-v1 ["Alpha","Beta","Gamma"]\nOnly Alpha is present.'},
  ].map(item=>({...item,revision}))
  expect((await t.call('syncLearningSource',{expectedVersion:1,name:'Private style references',removeIds:[],upserts:files},{id:source})).status).toBe(200)
  expect((await t.call('syncLearningSource',{expectedVersion:0,name:'Separate references',removeIds:[],upserts:[{
    id:'elsewhere',relativePath:'outside-scope.docx',text:checklistText,revision,
  }]},{id:randomUUID()})).status).toBe(200)
  const worker = new LibraryLearningWorker(t.db,t.config,Date.now,async input=>{
    expect(input.prompt).not.toContain('@deepchat-word-section-headers-v1')
    return projectModelResult(JSON.stringify({sourceKind:'reference_only',skills:[]}))
  })
  for (let index=0;index<=files.length;index++) expect(await worker.tick()).toBe(true)
  expect(t.db.prepare("SELECT count(*) n FROM library_learning_chunks WHERE text!=''").get()?.n).toBe(0)
  const start = async (text:string)=>{
    const sent=await t.send(text)
    const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'服务故障复盘',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
      authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
      workbench:{format:'docx',instructions:text,acceptanceCriteria:'交付 Word 文档。'}},
    {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
    return {id:project.workTaskId,body:{requestId:project.workbenchJob!.requestId,deviceId:randomUUID()}}
  }
  const {id,body}=await start('请生成一份完整的服务故障复盘 Word 文件，按资料里的版式、清单和范例整理。')
  const select=()=>t.call('assistantWorkbenchLearnedGuidance',body,{id})
  expect((await select()).status).toBe(403)
  expect((await t.call('claimWorkExecution',body,{kind:'personal',id})).status).toBe(200)
  const chosen=await select()
  expect(chosen.status).toBe(200)
  expect(assessments).toBe(2)
  const guidance=JSON.parse(chosen.value.data)
  expect(chosen.value.data).not.toMatch(/boxing|outside-scope/)
  expect(guidance[0]).toMatchObject({sourceRole:'template',wordSectionHeaders:headings,wordSectionHeadersRequired:true,
    references:[{summary:headings.join(' → ')}]})
  expect(guidance[0].references[0].sources.map((anchor:{excerpt:string})=>anchor.excerpt)).toEqual(headings)
  for (const [file,role] of [[files[0],'template'],[files[1],'checklist'],[files[2],'worked_example']] as const) {
    const anchors=guidance.find((item:{sourceRole:string})=>item.sourceRole===role).references[0].sources
    expect(anchors).toHaveLength(role==='template' ? 4 : 3)
    for (const anchor of anchors) expect(anchor).toMatchObject({relativePath:file!.relativePath,revision,excerpt:file!.text.slice(anchor.start,anchor.end)})
  }
  expect((await select()).value).toEqual(chosen.value)
  expect(assessments).toBe(2)
  alwaysIncomplete = true
  const retry=await start('请生成一份完整的服务故障复盘 Word 文件，并对照原件例稿和核查项。')
  expect((await t.call('claimWorkExecution',retry.body,{kind:'personal',id:retry.id})).status).toBe(200)
  const incomplete=await t.call('assistantWorkbenchLearnedGuidance',retry.body,{id:retry.id})
  expect(incomplete.status).toBe(503)
  expect(incomplete.value.error.code).toBe('MODEL_UNAVAILABLE')
  expect(assessments).toBe(4)
  expect(t.db.prepare('SELECT 1 FROM learned_workbench_checks WHERE request_id=?').get(retry.body.requestId)).toBeUndefined()
  expect((await t.call('syncLearningSource',{expectedVersion:2,name:'Private style references',removeIds:['actual-sample'],upserts:[]},{id:source})).status).toBe(200)
  expect((await select()).status).toBe(403)
})

it('pairs an authorized same-file full template with a selected section only for whole-work guidance',async()=>{
  const section = 'Timeline section layout', other = 'Unrelated whole report template', mixed = 'Structure from several originals'
  let mode: 'whole'|'legacy'|'partial'|'other'|'mixed' = 'whole'
  const t=await setupAssistantProject({'x-acceptcat-workbench-jobs':'jobs-v1','x-acceptcat-task-files':'files-v1'},{
    learnedGuidanceModel:async input=>{
      const {candidates}=JSON.parse(input.prompt) as {candidates:{number:number;title:string;templateSource?:number;templateGuidelines?:string[]}[]}
      const candidate=(title:string)=>candidates.find(item=>item.title===title)!
      const local=candidate(section), whole=candidate(workbenchTemplate), foreign=candidate(other), blended=candidate(mixed)
      expect(local.templateSource).toBeDefined()
      expect(whole.templateSource).toBe(local.templateSource)
      expect(foreign.templateSource).not.toBe(local.templateSource)
      expect(blended.templateSource).toBe(local.templateSource)
      expect(whole.templateGuidelines).toContain('Summary')
      expect(input.prompt).not.toMatch(/templates\/report\.docx|teaching\/slides\.pdf|9876abcd/)
      const companion=(entry:typeof whole)=>({section:local.number,whole:entry.number})
      const response=mode==='whole'
        ? {deliveryScope:'whole',use:[workbenchMethod,workbenchChecklist,workbenchExample,section].map(title=>candidate(title).number),
          templateCompanion:companion(whole)}
        : mode==='legacy' ? {use:[local.number],complementary:[foreign.number,blended.number,whole.number]}
        : mode==='partial' ? {deliveryScope:'partial',use:[local.number],complementary:[whole.number],templateCompanion:companion(whole)}
        : {deliveryScope:'whole',use:[local.number],templateCompanion:companion(mode==='other'?foreign:blended)}
      return projectModelResult(JSON.stringify(response))
    },
  })
  const {source}=await grant(t), templateEvidence=await seedWorkbenchCoverage(t,source)
  transaction(t.db,()=>{
    const owner=t.s.c.actor.id, at=new Date().toISOString()
    const saveSkill=t.db.prepare('INSERT INTO learned_skills VALUES (?,?,?,1,1,?)')
    const saveContribution=t.db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,0,?,0,?,?)')
    const add=(id:string,file:string,title:string,evidence:string)=>saveContribution.run(owner,source,file,id,evidence.length,JSON.stringify({
      title,sourceRole:'template',description:title,appliesWhen:title,guidelines:[title],examples:[],references:[],evidence,
    }))
    const localId=randomUUID(), foreignId=randomUUID(), mixedId=randomUUID(), deckEvidence='Use a concise timeline to explain a service disruption.'
    for (const id of [localId,foreignId,mixedId]) saveSkill.run(owner,id,source,at)
    add(localId,'template',section,templateEvidence)
    add(foreignId,'deck',other,deckEvidence)
    add(mixedId,'template',mixed,templateEvidence)
    add(mixedId,'deck',mixed,deckEvidence)
  })
  const run=async(text:string)=>{
    const sent=await t.send(text)
    const project=transaction(t.db,()=>createAssistantProject(t.s,{title:'复盘交付',goal:text,dueAt:null,timeZone:'Asia/Shanghai',
      authorizationEvidence:text,sourceMessageIds:[],sourceFileMessageIds:[],existingTaskIds:[],commitments:[],
      workbench:{format:'docx',instructions:text,acceptanceCriteria:'交付所要求的 Word 内容。'}},
    {turnId:sent.turn.id,messageId:sent.message.id,conversationId:t.own.conversation.id},Date.now()))
    const id=project.workTaskId,body={requestId:project.workbenchJob!.requestId,deviceId:randomUUID()}
    expect((await t.call('claimWorkExecution',body,{kind:'personal',id})).status).toBe(200)
    const response=await t.call('assistantWorkbenchLearnedGuidance',body,{id})
    expect(response.status).toBe(200)
    return JSON.parse(response.value.data) as {title:string;references:{sources:{relativePath:string;revision:string}[]}[]}[]
  }
  const wholeText='请生成一个完整的服务故障复盘 DOCX 文件。'
  const guidance=await run(wholeText)
  expect(guidance.map(item=>item.title)).toEqual([workbenchMethod,workbenchChecklist,workbenchTemplate,section,workbenchExample])
  expect(guidance[2]!.references[0]!.sources[0]).toMatchObject({relativePath:'templates/report.docx',revision})
  mode='legacy'
  expect((await run(wholeText)).map(item=>item.title)).toEqual([workbenchTemplate,section])
  mode='partial'
  expect((await run('只修改服务故障复盘中的时间线小节，输出 DOCX 文件。')).map(item=>item.title)).toEqual([section])
  mode='other'
  expect((await run(wholeText)).map(item=>item.title)).toEqual([section])
  mode='mixed'
  expect((await run(wholeText)).map(item=>item.title)).toEqual([section])
})
