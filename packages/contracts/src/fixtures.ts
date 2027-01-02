import { z } from 'zod'
import * as m from './models.js'
import { routes } from './routes.js'
import type { PersonalWorkTask } from './workspace.js'

const at = '2026-09-21T08:00:00+08:00'
export const unknownSchedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
const snapshot = { token: 'synthetic_snapshot_not_usable_for_auth', at, expiresAt: '2026-09-21T08:15:00+08:00' }
const member = m.Member.parse({ id: 'member_B', labId: 'lab_synthetic', displayName: 'Synthetic B', publicExpertise: [], availability: null, availabilityStatus: 'unknown', visibleCommitmentsTruncated: false, visibleCommitments: [], version: 1 })
const plan = m.Plan.parse({ id: 'plan_synthetic', ownerId: 'member_A', labId: 'lab_synthetic', version: 1, status: 'draft', goal: '整理合成申请材料', proposedItems: [{ id: 'item_1', title: '核对材料', goal: '标明缺项', deliverable: '合成材料清单', acceptanceCriteria: '每项可追溯，缺项明确', allocation: { kind: 'invitation', memberId: member.id }, dependencies: [], schedule: unknownSchedule, inputArtifactIds: [], budget: null }], unresolvedQuestions: [{ question: '交付日期待确认' }], createdAt: at })
const task = { id: 'task_synthetic', labId: 'lab_synthetic', parentTaskId: null, planId: plan.id, planVersion: 1, title: '核对合成材料', taskType: 'grant', goal: '列出缺项', acceptanceCriteria: '缺项明确', initiatorId: 'member_A', leadId: 'member_B', reviewerId: 'member_A', participantIds: [], status: 'ready', blocker: null, dependencies: [], schedule: unknownSchedule, access: { visibility: 'participants', summary: null }, version: 3, createdAt: at, updatedAt: at, allowedActions: ['start', 'cancel'] }
const deliverable = m.Deliverable.parse({ id: 'delivery_synthetic', taskId: task.id, revision: 1, submittedBy: member.id, artifactRefs: [], summary: '合成清单：两项资料待补充', sources: [{ kind: 'note', locator: 'synthetic-input-1', label: '合成材料' }], submittedAt: at, review: null, version: 1 })
const privateCapability = m.Capability.parse({ id: 'private_B_1', labId: 'lab_synthetic', ownerId: member.id, maintainerIds: [], visibility: 'private', version: 1, name: '合成私人方法', inputContract: '合成文本', outputContract: '合成清单', status: 'draft', validationResultIds: [] })
const error = (code: z.infer<typeof m.ErrorCode>) => ({ error: { code, message: '合成错误，未执行真实业务', requestId: 'request_synthetic' } })
export const fixtures = {
  serviceProgressReply: { schema: m.data(m.AdaptiveReply), value: { data: { replyVersion:'1.0.0', intent:'progress',readAt:at,origin:'service_facts',plan:null,tasks:[task],truncated:false,gaps:['Availability is unknown; task counts are not workload.'],actions:[] } } },
  groundedChecklist: { schema:m.data(m.EvidenceChecklist), value:{data:{title:'Synthetic evidence checklist',items:[{requirement:'Record the supplied metric',assessment:'supported_by_input',citations:[{artifactId:'synthetic_text',quote:'Metric A: 12 samples.'}],gap:null},{requirement:'Check the missing measurement',assessment:'gap',citations:[],gap:'No measurement supplied.'}],limitations:['Only the authorized supplied text was checked; no external verification.']}} },
  unknownModelUsage: {schema:m.data(m.ModelUsage),value:{data:{inputTokens:null,outputTokens:null,elapsedMs:100,cost:null,currency:null}}},
  pendingScopeChange: { schema: m.data(m.ChangeProposal), value: { data: { id: 'change_synthetic', taskId: task.id, expectedTaskVersion: 3, scope: 'Expanded synthetic checklist', dependencies: [], createdBy: 'member_A', createdAt: at, goal: 'New synthetic goal', acceptanceCriteria: 'Trace every item', schedule: unknownSchedule, proposedLeadId: 'member_B', reason: 'Synthetic scope change; old commitment remains until acceptance', requiredMemberIds: ['member_A', 'member_B'], decisions: [{ memberId: 'member_A', decision: 'accepted', at }], status: 'pending', version: 1 } } },
  preservedDownstreamImpact: { schema: m.data(m.DependencyImpact), value: { data: { id: 'impact_synthetic', taskId: task.id, upstreamTaskId: 'upstream_synthetic', upstreamVersion: 5, kind: 'changed', affectedRevisions: [1], createdAt: at, acknowledgedBy: null, acknowledgedAt: null, comment: null } } },
  revokedArtifactMetadata: { schema: m.data(m.Artifact), value: { data: { id: 'artifact_synthetic', taskId: task.id, filename: 'synthetic.txt', mediaType: 'text/plain', size: 1, sha256: 'a'.repeat(64), accessStatus: 'revoked', version: 2, createdAt: at } } },

  ownDraftPage: { schema: routes.plans.response, value: { data: [{ id: plan.id, ownerId: plan.ownerId, labId: plan.labId, goal: plan.goal, version: plan.version, status: plan.status, createdAt: plan.createdAt }], nextCursor: null, snapshot } },
  emptyAuthorizedOverview: { schema: routes.overview.response, value: { data: { counts: { unassigned: 0, active: 0, review: 0, completed: 0 }, submittedDeliverables: 0, acceptedDeliverables: 0, pendingActions: { invitationResponses: 0, deliverableReviews: 0 }, updatedAt: at }, snapshot } },
  requiredReview: { schema: routes.actionItems.response, value: { data: [{ kind: 'deliverable_review', task: { ...task, status: 'in_review', blocker: null, allowedActions: ['review'] }, deliverableId: deliverable.id, revision: 1, deliverableVersion: 1 }], nextCursor: null, snapshot } },
  expiredAvailability: { schema: routes.me.response, value: { data: { ...member, availability: { from: '2000-01-01', to: '2000-01-02', timezone: 'UTC', level: 'available', hours: null, updatedAt: '2000-01-01T00:00:00Z' }, availabilityStatus: 'expired' }, snapshot } },
  expiredSnapshot: { schema: m.ErrorResponse, value: error('CURSOR_EXPIRED') },
  missingDeadlineDraft: { schema: m.data(m.Plan), value: { data: plan } },
  invitationPlan: { schema: m.data(m.Plan), value: { data: plan } },
  claimSummary: { schema: m.data(m.TaskSummary), value: { data: { projection: 'claim_summary', visibleStatus: 'awaiting_acceptance', id: 'task_claim', labId: 'lab_synthetic', title: '合成认领事项', summary: '仅公开的必要摘要', deliverable: '清单', acceptanceCriteria: '缺项明确', schedule: unknownSchedule, initiatorId: 'member_A', reviewerId: 'member_A', version: 1, allowedActions: ['claim'], pendingInvitation: null } } },
  invitationSummary: { schema: m.data(m.TaskSummary), value: { data: { projection: 'claim_summary', visibleStatus: 'awaiting_acceptance', id: 'task_invited', labId: 'lab_synthetic', title: '合成受邀事项', summary: '接受前必要摘要', deliverable: '材料清单', acceptanceCriteria: '缺项明确', schedule: unknownSchedule, initiatorId: 'member_A', reviewerId: 'member_A', version: 1, allowedActions: ['decide'], pendingInvitation: { id: 'invitation_B', version: 1, scope: '材料清单', schedule: unknownSchedule } } } },
  blockedTask: { schema: m.data(m.Task), value: { data: m.Task.parse(task) } },
  pendingReview: { schema: m.data(m.Deliverable), value: { data: deliverable } },
  cancelledTask: { schema: m.data(m.Task), value: { data: m.Task.parse({ ...task, status: 'cancelled', blocker: null, allowedActions: [], version: 4 }) } },
  unknownAvailability: { schema: m.data(m.Member), value: { data: member } },
  versionConflict: { schema: m.ErrorResponse, value: error('VERSION_CONFLICT') },
  concurrentClaimFailure: { schema: m.ErrorResponse, value: error('ALREADY_CLAIMED') },
  modelUnavailable: { schema: m.ErrorResponse, value: error('MODEL_UNAVAILABLE') },
  privateCapabilityOwner: { schema: m.page(m.Capability), value: { data: [privateCapability], nextCursor: null } },
  privateCapabilityOther: { schema: m.page(m.Capability), value: { data: [], nextCursor: null } },
} as const

const todoOwner = { contactId: 'contact_synthetic_A', displayName: 'Synthetic A', kind: 'human', status: 'accepted' } as const
const createdTodo: PersonalWorkTask = {
  id: 'todo_synthetic', title: '检查合成实验记录', goal: '检查合成实验记录',
  owner: todoOwner, participants: [todoOwner], status: 'ready', summaryOnly: false,
  personalTodo: true, todoSource: 'manual', dueDate: null, notes: '', fileDeliverySupported: false,
  conversationId: null, sourceConversationId: null, sourceMessageId: null, agentContactId: null,
  turnId: null, result: null, version: 1, createdAt: at, updatedAt: at,
  allowedActions: ['complete', 'cancel', 'edit'],
}
const todoEdit = { expectedVersion: createdTodo.version, title: '核对合成实验记录', dueDate: '2026-09-24', notes: '对照合成样本清单核对编号。' }
const editedTodo: PersonalWorkTask = {
  ...createdTodo, title: todoEdit.title, goal: todoEdit.title, dueDate: todoEdit.dueDate,
  notes: todoEdit.notes, version: 2, updatedAt: '2026-09-21T08:05:00+08:00',
}
const completedTodo: PersonalWorkTask = {
  ...editedTodo, status: 'completed', version: 3, updatedAt: '2026-09-24T16:40:00+08:00', allowedActions: ['reopen'],
}
const personalTodoExamples = {
  createPersonalTodo: { body: { title: createdTodo.title }, task: createdTodo },
  updatePersonalTodo: { body: todoEdit, task: editedTodo },
  completePersonalTodo: { body: { expectedVersion: editedTodo.version }, task: completedTodo },
  reopenPersonalTodo: {
    body: { expectedVersion: completedTodo.version },
    task: { ...editedTodo, version: 4, updatedAt: '2026-09-24T16:45:00+08:00' },
  },
} as const

// Generate synthetic endpoint examples and replace structural defaults when an
// example needs to show specific business state.
type JsonShape = { const?: unknown; enum?: unknown[]; anyOf?: JsonShape[]; oneOf?: JsonShape[]; type?: string; properties?: Record<string, JsonShape>; required?: string[]; minItems?: number; items?: JsonShape; minimum?: number; exclusiveMinimum?: number; minLength?: number; format?: string; pattern?: string; default?: unknown }
function sample(s: JsonShape, key = ''): unknown {
  if ('const' in s) return s.const
  if (s.enum) return s.enum[0]
  const choices = s.anyOf ?? s.oneOf
  if (choices) return sample(choices.find(v => v.type === 'null') ?? choices[0]!, key)
  if (s.default !== undefined) return s.default
  if (s.type === 'null') return null
  if (s.type === 'object') return Object.fromEntries(Object.entries(s.properties ?? {}).filter(([name]) => s.required?.includes(name)).map(([name, shape]) => [name, sample(shape, name)]))
  if (s.type === 'array') return Array.from({ length: s.minItems ?? 0 }, () => sample(s.items!))
  if (s.type === 'boolean') return false
  if (s.type === 'integer' || s.type === 'number') return s.minimum ?? ((s.exclusiveMinimum ?? 0) + 1)
  if (key === 'endpoint') return 'https://agent.synthetic.invalid/v1/chat/completions'
  if (key === 'repository') return 'https://github.com/synthetic/fixture'
  if (key === 'revision' && s.pattern?.includes('{40}')) return 'a'.repeat(40)
  if (key === 'reviewedAt') return '2026-09-21'
  if (key === 'serviceOrigin') return 'https://agent.synthetic.invalid'
  if (key === 'baseUrl') return 'https://api.deepseek.com/anthropic'
  if (key === 'model') return 'deepseek-flash'
  if (key === 'timezone') return 'Asia/Shanghai'
  if (s.format === 'date') return '2026-09-21'
  if (s.format === 'date-time') return at
  if (s.format === 'uri') return 'http://synthetic.invalid'
  if (s.format === 'uuid') return '00000000-0000-4000-8000-000000000001'
  if (key === 'timeZone') return 'Asia/Shanghai'
  if (key === 'digest') return 'a'.repeat(64)
  if (key === 'cursor' && s.pattern?.includes('{64}')) return 'a'.repeat(64)
  if (key === 'sha256') return 'a'.repeat(64)
  if (key === 'contentBase64') return 'eA=='
  if (key === 'mediaType') return 'application/octet-stream'
  if (key === 'Idempotency-Key') return 'synthetic_command_0001'
  if (key === 'registrationToken') return 'synthetic_android_registration'
  return 'synthetic'.padEnd(s.minLength ?? 1, 'x')
}
export const endpointExamples = Object.fromEntries(Object.entries(routes).map(([name, route]) => {
  const request = sample(z.toJSONSchema(route.request, { unrepresentable: 'any' }) as JsonShape)
  if(name==='saveTeamRepository') (request as {body:{url:string}}).body.url='https://github.com/synthetic/team-library'
  if (name === 'updateAssistantProactiveSettings') (request as { body: unknown }).body = { mode: 'contextual', learnFromChat: true, expectedVersion: 1 }
  if (name === 'updatePersonalPriority') (request as { body: unknown }).body = { cardId: 'workbench_synthetic', expectedVersion: 0, quadrant: 'important_not_urgent', estimatedMinutes: 45 }
  if (name === 'updateMyResearchDirections' || name === 'updateLabResearchDirections') (request as { body: unknown }).body = { directions: ['Synthetic imaging'], expectedVersion: 1 }
  if (name === 'bindAndroidPushDevice') (request as { body: { provider?: string } }).body.provider = 'fcm'
  const memoryEntry = { title: '核对合成实验条件', text: '先集中核对合成样本，再确定对照组。', kind: 'decision', status: 'active' }
  if (name.startsWith('save') && name.endsWith('ScopedMemory'))
    (request as { body: unknown }).body = memoryEntry
  const response = name === 'content' || name === 'researchFileContent' || name === 'assistantWorkbenchChatSourceContent' ? new Uint8Array([120]) : sample(z.toJSONSchema(route.response, { unrepresentable: 'any' }) as JsonShape)
  if (name === 'getOutcomeContinuation' || name === 'recordOutcomeSubmission' || name === 'createOutcomeFollowUp' || name === 'getOutcomeFollowUpSource') {
    const ref = { kind: 'original', id: 'manuscript_synthetic', version: 2, sha256: 'a'.repeat(64) } as const
    const manuscript = { ...ref, filename: 'Synthetic submitted manuscript.pdf' }
    const dataset = { kind: 'data', id: 'experiment_synthetic', version: 1, sha256: 'b'.repeat(64) } as const
    const experiments = [{ ...dataset, title: 'Synthetic experiment observations.csv' }]
    const submission = { id: 'submission_synthetic', venue: 'Synthetic Journal', submittedOn: '2026-09-21' }
    const followUp = { taskId: 'revision_synthetic', kind: 'peer_revision', title: 'Respond to synthetic peer review', createdAt: at }
    const result = response as { data: unknown }
    if (name === 'recordOutcomeSubmission') {
      (request as { body: unknown }).body = { manuscript: ref, sourceVersion: 4, venue: submission.venue, submittedOn: submission.submittedOn, confirm: true }
      result.data = { ...submission, manuscript }
    } else if (name === 'createOutcomeFollowUp') {
      (request as { body: unknown }).body = { kind: followUp.kind, sourceVersion: 4, title: followUp.title,
        instructions: 'Clarify the matched controls in the response.', manuscript: ref, experiments: [dataset], submissionId: submission.id, confirm: true }
      result.data = followUp
    } else if (name === 'getOutcomeContinuation') {
      result.data = { manuscripts: [manuscript], experiments, submissions: [{ ...submission, manuscript }], followUps: [followUp] }
    } else result.data = { kind: followUp.kind, source: { archiveId: 'archive_synthetic', taskId: 'paper_synthetic', taskKind: 'personal',
      title: 'Synthetic paper', sourceVersion: 4, manuscript, submission, experiments, unavailableExperiments: 0 } }
  }
  if (name === 'recordOutcomeRevision' || name === 'adoptOutcomeRevisionMethod' || name === 'previewOutcomeRevisionMethod' ||
      name === 'compareOutcomeRevisionVersions') {
    const before = { id:'draft_synthetic', version:1, sha256:'a'.repeat(64), pageNumber:1, quote:'Kit compared against the baseline.' }
    const after = { id:'draft_synthetic', version:2, sha256:'b'.repeat(64), pageNumber:1, quote:'Kit compared to the baseline using a matched incubation time.' }
    const draft = { title:'State the comparison conditions', appliesWhen:'Comparative experiment reports',
      method:'State which conditions were matched before describing the difference.' }
    const rationale = 'The same interpretation risk arises in other reports of matched comparisons.'
    const change = { id:'revision_synthetic', actorId:'member_B', before, after, origin:'human', createdAt:at }
    const input = request as { body: unknown }
    const result = response as { data: unknown }
    if (name === 'recordOutcomeRevision') {
      input.body = { before,after,origin:'human',personallyEdited:true,confirm:true }
      result.data = { ...change, adoption:null }
    } else if (name === 'adoptOutcomeRevisionMethod') {
      input.body = { ...draft,rationale,confirm:true }
      result.data = { ...change, adoption:{ ...draft,rationale,skillId:'skill_synthetic',adoptedBy:'member_A',adoptedAt:at } }
    } else if (name === 'compareOutcomeRevisionVersions') {
      const ref = ({ id,version,sha256 }: typeof before) => ({ id,version,sha256 })
      input.body = { before:ref(before),after:ref(after) }
      result.data = { before,after }
    } else {
      result.data = { draft }
    }
  }
  if (name === 'teamProjectChanges') (response as { data: unknown }).data = {
    since: null, checkedAt: at, snapshot: 'synthetic_snapshot',
    projects: [{ id: 'project_synthetic', title: 'Synthetic project', progress: 'unknown' }],
    changes: [], truncated: false,
  }
  if (name === 'standaloneWorkbenchLearnedGuidance') {
    (request as {body:unknown}).body = {request:'Compare the replicate reports before drafting the results.'}
    ;(response as {data:unknown}).data = null
  }
  if (name === 'assistantWorkbenchLearnedGuidance') {
    (request as {body:{researchSkills?:string}}).body.researchSkills = 'catalog-v1'
    Object.assign(response as object,{data:null,researchGuidance:[]})
  }
  if (route.stage === 'LEARNING1') {
    const sourceId = '00000000-0000-4000-8000-000000000001'
    const skillId = '00000000-0000-4000-8000-000000000002'
    const file = { id:'synthetic_notes', revision:'a'.repeat(64), relativePath:'notes/replication.md', text:'Compare both replicate means before fitting.' }
    const source = {
      id:sourceId,name:'Synthetic records',version:1,status:'active',learningStatus:'ready',failureReason:null,
      fileCount:1,pendingCount:0,processedCount:1,failedCount:0,skillCount:1,updatedAt:at,
    }
    const skill = {
      id:skillId, sourceId, version:1, title:'Compare replicates', description:'Review sample consistency before fitting.',
      appliesWhen:'Multiple samples measure the same condition.', enabled:true, updatedAt:at,
    }
    const data = response as { data: unknown }
    const input = request as { body: unknown; params: { id?: string } }
    if (name === 'learningSources') data.data = [source]
    if (name === 'learningSource') data.data = source
    if (name === 'learningDocuments') {
      input.params.id = sourceId
      data.data = [{
        id:'00000000-0000-4000-8000-000000000003',purpose:'method',truncated:false,liveSourceCount:1,related:[],
        references:[{sourceId,sourceName:source.name,fileId:file.id,revision:file.revision,
          relativePath:file.relativePath,uploadedAt:at,latest:true,designation:'unconfirmed'}],
      }]
    }
    if (name === 'setLearningDocumentDesignation') {
      input.params.id = sourceId
      input.body = {expectedVersion:1,fileId:file.id,revision:file.revision,designation:'formal'}
      data.data = {...source,version:2}
    }
    if (name === 'syncLearningSource' || name === 'retryLearningSource') {
      if (name === 'syncLearningSource') input.body = { expectedVersion:0, name:source.name, upserts:[file], removeIds:[] }
      data.data = { ...source, learningStatus:'pending', pendingCount:1, processedCount:0, skillCount:0 }
    }
    if (name === 'revokeLearningSource') data.data = {
      ...source, name:'已撤销的资料', version:2, status:'revoked', learningStatus:'revoked',
      fileCount:0, processedCount:0, skillCount:0,
    }
    if (name === 'learnedSkills') data.data = [skill]
    if (name === 'learnedSkill' || name === 'setLearnedSkillEnabled' || name === 'learnedSkillRevisions' ||
        name === 'correctLearnedSkill' || name === 'restoreLearnedSkill') input.params.id = skillId
    if (name === 'learnedSkill') data.data = {
      ...skill, guidelines:[file.text], examples:[],
      references:[{ title:'Replicate check', text:'Look at the difference in means.', sourceIndexes:[0] }],
      sources:[{ fileId:file.id, revision:file.revision, relativePath:file.relativePath, start:0, end:file.text.length }],
    }
    if (name === 'setLearnedSkillEnabled') {
      input.body = { expectedVersion:1, enabled:false }
      data.data = { ...skill, enabled:false, version:2 }
    }
    if (name === 'learnedSkillRevisions') data.data = [{version:1,updatedAt:at,corrected:false}]
    if (name === 'correctLearnedSkill') {
      input.body = {expectedVersion:1,correction:{title:skill.title,description:skill.description,appliesWhen:skill.appliesWhen,guidelines:[file.text]}}
      data.data = {...skill,version:2}
    }
    if (name === 'restoreLearnedSkill') {
      input.body = {expectedVersion:2,revision:1}
      data.data = {...skill,version:3}
    }
  }
  if (name === 'createPersonalTodo' || name === 'updatePersonalTodo' || name === 'completePersonalTodo' || name === 'reopenPersonalTodo') {
    const { body, task } = personalTodoExamples[name]
    const todoRequest = request as { body: unknown; params: { id?: string } }
    const todoResponse = response as { data: unknown }
    todoRequest.body = body
    if (name !== 'createPersonalTodo') todoRequest.params.id = task.id
    todoResponse.data = task
  }
  if (name === 'assistantWorkbenchChatSource') (response as { data: { filename: string } }).data.filename = 'synthetic.md'
  if (name === 'personalPriorities' || name === 'updatePersonalPriority') {
    const priority = { cardId: 'workbench_synthetic', taskId: 'todo_synthetic', source: 'personal_task', quadrant:'important_not_urgent', estimatedMinutes:45, progressPercent:null, origin:'manual', estimatedMinutesOrigin:'manual', reason:null, stale:false, version:1 }
    const priorityResponse = response as {data:unknown}
    priorityResponse.data = name === 'personalPriorities' ? [priority] : priority
  }
  if (name === 'refreshPersonalPriorities') (response as {data:unknown}).data = {status:'current', remaining:0}
  if (name === 'saveTaskExploration' || name === 'taskExploration') {
    const example = { question: '重复测量能否改善拟合？', boundary: '仅比较合成样本', nextStep: '核对离群点',
      finding: '重复测量未改善拟合', findingKind: 'negative' }
    if (name === 'saveTaskExploration') (request as {body:unknown}).body = { ...example, expectedVersion: 0 }
    ;(response as {data:unknown}).data = { ...example, version: 1 }
  }
  if (name === 'saveTeamTaskResearch' || name === 'teamTaskResearch') {
    const research = {
      question: '重复测量能否改善拟合？', conditions: '仅比较合成样本',
      findingKind: 'negative', finding: '重复测量未改善拟合',
      decisions: '保留现有记录', openQuestions: '离群点是否有效？', nextStep: '复核原始表格', materials: [],
    }
    if (name === 'saveTeamTaskResearch') {
      (request as {body:unknown}).body = { ...research, expectedVersion: 0 }
      ;(response as {data:unknown}).data = { id: task.id, version: 1 }
    } else {
      (response as {data:unknown}).data = { ...research, version: 1, paused: true, pauseReason: '等待材料', canEdit: false, canPause: false }
    }
  }
  if (name === 'setTeamTaskResearchPause') {
    (request as {body:unknown}).body = { action: 'pause', reason: '等待材料', expectedVersion: 1, expectedTaskVersion: task.version }
    ;(response as {data:unknown}).data = { id: task.id, version: 2 }
  }
  if (name === 'pendingProjectHandoffs') {
    Object.assign(response as object, { data: [{ id: 'handoff_synthetic', projectId: 'project_synthetic',
      projectTitle: 'Synthetic project', createdBy: 'member_A', expiresAt: at }], nextCursor: null })
  }
  if (name === 'projectHandoffs') {
    (response as {data:unknown}).data = { candidates: [], offers: [] }
  }
  if (name === 'createProjectHandoff') {
    (request as {body:unknown}).body = { receiverId: member.id, tasks: [{ taskId: task.id, taskVersion: task.version, researchVersion: 1 }],
      note: '请复核合成研究记录', expiresInDays: 7 }
    ;(response as {data:unknown}).data = { id: 'handoff_synthetic', version: 1 }
  }
  if (name === 'decideProjectHandoff') {
    (request as {body:unknown}).body = { action: 'accept', expectedVersion: 1 }
    ;(response as {data:unknown}).data = { id: 'handoff_synthetic', version: 2 }
  }
  if (name === 'probePersonalModel') {
    const probeRequest = request as { body: unknown }
    const probeResponse = response as { data: unknown }
    probeRequest.body = {
      provider: 'custom', baseUrl: 'https://models.synthetic.invalid/v1', model: 'synthetic/probe-model',
      apiKey: 'synthetic-probe-key', check: 'connection',
    }
    const unchecked = { status: 'unknown', reason: 'not_checked' }
    probeResponse.data = {
      connection: { status: 'supported' }, models: unchecked, modelIds: [],
      capabilities: { streaming: unchecked, structuredOutput: unchecked, tools: unchecked }, persisted: false,
    }
  }
  if (name.endsWith('ScopedMemory')) (response as { data: unknown }).data = {
    current: `# 当前记忆\n\n## ${memoryEntry.title}\n\n${memoryEntry.text}\n`,
    log: `# 记忆记录\n\n- ${at} 新增：${memoryEntry.title}\n`,
    canWrite: true,
    entries: [{ ...memoryEntry, id: 'memory_00000000-0000-4000-8000-000000000001', version: 1, editable: true }],
  }
  if (name === 'bindAndroidPushDevice') (response as { data: { bindingId: string } }).data.bindingId = '00000000-0000-4000-8000-000000000002'
  if (name === 'assistantProactiveSettings') (response as { data: unknown }).data = { mode: 'contextual', learnFromChat: true, version: 1 }
  if (name === 'updateAssistantProactiveSettings') (response as { data: unknown }).data = { mode: 'contextual', learnFromChat: true, version: 2 }
  if (name === 'myResearchDirections' || name === 'labResearchDirections') (response as { data: unknown }).data = { directions: [], canEdit: name === 'myResearchDirections', version: 1 }
  if (name === 'updateMyResearchDirections' || name === 'updateLabResearchDirections') (response as { data: unknown }).data = { directions: ['Synthetic imaging'], canEdit: true, version: 2 }
  if (name === 'assistantLiteratureRecommendations') (response as { data: unknown }).data = {
    source: 'personal', directions: ['Synthetic imaging'], updatedAt: at,
    batchId: 'synthetic_batch', messageId: 'synthetic_assistant_reply',
    items: [{ id: '9999.99999v1', title: 'Synthetic paper for an interface example', authors: ['Synthetic Author'], batchId: 'synthetic_batch', messageId: 'synthetic_assistant_reply' }],
  }
  if (name === 'workbenchLiteratureRecommendations' || name === 'refreshWorkbenchLiteratureRecommendations') (response as { data: unknown }).data = {
    source: 'personal', directions: ['Synthetic imaging'], updatedAt: at, batchId: 'synthetic_workbench_batch',
    items: [{ id: '9999.99999', title: 'Synthetic paper for an interface example', authors: ['Synthetic Author'], batchId: 'synthetic_workbench_batch' }],
  }
  return [name, { contractVersion: m.contractVersion, synthetic: true, method: route.method, path: route.path, stage: route.stage, status: route.status, request: route.request.parse(request), response: route.response.parse(response) }]
}))
