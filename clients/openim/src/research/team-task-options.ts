import { researchApi } from "./api";
import { isFullTask } from "./research-team";
import { collectTeamWorkspace } from "./team-progress";

export async function readTeamTaskOptions(labId: string, taskId: string, signal: AbortSignal) {
  const workspace = await collectTeamWorkspace((query, signal) => researchApi("researchWorkspace",{
    params:{id:labId},query:{scope:"lab",...query},signal,
  }),signal);
  return workspace.data.map(row=>row.task).filter(isFullTask).filter(task=>task.id!==taskId && task.status!=="cancelled");
}
