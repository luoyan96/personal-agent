import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, seed } from '../src/database.js'
import { recordTaskChainPoint } from '../src/task-chain.js'

const cleanup: (() => unknown)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'task-chain-schema-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'db.sqlite'), true)
  cleanup.push(() => db.close())
  migrate(db)
  seed(db, 'test')
  return db
}

const chain = (db: ReturnType<typeof openDatabase>, id: string, scope: 'personal' | 'lab', labId: string | null, unitId: string) =>
  db.prepare('INSERT INTO task_chains VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, scope, 'member_A', labId, unitId, 1, 1, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')

const point = (db: ReturnType<typeof openDatabase>, id: string, chainId: string, seq: number) =>
  db.prepare('INSERT INTO task_chain_points (id,chain_id,seq,occurred_at,actor_id,action,node_ref,from_status,to_status,source_kind,source_id,source_version,detail) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, chainId, seq, '2026-12-18T00:00:00Z', 'member_A', 'accepted', 'task_1', 'awaiting_acceptance', 'ready',
      'task', 'task_1', 2, 'B accepted task')

describe('task chain schema', () => {
  it('stores personal and lab chains with scope-scoped units and ordered points', () => {
    const db = setup()
    chain(db, 'chain_lab', 'lab', 'lab_synthetic', 'unit_1')
    chain(db, 'chain_personal', 'personal', null, 'unit_1')
    point(db, 'point_1', 'chain_lab', 1)
    expect(db.prepare('SELECT scope,unit_id FROM task_chains ORDER BY scope').all().map(row => ({ ...row })))
      .toEqual([{ scope: 'lab', unit_id: 'unit_1' }, { scope: 'personal', unit_id: 'unit_1' }])
    expect(db.prepare('SELECT chain_id,seq,detail FROM task_chain_points').get()).toEqual({
      chain_id: 'chain_lab', seq: 1, detail: 'B accepted task',
    })
  })

  it('rejects duplicate unit chains, invalid scope ownership and duplicate point sequences', () => {
    const db = setup()
    chain(db, 'chain_lab', 'lab', 'lab_synthetic', 'unit_1')
    expect(() => chain(db, 'chain_other', 'lab', 'lab_synthetic', 'unit_1')).toThrow()
    expect(() => chain(db, 'chain_bad', 'lab', null, 'unit_bad')).toThrow()
    expect(() => chain(db, 'chain_bad_personal', 'personal', 'lab_synthetic', 'unit_bad')).toThrow()
    point(db, 'point_1', 'chain_lab', 1)
    expect(() => point(db, 'point_2', 'chain_lab', 1)).toThrow()
    expect(() => point(db, 'point_3', 'missing_chain', 1)).toThrow()
  })

  it('keeps an internal write idempotent and advances the chain version once', () => {
    const db = setup()
    const input = {
      scope: 'lab' as const, ownerId: 'member_A', labId: 'lab_synthetic', unitId: 'plan_unit', unitSourceVersion: 1,
      actorId: 'member_A', action: 'confirmed', nodeRef: 'task_1', fromStatus: null, toStatus: 'ready',
      sourceKind: 'task_event', sourceId: 'event_1', sourceVersion: 1, detail: '任务确认',
    }
    const first = recordTaskChainPoint(db, input)
    const retried = recordTaskChainPoint(db, input)
    expect(retried).toBe(first)
    expect(db.prepare('SELECT count(*) n FROM task_chain_points').get()!.n).toBe(1)
    expect(db.prepare('SELECT version FROM task_chains').get()!.version).toBe(2)
  })
})
