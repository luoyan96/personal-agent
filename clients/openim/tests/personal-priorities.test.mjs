import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/research/usePersonalPriorities.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture() {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, clock = 0, nextTimer = 0, dirty = false;
  const state = { generation: 1, cardRevision: "one", calls: 0, reads: 0, status: "unavailable", entries: new Map([["one", { cardId: "one", version: 0, stale: true }]]) };
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(value) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value };
      return [slots[index].value, (next) => { slots[index].value = typeof next === "function" ? next(slots[index].value) : next; dirty = true; }];
    },
    useRef(value) { const index = cursor++; return slots[index] ||= { current: value }; },
    useEffect(callback, deps) {
      const index = cursor++;
      if (equal(slots[index]?.deps, deps)) return;
      const old = slots[index];
      slots[index] = { deps };
      effects.push(() => { old?.cleanup?.(); slots[index].cleanup = callback(); });
    },
  };
  const refresh = async () => { state.reads++; };
  const imports = {
    react,
    "./api": { researchApi: async (name) => {
      assert.equal(name, "refreshPersonalPriorities");
      state.calls++;
      if (state.pending) return state.pending;
      return { data: { status: state.status, remaining: state.status === "updated" ? 0 : 1 } };
    } },
    "./usePersonalOperation": { usePersonalOperation: () => {
      const generation = state.generation;
      return { generation, scope: String(generation), capture: () => ({ isCurrent: () => state.generation === generation }) };
    } },
    "./useResearchRead": { useResearchRead: () => ({ data: { entries: state.entries }, loading: false, error: "", refresh, invalidate() {} }) },
    "./read-errors": { transientReadFailure() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, require: (name) => imports[name], AbortController,
    Date: { now: () => clock }, document: { visibilityState: "visible" },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval(callback, ms) { const id = ++nextTimer; timers.set(id, { callback, ms, at: clock + ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  });
  const render = () => {
    dirty = false;
    cursor = 0;
    state.result = module.exports.usePersonalPriorities(true, state.cardRevision);
    effects.splice(0).forEach((effect) => effect());
  };
  const settle = async () => {
    for (let i = 0; i < 12; i++) { await Promise.resolve(); if (dirty) render(); }
  };
  const advance = async (ms) => {
    clock += ms;
    for (const timer of [...timers.values()]) if (timer.at <= clock) { timer.at = clock + timer.ms; timer.callback(); }
    await settle();
  };
  return { state, render, settle, advance, close: () => slots.forEach((slot) => slot?.cleanup?.()) };
}

test("unavailable automatic classification pauses until a task needs a new classification or the user retries", async (t) => {
  const f = fixture(); t.after(f.close);
  f.render(); await f.settle();
  assert.equal(f.state.calls, 1);
  assert.match(f.state.result.status.label, /AI 分类暂不可用/);
  await f.advance(120_000);
  assert.equal(f.state.calls, 1);
  assert.equal(f.state.reads, 2); // One acknowledged refresh, one 30-second metadata interval.

  f.state.entries = new Map([...f.state.entries, ["two", { cardId: "two", version: 0, stale: true }]]);
  f.state.cardRevision = "two";
  f.render(); await f.settle();
  assert.equal(f.state.calls, 2);
  await f.state.result.classify(); await f.settle();
  assert.equal(f.state.calls, 3);
});

test("a late classification result cannot establish the next account's status", async (t) => {
  const f = fixture(); t.after(f.close);
  let finish;
  f.state.pending = new Promise((resolve) => { finish = resolve; });
  f.render(); await f.settle();
  assert.equal(f.state.result.status.running, true);
  f.state.generation++;
  f.state.entries = new Map();
  f.render(); await f.settle();
  finish({ data: { status: "updated", remaining: 0 } });
  await f.settle();
  assert.equal(f.state.result.status, undefined);
  assert.equal(f.state.reads, 0);
  await f.state.result.classify();
  assert.equal(f.state.calls, 1);
});

const componentSources = new Map();
for (const name of ["PersonalPriorityMatrix", "PersonalPriorityInspector", "PersonalTaskList", "PersonalTaskExpansion", "personal-task-home"]) {
  const extension = name === "personal-task-home" ? "ts" : "tsx";
  const source = await readFile(new URL(`../src/research/${name}.${extension}`, import.meta.url), "utf8");
  componentSources.set(name, ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText);
}

function priorityComponentFixture(name, dependencies = {}, viewport = {}) {
  const states = [], effects = [];
  let cursor, pending = [];
  const jsx = (type, props) => ({ type, props });
  const componentNames = new Proxy({}, { get: (_, key) => key });
  const imports = {
    react: {
      useEffect() {},
      useRef(initial) { const index = cursor++; return states[index] ||= { current: initial }; },
      useLayoutEffect(callback, deps) {
        const index = cursor++;
        const previous = effects[index];
        if (previous?.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
        pending.push(() => {
          previous?.cleanup?.();
          effects[index] = { deps, cleanup: callback() };
        });
      },
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], next => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    antd: componentNames,
    "@ant-design/icons": componentNames,
    "./task-inbox": { workbenchNextAction: () => "查看任务" },
    "./TaskWeekSchedule": { taskDate: date => date.toLocaleDateString("sv-SE") },
    ...dependencies,
  };
  const module = { exports: {} };
  vm.runInThisContext(`(function(module,exports,require,document,HTMLElement,requestAnimationFrame,window,Element){${componentSources.get(name)}\n})`)(
    module, module.exports, key => key.endsWith(".png") ? key : imports[key] || {},
    viewport.document || { activeElement: null }, viewport.HTMLElement || class {}, callback => callback(), viewport.window, viewport.Element,
  );
  const render = (props, component = name) => {
    cursor = 0;
    const view = module.exports[component](props);
    viewport.attachRefs?.(view);
    pending.splice(0).forEach(effect => effect());
    return view;
  };
  return { render, exports: module.exports };
}

const walkPriority = node => Array.isArray(node) ? node.flatMap(walkPriority) :
  node && typeof node === "object" ? [node, ...walkPriority(node.props?.children)] : [];
const priorityText = node => Array.isArray(node) ? node.map(priorityText).join("") :
  node && typeof node === "object" ? priorityText(node.props?.children) :
  typeof node === "string" || typeof node === "number" ? String(node) : "";
const personalCard = { id: "paper", taskId: "paper", title: "合成研究待办", personalTodo: true,
  status: "ready", allowedActions: ["complete"], progress: { completed: 1, total: 4 } };
const teamCard = { ...personalCard, id: "team", taskId: "team", title: "合成团队事项", personalTodo: false };
const aiPriority = { cardId: "paper", quadrant: "urgent_important", origin: "ai",
  estimatedMinutes: 45, estimatedMinutesOrigin: "ai", reason: "合成分类依据", progressPercent: null, version: 3 };
const home = priorityComponentFixture("personal-task-home").exports;

test("compact matrix rows preserve separate selection and completion actions and pending tasks remain reachable", () => {
  const ui = priorityComponentFixture("PersonalPriorityMatrix");
  const selected = [], toggled = [];
  const props = {
    cards: [personalCard, teamCard], entries: new Map([[personalCard.id, aiPriority]]),
    loaded: true, writable: true, available: true, completed: false, busy: "", failure: "",
    deadline: () => undefined, matches: card => selected.includes(card), renderOrigin: () => null,
    showUnclassified: false, onSelect: card => selected.push(card), onToggle: card => toggled.push(card),
    onCreate() {}, onUpdate() {}, onDismissFailure() {}, scope: "member",
  };
  const render = () => walkPriority(ui.render(props));
  let view = render();
  assert.equal(view.filter(node => node.props.className === "priority-quadrant").length, 4);
  assert.equal(view.filter(node => node.props.className === "priority-card").length, 1);
  view.find(node => node.props.className === "priority-card-title").props.onClick();
  assert.deepEqual(selected, [personalCard]);
  assert.deepEqual(toggled, []);
  view = render();
  assert.equal(view.find(node => node.props.className === "priority-card-title").props["aria-current"], true);
  view.find(node => node.props["aria-label"] === "完成：合成研究待办").props.onClick();
  assert.deepEqual(toggled, [personalCard]);

  props.showUnclassified = true;
  view = render();
  const pending = view.find(node => node.props["aria-label"] === "待分类任务");
  assert.match(priorityText(pending), /合成团队事项/);

  props.showUnclassified = false;
  props.available = false;
  props.entries = undefined;
  view = render();
  assert.equal(view.filter(node => node.props.className === "priority-card").length, 2);
});

test("blank quadrant double-click creates once with a manual quadrant and row double-click cannot create", () => {
  class Target { constructor(insideCard) { this.insideCard = insideCard; } closest() { return this.insideCard; } }
  const ui = priorityComponentFixture("PersonalPriorityMatrix", {}, { Element: Target });
  const writes = [];
  const updates = [];
  const props = {
    cards: [personalCard], entries: new Map([[personalCard.id, aiPriority]]),
    loaded: true, writable: true, available: true, completed: false, busy: "", failure: "",
    deadline: () => undefined, matches: () => false, renderOrigin: () => null,
    onCreate: (quadrant, title, done) => { writes.push({ quadrant, title }); done(); },
    onUpdate: (priority, patch) => updates.push({ priority, patch }), scope: "member",
  };
  const draw = () => walkPriority(ui.render(props));
  const quadrant = tone => draw().find(node => node.props["data-tone"] === tone);
  assert.equal(draw().some(node => node.props.className === "priority-quick"), false);
  quadrant("urgent").props.onDoubleClick({ target: new Target(true) });
  assert.equal(draw().some(node => node.props.className === "priority-quick-form"), false);
  quadrant("important").props.onDoubleClick({ target: new Target(false) });
  draw().find(node => node.props["aria-label"] === "在重要但不紧急新建任务").props.onChange({ target: { value: "核对表格" } });
  draw().find(node => node.props.className === "priority-quick-form").props.onSubmit({ preventDefault() {} });
  assert.deepEqual(writes, [{ quadrant: "important_not_urgent", title: "核对表格" }]);
  assert.equal(draw().some(node => node.props.className === "priority-quick-form"), false);
  draw().find(node => node.props.className === "priority-card").props.onDragStart({ dataTransfer: { setData() {} } });
  quadrant("urgent").props.onDrop({ preventDefault() {} });
  assert.deepEqual(updates, [{ priority: aiPriority, patch: { quadrant: "urgent_important" } }]);
});

test("personal home groups current decisions once, keeps blockers out of the matrix and handles closed tasks", () => {
  const todo = { ...personalCard, source: "personal_task", version: 1 };
  const invite = { ...teamCard, source: "research_task", version: 2, status: "awaiting_acceptance", allowedActions: ["decide"] };
  const older = { ...invite, version: 1, allowedActions: ["claim"] };
  const blocked = { ...teamCard, id: "dependency", taskId: "dependency", source: "research_task", version: 3,
    allowedActions: ["start"], status: "ready" };
  const later = { ...todo, id: "later", taskId: "later" };
  const ended = { ...todo, id: "done", taskId: "done", status: "completed" };
  const researchRows = new Map([[blocked.taskId, { task: { blocker: { reason: "等待数据" }, dependencies: [] } }]]);
  const cards = [older, todo, invite, blocked, later, ended];
  const entries = home.taskHomeEntries(cards, researchRows, new Set([invite.taskId]));
  assert.deepEqual(entries.filter(entry => entry.actionable).map(entry => entry.card.id), [todo.id, later.id]);
  assert.deepEqual(entries.find(entry => entry.card.id === invite.id).decisions, ["确认是否承接", "处理变更申请"]);
  assert.equal(entries.find(entry => entry.card.id === blocked.id).waiting, "等待数据");
  const groups = home.taskHomeSections(entries, "2026-12-29", new Set([home.personalTaskKey(todo)]), card => card.dueDate);
  assert.deepEqual(groups.map(group => [group.label, group.items.map(entry => entry.card.id)]), [
    ["待我决定", [invite.id]], ["今天", [todo.id]], ["接下来", [later.id]], ["正在进行", [blocked.id]],
  ]);
  assert.deepEqual(home.taskHomeSections(entries.filter(entry => entry.actionable), "2026-12-29", new Set(), () => undefined)
    .map(group => group.label), ["接下来"]);
  assert.deepEqual(home.taskHomeEntries(cards, researchRows, undefined, true).map(entry => entry.card.id), [ended.id]);
});

test("default home and today plans are isolated by account and date", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const item = { ...personalCard, dueDate: "2027-01-05" };
  const id = home.personalTaskKey(item);
  assert.equal(home.readDefaultTaskHome("first", storage), "list");
  assert.equal(home.saveDefaultTaskHome("first", "matrix", storage), true);
  assert.equal(home.readDefaultTaskHome("first", storage), "matrix");
  assert.equal(home.readDefaultTaskHome("second", storage), "list");
  assert.equal(home.readDefaultTaskHome(undefined, storage), "list");
  assert.equal(home.saveTodayTaskPlans("first", "2026-12-29", [id], storage), true);
  assert.deepEqual(home.readTodayTaskPlans("first", "2026-12-29", storage), [id]);
  assert.deepEqual(home.readTodayTaskPlans("first", "2026-12-30", storage), []);
  assert.deepEqual(home.readTodayTaskPlans("second", "2026-12-29", storage), []);
  assert.equal(home.saveTodayTaskPlans("first", "2026-12-29", [], storage), true);
  assert.deepEqual(home.readTodayTaskPlans("first", "2026-12-29", storage), []);
  assert.equal(item.dueDate, "2027-01-05");
});

test("a simple list row shows the title and checkbox, and its details can schedule it without changing the deadline", async () => {
  const plans = [];
  const ui = priorityComponentFixture("PersonalTaskList", {
    "./personal-task-home": home,
    "./usePersonalOperation": {usePersonalOperation: () => ({
      scope: "member", actorId: "member", capture: () => ({isCurrent: () => true}),
    })},
  }, { window: { matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}) } });
  const card = {...personalCard, source: "personal_task", dueDate: "2027-01-05", version: 1, progress: {label: "待办"}};
  const finished = {...card, id: "done", taskId: "done", title: "已完成的任务", status: "completed", allowedActions: ["reopen"]};
  const cancelled = {...card, id: "cancelled", taskId: "cancelled", title: "已取消的任务", status: "cancelled", allowedActions: []};
  let selected;
  const props = {
    layout: "list", cards: [card, finished, cancelled], today: "2026-12-29", planned: new Set(), priorities: {},
    deadline: card => card.dueDate, loaded: true, search: "", sort: "recent", matches: card => selected === card,
    memberName: () => "本人",
    onSelect: card => {selected = card;},
    onPlan: async (id, planned) => {plans.push({id, planned});},
  };
  const view = () => walkPriority(ui.render({...props, children: selected ? { type: "TaskDetail", props: {} } : undefined}));
  let nodes = view();
  const section = "personal-task-section-next";
  const toggle = nodes.find(node => node.props["aria-controls"] === section);
  assert.ok(toggle);
  assert.equal(toggle.props["aria-expanded"], true);
  const completed = nodes.find(node => node.props.id === "personal-task-section-completed");
  assert.equal(completed.props.hidden, true);
  assert.match(priorityText(completed), /已完成的任务/);
  assert.doesNotMatch(priorityText(completed), /已取消的任务/);
  assert.ok(!nodes.some(node => node.props.id === "personal-task-section-progress"));
  toggle.props.onClick();
  assert.equal(view().find(node => node.props.id === section).props.hidden, true);
  view().find(node => node.props["aria-controls"] === section).props.onClick();
  nodes = view();
  const next = nodes.find(node => node.props.id === section);
  assert.equal(next.props.hidden, false);
  assert.equal(priorityText(next), card.title);
  assert.ok(walkPriority(next).some(node => node.props["aria-label"] === `完成：${card.title}`));
  walkPriority(next).find(node => node.props.className === "personal-task-row-main").props.onClick();
  view().find(node => node.props["aria-label"] === `安排到今天：${card.title}`).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plans, [{id: "personal_task:paper", planned: true}]);
  props.planned = new Set(plans.map(plan => plan.id));
  const today = view().find(node => node.props.id === "personal-task-section-today");
  assert.match(priorityText(today), /合成研究待办/);
  assert.equal(card.dueDate, "2027-01-05");
  view().find(node => node.props["aria-label"] === `移出今天安排：${card.title}`).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plans.at(-1), {id: "personal_task:paper", planned: false});
});

test("team expansion shows the authorized preview and submits only the selected shared fields", () => {
  const sent = [];
  const ui = priorityComponentFixture("PersonalTaskExpansion", {
    antd: {Alert: "Alert", Input: {TextArea: "TextArea"}, Modal: "Modal", Select: "Select"},
    "./personal-time": {currentTimeZone: () => "Asia/Shanghai"},
  });
  const task = {title: "核对图表", version: 7, goal: "PRIVATE_GOAL", notes: "PRIVATE_NOTES", allowedActions: ["edit"]};
  const props = {task, options: {labId: "lab", members: [{value: "lead", label: "同事"}], dependencies: []},
    onConfirm: input => sent.push(input), onClose() {}};
  const modal = () => ui.render(props);
  const input = () => walkPriority(modal()).find(node => node.type === "TextArea");
  const purpose = () => walkPriority(modal()).find(node => node.type === "Select" && node.props.value === "personal");
  purpose().props.onChange("team");
  input().props.onChange({target: {value: "核对可公开的图 3"}});
  modal().props.onOk();
  assert.equal(sent.length, 0);
  assert.match(priorityText(modal()), /核对可公开的图 3/);
  assert.doesNotMatch(priorityText(modal()), /PRIVATE_/);
  assert.equal(modal().props.okText, "确认扩展");
  modal().props.onOk();
  assert.deepEqual(sent, [{
    kind: "team", goal: "核对可公开的图 3", labId: "lab", completionMode: "direct",
    expectedVersion: 7, leadId: undefined, dependencies: [],
  }]);
});

test("actual execution and tool approvals drive home handling without putting AI-owned work in a quadrant", () => {
  const team = (id, receipt) => ({...teamCard, id, taskId: id, source: "research_task", allowedActions: ["submit"], ...receipt});
  const running = team("running", {homeExecution: "running", homeExecutionMine: false});
  const approval = team("approval", {homeExecution: "running", homeExecutionMine: true});
  const waitingInput = team("input", {homeExecution: "waiting_input", homeExecutionMine: true});
  const waitingOther = team("other-input", {homeExecution: "waiting_input", homeExecutionMine: false});
  const unavailableUpstream = team("done-upstream", {homeBlockedByDependency: false});
  const blocked = team("blocked", {homeBlockedByDependency: true});
  const ended = team("cancelled", {status: "cancelled", allowedActions: ["review"]});
  const rows = new Map([["done-upstream", {task: {dependencies: [{taskId: "outside-mine", kind: "accepted_deliverable"}]}}]]);
  const cards = [running, approval, waitingInput, waitingOther, unavailableUpstream, blocked, ended];
  const approvals = new Set([home.personalTaskKey(approval)]);
  const entries = home.taskHomeEntries(cards, rows, new Set(["approval"]), false, "member", approvals);
  assert.deepEqual(entries.filter(entry => entry.actionable).map(entry => entry.card.id), ["done-upstream"]);
  assert.deepEqual(entries.find(entry => entry.card.id === "approval").decisions, ["处理变更申请", "核对工作台工具请求"]);
  assert.deepEqual(entries.find(entry => entry.card.id === "input").decisions, ["补充 AI 执行所需信息"]);
  assert.equal(entries.find(entry => entry.card.id === "running").waiting, "AI 正在执行");
  assert.equal(entries.find(entry => entry.card.id === "other-input").waiting, "AI 等待执行人补充信息");
  assert.equal(entries.find(entry => entry.card.id === "blocked").waiting, "等待前置成果验收");
  const closed = home.taskHomeEntries(cards, rows, undefined, true);
  assert.deepEqual(closed.map(entry => entry.card.id), ["cancelled"]);
  assert.deepEqual(closed[0].decisions, []);
});

test("the task home substitutes an unavailable status for cached running claims", () => {
  const cached = { ...personalCard, status: "running", homeExecution: "running" };
  const legacy = { ...cached, id: "legacy", homeExecution: undefined };
  const uncertain = { ...cached, id: "uncertain", homeExecution: "uncertain", homeExecutionMine: true };
  const getEntry = (card, available) => home.taskHomeEntries([card], undefined, undefined, false, "member",
    new Set([home.personalTaskKey(card)]), available)[0];
  for (const card of [cached, legacy]) {
    assert.equal(getEntry(card, false).waiting, "执行状态待联网核对");
    assert.deepEqual(getEntry(card, false).decisions, []);
    assert.equal(getEntry(card, true).waiting, "AI 正在执行");
  }
  const entry = getEntry(uncertain, false);
  assert.equal(entry.waiting, undefined);
  assert.deepEqual(entry.decisions, ["核对原设备运行"]);
});

test("the selected-task inspector renders actual priority facts and commits private progress without task completion", () => {
  const matrix = priorityComponentFixture("PersonalPriorityMatrix");
  const ui = priorityComponentFixture("PersonalPriorityInspector", { "./PersonalPriorityMatrix": matrix.exports });
  const updates = [];
  const props = {
    card: personalCard, priority: aiPriority, deadline: "今天", busy: false, available: true,
    onUpdate: (priority, patch) => updates.push({ priority, patch }),
  };
  const tree = ui.render(props);
  let view = walkPriority(tree);
  const text = priorityText(tree);
  assert.match(text, /合成研究待办/);
  assert.match(text, /重要且紧急/);
  assert.match(text, /45 分钟/);
  assert.match(text, /合成分类依据/);
  assert.match(text, /25%/);
  view.find(node => node.props.type === "range").props.onChange({ target: { valueAsNumber: 70 } });
  assert.match(priorityText(ui.render(props)), /70%/);
  assert.deepEqual(updates, []);
  view = walkPriority(ui.render(props));
  view.find(node => node.props.type === "range").props.onKeyUp({ currentTarget: { valueAsNumber: 70 } });
  assert.deepEqual(updates, [{ priority: aiPriority, patch: { progressPercent: 70 } }]);

  const doneTree = ui.render({ ...props, card: { ...personalCard, status: "completed" } });
  assert.match(priorityText(doneTree), /100%/);
  assert.equal(walkPriority(doneTree).some(node => node.props?.type === "range"), false);
  const unavailableTree = ui.render({ ...props, priority: undefined, available: false });
  assert.match(priorityText(unavailableTree), /暂不支持个人优先级/);
  assert.equal(walkPriority(unavailableTree).some(node => node.props?.type === "range"), false);
});

test("adjusting selected priority sends only the chosen field and retains the form until a successful response", () => {
  const matrix = priorityComponentFixture("PersonalPriorityMatrix");
  const ui = priorityComponentFixture("PersonalPriorityInspector", { "./PersonalPriorityMatrix": matrix.exports });
  const updates = [];
  const props = {
    card: personalCard, priority: aiPriority, busy: false, available: true,
    onUpdate: (priority, patch, done) => updates.push({ priority, patch, done }),
  };
  const view = () => walkPriority(ui.render(props));
  const button = label => view().find(node => node.type === "Button" && node.props.children === label);
  button("调整分类").props.onClick();
  assert.equal(button("保存").props.disabled, true);
  view().find(node => node.props["aria-label"] === "预估用时（分钟）").props.onChange(90);
  button("保存").props.onClick();
  assert.deepEqual(updates[0].patch, { estimatedMinutes: 90 });
  assert.equal(updates[0].priority.version, 3);
  assert.equal(view().find(node => node.props["aria-label"] === "预估用时（分钟）").props.value, 90);
  updates[0].done();
  assert.equal(button("保存"), undefined);
});

test("closing matrix details restores focus and scroll while keeping the filter", () => {
  let focused, inert = false;
  class TestElement {
    isConnected = true;
    focus() { focused = this; }
  }
  const row = new TestElement(), close = new TestElement();
  const scroller = { scrollTop: 170 };
  const media = { matches: true, addEventListener() {}, removeEventListener() {} };
  const viewport = {
    document: { activeElement: row }, HTMLElement: TestElement, window: { matchMedia: () => media },
    attachRefs(view) {
      for (const node of walkPriority(view)) {
        if (node.type === "aside") node.props.ref.current = {
          toggleAttribute: (name, enabled) => { assert.equal(name, "inert"); inert = enabled; },
          removeAttribute: name => { assert.equal(name, "inert"); inert = false; },
        };
        if (node.props.className === "personal-task-detail-tools") node.props.ref.current = { querySelector: () => close };
        if (node.props.className === "personal-task-groups priority-matrix-scroll") node.props.ref.current = scroller;
      }
    },
  };
  const fixture = priorityComponentFixture("PersonalTaskList", {
    "./PersonalPriorityMatrix": { PersonalPriorityMatrix: "Matrix" },
    "./personal-task-home": home,
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "member" }) },
    "./api": {},
  }, viewport);
  let selected;
  const props = {
    layout: "matrix", priorityAvailable: true, cards: [personalCard, teamCard], groups: [],
    priorities: { data: { entries: new Map([[personalCard.id, aiPriority]]) } },
    today: "2026-12-29", planned: new Set(),
    loaded: true, writable: true, completed: false, loading: false, search: "合成", sort: "recent",
    deadline: () => undefined, deadlineLabel: () => "今天",
    matches: card => card === selected, memberName: () => "合成成员",
    onSelect: card => { selected = card; }, onCloseDetail: () => { selected = undefined; },
  };
  const draw = () => walkPriority(fixture.render({
    ...props, children: selected ? { type: "TaskDetail", props: { card: selected } } : undefined,
  }));
  let view = draw();
  assert.equal(view.some(node => node.type === "TaskDetail"), false);
  view.find(node => node.type === "Matrix").props.onSelect(personalCard);
  view = draw();
  assert.equal(view.find(node => node.type === "TaskDetail").props.card, personalCard);
  assert.equal(inert, true);
  assert.equal(focused, close);
  scroller.scrollTop = 100;
  view.find(node => node.props["aria-label"] === "关闭任务详情").props.onClick();
  assert.equal(draw().some(node => node.type === "TaskDetail"), false);
  assert.equal(inert, false);
  assert.equal(focused, row);
  assert.equal(scroller.scrollTop, 170);
  assert.equal(draw().find(node => node.props["aria-label"] === "查找我的任务").props.value, "合成");
});

test("an assigned team task can open and update its private priority inspector from the work page", async () => {
  const matrix = priorityComponentFixture("PersonalPriorityMatrix");
  const writes = [];
  let refreshed = 0, saved = false;
  const ui = priorityComponentFixture("PersonalPriorityInspector", {
    "./PersonalPriorityMatrix": matrix.exports,
    "./api": { researchApi: async (route, options) => { writes.push({ route, options }); } },
    "./usePersonalOperation": { usePersonalOperation: () => ({ capture: () => ({ isCurrent: () => true }) }) },
  });
  const priority = { ...aiPriority, cardId: teamCard.id };
  const props = { card: teamCard, priority, available: true, onRefresh: async () => { refreshed++; } };
  const draw = () => walkPriority(ui.render(props, "TaskPriorityDialog"));
  let view = draw();
  view.find(node => node.type === "Button" && node.props.children === "个人任务安排").props.onClick();
  view = draw();
  const inspector = view.find(node => node.type === ui.exports.PersonalPriorityInspector);
  assert.equal(inspector.props.card, teamCard);
  inspector.props.onUpdate(priority, { progressPercent: 60 }, () => { saved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [{ route: "updatePersonalPriority", options: { body: { cardId: teamCard.id, expectedVersion: priority.version, progressPercent: 60 } } }]);
  assert.equal(refreshed, 1);
  assert.equal(saved, true);
});

test("a pending research handoff is selectable in the task decision section and disappears when refreshed", () => {
  const home = priorityComponentFixture("personal-task-home").exports;
  const ui = priorityComponentFixture("PersonalTaskList", {
    "./personal-task-home": home,
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "member" }) },
  });
  const offer = { id: "handoff", projectId: "project", projectTitle: "合成研究", createdBy: "sender", expiresAt: "2026-12-30T00:00:00Z" };
  let selected;
  const props = {
    layout: "list", priorities: {}, cards: [], pendingHandoffs: [offer],
    today: "2026-12-29", planned: new Set(), loaded: true, completed: false, search: "", sort: "recent",
    onOpenHandoff: value => { selected = value; },
  };
  const view = walkPriority(ui.render(props));
  const decisions = view.find(node => node.props["aria-label"] === "待我决定");
  const row = walkPriority(decisions).find(node => node.props.className === "personal-task-row-main");
  assert.equal(priorityText(row), "合成研究确认研究交接");
  assert.ok(!view.some(node => node.props.className === "personal-task-empty"));
  row.props.onClick();
  assert.equal(selected, offer);
  const refreshed = walkPriority(ui.render({ ...props, pendingHandoffs: [] }));
  assert.ok(!refreshed.some(node => node.props["aria-label"] === "待我决定"));
});
