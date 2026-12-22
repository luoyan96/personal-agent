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
for (const name of ["PersonalPriorityMatrix", "PersonalPriorityInspector", "PersonalTaskList"]) {
  const source = await readFile(new URL(`../src/research/${name}.tsx`, import.meta.url), "utf8");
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
        if (!(index in states)) states[index] = initial;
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
  vm.runInThisContext(`(function(module,exports,require,document,HTMLElement,requestAnimationFrame,window){${componentSources.get(name)}\n})`)(
    module, module.exports, key => key.endsWith(".png") ? key : imports[key] || {},
    viewport.document || { activeElement: null }, viewport.HTMLElement || class {}, callback => callback(), viewport.window,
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

test("selecting a matrix item with legacy details retains its inspector and narrow focus-isolated panel", () => {
  let focused, inert = false;
  class TestElement {
    isConnected = true;
    focus() { focused = this; }
  }
  const row = new TestElement(), close = new TestElement();
  const media = { matches: true, addEventListener() {}, removeEventListener() {} };
  const viewport = {
    document: { activeElement: row }, HTMLElement: TestElement, window: { matchMedia: () => media },
    attachRefs(view) {
      for (const node of walkPriority(view)) {
        if (node.type === "aside") node.props.ref.current = {
          toggleAttribute: (name, enabled) => { assert.equal(name, "inert"); inert = enabled; },
          removeAttribute: name => { assert.equal(name, "inert"); inert = false; },
        };
        if (node.props.className === "priority-detail-tools") node.props.ref.current = { querySelector: () => close };
      }
    },
  };
  const fixture = priorityComponentFixture("PersonalTaskList", {
    "./PersonalPriorityMatrix": { PersonalPriorityMatrix: "Matrix" },
    "./PersonalPriorityInspector": { PersonalPriorityInspector: "Inspector" },
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "member" }) },
    "./api": {},
  }, viewport);
  let selected;
  const props = {
    layout: "matrix", priorityAvailable: true, cards: [personalCard, teamCard], groups: [],
    priorities: { data: { entries: new Map([[personalCard.id, aiPriority]]) } },
    loaded: true, writable: true, completed: false, loading: false, search: "", sort: "recent",
    deadline: () => undefined, deadlineLabel: () => "今天",
    matches: card => card === selected, memberName: () => "合成成员",
    onSelect: card => { selected = card; }, onCloseDetail: () => { selected = undefined; },
  };
  const draw = () => walkPriority(fixture.render({
    ...props, children: selected ? { type: "TaskDetail", props: { card: selected } } : undefined,
  }));
  let view = draw();
  assert.equal(view.some(node => node.type === "Inspector"), false);
  view.find(node => node.type === "Matrix").props.onSelect(personalCard);
  view = draw();
  const inspector = view.find(node => node.type === "Inspector");
  assert.equal(inspector.props.card, personalCard);
  assert.equal(inspector.props.priority, aiPriority);
  assert.equal(inspector.props.deadline, "今天");
  assert.equal(view.find(node => node.type === "TaskDetail").props.card, personalCard);
  assert.equal(inert, true);
  assert.equal(focused, close);
  view.find(node => node.props["aria-label"] === "关闭任务详情").props.onClick();
  assert.equal(draw().some(node => node.type === "Inspector" || node.type === "TaskDetail"), false);
  assert.equal(inert, false);
  assert.equal(focused, row);
  // A lightweight record or team work page can be selected without creating a second inspector.
  view.find(node => node.type === "Matrix").props.onSelect(personalCard);
  const detached = walkPriority(fixture.render({ ...props, children: undefined }));
  assert.equal(detached.some(node => node.type === "Inspector" || node.type === "TaskDetail"), false);
  assert.equal(inert, false);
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
