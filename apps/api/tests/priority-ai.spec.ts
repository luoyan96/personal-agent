import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { provisionTestAccounts } from '../src/auth.js'
import { ChatService } from '../src/chat.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed, transaction } from '../src/database.js'
import { serviceFor, type ModelCall } from '../src/execution-worker.js'
import { revokeMemory, saveMemory } from '../src/personal-memories.js'
import { runPersonalModel } from '../src/personal-models.js'
import { preparePriorityAI, priorityAIBatchLimit, priorityAIContexts, priorityCalendarDay, suggestPriorities, type PriorityAIFeedback, type PriorityAIItem } from '../src/priority-ai.js'
import { writeScopedMemory } from '../src/scoped-memory-context.js'

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
const modelResult = (text: string) => ({ text, failure: null, inputTokens: 100, outputTokens: 100, elapsedMs: 10 })
const item = (cardId: string, title = 'Prepare NEBULA-81 calibration', overrides: Partial<PriorityAIItem> = {}): PriorityAIItem => ({
  cardId, taskId: cardId, source: 'personal_task', title, goal: null, dueDate: '2026-12-21', status: 'ready', progressLabel: '尚未开始', version: 1, ...overrides,
})
const suggestion = (index: number) => ({ index, quadrant: 'urgent_important', estimatedMinutes: 90, importance: 'goal', urgency: 'deadline' })

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'priority-ai-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const keyfile = join(root, 'test.key')
  writeFileSync(keyfile, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: keyfile, BLOB_ROOT: join(root, 'memory'), DATABASE_PATH: join(root, 'db.sqlite') })
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(id => ({ memberId: `member_${id}`, username: `fixture_${id}`, password: 'FixedSyntheticPassword123!' })))
  const service = (id: 'A' | 'B') => new ChatService(serviceFor(db, `member_${id}`, config).c, config)
  const owner = service('A'), other = service('B')
  const model = (s: ChatService, id: string) => transaction(db, () => runPersonalModel(db, s.c.actor, 'createPersonalModel', {
    body: { name: '合成模型', provider: 'qwen', model: 'synthetic-chat', enabled: true, apiKey: `synthetic-priority-${id}-key` },
    params: {}, query: {}, headers: { 'Idempotency-Key': randomUUID() },
  } as never, config))
  model(owner, 'A')
  return { db, config, owner, other, model, prepare: (items: PriorityAIItem[], feedback: Parameters<typeof preparePriorityAI>[4] = []) => preparePriorityAI(db, owner.c.actor, config, items, feedback) }
}

it('uses the owned configured model, confirmed preference and explicit correction examples; revocation fences context', async () => {
  const f = await fixture()
  const preference = saveMemory(f.owner, { topic: '优先级', content: 'Prioritize synthetic marker OWNER_PREF over routine tasks.', scope: 'general' })
  transaction(f.db, () => writeScopedMemory(f.owner, 'personal', undefined, { title: '长期目标', text: 'Synthetic GOAL_CONTEXT marker.', kind: 'decision', status: 'active' }, randomUUID()))
  saveMemory(f.owner, { topic: '候选优先级', content: 'Prioritize CANDIDATE_PRIVATE.', scope: 'general' }, 'inferred')
  saveMemory(f.other, { topic: '优先级', content: 'Prioritize OTHER_OWNER_PRIVATE.', scope: 'general' })
  const active = item('actual'), correction = { ...item('corrected', 'NEBULA-81 calibration notes'), quadrant: null, estimatedMinutes: 45 }
  const snapshot = f.prepare([active], [correction])
  const call: ModelCall = async (input, signal, credential) => {
    expect(signal.aborted).toBe(false)
    expect(input.provider).toBe('qwen')
    expect(input.model).toBe('synthetic-chat')
    expect(credential.apiKey).toBe('synthetic-priority-A-key')
    expect(input.prompt).not.toContain(credential.apiKey)
    expect(input.prompt).toContain('OWNER_PREF')
    expect(input.prompt).toContain('GOAL_CONTEXT')
    expect(input.prompt).not.toMatch(/CANDIDATE_PRIVATE|OTHER_OWNER_PRIVATE/)
    expect(JSON.parse(input.prompt).items[0].ownerCorrections).toEqual([expect.objectContaining({ cardId: 'corrected', quadrant: null, estimatedMinutes: 45 })])
    return modelResult(JSON.stringify([suggestion(0)]))
  }
  expect(await suggestPriorities(snapshot, undefined, call)).toEqual({ status: 'model', suggestions: [{ cardId: 'actual', quadrant: 'urgent_important', estimatedMinutes: 90, reason: expect.stringContaining('截止日期') }] })
  expect(f.prepare([active, item('another')], [correction]).itemContextFingerprints.get(active.cardId)).toBe(snapshot.itemContextFingerprints.get(active.cardId))
  revokeMemory(f.owner, preference.id)
  const after = f.prepare([active], [correction])
  expect(after.prompt).not.toContain('OWNER_PREF')
  expect(after.fingerprint).not.toBe(snapshot.fingerprint)
  expect(after.itemContextFingerprints.get(active.cardId)).not.toBe(snapshot.itemContextFingerprints.get(active.cardId))
  expect(after.itemImportanceFingerprints.get(active.cardId)).not.toBe(snapshot.itemImportanceFingerprints.get(active.cardId))
  expect(f.prepare([active], []).itemImportanceFingerprints.get(active.cardId)).not.toBe(after.itemImportanceFingerprints.get(active.cardId))
  expect(f.prepare([active], [{ ...correction, quadrant: 'urgent_not_important' }]).fingerprint).not.toBe(after.fingerprint)
  expect(f.prepare([{ ...active, progressLabel: '50%', version: 2 }], [correction]).fingerprint).not.toBe(after.fingerprint)
})

it('selects repeated similar corrections including completed work and keeps importance stable across urgency changes', async () => {
  const f = await fixture()
  const target = item('calibration'), unrelated = item('admin', 'Submit transport reimbursement')
  const historical: PriorityAIFeedback[] = [
    { ...item('old', 'NEBULA-81 calibration table', { status: 'completed' }), quadrant: 'important_not_urgent', estimatedMinutes: 60, correctedAt: '2026-11-20T02:00:00Z' },
    { ...item('recent', 'NEBULA-81 calibration report'), quadrant: 'urgent_important', estimatedMinutes: 90, correctedAt: '2026-12-20T02:00:00Z' },
    { ...item('unrelated', 'Unrelated reimbursement expense'), quadrant: 'neither', estimatedMinutes: 10 },
    { ...target, quadrant: 'neither', estimatedMinutes: 10 },
  ]
  const snapshot = f.prepare([target], historical)
  expect(JSON.parse(snapshot.prompt).items[0].ownerCorrections).toEqual([
    expect.objectContaining({ cardId: 'recent', quadrant: 'urgent_important', correctedAt: historical[1]!.correctedAt }),
    expect.objectContaining({ cardId: 'old', currentStatus: 'completed', quadrant: 'important_not_urgent' }),
  ])
  const context = priorityAIContexts(f.db, f.owner.c.actor, f.config, [target, unrelated], historical)
  const before = context.itemImportanceFingerprints.get(target.cardId)
  expect(before).toBe(snapshot.itemImportanceFingerprints.get(target.cardId))
  const progressed = f.prepare([{ ...target, progressLabel: '75%', dueDate: '2026-12-31', version: 2 }], historical)
  expect(progressed.itemImportanceFingerprints.get(target.cardId)).toBe(before)
  expect(progressed.fingerprint).not.toBe(snapshot.fingerprint)
  const updated = historical.map(example => example.cardId === 'old' ? { ...example, quadrant: 'neither' as const } : example)
  const after = priorityAIContexts(f.db, f.owner.c.actor, f.config, [target, unrelated], updated)
  expect(after.itemImportanceFingerprints.get(target.cardId)).not.toBe(before)
  expect(after.itemImportanceFingerprints.get(unrelated.cardId)).toBe(context.itemImportanceFingerprints.get(unrelated.cardId))
  const today = priorityAIContexts(f.db, f.owner.c.actor, f.config, [target], historical, Date.parse('2026-12-20T14:00:00Z'))
  const tomorrow = priorityAIContexts(f.db, f.owner.c.actor, f.config, [target], historical, Date.parse('2026-12-20T17:00:00Z'))
  expect(tomorrow.itemImportanceFingerprints.get(target.cardId)).toBe(today.itemImportanceFingerprints.get(target.cardId))
  expect(tomorrow.itemContextFingerprints.get(target.cardId)).not.toBe(today.itemContextFingerprints.get(target.cardId))
})

it('only reads authorized current project knowledge and authoritative team schedule, then drops it after source revocation', async () => {
  const f = await fixture()
  const schedule = { suggested: null, committed: null, checkpoint: null, estimatedHumanHours: 6, hardDeadline: { value: { kind: 'date' as const, date: '2026-12-21', timezone: 'Asia/Shanghai' }, source: 'user' as const, confirmed: true } }
  const plan = f.owner.c.handlers.createPlan({ params: {}, query: {}, headers: {}, body: { labId: 'lab_synthetic', goal: 'NEBULA-81 project', proposedItems: ['source', 'current'].map(id => ({ id, title: id, goal: 'NEBULA-81 calibration', deliverable: 'Table', acceptanceCriteria: 'Cite evidence', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null })), unresolvedQuestions: [] } }) as { data: { id: string } }
  f.owner.c.handlers.confirmPlan({ params: { id: plan.data.id }, query: {}, headers: {}, body: { expectedVersion: 1 } })
  const [source, current] = f.db.prepare('SELECT id FROM tasks WHERE plan_id=? ORDER BY id').all(plan.data.id).map(row => String(row.id)) as [string, string]
  transaction(f.db, () => writeScopedMemory(f.owner, 'project', source, { title: 'NEBULA-81 calibration', text: 'Synthetic PROJECT_MARKER informs the deadline and sequence.', kind: 'decision', status: 'active' }, randomUUID()))
  const active = item('team', 'Prepare NEBULA-81 calibration', { taskId: current, source: 'research_task' })
  const before = f.prepare([active])
  expect(before.prompt).toContain('PROJECT_MARKER')
  const facts = JSON.parse(before.prompt).items[0].teamFacts
  expect(facts.schedule).toMatchObject({ estimatedHumanHours: 6, hardDeadline: { confirmed: true } })
  expect(facts.planGoal).toBe('NEBULA-81 project')
  const archived: PriorityAIFeedback = { ...item('source', 'NEBULA-81 calibration SOURCE_PRIVATE', { source: 'research_task', taskId: source, status: 'completed' }), quadrant: 'important_not_urgent', estimatedMinutes: 30 }
  expect(f.prepare([active], [archived]).prompt).toContain('SOURCE_PRIVATE')
  const personal = item('personal')
  expect(f.prepare([personal], [archived]).prompt).not.toContain('SOURCE_PRIVATE')
  expect(f.prepare([personal], [archived]).itemImportanceFingerprints.get(personal.cardId)).toBe(f.prepare([personal]).itemImportanceFingerprints.get(personal.cardId))
  f.model(f.other, 'B')
  const unauthorized = preparePriorityAI(f.db, f.other.c.actor, f.config, [active], [])
  expect(unauthorized.selected).toEqual([])
  expect(unauthorized.prompt).not.toContain('PROJECT_MARKER')
  f.db.prepare("INSERT INTO task_access VALUES (?,?,'full')").run(current, f.other.c.actor.id)
  f.db.prepare("UPDATE tasks SET document=json_set(document,'$.participantIds',json_array(?)) WHERE id=?").run(f.other.c.actor.id, current)
  const participant = preparePriorityAI(f.db, f.other.c.actor, f.config, [active], [])
  expect(participant.selected).toEqual([active])
  expect(JSON.parse(participant.prompt).items[0].teamFacts.planGoal).toBeNull()
  expect(participant.prompt).not.toContain('PROJECT_MARKER')
  f.db.prepare("UPDATE task_access SET access='revoked' WHERE task_id=? AND member_id=?").run(source, f.owner.c.actor.id)
  const after = f.prepare([active], [archived])
  expect(after.selected).toEqual([active])
  expect(after.prompt).not.toContain('PROJECT_MARKER')
  expect(after.prompt).not.toContain('SOURCE_PRIVATE')
  expect(after.fingerprint).not.toBe(before.fingerprint)
})

it('returns unavailable without a configured model or on invalid model output, and fences changed credentials', async () => {
  const f = await fixture(), current = item('actual')
  const unavailable = { status: 'unavailable', suggestions: [] }
  const call = vi.fn(async () => modelResult(JSON.stringify([suggestion(0)])))
  expect(await suggestPriorities(preparePriorityAI(f.db, f.other.c.actor, f.config, [current], []), undefined, call)).toEqual(unavailable)
  expect(call).not.toHaveBeenCalled()
  const snapshot = f.prepare([current])
  for (const invalid of [[], [{ ...suggestion(0), reason: 'free-form private text' }], [{ ...suggestion(0), index: 1 }], [{ ...suggestion(0), estimatedMinutes: -5 }]]) {
    expect(await suggestPriorities(snapshot, undefined, async () => modelResult(JSON.stringify(invalid)))).toEqual(unavailable)
  }
  f.db.prepare('UPDATE personal_model_settings SET version=version+1 WHERE member_id=?').run(f.owner.c.actor.id)
  expect(await suggestPriorities(snapshot, undefined, call)).toEqual(unavailable)
  expect(call).not.toHaveBeenCalled()
  const fresh = f.prepare([current])
  expect(fresh.fingerprint).not.toBe(snapshot.fingerprint)
  expect(await suggestPriorities(fresh, AbortSignal.abort(), call)).toEqual(unavailable)
  expect(call).not.toHaveBeenCalled()
})

it('bounds the batch and respects the owner calendar day around midnight', async () => {
  const f = await fixture()
  expect(priorityCalendarDay(f.db, f.owner.c.actor.id, Date.parse('2026-12-20T17:00:00Z'))).toEqual({ currentDay: '2026-12-21', timeZone: 'Asia/Shanghai' })
  const selected = Array.from({ length: priorityAIBatchLimit + 2 }, (_, index) => item(`card-${index}`, '实验任务'.repeat(200), { goal: '数据核对'.repeat(1000), notes: '内容'.repeat(2000) }))
  const snapshot = f.prepare(selected)
  expect(snapshot.selected).toHaveLength(priorityAIBatchLimit)
  expect(Buffer.byteLength(snapshot.prompt, 'utf8')).toBeLessThan(65536)
  expect((await suggestPriorities(snapshot, undefined, async () => modelResult(JSON.stringify(snapshot.selected.map((_, index) => suggestion(index)))))).suggestions).toHaveLength(priorityAIBatchLimit)
})

it('keeps at least one suggestion in large batches with dense escaped text and related corrections', async () => {
  const f = await fixture(), filler = '\\'.repeat(2000), title = `Calibration ${filler}`
  for (let i = 0; i < 3; i++) transaction(f.db, () => writeScopedMemory(f.owner, 'personal', undefined, { title: `Calibration ${i} ${filler.slice(0, 90)}`, text: filler.slice(0, 260), kind: 'decision', status: 'active' }, randomUUID()))
  const items = Array.from({ length: priorityAIBatchLimit }, (_, index) => item(`active-${index}`, title, { goal: filler, notes: filler }))
  const feedback: PriorityAIFeedback[] = Array.from({ length: 4 }, (_, index) => ({ ...item(`correction-${index}`, title, { goal: filler }), quadrant: 'important_not_urgent', estimatedMinutes: 30 }))
  const snapshot = f.prepare(items, feedback)
  expect(snapshot.selected.length).toBeGreaterThan(0)
  expect(snapshot.selected.length).toBeLessThan(priorityAIBatchLimit)
  expect(snapshot.itemContextFingerprints.size).toBe(snapshot.selected.length)
  expect((await suggestPriorities(snapshot, undefined, async () => modelResult(JSON.stringify(snapshot.selected.map((_, index) => suggestion(index)))))).suggestions).toHaveLength(snapshot.selected.length)
})
