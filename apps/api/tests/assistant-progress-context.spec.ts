import { afterEach, expect, it } from 'vitest'
import { routes, type ChatMessage, type PersonalWorkTask, type RequestFor } from '@research-agent-platform/contracts'
import { loadAssistantProgressContext, assistantProgressEvidenceRef } from '../src/assistant-progress-context.js'
import { handleAssistantMemory } from '../src/assistant-memories.js'
import { ChatService } from '../src/chat.js'
import { linkMessageReply } from '../src/chat-message-actions.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase } from '../src/database.js'
import { serviceFor } from '../src/execution-worker.js'
import { createProgress } from '../src/task-progress.js'
import { createTopic, applyTopicPatch } from '../src/assistant-topics.js'
import { workspaceHandle } from '../src/workspace.js'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()))
const request = { params: {}, query: {}, headers: {}, body: {} }
const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }

function setup() {
  const db = openDatabase(':memory:', true)
  cleanups.push(() => db.close())
  migrate(db)
  db.exec(`INSERT INTO labs VALUES ('home','Private'),('peer','Team colleague'),('lab','Team'),('other','Other team');
    INSERT INTO members(id,lab_id,display_name) VALUES ('owner','home','Owner'),('peer','peer','Colleague');
    INSERT INTO auth_accounts VALUES ('owner','owner','unused',0),('peer','peer','unused',0);
    INSERT INTO personal_spaces VALUES ('home','owner'),('peer','peer');
    INSERT INTO lab_memberships(lab_id,member_id,status,joined_at) VALUES
      ('lab','owner','active','2026-01-01T00:00:00Z'),('lab','peer','active','2026-01-01T00:00:00Z'),
      ('other','owner','active','2026-01-01T00:00:00Z');
    INSERT INTO member_lab_contexts(member_id,lab_id) VALUES ('owner','lab');`)
  const config = readConfig({ NODE_ENV: 'test', APP_ORIGIN: 'http://127.0.0.1:4480' })
  const chat = new ChatService(serviceFor(db, 'owner', config).c, config)
  const team = serviceFor(db, 'owner', config, 'lab').c
  const peer = serviceFor(db, 'peer', config, 'lab').c
  chat.ensureContacts()
  const { conversation, agent } = routes.personalConversation.response.parse(chat.handle('personalConversation', request)).data
  const now = Date.now() + 5000
  const at = new Date(now).toISOString()
  const read = (time = now, excludeMessageId?: string) => loadAssistantProgressContext(chat, conversation.id, agent.id, time, { excludeMessageId })
  const todo = (title: string, viewer = chat) =>
    (workspaceHandle(viewer, 'createPersonalTodo', { ...request, body: { title } }) as { data: PersonalWorkTask }).data
  const send = (text: string, origin: ChatMessage['origin'] = 'human') => chat.message(conversation.id, {
    text, origin, senderContactId: origin === 'human' ? chat.human().id : agent.id, turnId: null,
    resources: [], mentions: [], actionIds: [],
  })
  const synopsis = (title: string, allocation: RequestFor<'createPlan'>['body']['proposedItems'][number]['allocation'], lead = team) => {
    const plan = routes.createPlan.response.parse(lead.handlers.createPlan({ ...request, body: {
      labId: 'lab', goal: 'Synthetic work plan', unresolvedQuestions: [],
      proposedItems: [{ id: 'step', title, goal: 'Review the figures', deliverable: 'Summary for review',
        acceptanceCriteria: 'Label both axes', allocation, dependencies: [], schedule, inputArtifactIds: [], budget: null }],
    } })).data
    return routes.confirmPlan.response.parse(lead.handlers.confirmPlan({ ...request, params: { id: plan.id },
      body: { expectedVersion: plan.version },
    })).data.taskIds[0]!
  }
  return { db, config, chat, team, peer, agent, conversation, read, now, at, todo, send, synopsis }
}

it('reads undated personal tasks and selected team work using draft and task authorization', () => {
  const s = setup()
  const active = s.todo('Undated personal notes')
  const source = s.send('Outline the obsolete chapter')
  const stopped = s.todo('Obsolete chapter')
  s.db.prepare("UPDATE personal_work_tasks SET status='cancelled',document=json_set(document,'$.sourceMessageId',?) WHERE id=?").run(source.id, stopped.id)
  s.todo('Private peer notes', new ChatService(s.peer, s.config))
  s.todo('API key is synthetic secret')
  const draft = JSON.stringify({ goal: null, deliverable: null, acceptanceCriteria: null, memberId: null, deadline: null })
  const nodes = [
    ['project', 'lab', null, 'project', 'Review figures', null, 'owner'],
    ['draft', 'lab', 'project', 'task', 'Undated draft', draft, 'owner'],
    ['linked', 'lab', 'project', 'task', 'Peer draft', draft, 'peer'],
    ['empty', 'lab', null, 'project', 'Empty owned project', null, 'owner'],
    ['other', 'other', null, 'task', 'Other team draft', draft, 'owner'],
  ] as const
  for (const node of nodes) {
    s.db.prepare(`INSERT INTO team_task_nodes(id,lab_id,parent_id,kind,title,draft,created_by,created_at,version)
      VALUES (?,?,?,?,?,?,?,?,1)`).run(...node, s.at)
  }
  const assigned = s.synopsis('Assigned analysis', { kind: 'invitation', memberId: 'peer' })
  const offer = s.db.prepare('SELECT id,version FROM assignments WHERE task_id=?').get(assigned)!
  s.peer.handlers.invitationDecision({ ...request, params: { id: String(offer.id) }, body: {
    expectedVersion: Number(offer.version), expectedTaskVersion: 1, decision: 'accepted', comment: null,
  } })
  createProgress(s.db, 'team', assigned, 'peer', { text: 'Both axes labeled', references: [] })
  createProgress(s.db, 'personal', active.id, 'owner', { text: 'Notes are sorted', references: [] })
  const claimable = s.synopsis('Visible unrelated task', { kind: 'claim', audience: 'lab_members', summary: 'Claim summary' }, s.peer)
  createProgress(s.db, 'team', claimable, 'peer', { text: 'Never disclose this progress', references: [] })

  const first = s.read()
  expect(first.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ ref: assistantProgressEvidenceRef('owner', 'personal_task', active.id),
      title: 'Undated personal notes', kind: 'personal_task', dueDate: undefined,
      progress: [expect.objectContaining({ text: 'Notes are sorted' })] }),
    expect.objectContaining({ title: 'Undated draft', projectTitle: 'Review figures', status: 'draft', assignment: 'unassigned' }),
    expect.objectContaining({ title: 'Empty owned project', kind: 'team_project' }),
    expect.objectContaining({ title: 'Assigned analysis', assignment: 'other', progress: [expect.objectContaining({ text: 'Both axes labeled' })] }),
    expect.objectContaining({ kind: 'private_chat', text: 'Outline the obsolete chapter', status: 'context' }),
  ]))
  for (const hidden of ['Obsolete chapter', 'Private peer notes', 'API key is synthetic secret', 'Peer draft', 'Other team draft', 'Visible unrelated task'])
    expect(first.evidence.some(item => item.title === hidden)).toBe(false)
  expect(s.read(s.now + 60_000).fingerprint).toBe(first.fingerprint)

  s.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id='owner'").run(assigned)
  expect(s.read().evidence.some(item => item.title === 'Assigned analysis')).toBe(false)
  expect(s.read().fingerprint).not.toBe(first.fingerprint)
  s.db.exec("UPDATE lab_memberships SET status='removed' WHERE lab_id='lab' AND member_id='owner'")
  expect(s.read().evidence.filter(item => ['team_task', 'team_project'].includes(item.kind))).toEqual([])
})

it('relates an old standalone question to a current authorized submission and stops when it is resolved', () => {
  const s = setup()
  const taskId = s.synopsis('Matched control run', { kind: 'self' })
  const initial = s.team.task(taskId)
  s.team.handlers.start({ ...request, params: { id: taskId }, body: { expectedVersion: initial.version } })
  const question = 'Does the matched control run explain the small-sample anomaly?'
  const source = s.chat.message(s.conversation.id, { text: question, origin: 'human', senderContactId: s.chat.human().id,
    turnId: null, resources: [{ kind: 'task', ref: { id: taskId, version: s.team.task(taskId).version } }], mentions: [], actionIds: [] })
  const topic = createTopic(s.chat, { assistantId: s.agent.id, title: 'Small-sample anomaly', summary: 'Synthetic experiment',
    add: [{ section: 'open_question', text: question, sourceMessageId: source.id }] }, 'owner', { owner: true })
  const entry = s.db.prepare("SELECT id FROM assistant_topic_entries WHERE topic_id=? AND section='open_question'").get(topic.id)!
  s.db.prepare("UPDATE assistant_topic_entries SET updated_at='2025-01-01T00:00:00Z' WHERE id=?").run(entry.id!)
  const topicRef = assistantProgressEvidenceRef('owner', 'memory', String(entry.id)), taskRef = assistantProgressEvidenceRef('owner', 'team_task', taskId)
  const selected = () => s.read().evidence.find(item => item.ref === topicRef)
  expect(selected()).toMatchObject({ text: question, relatedTaskRefs: [taskRef] })
  const before = s.read()
  const { data: delivery } = routes.submit.response.parse(s.team.handlers.submit({ ...request, params: { id: taskId }, body: {
    expectedVersion: s.team.task(taskId).version, summary: 'New matched control data', artifactRefs: [], sources: [],
  } }))
  expect(s.read().fingerprint).not.toBe(before.fingerprint)
  expect(s.read().evidence.find(item => item.ref === taskRef)).toMatchObject({ taskDelivery: {
    revision: delivery.revision, status: 'submitted', summary: delivery.summary,
  } })

  s.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id='owner'").run(taskId)
  expect(s.read().evidence.some(item => item.ref === taskRef)).toBe(false)
  expect(selected()).toBeUndefined()
  expect(JSON.stringify(s.read())).not.toContain(delivery.summary)
  s.db.prepare("UPDATE task_access SET access='full' WHERE task_id=? AND member_id='owner'").run(taskId)
  const submitted = s.send('The data is submitted.')
  linkMessageReply(s.chat, submitted.id, source.id)
  expect(selected()).toMatchObject({ text: question })
  const closed = s.send('The question is resolved.')
  linkMessageReply(s.chat, closed.id, source.id)
  expect(selected()).toBeUndefined()
  applyTopicPatch(s.chat, { topicId: topic.id, baseVersion: topic.version, body: { retire: [{ id: 'q1', resolution: 'done' }] } }, { agent: 'assistant' })
  expect(selected()).toBeUndefined()
  expect(s.read().evidence.find(item => item.ref === taskRef)?.taskDelivery?.summary).toBe(delivery.summary)
})

it('uses eligible private chat, prior outreach and replies, and discards withdrawn or revoked sources', () => {
  const s = setup()
  const source = s.send('Group meeting poster still needs the sample count.')
  s.send('My phone number is +86 12345678901.')
  const old = s.send('Would a separate sample-count label help?', 'service')
  s.db.prepare('INSERT INTO assistant_proactive_deliveries VALUES (?,?,?,?,?,?)')
    .run('owner', 'outreach:synthetic', '2026-01-01', s.at, source.id, old.id)
  const research = s.send('A formerly readable team result changed.', 'service')
  s.db.prepare('INSERT INTO assistant_proactive_deliveries VALUES (?,?,?,?,?,?)')
    .run('owner', 'research-decision:synthetic', '2026-01-03', s.at, source.id, research.id)
  const selected = assistantProgressEvidenceRef('owner', 'private_chat', source.id)
  const beforeSend = s.read()
  const recent = s.send('The group meeting poster could include the count in the caption.', 'service')
  s.db.prepare('INSERT INTO assistant_proactive_deliveries VALUES (?,?,?,?,?,?)')
    .run('owner', 'progress:synthetic', '2026-01-02', s.at, source.id, recent.id)
  s.db.prepare(`INSERT INTO assistant_progress_deliveries(message_id,member_id,conversation_id,assistant_id,evidence_refs,
    context_fingerprint,authority_fingerprint,text_fingerprint,reviewed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(recent.id, 'owner', s.conversation.id, s.agent.id, JSON.stringify([selected]), 'context', 'authority', 'text', s.now, s.at)
  expect(s.read().evidence.some(item=>item.ref===assistantProgressEvidenceRef('owner','outreach',recent.id))).toBe(false)
  s.db.prepare("UPDATE im_message_outbox SET status='sent' WHERE message_id=?").run(recent.id)
  expect(s.read(s.now, recent.id).fingerprint).toBe(beforeSend.fingerprint)
  const reply = s.send('No need to follow up on the poster now.')
  linkMessageReply(s.chat, reply.id, recent.id)

  const remember = (topic: string, summary: string, status: 'open' | 'dropped') => handleAssistantMemory(
    s.chat, 'createAssistantMemory', { ...request, body: {
      topic, summary, type: 'commitment', payload: { type: 'commitment', what: summary, state: status },
      source: { kind: 'message', id: source.id },
    } },
  )
  remember('Sample count', 'Check the sample count beside the poster label.', 'open')
  remember('Unused idea', 'This commitment was dropped.', 'dropped')

  const context = s.read()
  const recentRef = assistantProgressEvidenceRef('owner', 'outreach', recent.id)
  expect(context.evidence.filter(item => item.kind === 'outreach')).toHaveLength(3)
  expect(context.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'outreach', ref: recentRef, subjectRefs: [selected], text: undefined }),
    expect.objectContaining({ kind: 'outreach', ref: assistantProgressEvidenceRef('owner', 'outreach', research.id), text: undefined }),
    expect.objectContaining({ speaker: 'owner', text: reply.text, replyToRef: recentRef }),
    expect.objectContaining({ kind: 'memory', title: 'Sample count', status: 'commitment' }),
  ]))
  expect(context.evidence.some(item => item.title === 'Unused idea' || item.text?.includes('12345678901'))).toBe(false)
  expect(s.read(s.now, recent.id).evidence.some(item => item.ref === recentRef)).toBe(false)

  s.db.prepare('INSERT INTO chat_message_retractions VALUES (?,?,?)').run(source.id, 'owner', s.at)
  const after = s.read()
  expect(after.evidence.some(item => item.title === 'Sample count' || item.ref === selected || item.text === old.text)).toBe(false)
  expect(after.evidence.find(item => item.ref === recentRef)?.subjectRefs).toEqual([])
  expect(after.fingerprint).not.toBe(context.fingerprint)
})
