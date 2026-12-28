import { randomUUID } from 'node:crypto'
import { routes, TeamTreePlan, teamHandoffCapabilityHeader, teamHandoffCapabilityVersion, type RouteName } from '@research-agent-platform/contracts'
import { expect, it } from 'vitest'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'
import { ChatWorker } from '../src/chat-worker.js'
import { TaskInvitationWorker } from '../src/task-invitation.js'

const query = '?taskScope=personal&view=chain'
const draft = query + '&prepareTeamDraft=1'

it('shares only reviewed step titles, then links activated tasks using the confirmed node IDs', async () => {
  const a = await setupAssistantProject()
  const { project } = await a.create()
  const params = { id: project.workTaskId }
  const lab = (await a.call('createLab', { name: 'Synthetic study group' })).value.data
  const read = async (q = query) => (await a.call('taskChain', null, params, q)).value.data
  expect(await read()).not.toHaveProperty('teamDraft')
  const { teamDraft, assistantSteps } = await read(draft)
  expect(assistantSteps).toHaveLength(1)
  expect(teamDraft.nodes.map((n: { title: string }) => n.title)).toEqual([project.title, assistantSteps[0].title])
  expect(JSON.stringify(teamDraft)).not.toContain(project.commitments[0]!.instructions)
  const count = () => a.db.prepare('SELECT count(*) n FROM team_task_nodes').get()!.n
  expect(count()).toBe(0)
  const confirm = (preview: unknown) => a.call('confirmTeamTaskTree', { preview }, { id: lab.id })
  expect((await confirm({ ...teamDraft, nodes: [{ ...teamDraft.nodes[0], title: 'unapproved' }] })).status).toBe(403)
  expect(count()).toBe(0)
  expect((await confirm(teamDraft)).value.data).toEqual({ created: 2, reused: 0 })
  expect((await confirm(teamDraft)).status).toBe(200)
  expect(count()).toBe(2)
  expect(await read(draft)).not.toHaveProperty('teamDraft')
  expect(a.db.prepare('SELECT count(*) n FROM tasks').get()!.n).toBe(0)
  const nodeId = String(a.db.prepare("SELECT id FROM team_task_nodes WHERE kind='task'").get()!.id)
  const target = { id: lab.id, nodeId }
  const memberId = (await a.call('session')).value.data.member.id
  const edited = await a.call('editTeamTaskNode', { expectedVersion: 1, draft: {
    memberId, deliverable: '报告', acceptanceCriteria: '逐项核对', } }, target)
  expect(edited.status).toBe(200)
  const task = await a.call('activateTeamTaskNode', { expectedVersion: edited.value.data.version }, target)
  expect(task.status).toBe(200)
  expect((await read()).assistantSteps[0].linkedTask).toEqual({ scope: 'lab', id: task.value.data.taskId })
  expect((await a.call('taskChain', null, params, '?taskScope=personal')).value.data).not.toHaveProperty('assistantSteps')
})

it('checks source withdrawal again before confirming a private step preview', async () => {
  const a = await setupAssistantProject()
  const { project, source } = await a.create()
  const lab = (await a.call('createLab', { name: 'Synthetic study group' })).value.data
  const params = { id: project.workTaskId }
  const { teamDraft } = (await a.call('taskChain', null, params, draft)).value.data
  expect(teamDraft).toBeDefined()
  expect((await a.call('withdrawChatMessage', { expectedVersion: 1 }, { id: a.own.conversation.id, messageId: source.message.id })).status).toBe(200)
  expect([403,404,409]).toContain((await a.call('confirmTeamTaskTree', { preview: teamDraft }, { id: lab.id })).status)
  expect(a.db.prepare('SELECT count(*) n FROM team_task_nodes').get()!.n).toBe(0)
})

it('hands off three personal steps in one team plan with exact links, ACL, and review', async () => {
  const a = await setupAssistantProject()
  const titles = ['核对原始表', '统计样本并制图', '整理报告']
  const { project } = await a.create([], titles)
  const lab = (await a.call('createLab', { name: '合成协作组' })).value.data
  const labParams = { id: lab.id }
  const personalParams = { id: project.workTaskId }
  const read = async (q = query) => (await a.call('taskChain', null, personalParams, q)).value.data
  async function teammate(displayName: string) {
    const username = `handoff_${randomUUID().slice(0, 8)}`, password = randomUUID()
    let cookie = '', csrf = ''
    async function call(name: RouteName, body: unknown = null, params: Record<string, string> = {}, query = '') {
      const route = routes[name]
      const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) => params[key] ?? '')
      const response = await fetch(a.url + path + query, {
        method: route.method,
        headers: { origin: a.config.origin, cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
        ...(route.method !== 'GET' && { body: JSON.stringify(body) }),
      })
      return { status: response.status, value: await response.json() as any, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
    }
    expect((await call('register', { username, password, displayName })).status).toBe(201)
    cookie = (await call('login', { username, password })).cookie
    const { value: { data: session } } = await call('session')
    csrf = session.csrfToken
    const invitation = await a.call('inviteLabMember', { username }, labParams)
    expect(invitation.status).toBe(201)
    expect((await call('decideLabInvitation', { expectedVersion: invitation.value.data.version, decision: 'accepted' }, { id: invitation.value.data.id })).status).toBe(200)
    expect((await call('selectLab', { labId: lab.id })).status).toBe(200)
    return { call, id: session.member.id }
  }
  const invitee = await teammate('合成制图员')
  const claimant = await teammate('合成报告员')
  const profile = (await invitee.call('chatContacts', null, {}, '?view=mine')).value.data.find((contact: { identity: { kind: string; memberId?: string } }) => contact.identity.kind === 'human' && contact.identity.memberId === invitee.id)
  expect((await invitee.call('updateContactProfile', {
    displayName: profile.displayName, introduction: '仅用于资料卡的介绍', personality: '',
    capabilityDescription: '统计样本并制图', expectedVersion: profile.profile.version,
  }, { id: profile.id })).status).toBe(200)

  expect(await read(draft)).not.toHaveProperty('teamHandoff')
  const { teamDraft, teamHandoff, assistantSteps } = await read(draft + '&teamDraftMode=handoff')
  expect(teamHandoff.members.map((member: { id: string }) => member.id)).toEqual(expect.arrayContaining([invitee.id, claimant.id]))
  expect(teamHandoff.suggestions[1]).toMatchObject([{ memberId: invitee.id }])
  expect(JSON.stringify(teamHandoff)).not.toContain('仅用于资料卡的介绍')
  expect(assistantSteps.map((step: { title: string }) => step.title)).toEqual(titles)
  expect((await invitee.call('taskChain', null, personalParams, draft + '&teamDraftMode=handoff')).status).toBe(404)
  const assignments = [
    { deliverable: '源数据核对表', acceptanceCriteria: '标记全部缺失', allocation: { kind: 'self' }, dependsOn: [] },
    { deliverable: '样本统计图', acceptanceCriteria: '核对图例与样本单位', allocation: { kind: 'invitation', memberId: invitee.id }, dependsOn: [0] },
    { deliverable: '合成报告', acceptanceCriteria: '概述统计结果', allocation: { kind: 'claim' }, dependsOn: [1] },
  ]
  const body = { preview: teamDraft, assignments }
  const confirm = (payload: unknown) => a.call('confirmTeamTaskTree', payload, labParams)
  expect((await invitee.call('confirmTeamTaskTree', body, labParams)).status).toBe(403)
  expect((await confirm({ ...body, assignments: assignments.slice(1) })).status).toBe(400)
  expect((await confirm({ ...body, assignments: [{ ...assignments[0], dependsOn: [1] }, ...assignments.slice(1)] })).status).toBe(400)
  expect((await confirm({ ...body, assignments: [assignments[0], { ...assignments[1], allocation: { kind: 'invitation', memberId: 'not_a_member' } }, assignments[2]] })).status).toBe(404)
  for (const table of ['team_task_nodes', 'tasks', 'plans', 'assignments']) {
    expect(a.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0)
  }
  const confirmed = await confirm(body)
  expect(confirmed.status).toBe(200)
  const taskIds: string[] = confirmed.value.data.taskIds
  expect(confirmed.value.data).toEqual({ created: 4, reused: 0, taskIds: expect.arrayContaining(taskIds) })
  expect(taskIds).toHaveLength(3)
  expect((await confirm(body)).value.data).toEqual(confirmed.value.data)
  expect((await confirm({ preview: teamDraft })).status).toBe(409)
  expect(a.db.prepare('SELECT count(*) AS n FROM plans').get()?.n).toBe(1)
  expect((await read()).assistantSteps.map((step: { linkedTask?: unknown }) => step.linkedTask))
    .toEqual(taskIds.map(id => ({ id, scope: 'lab' })))
  expect((await read(draft)).teamDraft).toBeUndefined()
  const [self, invited, open] = taskIds.map(id => ({ id })) as [{ id: string }, { id: string }, { id: string }]
  expect((await claimant.call('task', null, invited)).status).toBe(404)
  expect((await claimant.call('task', null, self)).status).toBe(404)
  const claimable = (await claimant.call('task', null, open)).value.data
  expect(claimable).toMatchObject({ projection: 'claim_summary', allowedActions: ['claim'], deliverable: '合成报告' })
  expect((await claimant.call('claim', { expectedVersion: claimable.version }, open)).status).toBe(200)

  const pending = (await invitee.call('task', null, invited)).value.data
  expect(pending).toMatchObject({ allowedActions: ['decide'], pendingInvitation: { scope: '样本统计图' } })
  expect(pending).not.toHaveProperty('goal')
  expect(await new TaskInvitationWorker(a.db, a.config).tick()).toBe(true)
  expect(a.db.prepare("SELECT count(*) AS n FROM outbox WHERE kind='invitation_created' AND status='delivered'").get()?.n).toBe(1)
  expect((await invitee.call('invitationDecision', {
    expectedVersion: pending.pendingInvitation.version, expectedTaskVersion: pending.version, decision: 'accepted', comment: null,
  }, { id: pending.pendingInvitation.id })).status).toBe(200)
  const ownerChain = (await a.call('taskChain', null, invited, '?taskScope=lab&view=chain')).value.data
  expect(ownerChain.route.edges).toEqual(expect.arrayContaining([
    { from: self.id, to: invited.id, kind: 'depends_on' }, { from: invited.id, to: open.id, kind: 'depends_on' },
  ]))
  const inviteeChain = (await invitee.call('taskChain', null, invited, '?taskScope=lab&view=chain')).value.data
  expect(JSON.stringify(inviteeChain)).not.toContain(self.id)
  expect(JSON.stringify(inviteeChain)).not.toContain(titles[0])
  const full = (await invitee.call('task', null, invited)).value.data
  expect(full.task).toMatchObject({ acceptanceCriteria: '核对图例与样本单位', leadId: invitee.id })
  const started = await invitee.call('start', { expectedVersion: full.task.version }, invited)
  expect(started.status).toBe(200)
  const deliverable = await invitee.call('submit', { expectedVersion: started.value.data.version,
    summary: '提交合成样本统计图', artifactRefs: [], sources: [], }, invited)
  expect(deliverable.status).toBe(201)
  const inReview = (await a.call('task', null, invited)).value.data.task
  const accepted = await a.call('review', { expectedVersion: deliverable.value.data.version, expectedTaskVersion: inReview.version,
    revision: deliverable.value.data.revision, decision: 'accepted', comment: '通过合成验收', }, { id: deliverable.value.data.id })
  expect(accepted.status).toBe(200)
  expect(accepted.value.data.review.decision).toBe('accepted')
})

it('rechecks the owned chat source and recovers a confirmed receipt after the preview becomes stale', async () => {
  const a = await setupAssistantProject({ 'x-acceptcat-team-tree': 'preview-v1' })
  a.config.constitutionRules = true
  const { value: { data: lab } } = await a.call('createLab', { name: '合成课题组' })
  const labParams = { id: lab.id }
  const conversationId = a.own.conversation.id
  async function preview(title: string) {
    const sent = await a.send(`帮我拆分${title}的团队任务，看看课题组谁适合。`)
    const nodes = [{ kind: 'project', title, parent: null }, { kind: 'task', title: '核对样本', parent: 0 }]
    expect(await new ChatWorker(a.db, a.config, async () => projectModelResult(JSON.stringify({ nodes, recommendations: [] })),
      undefined, Date.now, undefined, async () => projectModelResult(JSON.stringify({ kind: 'handoff' }))).tick()).toBe(true)
    const turn = (await a.call('chatTurn', null, { id: sent.turn.id })).value.data
    expect(turn).toMatchObject({ status: 'succeeded', assistantReceipt: { kind: 'team_tree' } })
    return { preview: turn.assistantReceipt.preview, messageId: sent.message.id }
  }
  const withdrawn = await preview('第一份合成项目')
  const read = (preview: unknown, receiptOnly = false) => a.call('prepareTeamTaskHandoff', { preview, receiptOnly }, labParams)
  expect((await read(withdrawn.preview, true)).value.data).toEqual({ receipt: null })
  expect((await read(withdrawn.preview)).value.data).toMatchObject({ receipt: null, options: { members: [expect.objectContaining({ id: a.s.c.actor.id })] } })
  expect((await a.call('withdrawChatMessage', { expectedVersion: 1 }, { id: conversationId, messageId: withdrawn.messageId })).status).toBe(200)
  expect((await read(withdrawn.preview)).status).toBe(403)
  const assignments = [{ deliverable: '合成样本表', acceptanceCriteria: '填写缺失原因', allocation: { kind: 'self' }, dependsOn: [] }]
  expect((await a.call('confirmTeamTaskTree', { preview: withdrawn.preview, assignments }, labParams)).status).toBe(403)
  expect(a.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n).toBe(0)

  const current = await preview('第二份合成项目')
  const confirmed = await a.call('confirmTeamTaskTree', { preview: current.preview, assignments }, labParams)
  expect(confirmed.status).toBe(200)
  const [taskId] = confirmed.value.data.taskIds
  const receipt = { receipt: { kind: 'tasks', tasks: [{ id: taskId, stepIndex: 0 }] } }
  expect((await read(current.preview, true)).value.data).toEqual(receipt)
  expect((await read(current.preview)).value.data).toEqual(receipt)
  expect((await a.call('confirmTeamTaskTree', { preview: current.preview, assignments }, labParams)).value.data).toEqual(confirmed.value.data)
  const home = (await a.call('myLabs')).value.data.personalLabId
  expect((await a.call('selectLab', { labId: home })).status).toBe(200)
  expect((await read(current.preview, true)).status).toBe(404)
  expect((await a.call('selectLab', { labId: lab.id })).status).toBe(200)
  expect((await read(current.preview, true)).value.data).toEqual(receipt)
})

it.each(['default configuration', 'model ID'] as const)('prepares and confirms an existing chat handoff after changing its %s', async change => {
  const a = await setupAssistantProject({ 'x-acceptcat-team-tree': 'preview-v1' })
  a.config.constitutionRules = true
  const { value: { data: lab } } = await a.call('createLab', { name: '合成模型切换组' })
  const labParams = { id: lab.id }
  const alternative = await a.call('createPersonalModel', {
    name: 'Synthetic alternate model', provider: 'qwen', model: 'qwen-test', enabled: true, apiKey: 'synthetic-alternate-key',
  })
  expect(alternative.status).toBe(201)
  const { value: { data: settings } } = await a.call('personalModels')
  const original = settings.configurations.find((config: { isDefault: boolean }) => config.isDefault)
  expect(original.model).toBe('deepseek-flash')
  const source = await a.send('帮我拆分合成样本项目的团队任务。')
  const nodes = [{ kind: 'project', title: '合成样本项目', parent: null }, { kind: 'task', title: '核对样本', parent: 0 }]
  expect(await new ChatWorker(a.db, a.config, async () => projectModelResult(JSON.stringify({ nodes, recommendations: [] })),
    undefined, Date.now, undefined, async () => projectModelResult(JSON.stringify({ kind: 'handoff' }))).tick()).toBe(true)
  const turn = (await a.call('chatTurn', null, { id: source.turn.id })).value.data
  expect(turn).toMatchObject({ status: 'succeeded', assistantReceipt: { kind: 'team_tree' } })
  const { preview } = turn.assistantReceipt
  const changed = change === 'default configuration'
    ? await a.call('defaultPersonalModel', { expectedVersion: settings.version, configurationId: alternative.value.data.id })
    : await a.call('updatePersonalModel', {
      expectedVersion: original.version, name: original.name, provider: original.provider, model: 'deepseek-v4-pro', enabled: true,
    }, { id: original.id })
  expect(changed.status).toBe(200)

  const prepared = await a.call('prepareTeamTaskHandoff', { preview, receiptOnly: false }, labParams)
  expect(prepared.status).toBe(200)
  expect(prepared.value.data).toMatchObject({ receipt: null, options: { members: [expect.objectContaining({ id: a.s.c.actor.id })] } })
  const assignments = [{ deliverable: '合成样本表', acceptanceCriteria: '填写缺失原因', allocation: { kind: 'self' }, dependsOn: [] }]
  const confirmed = await a.call('confirmTeamTaskTree', { preview, assignments }, labParams)
  expect(confirmed.status).toBe(200)
  expect(confirmed.value.data).toMatchObject({ created: 2, taskIds: [expect.any(String)] })
})

it('prepares explicit chat handoff dependencies and applies only the confirmed edits', async () => {
  const headers: Record<string, string> = { 'x-acceptcat-team-tree': 'preview-v1' }
  const a = await setupAssistantProject(headers)
  a.config.constitutionRules = true
  const { value: { data: lab } } = await a.call('createLab', { name: '合成礼仪课题组' })
  const labParams = { id: lab.id }
  const sent = await a.send('帮我拆分合成会务项目的团队任务，先整理礼仪，再写通知和会务稿。另核对通讯录。')
  const nodes = [
    { kind: 'project', title: '合成会务项目', parent: null },
    { kind: 'task', title: '整理礼仪', parent: 0 },
    { kind: 'task', title: '写通知', parent: 0, dependsOn: [1] },
    { kind: 'task', title: '写会务稿', parent: 0, dependsOn: [1] },
    { kind: 'task', title: '核对通讯录', parent: 0 },
  ]
  await new ChatWorker(a.db, a.config, async () => projectModelResult(JSON.stringify({ nodes, recommendations: [] })),
    undefined, Date.now, undefined, async () => projectModelResult(JSON.stringify({ kind: 'handoff' }))).tick()
  const turn = (await a.call('chatTurn', null, { id: sent.turn.id })).value.data
  expect(turn).toMatchObject({ status: 'succeeded', assistantReceipt: { kind: 'team_tree' } })
  const { preview } = turn.assistantReceipt
  expect(preview.nodes).toEqual(nodes.map(({ kind, title, parent }) => ({ kind, title, parent, existingId: null })))
  const lookup = (proposal = preview, receiptOnly = false) => a.call('prepareTeamTaskHandoff', { preview: proposal, receiptOnly }, labParams)
  const legacy = await lookup()
  expect(legacy.status).toBe(200)
  expect(legacy.value.data.options).not.toHaveProperty('suggestedDependencies')

  headers[teamHandoffCapabilityHeader] = teamHandoffCapabilityVersion
  const prepared = await lookup()
  expect(prepared.status).toBe(200)
  expect(prepared.value.data.options.suggestedDependencies).toEqual([[], [0], [0], []])
  expect((await lookup(preview, true)).value.data).toEqual({ receipt: null })
  expect(a.db.prepare('SELECT count(*) AS n FROM team_task_nodes').get()?.n).toBe(0)
  expect(a.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n).toBe(0)

  const [payload, signature] = preview.token.split('.')
  const tampered = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  tampered.handoff.suggestedDependencies[2] = [1]
  const changedToken = `${Buffer.from(JSON.stringify(tampered)).toString('base64url')}.${signature}`
  expect((await lookup({ ...preview, token: changedToken })).status).toBe(403)

  const assignments = [[], [0], [], []].map(dependsOn => ({
    deliverable: '合成材料', acceptanceCriteria: '检查完整性', allocation: { kind: 'self' }, dependsOn,
  }))
  const confirmed = await a.call('confirmTeamTaskTree', { preview, assignments }, labParams)
  expect(confirmed.status).toBe(200)
  const [etiquette, notice, script, directory] = confirmed.value.data.taskIds
  const dependencies = async (id: string) => (await a.call('task', null, { id })).value.data.task.dependencies
  expect(await dependencies(notice)).toEqual([{ taskId: etiquette, kind: 'accepted_deliverable', requiredRevision: null }])
  expect(await dependencies(script)).toEqual([])
  expect(await dependencies(directory)).toEqual([])
})

it('accepts only distinct prerequisite tasks that precede the dependent task in the same branch', () => {
  const nodes = [
    { kind: 'project', title: '甲项目', parent: null },
    { kind: 'task', title: '甲任务', parent: 0 },
    { kind: 'project', title: '乙项目', parent: null },
    { kind: 'task', title: '乙任务', parent: 2 },
    { kind: 'task', title: '丙任务', parent: 2 },
  ]
  expect(TeamTreePlan.safeParse({ nodes }).success).toBe(true)
  const withDependencies = (index: number, dependsOn: number[]) => TeamTreePlan.safeParse({
    nodes: nodes.map((node, position) => index === position ? { ...node, dependsOn } : node),
  }).success
  expect(withDependencies(4, [3])).toBe(true)
  expect(withDependencies(2, [1])).toBe(false) // Dependent is a project.
  expect(withDependencies(4, [1])).toBe(false) // Cross-project.
  expect(withDependencies(4, [2])).toBe(false) // Prerequisite is a project.
  expect(withDependencies(4, [3, 3])).toBe(false)
  expect(withDependencies(3, [4])).toBe(false)
  expect(withDependencies(4, [4])).toBe(false)
  expect(withDependencies(4, [9])).toBe(false)
})
