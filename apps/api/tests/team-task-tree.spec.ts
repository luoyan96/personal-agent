import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { routes, type RequestFor, type ResponseFor, type RouteName } from '@research-agent-platform/contracts'
import { provisionTestAccounts } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import { createServer } from '../src/server.js'
import type { ModelCall } from '../src/execution-worker.js'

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
}

async function setup(teamTreeModel?: ModelCall) {
  const directory = mkdtempSync(join(tmpdir(), 'team-task-tree-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const master = join(directory, 'synthetic.key')
  writeFileSync(master, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({
    NODE_ENV: 'test', DATABASE_PATH: join(directory, 'db.sqlite'),
    BLOB_ROOT: join(directory, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4498',
    ...(teamTreeModel && { B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: master }),
  })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanups.push(() => db.close())
  migrate(db)
  seed(db, 'test')
  await provisionTestAccounts(db, 'test', credentials)
  const clients = new Map<Actor, { cookie: string; csrf: string }>()
  let app = createServer(config, {teamTreeModel})
  cleanups.push(() => app.close())
  const restart = async () => {
    await app.close()
    app = createServer(config, {teamTreeModel})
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
        ...(route.method !== 'GET' && { 'content-type': 'application/json' }),
      },
      ...(route.method !== 'GET' && { payload: JSON.stringify(options.body ?? {}) }),
    })
    const value = response.statusCode < 300 ? route.response.parse(response.json()) : route.errors.parse(response.json())
    return {
      status: response.statusCode,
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
