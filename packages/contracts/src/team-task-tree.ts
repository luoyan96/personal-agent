import { z } from 'zod'
import { DateValue, Id, TaskCompletionMode, Version } from './models.js'

export const teamHandoffCapabilityHeader = 'X-AcceptCat-Team-Handoff' as const
export const teamHandoffCapabilityVersion = 'dependencies-v1' as const

const NodeTitle = z.string().trim().min(1).max(200)
const DraftText = z.string().trim().min(1).max(8000).nullable()
const TeamTaskNodeKind = z.enum(['direction', 'project', 'task'])

export const TeamTaskDraft = z.strictObject({
  goal: DraftText,
  deliverable: DraftText,
  acceptanceCriteria: DraftText,
  memberId: Id.nullable(),
  reviewerId: Id.nullable().optional(),
  deadline: DateValue.nullable(),
  completionMode: TaskCompletionMode.optional(),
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

const TeamTreeNode = z.strictObject({
  kind: TeamTaskNodeKind,
  title: NodeTitle,
  parent: z.number().int().nonnegative().nullable(),
})

const StepDependencies = z.array(z.number().int().nonnegative()).max(19)
const TeamTreePlanNode = TeamTreeNode.extend({ dependsOn: StepDependencies.optional() })

const validTreeOrder = (nodes: z.infer<typeof TeamTreeNode>[]) => nodes.every((node, index) =>
  node.parent === null || (node.parent < index && nodes[node.parent]?.kind !== 'task'))

const validTaskDependencies = (nodes: z.infer<typeof TeamTreePlanNode>[]) => nodes.every(({ dependsOn, kind, parent }, index) => {
  if (!dependsOn?.length) return true
  return kind === 'task' && new Set(dependsOn).size === dependsOn.length && dependsOn.every(dependency =>
    dependency < index && nodes[dependency]?.kind === 'task' && nodes[dependency]?.parent === parent)
})

export const TeamTreePlan = z.strictObject({
  nodes: z.array(TeamTreePlanNode).min(1).max(40)
    .refine(validTreeOrder, 'Parents must precede their children and cannot be tasks')
    .refine(validTaskDependencies, 'Dependencies must reference distinct preceding sibling tasks'),
})
export type TeamTreePlan = z.infer<typeof TeamTreePlan>

export const TeamTreePreview = z.strictObject({
  labId: Id,
  labName: z.string().min(1).max(200),
  nodes: z.array(TeamTreeNode.extend({ existingId: Id.nullable() })).min(1).max(40).refine(validTreeOrder, 'Parents must precede their children and cannot be tasks'),
  token: z.string().min(1).max(2048),
})
export type TeamTreePreview = z.infer<typeof TeamTreePreview>

export const TeamHandoffOptions = z.strictObject({
  members: z.array(z.strictObject({ id: Id, displayName: NodeTitle })).max(500),
  suggestions: z.array(z.array(z.strictObject({ memberId: Id, matchingTerms: z.array(NodeTitle).min(1).max(3) })).max(3)).max(20),
  suggestedDependencies: z.array(StepDependencies).min(1).max(20).optional(),
})
export type TeamHandoffOptions = z.infer<typeof TeamHandoffOptions>

const AssignmentText = DraftText.unwrap()
export const TeamTreeStepAssignment = z.strictObject({
  goal: AssignmentText.optional(),
  deliverable: AssignmentText,
  acceptanceCriteria: AssignmentText,
  allocation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('self') }),
    z.strictObject({ kind: z.literal('invitation'), memberId: Id }),
    z.strictObject({ kind: z.literal('claim') }),
  ]),
  dependsOn: StepDependencies,
  deadline: DateValue.optional(),
})
export type TeamTreeStepAssignment = z.infer<typeof TeamTreeStepAssignment>

export const ConfirmTeamTaskTree = z.strictObject({
  preview: TeamTreePreview,
  assignments: z.array(TeamTreeStepAssignment).min(1).max(20).optional(),
})

export const TeamTreeConfirmation = z.strictObject({
  created: z.number().int().nonnegative(),
  reused: z.number().int().nonnegative(),
  taskIds: z.array(Id).min(1).max(20).optional(),
})

export const TeamHandoffLookup = z.strictObject({
  options: TeamHandoffOptions.optional(),
  receipt: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('draft'), created: z.number().int().nonnegative(), reused: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('tasks'), tasks: z.array(z.strictObject({ id: Id, stepIndex: z.number().int().min(0).max(19) })).max(20) }),
  ]).nullable(),
})
