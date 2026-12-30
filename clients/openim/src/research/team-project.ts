import type { ResearchWorkspaceRow, TaskModel, TeamTaskNodeModel } from "@research-agent-platform/contracts";
import { isFullTask } from "./research-team";

export function projectTaskStatus(row?: ResearchWorkspaceRow, draft?: TeamTaskNodeModel["draft"]) {
  const task = row?.task;
  if (!task) return draft ? "draft" : "unavailable";
  return isFullTask(task) ? task.status : task.visibleStatus ?? "unavailable";
}

type ProjectTask = ResearchWorkspaceRow["task"];
export type ProjectDependency = { from: ProjectTask; to: TaskModel; condition: TaskModel["dependencies"][number] };
export type ProjectTaskRelations = { upstream: ProjectDependency[]; downstream: ProjectDependency[] };

export function projectDependencyLabel(condition: ProjectDependency["condition"]) {
  const expected = condition.kind === "accepted_deliverable" ? "需要已验收成果" : "需要已确认决定";
  const phase = condition.phase==="before_start"?"开始前满足":condition.phase==="before_submit"?"提交前满足":condition.phase==="reference"?"仅供参考":undefined;
  return [phase,condition.phase==="reference" ? undefined : expected,condition.requiredRevision===null?undefined:`版本 ${condition.requiredRevision}`].filter(Boolean).join(" · ");
}

export function projectTaskMember(row: ResearchWorkspaceRow, memberId: string, actorId: string) {
  const { task } = row;
  return [task.initiatorId, task.reviewerId, row.acceptedAssignment?.memberId, row.pendingInvitation?.memberId].includes(memberId) ||
    (isFullTask(task) ? task.leadId === memberId || task.participantIds?.includes(memberId) :
      Boolean(task.pendingInvitation && memberId === actorId));
}

export function projectDeliverable(row?: ResearchWorkspaceRow) {
  if (!row) return;
  return isFullTask(row.task) ? row.acceptedAssignment?.commitment?.scope || row.expectedDeliverable : row.task.deliverable;
}

export function projectDependencies(rows: ResearchWorkspaceRow[], visibleIds: ReadonlySet<string>) {
  const tasks = new Map(rows.map(({ task }) => [task.id, task]));
  const edges: ProjectDependency[] = [];
  const byTask = new Map<string, ProjectTaskRelations>();
  const links = (id: string) => {
    let links = byTask.get(id);
    if (!links) {
      links = { upstream: [], downstream: [] };
      byTask.set(id, links);
    }
    return links;
  };
  // A downstream projection may authorize its dependency and a separate summary may
  // authorize naming its upstream. A summary never supplies its own relationships.
  for (const to of tasks.values()) {
    if (!isFullTask(to)) continue;
    for (const condition of to.dependencies) {
      const from = tasks.get(condition.taskId);
      if (!from || from.id === to.id || !(visibleIds.has(from.id) || visibleIds.has(to.id))) continue;
      const edge = { from, to, condition };
      edges.push(edge);
      links(from.id).downstream.push(edge);
      links(to.id).upstream.push(edge);
    }
  }
  return { edges, byTask };
}

export const projectGraphCard = { width: 224, height: 108 };

export function layoutProjectDependencies(edges: ProjectDependency[], visibleTasks: ResearchWorkspaceRow["task"][]) {
  const tasks = new Map(visibleTasks.map(task => [task.id, task]));
  const parents = new Map<string, string[]>();
  for (const { from, to } of edges) {
    tasks.set(from.id, from);
    tasks.set(to.id, to);
    const upstream = parents.get(to.id) ?? [];
    upstream.push(from.id);
    parents.set(to.id, upstream);
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const getDepth = (id: string): number => {
    const placed = depths.get(id);
    if (placed !== undefined) return placed;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const depth = Math.max(0, ...(parents.get(id) || []).map(upstream => getDepth(upstream) + 1));
    visiting.delete(id);
    depths.set(id, depth);
    return depth;
  };
  const rowsByDepth = new Map<number, number>();
  const padding = 20;
  let width = 0, height = 0;
  const nodes = Array.from(tasks.values(), (task) => {
    const depth = getDepth(task.id);
    const row = rowsByDepth.get(depth) ?? 0;
    rowsByDepth.set(depth, row + 1);
    const x = padding + depth * (projectGraphCard.width + 96);
    const y = padding + row * (projectGraphCard.height + 18);
    width = Math.max(width, x + projectGraphCard.width + padding);
    height = Math.max(height, y + projectGraphCard.height + padding);
    return { task, x, y };
  });
  return { nodes, width, height };
}
