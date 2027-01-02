import { z } from 'zod'
import { DateValue, data, ErrorResponse, Id, Instant, Version, errorStatus } from './models.js'

export const GroupSharedKind = z.enum(['decision','constraint','open_question','next_step','task_draft'])
export const GroupSharedReference = z.strictObject({ id: Id, version: Version })
export type GroupSharedReference = z.infer<typeof GroupSharedReference>
const bodyText = z.string().trim().min(1).max(1200)
const sourceIds = z.array(Id).min(1).max(12).refine(ids => new Set(ids).size === ids.length)
const publication = z.strictObject({ version: Version, text: bodyText, sourceMessageIds: z.array(Id).max(12), createdAt: Instant })
const correction = z.strictObject({ id: Id, expectedVersion: Version, text: bodyText, createdAt: Instant })
export const GroupSharedEntry = publication.extend({
  id: Id, kind: GroupSharedKind, canManage: z.boolean(), canWithdraw: z.boolean(), selectedVersion: Version.nullable(),
  republished: z.boolean(), history: z.array(publication).max(20), corrections: z.array(correction).max(20),
})
export const GroupDraftAssignment = z.strictObject({
  title: z.string().trim().min(1).max(200),
  memberId: Id.nullable(),
  scope: bodyText,
  acceptanceCriteria: bodyText,
  timingNote: z.string().trim().max(240).nullable(),
  suggestedDate: DateValue.nullable(),
})
export type GroupDraftAssignment = z.infer<typeof GroupDraftAssignment>
export const GroupAssistantSharingOutput = z.strictObject({
  answer: z.string().trim().max(8000),
  entries: z.array(z.strictObject({ kind: GroupSharedKind, text: bodyText, sourceMessageIds: sourceIds,
    assignments: z.array(GroupDraftAssignment).min(1).max(20).optional(),
  })).max(8),
})
const organizationSession = z.strictObject({ id: Id, startedAt: Instant, endsAt: Instant })
const groupChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('publish'), kind: GroupSharedKind.exclude(['task_draft']), text: bodyText, sourceMessageIds: sourceIds }),
  z.strictObject({ action: z.literal('republish'), entry: GroupSharedReference }),
  z.strictObject({ action: z.literal('withdraw'), entry: GroupSharedReference }),
  z.strictObject({ action: z.literal('propose_correction'), entry: GroupSharedReference, text: bodyText }),
  z.strictObject({ action: z.literal('review_correction'), entry: GroupSharedReference, correctionId: Id, approve: z.boolean() }),
  z.strictObject({ action: z.literal('confirm_personal'), entry: GroupSharedReference }),
  z.strictObject({ action: z.literal('publish_back'), entry: GroupSharedReference, text: bodyText }),
  z.strictObject({ action: z.literal('open_task_draft'), entry: GroupSharedReference }),
  z.strictObject({ action: z.literal('start_organization'), minutes: z.union([z.literal(30),z.literal(60),z.literal(120)]) }),
  z.strictObject({ action: z.literal('stop_organization'), sessionId: Id }),
  z.strictObject({ action: z.literal('dispatch_group_assignment_draft'), entry: GroupSharedReference,
    assignments: z.array(GroupDraftAssignment.extend({ memberId: Id })).min(1).max(20),
  }),
])
const taskChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('link'), groupId: Id, expectedVersion: Version }),
  z.strictObject({ action: z.literal('unlink'), groupId: Id, expectedVersion: Version }),
  z.strictObject({ action: z.literal('add_note'), kind: z.enum(['note','decision']), text: bodyText }),
  z.strictObject({ action: z.literal('cite'), entry: GroupSharedReference }),
])
const taskGroup = z.strictObject({ id: Id, title: z.string().min(1).max(200), version: Version, linked: z.boolean(), canLink: z.boolean() })
const taskNote = z.strictObject({ id: Id, kind: z.enum(['note','decision','reference']), text: bodyText.nullable(), createdAt: Instant,
  entry: GroupSharedReference.nullable(), currentVersion: Version.nullable() })
const personalReference = z.strictObject({ id: Id, selectedVersion: Version, currentVersion: Version.nullable(),
  groupId: Id.nullable(), groupTitle: z.string().min(1).max(200).nullable(), text: bodyText.nullable() })

const empty = z.strictObject({}), id = z.strictObject({ id: Id })
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) })
function route<M extends 'GET'|'POST',P extends z.ZodType,B extends z.ZodType,R extends z.ZodType>(method: M,path: string,params: P,body: B,response: R,rule: string) {
  const requestHeaders = (method==='POST'?headers:empty) as M extends 'POST' ? typeof headers : typeof empty
  return { method, path: `/api/v1${path}`, stage: 'GROUP2' as const, implemented: true, access: 'session', status: 200,
    rule, idempotent: method === 'POST', request: z.strictObject({ params, query: empty, headers: requestHeaders, body }),
    response, errors: ErrorResponse, errorStatuses: errorStatus }
}
export const groupSharingRoutes = {
  groupHistoryBoundary: route('GET','/chat/conversations/{id}/history-boundary',id,z.null(),data(z.strictObject({ messageFloor:z.number().int().nonnegative(),joinedAtMs:z.number().int().nonnegative() })),
    'Current joined member only. Scope canonical and cached transport history to the current membership grant.'),
  groupSharing: route('GET','/chat/conversations/{id}/shared-entries',id,z.null(),data(z.strictObject({
    entries: z.array(GroupSharedEntry).max(100), messageFloor: z.number().int().nonnegative(), canPublish: z.boolean(),
  })),'Joined human with live publication and source grants. A grant covers only publications in membership scope. Source messages maintain their own visibility.'),
  groupOrganization: route('GET','/chat/conversations/{id}/organization',id,z.null(),data(z.strictObject({
    session: organizationSession.nullable(), canManage: z.boolean(),
  })),'Joined human. Show the current discussion authorization and its expiry.'),
  groupAssignmentDraft: route('GET','/chat/conversations/{id}/assignment-drafts/{entryId}',id.extend({entryId:Id}),z.null(),data(z.strictObject({
    entry: GroupSharedReference, assignments: z.array(GroupDraftAssignment).max(20),
    members: z.array(z.strictObject({ id: Id, displayName: z.string().min(1).max(200) })).max(2000),
    sentCount: z.number().int().min(0).max(20),
  })),'Current group access and original draft manager only. Preview suggested assignments and eligible recipients before dispatch.'),
  changeGroupSharing: route('POST','/chat/conversations/{id}/shared-entries',id,groupChange,data(z.strictObject({ id: Id, conversationId: Id.optional() })),
    'Explicit version-checked group sharing, scoped organization authorization or one atomic invitation batch. Live authority is rechecked on retries.'),
  personalGroupReferences: route('GET','/me/group-references',empty,z.null(),data(z.array(personalReference).max(100)),
    'Self only. A pinned version is available while the live publication and its sources remain authorized.'),
  taskCommunication: route('GET','/tasks/{id}/communication',id,z.null(),data(z.strictObject({ groups: z.array(taskGroup).max(200), notes: z.array(taskNote).max(100) })),
    'Full task access. Independently authorize every returned group and cited version.'),
  changeTaskCommunication: route('POST','/tasks/{id}/communication',id,taskChange,data(z.strictObject({ id: Id })),
    'Full task access. Association uses an existing group and dual management authority; citations keep their original authorization.'),
} as const
