import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PlanModel } from '@research-agent-platform/contracts'

export type TaskChainPointAction =
  | 'confirmed'
  | 'invited'
  | 'invitation_cancelled'
  | 'accepted'
  | 'declined'
  | 'claimed'
  | 'started'
  | 'submitted'
  | 'review_started'
  | 'reviewed'
  | 'completed'
  | 'cancelled'
  | 'access_revoked'
  | 'withdrawn'
  | 'change_proposed'
  | 'change_decided'
  | 'dependency_version_selected'
  | 'parent_changed'
  | 'research_paused'
  | 'research_resumed'

export type TeamTaskChainPointInput = {
  planId: string
  actorId: string
  taskId: string
  action: TaskChainPointAction
  fromStatus: string | null
  toStatus: string | null
  sourceKind: string
  sourceId: string | null
  sourceVersion: number | null
  detail: string
}

export type PersonalTaskChainPointInput = {
  ownerId: string
  actorId: string | null
  taskId: string
  action: string
  fromStatus: string | null
  toStatus: string | null
  sourceKind: string
  sourceId: string | null
  sourceVersion: number | null
  detail: string
  unitSourceVersion: number
  messageRef?: {id: string; label: string}
}

type TaskChainUnitInput = {
  scope: 'personal' | 'lab'
  ownerId: string
  labId: string | null
  unitId: string
  unitSourceVersion: number
}

type TaskChainRecordInput = TaskChainUnitInput & {
  actorId: string | null
  action: string
  nodeRef: string | null
  fromStatus: string | null
  toStatus: string | null
  sourceKind: string
  sourceId: string | null
  sourceVersion: number | null
  detail: string
  messageRef?: {id: string; label: string}
}

function ensureTaskChain(db: DatabaseSync, input: TaskChainUnitInput): string {
  const existing = db.prepare('SELECT id FROM task_chains WHERE scope=? AND unit_id=?').get(input.scope, input.unitId) as { id: string } | undefined
  if (existing) return existing.id
  const chainId = input.scope === 'personal' ? input.unitId : randomUUID()
  const at = new Date().toISOString()
  db.prepare(`INSERT INTO task_chains
    (id, scope, owner_id, lab_id, unit_id, source_version, version, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    chainId, input.scope, input.ownerId, input.labId, input.unitId, input.unitSourceVersion, 1, at, at,
  )
  return chainId
}

/** The single internal task-chain write point. Callers have already authenticated and authorized the task action. */
export function recordTaskChainPoint(db: DatabaseSync, input: TaskChainRecordInput): string {
  const chainId = ensureTaskChain(db, input)
  // A retried action normally returns the route's idempotency result before this function is reached.
  // Keep the same guard for callers that complete an action and retry only the internal write.
  const existing = db.prepare(`SELECT id FROM task_chain_points
    WHERE chain_id=? AND action=? AND source_kind=? AND source_id IS ? AND source_version IS ? AND node_ref IS ?`)
    .get(chainId, input.action, input.sourceKind, input.sourceId, input.sourceVersion, input.nodeRef) as { id: string } | undefined
  if (existing) return existing.id
  const seq = Number((db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS next FROM task_chain_points WHERE chain_id=?').get(chainId) as { next: number }).next)
  const pointId = randomUUID()
  const occurredAt = new Date().toISOString()
  db.prepare(`INSERT INTO task_chain_points
    (id, chain_id, seq, occurred_at, actor_id, action, node_ref, from_status, to_status, source_kind, source_id, source_version, detail, message_ref_id, message_ref_label)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    pointId, chainId, seq, occurredAt, input.actorId, input.action, input.nodeRef, input.fromStatus, input.toStatus,
    input.sourceKind, input.sourceId, input.sourceVersion, input.detail, input.messageRef?.id ?? null, input.messageRef?.label ?? null,
  )
  db.prepare('UPDATE task_chains SET version=version+1, updated_at=? WHERE id=?').run(occurredAt, chainId)
  return pointId
}

/** Team task actions always derive their chain unit from the task's plan. */
export function recordTeamTaskChainPoint(db: DatabaseSync, input: TeamTaskChainPointInput): string {
  const row = db.prepare('SELECT document FROM plans WHERE id=?').get(input.planId) as { document: string } | undefined
  if (!row) throw new Error('Task chain plan not found')
  const plan = JSON.parse(String(row.document)) as PlanModel
  if (plan.status !== 'confirmed') throw new Error('Task chain plan is not confirmed')
  return recordTaskChainPoint(db, {
    scope: 'lab',
    ownerId: plan.ownerId,
    labId: plan.labId,
    unitId: plan.id,
    unitSourceVersion: plan.version,
    actorId: input.actorId,
    action: input.action,
    nodeRef: input.taskId,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    sourceVersion: input.sourceVersion,
    detail: input.detail,
  })
}

/** Personal work tasks and to-dos are their own chain units. */
export function recordPersonalTaskChainPoint(db: DatabaseSync, input: PersonalTaskChainPointInput): string {
  return recordTaskChainPoint(db, {
    scope: 'personal',
    ownerId: input.ownerId,
    labId: null,
    unitId: input.taskId,
    unitSourceVersion: input.unitSourceVersion,
    actorId: input.actorId,
    action: input.action,
    nodeRef: input.taskId,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    sourceVersion: input.sourceVersion,
    detail: input.detail,
    messageRef: input.messageRef,
  })
}
