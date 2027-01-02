import {randomBytes, randomUUID} from 'node:crypto'
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, expect, it} from 'vitest'
import {routes, type ResponseFor, type RouteName} from '@research-agent-platform/contracts'
import {provisionTestAccounts} from '../src/auth.js'
import {readConfig} from '../src/config.js'
import {migrate, openDatabase, seed} from '../src/database.js'
import {createServer} from '../src/server.js'
import {taskHomeProjection} from '../src/task-workflow-compat.js'
import {personalTaskTime,quotedTaskTime} from '../src/personal-time.js'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

it('projects legacy task DTOs without changing unrelated chat data or file bytes', () => {
  const unrelated = {data: {message: {metadata: {completionMode: 'direct', homeExecution: 'queued'}}}}
  const bytes = new Uint8Array([0, 25, 255])
  expect(taskHomeProjection('sendChatMessage', unrelated, false)).toBe(unrelated)
  expect(taskHomeProjection('assistantWorkbenchChatSourceContent', bytes, false)).toBe(bytes)
  const task = {data: {task: {completionMode: 'direct', completionNote: '合成备注', allowedActions: ['start', 'complete']}}}
  expect(taskHomeProjection('task', task, true)).toBe(task)
  expect(taskHomeProjection('task', task, false)).toEqual({data: {task: {allowedActions: ['start']}}})
})

it('keeps the original vague expression and resolves only supported calendar intervals',()=>{
  const now=Date.parse('2026-12-29T14:00:00Z')
  expect(quotedTaskTime('下个月上旬梳理草稿')).toBe('下个月上旬')
  expect(quotedTaskTime('下周五具体核对')).toBeUndefined()
  expect(personalTaskTime('下周','Asia/Shanghai',now)).toEqual({text:'下周',range:{start:'2027-01-04',end:'2027-01-10'}})
  expect(personalTaskTime('下个月上旬','Asia/Shanghai',now)).toEqual({text:'下个月上旬',range:null})
  expect(personalTaskTime('明天下午','Asia/Shanghai',now)).toEqual({text:'明天下午',range:{start:'2026-12-30',end:'2026-12-30'}})
})

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'task-home-workflow-'))
  cleanup.push(() => rmSync(directory, {recursive: true, force: true}))
  const config = readConfig({NODE_ENV: 'test', DATABASE_PATH: join(directory,'db'), BLOB_ROOT: join(directory,'blobs'), APP_ORIGIN: 'http://127.0.0.1:4498'})
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db)
  seed(db, 'test')
  const password = randomBytes(24).toString('hex')
  const users = ['A','B','C'].map(letter => ({memberId: `member_${letter}`, username: `task_home_${letter.toLowerCase()}`, password}))
  await provisionTestAccounts(db, 'test', users)
  const app = createServer(config)
  cleanup.push(() => app.close())
  const credentials = await Promise.all(users.map(async ({username}) => {
    const login = await app.inject({method: 'POST', url: routes.login.path, headers: {origin: config.origin}, payload: {username, password}})
    expect(login.statusCode, login.body).toBe(200)
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    const session = await app.inject({url: routes.session.path, headers: {cookie}})
    return {cookie, 'x-csrf-token': session.json<ResponseFor<'session'>>().data.csrfToken}
  }))
  async function request<K extends RouteName>(name: K, options: {
    body?: Record<string, unknown>; id?: string; query?: string; actor?: number; key?: string; legacy?: boolean; execution?: boolean
  } = {}) {
    const route = routes[name]
    return app.inject({
      method: route.method, url: route.path.replace('{id}', options.id ?? 'missing').replace('{kind}', 'personal') + (options.query ?? ''),
      headers: {
        ...credentials[options.actor ?? 0], origin: config.origin, 'idempotency-key': options.key ?? randomUUID(),
        'x-acceptcat-personal-todo': 'todo-v1', 'x-acceptcat-personal-todo-editing': 'todo-v2',
        'x-acceptcat-task-files': 'files-v1', 'x-acceptcat-task-progress': 'progress-v1',
        'x-acceptcat-task-workflow': 'handoff-v1',
        ...(!options.legacy ? {'x-acceptcat-task-home': 'v1'} : {}),
        ...(options.execution ? {'x-acceptcat-task-execution': 'v1'} : {}),
      },
      ...(options.body ? {payload: options.body} : {}),
    })
  }
  async function read<K extends RouteName>(name: K, options?: Parameters<typeof request>[1]) {
    const response = await request(name, options)
    expect(response.statusCode, response.body).toBe(routes[name].status)
    return routes[name].response.parse(response.json()) as ResponseFor<K>
  }
  return {db, request, read}
}

it('creates exactly one task and binds the separately claimed first execution to the confirmed goal', async () => {
  const s=await setup()
  const execution=true, key=randomUUID(), requestId=randomUUID(), deviceId=randomUUID()
  const body={title:'首轮任务',workspace:{goal:'整理合成说明书',firstRequestId:requestId}}
  const {data:task}=await s.read('createPersonalTodo',{body,key,execution})
  const id=task.id
  expect(task).toMatchObject({firstExecution:{requestId,taskVersion:task.version},personalWorkspace:true})
  expect((await s.read('createPersonalTodo',{body,key,execution})).data.id).toBe(id)
  expect((await s.read('personalWorkTask',{id})).data).not.toHaveProperty('firstExecution')
  expect((await s.read('workExecution',{id,execution})).data.execution).toBeNull()
  expect(s.db.prepare('SELECT count(*) n FROM personal_work_tasks WHERE id=?').get(id)?.n).toBe(1)
  await s.read('workDevice',{body:{deviceId},execution})
  const scope={taskVersion:task.version,goal:body.workspace.goal,materials:[],writes:'task_workspace',tools:['工作目录读写'],fingerprint:'a'.repeat(64)}
  const claim={deviceId,requestId,expectedVersion:task.version,scope}
  expect((await s.request('claimWorkExecution',{execution,id,body:{...claim,scope:{...scope,goal:'不同的目标'}}})).statusCode).toBeGreaterThanOrEqual(400)
  expect((await s.read('workExecution',{id,execution})).data.execution).toBeNull()
  const {data:receipt}=await s.read('claimWorkExecution',{execution,id,body:claim,key:requestId})
  expect((await s.read('claimWorkExecution',{execution,id,body:claim,key:requestId})).data.id).toBe(receipt.id)
  expect(s.db.prepare('SELECT count(*) n FROM work_executions WHERE task_id=?').get(id)?.n).toBe(1)
  const {data:createdOnly}=await s.read('createPersonalTodo',{execution,body:{title:'仅创建',workspace:{goal:'等待人工准备'}}})
  expect(createdOnly).not.toHaveProperty('firstExecution')
  expect((await s.read('workExecution',{id:createdOnly.id,execution})).data.execution).toBeNull()
})

it('round-trips a private calendar range without inferring a deadline or reminder and keeps classification settings account-scoped', async () => {
  const s=await setup(),execution=true,day='2026-12-29'
  expect((await s.read('taskHomePreferences',{execution,query:`?day=${day}`})).data.classificationMode).toBe('automatic')
  const {data:todo}=await s.read('createPersonalTodo',{execution,body:{title:'测试范围',quadrant:'neither'}})
  const {data:edited}=await s.read('updatePersonalTodo',{execution,id:todo.id,body:{expectedVersion:todo.version,
    title:todo.title,dueDate:null,notes:'',timeExpression:'2027-01-11 至 2027-01-17'}})
  expect(edited.timeWindow).toEqual({text:'2027-01-11 至 2027-01-17',range:{start:'2027-01-11',end:'2027-01-17'}})
  expect(edited.dueDate).toBeNull()
  expect((await s.read('personalWorkTask',{id:todo.id})).data).not.toHaveProperty('timeWindow')
  expect(s.db.prepare('SELECT count(*) n FROM personal_followups').get()?.n).toBe(0)
  for(const mode of ['suggest','off','automatic']){
    const {data:settings}=await s.read('updateTaskHomePreferences',{execution,body:{day,action:'classification',mode}})
    expect(settings.classificationMode).toBe(mode)
    const card=(await s.read('personalPriorities',{execution})).data.find(priority=>priority.taskId===todo.id)
    expect(card).toMatchObject({origin:'manual',quadrant:'neither'})
    if(mode==='off'){
      expect(card?.stale).toBe(false)
      expect((await s.read('refreshPersonalPriorities',{execution,body:{}})).data).toEqual({status:'current',remaining:0})
    }
    expect((await s.read('taskHomePreferences',{execution,actor:1,query:`?day=${day}`})).data.classificationMode).toBe('automatic')
  }
})

it('shares only selected conversion snapshots with the accepted lead and rechecks progress versions', async () => {
  const s=await setup(),execution=true
  const {data:todo}=await s.read('createPersonalTodo',{execution,body:{title:'实验日志'}})
  const id=todo.id
  const {data:edited}=await s.read('updatePersonalTodo',{execution,id,body:{expectedVersion:todo.version,title:todo.title,dueDate:null,notes:'PRIVATE_NOTE',
    timeExpression:'有空时',planItems:[{id:'share_step',text:'共享步骤',completed:false,dueDate:null},{id:'private_step',text:'PRIVATE_STEP',completed:false,dueDate:null}],
    references:[{label:'共享链接',url:'https://example.test/public'},{label:'PRIVATE_LINK',url:'https://example.test/private'}]}})
  const {data:progress}=await s.read('createPersonalTodoProgress',{execution,id,body:{text:'共享进展'}})
  await s.read('createPersonalTodoProgress',{execution,id,body:{text:'PRIVATE_PROGRESS'}})
  const picked=progress.progressEntries?.[0]
  if(!picked)throw Error('Expected saved personal progress')
  const share={planIds:['share_step'],referenceIndices:[0],includeTimeWindow:true,progress:[{id:picked.id,version:picked.version}]}
  const body={kind:'team',expectedVersion:edited.version,labId:'lab_synthetic',leadId:'member_B',completionMode:'direct',goal:'交接合成记录',share}
  expect((await s.request('expandPersonalTodo',{execution,id,body:{...body,share:{...share,progress:[{...share.progress[0],version:picked.version+1}]}}})).statusCode).toBe(409)
  await s.read('expandPersonalTodo',{execution,id,body})
  expect((await s.request('personalCollaborationPlan',{execution,id,actor:1})).statusCode).toBe(403)
  const {data:summary}=await s.read('task',{id,actor:1})
  if(!('projection' in summary)||!summary.pendingInvitation)throw Error('Expected pending invitation')
  await s.read('invitationDecision',{id:summary.pendingInvitation.id,actor:1,body:{expectedVersion:summary.pendingInvitation.version,
    expectedTaskVersion:summary.version,decision:'accepted',comment:null}})
  const {data:shared}=await s.read('personalCollaborationPlan',{execution,id,actor:1})
  expect(shared).toMatchObject({steps:[{id:'share_step'}],references:[{label:'共享链接'}],progress:[{text:'共享进展'}],timeWindow:{text:'有空时',range:null}})
  expect(JSON.stringify(shared)).not.toContain('PRIVATE_')
  expect((await s.request('personalCollaborationPlan',{execution,id,actor:2})).statusCode).toBe(404)
})

it('stores date-specific plans and the default view for the current account without changing its task', {timeout: 20000}, async () => {
  const s = await setup()
  const day = '2026-12-29'
  const tomorrow = '2026-12-30'
  const {data: todo} = await s.read('createPersonalTodo', {body: {title: '整理合成笔记'}})
  const {data: edited} = await s.read('updatePersonalTodo', {
    id: todo.id, body: {expectedVersion: todo.version, title: todo.title, dueDate: '2027-01-03', notes: ''},
  })
  const task = `personal_task:${todo.id}`
  expect((await s.read('taskHomePreferences', {query: `?day=${day}`})).data).toEqual({day, defaultLayout: null, plans: []})
  await s.read('updateTaskHomePreferences', {body: {action: 'default', day, layout: 'matrix'}})
  await s.read('updateTaskHomePreferences', {body: {action: 'plan', day, task, planned: true}})
  expect((await s.read('taskHomePreferences', {query: `?day=${day}`})).data).toEqual({day, defaultLayout: 'matrix', plans: [task]})
  expect((await s.read('taskHomePreferences', {query: `?day=${tomorrow}`})).data).toEqual({day: tomorrow, defaultLayout: 'matrix', plans: []})
  expect((await s.read('taskHomePreferences', {query: `?day=${day}`, actor: 1})).data).toEqual({day, defaultLayout: null, plans: []})
  expect((await s.request('updateTaskHomePreferences', {actor: 1, body: {action: 'plan', day, task, planned: true}})).statusCode).toBe(404)
  await s.read('updateTaskHomePreferences', {body: {action: 'plan', day, task, planned: false}})
  const {data: loaded} = await s.read('personalWorkTask', {id: todo.id})
  expect(loaded).toMatchObject({id: todo.id, version: edited.version, dueDate: '2027-01-03', status: 'ready'})
  await s.read('cancelPersonalWorkTask', {id: todo.id, body: {expectedVersion: edited.version}})
  expect((await s.read('workbench', {query: '?category=completed&taskHome=v1'})).data)
    .toContainEqual(expect.objectContaining({taskId: todo.id, status: 'cancelled', category: 'completed'}))
  expect((await s.read('workbench', {query: '?category=completed', legacy: true})).data.some(card => card.taskId === todo.id)).toBe(false)
})

it('expands one task in place, keeps original history private, and only lets the accepted lead finish direct work', {timeout: 20000}, async () => {
  const s = await setup()
  const {data: todo} = await s.read('createPersonalTodo', {body: {title: '确认合成会议时间', quadrant: 'important_not_urgent'}})
  const id = todo.id
  const {data: edited} = await s.read('updatePersonalTodo', {
    id, body: {expectedVersion: todo.version, title: todo.title, dueDate: '2027-01-03', notes: 'PRIVATE_NOTE_SENTINEL'},
  })
  await s.read('createPersonalTodoProgress', {id, body: {text: 'PRIVATE_PROGRESS_SENTINEL'}})
  const {data: work} = await s.read('expandPersonalTodo', {
    id, body: {kind: 'personal', expectedVersion: edited.version, goal: 'PRIVATE_WORKSPACE_GOAL'},
  })
  expect(work).toMatchObject({id, personalWorkspace: true, dueDate: '2027-01-03', notes: 'PRIVATE_NOTE_SENTINEL'})
  expect(work.allowedActions).toContain('run')
  expect(work.allowedActions).toContain('complete')
  const {data: privateCollection} = await s.read('createResearchCollection', {
    body: {name: 'PRIVATE_COLLECTION_SENTINEL', scope: 'task_scoped', taskIds: [id]},
  })
  const {data: privateFile} = await s.read('importResearchFile', {
    id: privateCollection.id,
    body: {expectedCollectionVersion: privateCollection.version, filename: 'private.txt', mediaType: 'text/plain', contentBase64: Buffer.from('PRIVATE_FILE_SENTINEL').toString('base64')},
  })
  const team = {kind: 'team', expectedVersion: work.version, labId: 'lab_synthetic', leadId: 'member_B', completionMode: 'direct', goal: '同步公开会议方案'}
  expect((await s.request('expandPersonalTodo', {id, body: team, actor: 1})).statusCode).toBe(404)
  const key = randomUUID()
  const {data: expanded} = await s.read('expandPersonalTodo', {id, body: team, key})
  expect(expanded).toMatchObject({id, expandedTeamTaskId: id, allowedActions: []})
  expect(expanded.progressEntries).toContainEqual(expect.objectContaining({text: 'PRIVATE_PROGRESS_SENTINEL'}))
  expect((await s.read('expandPersonalTodo', {id, body: team, key})).data.id).toBe(id)
  const workbench = (await s.read('workbench', {query: '?taskHome=v1'})).data.filter(card => card.taskId === id)
  expect(workbench).toHaveLength(1)
  expect(workbench[0]).toMatchObject({source: 'research_task', hasPrivateHistory: true})
  expect((await s.request('personalWorkTask', {id, actor: 1})).statusCode).toBe(404)

  const {data: summary} = await s.read('task', {id, actor: 1})
  if (!('projection' in summary) || !summary.pendingInvitation) throw Error('Expected the existing invitation projection')
  expect(summary.version).toBe(expanded.version)
  expect(summary.allowedActions).toEqual(['decide'])
  expect(JSON.stringify(summary)).not.toContain('PRIVATE_')
  expect((await s.request('completeTeamTask', {id, actor: 1, body: {expectedVersion: summary.version}})).statusCode).toBe(403)
  await s.read('invitationDecision', {
    id: summary.pendingInvitation.id, actor: 1,
    body: {expectedVersion: summary.pendingInvitation.version, expectedTaskVersion: summary.version, decision: 'accepted', comment: null},
  })
  const {data: detail} = await s.read('task', {id, actor: 1})
  if (!('task' in detail)) throw Error('Expected the accepted lead to see the authorized task')
  expect(detail.task).toMatchObject({id, completionMode: 'direct', status: 'ready'})
  expect(detail.progressEntries).toEqual([])
  expect(JSON.stringify(detail)).not.toContain('PRIVATE_')
  expect((await s.request('researchFiles', {id: privateCollection.id, actor: 1})).statusCode).toBe(404)
  expect((await s.request('researchFile', {id: privateFile.id, actor: 1})).statusCode).toBe(404)
  expect((await s.read('researchFile', {id: privateFile.id})).data.file.id).toBe(privateFile.id)
  const {data: teamCollection} = await s.read('createResearchCollection', {
    actor: 1, body: {name: '团队合成材料', scope: 'task_scoped', taskIds: [id]},
  })
  expect((await s.request('researchFiles', {id: teamCollection.id})).statusCode).toBe(200)
  expect(detail.task.allowedActions).toContain('complete')
  expect((await s.request('completeTeamTask', {id, body: {expectedVersion: detail.task.version}})).statusCode).toBe(403)
  const {data: started} = await s.read('start', {id, actor: 1, body: {expectedVersion: detail.task.version}})
  expect((await s.request('submit', {
    id, actor: 1, body: {expectedVersion: started.version, summary: '无正式版本', artifactRefs: [], sources: []},
  })).statusCode).toBe(409)
  const completionKey = randomUUID()
  const completion = {expectedVersion: started.version, note: '初步阴性结果：两组均未达到 5% 的改善阈值，依据本轮合成对照记录。'}
  const {data: completed} = await s.read('completeTeamTask', {id, actor: 1, body: completion, key: completionKey})
  expect(completed).toMatchObject({id, status: 'completed', completionNote: completion.note})
  expect((await s.read('completeTeamTask', {id, actor: 1, body: completion, key: completionKey})).data.version).toBe(completed.version)
  expect(s.db.prepare('SELECT count(*) n FROM deliverables WHERE task_id=?').get(id)!.n).toBe(0)
  const {data: events} = await s.read('events', {id, actor: 1})
  expect(events).toContainEqual(expect.objectContaining({kind: 'completed', summary: completion.note}))
  const {data: legacy} = await s.read('task', {id, actor: 1, legacy: true})
  if (!('task' in legacy)) throw Error('Expected the old task projection')
  expect(legacy.task.completionMode).toBeUndefined()
  expect(legacy.task.completionNote).toBeUndefined()
  // A live team revocation must win even when the same ID is still readable
  // through the former personal record.
  s.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id='member_A'").run(id)
  expect((await s.request('researchFiles', {id: teamCollection.id})).statusCode).toBe(404)
  expect((await s.request('createResearchCollection', {
    body: {name: '私有记录不能授权新团队集合', scope: 'task_scoped', taskIds: [id]},
  })).statusCode).toBe(404)
  expect((await s.request('researchFile', {id: privateFile.id})).statusCode).toBe(200)
})

it('preserves exact-version formal review and rejects a direct task as a required formal upstream', {timeout: 20000}, async () => {
  const s = await setup()
  const {data: first} = await s.read('createPersonalTodo', {body: {title: '轻量上游'}})
  await s.read('expandPersonalTodo', {
    id: first.id, body: {kind: 'team', labId: 'lab_synthetic', expectedVersion: first.version, goal: '直接确认约定', completionMode: 'direct'},
  })
  const {data: next} = await s.read('createPersonalTodo', {body: {title: '需审阅下游'}})
  const formal = {
    kind: 'team', labId: 'lab_synthetic', expectedVersion: next.version, goal: '完成指定成果',
    completionMode: 'formal', deliverable: '一个文件', acceptanceCriteria: '含两项字段',
  }
  expect((await s.request('expandPersonalTodo', {
    id: next.id, body: {...formal, dependencies: [{taskId: first.id, kind: 'accepted_deliverable', requiredRevision: null}]},
  })).statusCode).toBe(400)
  expect((await s.read('personalWorkTask', {id: next.id})).data.version).toBe(next.version)
  expect(s.db.prepare('SELECT count(*) n FROM tasks WHERE id=?').get(next.id)!.n).toBe(0)
  const {data: promoted} = await s.read('expandPersonalTodo', {id: next.id, body: formal})
  expect((await s.request('completeTeamTask', {id: next.id, body: {expectedVersion: promoted.version}})).statusCode).toBe(409)
  const {data: started} = await s.read('start', {id: next.id, body: {expectedVersion: promoted.version}})
  const {data: delivery} = await s.read('submit', {
    id: next.id, body: {expectedVersion: started.version, summary: '第一版记录', artifactRefs: [], sources: []},
  })
  const review = {expectedVersion: delivery.version, expectedTaskVersion: started.version + 1, revision: delivery.revision, decision: 'accepted', comment: '两项字段齐全'}
  expect((await s.request('review', {id: delivery.id, body: {...review, revision: delivery.revision + 1}})).statusCode).toBe(409)
  expect((await s.read('review', {id: delivery.id, body: review})).data.review?.decision).toBe('accepted')
})
