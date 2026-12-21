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
import { saveMemory, revokeMemory } from '../src/personal-memories.js'
import { runPersonalModel } from '../src/personal-models.js'
import { priorityReview, readPriorityCard, refreshPersonalPriorities, updatePersonalPriority } from '../src/personal-priority.js'
import { dateDeadline, instantDeadline, pressureFor, remainingEffort, scheduleDeadline, type PressureItem } from '../src/priority-pressure.js'
import { createWork, workbenchCardId, workspaceHandle } from '../src/workspace.js'

const zone = 'Asia/Shanghai'
const date = (value: string) => Date.parse(value + 'T12:00:00+08:00')
const deadline = dateDeadline('2027-01-20', zone)
const item = (id: string, overrides: Partial<PressureItem> = {}): PressureItem => ({
  id, deadline, remainingMinutes: 1800, progress: 0, updatedAt: date('2027-01-01'), active: true, blocked: false, dependencies: [], ...overrides,
})

it('responds to shrinking time and progress relief, then handles the final day and overdue time', () => {
  const task = item('one')
  const risk = (when: string, source = task) => pressureFor([source], date(when)).get(task.id)?.risk
  expect(risk('2027-01-02')).toBe('none')
  expect(risk('2027-01-15')).toBe('urgent')
  expect(risk('2027-01-18', { ...task, progress: 95, remainingMinutes: remainingEffort(1800, 95), updatedAt: date('2027-01-18') })).toBe('soon')
  expect(risk('2027-01-19', { ...task, progress: 95, remainingMinutes: 90 })).toBe('urgent')
  expect(risk('2027-01-20')).toBe('urgent')
  expect(risk('2027-01-21')).toBe('overdue')
  expect(remainingEffort(300, 75, 50)).toBe(150)
  expect(remainingEffort(300, 100, 50)).toBe(0)
})

it('uses actual clock deadlines and only confirmed schedules, with date-only deadlines including the full local day', () => {
  const today = date('2027-01-20')
  const earlier = instantDeadline('2027-01-20T09:00:00+08:00', zone)
  const later = instantDeadline('2027-01-20T17:00:00+08:00', zone)
  const result = pressureFor([item('past', { deadline: earlier }), item('future', { deadline: later }), item('date')], today)
  expect(result.get('past')?.risk).toBe('overdue')
  expect(result.get('future')?.risk).toBe('urgent')
  expect(result.get('date')?.risk).toBe('urgent')
  expect(scheduleDeadline({ suggested: null, hardDeadline: { value: { kind: 'instant', at: new Date(today).toISOString() }, source: 'suggestion', confirmed: true }, committed: null, estimatedHumanHours: null, checkpoint: null }, zone)).toBeNull()
})

it('incorporates simultaneous workload, stale progress and visible prerequisite pressure without counting completed or overdue work as competing commitments', () => {
  const now = date('2027-01-15')
  const first = item('first', { remainingMinutes: 900, updatedAt: now })
  const second = item('second', { remainingMinutes: 900, updatedAt: now })
  expect(pressureFor([first], now).get('first')?.risk).toBe('none')
  expect(pressureFor([first, second], now).get('first')?.reason).toContain('同时截止')
  const large = item('large', { remainingMinutes: 1200, updatedAt: now })
  expect(pressureFor([first, large], now).get('first')?.risk).toBe('urgent')
  expect(pressureFor([first, { ...large, active: false }], now).get('first')?.risk).toBe('none')
  expect(pressureFor([first, { ...large, deadline: dateDeadline('2027-01-12', zone) }], now).get('first')?.risk).toBe('none')
  expect(pressureFor([item('stalled', { remainingMinutes: null })], now).get('stalled')).toMatchObject({stalled:true,reason:expect.stringContaining('近期缺少')})
  const upstream = item('upstream', { deadline: null, remainingMinutes: null })
  expect(pressureFor([item('downstream', { remainingMinutes: 3000, dependencies: ['upstream'] }), upstream], now).get('upstream')?.risk).toBe('urgent')
})

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  for (const fn of cleanup.splice(0).reverse()) fn()
})

it('recomputes a previous authorized AI importance across time and progress changes, preserves manual locks, and drops revoked memory context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'priority-pressure-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const keyfile = join(root, 'test.key')
  writeFileSync(keyfile, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: keyfile, BLOB_ROOT: join(root, 'memory'), DATABASE_PATH: join(root, 'db.sqlite') })
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', [{ memberId: 'member_A', username: 'fixture_A', password: 'FixedSyntheticPassword123!' }])
  const owner = new ChatService(serviceFor(db, 'member_A', config).c, config)
  transaction(db, () => runPersonalModel(db, owner.c.actor, 'createPersonalModel', {
    body: { name: '合成模型', provider: 'qwen', model: 'synthetic-chat', enabled: true, apiKey: 'synthetic-priority-key' },
    params: {}, query: {}, headers: { 'Idempotency-Key': randomUUID() },
  } as never, config))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(date('2027-01-02'))
  const title = 'Synthetic priority experiment'
  const preference = saveMemory(owner, { topic: '优先级', content: 'Prioritize Synthetic priority experiment.', scope: 'general' })
  const make = () => transaction(db, () => {
    const task = createWork(owner, {title, goal: title, contactIds: [], agentContactId: null}, {personalTodo: true})
    workspaceHandle(owner,'updatePersonalTodo',{params:{id:task.id},query:{},headers:{},body:{expectedVersion:task.version,title,dueDate:'2027-01-20',notes:''}})
    return workbenchCardId('work:'+task.id)
  })
  const cardId = make()
  const refresh = (model: ModelCall) => refreshPersonalPriorities(db,null,()=>owner,new AbortController().signal,model)
  const read = () => readPriorityCard(owner,cardId)
  const edit = (body: {quadrant?: 'neither' | null; progressPercent?: number}) => transaction(db, () => updatePersonalPriority(owner,{cardId,expectedVersion:read().version,...body}))
  const model: ModelCall = async () => ({text:JSON.stringify([{index:0,quadrant:'urgent_important',estimatedMinutes:1800,importance:'goal',urgency:'deadline'}]),failure:null,inputTokens:100,outputTokens:40,elapsedMs:10})
  const failed: ModelCall = async () => { throw new Error('offline') }
  expect(read()).toMatchObject({quadrant:null,origin:'unclassified'})
  expect((await refresh(model)).data).toEqual({status:'updated',remaining:0})
  expect(read()).toMatchObject({quadrant:'important_not_urgent',origin:'ai',stale:false})
  vi.setSystemTime(date('2027-01-15'))
  expect(read()).toMatchObject({quadrant:'urgent_important',origin:'ai',stale:true})
  expect((await refresh(failed)).data.status).toBe('unavailable')
  expect(read()).toMatchObject({quadrant:'urgent_important',origin:'ai'})
  vi.setSystemTime(date('2027-01-18'))
  expect(edit({progressPercent:95})).toMatchObject({quadrant:'important_not_urgent',progressPercent:95})
  expect(read().reason).toContain('约剩 1.5 小时')
  expect(priorityReview(owner).find(entry=>entry.cardId===cardId)).toMatchObject({risk:'soon',quadrant:'important_not_urgent'})
  vi.setSystemTime(date('2027-01-19'))
  expect(read()).toMatchObject({quadrant:'urgent_important',origin:'ai'})
  expect(edit({quadrant:'neither'})).toMatchObject({quadrant:'neither',origin:'manual'})
  expect(priorityReview(owner).find(entry=>entry.cardId===cardId)).toMatchObject({risk:'urgent',manual:true})
  expect(edit({quadrant:null})).toMatchObject({quadrant:'urgent_important',origin:'ai'})
  revokeMemory(owner,preference.id)
  expect(read()).toMatchObject({quadrant:null,origin:'unclassified',stale:true})
  const reviewed = priorityReview(owner).find(entry=>entry.cardId===cardId)
  expect(reviewed).toMatchObject({risk:'urgent',quadrant:null,manual:false})
  const taskId=read().taskId!
  const version=Number(db.prepare('SELECT version FROM personal_work_tasks WHERE id=?').get(taskId)!.version)
  transaction(db,()=>workspaceHandle(owner,'updatePersonalTodo',{params:{id:taskId},query:{},headers:{},body:{expectedVersion:version,title,dueDate:null,notes:''}}))
  vi.setSystemTime(date('2027-01-20'))
  expect((await refresh(model)).data.status).toBe('updated')
  vi.setSystemTime(date('2027-01-21'))
  expect(read()).toMatchObject({quadrant:'urgent_important',origin:'ai',stale:true})

  const plan=owner.c.handlers.createPlan({params:{},query:{},headers:{},body:{labId:'lab_synthetic',goal:'Synthetic shared research',unresolvedQuestions:[],proposedItems:[{id:'shared',title:'Legacy lab assignment',goal:'Research evidence',deliverable:'Table',acceptanceCriteria:'Check evidence',allocation:{kind:'self'},dependencies:[],schedule:{suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null},inputArtifactIds:[],budget:null}]}}) as {data:{id:string}}
  owner.c.handlers.confirmPlan({params:{id:plan.data.id},query:{},headers:{},body:{expectedVersion:1}})
  expect(priorityReview(owner).map(entry=>entry.title)).toContain('Legacy lab assignment')
  db.prepare("INSERT INTO lab_memberships(lab_id,member_id,status,joined_at) VALUES ('lab_synthetic','member_A','removed',?)").run(new Date().toISOString())
  expect(priorityReview(owner).map(entry=>entry.title)).not.toContain('Legacy lab assignment')
  expect(priorityReview(owner).map(entry=>entry.cardId)).toContain(cardId)
})
