import { describe, expect, it } from 'vitest'
import { TaskChain, TaskChainDisplayStatus, TaskChainEdge, TaskChainHeader, TaskChainNode, TaskChainPoint, TaskChainRoute, TaskChainScope, taskChainRoutes } from '../src/index.js'

const at = '2026-12-18T00:00:00Z'

describe('task chain contracts', () => {
  it('accepts the short task execution record shapes', () => {
    expect(TaskChainScope.parse('personal')).toBe('personal')
    expect(TaskChainScope.parse('lab')).toBe('lab')
    expect(TaskChain.parse({
      id: 'chain_1', scope: 'lab', ownerId: 'member_A', labId: 'lab_synthetic',
      unitId: 'plan_1', sourceVersion: 3, version: 1, createdAt: at, updatedAt: at,
    }).unitId).toBe('plan_1')
    expect(TaskChainDisplayStatus.parse('changes_requested')).toBe('changes_requested')
    expect(TaskChainPoint.parse({
      id: 'point_1', chainId: 'chain_1', seq: 1, occurredAt: at, actorId: 'member_B',
      action: 'accepted', nodeRef: 'task_1', fromStatus: 'awaiting_acceptance', toStatus: 'ready',
      sourceKind: 'invitation', sourceId: 'invite_1', sourceVersion: 2, detail: 'B accepted task one',
    }).detail).toBe('B accepted task one')
    expect(TaskChainNode.parse({
      id: 'task_1', title: '核对缺失值', status: 'ready', displayStatus: 'pending',
      ownerId: 'member_B', dependsOn: ['task_0'], summaryOnly: false,
    }).displayStatus).toBe('pending')
    expect(TaskChainEdge.parse({ from: 'task_0', to: 'task_1', kind: 'depends_on' }).kind).toBe('depends_on')
    expect(TaskChainHeader.parse({
      title: '缺失值处理', goal: '确认缺失值方案',
      memberIds: ['member_A', 'member_B'],
      statusCounts: { pending: 1, active: 0, blocked: 0, inReview: 0, changesRequested: 0, completed: 0, cancelled: 0 },
      updatedAt: at,
    }).statusCounts.pending).toBe(1)
  })

  it('rejects unsupported states and extra record fields', () => {
    expect(TaskChainScope.safeParse('team').success).toBe(false)
    expect(TaskChainDisplayStatus.safeParse('archived').success).toBe(false)
    expect(TaskChainPoint.safeParse({
      id: 'point_1', chainId: 'chain_1', seq: 1, occurredAt: at, actorId: null,
      action: 'accepted', nodeRef: null, fromStatus: null, toStatus: null,
      sourceKind: 'task', sourceId: null, sourceVersion: null, detail: 'accepted', extra: true,
    }).success).toBe(false)
  })

  it('supports source task dependency and artifact limits while bounding history pages', () => {
    const point = {
      id: 'point_1', chainId: 'chain_1', seq: 1, occurredAt: at, actorId: null,
      action: 'submitted', nodeRef: 'task_1', fromStatus: 'in_progress', toStatus: 'in_review',
      sourceKind: 'deliverable', sourceId: 'delivery_1', sourceVersion: 1, detail: 'Submitted',
      contentRefs: Array.from({length: 101}, (_, i) => ({kind: 'artifact', id: `artifact_${i}`, version: 1, label: null})),
    }
    expect(TaskChainPoint.parse(point).contentRefs).toHaveLength(101)
    const route = {nodes: [], edges: Array.from({length: 201}, (_, i) => ({from: `task_${i}`, to: 'task_1', kind: 'depends_on'})), points: [point], nextBeforeSeq: 1}
    expect(TaskChainRoute.parse(route).edges).toHaveLength(201)
    expect(TaskChainRoute.safeParse({...route, points: Array(201).fill(point)}).success).toBe(false)
    const request = {params:{id:'task_1'},query:{taskScope:'lab',beforeSeq:100,limit:200},headers:{},body:null}
    expect(taskChainRoutes.taskChain.request.parse(request).query.beforeSeq).toBe(100)
    expect(taskChainRoutes.taskChain.request.safeParse({...request,query:{beforeSeq:0}}).success).toBe(false)
    expect(taskChainRoutes.taskChain.request.safeParse({...request,query:{limit:201}}).success).toBe(false)
  })
})
