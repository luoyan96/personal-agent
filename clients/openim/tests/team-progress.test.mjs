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
const { collectTeamWorkspace, teamDirections } = teamProgress;
const tree = await loadTeamModule("team-task-tree");
const { collectTeamTaskTree, teamTaskForest, filterTeamTaskForest, layoutTeamTaskForest, splitTeamTaskRoots, teamParentOptions, overlayTeamTreePreview } = tree;
const row = (id, planId, status = "unassigned", extra = {}) => ({
  task: planId
    ? { id, planId, title: id, status, dependencies: [] }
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
  const jsx = (type, props) => ({ type, props });
  const imports = {
    react: {
      useState(initial) { const at = cursor++; if (!(at in states)) states[at] = typeof initial === "function" ? initial() : initial; return [states[at], next => { states[at] = typeof next === "function" ? next(states[at]) : next; }]; },
      useEffect(effect) { effects.push(effect); }, useLayoutEffect() {}, useMemo: compute => compute(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    antd: { Alert: "Alert", Button: "Button", Drawer: "Drawer", Input: { Search: "Search" }, Segmented: "Segmented", Select: "Select" },
    "./store": { useResearchStore: selector => selector({ generation: 1, actor: { spaceKind: "laboratory", member: { id: "member_1", labId: "lab_1" } } }) },
    "./useResearchRead": { useResearchRead: (_read, key) => ({ data: key.startsWith("team-progress-members") ? { data: [] } : { data: [taskRow], summary: { total: 1, awaitingReview: 0, accepted: 0 } }, refresh: async () => {} }) },
    "./research-team": team,
    "./team-progress": teamProgress,
    "./workspace-labels": workspaceLabels,
    "./TaskWorkspace": { TaskWorkspace: "TaskWorkspace", TaskReadNotice: "TaskReadNotice", WorkspaceTaskDetail: "WorkspaceTaskDetail" },
    "./TaskWeekSchedule": { TaskWeekSchedule: "TaskWeekSchedule", taskDate: () => "2026-11-26", taskDeadline: () => undefined, taskSchedule: () => undefined },
  };
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    module, exports: module.exports, require: name => imports[name] || {},
  });
  const requests = [];
  const props = { layout: "list", detailOpen: false, onPlan() {}, onSelectTask: (...args) => requests.push(args) };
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

async function quickCreationFixture(deferred = false) {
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
    calls, pending, props, draft, render,
    navigate(next) { scope = next; epoch++; },
    input: () => render().find(({ type }) => type === "Input").props,
    submit: () => render().find(({ type }) => type === "form").props.onSubmit({ preventDefault() {} }),
  };
}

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
  const { props, calls, render } = await quickCreationFixture();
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
  const before = render().find(node => node.type?.name === "TreeCanvas");
  const project = before.props.layout.nodes.find(({ node }) => node.id === "project");
  const projectCard = before.props.renderNode(project);
  const collapse = projectCard.props.children[3].props.children.find(node => node?.props?.["aria-label"] === "收起 现有项目");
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
  assert.equal(article.props.children[2].type, "strong");
  render().find(node => node.type === "TeamTreeAssistPanel").props.onClose();
  const restored = render().find(node => node.type?.name === "TreeCanvas");
  assert.equal(restored.props.previewMarkers, undefined);
  assert.equal(restored.props.layout.nodes.some(({ node }) => node.id === "existing-task"), false);
  assert.equal(props.search, "旧任务");
  assert.deepEqual(calls, []);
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
