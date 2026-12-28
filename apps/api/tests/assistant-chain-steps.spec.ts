import { expect, it } from 'vitest'
import { setupAssistantProject } from './helpers/assistant-project-fixture.js'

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
