import { expect, it } from 'vitest'
import { recordAssistantProactiveDelivery } from '../src/assistant-greetings.js'
import { assistantProgressEvidenceRef, loadAssistantProgressContext } from '../src/assistant-progress-context.js'
import { assistantProgressPolicy, progressScope } from '../src/assistant-progress-policy.js'
import { migrate, transaction } from '../src/database.js'
import { setupAssistantProject } from './helpers/assistant-project-fixture.js'
import { rewindProgressPolicyMigrations } from './helpers/legacy-companion-migrations.js'

it('preserves an upgraded greeting opt-out and allows independent task-only follow-up', async () => {
  const f = await setupAssistantProject()
  const memberId = f.s.c.actor.id
  const old = (await f.call('assistantProactiveSettings')).value.data
  const off = await f.call('updateAssistantProactiveSettings', { mode: 'off', learnFromChat: false, expectedVersion: old.version })
  expect(off.status).toBe(200)
  f.db.exec(rewindProgressPolicyMigrations)
  migrate(f.db)
  const contextual = await f.call('updateAssistantProactiveSettings', { mode: 'contextual', learnFromChat: true,
    expectedVersion: off.value.data.version })
  expect(contextual.status).toBe(200)
  expect((await f.call('assistantProgressPolicy')).value.data.enabled).toBe(false)

  const greetingOff = await f.call('updateAssistantProactiveSettings', { mode: 'off', learnFromChat: false,
    expectedVersion: contextual.value.data.version })
  expect(greetingOff.status).toBe(200)
  const task = (await f.call('createPersonalTodo', { title: 'Verify calibration worksheet' })).value.data
  const privateText = 'The private chat contains a remark about Friday lunch.'
  f.s.message(f.own.conversation.id, { origin: 'human', senderContactId: f.s.human().id, text: privateText,
    mentions: [], resources: [], actionIds: [], turnId: null })
  const at = Date.now()
  const focus = { kind: 'personal_task', id: task.id, until: new Date(at + 60_000).toISOString() }
  const save = await f.call('saveAssistantProgressPolicy', { expectedVersion: 0, enabled: true, intensity: 'quiet', focus,
    timeZone: 'UTC', quietHours: null })
  expect(save.status).toBe(200)
  expect(save.value.data).toMatchObject({ enabled: true, modelStatus: 'ready', includeChat: false,
    intensity: 'quiet', focus, focusTitle: task.title })
  const read = (time: number) => {
    const { includeChat, focus } = assistantProgressPolicy(f.db, memberId, time)
    return loadAssistantProgressContext(f.s, f.own.conversation.id, f.own.agent.id, time, { includeChat, focus })
  }
  const context = read(Date.now())
  expect(context.evidence).toEqual([expect.objectContaining({ title: task.title, kind: 'personal_task', focused: true })])
  expect(JSON.stringify(context)).not.toContain(privateText)
  expect(read(at + 60_001).evidence[0]?.focused).toBeUndefined()

  const learningOn = await f.call('updateAssistantProactiveSettings', { mode: 'off', learnFromChat: true,
    expectedVersion: greetingOff.value.data.version })
  expect(learningOn.status).toBe(200)
  expect((await f.call('assistantProgressPolicy')).value.data).toMatchObject({ enabled: true, includeChat: true })
  expect(read(Date.now()).evidence.some(item => item.kind === 'private_chat' && item.text === privateText)).toBe(true)

  const disabled = await f.call('saveAssistantProgressPolicy', { expectedVersion: save.value.data.version, enabled: false,
    intensity: 'balanced', focus: null, timeZone: 'UTC', quietHours: null })
  expect(disabled.status).toBe(200)
  expect((await f.call('assistantProgressPreferences')).value.data).toEqual({ enabled: false,
    version: disabled.value.data.version, quietHours: null, timeZone: 'UTC' })
})

it('exposes the missing or disabled model reason and hides an expired or inaccessible focus', async () => {
  const f = await setupAssistantProject()
  const at = Date.now()
  const task = (await f.call('createPersonalTodo', { title: 'Read the worksheet' })).value.data
  const focus = { kind: 'personal_task', id: task.id, until: new Date(at + 60_000).toISOString() }
  const body = { enabled: true, intensity: 'active', focus, timeZone: 'UTC', quietHours: null, expectedVersion: 0 }
  expect((await f.call('saveAssistantProgressPolicy', { ...body, focus: { ...focus, id: 'other-task' } })).status).toBe(404)
  expect((await f.call('saveAssistantProgressPolicy', { ...body, focus: { ...focus, until: new Date(at - 1).toISOString() } })).status).toBe(400)
  expect((await f.call('saveAssistantProgressPolicy', body)).status).toBe(200)

  f.db.prepare('UPDATE personal_model_configurations SET enabled=0 WHERE member_id=?').run(f.s.c.actor.id)
  expect((await f.call('assistantProgressPolicy')).value.data).toMatchObject({ modelStatus: 'model_disabled', focus })
  f.db.prepare('UPDATE personal_model_settings SET default_configuration_id=NULL WHERE member_id=?').run(f.s.c.actor.id)
  f.db.prepare('UPDATE assistant_progress_preferences SET focus_until=? WHERE member_id=?').run(new Date(at - 1).toISOString(), f.s.c.actor.id)
  expect((await f.call('assistantProgressPolicy')).value.data).toMatchObject({ modelStatus: 'model_missing', focus: null, focusTitle: null })
})

it('stops the subject of an explicit reply and resumes it only for new facts', async () => {
  const f = await setupAssistantProject()
  const memberId = f.s.c.actor.id
  const target = (await f.call('createPersonalTodo', { title: 'Revise the chart title' })).value.data
  const other = (await f.call('createPersonalTodo', { title: 'Verify the units' })).value.data
  const recorded = transaction(f.db, () => {
    const message = f.s.message(f.own.conversation.id, { origin: 'service', senderContactId: f.own.agent.id,
      text: 'Do you need help revising the chart title?', mentions: [], resources: [], actionIds: [], turnId: null })
    const now = Date.parse(message.createdAt)
    recordAssistantProactiveDelivery(f.db, f.config, memberId, message.createdAt.slice(0, 10), now, message.id)
    f.db.prepare(`INSERT INTO assistant_progress_deliveries(message_id,member_id,conversation_id,assistant_id,evidence_refs,
      context_fingerprint,authority_fingerprint,text_fingerprint,reviewed_at,created_at,subject_key) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(message.id, memberId, f.own.conversation.id, f.own.agent.id,
        JSON.stringify([assistantProgressEvidenceRef(memberId, 'personal_task', target.id)]), 'stored', 'stored', 'stored',
        now, message.createdAt, `personal_task:${target.id}`)
    f.db.prepare("UPDATE im_message_outbox SET status='mirrored' WHERE message_id=?").run(message.id)
    return message
  })
  const command = (text: string) => f.call('agentChatMessage', { text, replyToMessageId: recorded.id }, { id: f.own.conversation.id })
  const refused = await command('这件事不要再跟进了。')
  expect(refused.status).toBe(201)
  expect(refused.value.data.turn.status).toBe('succeeded')
  expect(progressScope(f.db, memberId, 'personal_task', target.id)).toMatchObject({ refused: true, reduced: true })
  const read = () => loadAssistantProgressContext(f.s, f.own.conversation.id, f.own.agent.id, Date.now(), { includeChat: false })
  expect(read().evidence.map(item => item.title)).toEqual([other.title])

  expect((await command('恢复跟进这件事。')).value.data.turn.status).toBe('succeeded')
  const resumed = read()
  const source = resumed.sources?.[assistantProgressEvidenceRef(memberId, 'personal_task', target.id)]
  expect(source?.resumedAt).toBeGreaterThan(Date.parse(target.updatedAt))
  expect(progressScope(f.db, memberId, 'personal_task', target.id)).toMatchObject({ refused: false, reduced: false })
})

it('cancels an outstanding wait when the owner explicitly rejects its quoted source', async () => {
  const f = await setupAssistantProject()
  const memberId = f.s.c.actor.id
  const conversationId = f.own.conversation.id
  const source = f.s.message(conversationId, { origin: 'human', senderContactId: f.s.human().id,
    text: 'Could the calibration method affect the control results?', mentions: [], resources: [], actionIds: [], turnId: null })
  const ref = assistantProgressEvidenceRef(memberId, 'private_chat', source.id)
  f.db.prepare(`INSERT INTO assistant_progress_waits(member_id,conversation_id,evidence_ref,event_evidence_ref,event_kind,
    source_hints,created_at,message_sequence) VALUES (?,?,?,?,'issue_change',?,?,?)`)
    .run(memberId, conversationId, ref, ref, JSON.stringify([{ messageId: source.id }]), Date.parse(source.createdAt), source.sequence)
  const reply = await f.call('agentChatMessage', { text: '请不要再提这件事。', replyToMessageId: source.id }, { id: conversationId })
  expect(reply.status).toBe(201)
  expect(reply.value.data.turn.status).toBe('succeeded')
  expect(f.db.prepare('SELECT 1 FROM assistant_progress_waits WHERE member_id=?').get(memberId)).toBeUndefined()
  expect(loadAssistantProgressContext(f.s, conversationId, f.own.agent.id, Date.now()).evidence.some(item => item.ref === ref)).toBe(false)
})
