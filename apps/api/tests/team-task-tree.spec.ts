import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { routes, type RequestFor, type ResponseFor, type RouteName } from '@research-agent-platform/contracts'
import { provisionTestAccounts } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import { createServer } from '../src/server.js'
import type { ModelCall } from '../src/execution-worker.js'
import { authorizedLearnedCandidates, readLearnedSkills } from '../src/learned-skill-context.js'

const lab = { id: 'lab_synthetic' }
const actors = ['A', 'B', 'C'] as const
type Actor = typeof actors[number]
const credentials = actors.map(actor => ({
  memberId: `member_${actor}`, username: `synthetic_${actor.toLowerCase()}`, password: randomUUID(),
}))
const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
const cleanups: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type CallOptions = {
  actor?: Actor
  params?: Record<string, string>
  body?: unknown
  query?: Record<string, string | number>
  key?: string
  progress?: boolean
}

async function setup(teamTreeModel?: ModelCall, projectInsightModel?: ModelCall, learnedGuidanceModel?: ModelCall) {
  const directory = mkdtempSync(join(tmpdir(), 'team-task-tree-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const master = join(directory, 'synthetic.key')
  writeFileSync(master, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({
    NODE_ENV: 'test', DATABASE_PATH: join(directory, 'db.sqlite'),
    BLOB_ROOT: join(directory, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4498',
    ...((teamTreeModel || projectInsightModel || learnedGuidanceModel) && { B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: master }),
  })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanups.push(() => db.close())
  migrate(db)
  seed(db, 'test')
  await provisionTestAccounts(db, 'test', credentials)
  const clients = new Map<Actor, { cookie: string; csrf: string }>()
  let app = createServer(config, {teamTreeModel, projectInsightModel, learnedGuidanceModel})
  cleanups.push(() => app.close())
  const restart = async () => {
    await app.close()
    app = createServer(config, {teamTreeModel, projectInsightModel, learnedGuidanceModel})
  }
  async function call<K extends RouteName>(name: K, options: CallOptions = {}) {
    const route = routes[name]
    const client = clients.get(options.actor ?? 'A')
    const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) => options.params?.[key] ?? '')
    const query = new URLSearchParams(Object.entries(options.query ?? {}).map(([key, value]) => [key, String(value)]))
    const response = await app.inject({
      method: route.method, url: query.size ? `${path}?${query}` : path,
      headers: {
        origin: config.origin, 'idempotency-key': options.key ?? randomUUID(),
        ...(client && { cookie: client.cookie, 'x-csrf-token': client.csrf }),
        ...(options.progress && { 'x-acceptcat-task-progress': 'progress-v1' }),
        ...(route.method !== 'GET' && { 'content-type': 'application/json' }),
      },
      ...(route.method !== 'GET' && { payload: JSON.stringify(options.body ?? {}) }),
    })
    const value = response.statusCode < 300 ? route.response.parse(response.json()) : route.errors.parse(response.json())
    return {
      status: response.statusCode,
      headers: response.headers,
      value: value as ResponseFor<K> & { error?: { code: string } },
      cookie: response.cookies[0] ? `${response.cookies[0].name}=${response.cookies[0].value}` : '',
    }
  }
  async function ok<K extends RouteName>(name: K, options?: CallOptions) {
    const result = await call(name, options)
    expect(result.status, JSON.stringify(result.value)).toBe(routes[name].status)
    return result.value
  }
  for (const [index, actor] of actors.entries()) {
    const { username, password } = credentials[index]!
    const login = await call('login', { actor, body: { username, password } })
    expect(login.status).toBe(200)
    clients.set(actor, { cookie: login.cookie, csrf: '' })
    const { data } = await ok('session', { actor })
    clients.get(actor)!.csrf = data.csrfToken
  }
  const create = async (kind: RequestFor<'createTeamTaskNode'>['body']['kind'], title: string, parentId: string | null, actor?: Actor) =>
    (await ok('createTeamTaskNode', { actor, params: lab, body: { kind, title, parentId } })).data
  const tree = (actor?: Actor) => ok('teamTaskTree', { actor, params: lab, query: { limit: 100 } })
  const edit = async (nodeId: string, body: RequestFor<'editTeamTaskNode'>['body'], actor?: Actor) =>
    (await ok('editTeamTaskNode', { actor, params: { ...lab, nodeId }, body })).data
  return { call, ok, create, edit, tree, db, restart }
}

const insightModelResult = (value: unknown) => ({
  text: JSON.stringify(value), failure: null, inputTokens: 100, outputTokens: 50, elapsedMs: 10,
})
const syntheticPersonalModel = { name: '合成分析模型', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-analysis-only' }

async function activateSelfTask(s: Awaited<ReturnType<typeof setup>>, projectId: string, title: string) {
  const node = await s.create('task',title,projectId)
  const params = { ...lab,nodeId:node.id }
  const draft = await s.edit(node.id, { expectedVersion:node.version,
    draft:{ memberId:'member_A',deliverable:'核对记录',acceptanceCriteria:'说明样本和证据' } })
  const { data } = await s.ok('activateTeamTaskNode', { params,body:{ expectedVersion:draft.version } })
  return data.taskId!
}

async function acceptedOutcome(s: Awaited<ReturnType<typeof setup>>, id: string) {
  const params = { id }
  const taskVersion = async () => {
    const { data } = await s.ok('task',{ params })
    if (!('task' in data)) throw new Error('Expected full task')
    return data.task.version
  }
  const start = await s.ok('start',{ params,body:{ expectedVersion:await taskVersion() } })
  const { data:delivery } = await s.ok('submit', { params,body:{
    expectedVersion:start.data.version,summary:'保留对照样本和实测结论',artifactRefs:[],sources:[],
  } })
  const { data:accepted } = await s.ok('review', { params:{ id:delivery.id },body:{
    expectedVersion:delivery.version,expectedTaskVersion:await taskVersion(),revision:delivery.revision,
    decision:'accepted',comment:'已核对记录',
  } })
  const { data:archive } = await s.ok('archiveTaskOutcome',{ params:{ kind:'research',id },body:{
    expectedTaskVersion:await taskVersion(),source:{ id:accepted.id,version:accepted.version },scope:'task_scoped',confirm:true,
  } })
  return { accepted,archive }
}

it('keeps one source task, deduplicates project progress and leaves the accepted version intact when references change', async () => {
  const s = await setup()
  const direction = await s.create('direction','成像',null)
  const first = await s.create('project','合成论文',direction.id)
  const other = await s.create('project','合成专利',null)
  const unrelated = await s.create('project','缺少进展的项目',null)
  const id = await activateSelfTask(s,first.id,'显微测量验证')
  const params = { id }
  const attach = { params,body:{ kind:'project',targetId:other.id,linked:true },key:randomUUID() }
  await s.ok('changeTaskResearchReference',attach)
  await s.ok('changeTaskResearchReference',attach)
  await s.ok('changeTaskResearchReference',{ ...attach,key:randomUUID() })
  expect((await s.ok('taskResearchReferences',{ params })).data).toMatchObject({
    primaryProject:{ id:first.id },projects:expect.arrayContaining([{ id:other.id,title:other.title,linked:true,canChange:true }]),
  })
  const before = await s.tree()
  expect(before.data.filter(node => node.taskId === id)).toHaveLength(1)
  expect((await s.ok('labProjectTaskReferences',{ params:lab,query:{ snapshot:before.snapshot.token } })).data.references)
    .toEqual([{ taskId:id,projectId:other.id }])
  expect((await s.ok('labProjectTaskReferences',{ actor:'B',params:lab,query:{ snapshot:(await s.tree('B')).snapshot.token } })).data.references)
    .toEqual([])

  const { accepted,archive } = await acceptedOutcome(s,id)
  const reuse = { params,body:{ kind:'outcome',targetId:archive.id,linked:true },key:randomUUID() }
  await s.ok('changeTaskResearchReference',reuse)
  const changes = (await s.ok('teamProjectChanges',{ params:lab })).data
  expect(changes.since).toBeNull()
  expect(changes.projects).toEqual(expect.arrayContaining([
    { id:first.id,title:first.title,progress:'recorded' },
    { id:other.id,title:other.title,progress:'recorded' },
    { id:unrelated.id,title:unrelated.title,progress:'unknown' },
  ]))
  expect(changes.changes.filter(item => item.kind === 'accepted_outcome')).toMatchObject([{
    taskId:id,projectIds:expect.arrayContaining([first.id,other.id]),
    source:{ id:accepted.id,revision:accepted.revision,version:accepted.version },
  }])
  await s.ok('markTeamProjectChangesViewed', { params:lab,body:{ snapshot:changes.snapshot } })
  const later = (await s.ok('teamProjectChanges',{ params:lab })).data
  expect(later.since).toBe(changes.checkedAt)
  expect(later.changes).toEqual([])
  expect((await s.ok('teamProjectChanges',{ actor:'B',params:lab })).data.since).toBeNull()

  await s.ok('changeTaskResearchReference',{ params,body:{ ...attach.body,linked:false } })
  expect((await s.ok('taskResearchReferences',{ params })).data.outcomes).toEqual([
    { id:archive.id,title:'显微测量验证',revision:accepted.revision,linked:true,canChange:true },
  ])
  expect((await s.ok('teamProjectChanges',{ params:lab,query:{ projectId:other.id } })).data.changes).toEqual([])
  expect((await s.ok('teamProjectChanges',{ params:lab,query:{ projectId:first.id } })).data.changes)
    .toEqual(expect.arrayContaining([expect.objectContaining({ kind:'accepted_outcome',taskId:id })]))
  await s.ok('withdrawArchivedOutcome',{ params:{ id:archive.id } })
  expect((await s.ok('taskResearchReferences',{ params })).data.outcomes).toEqual([])
  expect((await s.call('changeTaskResearchReference',reuse)).status).toBe(404)
  expect(s.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBe(1)
  expect(s.db.prepare('SELECT version FROM deliverables WHERE id=?').get(accepted.id)?.version).toBe(accepted.version)
})

it('keeps progress private while a legacy handoff gives the former lead full task access', async () => {
  const s = await setup()
  const project = await s.create('project', '项目交接', null)
  const node = await s.create('task', '待交接的研究任务', project.id)
  const draft = await s.edit(node.id, { expectedVersion: node.version, draft: {
    memberId: 'member_B', deliverable: '对照记录', acceptanceCriteria: '核对实验条件',
  } })
  const { data: activated } = await s.ok('activateTeamTaskNode', {
    params: { ...lab, nodeId: node.id }, body: { expectedVersion: draft.version },
  })
  const params = { id: activated.taskId! }
  const pending = (await s.ok('task', { actor: 'B', params })).data
  if (!('projection' in pending) || !pending.pendingInvitation) throw new Error('Expected an invitation')
  await s.ok('invitationDecision', { actor: 'B', params: { id: pending.pendingInvitation.id }, body: {
    expectedVersion: pending.pendingInvitation.version, expectedTaskVersion: pending.version, decision: 'accepted', comment: null,
  } })
  const current = (await s.ok('task', { actor: 'B', params })).data
  if (!('task' in current)) throw new Error('Expected full task access')
  await s.ok('withdraw', { actor: 'B', params, body: {
    expectedVersion: current.task.version, transferToMemberId: 'member_C', remainingScope: '交接实验条件', reason: '合成交接',
  } })
  const requested = (await s.ok('task', { params })).data
  if (!('task' in requested)) throw new Error('Expected a replacement proposal')
  const proposal = requested.changes?.find(change => change.status === 'pending')
  if (!proposal) throw new Error('Expected a pending replacement proposal')
  await s.ok('decideChange', { params: { id: proposal.id }, body: { expectedVersion: proposal.version, decision: 'accepted' } })

  // Older handoffs relinquished the lead immediately but retained full task access while the offer was pending.
  s.db.prepare(`UPDATE assignments SET status='withdrawn',
    document=json_set(document,'$.status','withdrawn','$.transferToMemberId','member_C') WHERE id=?`)
    .run(pending.pendingInvitation.id)
  s.db.prepare(`UPDATE tasks SET lead_id=NULL,status='awaiting_acceptance',
    document=json_set(document,'$.leadId',NULL,'$.status','awaiting_acceptance') WHERE id=?`).run(params.id)

  const progress = '仅当前参与人可读的合成进展'
  await s.ok('createTeamTaskProgress', { params, body: { text: progress } })
  const formerLead = (await s.ok('task', { actor: 'B', params, progress: true })).data
  expect(formerLead).toHaveProperty('task.leadId', null)
  expect(formerLead).not.toHaveProperty('progressEntries')
  const query = { projectId: project.id }
  const hidden = (await s.ok('teamProjectChanges', { actor: 'B', params: lab, query })).data
  expect(hidden.changes).toEqual([])
  expect(hidden.projects).toMatchObject([{ id: project.id, progress: 'unknown' }])
  const visible = (await s.ok('teamProjectChanges', { params: lab, query })).data
  expect(visible.changes).toMatchObject([{ detail: progress, source: { kind: 'progress_entry' } }])
  expect(visible.projects).toMatchObject([{ id: project.id, progress: 'recorded' }])
})

it('scopes project group links and group-derived evidence to the current group membership', async () => {
  const s = await setup()
  const projects = [await s.create('project','项目一',null),await s.create('project','项目二',null)]
  const contacts = (await s.ok('chatContacts')).data
  const createGroup = async (name: string, member: 'B'|'C') => {
    const contact = contacts.find(item => item.identity.kind === 'human' && item.identity.memberId === `member_${member}`)!
    return (await s.ok('imCreateGroup',{ body:{ title:name,contactIds:[contact.id],labId:lab.id,
      plan:null,sharedContext:{ selectedText:null,artifactRefs:[] } } })).data
  }
  const first = await createGroup('论文小群','B')
  const second = await createGroup('课题组群','C')
  const project = { ...lab,projectId:projects[0]!.id }
  for (const group of [first,second])
    await s.ok('changeProjectGroupReference',{ params:project,body:{ targetId:group.id,linked:true } })
  await s.ok('changeProjectGroupReference',{ params:{ ...lab,projectId:projects[1]!.id },body:{ targetId:first.id,linked:true } })
  expect((await s.ok('groupProjectReferences',{ params:{ id:first.id } })).data).toHaveLength(2)
  expect((await s.ok('projectGroupReferences',{ actor:'C',params:project })).data)
    .toEqual([{ id:second.id,title:second.title,linked:true,canChange:false }])
  expect((await s.call('groupProjectReferences',{ actor:'C',params:{ id:first.id } })).status).toBe(404)
  expect((await s.call('changeProjectGroupReference',{ actor:'B',params:project,body:{ targetId:first.id,linked:false } })).status).toBe(403)

  const taskId = await activateSelfTask(s,projects[0]!.id,'仅源群可用的合成结论')
  const taskParams = { id:taskId }
  for (const group of [first,second]) {
    const current = (await s.ok('chatConversation',{ params:{ id:group.id } })).data
    await s.ok('changeTaskCommunication',{ params:taskParams,body:{
      action:'link',groupId:group.id,expectedVersion:current.version,
    } })
  }
  expect((await s.ok('taskCommunication',{ params:taskParams })).data.groups.filter(group => group.linked)).toHaveLength(2)
  expect((await s.call('taskCommunication',{ actor:'C',params:taskParams })).status).toBe(404)
  const planId = String(s.db.prepare('SELECT plan_id FROM tasks WHERE id=?').get(taskId)!.plan_id)
  const message = (await s.ok('sendChatMessage',{ params:{ id:first.id },body:{ intent:'chat',text:'合成讨论原文' } })).data.message
  const shared = (await s.ok('changeGroupSharing',{ params:{ id:first.id },body:{
    action:'publish',kind:'decision',text:'合成决定',sourceMessageIds:[message.id],
  } })).data
  s.db.prepare('INSERT INTO group_shared_plan_sources(plan_id,entry_id,entry_version) VALUES (?,?,1)').run(planId,shared.id)
  const source = (await s.ok('task', { params: taskParams })).data
  if (!('task' in source)) throw new Error('Expected full task access')
  const { data: offers } = await s.ok('dispatchTeamAssignments', { params: lab, body: { tasks: [{
    taskId, expectedVersion: source.task.version,
    invitations: [{ memberId: 'member_B', role: 'collaborator', scope: '核对群讨论进展', schedule }],
  }] } })
  const invite = (await s.ok('task', { actor: 'B', params: taskParams })).data
  if (!('projection' in invite)) throw new Error('Expected an invitation')
  await s.ok('invitationDecision', { actor: 'B', params: { id: offers.assignments[0]!.id }, body: {
    expectedVersion: offers.assignments[0]!.version, expectedTaskVersion: invite.version, decision: 'accepted', comment: null,
  } })
  const reference = { params:taskParams,body:{ kind:'project',targetId:projects[1]!.id,linked:true } }
  await s.ok('changeTaskResearchReference',reference)
  await s.ok('createTeamTaskProgress',{ params:taskParams,body:{ text:'源群任务的自有进展' } })
  const before = (await s.ok('teamProjectChanges',{ actor:'B',params:lab })).data.changes
  expect(before.find(item => item.taskId === taskId)?.detail).toBe('源群任务的自有进展')
  const live = (await s.ok('chatConversation',{ actor:'B',params:{ id:first.id } })).data
  await s.ok('leaveChatGroup',{ actor:'B',params:{ id:first.id },body:{ expectedVersion:live.version } })
  expect((await s.call('taskResearchReferences',{ actor:'B',params:taskParams })).status).toBe(404)
  expect((await s.ok('teamProjectChanges',{ actor:'B',params:lab })).data.changes).toEqual([])
  expect((await s.ok('labProjectTaskReferences',{ actor:'B',params:lab,query:{ snapshot:(await s.tree('B')).snapshot.token } })).data.references).toEqual([])
  expect((await s.ok('projectGroupReferences',{ actor:'B',params:project })).data).toEqual([])
  expect((await s.ok('groupProjectReferences',{ params:{ id:second.id } })).data).toEqual([{ id:projects[0]!.id,title:projects[0]!.title }])
})

it('reports a confirmed deadline and an explicit research pause and open question after the previous view',async () => {
  const s = await setup()
  const project = await s.create('project','待决定项目',null)
  const node = await s.create('task','选择对照条件',project.id)
  const at = new Date(Date.now() + 86_400_000).toISOString()
  const draft = await s.edit(node.id,{ expectedVersion:1,draft:{ memberId:'member_A',
    deliverable:'对照结果',acceptanceCriteria:'记录条件',deadline:{ kind:'instant',at },
  } })
  const { data:taskNode } = await s.ok('activateTeamTaskNode',{ params:{ ...lab,nodeId:node.id },body:{ expectedVersion:draft.version } })
  const params = { id:taskNode.taskId! }
  const query = { projectId:project.id }
  const previous = (await s.ok('teamProjectChanges',{ params:lab,query })).data
  expect(previous.projects[0]?.progress).toBe('unknown')
  expect(previous.changes).toMatchObject([{ kind:'deadline',deadline:{ kind:'instant',at } }])
  await s.ok('markTeamProjectChangesViewed',{ params:lab,query,body:{ snapshot:previous.snapshot } })
  const notes = (await s.ok('saveTeamTaskResearch',{ params,body:{
    expectedVersion:0,question:'比较两个合成条件',conditions:'单次测量',findingKind:null,finding:'',
    decisions:'',openQuestions:'需决定是否增加独立对照',nextStep:'复核条件',materials:[],
  } })).data
  const task = (await s.ok('task',{ params })).data
  if (!('task' in task)) throw new Error('Expected full task access')
  const pause = (await s.ok('setTeamTaskResearchPause',{ params,body:{
    action:'pause',reason:'等待对照条件确认',expectedVersion:notes.version,expectedTaskVersion:task.task.version,
  } })).data
  const current = (await s.ok('teamProjectChanges',{ params:lab,query })).data
  expect(current.since).toBe(previous.checkedAt)
  expect(current.changes).toMatchObject([
    { kind:'dependency',detail:'已暂停研究：等待对照条件确认',source:{ kind:'research_record',id:params.id,version:pause.version } },
    { kind:'decision',detail:'需决定是否增加独立对照',source:{ kind:'research_record',id:params.id,version:pause.version } },
    { kind:'deadline',deadline:{ kind:'instant',at } },
  ])
})

it('analyzes a selected project from current visible facts and rejects unissued citation keys without changing work', async () => {
  const model = vi.fn<ModelCall>().mockResolvedValueOnce(insightModelResult({
    risks: [{ text: '检查已确认的计划日期', refs: ['t1'] }], suggestions: [{ text: '先考虑可以准备的部分', refs: ['t1'] }],
  })).mockResolvedValueOnce(insightModelResult({ risks: [{ text: '看不到的材料', refs: ['t99'] }], suggestions: [] }))
  const s = await setup(undefined, model)
  await s.ok('createPersonalModel', { body: syntheticPersonalModel })
  const root = await s.create('project', '材料核对', null)
  const leaf = await s.create('task', '可见任务', root.id)
  const hidden = await s.create('task', '不可见正式任务隐藏标识', root.id, 'C')
  const activate = async (nodeId: string, actor?: Actor) => {
    const draft = await s.edit(nodeId, { expectedVersion: 1,
      draft: { deliverable: '合成提交', acceptanceCriteria: '列明校验范围', memberId: `member_${actor ?? 'A'}` } }, actor)
    return (await s.ok('activateTeamTaskNode', { actor, params: { ...lab, nodeId }, body: { expectedVersion: draft.version } })).data
  }
  const active = await activate(leaf.id)
  await activate(hidden.id, 'C')
  const before = s.db.prepare('SELECT id,status,version,document FROM tasks ORDER BY id').all()
  const call = { params: { ...lab, projectId: root.id } }
  const analysis = (await s.ok('analyzeTeamProject', call)).data
  expect(analysis.state).toBe('ready')
  expect(analysis.evidence).toMatchObject([{ ref: 't1', title: '可见任务', taskId: active.taskId }])
  expect(model.mock.calls[0]?.[0].prompt).not.toContain('不可见正式任务隐藏标识')
  expect(analysis.suggestions[0]?.refs).toEqual(['t1'])
  expect((await s.ok('analyzeTeamProject', call)).data).toMatchObject({ state: 'invalid_model_response', risks: [], suggestions: [] })
  expect(s.db.prepare('SELECT id,status,version,document FROM tasks ORDER BY id').all()).toEqual(before)
  expect((await s.ok('analyzeTeamProject', { ...call, actor: 'B' })).data).toMatchObject({ state: 'no_evidence' })
})

it('uses current dependency facts to identify a waiting downstream task and the upstream owner', async () => {
  const s = await setup()
  const root = await s.create('project', '对照研究', null)
  const placement = await s.create('direction', '测量分组', root.id)
  const plan = (await s.ok('createPlan', { body: {
    labId: lab.id, goal: '对照顺序', unresolvedQuestions: [],
    proposedItems: [
      { id: 'control', title: '准备样本', dependencies: [] },
      { id: 'compare', title: '比较图表', dependencies: ['control'] },
    ].map(item => ({ ...item, goal: item.title, deliverable: '合成数据表', acceptanceCriteria: '保留来源',
      allocation: { kind: 'self' }, schedule, inputArtifactIds: [], budget: null })),
  } })).data
  const confirmed = (await s.ok('confirmPlan', { params: { id: plan.id }, body: { expectedVersion: plan.version } })).data
  for (const taskId of confirmed.taskIds) await s.ok('placeTeamTask', { params: lab, body: { taskId, parentId: placement.id } })
  const { data } = await s.ok('analyzeTeamProject', { params: { ...lab, projectId: root.id } })
  expect(data.state).toBe('model_unavailable')
  expect(data.evidence.find(item => item.sourceKind === 'dependency')).toMatchObject({
    title: '准备样本', taskId: confirmed.taskIds[0], detail: expect.stringContaining('「准备样本」→「比较图表」'),
  })
  expect(data.evidence.find(item => item.sourceKind === 'dependency')?.detail).toContain('所需成果未满足')
  expect(data.evidence.find(item => item.sourceKind === 'dependency')?.detail).toContain('上游负责人')
})

it('assists only the designated reviewer for the bound revision, reads exact text and keeps human approval separate', async () => {
  const model = vi.fn<ModelCall>(async () => insightModelResult({ checks: [
    { status: 'supported', text: '说明和文本附件都声明了对照样本。', refs: ['e1', 'e4'] },
  ] }))
  const s = await setup(undefined, model)
  await s.ok('createPersonalModel', { body: syntheticPersonalModel })
  const root = await s.create('project', '合成验收', null)
  const leaf = await s.create('task', '核对对照样本', root.id)
  const draft = await s.edit(leaf.id, { expectedVersion: 1,
    draft: { deliverable: '对照样本记录', acceptanceCriteria: '列明对照样本', memberId: 'member_A' } })
  const active = (await s.ok('activateTeamTaskNode', { params: { ...lab, nodeId: leaf.id }, body: { expectedVersion: draft.version } })).data
  const params = { id: active.taskId! }
  const taskVersion = async () => {
    const task = (await s.ok('task', { params })).data
    return 'task' in task ? task.task.version : task.version
  }
  await s.ok('start', { params, body: { expectedVersion: await taskVersion() } })
  const artifact = (await s.ok('upload', { body: { taskId: params.id, expectedVersion: await taskVersion(),
    filename: '对照样本.txt', mediaType: 'text/plain', contentBase64: Buffer.from('合成对照样本 XZ-42').toString('base64') } })).data
  const delivery = (await s.ok('submit', { params, body: { expectedVersion: await taskVersion(), summary: '已记录对照样本',
    artifactRefs: [artifact.id], sources: [{ kind: 'url', locator: 'https://example.com/synthetic-source', label: '外部描述' }] } })).data
  const deliveryParams = { id: delivery.id }
  const binding = { deliveryVersion: delivery.version, taskVersion: await taskVersion(), revision: delivery.revision }
  expect((await s.call('assistTeamReview', { params: deliveryParams, body: { ...binding, reviewSessionId: randomUUID() } })).status).toBe(403)
  const review = (await s.ok('beginTeamReview', { params: deliveryParams,
    body: { expectedVersion: binding.deliveryVersion, expectedTaskVersion: binding.taskVersion, revision: binding.revision } })).data
  const body = { ...binding, taskVersion: await taskVersion(), reviewSessionId: review.id }
  const { data } = await s.ok('assistTeamReview', { params: deliveryParams, body })
  expect(data).toMatchObject({ state: 'ready', revision: 1, checks: [{ status: 'supported', refs: ['e1', 'e4'] }] })
  expect(data.gaps).toContain('外部引用的原文及其结论需要人工核对。')
  expect(model.mock.calls[0]?.[0].prompt).toContain('合成对照样本 XZ-42')
  expect(model.mock.calls[0]?.[0].prompt).not.toContain('https://example.com')
  expect((await s.call('assistTeamReview', { actor: 'B', params: deliveryParams, body })).status).toBe(404)
  expect((await s.call('assistTeamReview', { params: deliveryParams, body: { ...body, revision: body.revision + 1 } })).status).toBe(409)
  expect(s.db.prepare('SELECT count(*) n FROM reviews').get()?.n).toBe(0)
  expect(await taskVersion()).toBe(body.taskVersion)

  let modelOpened!: () => void
  let release!: () => void
  const called = new Promise<void>(resolve => { modelOpened = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  model.mockImplementationOnce(async () => {
    modelOpened()
    await blocked
    return insightModelResult({ checks: [{ status: 'supported', text: '给出迟到的结论', refs: ['e1', 'e4'] }] })
  })
  const reading = s.call('assistTeamReview', { params: deliveryParams, body })
  await called
  try {
    await s.ok('revokeArtifact', { params: { id: artifact.id }, body: { expectedVersion: artifact.version, reason: '撤回授权' } })
  } finally { release() }
  const late = await reading
  expect(late.status).toBe(409)
  expect(JSON.stringify(late.value)).not.toContain('给出迟到的结论')
})

it('persists owner-only exploration findings on the same cancelled task, pages the public directory, and preserves replay', async () => {
  const s = await setup()
  const task = (await s.ok('createPersonalTodo', { body: { title: '探索校准参数' } })).data
  const params = { id: task.id }
  const body = { expectedVersion: 0, question: '校准参数能否改善结果？', boundary: '仅核对合成样本',
    nextStep: '比较同批结果', findingKind: 'negative', finding: '没有改善；保留原观察' }
  const key = randomUUID()
  const first = (await s.ok('saveTaskExploration', { params, body, key })).data
  expect((await s.ok('saveTaskExploration', { params, body, key })).data).toEqual(first)
  expect((await s.call('saveTaskExploration', { params, body: { ...body, finding: '覆盖发现' }, key })).status).toBe(409)
  expect((await s.call('taskExploration', { actor: 'B', params })).status).toBe(404)
  await s.ok('cancelPersonalWorkTask', { params, body: { expectedVersion: task.version } })
  expect((await s.ok('taskExploration', { params })).data).toMatchObject({ findingKind: 'negative', finding: body.finding, version: 1 })
  const part = await s.ok('publicLabDirectory', { params: lab, query: { limit: 1 } })
  expect(part.nextCursor).toBeTruthy()
  const next = await s.ok('publicLabDirectory', { params: lab, query: { limit: 1, cursor: part.nextCursor! } })
  expect(next.data[0]?.id).not.toBe(part.data[0]?.id)
  expect(Object.keys(part.data[0]!).sort()).toEqual(['capabilityDescription', 'displayName', 'id'])
  expect((await s.call('publicLabDirectory', { params: { id: 'different_lab' } })).status).toBe(404)
})

it('persists flexible branches, supports versioned edits, fences topology and paginates the selected lab', async () => {
  const s = await setup()
  const body = { kind: 'direction', title: '  主方向  ', parentId: null }
  const key = randomUUID()
  const root = (await s.ok('createTeamTaskNode', { params: lab, body, key })).data
  expect(root).toMatchObject({ title: '主方向', draft: null, canEdit: true })
  expect((await s.ok('createTeamTaskNode', { params: lab, body, key })).data).toEqual(root)
  expect((await s.call('createTeamTaskNode', { params: lab, body: { ...body, title: ' ' } })).status).toBe(400)
  const direction = await s.create('direction', '子方向', root.id)
  const project = await s.create('project', '基金项目', direction.id)
  const task = await s.create('task', '直接挂在主方向的事项', root.id)
  const deep = await s.create('direction', '项目下的长期方向', project.id, 'B')
  expect((await s.tree('B')).data.find(node => node.id === root.id)?.canEdit).toBe(false)
  expect((await s.call('editTeamTaskNode', {
    actor: 'B', params: { ...lab, nodeId: root.id }, body: { expectedVersion: 1, title: '他人移动' },
  })).status).toBe(403)
  const first = await s.ok('teamTaskTree', { params: lab, query: { limit: 2 } })
  const second = await s.ok('teamTaskTree', { params: lab, query: { limit: 2, cursor: first.nextCursor!, snapshot: first.snapshot.token } })
  expect(new Set([...first.data, ...second.data].map(node => node.id)).size).toBe(4)
  expect(second.snapshot.token).toBe(first.snapshot.token)
  for (const parentId of [root.id, deep.id, task.id]) {
    expect((await s.call('editTeamTaskNode', {
      params: { ...lab, nodeId: root.id }, body: { expectedVersion: 1, parentId },
    })).status).toBe(400)
  }
  const other = (await s.ok('createLab', { actor: 'C', body: { name: '另一个合成课题组' } })).data
  const otherRoot = (await s.ok('createTeamTaskNode', {
    actor: 'C', params: { id: other.id }, body: { kind: 'project', title: '跨组不可见项目', parentId: null },
  })).data
  expect((await s.call('teamTaskTree', { params: { id: other.id } })).status).toBe(404)
  expect((await s.call('createTeamTaskNode', { params: lab, body: { ...body, parentId: otherRoot.id } })).status).toBe(404)
  const competing = await Promise.all(['补充标题甲', '补充标题乙'].map(title => s.call('editTeamTaskNode', {
    params: { ...lab, nodeId: task.id }, body: { expectedVersion: 1, title, parentId: project.id },
  })))
  expect(competing.map(result => result.status).sort()).toEqual([200, 409])
  expect((await s.call('teamTaskTree', { params: lab, query: { limit: 2, cursor: first.nextCursor! } })).status).toBe(410)
  await s.restart()
  const nodes = (await s.tree()).data
  expect(nodes).toHaveLength(5)
  expect(nodes.find(node => node.id === task.id)).toMatchObject({ version: 2, parentId: project.id })
  expect(nodes.find(node => node.id === project.id)).toMatchObject({ parentId: direction.id })
})

it('saves title-only tasks without dispatch and promotes a complete draft exactly once through invitation and review', async () => {
  const s = await setup()
  const root = await s.create('project', '国自然合成项目', null)
  const task = await s.create('task', '复核样本', root.id)
  expect(task).toMatchObject({
    taskId: null, draft: { goal: null, deliverable: null, acceptanceCriteria: null, memberId: null, deadline: null },
  })
  const params = { ...lab, nodeId: task.id }
  expect((await s.call('activateTeamTaskNode', { params, body: { expectedVersion: 1 } })).status).toBe(409)
  const first = await s.edit(task.id, { expectedVersion: 1, draft: { goal: '私有执行目标', memberId: 'member_B' } })
  expect((await s.call('activateTeamTaskNode', { params, body: { expectedVersion: first.version } })).status).toBe(409)
  for (const table of ['tasks', 'assignments', 'plans', 'outbox']) {
    expect(s.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0)
  }
  const draft = await s.edit(task.id, { expectedVersion: first.version, draft: {
    deliverable: '样本复核表', acceptanceCriteria: '标明缺失值',
    deadline: { kind: 'date', date: '2027-01-20', timezone: 'Asia/Shanghai' },
  } })
  const activation = { params, key: randomUUID(), body: { expectedVersion: draft.version } }
  const [a, b] = await Promise.all([s.ok('activateTeamTaskNode', activation), s.ok('activateTeamTaskNode', activation)])
  expect(a.data).toEqual(b.data)
  expect(a.data).toMatchObject({ id: task.id, parentId: root.id, draft: null })
  expect((await s.call('activateTeamTaskNode', { ...activation, key: randomUUID() })).status).toBe(409)
  expect(s.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n).toBe(1)
  expect(s.db.prepare("SELECT count(*) AS n FROM outbox WHERE kind='invitation_created'").get()?.n).toBe(1)
  expect((await s.tree('C')).data.some(node => node.id === task.id)).toBe(false)
  expect((await s.tree('B')).data.find(node => node.id === task.id)).toMatchObject({ canEdit: false, draft: null, taskId: a.data.taskId })
  const taskParams = { id: a.data.taskId! }
  const pending = (await s.ok('task', { actor: 'B', params: taskParams })).data
  if (!('projection' in pending) || !pending.pendingInvitation) throw new Error('Expected the existing invitation summary')
  expect(pending).not.toHaveProperty('goal')
  const offer = pending.pendingInvitation
  await s.ok('invitationDecision', { actor: 'B', params: { id: offer.id }, body: {
    expectedVersion: offer.version, expectedTaskVersion: pending.version, decision: 'accepted', comment: null,
  } })
  const accepted = (await s.ok('task', { actor: 'B', params: taskParams })).data
  if (!('task' in accepted)) throw new Error('Expected the accepted task detail')
  expect(accepted.task).toMatchObject({ goal: '私有执行目标', acceptanceCriteria: '标明缺失值', leadId: 'member_B',
    schedule: { hardDeadline: { value: { date: '2027-01-20', timezone: 'Asia/Shanghai' }, confirmed: true } },
  })
  const started = (await s.ok('start', { actor: 'B', params: taskParams, body: { expectedVersion: accepted.task.version } })).data
  const delivered = (await s.ok('submit', { actor: 'B', params: taskParams, body: {
    expectedVersion: started.version, summary: '已完成样本复核表', artifactRefs: [], sources: [],
  } })).data
  const beforeReview = (await s.ok('task', { params: taskParams })).data
  if (!('task' in beforeReview)) throw new Error('Expected reviewer access')
  const reviewed = (await s.ok('review', { params: { id: delivered.id }, body: {
    expectedVersion: delivered.version, expectedTaskVersion: beforeReview.task.version, revision: delivered.revision,
    decision: 'accepted', comment: '通过合成验收',
  } })).data
  expect(reviewed.review?.decision).toBe('accepted')
})

it('preserves legacy task access, details and review history when an initiator places or moves it', async () => {
  const s = await setup()
  const project = await s.create('project', '共同项目', null)
  const input = {
    labId: lab.id, goal: '原计划私有标题', unresolvedQuestions: [],
    proposedItems: [{
      id: 'legacy_item', title: '已有私有任务', goal: '既有范围', deliverable: '核对说明',
      acceptanceCriteria: '逐条核对', allocation: { kind: 'invitation', memberId: 'member_B' },
      dependencies: [], schedule, inputArtifactIds: [], budget: null,
    }],
  }
  const plan = (await s.ok('createPlan', { body: input })).data
  const { taskIds: [taskId] } = (await s.ok('confirmPlan', {
    params: { id: plan.id }, body: { expectedVersion: plan.version },
  })).data
  const readLegacy = async () => (await s.ok('task', { params: { id: taskId! } })).data
  const legacy = await readLegacy()
  expect((await s.tree()).data).toHaveLength(1)
  const options = { params: lab, body: { taskId, parentId: project.id }, key: randomUUID() }
  expect((await s.call('placeTeamTask', { ...options, actor: 'B' })).status).toBe(403)
  expect((await s.call('placeTeamTask', { ...options, actor: 'C' })).status).toBe(404)
  const placed = (await s.ok('placeTeamTask', options)).data
  expect((await s.ok('placeTeamTask', options)).data).toEqual(placed)
  expect((await s.call('placeTeamTask', { ...options, key: randomUUID() })).status).toBe(409)
  expect((await s.tree('C')).data.map(node => node.title)).toEqual(['共同项目'])
  expect(JSON.stringify(await s.tree('B'))).not.toContain('原计划私有标题')
  expect((await s.tree('B')).data.find(node => node.id === placed.id)?.title).toBe('已有私有任务')
  await s.edit(placed.id, { expectedVersion: placed.version, parentId: null })
  expect(await readLegacy()).toEqual(legacy)
  if (!('task' in legacy)) throw new Error('Expected legacy detail')
  await s.ok('revokeAccess', { params: { id: taskId! }, body: { expectedVersion: legacy.task.version, reason: '收回该任务授权', memberId: 'member_B' } })
  expect((await s.tree('B')).data.map(node => node.id)).toEqual([project.id])
})

it('archives only an explicitly selected accepted team version and withholds derived material on withdrawal', async () => {
  const s = await setup()
  const leaf = await s.create('task', '合成组内验收档案', null)
  const draft = await s.edit(leaf.id, { expectedVersion: 1,
    draft: { deliverable: '可核对报告', acceptanceCriteria: '保留来源', memberId: 'member_B' } })
  const taskId = (await s.ok('activateTeamTaskNode', { params: { ...lab, nodeId: leaf.id }, body: { expectedVersion: draft.version } })).data.taskId!
  const taskParams = { id: taskId }
  const pending = (await s.ok('task', { actor: 'B', params: taskParams })).data
  if (!('projection' in pending) || !pending.pendingInvitation) throw new Error('Expected invitation summary')
  await s.ok('invitationDecision', { actor: 'B', params: { id: pending.pendingInvitation.id }, body: {
    expectedVersion: pending.pendingInvitation.version, expectedTaskVersion: pending.version, decision: 'accepted', comment: null,
  } })
  const task = async () => {
    const current = (await s.ok('task', { params: taskParams })).data
    if (!('task' in current)) throw new Error('Expected full task detail')
    return current.task
  }
  await s.ok('start', { actor: 'B', params: taskParams, body: { expectedVersion: (await task()).version } })
  const artifact = (await s.ok('upload', { actor: 'B', body: { taskId, expectedVersion: (await task()).version,
    filename: 'synthetic-review.txt', mediaType: 'text/plain', contentBase64: 'eA==' } })).data
  const submitted = (await s.ok('submit', { actor: 'B', params: taskParams, body: {
    expectedVersion: (await task()).version, summary: '合成执行结果', artifactRefs: [artifact.id], sources: [],
  } })).data
  const archiveParams = { ...taskParams, kind: 'research' }
  const archive = (source: typeof submitted, expectedTaskVersion: number, scope = 'task_scoped') => ({
    params: archiveParams, key: randomUUID(), body: { source: { id: source.id, version: source.version }, expectedTaskVersion, scope, confirm: true },
  })
  expect((await s.call('archiveTaskOutcome', archive(submitted, (await task()).version))).status).toBe(409)
  const approved = (await s.ok('review', { params: { id: submitted.id }, body: {
    expectedVersion: submitted.version, expectedTaskVersion: (await task()).version, revision: submitted.revision,
    decision: 'accepted', comment: '已核对合成材料',
  } })).data
  expect((await s.ok('archivedOutcomes')).data).toEqual([])
  const command = archive(approved, (await task()).version)
  expect((await s.call('archiveTaskOutcome', { ...command, actor: 'B' })).status).toBe(403)
  expect((await s.call('archiveTaskOutcome', archive(submitted, command.body.expectedTaskVersion))).status).toBe(409)
  const shared = (await s.ok('archiveTaskOutcome', command)).data
  expect((await s.ok('archiveTaskOutcome', command)).data.id).toBe(shared.id)
  expect(shared).toMatchObject({ scope: 'task_scoped', source: { id: approved.id, version: approved.version, revision: approved.revision },
    artifacts: [{ id: artifact.id, version: artifact.version }], reuses: [] })
  const params = { id: shared.id }
  const privateArchive = (await s.ok('archiveTaskOutcome', archive(approved, (await task()).version, 'owner_private'))).data
  expect((await s.ok('archivedOutcomes', { actor: 'B' })).data.map(item => item.id)).toEqual([shared.id])
  expect((await s.call('archivedOutcome', { actor: 'B', params: { id: privateArchive.id } })).status).toBe(404)
  expect((await s.call('archivedOutcome', { actor: 'C', params })).status).toBe(404)
  const reuse = { actor: 'B' as const, params, key: randomUUID(),
    body: { kind: 'template', title: '合成复核模板', content: '逐项核对校验值', confirm: true } }
  expect((await s.call('createArchivedOutcomeReuse', { ...reuse, actor: 'C' })).status).toBe(404)
  const saved = (await s.ok('createArchivedOutcomeReuse', reuse)).data
  expect((await s.ok('createArchivedOutcomeReuse', reuse)).data.id).toBe(saved.id)
  expect((await s.ok('archivedOutcomes', { query: { search: '复核模板', kind: 'template' } })).data.map(item => item.id)).toEqual([shared.id])
  expect((await s.ok('archivedOutcomes', { query: { kind: 'method' } })).data).toEqual([])
  const receipt = s.db.prepare("SELECT response_json FROM idempotency_results WHERE key=? AND command='createArchivedOutcomeReuse'").get(reuse.key)
  expect(JSON.parse(String(receipt?.response_json))).toEqual({ id: saved.id })
  await s.ok('revokeAccess', { params: taskParams, body: { expectedVersion: (await task()).version, reason: '撤回参与者授权', memberId: 'member_B' } })
  expect((await s.call('archivedOutcome', { actor: 'B', params })).status).toBe(404)
  expect((await s.ok('archivedOutcomes', { actor: 'B', query: { search: '复核模板' } })).data).toEqual([])
  expect((await s.call('createArchivedOutcomeReuse', reuse)).status).toBe(404)
  await s.ok('withdrawArchivedOutcome', { params })
  expect((await s.call('archiveTaskOutcome', command)).status).toBe(404)
  expect((await s.call('archivedOutcome', { params })).status).toBe(404)
  const fresh = await s.ok('archiveTaskOutcome', archive(approved, (await task()).version))
  expect(fresh.data.id).not.toBe(shared.id)
  expect(fresh.data.reuses).toEqual([])
  await s.restart()
  expect((await s.ok('archivedOutcome', { params: { id: fresh.data.id } })).data.summary).toBe('合成执行结果')
  await s.ok('revokeArtifact', { params: { id: artifact.id }, body: { expectedVersion: artifact.version, reason: '撤回来源附件' } })
  expect((await s.call('archivedOutcome', { params: { id: fresh.data.id } })).status).toBe(404)
  expect((await s.ok('archivedOutcomes')).data).toEqual([])
})

it('freezes approved archive links and learns only from live attested human corrections', async () => {
  const draftMethod = {
    title: 'State comparison conditions', appliesWhen: 'Benchmark reports',
    method: 'Describe which conditions were held constant before reporting the comparison.',
  }
  const model = vi.fn<ModelCall>().mockResolvedValue(insightModelResult({ draft: draftMethod }))
  const s = await setup(undefined, undefined, model)
  await s.ok('createPersonalModel', { body: syntheticPersonalModel })
  const project = await s.create('project', 'Synthetic linked project', null)
  const previous = await acceptedOutcome(s, await activateSelfTask(s, project.id, 'Earlier accepted validation'))
  const node = await s.create('task', 'Synthetic corrected report', project.id)
  const edited = await s.edit(node.id, { expectedVersion: node.version,
    draft: { deliverable: 'Synthetic report', acceptanceCriteria: 'State what was measured', memberId: 'member_B' } })
  const taskId = (await s.ok('activateTeamTaskNode', { params: { ...lab, nodeId: node.id }, body: { expectedVersion: edited.version } })).data.taskId!
  const taskParams = { id: taskId }
  const invitation = (await s.ok('task', { actor: 'B', params: taskParams })).data
  if (!('projection' in invitation) || !invitation.pendingInvitation) throw new Error('Expected invitation')
  await s.ok('invitationDecision', { actor: 'B', params: { id: invitation.pendingInvitation.id }, body: {
    expectedVersion: invitation.pendingInvitation.version, expectedTaskVersion: invitation.version, decision: 'accepted', comment: null,
  } })
  const taskVersion = async () => {
    const { data } = await s.ok('task', { params: taskParams })
    if (!('task' in data)) throw new Error('Expected full task')
    return data.task.version
  }
  await s.ok('start', { actor: 'B', params: taskParams, body: { expectedVersion: await taskVersion() } })
  const submitted = (await s.ok('submit', { actor: 'B', params: taskParams, body: {
    expectedVersion: await taskVersion(), summary: 'Results accepted in a separate review', artifactRefs: [], sources: [],
  } })).data
  const accepted = (await s.ok('review', { params: { id: submitted.id }, body: {
    expectedVersion: submitted.version, expectedTaskVersion: await taskVersion(), revision: submitted.revision,
    decision: 'accepted', comment: 'Approved trial report',
  } })).data
  expect((await s.ok('archivedOutcomes')).data.map(item => item.id)).toEqual([previous.archive.id])
  const codeSettings = { name: 'Synthetic code', scope: 'owner_private', taskIds: [] }
  const codeCollection = (await s.ok('createResearchCollection', { body: codeSettings })).data
  const reportSettings = { name: 'Synthetic revision originals', scope: 'task_scoped', taskIds: [taskId] }
  const reportCollection = (await s.ok('createResearchCollection', { actor: 'B', body: reportSettings })).data
  const importFile = async (actor: Actor, collectionId: string, collectionVersion: number, filename: string, text: string,
    existing?: { id: string; version: number }) => (await s.ok('importResearchFile', {
    actor, params: { id: collectionId }, body: { expectedCollectionVersion: collectionVersion, filename,
      mediaType: 'text/plain', contentBase64: Buffer.from(text).toString('base64'), metadata: {},
      ...(existing ? { fileId: existing.id, expectedVersion: existing.version } : {}) },
  })).data
  const longParagraph = 'Synthetic setup descriptions in the opening of the same paragraph. '.repeat(10)
  const beforeText = `Benchmark results.\n${longParagraph}The test improved by 42 percent.`
  const afterText = `Benchmark results.\n${longParagraph}With equal run duration, the test improved by 42 percent.`
  const modelText = `Benchmark results.\n${longParagraph}With equal samples, throughput changed by 55 percent.`
  const beforeFile = await importFile('B', reportCollection.id, reportCollection.version, 'report.txt', beforeText)
  const afterFile = await importFile('B', reportCollection.id, reportCollection.version + 1, 'report.txt', afterText, beforeFile)
  const modelFile = await importFile('B', reportCollection.id, reportCollection.version + 2, 'report.txt', modelText, afterFile)
  const code = await importFile('A', codeCollection.id, codeCollection.version, 'synthetic-script.txt', 'fake-code-v1')
  const ref = ({ id, version, sha256 }: typeof code) => ({ id, version, sha256 })
  const before = ref(beforeFile), after = ref(afterFile), generated = ref(modelFile)
  expect((await s.call('compareOutcomeRevisionVersions', { params: { id: previous.archive.id }, body: { before, after } })).status).toBe(403)
  s.db.prepare('INSERT INTO outcome_model_versions VALUES (?,?)').run('member_B', generated.sha256)
  const archiveBody = { expectedTaskVersion: await taskVersion(), source: { id: accepted.id, version: accepted.version },
    scope: 'task_scoped', confirm: true, allowRevisionLearning: true, links: [
      { kind: 'code', ...ref(code) }, { kind: 'result', ...after },
      { kind: 'revision', ...before }, { kind: 'revision', ...generated },
      { kind: 'outcome', id: previous.archive.id, version: previous.accepted.version },
    ] }
  const archive = (await s.ok('archiveTaskOutcome', { params: { ...taskParams, kind: 'research' }, body: archiveBody })).data
  await importFile('A', codeCollection.id, codeCollection.version + 1, 'synthetic-script.txt', 'fake-code-v2', code)
  const params = { id: archive.id }, query = { evidence: '1' }
  const evidence = (await s.ok('archivedOutcome', { params, query })).data.evidence!
  expect(evidence.links).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'project', id: project.id }),
    expect.objectContaining({ kind: 'outcome', id: previous.archive.id, version: previous.accepted.version }),
    expect.objectContaining({ kind: 'code', id: code.id, version: code.version, sha256: code.sha256 }),
  ]))
  expect((await s.ok('archivedOutcome', { actor: 'B', params, query })).data.evidence?.links.some(link => link.kind === 'code')).toBe(false)
  expect((await s.call('archivedOutcome', { actor: 'C', params, query })).status).toBe(404)
  const pair = (await s.ok('compareOutcomeRevisionVersions', { actor: 'B', params, body: { before, after } })).data!
  expect(pair.after.quote).toContain('With equal run duration')
  expect(pair.after.quote.length).toBeLessThan(450)
  expect((await s.call('recordOutcomeRevision', { params, body: { ...pair, origin: 'human', personallyEdited: true, confirm: true } })).status).toBe(403)
  const modelPair = (await s.ok('compareOutcomeRevisionVersions', { actor: 'B', params, body: { before: after, after: generated } })).data!
  expect((await s.call('recordOutcomeRevision', { actor: 'B', params, body: {
    ...modelPair, origin: 'human', personallyEdited: true, confirm: true,
  } })).status).toBe(403)
  const machine = (await s.ok('recordOutcomeRevision', { actor: 'B', params, body: { ...modelPair, origin: 'model', confirm: true } })).data
  expect((await s.call('previewOutcomeRevisionMethod', { params: { ...params, revisionId: machine.id }, body: { confirm: true } })).status).toBe(403)
  const recordKey = randomUUID()
  const record = { actor: 'B' as const, params, key: recordKey, body: { ...pair, origin: 'human', personallyEdited: true, confirm: true } }
  const attested = (await s.ok('recordOutcomeRevision', record)).data
  expect(attested.actorId).toBe('member_B')
  expect((await s.ok('recordOutcomeRevision', record)).data.id).toBe(attested.id)
  expect((await s.call('recordOutcomeRevision', { ...record, key: randomUUID() })).status).toBe(409)
  const methodParams = { ...params, revisionId: attested.id }
  const preview = await s.call('previewOutcomeRevisionMethod', { params: methodParams, body: { confirm: true } })
  expect(preview.value.data.draft).toEqual(draftMethod)
  expect(preview.headers['cache-control']).toBe('no-store')
  expect(model).toHaveBeenCalledTimes(1)
  expect(model.mock.calls[0]?.[0].prompt).not.toContain('42')
  expect((await s.ok('learnedSkills')).data).toEqual([])
  let notifyStarted!: () => void
  const started = new Promise<void>(resolve => { notifyStarted = resolve })
  let completeModel!: (value: ReturnType<typeof insightModelResult>) => void
  const result = new Promise<ReturnType<typeof insightModelResult>>(resolve => { completeModel = resolve })
  model.mockImplementationOnce(async () => {
    notifyStarted()
    return result
  })
  const inFlight = s.call('previewOutcomeRevisionMethod', { params: methodParams, body: { confirm: true } })
  await started
  const privateReport = (await s.ok('updateResearchCollection', { actor: 'B', params: { id: reportCollection.id }, body: {
    expectedVersion: reportCollection.version + 3, settings: { ...reportSettings, scope: 'owner_private', taskIds: [] },
  } })).data
  completeModel(insightModelResult({ draft: draftMethod }))
  expect((await inFlight).status).toBe(404)
  await s.ok('updateResearchCollection', { actor: 'B', params: { id: reportCollection.id }, body: {
    expectedVersion: privateReport.version, settings: reportSettings,
  } })
  const adopt = { ...draftMethod, rationale: 'Matched conditions are relevant in comparable trial reports.', confirm: true }
  expect((await s.call('adoptOutcomeRevisionMethod', { params: methodParams, body: { ...adopt, method: 'Always include 42 percent.' } })).status).toBe(400)
  const adoption = (await s.ok('adoptOutcomeRevisionMethod', { params: methodParams, body: adopt })).data.adoption!
  expect(adoption.adoptedBy).toBe('member_A')
  const skills = (await s.ok('learnedSkills')).data
  expect(skills).toMatchObject([{ id: adoption.skillId, appliesWhen: draftMethod.appliesWhen }])
  expect((await s.ok('learningSources')).data).toEqual([])
  expect((await s.call('learningSource', { params: { id: skills[0]!.sourceId } })).status).toBe(404)
  const method = readLearnedSkills(s.db, 'member_A', [{ id: adoption.skillId, version: 1 }])
  expect(JSON.stringify(method)).not.toContain('42 percent')
  expect(method?.[0]?.guidelines).toEqual([draftMethod.method])
  expect((await s.ok('learnedSkills', { actor: 'B' })).data).toEqual([])
  expect((await s.ok('archivedOutcome', { actor: 'B', params, query })).data.evidence?.revisions?.find(r => r.id === attested.id)?.adoption).toBeNull()

  const teamMethod = (await s.ok('createArchivedOutcomeReuse', { params, body: {
    kind: 'method', title: 'Review comparison context', content: 'Check the stated comparison conditions.',
    teamSkillAppliesWhen: 'Benchmark reports', confirm: true,
  } })).data
  const teamSkill = { id: teamMethod.id, version: 1, scope: 'team' as const }
  expect(readLearnedSkills(s.db, 'member_B', [teamSkill])).toBeUndefined()
  await s.ok('updateResearchCollection', { params: { id: codeCollection.id }, body: {
    expectedVersion: codeCollection.version + 2, settings: { ...codeSettings, scope: 'task_scoped', taskIds: [taskId] },
  } })
  expect(readLearnedSkills(s.db, 'member_B', [teamSkill])).toBeUndefined()
  s.db.prepare("INSERT INTO task_access VALUES (?,'member_B','full')").run(previous.archive.taskId)
  expect(authorizedLearnedCandidates(s.db, 'member_B', 'Draft the comparison results for the trials.', 8))
    .toContainEqual(expect.objectContaining(teamSkill))
  expect(readLearnedSkills(s.db, 'member_B', [teamSkill])).toBeDefined()
  await s.ok('withdrawResearchFile', { actor: 'B', params: { id: after.id }, body: { expectedVersion: generated.version } })
  expect(readLearnedSkills(s.db, 'member_B', [teamSkill])).toBeUndefined()
  expect(readLearnedSkills(s.db, 'member_A', [{ id: adoption.skillId, version: 1 }])).toBeUndefined()
  expect((await s.call('recordOutcomeRevision', record)).status).toBe(404)
  expect((await s.ok('archivedOutcome', { params, query })).data.evidence?.links.some(link => link.id === after.id)).toBe(false)
})

it('expands a task to its authorized plan and separately activated project siblings', async () => {
  const s = await setup()
  const project = await s.create('project', '共享项目', null)
  const section = await s.create('direction', '项目分组', project.id)
  const nestedProject = await s.create('project', '独立子项目', project.id)
  const sharedPlanItem = {
    id: 'target', title: '计划中的承接任务', goal: '私有计划任务目标', deliverable: '说明', acceptanceCriteria: '逐条核对',
    allocation: {kind: 'invitation', memberId: 'member_B'}, dependencies: ['upstream'], schedule, inputArtifactIds: [], budget: null,
  }
  const plan = (await s.ok('createPlan', {body: {labId: lab.id, goal: '私有原计划目标', unresolvedQuestions: [], proposedItems: [
    {...sharedPlanItem, id: 'upstream', title: '仅发起人可见的前置任务', allocation: {kind: 'self'}, dependencies: []}, sharedPlanItem,
  ]}})).data
  const {taskIds: [upstreamId, anchorId]} = (await s.ok('confirmPlan', {
    params: {id: plan.id}, body: {expectedVersion: plan.version},
  })).data
  await s.ok('placeTeamTask', {params: lab, body: {taskId: anchorId, parentId: project.id}})

  async function activate(title: string, parentId: string, memberId: string | null) {
    const draft = await s.create('task', title, parentId)
    const ready = await s.edit(draft.id, {expectedVersion: draft.version, draft: {deliverable:'样本', acceptanceCriteria:'核对', memberId}})
    return (await s.ok('activateTeamTaskNode', {
      params: {...lab, nodeId: ready.id}, body: {expectedVersion: ready.version, claimable: memberId === null},
    })).data.taskId!
  }
  async function accept(taskId: string) {
    const pending = (await s.ok('task', {actor:'B', params:{id:taskId}})).data
    if (!('projection' in pending) || !pending.pendingInvitation) throw new Error('Expected invitation summary')
    await s.ok('invitationDecision', {actor:'B',params:{id: pending.pendingInvitation.id},body:{
      expectedVersion: pending.pendingInvitation.version, expectedTaskVersion: pending.version, decision:'accepted',comment:null,
    }})
  }
  const siblingId = await activate('分别激活的兄弟事项', section.id, 'member_B')
  const hiddenId = await activate('仅发起人可见的兄弟事项', section.id, 'member_A')
  const claimableId = await activate('认领摘要事项', project.id, null)
  const nestedId = await activate('其他项目独立事项', nestedProject.id, 'member_A')
  await accept(anchorId!)
  await accept(siblingId)
  const sibling = (await s.ok('task',{actor:'B',params:{id:siblingId}})).data
  if (!('task' in sibling)) throw new Error('Expected accepted sibling task')
  await s.ok('start',{actor:'B',params:{id:siblingId},body:{expectedVersion:sibling.task.version}})

  const params = {id: anchorId!}
  const scoped = (await s.ok('taskChain', {actor:'B',params,query:{taskScope:'lab',teamHistory:'v2'}})).data
  expect(scoped.route.nodes.map(node => node.id)).toEqual([anchorId])
  expect(scoped.route.points.every(point => point.nodeRef === anchorId)).toBe(true)

  const query = {taskScope:'lab',view:'chain'}
  const owner = (await s.ok('taskChain',{params,query})).data
  expect(owner.header.goal).toBe('私有原计划目标')
  expect(new Set(owner.route.nodes.map(node => node.id))).toEqual(new Set([upstreamId,anchorId,siblingId,hiddenId,claimableId]))
  expect(owner.route.edges).toEqual([{from:upstreamId,to:anchorId,kind:'depends_on'}])
  expect(owner.route.points.some(point => point.nodeRef === siblingId && point.action === 'started' && point.fromStatus === 'ready')).toBe(true)
  expect(owner.route.points.some(point => point.nodeRef === nestedId)).toBe(false)

  const member = (await s.ok('taskChain',{actor:'B',params,query})).data
  expect(member.header.goal).toBeNull()
  expect(new Set(member.route.nodes.map(node => node.id))).toEqual(new Set([anchorId,siblingId,claimableId]))
  expect(member.route.nodes.find(node => node.id === claimableId)).toMatchObject({summaryOnly:true})
  expect(member.route.edges).toEqual([])
  expect(new Set(member.route.points.map(point => point.nodeRef))).toEqual(new Set([anchorId,siblingId]))
  const panel = (await s.ok('taskChain',{actor:'B',params:{id:member.id},query:{view:'chain'}})).data
  expect(panel.route).toEqual(member.route)
  const first = (await s.ok('taskChain',{actor:'B',params,query:{...query,limit:1}})).data
  const older = (await s.ok('taskChain',{actor:'B',params,query:{...query,beforePoint:first.route.nextBeforePoint!}})).data
  expect([...older.route.points,...first.route.points]).toEqual(member.route.points)
  expect((await s.call('taskChain',{actor:'B',params:{id:hiddenId},query})).status).toBe(404)
})

it('opens the existing claim pool only when requested and supports self allocation', async () => {
  const s = await setup()
  const claim = await s.create('task', '招募一人校对', null)
  const terms = { deliverable: '校对记录', acceptanceCriteria: '列明核对结果' }
  const draft = await s.edit(claim.id, { expectedVersion: 1, draft: terms })
  const params = { ...lab, nodeId: claim.id }
  expect((await s.call('activateTeamTaskNode', { params, body: { expectedVersion: draft.version } })).status).toBe(409)
  const activated = (await s.ok('activateTeamTaskNode', { params, body: { expectedVersion: draft.version, claimable: true } })).data
  expect((await s.tree('B')).data.find(node => node.id === claim.id)?.taskId).toBe(activated.taskId)
  const task = (await s.ok('task', { actor: 'B', params: { id: activated.taskId! } })).data
  expect(task).toMatchObject({ projection: 'claim_summary', allowedActions: ['claim'] })
  const own = await s.create('task', '自行校对', null)
  const ownDraft = await s.edit(own.id, { expectedVersion: 1, draft: { ...terms, memberId: 'member_A' } })
  const ownTask = (await s.ok('activateTeamTaskNode', {
    params: { ...lab, nodeId: own.id }, body: { expectedVersion: ownDraft.version },
  })).data
  expect((await s.ok('task', { params: { id: ownTask.taskId! } })).data)
    .toMatchObject({ task: { leadId: 'member_A', status: 'ready', allowedActions: expect.arrayContaining(['start']) } })
})

it('previews with the configured personal model, reuses existing ancestors, and confirms title-only nodes atomically', async () => {
  let calls = 0
  const nodes = [
    { kind: 'direction', title: 'Existing branch', parent: null },
    { kind: 'project', title: 'Synthetic project', parent: 0 },
    { kind: 'task', title: 'Synthetic draft', parent: 1 },
  ]
  const s = await setup(async (input, _signal, credential) => {
    calls++
    expect(credential.apiKey).toBe('synthetic-owner-key')
    expect(input.model).toBe('deepseek-flash')
    expect(input.prompt).toContain('Existing branch')
    expect(input.prompt).not.toContain('synthetic-owner-key')
    expect(input.timeoutMs).toBe(45_000)
    return { text: JSON.stringify({ nodes }), failure: null, inputTokens: 100, outputTokens: 100, elapsedMs: 5 }
  })
  const existing = await s.create('direction', 'Existing branch', null)
  const body = { text: 'Organize this synthetic project into the existing branch' }
  expect((await s.call('previewTeamTaskTree', { params: lab, body })).value.error?.code).toBe('MODEL_UNAVAILABLE')
  expect(calls).toBe(0)
  await s.ok('createPersonalModel', { body: { name: 'Synthetic model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-owner-key' } })
  const key = randomUUID()
  const preview = (await s.ok('previewTeamTaskTree', { params: lab, body, key })).data
  expect(preview.nodes.map(n => n.existingId)).toEqual([existing.id, null, null])
  expect((await s.tree()).data).toHaveLength(1)
  expect((await s.ok('previewTeamTaskTree', { params: lab, body, key })).data).toEqual(preview)
  expect((await s.call('previewTeamTaskTree', { params: lab, body: { text: 'Different request' }, key })).value.error?.code).toBe('IDEMPOTENCY_CONFLICT')
  expect(calls).toBe(1)
  const independent = (await s.ok('previewTeamTaskTree', { params: lab, body })).data
  expect(independent.token).not.toBe(preview.token)
  const confirm = { preview }
  expect((await s.call('confirmTeamTaskTree', { actor: 'B', params: lab, body: confirm })).value.error?.code).toBe('FORBIDDEN')
  const changed = { ...preview, nodes: preview.nodes.map((node, index) => index === 2 ? { ...node, title: 'Tampered title' } : node) }
  expect((await s.call('confirmTeamTaskTree', { params: lab, body: { preview: changed } })).value.error?.code).toBe('FORBIDDEN')
  const confirmKey = randomUUID()
  expect((await s.ok('confirmTeamTaskTree', { params: lab, body: confirm, key: confirmKey })).data).toEqual({ created: 2, reused: 1 })
  await s.restart()
  expect((await s.ok('confirmTeamTaskTree', { params: lab, body: confirm, key: confirmKey })).data).toEqual({ created: 2, reused: 1 })
  expect((await s.ok('confirmTeamTaskTree', { params: lab, body: confirm })).data).toEqual({ created: 2, reused: 1 })
  expect((await s.call('confirmTeamTaskTree', { params: lab, body: { preview: independent } })).value.error?.code).toBe('VERSION_CONFLICT')
  const tree = (await s.tree()).data
  expect(tree).toHaveLength(3)
  const project = tree.find(node => node.title === 'Synthetic project')!
  expect(project.parentId).toBe(existing.id)
  expect(tree.find(node => node.title === 'Synthetic draft')).toMatchObject({ parentId: project.id, taskId: null, draft: { goal: null, deliverable: null, acceptanceCriteria: null, memberId: null, deadline: null } })
  expect(s.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n).toBe(0)
  expect(s.db.prepare('SELECT count(*) AS n FROM assignments').get()?.n).toBe(0)
  expect(s.db.prepare('SELECT count(*) AS n FROM plans').get()?.n).toBe(0)
  expect(s.db.prepare('SELECT count(*) AS n FROM outbox').get()?.n).toBe(0)
})

it('rejects malformed model output and stale proposals without partial writes', async () => {
  let answer: unknown = { nodes: [{ kind: 'task', title: 'Invalid parent', parent: 0 }] }
  const s = await setup(async () => ({ text: JSON.stringify(answer), failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }))
  await s.ok('createPersonalModel', { body: { name: 'Synthetic model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-owner-key' } })
  const request = { params: lab, body: { text: 'Create a title-only task' } }
  const failedKey = randomUUID()
  expect((await s.call('previewTeamTaskTree', { ...request, key: failedKey })).status).toBe(400)
  expect((await s.call('previewTeamTaskTree', { ...request, key: failedKey })).status).toBe(400)
  expect((await s.tree()).data).toHaveLength(0)
  answer = { kind: 'clarify', question: 'Which project?' }
  expect((await s.call('previewTeamTaskTree', request)).value.error?.code).toBe('INVALID_STATE')
  answer = { nodes: [{ kind: 'project', title: 'New project', parent: null }, { kind: 'task', title: 'New task', parent: 0 }] }
  const preview = (await s.ok('previewTeamTaskTree', request)).data
  await s.create('project', 'New project', null, 'B')
  expect((await s.call('confirmTeamTaskTree', { params: lab, body: { preview } })).value.error?.code).toBe('VERSION_CONFLICT')
  expect((await s.tree()).data.map(node => node.title)).toEqual(['New project'])
})

it('excludes invisible linked tasks and rechecks selected lab authority after model I/O', async () => {
  let beforeReturn: (() => Promise<unknown>) | undefined
  const s = await setup(async (input) => {
    expect(input.prompt).toContain('Shared project')
    expect(input.prompt).not.toContain('Secret linked task')
    await beforeReturn?.()
    return { text: '{"nodes":[{"kind":"task","title":"Scoped draft","parent":null}]}', failure: null, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }
  })
  const root = await s.create('project', 'Shared project', null)
  const task = await s.create('task', 'Secret linked task', root.id)
  const draft = await s.edit(task.id, { expectedVersion: 1, draft: { deliverable: 'Synthetic output', acceptanceCriteria: 'Review output', memberId: 'member_A' } })
  await s.ok('activateTeamTaskNode', { params: { ...lab, nodeId: task.id }, body: { expectedVersion: draft.version } })
  await s.ok('createPersonalModel', { actor: 'B', body: { name: 'Synthetic B model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-owner-B-key' } })
  const request = { actor: 'B' as const, params: lab, body: { text: 'Create a scoped draft' } }
  const preview = (await s.ok('previewTeamTaskTree', request)).data
  beforeReturn = () => s.ok('createLab', { actor: 'B', body: { name: 'Other laboratory' } })
  const result = await s.call('previewTeamTaskTree', request)
  expect(result.value.error?.code).toBe('NOT_FOUND')
  expect((await s.call('confirmTeamTaskTree', { actor: 'B', params: lab, body: { preview } })).value.error?.code).toBe('NOT_FOUND')
  expect((await s.tree()).data.map(node => node.title)).not.toContain('Scoped draft')
})
