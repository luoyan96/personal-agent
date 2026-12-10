const personalTaskRoutes = new Set(["personalWorkTask", "createPersonalWorkTask", "activatePersonalWorkTask", "decidePersonalWorkTask", "invitePersonalWorkContact", "runPersonalWorkTask", "submitPersonalWorkResult", "reviewPersonalWorkResult", "cancelPersonalWorkTask", "completePersonalTodo"]);
/** Project only known DTOs after current authorization, including idempotent replays. */
export function personalWorkProjection(name: string, value: unknown, modern: boolean, workbenchJobs = false, htmlEdits = false, fileDelegations = false, personalTodos = false): unknown {
  if ((modern && workbenchJobs && fileDelegations && personalTodos) || (name !== "workbench" && !personalTaskRoutes.has(name))) return value;
  const result = value as { data: any };
  const legacy = (task: any) => {
    const { fileDeliverySupported, workbenchJob, ...rest } = task;
    if (modern) rest.fileDeliverySupported = fileDeliverySupported;
    if (!personalTodos) {
      delete rest.personalTodo;
      rest.allowedActions = rest.allowedActions.filter((action: string) => action !== "complete");
    }
    if (workbenchJobs && workbenchJob && (workbenchJob.delegation ? fileDelegations : fileDelegations || htmlEdits || workbenchJob.format !== 'html')) rest.workbenchJob = workbenchJob;
    if (!modern && rest.result) {
      const { sources: _sources, reviewComment: _comment, changesRequested: _changesRequested, ...result } = rest.result;
      rest.result = result;
    }
    return rest;
  };
  return { ...result, data: name === "workbench" ? result.data.map(legacy) : legacy(result.data) };
}
