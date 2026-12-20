import { z } from 'zod'
import { DateValue, Id, Version } from './models.js'

const NodeTitle = z.string().trim().min(1).max(200)
const DraftText = z.string().trim().min(1).max(8000).nullable()
const TeamTaskNodeKind = z.enum(['direction', 'project', 'task'])

export const TeamTaskDraft = z.strictObject({
  goal: DraftText,
  deliverable: DraftText,
  acceptanceCriteria: DraftText,
  memberId: Id.nullable(),
  deadline: DateValue.nullable(),
})
export const TeamTaskNode = z.strictObject({
  id: Id,
  parentId: Id.nullable(),
  kind: TeamTaskNodeKind,
  title: NodeTitle,
  version: Version,
  canEdit: z.boolean(),
  createdBy: Id,
  taskId: Id.nullable(),
  draft: TeamTaskDraft.nullable(),
})
export type TeamTaskNodeModel = z.infer<typeof TeamTaskNode>
export type TeamTaskDraftModel = z.infer<typeof TeamTaskDraft>

export const CreateTeamTaskNode = z.strictObject({
  kind: TeamTaskNodeKind,
  title: NodeTitle,
  parentId: Id.nullable(),
})
export const EditTeamTaskNode = z.strictObject({
  expectedVersion: Version,
  title: NodeTitle.optional(),
  parentId: Id.nullable().optional(),
  draft: TeamTaskDraft.partial().optional(),
})

const TeamTreePlanNode = z.strictObject({
  kind: TeamTaskNodeKind,
  title: NodeTitle,
  parent: z.number().int().nonnegative().nullable(),
})

const validTreeOrder = (nodes: z.infer<typeof TeamTreePlanNode>[]) => nodes.every((node, index) =>
  node.parent === null || (node.parent < index && nodes[node.parent]?.kind !== 'task'))

export const TeamTreePlan = z.strictObject({
  nodes: z.array(TeamTreePlanNode).min(1).max(40).refine(validTreeOrder, 'Parents must precede their children and cannot be tasks'),
})
export type TeamTreePlan = z.infer<typeof TeamTreePlan>

export const TeamTreePreview = z.strictObject({
  labId: Id,
  labName: z.string().min(1).max(200),
  nodes: z.array(TeamTreePlanNode.extend({ existingId: Id.nullable() })).min(1).max(40).refine(validTreeOrder, 'Parents must precede their children and cannot be tasks'),
  token: z.string().min(1).max(2048),
})
export type TeamTreePreview = z.infer<typeof TeamTreePreview>
