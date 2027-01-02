import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import * as workspaceLabels from "../src/research/workspace-labels.ts";
import * as team from "../src/research/research-team.ts";
async function loadTeamModule(name) {
  const source = await readFile(
    new URL(`../src/research/${name}.ts`, import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInThisContext("(function(module,exports,require){" + compiled + "\n})")(
    mod,
    mod.exports,
    () => team,
  );
  return mod.exports;
}
const teamProgress = await loadTeamModule("team-progress");
const teamProject = await loadTeamModule("team-project");
const { collectTeamWorkspace, teamDirections } = teamProgress;
const tree = await loadTeamModule("team-task-tree");
const { collectTeamTaskTree, teamTaskForest, filterTeamTaskForest, layoutTeamTaskForest, splitTeamTaskRoots, teamParentOptions, overlayTeamTreePreview } = tree;
const row = (id, planId, status = "unassigned", extra = {}) => ({
  task: planId
    ? { id, planId, title: id, status, dependencies: [], participantIds: [] }
    : { id, projection: "claim_summary", title: id, visibleStatus: status },
  planGoal: null,
  latestDeliverable: null,
  acceptedAssignment: null,
  pendingInvitation: null,
  ...extra,
});
const snapshot = { token: "revision-1" };
const page = (data, nextCursor = null) => ({
  data,
  nextCursor,
  snapshot,
  summary: { total: 201 },
});

test("team list rows and the weekly detail open the same full work page through the controlled route", async () => {
  const source = await readFile(new URL("../src/research/ResearchTeamWorkbench.tsx", import.meta.url), "utf8");
  const effects = [], states = [];
  let cursor = 0;
  const taskRow = row("selected_team_task", "plan_1", "in_progress");
  Object.assign(taskRow.task, { allowedActions: ["submit"], goal: "Synthetic task", leadId: "member_1", schedule: { hardDeadline: null, committed: null } });
  const treeData = { nodes: [treeNode("project_1", null, "project", "第一项目"), treeNode("project_2", null, "project", "第二项目")], truncated: false };
  const jsx = (type, props) => ({ type, props });
  const imports = {
    react: {
      useState(initial) { const at = cursor++; if (!(at in states)) states[at] = typeof initial === "function" ? initial() : initial; return [states[at], next => { states[at] = typeof next === "function" ? next(states[at]) : next; }]; },
      useEffect(effect) { effects.push(effect); }, useLayoutEffect() {}, useMemo: compute => compute(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    antd: { Alert: "Alert", Button: "Button", Drawer: "Drawer", Input: { Search: "Search" }, Segmented: "Segmented", Select: "Select" },
    "./store": { useResearchStore: selector => selector({ generation: 1, actor: { spaceKind: "laboratory", member: { id: "member_1", labId: "lab_1" } } }) },
    "./useResearchRead": { useResearchRead: (_read, key) => ({ data: key.startsWith("team-progress-members") ? { data: [] } : { data: [taskRow], tree: treeData, summary: { total: 1, awaitingReview: 0, accepted: 0 } }, refresh: async () => {} }) },
    "./research-team": team,
    "./team-progress": teamProgress,
    "./team-project": teamProject,
    "./workspace-labels": workspaceLabels,
    "./TaskWorkspace": { TaskWorkspace: "TaskWorkspace", TaskReadNotice: "TaskReadNotice", WorkspaceTaskDetail: "WorkspaceTaskDetail" },
    "./TaskWeekSchedule": { TaskWeekSchedule: "TaskWeekSchedule", taskDate: () => "2026-11-26", taskDeadline: () => undefined, taskSchedule: () => undefined },
    "./TeamTaskTree": { TeamTaskTree: "TeamTaskTree" },
    "./service-version": { supportsTeamCoordination: () => true, supportsResearchCollaboration: () => true },
    "./team-task-tree": tree,
  };
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    module, exports: module.exports, require: name => imports[name] || {},
  });
  const requests = [];
  const props = { layout: "list", detailOpen: false, onPlan() {}, onSelectTask: (...args) => requests.push(args) };
  props.onProjectSelection = id => { props.requestedProject = id; };
  const render = () => { cursor = 0; return module.exports.ResearchTeamWorkbench(props); };
  const find = node => Array.isArray(node) ? node.flatMap(find) : node && typeof node === "object" ? [node, ...find(node.props?.children)] : [];
  const initial = find(render());
  assert.equal(initial.some(node => node.type === "WorkspaceTaskDetail"), false);
  while (effects.length) effects.shift()();
  assert.equal(requests.length, 0);
  initial.find(node => node.props?.className === "blue-team-columns blue-team-task-row").props.onClick();
  assert.deepEqual(requests, [["selected_team_task", true]]);
  props.selectedTask = requests[0][0];
  props.detailOpen = true;
  const fullPage = find(render());
  const detail = fullPage.find(node => node.type === "WorkspaceTaskDetail");
  assert.equal(detail.props.taskId, "selected_team_task");
  assert.equal(detail.props.kind, "research");
  assert.equal(fullPage.find(node => node.props?.className === "team-task-list-host").props.hidden, true);
  assert.equal(fullPage.filter(node => node.type === "WorkspaceTaskDetail").length, 1);
  fullPage.find(node => node.type === "Button" && node.props.children === "返回任务列表").props.onClick();
  assert.deepEqual(requests.at(-1), [undefined]);

  props.layout = "week";
  props.detailOpen = false;
  const week = find(render());
  assert.equal(week.find(node => node.props?.className === "team-task-list-host").props.hidden, false);
  assert.equal(week.filter(node => node.type === "WorkspaceTaskDetail").length, 1);
  week.find(node => node.type === "Button" && node.props.children === "打开任务工作页").props.onClick();
  assert.deepEqual(requests.at(-1), ["selected_team_task", true]);
  props.detailOpen = true;
  const weekFull = find(render());
  assert.equal(weekFull.find(node => node.props?.className === "team-task-list-host").props.hidden, true);
  assert.equal(weekFull.filter(node => node.type === "WorkspaceTaskDetail").length, 1);
  weekFull.find(node => node.type === "Button" && node.props.children === "返回周安排").props.onClick();
  assert.deepEqual(requests.at(-1), ["selected_team_task"]);

  props.layout = "list";
  props.treeAvailable = true;
  const projectFull = find(render());
  assert.equal(projectFull.find(node => node.props?.className === "team-task-list-host").props.hidden, true);
  assert.ok(projectFull.some(node => node.type === "TeamTaskTree"));
  projectFull.find(node => node.type === "Button" && node.props.children === "返回项目详情").props.onClick();
  assert.deepEqual(requests.at(-1), [taskRow.task.id]);
  props.detailOpen = false;
  const project = find(render());
  assert.equal(project.find(node => node.props?.className === "team-task-list-host").props.hidden, false);
  assert.ok(project.some(node => node.type === "TeamTaskTree"));
  const drawer = project.find(node => node.type === "Drawer" && node.props.title === "任务详情");
  assert.equal(find(drawer).find(node => node.type === "WorkspaceTaskDetail").props.taskId, taskRow.task.id);
  drawer.props.extra.props.onClick();
  assert.deepEqual(requests.at(-1), [taskRow.task.id, true]);
  drawer.props.onClose();
  assert.deepEqual(requests.at(-1), []);

  const treeProps = () => find(render()).find(node => node.type === "TeamTaskTree").props;
  const toolbar = () => find(treeProps().renderToolbar("快速新建"));
  toolbar().find(node => node.type === "Button" && node.props["aria-expanded"] === false).props.onClick();
  toolbar().find(node => node.props["aria-label"] === "按参与成员筛选").props.onChange("other_member");
  assert.equal(treeProps().matchingRows.size, 0);
  const switcher = toolbar().find(node => node.props["aria-label"] === "搜索并切换项目");
  assert.equal(switcher.props.showSearch, true);
  assert.deepEqual(Array.from(switcher.props.options, item => item.label), ["第一项目", "第二项目"]);
  switcher.props.onChange("project_2");
  assert.deepEqual(requests.at(-1), []);
  assert.equal(treeProps().parentId, "project_2");
  assert.equal(treeProps().matchingRows.size, 1);
  assert.equal(toolbar().find(node => node.props["aria-label"] === "按参与成员筛选").props.value, undefined);
});

test("directions use persisted plan IDs and never merge summary projections or matching titles", () => {
  const groups = teamDirections([
    row("a", "p"),
    row("b", "p"),
    row("a2", "q"),
    row("a3", null),
  ]);
  assert.deepEqual(
    groups.map((g) => g.rows.length),
    [2, 1, 1],
  );
  assert.equal(groups[0].ownGoal, false);
  assert.match(groups[0].title, /a等 2 项任务/);
  assert.equal(groups[2].id, "task:a3");
});
test("only the returned owner goal is a plan title; pending invitations stay planned", () => {
  const [group] = teamDirections([
    row("a", "p", "awaiting_acceptance", { planGoal: "本人私人目标" }),
    row("b", "p"),
  ]);
  assert.equal(group.title, "本人私人目标");
  assert.equal(group.ownGoal, true);
  assert.equal(group.stage, "planned");
  assert.equal(group.accepted, 0);
});
test("progress requires the current reviewed result, excludes cancelled tasks and does not call a submission completion", () => {
  const [group] = teamDirections([
    row("a", "p", "completed", {
      latestDeliverable: { review: { decision: "accepted" } },
    }),
    row("b", "p", "in_review", { latestDeliverable: { review: null } }),
    row("c", "p", "cancelled"),
    row("d", "p", "completed", {
      latestDeliverable: { review: { decision: "changes_requested" } },
    }),
  ]);
  assert.equal(group.total, 3);
  assert.equal(group.accepted, 1);
  assert.equal(group.cancelled, 1);
  assert.equal(group.stage, "active");
  assert.equal(teamDirections([row("x", "x", "cancelled")])[0].stage, "closed");
});
test("collects all authorized pages under one snapshot and forwards cancellation", async () => {
  const calls = [],
    controller = new AbortController();
  const result = await collectTeamWorkspace(async (query, signal) => {
    calls.push(query);
    assert.equal(signal, controller.signal);
    return query.cursor ? page([row("b", "p")]) : page([row("a", "p")], "c1");
  }, controller.signal);
  assert.equal(result.data.length, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(calls[1], { limit: 100, cursor: "c1", snapshot: "revision-1" });
});
test("rejects changed snapshots, repeated cursors, duplicate tasks and failed later pages instead of showing partial progress", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(
    collectTeamWorkspace(
      async (q) =>
        q.cursor
          ? { ...page([row("b", "p")]), snapshot: { token: "revision-2" } }
          : page([row("a", "p")], "c"),
      signal,
    ),
    /发生变化/,
  );
  await assert.rejects(
    collectTeamWorkspace(
      async (q) => page([row(q.cursor ? "b" : "a", "p")], "c"),
      signal,
    ),
    /分页重复/,
  );
  await assert.rejects(
    collectTeamWorkspace(
      async (q) => page([row("a", "p")], q.cursor ? null : "c"),
      signal,
    ),
    /分页重复/,
  );
  await assert.rejects(
    collectTeamWorkspace(async (q) => {
      if (q.cursor) throw new Error("403");
      return page([row("a", "p")], "c");
    }, signal),
    /403/,
  );
});
test("bounded reads mark partial coverage explicitly and aborts never return old facts", async () => {
  let n = 0;
  const result = await collectTeamWorkspace(
    async () => page([row(String(++n), "p")], String(n)),
    new AbortController().signal,
  );
  assert.equal(n, 10);
  assert.equal(result.truncated, true);
  const controller = new AbortController();
  n = 0;
  await assert.rejects(
    collectTeamWorkspace(async () => {
      n++;
      controller.abort();
      return page([row("a", "p")]);
    }, controller.signal),
  );
  assert.equal(n, 1);
});

test("dependency order is stable even when API rows arrive newest first", () => {
  const first = row("first", "p", "completed"),
    second = row("second", "p", "ready"),
    third = row("third", "p", "ready");
  second.task.dependencies = [{ taskId: "first" }];
  third.task.dependencies = [{ taskId: "second" }];
  assert.equal(
    teamDirections([third, second, first])[0]
      .rows.map((r) => r.task.id)
      .join(","),
    "first,second,third",
  );
  assert.equal(teamDirections([row("ready", "r", "ready")])[0].stage, "planned");
});

test("summary-only completed tasks have unknown review progress, never a misleading zero percent", () => {
  const [summary] = teamDirections([row("summary", null, "completed")]);
  assert.equal(summary.progressVisible, false);
  assert.equal(
    teamDirections([row("full", "p", "completed")])[0].progressVisible,
    true,
  );
});

const treeNode = (id, parentId = null, kind = "direction", title = id, taskId = null) => ({
  id, parentId, kind, title, taskId,
});

test("a task tree joins visible task cards using the exact workspace snapshot", async () => {
  const signal = new AbortController().signal;
  const nodes = [treeNode("direction"), treeNode("project", "direction", "project")];
  const queries = [];
  const result = await collectTeamTaskTree(async (query, receivedSignal) => {
    assert.equal(receivedSignal, signal);
    queries.push(query);
    return query.cursor ? page(nodes.slice(1)) : page(nodes.slice(0, 1), "second");
  }, snapshot.token, signal);
  assert.deepEqual(queries, [
    { limit: 100, snapshot: snapshot.token, cursor: undefined },
    { limit: 100, snapshot: snapshot.token, cursor: "second" },
  ]);
  assert.deepEqual(result, { nodes, truncated: false });
  await assert.rejects(collectTeamTaskTree(async () => ({
    ...page(nodes),
    snapshot: { token: "different-revision" },
  }), snapshot.token, signal), /变化/);
});

test("a partial page cannot present an orphaned task or project as a root", () => {
  const forest = teamTaskForest([
    treeNode("missing-parent-subtree", "missing"),
    treeNode("child-of-missing-parent", "missing-parent-subtree", "task"),
    treeNode("direction"),
    treeNode("actual-child", "direction", "task"),
  ]);
  assert.deepEqual(forest.map(({ node }) => node.id), ["direction"]);
  assert.deepEqual(forest[0].children.map(({ node }) => node.id), ["actual-child"]);
});

test("a matching task retains its ancestor path and cannot bypass current filters", () => {
  const forest = teamTaskForest([
    treeNode("direction"),
    treeNode("project", "direction", "project"),
    treeNode("task_node", "project", "task", "Calibration notes", "task"),
    treeNode("private_node", "project", "task", "Calibration log", "private"),
    treeNode("draft", "project", "task", "Create Calibration checklist"),
  ]);
  const settings = {
    rows: new Map([["task", row("task", "plan")]]),
    draftMatches: () => false,
    search: "calibration",
    parentId: "project",
    filterTasks: true,
  };
  const filtered = filterTeamTaskForest(forest, settings);
  assert.deepEqual(filtered.map(({ node }) => node.id), ["direction"]);
  assert.deepEqual(filtered[0].children.map(({ node }) => node.id), ["project"]);
  assert.deepEqual(filtered[0].children[0].children.map(({ node }) => node.id), ["task_node"]);
});

test("moving a container offers ancestors and sibling branches without offering a cycle", () => {
  const options = teamParentOptions([
    treeNode("direction"),
    treeNode("project", "direction", "project"),
    treeNode("child", "project", "direction"),
    treeNode("task", "direction", "task"),
    treeNode("other_project", "direction", "project"),
  ], "project");
  assert.deepEqual(options.map(({ value }) => value), ["", "direction", "other_project"]);
});

test("the canvas keeps independent roots aligned, separates unclassified tasks and removes only collapsed descendants", () => {
  const { hierarchy, unclassified } = splitTeamTaskRoots(teamTaskForest([
    treeNode("first"),
    treeNode("second"),
    treeNode("unclassified", null, "task"),
    treeNode("project", "first", "project"),
    treeNode("first-task", "project", "task"),
    treeNode("second-task", "project", "task"),
    treeNode("third-task", "second", "task"),
  ]));
  assert.deepEqual(unclassified.map(({ id }) => id), ["unclassified"]);
  const layout = layoutTeamTaskForest(hierarchy, new Set());
  const byID = new Map(layout.nodes.map((node) => [node.node.id, node]));
  const first = byID.get("first"), second = byID.get("second");
  const project = byID.get("project"), thirdTask = byID.get("third-task");
  assert.equal(first.top, second.top);
  assert.ok(first.left + first.width < second.left);
  assert.equal(project.top, thirdTask.top);
  assert.ok(project.left + project.width < thirdTask.left);
  assert.ok(layout.links.find(({ from }) => from.node.id === "project").to.length === 2);
  assert.ok(layout.nodes.every((node) => node.left + node.width < layout.width && node.top + node.height < layout.height));
  const collapsed = layoutTeamTaskForest(hierarchy, new Set(["project"]));
  assert.ok(collapsed.nodes.find(({ node }) => node.id === "project").hasChildren);
  assert.deepEqual(collapsed.nodes.map(({ node }) => node.id), ["first", "project", "second", "third-task"]);
});

async function quickCreationFixture(deferred = false, insights = false) {
  const source = await readFile(new URL("../src/research/TeamTaskTree.tsx", import.meta.url), "utf8");
  const states = [], refs = [], calls = [], pending = [], layoutEffects = [], layoutDependencies = [];
  let cursor = 0, refCursor = 0, layoutCursor = 0;
  let scope = "team-list", epoch = 0;
  const draft = treeNode("draft-id", null, "task", "核对结果");
  const jsx = (type, props) => ({ type, props });
  const select = (state) => (selector) => selector(state);
  const imports = {
    react: {
      useState(initial) { const at = cursor++; if (!(at in states)) states[at] = initial; return [states[at], (value) => { states[at] = value; }]; },
      useRef(current) { const at = refCursor++; return refs[at] ||= { current }; },
      useMemo: (evaluate) => evaluate(), useEffect() {}, useId: () => "unclassified",
      useLayoutEffect(effect, dependencies) {
        const at = layoutCursor++;
        const previous = layoutDependencies[at];
        layoutDependencies[at] = dependencies;
        if (!previous || dependencies.some((value, index) => value !== previous[index])) layoutEffects.push(effect);
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@/store": {
      useContactStore: select({ friendList: [] }),
      useConversationStore: select({ conversationList: [] }),
      useUserStore: select({ selfInfo: {} }),
    },
    antd: { Input: "Input", Button: "Button", Alert: "Alert" },
    "./TeamTreeAssistPanel": { TeamTreeAssistPanel: "TeamTreeAssistPanel" },
    "react-router-dom": { Link: "Link" },
    "./AssistantProgressSettings": { useProjectInsights: () => insights, AssistantProgressScope: "AssistantProgressScope" },
    "./ProjectInsights": { ProjectAnalysisButton: "ProjectAnalysisButton" },
    "./ProjectHandoffs": { ProjectHandoffs: "ProjectHandoffs" },
    "./TeamProjectReferences": { ProjectGroupReferences: "ProjectGroupReferences", TeamProjectChanges: "TeamProjectChanges" },
    "./service-version": { supportsResearchCollaboration: () => true },
    "./TeamTreePreviewCard": { teamTreeSavedLabel: () => "确认已保存" },
    "./api": { researchApi: async (...args) => {
      calls.push(args);
      if (deferred) return new Promise(resolve => pending.push(resolve));
      return { data: draft };
    } },
    "./research-team": team,
    "./workspace-labels": workspaceLabels,
    "./store": { useResearchStore: select({ contacts: [] }) },
    "./team-task-tree": tree,
    "./team-project": teamProject,
    "./TaskWeekSchedule": { taskDate: () => "2026-11-26", taskDateTime: () => "2026-11-26 14:45", taskDeadline: () => undefined },
    "./usePersonalOperation": { usePersonalOperation: () => ({
      scope,
      capture: () => {
        const captured = epoch;
        return { isCurrent: () => captured === epoch };
      },
    }) },
  };
  const module = { exports: {} };
  vm.runInThisContext(`(function(module,exports,require){${ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText}\n})`)(module, module.exports, (name) => imports[name] || {});
  const props = {
    labId: "lab-1", actorId: "member-1", data: { nodes: [], truncated: false },
    rows: [], matchingRows: new Map(), people: new Map(), search: "",
    view: "tree", onViewChange: (view) => { props.view = view; },
    draftMatches: () => true, filterTasks: false, onClearFilters: () => calls.push("reset"),
    onRefresh: () => calls.push("refresh"), renderToolbar: (input) => input,
  };
  const flatten = (node) => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === "object" ? [node, ...flatten(node.props?.children)] : [];
  const renderOnce = () => { cursor = 0; refCursor = 0; layoutCursor = 0; return flatten(module.exports.TeamTaskTree(props)); };
  const render = () => {
    const view = renderOnce();
    if (!layoutEffects.length) return view;
    for (const effect of layoutEffects.splice(0)) effect();
    return renderOnce();
  };
  return {
    calls, pending, props, draft, render, flatten,
    navigate(next) { scope = next; epoch++; },
    input: () => render().find(({ type }) => type === "Input").props,
    submit: () => render().find(({ type }) => type === "form").props.onSubmit({ preventDefault() {} }),
  };
}

test("the selected project links analysis and follow-up to the same plan group and exposes the shared directory", async () => {
  const { props, render } = await quickCreationFixture(false, true);
  props.data = { nodes: [
    treeNode("direction", null, "direction", "方向"),
    treeNode("project-selected", "direction", "project", "已选项目"),
  ], truncated: false };
  props.parentId = "project-selected";
  const nodes = render();
  assert.equal(nodes.find(node => node.type === "ProjectAnalysisButton").props.projectId, props.parentId);
  assert.equal(nodes.find(node => node.type === "AssistantProgressScope").props.id, props.parentId);
  assert.equal(nodes.find(node => node.type === "Link").props.to, "/contact?view=research-group");
  props.parentId = "direction";
  assert.equal(render().some(node => node.type === "ProjectAnalysisButton"), false);
});

test("quick creation sends only a root task title and reveals the saved draft in the unclassified strip", async () => {
  const { calls, props, draft, render } = await quickCreationFixture();
  render().find(({ type }) => type === "Input").props.onChange({ target: { value: "  核对结果  " } });
  render().find(({ type }) => type === "form").props.onSubmit({ preventDefault() {} });
  await new Promise(setImmediate);
  assert.match(calls[0][1].idempotencyKey, /^[\da-f-]{36}$/u);
  assert.deepEqual(calls, [
    ["createTeamTaskNode", { params: { id: "lab-1" }, body: { kind: "task", title: "核对结果", parentId: null }, idempotencyKey: calls[0][1].idempotencyKey }],
    "reset", "refresh",
  ]);
  props.data = { nodes: [treeNode("earlier-draft", null, "task", "已有任务"), draft], truncated: false };
  const treeView = render();
  assert.equal(treeView.find(({ type }) => type === "Input").props.value, "");
  assert.equal(treeView.find(({ props }) => props?.className === "team-canvas-unclassified-label").props["aria-expanded"], true);
  assert.deepEqual(treeView.filter(({ type }) => type === "strong").map(({ props }) => props.children), ["核对结果", "已有任务"]);
  assert.equal(treeView.some(({ type }) => type?.name === "TreeCanvas"), false);
});

test("the panorama opens its inline assistant panel and refreshes only after a confirmed save", async () => {
  const { calls, render } = await quickCreationFixture();
  render().find(node => node.type === "Button" && node.props.children === "让助理整理").props.onClick();
  const panel = render().find(node => node.type === "TeamTreeAssistPanel");
  assert.equal(panel.props.labId, "lab-1");
  assert.deepEqual(calls, []);
  panel.props.onClose();
  assert.equal(render().some(node => node.type === "TeamTreeAssistPanel"), false);
  assert.deepEqual(calls, []);
  render().find(node => node.type === "Button" && node.props.children === "让助理整理").props.onClick();
  render().find(node => node.type === "TeamTreeAssistPanel").props.onSaved({ created: 2, reused: 3 });
  assert.deepEqual(calls, ["reset", "refresh"]);
  assert.equal(render().some(node => node.type === "Alert" && node.props.type === "success"), true);
});

test("the canvas overlays signed preview nodes beside real siblings without changing the live tree", async () => {
  const { props, calls, render, flatten } = await quickCreationFixture();
  props.data = { truncated: false, nodes: [
    treeNode("direction", null, "direction", "现有方向"),
    treeNode("project", "direction", "project", "现有项目"),
    treeNode("existing-task", "project", "task", "旧任务"),
  ] };
  const preview = { labId: "lab-1", labName: "测试组", token: "preview", nodes: [
    { existingId: "direction", parent: null, kind: "direction", title: "现有方向" },
    { existingId: "project", parent: 0, kind: "project", title: "现有项目" },
    { existingId: null, parent: 1, kind: "task", title: "新任务" },
  ] };
  const merged = overlayTeamTreePreview(props.data.nodes, preview, "member-1");
  const newNode = merged.nodes.find(node => merged.markers.get(node.id) === "new");
  assert.equal(newNode.parentId, "project");
  assert.equal(newNode.canEdit, false);
  assert.equal(props.data.nodes.length, 3);
  props.search = "旧任务";
  render().find(node => node.type === "Button" && node.props.children === "归属树").props.onClick();
  const before = render().find(node => node.type?.name === "TreeCanvas");
  const project = before.props.layout.nodes.find(({ node }) => node.id === "project");
  const projectCard = before.props.renderNode(project);
  const collapse = flatten(projectCard).find(node => node.props?.["aria-label"] === "收起 现有项目");
  collapse.props.onClick();
  assert.equal(render().find(node => node.type?.name === "TreeCanvas").props.layout.nodes.some(({ node }) => node.id === "existing-task"), false);
  render().find(node => node.type === "Button" && node.props.children === "让助理整理").props.onClick();
  render().find(node => node.type === "TeamTreeAssistPanel").props.onPreview(preview);
  const canvas = render().find(node => node.type?.name === "TreeCanvas");
  assert.ok(canvas.props.layout.nodes.some(({ node }) => node.title === "旧任务"));
  const positioned = canvas.props.layout.nodes.find(({ node }) => node.title === "新任务");
  assert.ok(positioned);
  assert.equal(canvas.props.previewMarkers.get(positioned.node.id), "new");
  const article = canvas.props.renderNode(positioned);
  assert.equal(article.props["data-preview"], "new");
  assert.ok(flatten(article).some(node => node.type === "strong" && node.props.children === "新任务"));
  render().find(node => node.type === "TeamTreeAssistPanel").props.onClose();
  const restored = render().find(node => node.type?.name === "TreeCanvas");
  assert.equal(restored.props.previewMarkers, undefined);
  assert.equal(restored.props.layout.nodes.some(({ node }) => node.id === "existing-task"), false);
  assert.equal(props.search, "旧任务");
  assert.deepEqual(calls, []);
});

test("the project opens the tree first and allows switching to allocation", async () => {
  const { props, render } = await quickCreationFixture();
  const task = row("completed-task", "plan-public", "completed");
  Object.assign(task.task, { allowedActions: [], schedule: {}, title: "事实核对" });
  props.rows = [task];
  props.matchingRows = new Map([[task.task.id, task]]);
  props.data = { truncated: false, nodes: [
    treeNode("project", null, "project", "课题项目"),
    { ...treeNode("completed-node", "project", "task", "事实核对"), taskId: task.task.id, draft: null },
  ] };
  const initial = render();
  const views = initial.filter(node => node.type === "Button" && ["归属树", "分工表", "依赖图"].includes(node.props.children));
  assert.deepEqual(views.map(node => node.props.children), ["归属树", "分工表", "依赖图"]);
  assert.equal(views[0].props["aria-pressed"], true);
  assert.ok(initial.some(node => node.type?.name === "TreeCanvas"));
  views[1].props.onClick();
  const allocation = render();
  assert.ok(allocation.some(node => node.type === "table" && node.props["aria-label"] === "项目分工表"));
  assert.ok(allocation.some(node => node.type === "button" && node.props.children === "事实核对"));
  allocation.find(node => node.props["aria-label"] === "收起 课题项目").props.onClick();
  const collapsed = render();
  assert.ok(!collapsed.some(node => node.type === "button" && node.props.children === "事实核对"));
  assert.deepEqual(collapsed.find(node => node.props.className === "team-project-completed").props.children,
    ["已完成 ", 1, " 项，共 ", 1, " 项正式任务"]);
});

test("the allocation time column keeps confirmed dates, estimates and draft dates distinguishable", async () => {
  const { props, render, flatten } = await quickCreationFixture();
  props.view = "allocation";
  const task = row("scheduled-task", "plan", "ready");
  const date = value => ({ kind: "date", date: value, timezone: "Asia/Shanghai" });
  const instant = { kind: "instant", at: "2026-11-26T14:45:00+08:00" };
  Object.assign(task.task, { allowedActions: [], schedule: {
    hardDeadline: { value: instant, source: "user", confirmed: true },
    committed: { value: date("2026-11-25"), source: "member", confirmed: true },
    checkpoint: date("2026-11-24"),
    suggested: { value: date("2026-11-27"), source: "suggestion", confirmed: false },
    estimatedHumanHours: 2.5,
  } });
  props.rows = [task];
  props.matchingRows = new Map([[task.task.id, task]]);
  props.data = { truncated: false, nodes: [
    treeNode("project", null, "project", "课题项目"),
    { ...treeNode("scheduled-node", "project", "task", "正式任务"), taskId: task.task.id, draft: null },
    { ...treeNode("draft-node", "project", "task", "草稿任务"), draft: { deadline: date("2026-12-01") } },
  ] };
  const tree = render();
  const timeColumn = node => node.props.children[2];
  const [formal, draft] = tree.filter(node => node.type === "tr" && node.props["data-kind"] === "task").map(timeColumn);
  const times = node => flatten(node).filter(item => item.type === "time").map(item => [item.props.dateTime, item.props.children]);
  assert.deepEqual(times(formal), [
    ["2026-11-27", "2026-11-27"], [instant.at, "2026-11-26 14:45"],
    ["2026-11-25", "2026-11-25"], ["2026-11-24", "2026-11-24"],
  ]);
  for (const label of ["建议", "截止", "承诺", "检查点", "预计"])
    assert.ok(flatten(formal).some(node => Array.isArray(node.props.children) &&
      node.props.children.some(child => typeof child === "string" && child.trim() === label)));
  assert.deepEqual(times(draft), [["2026-12-01", "2026-12-01"]]);
  assert.match(JSON.stringify(draft), /拟定截止/);
  assert.ok(tree.some(node => node.type === "Button" && node.props.children === "依赖图"));
  assert.ok(!tree.some(node => node.type === "Button" && node.props.children === "甘特图"));
});

test("the project retains authorized adjacent summaries without inferring absent or summary-only relationships", () => {
  const left = row("upstream", "left", "completed");
  const middle = row("anchor", "middle", "blocked");
  const right = row("downstream", "right", "ready");
  const restricted = row("restricted-summary", null, "ready");
  const side = row("out-of-filter", "side", "ready");
  const dependency = (taskId) => ({ taskId, kind: "accepted_deliverable", requiredRevision: null });
  middle.task.dependencies = [dependency(left.task.id), dependency(restricted.task.id), dependency("absent")];
  right.task.dependencies = [dependency(middle.task.id)];
  side.task.dependencies = [dependency(left.task.id)];
  const { edges, byTask } = teamProject.projectDependencies([left, middle, right, restricted, side], new Set([middle.task.id]));
  assert.deepEqual(edges.map(({ from, to }) => [from.id, to.id]), [[left.task.id, middle.task.id], [restricted.task.id, middle.task.id], [middle.task.id, right.task.id]]);
  assert.equal(byTask.get(middle.task.id).upstream.length, 2);
  assert.equal(byTask.get(middle.task.id).downstream.length, 1);
  const layout = teamProject.layoutProjectDependencies(edges, [middle.task]);
  assert.ok(edges.every(({ from, to }) => layout.nodes.find(({ task }) => task.id === from.id).x < layout.nodes.find(({ task }) => task.id === to.id).x));
  assert.equal(teamProject.projectTaskStatus(row("old-summary", null, undefined, { task: { projection: "claim_summary" } })), "unavailable");
});

test("the dependency graph opens the same task and keeps the selected view and task on return", async () => {
  const { props, render, flatten } = await quickCreationFixture();
  const routes = [];
  props.onOpenTask = (...args) => routes.push(args);
  const upstream = row("upstream-task", "plan", "completed");
  const downstream = row("downstream-task", "plan", "blocked");
  const completed = { taskId: upstream.task.id, kind: "accepted_deliverable", requiredRevision: 2 };
  Object.assign(upstream.task, { allowedActions: [], schedule: {}, title: "整理资料" });
  Object.assign(downstream.task, { allowedActions: [], schedule: {}, title: "核对内容", dependencies: [completed] });
  props.rows = [upstream, downstream];
  props.matchingRows = new Map(props.rows.map(item => [item.task.id, item]));
  props.data = { truncated: false, nodes: [
    treeNode("project", null, "project", "项目"),
    { ...treeNode("before", "project", "task", upstream.task.title), taskId: upstream.task.id, draft: null },
    { ...treeNode("after", "project", "task", downstream.task.title), taskId: downstream.task.id, draft: null },
  ] };
  render().find(node => node.type === "Button" && node.props.children === "依赖图").props.onClick();
  const getGraph = () => {
    const graph = render().find(node => node.type?.name === "ProjectDependencyGraph");
    return flatten(graph.type(graph.props));
  };
  const graph = getGraph();
  assert.equal(graph.filter(node => node.props.className === "team-project-edge").length, 1);
  graph.find(node => node.props.className === "team-project-graph-card" && node.props.title === downstream.task.title).props.onClick();
  assert.deepEqual(routes, [[downstream.task.id]]);
  assert.equal(getGraph().find(node => node.props["aria-current"]).props.title, downstream.task.title);
  assert.ok(render().find(node => node.type === "Button" && node.props.children === "依赖图").props["aria-pressed"]);
  props.parentId = "project";
  assert.ok(render().find(node => node.type === "Button" && node.props.children === "依赖图").props["aria-pressed"]);
  assert.ok(!render().some(node => node.props["aria-current"]));
});

test("member filters use authorized roles and search does not inspect private work or delivery text", () => {
  const current = row("workspace", "project", "ready");
  Object.assign(current.task, { leadId: "lead", initiatorId: "owner", reviewerId: "reviewer", participantIds: ["peer"], goal: "Private notebook" });
  current.latestDeliverable = { summary: "Private manuscript" };
  const invited = row("invite", null, "awaiting_acceptance");
  Object.assign(invited.task, { initiatorId: "owner", reviewerId: "reviewer", pendingInvitation: { id: "invitation" }, deliverable: "offered assignment" });
  assert.equal(teamProject.projectTaskMember(current, "peer", "self"), true);
  assert.equal(teamProject.projectTaskMember(current, "another", "self"), false);
  assert.equal(teamProject.projectTaskMember(invited, "self", "self"), true);
  assert.equal(teamProject.projectTaskMember(invited, "hidden assignee", "self"), false);
  assert.equal(teamProject.projectDeliverable(invited), "offered assignment");
  assert.equal(tree.teamTaskSearchText(current), "workspace");
});

test("a filtered project keeps authorized dependency summaries while excluding other projects' work", async () => {
  const { props, render, flatten } = await quickCreationFixture();
  const upstream = row("upstream", null, "completed");
  Object.assign(upstream.task, { title: "可见上游", deliverable: "获准清单", allowedActions: [], schedule: {} });
  const anchor = row("anchor", "main", "ready");
  Object.assign(anchor.task, { title: "匹配成员的任务", allowedActions: [], schedule: {}, dependencies: [
    { taskId: upstream.task.id, kind: "accepted_deliverable", requiredRevision: 1 },
    { taskId: "private-task", kind: "accepted_deliverable", requiredRevision: null },
  ] });
  props.rows = [upstream, anchor];
  props.matchingRows = new Map([[anchor.task.id, anchor]]);
  props.parentId = "main";
  props.view = "allocation";
  props.filterTasks = true;
  props.data = { truncated: false, nodes: [
    treeNode("main", null, "project", "本项目"),
    treeNode("other", null, "project", "另外项目"),
    treeNode("first-node", "main", "task", anchor.task.title, anchor.task.id),
    treeNode("second-node", "other", "task", upstream.task.title, upstream.task.id),
  ] };
  const table = render();
  assert.equal(table.filter(node => node.type === "tr" && node.props["data-kind"] === "task").length, 1);
  assert.ok(!table.some(node => node.props.children === "另外项目"));
  const relationship = table.find(node => node.props.className === "team-project-relations");
  assert.ok(flatten(relationship).some(node => node.type === "button" && node.props.children === "可见上游"));
  assert.ok(!JSON.stringify(relationship).includes("private-task"));
  table.find(node => node.type === "Button" && node.props.children === "依赖图").props.onClick();
  const graph = render().find(node => node.type?.name === "ProjectDependencyGraph");
  assert.deepEqual(Array.from(graph.props.edges, edge => [edge.from.id, edge.to.id]), [["upstream", "anchor"]]);
});

test("project switching keeps one task identity across referenced trees, assignment and dependency views", async () => {
  const { props, render, flatten } = await quickCreationFixture();
  const shared = row("shared", "plan", "completed");
  Object.assign(shared.task, { title: "共用实验", version: 4, initiatorId: "owner", allowedActions: [], schedule: {} });
  props.rows = [shared];
  props.matchingRows = new Map([["shared", shared]]);
  props.renderBatchAssignment = tasks => ({ type: "Batch", props: { ids: Array.from(tasks, item => item.task.id) } });
  props.data = { truncated: false, references: { truncated: false, references: [
    { taskId: "shared", projectId: "first" }, { taskId: "shared", projectId: "second" },
    { taskId: "hidden", projectId: "second" },
  ] }, nodes: [
    treeNode("direction", null, "direction", "研究方向"),
    treeNode("first", "direction", "project", "主要项目"),
    treeNode("second", "direction", "project", "引用项目"),
    treeNode("third", null, "project", "独立项目"),
    treeNode("primary-node", "first", "task", "共用实验", "shared"),
  ] };
  const treeView = render();
  const treeCanvas = treeView.find(node => node.type?.name === "TreeCanvas");
  assert.deepEqual(Array.from(tree.defaultClosedProjects(props.data.nodes, false)), ["first","second","third"]);
  assert.ok(treeCanvas.props.layout.nodes.every(node => node.node.kind !== "task"));
  assert.ok(!treeView.some(node => node.type === "Batch"));
  assert.ok(treeView.find(node => node.props.className === "team-project-completed").props.children.includes(1));

  props.parentId = "second";
  const focusedCanvas = render().find(node => node.type?.name === "TreeCanvas");
  assert.deepEqual(Array.from(focusedCanvas.props.layout.nodes, node => node.node.kind), ["direction","project","task"]);
  assert.equal(focusedCanvas.props.layout.nodes[2].node.taskId, "shared");
  assert.equal(focusedCanvas.props.layout.nodes[2].node.canEdit, false);
  props.view = "allocation";
  const allocation = render();
  assert.deepEqual(allocation.find(node => node.type === "Batch").props.ids, ["shared"]);
  assert.equal(allocation.filter(node => node.type === "tr" && node.props["data-kind"] === "task").length, 1);
  props.view = "dependencies";
  const dependency = render();
  assert.ok(!dependency.some(node => node.type === "Batch"));
  assert.ok(dependency.some(node => node.props.children === "当前选择没有可查看的依赖关系。"));
  const graph = dependency.find(node => node.type?.name === "ProjectDependencyGraph");
  assert.ok(flatten(graph.type(graph.props)).some(node => node.props.title === "共用实验"));
});

test("quick creation unlocks after a task-route change and isolates old receipts from the new submission", async () => {
  const fixture = await quickCreationFixture(true);
  fixture.input().onChange({ target: { value: "核对结果" } });
  fixture.submit();
  assert.equal(fixture.input().readOnly, true);
  fixture.navigate("team-task-detail");
  assert.equal(fixture.input().readOnly, false);
  assert.equal(fixture.input().value, "核对结果");
  // Retrying an unconfirmed title must use the original idempotency key.
  fixture.submit();
  assert.equal(fixture.calls[0][1].idempotencyKey, fixture.calls[1][1].idempotencyKey);
  assert.equal(fixture.input().readOnly, true);
  fixture.pending[0]({ data: fixture.draft });
  await new Promise(setImmediate);
  assert.equal(fixture.input().readOnly, true);
  assert.equal(fixture.input().value, "核对结果");
  assert.equal(fixture.calls.length, 2);
  fixture.pending[1]({ data: fixture.draft });
  await new Promise(setImmediate);
  assert.equal(fixture.input().readOnly, false);
  assert.equal(fixture.input().value, "");
  assert.deepEqual(fixture.calls.slice(2), ["reset", "refresh"]);
  fixture.input().onChange({ target: { value: "下一项任务" } });
  fixture.submit();
  assert.notEqual(fixture.calls[4][1].idempotencyKey, fixture.calls[0][1].idempotencyKey);
  fixture.navigate("team-list");
  fixture.pending[2]({ data: treeNode("next", null, "task", "下一项任务") });
  await new Promise(setImmediate);
  assert.equal(fixture.input().readOnly, false);
  assert.equal(fixture.input().value, "下一项任务");
  assert.equal(fixture.calls.length, 5);
});
