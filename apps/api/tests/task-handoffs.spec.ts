import { rewindAssistantProgressMigration, rewindCompanionMigrations } from './helpers/legacy-companion-migrations.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Task, TaskEvent, routes } from '@research-agent-platform/contracts'
import { openDatabase, migrate, seed } from '../src/database.js'
import { provisionTestAccounts } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { TaskInvitationWorker } from '../src/task-invitation.js'

const cleanup:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn()})
const schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
async function setup(){
 const dir=mkdtempSync(join(tmpdir(),'task-handoff-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
 const config=readConfig({NODE_ENV:'test',DATABASE_PATH:join(dir,'db'),BLOB_ROOT:join(dir,'blobs'),APP_ORIGIN:'http://127.0.0.1:4173'})
 mkdirSync(config.blobRoot);const db=openDatabase(config.databasePath,true);cleanup.push(()=>db.close());migrate(db);seed(db,'test')
 const accounts=['A','B','C'].map(letter=>({memberId:`member_${letter}`,username:`handoff_${letter}`,password:randomBytes(24).toString('hex')}))
 await provisionTestAccounts(db,'test',accounts)
 const app=createServer(config);cleanup.push(()=>app.close());const people:{cookie:string;csrf:string}[]=[]
 for(const account of accounts){
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:config.origin},payload:{username:account.username,password:account.password}})
  expect(login.statusCode,login.body).toBe(200);const cookie=String(login.headers['set-cookie']).split(';')[0]!
  const session=await app.inject({url:'/api/v1/auth/session',headers:{cookie}});people.push({cookie,csrf:session.json().data.csrfToken})
 }
 const call=(path:string,body?:unknown,actor=0,key=randomUUID(),modern=true,executionV1=false)=>app.inject({method:body===undefined?'GET':'POST',url:'/api/v1/'+path,headers:{origin:config.origin,cookie:people[actor]!.cookie,'x-csrf-token':people[actor]!.csrf,'idempotency-key':key,...(executionV1?{'x-acceptcat-task-execution':'v1'}:{}),...(modern?{'x-acceptcat-task-workflow':'handoff-v1','x-acceptcat-task-progress':'progress-v1','x-acceptcat-personal-todo':'todo-v1','x-acceptcat-personal-todo-editing':'todo-v2','x-acceptcat-task-home':'v1'}:{})},...(body===undefined?{}:{payload:body as any})})
 const ok=async(path:string,body?:unknown,actor=0,key=randomUUID())=>{const response=await call(path,body,actor,key);expect(response.statusCode,response.body).toBeLessThan(300);return response.json().data}
 const task=async(id:string,actor=0)=>(await ok('tasks/'+id,undefined,actor)).task
 const execution=async(path:string,body?:unknown,actor=0,key=randomUUID())=>{
  const response=await call(path,body,actor,key,true,true)
  expect(response.statusCode,response.body).toBeLessThan(300)
  return response.json().data
 }
 const create=async(invited=false)=>{
  const plan=await ok('plans',{labId:'lab_synthetic',goal:'Synthetic project',proposedItems:[{id:'one',title:'Synthetic comparison',goal:'Compare synthetic materials',deliverable:'Original scope',acceptanceCriteria:'Keep sources',allocation:invited?{kind:'invitation',memberId:'member_B'}:{kind:'self'},dependencies:[],schedule,inputArtifactIds:[],budget:null}],unresolvedQuestions:[]})
  return (await ok('plans/'+plan.id+'/confirm',{expectedVersion:1})).taskIds[0] as string
 }
 const decide=async(id:string,actor:number,decision='accepted')=>{
  const offer=db.prepare("SELECT document FROM assignments WHERE task_id=? AND status='pending'").get(id)!,assignment=JSON.parse(String(offer.document))
  return ok('invitations/'+assignment.id+'/decision',{expectedVersion:assignment.version,expectedTaskVersion:Number(db.prepare('SELECT version FROM tasks WHERE id=?').get(id)!.version),decision,comment:null},actor)
 }
 const transfer=async(id:string,actor:number,to:string)=>{
  const prior=await task(id,actor)
  const result=await ok('tasks/'+id+'/withdraw',{expectedVersion:prior.version,transferToMemberId:to,remainingScope:'Remaining synthetic scope',reason:'Synthetic handoff'},actor)
  expect(result.status).toBe('transfer_requested')
  expect(await task(id,actor)).toMatchObject({leadId:prior.leadId,status:prior.status})
  if(actor!==0){
   const proposal=(await ok('tasks/'+id)).changes.find((value:any)=>value.status==='pending')
   if(to==='member_C') expect((await call('tasks/'+id,undefined,2)).statusCode).toBe(404)
   await ok('change-proposals/'+proposal.id+'/decision',{expectedVersion:proposal.version,decision:'accepted'})
  }
 }
 const httpClients=async()=>{
  const host=await app.listen({host:'127.0.0.1',port:0})
  return async(actor:number)=>{
   const request=(path:string,init?:RequestInit)=>fetch(`${host}/api/v1/${path}`,init)
   const {username,password}=accounts[actor]!
   const login=await request('auth/login',{method:'POST',headers:{origin:config.origin,'content-type':'application/json'},body:JSON.stringify({username,password})})
   expect(login.status).toBe(200)
   const cookie=login.headers.get('set-cookie')!.split(';')[0]!
   const session=await request('auth/session',{headers:{cookie}})
   const csrf=(await session.json()).data.csrfToken
   return (path:string,body?:unknown)=>request(path,{headers:{origin:config.origin,cookie,'x-csrf-token':csrf,
    'content-type':'application/json','idempotency-key':randomUUID(),'x-acceptcat-task-execution':'v1'},
    ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})})
  }
 }
 return {db,config,call,ok,task,create,decide,transfer,execution,httpClients}
}

describe('reviewed handoff integration',{timeout:30000},()=>{
 it('dispatches independent collaborators, limits their actions and rolls back a failed chain write',async()=>{
  const s=await setup(),id=await s.create(),path='tasks/'+id,other=await s.create()
  const offer=(memberId:string)=>({memberId,role:'collaborator',scope:`Check ${memberId} figures`,schedule})
  const batch={tasks:[{taskId:id,expectedVersion:1,invitations:[offer('member_B'),offer('member_C')]},{taskId:other,expectedVersion:1,invitations:[offer('member_C')]}]}
  const endpoint='labs/lab_synthetic/team-assignments/dispatch',key=randomUUID()
  s.db.exec("CREATE TRIGGER fail_chain BEFORE INSERT ON task_chain_points WHEN NEW.action='invited' BEGIN SELECT RAISE(ABORT,'deliberate chain failure'); END")
  expect((await s.call(endpoint,batch,0,key,true,true)).statusCode).toBe(500)
  expect(await s.task(id)).toMatchObject({version:1,leadId:'member_A',participantIds:[]})
  expect(s.db.prepare("SELECT count(*) n FROM assignments WHERE role='collaborator'").get()!.n).toBe(0)
  expect(s.db.prepare("SELECT count(*) n FROM outbox WHERE kind='invitation_created'").get()!.n).toBe(0)
  s.db.exec('DROP TRIGGER fail_chain')
  const receipt=await s.execution(endpoint,batch,0,key)
  expect(receipt.assignments).toHaveLength(3)
  expect(await s.execution(endpoint,batch,0,key)).toEqual(receipt)
  const notice=new TaskInvitationWorker(s.db,s.config)
  while(await notice.tick()) {}
  expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.text') LIKE '%邀请你协作处理任务%'").get()!.n).toBe(3)
  const offered=await s.execution(path,undefined,1)
  expect(offered.pendingInvitation).toMatchObject({role:'collaborator',scope:'Check member_B figures'})
  expect(offered).not.toHaveProperty('task')
  const decide=(memberId:string,actor:number,expectedTaskVersion:number,decision:string)=>
   s.execution('invitations/'+receipt.assignments.find((offer:any)=>offer.taskId===id&&offer.memberId===memberId).id+'/decision',{expectedVersion:1,expectedTaskVersion,decision,comment:null},actor)
  await decide('member_B',1,2,'accepted')
  await decide('member_C',2,3,'declined')
  expect(await s.task(id)).toMatchObject({leadId:'member_A',participantIds:['member_B'],status:'ready'})
  expect((await s.call(path+'/start',{expectedVersion:4},1)).statusCode).toBe(403)
  await s.ok(path+'/start',{expectedVersion:4})
  expect((await s.call(path+'/deliverables',{expectedVersion:5,summary:'Unapproved whole delivery',artifactRefs:[],sources:[]},1)).statusCode).toBe(403)
  const legacy=await s.ok(path)
  expect(legacy.assignments.every((assignment:any)=>assignment.role===undefined)).toBe(true)
 })

 it('binds only on a deliberate review action and serializes it with file supplementation',async()=>{
  const s=await setup(),id=await s.create(),path='tasks/'+id
  await s.ok(path+'/start',{expectedVersion:1})
  const file=await s.ok('artifacts',{taskId:id,expectedVersion:2,filename:'selected.txt',mediaType:'text/plain',contentBase64:Buffer.from('sample output').toString('base64')})
  const submission={summary:'First revision',artifactRefs:[file.id],sources:[]}
  const first=await s.ok(path+'/deliverables',{expectedVersion:3,...submission})
  const reviewPath=`deliverables/${first.id}/review`
  const original={expectedVersion:1,expectedTaskVersion:4,revision:1}
  expect((await s.execution(path)).reviewSession).toBeUndefined()
  expect((await s.call(reviewPath,{...original,decision:'accepted',comment:''},0,randomUUID(),true,true)).statusCode).toBe(409)
  const supplemented=await s.execution(path+'/deliverables',{...submission,summary:'Updated file delivery',expectedVersion:4,replaces:{id:first.id,version:1}})
  expect((await s.call(reviewPath+'/start',original,0,randomUUID(),true,true)).statusCode).toBe(409)
  expect((await s.call(reviewPath,{...original,decision:'accepted',comment:'Stale legacy review'})).statusCode).toBe(409)
  const queue=await s.ok('labs/lab_synthetic/action-items?kind=deliverable_review')
  expect(queue.filter((item:any)=>item.task.id===id)).toMatchObject([{revision:2,deliverableId:supplemented.id}])
  const current=`deliverables/${supplemented.id}/review`,version={expectedVersion:1,expectedTaskVersion:5,revision:2}
  const results=await Promise.all([
   s.call(current+'/start',version,0,randomUUID(),true,true),
   s.call(path+'/deliverables',{...submission,expectedVersion:5,replaces:{id:supplemented.id,version:1}},0,randomUUID(),true,true),
  ])
  expect(results.map(result=>result.statusCode).filter(code=>code===409)).toHaveLength(1)
  const detail=await s.execution(path)
  expect(detail.deliverables[0]).toMatchObject({id:first.id,artifactRefs:[file.id],summary:'First revision',review:null})
  const latest=detail.deliverables.at(-1)
  const session=detail.reviewSession??await s.execution(`deliverables/${latest.id}/review/start`,{expectedVersion:latest.version,expectedTaskVersion:detail.task.version,revision:latest.revision})
  const review=await s.execution(`deliverables/${latest.id}/review`,{expectedVersion:latest.version,expectedTaskVersion:detail.task.version,revision:latest.revision,reviewSessionId:session.id,decision:'accepted',comment:''})
  expect(review.review).toMatchObject({revision:latest.revision,comment:''})
 })

 it('enforces explicit dependency phases and preserves accepted source versions and open parent work',async()=>{
  const s=await setup(),up=await s.create(),down=await s.create(),parent=await s.create(),another=await s.create()
  const upstream='tasks/'+up,downstream='tasks/'+down
  const terms=async(id:string,dependencies:unknown[])=>{
   const task=await s.task(id)
   return s.call('tasks/'+id+'/change-proposals',{expectedVersion:task.version,scope:'Synthetic scope',goal:task.goal,acceptanceCriteria:task.acceptanceCriteria,schedule,dependencies,proposedLeadId:task.leadId,reason:'Synthetic dependency check'},0,randomUUID(),true,true)
  }
  const edge=(phase:string)=>({taskId:up,kind:'accepted_deliverable',requiredRevision:null,phase})
  expect((await terms(down,[edge('before_start')])).statusCode).toBe(201)
  expect((await s.call(downstream+'/start',{expectedVersion:(await s.task(down)).version})).statusCode).toBe(409)
  expect((await terms(up,[{...edge('reference'),taskId:down}])).statusCode).toBe(400)
  expect((await terms(down,[edge('before_submit'),{...edge('before_submit'),taskId:another}])).statusCode).toBe(201)
  await s.execution(downstream+'/parent',{expectedVersion:(await s.task(down)).version,parentTaskId:parent})
  await s.ok(downstream+'/start',{expectedVersion:(await s.task(down)).version})
  const submit=(path:string,version:number)=>s.ok(path+'/deliverables',{expectedVersion:version,summary:'Synthetic delivery',artifactRefs:[],sources:[]})
  expect((await s.call(downstream+'/deliverables',{expectedVersion:(await s.task(down)).version,summary:'Early draft',artifactRefs:[],sources:[]})).statusCode).toBe(409)
  const approve=(delivery:any,version:number)=>s.ok('deliverables/'+delivery.id+'/review',{expectedVersion:delivery.version,expectedTaskVersion:version,revision:delivery.revision,decision:'accepted',comment:'Confirmed'})
  await s.ok(upstream+'/start',{expectedVersion:(await s.task(up)).version})
  const first=await submit(upstream,(await s.task(up)).version)
  await approve(first,(await s.task(up)).version)
  expect((await s.call(downstream+'/deliverables',{expectedVersion:(await s.task(down)).version,summary:'Still waiting',artifactRefs:[],sources:[]})).statusCode).toBe(409)
  const remaining='tasks/'+another
  await s.ok(remaining+'/start',{expectedVersion:(await s.task(another)).version})
  const additional=await submit(remaining,(await s.task(another)).version)
  await approve(additional,(await s.task(another)).version)
  const dependent=await submit(downstream,(await s.task(down)).version)
  await approve(dependent,(await s.task(down)).version)
  expect(await s.execution('tasks/'+parent)).toMatchObject({task:{status:'ready'},parentGoalReady:true})
  expect((await terms(up,[])).statusCode).toBe(201)
  const second=await submit(upstream,(await s.task(up)).version)
  const pinned=await s.execution(downstream)
  expect(pinned.dependencyVersions.find((value:any)=>value.taskId===up)).toMatchObject({currentRevision:1,latestRevision:2,latestAcceptedRevision:1,currentUsable:true,usedByRevisions:[{revision:1,upstreamRevision:1}]})
  const adopt=(expectedVersion:number)=>s.call(downstream+'/dependencies/version',{expectedVersion,upstreamTaskId:up,revision:2,reason:'Use accepted replacement'},0,randomUUID(),true,true)
  expect((await adopt(pinned.task.version)).statusCode).toBe(409)
  await approve(second,(await s.task(up)).version)
  expect((await adopt((await s.task(down)).version)).statusCode).toBe(200)
  expect((await s.execution(downstream)).dependencyVersions.find((value:any)=>value.taskId===up))
   .toMatchObject({currentRevision:2,usedByRevisions:[{revision:1,upstreamRevision:1}]})
  const reference=await s.create(),unready=await s.create()
  expect((await terms(reference,[{...edge('reference'),taskId:unready}])).statusCode).toBe(201)
  await s.ok('tasks/'+reference+'/start',{expectedVersion:(await s.task(reference)).version})
  await submit('tasks/'+reference,(await s.task(reference)).version)
 })

 it('keeps collaborator contributions on the team task and binds each review to the exact submitted version', async () => {
  const s = await setup(), id = await s.create(), path = 'tasks/' + id
  const assignment = await s.execution('labs/lab_synthetic/team-assignments/dispatch', {
   tasks: [{ taskId: id, expectedVersion: 1, invitations: [
    { memberId: 'member_B', role: 'collaborator', scope: 'Check measurements', schedule },
   ] }],
  })
  await s.execution(`invitations/${assignment.assignments[0].id}/decision`, {
   expectedVersion: 1, expectedTaskVersion: 2, decision: 'accepted', comment: null,
  }, 1)
  await s.ok(path + '/start', { expectedVersion: 3 })
  const old = await s.ok(path + '/deliverables', { expectedVersion: 4, summary: 'First draft', artifactRefs: [], sources: [] })
  const file = await s.ok('artifacts', { taskId: id, expectedVersion: 5, filename: 'measurements.txt', mediaType: 'text/plain',
   contentBase64: Buffer.from('Synthetic results').toString('base64') }, 1)
  const pinned = { id: old.id, version: old.version }
  const supplement = { expectedVersion: 6, summary: 'Draft and measurements', artifactRefs: [file.id], sources: [], replaces: pinned }
  expect((await s.call(path + '/deliverables', supplement, 1, randomUUID(), true, true)).statusCode).toBe(403)
  const second = await s.execution(path + '/deliverables', supplement)
  const reviewPath = (delivery: typeof old) => `deliverables/${delivery.id}/review`
  const reviewVersion = (delivery: typeof old, expectedTaskVersion: number) => ({
   expectedVersion: delivery.version, expectedTaskVersion, revision: delivery.revision,
  })
  expect((await s.call(reviewPath(old), { ...reviewVersion(old, 7), decision: 'accepted', comment: '' })).statusCode).toBe(409)
  const session = await s.execution(reviewPath(second) + '/start', reviewVersion(second, 7))
  await s.execution(reviewPath(second), { ...reviewVersion(second, 7), decision: 'changes_requested',
   reviewSessionId: session.id, comment: 'Check the units' })
  const third = await s.execution(path + '/deliverables', {
   expectedVersion: 8, summary: 'Corrected units', artifactRefs: [file.id], sources: [],
  })
  const prior = await s.execution(path)
  expect(prior.reviewSession).toBeUndefined()
  expect(prior.deliverables).toMatchObject([
   { revision: 1, artifactRefs: [], review: null },
   { revision: 2, artifactRefs: [file.id], review: { decision: 'changes_requested', comment: 'Check the units' } },
   { revision: 3, artifactRefs: [file.id], review: null },
  ])
  const thirdSession = await s.execution(reviewPath(third) + '/start', reviewVersion(third, 9))
  expect((await s.call(reviewPath(third), { ...reviewVersion(third, 9), decision: 'accepted', reviewSessionId: session.id,
   comment: '' }, 0, randomUUID(), true, true)).statusCode).toBe(409)
  expect((await s.execution(reviewPath(third), { ...reviewVersion(third, 9), decision: 'accepted', reviewSessionId: thirdSession.id,
   comment: '' })).review).toMatchObject({ revision: 3, comment: '' })
 })

 it('transfers a paused research project only after acceptance and fences old grants and private sources', async () => {
  const s = await setup(), first = await s.create(true), second = await s.create(true)
  const tree = 'labs/lab_synthetic/team-task-tree'
  const project = await s.ok(tree, { kind: 'project', title: 'Synthetic study', parentId: null })
  const direction = await s.ok(tree, { kind: 'direction', title: 'Synthetic methods', parentId: project.id })
  const other = await s.ok(tree, { kind: 'project', title: 'Independent study', parentId: project.id })
  const unrelatedTask = await s.create()
  await s.ok(tree + '/place', { taskId: first, parentId: direction.id })
  await s.ok(tree + '/place', { taskId: second, parentId: project.id })
  await s.ok(tree + '/place', { taskId: unrelatedTask, parentId: other.id })
  await s.decide(first, 1)
  await s.decide(second, 1)
  for (const id of [first, second]) await s.ok(`tasks/${id}/start`, { expectedVersion: (await s.task(id, 1)).version }, 1)
  const research = `tasks/${first}/research`, path = `labs/lab_synthetic/projects/${project.id}/handoffs`
  const material = await s.ok('artifacts', { taskId: first, expectedVersion: (await s.task(first, 1)).version,
   filename: 'shared-measurements.txt', mediaType: 'text/plain', contentBase64: Buffer.from('shared evidence').toString('base64') }, 1)
  const researchNotes = { question: 'Can a repeat of the synthetic test improve fit?', findingKind: 'negative',
   finding: 'Repeats did not improve fit', conditions: 'Synthetic control held constant', decisions: 'Keep control data',
   openQuestions: 'Check calibration', nextStep: 'Verify units', materials: [{ id: material.id, version: material.version }] }
  await s.ok(research, { ...researchNotes, expectedVersion: 0 }, 1)
  const pendingCollaborator = (await s.execution('labs/lab_synthetic/team-assignments/dispatch', {
   tasks: [{ taskId: second, expectedVersion: (await s.task(second)).version, invitations: [
    { memberId: 'member_C', role: 'collaborator', scope: 'Help check units', schedule },
   ] }],
  })).assignments[0]
  const pause = { action: 'pause', reason: 'Waiting for calibration', expectedVersion: 1, expectedTaskVersion: (await s.task(first, 1)).version }
  await s.ok(research + '/pause', pause, 1)
  expect((await s.task(first, 1)).allowedActions).not.toContain('submit')
  expect((await s.call(`work-execution/research/${first}/claim`, {
   requestId: randomUUID(), deviceId: randomUUID(), expectedVersion: (await s.task(first, 1)).version,
  }, 1, randomUUID(), true, true)).statusCode).toBe(403)
  expect((await s.call(`tasks/${first}/deliverables`, {
   expectedVersion: (await s.task(first, 1)).version, summary: 'While paused', artifactRefs: [], sources: [],
  }, 1)).statusCode).toBe(409)
  const privateChat = await s.ok('chat/personal-conversation', {}, 1)
  const privateTask = await s.ok('work/todos', { title: 'PRIVATE_WORK_SENTINEL' }, 1)
  const privateFiles = `work/tasks/personal/${privateTask.id}/files`
  await s.execution(privateFiles, { name: 'private.txt', contentBase64: Buffer.from('PRIVATE_SOURCE_SENTINEL').toString('base64'), base: null }, 1)
  const work = `work-execution/research/${second}`
  const task = await s.task(second, 1)
  const start = { requestId: randomUUID(), deviceId: randomUUID(), expectedVersion: task.version, scope: {
   fingerprint: 'a'.repeat(64), goal: task.goal, taskVersion: task.version, materials: [], writes: 'task_workspace', tools: [],
  } }
  const previousGrant = await s.execution(work + '/claim', start, 1)
  const preview = async () => {
   const view = await s.ok(path + '?receiverId=member_C')
   expect(view.candidates.map((candidate: any) => candidate.taskId).sort()).toEqual([first, second].sort())
   expect(view.candidates.every((candidate: any) => candidate.research === null)).toBe(true)
   return { receiverId: 'member_C', note: 'Continue the shared study', expiresInDays: 7,
    tasks: view.candidates.map(({ taskId, taskVersion, researchVersion }: any) => ({ taskId, taskVersion, researchVersion })) }
  }
  const issue = async () => s.ok(path, await preview())
  const decision = (offerId: string) => path + '/' + offerId + '/decision'
  const inbox = 'labs/lab_synthetic/pending-project-handoffs'
  const firstOffer = await issue()
  expect(await s.ok(path, undefined, 1)).toMatchObject({ offers: [] })
  expect(await s.ok(inbox)).toEqual([])
  expect(await s.ok(inbox, undefined, 1)).toEqual([])
  expect(await s.ok(inbox, undefined, 2)).toEqual([{
   id: firstOffer.id, projectId: project.id, projectTitle: project.title,
   createdBy: 'member_A', expiresAt: expect.any(String),
  }])
  expect((await s.call(path + '?handoffId=' + firstOffer.id, undefined, 1)).statusCode).toBe(404)
  expect((await s.ok(path + '?handoffId=' + firstOffer.id, undefined, 2)).offers[0]).toMatchObject({ id: firstOffer.id, state: 'pending',
   tasks: [{ canOpen: false, research: null }, { canOpen: false, research: null }] })
  expect((await s.call(decision(firstOffer.id), { expectedVersion: 1, action: 'accept' }, 1)).statusCode).toBe(404)
  expect((await s.task(first, 1)).leadId).toBe('member_B')
  await s.ok(decision(firstOffer.id), { expectedVersion: 1, action: 'decline' }, 2)
  expect(await s.ok(inbox, undefined, 2)).toEqual([])
  expect((await s.task(first, 1)).leadId).toBe('member_B')
  const expired = await issue()
  s.db.prepare('UPDATE project_handoffs SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', expired.id)
  expect(await s.ok(inbox, undefined, 2)).toEqual([])
  expect((await s.ok(path, undefined, 2)).offers.find((offer: any) => offer.id === expired.id)?.state).toBe('expired')
  expect((await s.call(decision(expired.id), { expectedVersion: 1, action: 'accept' }, 2)).statusCode).toBe(409)
  expect((await s.task(second, 1)).leadId).toBe('member_B')
  const outdated = await issue()
  await s.ok(research, { ...researchNotes, expectedVersion: 2 }, 1)
  expect((await s.call(decision(outdated.id), { expectedVersion: 1, action: 'accept' }, 2)).statusCode).toBe(409)
  expect((await s.task(second, 1)).leadId).toBe('member_B')
  await s.ok(decision(outdated.id), { expectedVersion: 1, action: 'cancel' })
  expect(await s.ok(inbox, undefined, 2)).toEqual([])
  const final = await issue()
  const key = randomUUID(), accept = { expectedVersion: 1, action: 'accept' }
  expect(await s.ok(decision(final.id), accept, 2, key)).toEqual({ id: final.id, version: 2 })
  expect(await s.ok(inbox, undefined, 2)).toEqual([])
  expect((await s.ok(path + '?handoffId=' + final.id, undefined, 2)).offers).toMatchObject([{
   id: final.id, state: 'accepted', version: 2, canDecide: false,
  }])
  expect(await s.ok(decision(final.id), accept, 2, key)).toEqual({ id: final.id, version: 2 })
  expect((await s.task(first, 2)).leadId).toBe('member_C')
  expect((await s.task(second, 2)).leadId).toBe('member_C')
  expect(s.db.prepare('SELECT status FROM assignments WHERE id=?').get(pendingCollaborator.id)?.status).toBe('cancelled')
  expect((await s.call(`invitations/${pendingCollaborator.id}/decision`, {
   expectedVersion: pendingCollaborator.version, expectedTaskVersion: (await s.task(second, 2)).version, decision: 'accepted', comment: null,
  }, 2)).statusCode).toBe(409)
  expect(s.db.prepare('SELECT phase FROM work_executions WHERE id=?').get(previousGrant.id)?.phase).toBe('revoked')
  expect((await s.call(work + '/claim', start, 1, randomUUID(), true, true)).statusCode).toBeGreaterThanOrEqual(400)
  expect((await s.call(`tasks/${second}/deliverables`, { expectedVersion: task.version, summary: 'Late upload', artifactRefs: [], sources: [] }, 1)).statusCode).toBe(404)
  const accepted = (await s.ok(path, undefined, 2)).offers.find((offer: any) => offer.id === final.id)
  expect(accepted.tasks.find((entry: any) => entry.taskId === first).research).toMatchObject({
   ...researchNotes, paused: true, pauseReason: pause.reason, materials: [{ id: material.id, version: material.version, filename: material.filename }],
  })
  expect((await s.call(`chat/conversations/${privateChat.conversation.id}/messages`, undefined, 2)).statusCode).toBe(404)
  expect((await s.call(privateFiles, undefined, 2, randomUUID(), true, true)).statusCode).toBe(404)
  await s.ok(research + '/pause', { action: 'resume', reason: '', expectedVersion: 3, expectedTaskVersion: (await s.task(first, 2)).version }, 2)
  expect(await s.ok(research, undefined, 2)).toMatchObject({ paused: false, findingKind: 'negative', pauseReason: pause.reason, nextStep: researchNotes.nextStep })
  expect((await s.task(first, 2)).allowedActions).toContain('submit')
  await s.ok(`artifacts/${material.id}/revoke`, { expectedVersion: material.version, reason: 'Withdraw shared data' })
  expect((await s.ok(path, undefined, 2)).offers.find((offer: any) => offer.id === final.id).tasks
   .find((entry: any) => entry.taskId === first).research.materials).toEqual([])
 })

 it('rechecks source visibility when a pending project handoff includes a group-derived task', async () => {
  const s = await setup(), id = await s.create(true)
  await s.decide(id, 1)
  const tree = 'labs/lab_synthetic/team-task-tree'
  const project = await s.ok(tree, { kind: 'project', title: 'Synthetic project', parentId: null })
  await s.ok(tree + '/place', { taskId: id, parentId: project.id })
  const handoffs = `labs/lab_synthetic/projects/${project.id}/handoffs`
  const task = await s.task(id)
  const offered = await s.ok(handoffs, { receiverId: 'member_C', expiresInDays: 7, note: '',
   tasks: [{ taskId: id, taskVersion: task.version, researchVersion: 0 }] })
  const contacts = await s.ok('chat/contacts')
  const colleague = contacts.find((contact: any) => contact.identity.kind === 'human' && contact.identity.memberId === 'member_B')
  const group = await s.ok(routes.imCreateGroup.path.slice('/api/v1/'.length), {
   title: 'PRIVATE_SOURCE_GROUP_SENTINEL', contactIds: [colleague.id], sharedContext: { selectedText: null, artifactRefs: [] },
   plan: null, labId: 'lab_synthetic',
  })
  const { message } = await s.ok(`chat/conversations/${group.id}/messages`, { intent: 'chat', text: 'PRIVATE_SOURCE_TEXT_SENTINEL' })
  const source = await s.ok(routes.changeGroupSharing.path.replace('{id}', group.id).slice('/api/v1/'.length),
   { action: 'publish', kind: 'decision', text: 'PRIVATE_SOURCE_TEXT_SENTINEL', sourceMessageIds: [message.id] })
  s.db.prepare('INSERT INTO group_shared_plan_sources VALUES (?,?,1)').run(task.planId, source.id)
  const restricted = await s.ok(handoffs, undefined, 2)
  expect(restricted.offers[0]).toMatchObject({ id: offered.id, tasks: [] })
  expect(JSON.stringify(restricted)).not.toContain('PRIVATE_SOURCE')
  const denied = await s.call(handoffs + '/' + offered.id + '/decision', { expectedVersion: 1, action: 'accept' }, 2)
  expect(denied.statusCode).toBe(403)
  expect((await s.task(id, 1)).leadId).toBe('member_B')
 })
 it('persists private to-do notes independently of task status and supports upgraded historical rows',async()=>{
  const s=await setup(),todo=await s.ok('work/todos',{title:'Synthetic personal plan'}),path='work/tasks/'+todo.id
  // Simulate a populated 058 database before task progress and prove task facts survive upgrade.
  const before=s.db.prepare('SELECT * FROM personal_work_tasks WHERE id=?').get(todo.id)
  s.db.exec(rewindAssistantProgressMigration + 'DROP TABLE task_progress_entries; DELETE FROM schema_migrations WHERE version>=59')
  migrate(s.db);migrate(s.db)
  expect(s.db.prepare('SELECT * FROM personal_work_tasks WHERE id=?').get(todo.id)).toEqual(before)
  expect(s.db.prepare('SELECT max(version) n FROM schema_migrations').get()!.n).toBe(84)
  expect(s.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  const reference={label:'Synthetic source',url:'https://example.invalid/source'}
  const planItems=[{id:'milestone_1',text:'Review sample',completed:true,dueDate:null}]
  const changed=await s.ok(path+'/todo',{expectedVersion:todo.version,title:todo.title,notes:'',dueDate:null,planItems,references:[reference]})
  expect(changed).toMatchObject({status:'ready',result:null,planItems,references:[reference],progressEntries:[]})
  const key=randomUUID(),input={text:'PRIVATE_PROGRESS',references:[reference]}
  const recorded=await s.ok(path+'/todo/progress',input,0,key)
  expect(recorded).toMatchObject({version:changed.version,status:'ready',result:null})
  const entry=recorded.progressEntries[0]
  expect(entry).toMatchObject({text:input.text,version:1,canEdit:true,references:[reference]})
  expect((await s.ok(path+'/todo/progress',input,0,key)).progressEntries).toHaveLength(1)
  expect((await s.call(path+'/todo/progress',{text:'Other'},0,key)).json().error.code).toBe('IDEMPOTENCY_CONFLICT')
  expect((await s.call(path,undefined,1)).statusCode).toBe(404)
  expect((await s.call(path+'/todo/progress',input,1,key)).statusCode).toBe(404)
  expect((await s.call(path+'/todo/progress/'+entry.id,{expectedVersion:1,text:'Cannot edit'},1)).statusCode).toBe(404)
  expect((await s.call(path+'/todo/progress',{text:'Bad URL',references:[{label:'Bad',url:'https://a:b@example.invalid'}]})).statusCode).toBe(400)
  const edit=await s.ok(path+'/todo/progress/'+entry.id,{expectedVersion:1,text:'Updated'})
  expect(edit.progressEntries[0]).toMatchObject({version:2,text:'Updated',references:[reference]})
  expect((await s.call(path+'/todo/progress/'+entry.id+'/delete',{expectedVersion:1})).json().error.code).toBe('VERSION_CONFLICT')
  const old=await s.call(path,undefined,0,randomUUID(),false)
  expect(old.json().data).not.toHaveProperty('progressEntries');expect(old.json().data).not.toHaveProperty('planItems');expect(old.json().data).not.toHaveProperty('references')
  expect((await s.ok('me/workbench')).find((card:any)=>card.taskId===todo.id)).not.toHaveProperty('progressEntries')
  const deleted=await s.ok(path+'/todo/progress/'+entry.id+'/delete',{expectedVersion:2})
  expect(deleted.progressEntries).toEqual([])
  const receipts=s.db.prepare("SELECT response_json FROM idempotency_results WHERE command LIKE '%PersonalTodo%' ORDER BY command").all()
  expect(receipts.length).toBeGreaterThan(3)
  expect(receipts.every(row=>JSON.stringify(JSON.parse(String(row.response_json)))===JSON.stringify({data:{id:todo.id}}))).toBe(true)
  expect((await s.ok(path+'/todo/progress',input,0,key)).progressEntries).toEqual([])
  expect((await s.ok(path+'/complete',{expectedVersion:changed.version})).status).toBe('completed')
  expect((await s.call(path+'/todo/progress',input)).json().error.code).toBe('INVALID_STATE')
 })
 it('allows only current team participants to view progress, and edits/deletes only the author entry',async()=>{
  const s=await setup(),id=await s.create(true),path='tasks/'+id,key=randomUUID(),input={text:'Synthetic interim status'}
  expect((await s.call(path,undefined,1)).json().data).not.toHaveProperty('progressEntries')
  expect((await s.call(path+'/progress',input,1)).statusCode).toBe(403)
  await s.decide(id,1);const task=await s.task(id,1)
  const saved=await s.ok(path+'/progress',input,1,key),entry=saved.progressEntries[0]
  expect(saved).toMatchObject({canRecordProgress:true,progressEntries:[{authorId:'member_B',text:input.text,canEdit:true,version:1}]})
  expect((await s.task(id,1)).version).toBe(task.version)
  expect((await s.ok(path)).deliverables).toEqual([])
  expect((await s.ok(path,undefined)).progressEntries[0].canEdit).toBe(false)
  expect((await s.call(path+'/progress/'+entry.id,{expectedVersion:1,text:'Another member'})).statusCode).toBe(403)
  expect((await s.call(path+'/progress/'+entry.id+'/delete',{expectedVersion:1})).statusCode).toBe(403)
  expect((await s.call(path,undefined,2)).statusCode).toBe(404)
  expect((await s.call(path,undefined,0,randomUUID(),false)).json().data).not.toHaveProperty('progressEntries')
  const edit=await s.ok(path+'/progress/'+entry.id,{expectedVersion:1,text:'Updated progress'},1)
  expect(edit.progressEntries[0].version).toBe(2)
  expect((await s.call(path+'/progress/'+entry.id+'/delete',{expectedVersion:1},1)).json().error.code).toBe('VERSION_CONFLICT')
  const other=await s.create(false)
  expect((await s.call('tasks/'+other+'/progress/'+entry.id+'/delete',{expectedVersion:2})).statusCode).toBe(404)
  expect((await s.ok(path+'/progress',input,1,key)).progressEntries[0].text).toBe('Updated progress')
  const receipts=s.db.prepare("SELECT response_json FROM idempotency_results WHERE command LIKE '%TeamTaskProgress'").all()
  expect(receipts).toHaveLength(2)
  expect(receipts.every(row=>JSON.stringify(JSON.parse(String(row.response_json)))===JSON.stringify({data:{id}}))).toBe(true)
  // Replays must recheck the removed participant's current ACL, never restore cached content.
  await s.transfer(id,1,'member_C');await s.decide(id,2)
  expect((await s.call(path+'/progress',input,1,key)).statusCode).toBe(404)
  const successor=await s.ok(path,undefined,2)
  expect(successor.progressEntries[0]).toMatchObject({text:'Updated progress',canEdit:false})
  const successorKey=randomUUID(),ownInput={text:'Successor progress'},ownEntry=(await s.ok(path+'/progress',ownInput,2,successorKey)).progressEntries.find((value:any)=>value.authorId==='member_C')
  expect(ownEntry.canEdit).toBe(true)
  const deleteKey=randomUUID(),deleteBody={expectedVersion:1}
  expect((await s.ok(path+'/progress/'+ownEntry.id+'/delete',deleteBody,2,deleteKey)).progressEntries.map((value:any)=>value.id)).toEqual([entry.id])
  expect((await s.ok(path+'/progress/'+ownEntry.id+'/delete',deleteBody,2,deleteKey)).progressEntries).toHaveLength(1)
  expect((await s.ok(path+'/progress',ownInput,2,successorKey)).progressEntries).toHaveLength(1)
 })
 it('reads one unified team history from real facts with stable paging, versioned progress and legacy sources',async()=>{
  const s=await setup(),id=await s.create(true),path='tasks/'+id
  const chainPath='task-chains/'+id+'?taskScope=lab&teamHistory=v2'
  const history=(actor=0,query='')=>s.ok(chainPath+query,undefined,actor)
  const summary=await history(1)
  expect(summary.route.nodes).toMatchObject([{id,summaryOnly:true}])
  expect(summary.route.points).toEqual([])
  expect(summary.header.teamSummary).toMatchObject({visibleTaskCount:1,summaryOnlyCount:1,acceptedTaskCount:0,progressCount:0,latestProgressAt:null})
  await s.decide(id,1)
  const initial=await s.task(id,1)
  const created=await s.ok(path+'/progress',{text:'Interim private progress',references:[{label:'Synthetic source',url:'https://example.invalid/source'}]},1)
  const entry=created.progressEntries[0]
  await s.ok(path+'/progress/'+entry.id,{expectedVersion:1,text:'Updated progress'},1)
  expect((await s.task(id,1)).version).toBe(initial.version)
  expect((await history(1)).route.points.filter((point:any)=>point.progress)).toMatchObject([{sourceKind:'task_progress',sourceId:entry.id,sourceVersion:2,progress:{text:'Updated progress',version:2,canEdit:true}}])
  expect((await history()).route.points.find((point:any)=>point.progress).progress.canEdit).toBe(false)
  expect(await s.call(chainPath,undefined,2)).toMatchObject({statusCode:404})
  const proposal=await s.ok(path+'/change-proposals',{expectedVersion:initial.version,scope:'Updated scope',dependencies:[],goal:'Updated goal',acceptanceCriteria:'Keep sources',schedule,proposedLeadId:'member_B',reason:'Arrange a second comparison'},1)
  await s.ok('change-proposals/'+proposal.id+'/decision',{expectedVersion:proposal.version,decision:'accepted'})
  await s.ok(path+'/start',{expectedVersion:(await s.task(id,1)).version},1)
  const first=await s.ok(path+'/deliverables',{expectedVersion:(await s.task(id,1)).version,summary:'Submission one',artifactRefs:[],sources:[]},1)
  await s.ok('deliverables/'+first.id+'/review',{expectedVersion:1,expectedTaskVersion:(await s.task(id)).version,revision:1,decision:'changes_requested',comment:'Revise evidence'})
  expect((await history()).header.teamSummary.acceptedTaskCount).toBe(0)
  const second=await s.ok(path+'/deliverables',{expectedVersion:(await s.task(id,1)).version,summary:'Submission two',artifactRefs:[],sources:[]},1)
  const page=await history(1,'&limit=3')
  expect(page.route.nextBeforePoint).toBeTruthy()
  const older=await history(1,'&beforePoint='+encodeURIComponent(page.route.nextBeforePoint))
  expect(older.route.points.every((point:any)=>!page.route.points.some((later:any)=>later.id===point.id))).toBe(true)
  await s.ok(path+'/progress/'+entry.id+'/delete',{expectedVersion:2},1)
  expect((await history()).header.teamSummary.progressCount).toBe(0)
  expect((await history(1,'&beforePoint='+encodeURIComponent(page.route.nextBeforePoint))).route.points.every((point:any)=>point.sourceId!==entry.id)).toBe(true)
  await s.ok('deliverables/'+second.id+'/review',{expectedVersion:1,expectedTaskVersion:(await s.task(id)).version,revision:2,decision:'accepted',comment:'Evidence accepted'})
  const modern=await history()
  expect(modern.route.points.map((point:any)=>point.action)).toEqual(['confirmed','accepted','change_proposed','change_decided','started','submitted','reviewed','submitted','reviewed'])
  expect(modern.route.points.filter((point:any)=>point.sourceKind==='deliverable')).toMatchObject([
    {sourceId:first.id,sourceVersion:1,detail:'提交交付 v1 · Submission one'},
    {sourceId:first.id,sourceVersion:2,detail:'退回修改 v1 · Revise evidence'},
    {sourceId:second.id,sourceVersion:1,detail:'再次提交 v2 · Submission two'},
    {sourceId:second.id,sourceVersion:2,detail:'验收通过 v2 · Evidence accepted'},
  ])
  expect(modern.header.teamSummary).toMatchObject({acceptedTaskCount:1,progressCount:0})
  const old=await s.ok('task-chains/'+id+'?taskScope=lab')
  expect(old.header).not.toHaveProperty('teamSummary')
  expect(old.route).not.toHaveProperty('nextBeforePoint')
  s.db.prepare('DELETE FROM task_chain_points WHERE chain_id=?').run(modern.id)
  s.db.prepare('DELETE FROM task_chains WHERE id=?').run(modern.id)
  const historical=await history()
  expect(historical.route.points.map((point:any)=>[point.action,point.sourceId,point.detail])).toEqual(modern.route.points.map((point:any)=>[point.action,point.sourceId,point.detail]))
  expect(historical.header.teamSummary.acceptedTaskCount).toBe(1)
  expect((await s.ok('task-chains?scope=lab&teamHistory=v2')).some((chain:any)=>chain.id===historical.id)).toBe(true)
  expect((await s.call('task-chains/'+id+'?taskScope=lab')).statusCode).toBe(404)
  await s.ok(path+'/revoke-access',{expectedVersion:(await s.task(id)).version,memberId:'member_B',reason:'Withdraw access'})
  expect((await s.call(chainPath,undefined,1)).statusCode).toBe(404)
 })
 it('a non-initiating lead cancels the exact offer, restores the running state/scope and replays once',async()=>{
  const s=await setup(),id=await s.create(true);await s.decide(id,1)
  await s.ok('tasks/'+id+'/start',{expectedVersion:(await s.task(id,1)).version},1)
  await s.transfer(id,1,'member_C');const pending=await s.task(id,1)
  expect(pending.allowedActions).toContain('cancel_invitation');expect(pending.allowedActions).toContain('submit')
  const key=randomUUID(),body={expectedVersion:pending.version},cancelled=await s.ok('tasks/'+id+'/invitations/cancel',body,1,key)
  expect(cancelled).toMatchObject({leadId:'member_B',status:'in_progress',schedule})
  expect(await s.ok('tasks/'+id+'/invitations/cancel',body,1,key)).toEqual(cancelled)
  expect(JSON.parse(String(s.db.prepare('SELECT summary_document FROM tasks WHERE id=?').get(id)!.summary_document)).deliverable).toBe('Original scope')
  expect(s.db.prepare("SELECT count(*) n FROM assignments WHERE task_id=? AND status='accepted'").get(id)!.n).toBe(1)
  expect(s.db.prepare("SELECT count(*) n FROM task_events WHERE task_id=? AND json_extract(document,'$.kind')='invitation_cancelled'").get(id)!.n).toBe(1)
  expect((await s.call('tasks/'+id,undefined,2)).statusCode).toBe(404)
 })
 it('an old declined handoff cannot restore the wrong person during a later handoff',async()=>{
  const s=await setup(),id=await s.create();await s.transfer(id,0,'member_C');await s.decide(id,2,'declined')
  expect((await s.task(id)).leadId).toBe('member_A')
  await s.transfer(id,0,'member_B');await s.decide(id,1);await s.transfer(id,1,'member_C')
  const result=await s.ok('tasks/'+id+'/invitations/cancel',{expectedVersion:(await s.task(id,1)).version},1)
  expect(result.leadId).toBe('member_B');expect(result.status).toBe('ready')
  expect(s.db.prepare("SELECT from_member_id FROM task_handoffs WHERE task_id=? AND status='cancelled'").get(id)!.from_member_id).toBe('member_B')
 })
 it('binds replacement to a new offer and supersedes only an unanswered invitation to that member',async()=>{
  const s=await setup(),id=await s.create(),path='tasks/'+id,worker=new TaskInvitationWorker(s.db,s.config)
  const offers=await s.execution('labs/lab_synthetic/team-assignments/dispatch',{tasks:[{taskId:id,expectedVersion:1,
   invitations:['member_B','member_C'].map(memberId=>({memberId,role:'collaborator',scope:'Review synthetic notes',schedule}))}]})
  const [oldOffer,acceptedCollaborator]=offers.assignments
  await s.ok('invitations/'+acceptedCollaborator.id+'/decision',{
   expectedVersion:acceptedCollaborator.version,expectedTaskVersion:2,decision:'accepted',comment:null,
  },2)
  while(await worker.tick()){}
  const cardOffers=()=>s.db.prepare("SELECT json_extract(document,'$.resources[1].ref.id') id FROM chat_messages WHERE json_extract(document,'$.resources[0].ref.id')=? ORDER BY rowid").all(id).map(row=>row.id)
  expect(cardOffers()).toEqual([oldOffer.id])
  await s.transfer(id,0,'member_B')
  while(await worker.tick()){}
  const pending=await s.execution(path,undefined,1),replacement=pending.pendingInvitation
  expect(replacement.id).not.toBe(oldOffer.id)
  expect(replacement).toMatchObject({scope:'Remaining synthetic scope',role:'lead',version:1})
  expect(cardOffers()).toEqual([oldOffer.id,replacement.id])
  const detail=await s.ok(path)
  expect(detail.assignments.find((assignment:any)=>assignment.id===oldOffer.id)).toMatchObject({status:'cancelled',version:2})
  expect(detail.assignments.find((assignment:any)=>assignment.id===acceptedCollaborator.id)).toMatchObject({status:'accepted',version:2})
  const decision={expectedVersion:oldOffer.version,expectedTaskVersion:pending.version,decision:'accepted',comment:null}
  expect((await s.call('invitations/'+oldOffer.id+'/decision',decision,1)).statusCode).toBe(409)
  expect((await s.ok('labs/lab_synthetic/action-items?kind=invitation_response',undefined,1)).map((entry:any)=>entry.task.pendingInvitation.id)).toEqual([replacement.id])
  await s.ok('invitations/'+replacement.id+'/decision',{...decision,expectedVersion:replacement.version},1)
  expect(await s.task(id,1)).toMatchObject({leadId:'member_B',participantIds:['member_C']})
 })
 it('successor acceptance ends the former lead access; explicit revocation never gets undone by cancellation',async()=>{
  const s=await setup(),id=await s.create(true);await s.decide(id,1)
  const path=`tasks/${id}`
  await s.ok(path+'/start',{expectedVersion:(await s.task(id,1)).version},1)
  const draft=await s.ok(path+'/deliverables',{expectedVersion:(await s.task(id,1)).version,summary:'Original material',artifactRefs:[],sources:[]},1)
  await s.transfer(id,1,'member_C');await s.decide(id,2)
  const supplement={expectedVersion:(await s.task(id,2)).version,summary:'Continued material',artifactRefs:[],sources:[],replaces:{id:draft.id,version:draft.version}}
  expect((await s.call(path+'/deliverables',supplement,1)).statusCode).toBe(404)
  expect(await s.execution(path+'/deliverables',supplement,2)).toMatchObject({revision:2,submittedBy:'member_C'})
  expect((await s.call('tasks/'+id,undefined,1)).statusCode).toBe(404);expect((await s.task(id,2)).leadId).toBe('member_C')
  const declined=await s.create(true);await s.decide(declined,1);await s.transfer(declined,1,'member_C');await s.decide(declined,2,'declined')
  expect((await s.task(declined,1)).leadId).toBe('member_B')
  const other=await s.create(true);await s.decide(other,1);await s.transfer(other,1,'member_C')
  s.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id='member_B'").run(other)
  const version=Number(s.db.prepare('SELECT version FROM tasks WHERE id=?').get(other)!.version)
  expect((await s.call('tasks/'+other+'/invitations/cancel',{expectedVersion:version},1)).statusCode).toBe(404)
  const result=await s.ok('tasks/'+other+'/invitations/cancel',{expectedVersion:version})
  expect(result).toMatchObject({leadId:null,status:'unassigned'});expect((await s.call('tasks/'+other,undefined,1)).statusCode).toBe(404)
 })
 it('revoking the invited target closes the handoff and permits a later valid transfer',async()=>{
  const s=await setup(),id=await s.create();await s.transfer(id,0,'member_C')
  await s.ok('tasks/'+id+'/revoke-access',{expectedVersion:(await s.task(id)).version,memberId:'member_C',reason:'Synthetic revocation'})
  expect(s.db.prepare("SELECT count(*) n FROM task_handoffs WHERE task_id=? AND status='pending'").get(id)!.n).toBe(0)
  await s.transfer(id,0,'member_B')
  await s.decide(id,1);await s.transfer(id,1,'member_A')
  expect(await s.task(id)).toMatchObject({status:'ready',leadId:'member_B'})
 })
 it('older strict readers get legacy summary fields and no unknown handoff action',async()=>{
  const s=await setup(),id=await s.create(true)
  const modern=await s.call('tasks/'+id);expect(modern.json().data.task.allowedActions).toContain('cancel_invitation')
  const legacy=await s.call('tasks/'+id,undefined,0,randomUUID(),false)
  expect(legacy.json().data.task.allowedActions).not.toContain('cancel_invitation');expect(Task.safeParse(legacy.json().data.task).success).toBe(true)
  const overview=await s.call('labs/lab_synthetic/overview?scope=lab',undefined,0,randomUUID(),false)
  expect(overview.statusCode,overview.body).toBe(200);expect(overview.json().data.blockedTaskIds).toEqual([])
  const workspace=await s.call('labs/lab_synthetic/research-workspace',undefined,0,randomUUID(),false)
  expect(workspace.statusCode,workspace.body).toBe(200);expect(workspace.json().summary.blocked).toBe(0)
  await s.ok('tasks/'+id+'/invitations/cancel',{expectedVersion:1})
  const events=await s.call('tasks/'+id+'/events',undefined,0,randomUUID(),false)
  const legacyEvent=TaskEvent.extend({kind:TaskEvent.shape.kind.exclude(['invitation_cancelled'])})
  expect(events.statusCode,events.body).toBe(200)
  for(const event of events.json().data)expect(legacyEvent.safeParse(event).success).toBe(true)
  const modernEvents=await s.call('tasks/'+id+'/events')
  expect(modernEvents.json().data.some((event:any)=>event.kind==='invitation_cancelled')).toBe(true)
 })
 it('invitation notices are persisted once and cancelled offers never notify a new target',async()=>{
  const s=await setup(),id=await s.create(true),worker=new TaskInvitationWorker(s.db,s.config)
  while(await worker.tick()){};expect(await worker.tick()).toBe(false)
  const notice=s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='service' AND json_extract(document,'$.text') LIKE '%邀请你承接任务%'").get()!
  expect(notice.n).toBe(1)
  // The notice carries the task reference so the invitee's client can render one
  // clickable card; it must not smuggle the goal or materials into the message.
  const noticeDocument=JSON.parse(String(s.db.prepare("SELECT document FROM chat_messages WHERE json_extract(document,'$.origin')='service' AND json_extract(document,'$.text') LIKE '%邀请你承接任务%'").get()!.document))
  const assignment=s.db.prepare("SELECT id FROM assignments WHERE task_id=? AND status='pending'").get(id)!
  expect(noticeDocument.resources).toEqual([{kind:'task',ref:{id,version:1}},{kind:'assignment',ref:{id:assignment.id,version:1}}])
  expect(noticeDocument.text).not.toContain('Compare synthetic materials')
  await s.decide(id,1);await s.transfer(id,1,'member_C');await s.ok('tasks/'+id+'/invitations/cancel',{expectedVersion:(await s.task(id,1)).version},1)
  while(await worker.tick()){}
  expect(s.db.prepare("SELECT count(*) n FROM chat_messages WHERE json_extract(document,'$.origin')='service' AND json_extract(document,'$.text') LIKE '%邀请你承接任务%'").get()!.n).toBe(1)
 })
 it.each([['accepted','accepted'],['accepted','declined'],['declined','declined']] as const)(
  'shares one original invitation across independent sessions submitting %s and %s', async (first,second)=>{
   const s=await setup(),id=await s.create(true),worker=new TaskInvitationWorker(s.db,s.config)
   while(await worker.tick()){}
   const newClient=await s.httpClients()
   const [desktop,mobile,unrelated]=await Promise.all([newClient(1),newClient(1),newClient(2)])
   const conversation=async(client:typeof desktop)=>(await (await client('chat/personal-conversation',{})).json()).data.conversation.id as string
   const inbox=`chat/conversations/${await conversation(desktop)}/messages`
   expect(await conversation(mobile)).toBe(inbox.split('/')[2])
   const readNotice=async(client:typeof desktop,path=inbox)=>{
    const response=await client(path+'?limit=100');expect(response.status).toBe(200)
    const {data}=await response.json()
    return data.filter((message:any)=>message.origin==='service'&&message.text?.includes('邀请你承接任务'))
   }
   const [notice]=await readNotice(desktop)
   expect(await readNotice(mobile)).toEqual([notice])
   expect(await readNotice(unrelated,`chat/conversations/${await conversation(unrelated)}/messages`)).toHaveLength(0)
   expect((await unrelated(inbox)).status).toBe(404)
   const taskPath=`tasks/${id}`, actionPath='labs/lab_synthetic/action-items?kind=invitation_response'
   const pendingTaskIds=async(client:typeof desktop)=>{
    const response=await client('me/workbench?category=awaiting_me&limit=100')
    expect(response.status).toBe(200)
    return (await response.json()).data.map((card:any)=>card.taskId)
   }
   const preview=await (await mobile(taskPath)).json()
   const offer=notice.resources.find((resource:any)=>resource.kind==='assignment').ref
   const taskRef=notice.resources.find((resource:any)=>resource.kind==='task').ref
   expect(preview.data.pendingInvitation).toMatchObject(offer)
   expect(preview.data.version).toBe(taskRef.version)
   expect((await (await desktop(actionPath)).json()).data.map((entry:any)=>entry.task.id)).toEqual([id])
   expect((await (await unrelated(actionPath)).json()).data).toEqual([])
   expect(await pendingTaskIds(mobile)).toEqual([id])
   expect(await pendingTaskIds(unrelated)).toEqual([])
   const decide=(client:typeof desktop,decision:string)=>client(`invitations/${offer.id}/decision`,{
    expectedVersion:offer.version,expectedTaskVersion:taskRef.version,decision,comment:null,
   })
   expect((await decide(unrelated,'accepted')).status).toBe(404)
   const responses=await Promise.all([decide(desktop,first),decide(mobile,second)])
   expect(responses.map(response=>response.status).sort()).toEqual([200,409])
   const winner=(await responses.find(response=>response.ok)!.json()).data.status
   expect([first,second]).toContain(winner)
   expect(s.db.prepare('SELECT member_id,decision FROM invitation_decisions WHERE assignment_id=?').all(offer.id))
    .toEqual([{member_id:'member_B',decision:winner}])
   expect((await (await desktop(actionPath)).json()).data).toEqual([])
   expect((await (await mobile(actionPath)).json()).data).toEqual([])
   expect(await pendingTaskIds(desktop)).toEqual([])
   expect(await pendingTaskIds(mobile)).toEqual([])
   const updated=await mobile(taskPath)
   if(winner==='accepted')expect((await updated.json()).data.task).toMatchObject({leadId:'member_B',version:taskRef.version+1})
   else expect(updated.status).toBe(404)
   while(await worker.tick()){}
   const refreshed=await readNotice(mobile)
   expect(refreshed).toHaveLength(1)
   expect(refreshed[0].id).toBe(notice.id)
   expect(refreshed[0].resources).toContainEqual({kind:'assignment',ref:offer})
   expect(await readNotice(unrelated,`chat/conversations/${await conversation(unrelated)}/messages`)).toHaveLength(0)
  })
 it('migration031 restores current blocked tasks once and preserves all prior versions, events and account rows',async()=>{
  const s=await setup(),id=await s.create();await s.ok('tasks/'+id+'/start',{expectedVersion:1})
  s.db.exec(rewindCompanionMigrations+'DROP TABLE IF EXISTS agent_consultations; DELETE FROM schema_migrations WHERE version=43; DROP TABLE IF EXISTS assistant_greetings; DELETE FROM schema_migrations WHERE version=42; DROP TABLE IF EXISTS assistant_topic_curator_jobs; DROP TABLE IF EXISTS assistant_topic_revisions; DROP TABLE IF EXISTS assistant_topics; DELETE FROM schema_migrations WHERE version=41; DROP TABLE IF EXISTS assistant_project_events; DROP TABLE IF EXISTS assistant_project_commitments; DROP TABLE IF EXISTS assistant_projects; DELETE FROM schema_migrations WHERE version=40; DROP VIEW IF EXISTS assistant_memory_index; DROP TABLE IF EXISTS assistant_memory_compression_jobs; DROP TABLE IF EXISTS assistant_memory_revisions; DROP TABLE IF EXISTS assistant_memories; DELETE FROM schema_migrations WHERE version>=37; DROP TABLE IF EXISTS assistant_feedback; DROP TABLE IF EXISTS group_dialogue_preferences; DELETE FROM schema_migrations WHERE version=36; DROP TABLE IF EXISTS group_notices; DROP TABLE IF EXISTS group_governance_events; DROP TABLE IF EXISTS group_retired_agents; DELETE FROM schema_migrations WHERE version=35; DROP TABLE IF EXISTS personal_work_rule_revisions; DROP TABLE IF EXISTS personal_work_rules; DELETE FROM schema_migrations WHERE version=34; DROP TABLE IF EXISTS team_library_repositories; DELETE FROM schema_migrations WHERE version=33; DROP TABLE IF EXISTS library_index_entries; DELETE FROM schema_migrations WHERE version=32; DROP TABLE task_handoffs; DELETE FROM schema_migrations WHERE version=31')
  const old=JSON.parse(String(s.db.prepare('SELECT document FROM tasks WHERE id=?').get(id)!.document));old.version++;old.status='blocked';old.blocker={reason:'Synthetic old blocker',requestedMemberId:null,requestedAction:'Synthetic evidence',resumeStatus:'in_progress'}
  s.db.prepare("UPDATE tasks SET status='blocked',version=?,document=? WHERE id=?").run(old.version,JSON.stringify(old),id)
  s.db.prepare('INSERT INTO task_versions VALUES(?,?,?)').run(id,old.version,JSON.stringify(old))
  const accounts=s.db.prepare('SELECT * FROM auth_accounts ORDER BY member_id').all(),history=s.db.prepare('SELECT * FROM schema_migrations').all()
  migrate(s.db);const restored=await s.task(id);expect(restored).toMatchObject({status:'in_progress',version:old.version+1,blocker:null})
  const saved=String(s.db.prepare('SELECT document FROM task_versions WHERE task_id=? AND version=?').get(id,old.version)!.document)
  expect(JSON.parse(saved)).toEqual(old);expect(Task.safeParse(JSON.parse(saved)).success).toBe(true)
  const eventCount=s.db.prepare('SELECT count(*) n FROM task_events').get()!.n
  migrate(s.db);expect((await s.task(id)).version).toBe(restored.version);expect(s.db.prepare('SELECT count(*) n FROM task_events').get()!.n).toBe(eventCount)
  expect(s.db.prepare('SELECT * FROM auth_accounts ORDER BY member_id').all()).toEqual(accounts);expect(s.db.prepare('SELECT * FROM schema_migrations WHERE version<=30').all()).toEqual(history)
  expect(s.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
 })
})
