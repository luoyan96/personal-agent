import type {
  ResearchWorkspaceRow,
  ResponseFor,
  TeamProjectTaskReference,
  TeamTaskNodeModel,
  TeamTreePreview,
} from "@research-agent-platform/contracts";

type TreePage = ResponseFor<"teamTaskTree">;
type TreeQuery = { cursor?: string; snapshot: string; limit: number };

export async function collectTeamTaskTree(
  read: (query: TreeQuery, signal: AbortSignal) => Promise<TreePage>,
  snapshot: string,
  signal: AbortSignal,
) {
  const nodes: TeamTaskNodeModel[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    signal.throwIfAborted();
    const result = await read({ limit: 100, snapshot, cursor }, signal);
    signal.throwIfAborted();
    if (result.snapshot.token !== snapshot)
      throw new Error("任务树在读取期间发生变化，请刷新后重试。");
    for (const node of result.data) {
      if (ids.has(node.id)) throw new Error("任务树分页重复，请刷新后重试。");
      ids.add(node.id);
      nodes.push(node);
    }
    if (!result.nextCursor) return { nodes, truncated: false };
    if (cursors.has(result.nextCursor))
      throw new Error("任务树分页重复，请刷新后重试。");
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return { nodes, truncated: true };
}

export const teamNodeLabel = {
  direction: "方向",
  project: "项目",
  task: "任务",
} satisfies Record<TeamTaskNodeModel["kind"], string>;

export type TeamTaskBranch = {
  node: TeamTaskNodeModel;
  children: TeamTaskBranch[];
};

export function splitTeamTaskRoots(roots: TeamTaskBranch[]) {
  return {
    hierarchy: roots.filter(({ node }) => node.kind !== "task"),
    unclassified: roots.flatMap(({ node }) => node.kind === "task" ? [node] : []),
  };
}

const cardSizes = {
  root: { width: 388, height: 77 },
  direction: { width: 294, height: 79 },
  project: { width: 300, height: 80 },
  task: { width: 278, height: 138 },
};

type PositionedNode = {
  node: TeamTaskNodeModel;
  left: number;
  top: number;
  width: number;
  height: number;
  root: boolean;
  hasChildren: boolean;
};

export function layoutTeamTaskForest(roots: TeamTaskBranch[], closed: ReadonlySet<string>) {
  const gap = 26;
  const padding = 40;
  const levelHeights: number[] = [];
  const nodes: PositionedNode[] = [];
  const links: { from: PositionedNode; to: PositionedNode[] }[] = [];

  function measure(branch: TeamTaskBranch, depth: number): MeasuredBranch {
    const { node } = branch;
    const size = cardSizes[depth === 0 && node.kind === "direction" ? "root" : node.kind];
    levelHeights[depth] = Math.max(levelHeights[depth] || 0, size.height);
    const children = closed.has(node.id)
      ? []
      : branch.children.map((child) => measure(child, depth + 1));
    const childWidth = totalWidth(children);
    return { branch, size, children, childWidth, width: Math.max(size.width, childWidth) };
  }

  type MeasuredBranch = {
    branch: TeamTaskBranch;
    size: { width: number; height: number };
    children: MeasuredBranch[];
    childWidth: number;
    width: number;
  };
  function totalWidth(branches: MeasuredBranch[]) {
    return branches.reduce((sum, branch) => sum + branch.width, 0) +
      Math.max(0, branches.length - 1) * gap;
  }

  const measured = roots.map((root) => measure(root, 0));
  let bottom = 33;
  const levelTops = levelHeights.map((height, depth) => {
    const top = bottom;
    bottom += height + (depth === 1 ? 41 : 59);
    return top;
  });

  function position(branch: MeasuredBranch, depth: number, left: number): PositionedNode {
    const center = left + branch.width / 2;
    const placed = {
      node: branch.branch.node,
      left: center - branch.size.width / 2,
      top: levelTops[depth],
      ...branch.size,
      root: depth === 0 && branch.branch.node.kind === "direction",
      hasChildren: branch.branch.children.length > 0,
    };
    nodes.push(placed);
    let childLeft = center - branch.childWidth / 2;
    const children = branch.children.map((child) => {
      const result = position(child, depth + 1, childLeft);
      childLeft += child.width + gap;
      return result;
    });
    if (children.length) links.push({ from: placed, to: children });
    return placed;
  }

  let left = padding;
  for (const branch of measured) {
    position(branch, 0, left);
    left += branch.width + gap;
  }
  return { nodes, links, width: totalWidth(measured) + 2 * padding, height: bottom + 40 };
}

export function teamTaskForest(nodes: TeamTaskNodeModel[]) {
  const branches = new Map<string, TeamTaskBranch>(
    nodes.map((node) => [node.id, { node, children: [] }]),
  );
  const roots: TeamTaskBranch[] = [];
  for (const branch of branches.values()) {
    const parent = branch.node.parentId && branches.get(branch.node.parentId);
    if (parent) parent.children.push(branch);
    // A truncated read can include a child whose parent hasn't been loaded.
    else if (!branch.node.parentId) roots.push(branch);
  }
  return roots;
}

export const isProjectReferenceNode = (node: TeamTaskNodeModel) => node.id.startsWith("reference:");

export function includeProjectTaskReferences(
  nodes: TeamTaskNodeModel[],
  references: TeamProjectTaskReference[],
  rows: ResearchWorkspaceRow[],
) {
  if (!references.length) return nodes;
  const byId = new Map(nodes.map(node => [node.id,node]));
  const byTask = new Map(nodes.flatMap(node => node.taskId ? [[node.taskId,node] as const] : []));
  const tasks = new Map(rows.map(row => [row.task.id,row.task]));
  const nearestProject = (node: TeamTaskNodeModel | undefined) => {
    const visited = new Set<string>();
    let parentId = node?.parentId;
    while (parentId && !visited.has(parentId)) {
      const parent = byId.get(parentId);
      if (parent?.kind === "project") return parent.id;
      visited.add(parentId);
      parentId = parent?.parentId;
    }
  };
  return nodes.concat(references.flatMap(({ taskId,projectId }): TeamTaskNodeModel[] => {
    const task = tasks.get(taskId);
    if (!task || byId.get(projectId)?.kind !== "project" || nearestProject(byTask.get(taskId)) === projectId) return [];
    return [{ id:`reference:${projectId}:${taskId}`,parentId:projectId,kind:"task",title:task.title,
      version:task.version,createdBy:task.initiatorId,canEdit:false,taskId,draft:null }];
  }));
}

export function defaultClosedProjects(nodes: TeamTaskNodeModel[], focused: boolean) {
  const projects = nodes.filter(node => node.kind === "project");
  return new Set(focused || projects.length < 3 ? [] : projects.map(project => project.id));
}

/** Overlay the signed proposal on the visible tree for review only. These objects
 * never enter the editing or creation paths or the task read cache. */
export function overlayTeamTreePreview(nodes: TeamTaskNodeModel[], preview: TeamTreePreview, actorId: string) {
  const merged = new Map(nodes.map(node => [node.id, node]));
  const ids = preview.nodes.map((node, index) => node.existingId ?? `\u0000preview:${index}`);
  const markers = new Map<string, "new" | "existing">();
  preview.nodes.forEach((node, index) => {
    const id = ids[index];
    const existing = merged.get(id);
    markers.set(id, node.existingId === null ? "new" : "existing");
    merged.set(id, {
      version: 1, createdBy: actorId, taskId: null, draft: null,
      ...existing,
      id, kind: node.kind, title: node.title,
      parentId: node.parent === null ? null : ids[node.parent],
      canEdit: false,
    });
  });
  return { nodes: [...merged.values()], markers };
}

export function teamTaskSearchText(row: ResearchWorkspaceRow) {
  return row.task.title.toLocaleLowerCase();
}

export function filterTeamTaskForest(
  roots: TeamTaskBranch[],
  {
    rows,
    draftMatches,
    search,
    parentId,
    filterTasks,
  }: {
    rows: Map<string, ResearchWorkspaceRow>;
    draftMatches: (node: TeamTaskNodeModel) => boolean;
    search: string;
    parentId?: string;
    filterTasks: boolean;
  },
): TeamTaskBranch[] {
  const visit = (
    { node, children }: TeamTaskBranch,
    withinParent: boolean,
    ancestorMatches: boolean,
  ): TeamTaskBranch[] => {
    const inSelection = withinParent || node.id === parentId;
    const titleMatches =
      ancestorMatches || node.title.toLocaleLowerCase().includes(search);
    const visibleChildren = children.flatMap((child) =>
      visit(child, inSelection, titleMatches),
    );
    if (visibleChildren.length) return [{ node, children: visibleChildren }];
    if (!inSelection) return [];
    if (node.kind !== "task")
      return !filterTasks && titleMatches ? [{ node, children: [] }] : [];
    const row = node.taskId ? rows.get(node.taskId) : undefined;
    const matches = node.taskId ? Boolean(row) || !filterTasks : draftMatches(node);
    const textMatches = titleMatches || (row && teamTaskSearchText(row).includes(search));
    return matches && textMatches ? [{ node, children: [] }] : [];
  };
  return roots.flatMap((root) => visit(root, !parentId, !search));
}

export function teamParentOptions(nodes: TeamTaskNodeModel[], nodeId?: string) {
  const roots = teamTaskForest(nodes);
  const options = [{ value: "", label: "任务树根部" }];
  const visit = ({ node, children }: TeamTaskBranch, parent: string) => {
    if (node.id === nodeId || node.kind === "task") return;
    const label = parent ? parent + " / " + node.title : node.title;
    options.push({ value: node.id, label });
    for (const child of children) visit(child, label);
  };
  for (const root of roots) visit(root, "");
  return options;
}
