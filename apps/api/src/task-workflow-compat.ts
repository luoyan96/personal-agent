/** Keep older strict desktop readers usable while advertising handoff actions
 * only to clients that understand them. Business authorization is unchanged. */
export function taskWorkflowProjection(name: string, value: unknown, modern: boolean): unknown {
  if (modern) return value;
  const result = JSON.parse(JSON.stringify(value));
  const visit = (item: any) => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item.allowedActions)) item.allowedActions = item.allowedActions.filter((action: string) => action !== 'cancel_invitation');
    // Older event readers use a closed enum. Keep the precise summary while
    // presenting the cancellation as a withdrawal of the invitation.
    if (item.kind === 'invitation_cancelled' && typeof item.taskId === 'string' && typeof item.resourceVersion === 'number') item.kind = 'withdrawn';
    for (const child of Object.values(item)) if (child && typeof child === 'object') visit(child);
  };
  visit(result);
  if (name === 'overview') Object.assign(result.data, { blockedTaskIds: [], blockedTaskIdsTruncated: false });
  if (name === 'researchWorkspace') result.summary.blocked = 0;
  return result;
}

export function teamCoordinationProjection(value: unknown, modern: boolean): unknown {
  if (modern) return value
  const result: unknown=JSON.parse(JSON.stringify(value))
  const legacyEvents: Record<string,string>={review_started:'execution_updated',dependency_version_selected:'impacts_acknowledged',parent_changed:'execution_updated'}
  const visit=(item: unknown) => {
    if (!item || typeof item!=='object') return
    const record=item as Record<string,unknown>
    if (typeof record.taskId==='string' && 'requiredRevision' in record) delete record.phase
    if (typeof record.taskId==='string' && 'commitment' in record) delete record.role
    if ('allocation' in record || ('memberId' in record && 'deadline' in record && 'deliverable' in record)) delete record.reviewerId
    if (typeof record.taskId==='string' && typeof record.resourceVersion==='number' && typeof record.kind==='string')
      record.kind=legacyEvents[record.kind]??record.kind
    if (record.comment==='' && (record.decision==='accepted'||record.decision==='changes_requested') && 'reviewerId' in record)
      record.comment=' '
    for (const value of Object.values(record)) visit(value)
  }
  visit(result)
  return result
}

const taskHomeRoutes = new Set([
  'workbench', 'personalWorkTask', 'createPersonalWorkTask', 'activatePersonalWorkTask', 'decidePersonalWorkTask',
  'invitePersonalWorkContact', 'runPersonalWorkTask', 'submitPersonalWorkResult', 'reviewPersonalWorkResult',
  'cancelPersonalWorkTask', 'createPersonalTodo', 'updatePersonalTodo', 'completePersonalTodo', 'reopenPersonalTodo',
  'createPersonalTodoProgress', 'updatePersonalTodoProgress', 'deletePersonalTodoProgress', 'expandPersonalTodo',
  'researchWorkspace', 'actionItems', 'planTasks', 'createPlan', 'getPlan', 'editPlan', 'confirmPlan',
  'planRequest', 'getPlanRequest', 'cancelPlanning', 'tasks', 'task', 'start', 'cancelInvitation', 'cancelTask',
  'revokeAccess', 'events', 'completeTeamTask', 'teamTaskTree', 'createTeamTaskNode', 'editTeamTaskNode',
  'activateTeamTaskNode', 'placeTeamTask',
])

/** Project only typed task DTOs for older clients that use strict response schemas. */
export function taskHomeProjection(name: string, value: unknown, modern: boolean): unknown {
  if (modern || !taskHomeRoutes.has(name)) return value
  const result: unknown = JSON.parse(JSON.stringify(value))
  const visit = (item: unknown) => {
    if (!item || typeof item !== 'object') return
    const record = item as Record<string, unknown>
    if (record.completionMode === 'direct') {
      for (const key of ['allowedActions','nextActions']) {
        const actions = record[key]
        if (Array.isArray(actions)) record[key] = actions.filter(action => action !== 'complete')
      }
    }
    for (const key of ['completionMode','completionNote','expectedDeliverable','personalWorkspace','expandedTeamTaskId','homeExecution','homeExecutionMine','homeExecutionRequestId','homeBlockedByDependency','hasPrivateHistory'])
      delete record[key]
    if (record.kind === 'completed' && typeof record.taskId === 'string' && typeof record.resourceVersion === 'number')
      record.kind = 'execution_updated'
    for (const child of Object.values(record)) visit(child)
  }
  visit(result)
  return result
}
