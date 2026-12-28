import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const preview = {
  labId: "lab-1", labName: "测试课题组", token: "synthetic-signed-preview",
  nodes: [
    { kind: "direction", title: "方向 A", parent: null, existingId: "direction-1" },
    { kind: "project", title: "项目 B", parent: 0, existingId: "project-1" },
    { kind: "task", title: "核对结果", parent: 1, existingId: null },
    { kind: "task", title: "技术路线图", parent: 1, existingId: null },
  ],
};
const actor = (labId = "lab-1") => ({ spaceKind: "laboratory", member: { id: "member-1", labId } });
const flush = () => new Promise(resolve => setTimeout(resolve, 15));
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === "object"
  ? [node, ...flatten(node.props?.children)] : [];

async function fixture(name) {
  const code = await readFile(new URL(`../src/research/${name}.tsx`, import.meta.url), "utf8");
  let states = [], refs = [], effects = [], scheduled = [], stateIndex = 0, refIndex = 0, effectIndex = 0;
  let currentActor = actor(), generation = 1, scope = "session", lookupData, runLookup;
  const calls = [], pending = [];
  const jsx = (type, props) => ({ type, props });
  const store = Object.assign(selector => selector({ actor: currentActor }), { getState: () => ({ actor: currentActor }) });
  const imports = {
    react: {
      useState(initial) {
        const index = stateIndex++;
        if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useRef(value) { const index = refIndex++; return refs[index] ||= { current: value }; },
      useLayoutEffect(effect, deps) {
        const index = effectIndex++, previous = effects[index];
        if (!previous || previous.deps.some((value, i) => value !== deps[i])) {
          scheduled.push(() => { previous?.cleanup?.(); effects[index] = { deps, cleanup: effect() }; });
        }
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-router-dom": { Link: "Link" },
    antd: { Button: "Button", Alert: "Alert", Input: { TextArea: "TextArea" }, Modal: "Modal", Select: "Select" },
    "./api": { researchApi: (...args) => { calls.push(args); return new Promise((resolve, reject) => pending.push({ resolve, reject })); } },
    "./store": { useResearchStore: store },
    "./team-task-tree": { teamNodeLabel: { direction: "方向", project: "项目", task: "任务" } },
    "./TeamTreePreviewCard": { TeamTreePreviewCard: "TeamTreePreviewCard", teamTreeSavedLabel: () => "已保存草稿",
      teamTreeConfirmationKey: async () => "synthetic-handoff-key" },
    "./TaskChainHandoff": { TaskChainHandoff: "TaskChainHandoff" },
    "./useResearchRead": { useResearchRead: (reader, _key, enabled) => {
      runLookup = enabled ? reader : undefined;
      return { data: enabled && lookupData };
    } },
    "./workbench-links": { workbenchChainTaskPath: id => `/workbench?task=${id}` },
    "./usePersonalOperation": { usePersonalOperation: (active, panel) => ({
      scope: `${scope}:${generation}:${panel}:${active}`, generation,
      capture() { const snapshot = [scope, generation, currentActor]; return { isCurrent: () => active && snapshot[0] === scope && snapshot[1] === generation && snapshot[2] === currentActor }; },
    }) },
  };
  const module = { exports: {} };
  vm.runInThisContext(`(function(module,exports,require){${ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText}\n})`)(module, module.exports, key => imports[key] || {});
  const draw = props => { stateIndex = 0; refIndex = 0; effectIndex = 0; return flatten(module.exports[name](props)); };
  const render = props => { const result = draw(props); if (!scheduled.length) return result; for (const effect of scheduled.splice(0)) effect(); return draw(props); };
  return { calls, pending, render, exports: module.exports,
    lookup() { return runLookup?.(new AbortController().signal); },
    readResult(value) { lookupData = value; },
    switchLab(labId) { currentActor = actor(labId); generation++; },
    remount() { for (const effect of effects) effect.cleanup?.(); states = []; refs = []; effects = []; scheduled = []; scope += ":next"; },
  };
}

function button(view, label) {
  return view.find(node => node.type === "Button" && node.props.children === label)?.props;
}

test("handoff prefills earlier steps only and keeps manual edits across renders", async () => {
  const ui = await fixture("TaskChainHandoff");
  const props = {
    preview: { ...preview, nodes: preview.nodes.slice(1) },
    handoff: { members: [], suggestions: [], suggestedDependencies: [[], [0, 1, -1]] },
  };
  const selector = () => ui.render(props).find(node => node.props?.["aria-label"] === "技术路线图前置步骤").props;
  assert.deepEqual([...selector().value], [0]);
  selector().onChange([]);
  assert.deepEqual([...selector().value], []);
  const footer = () => flatten(ui.render(props)[0].props.footer);
  for (const node of ui.render(props)) {
    if (node.type === "Select" && node.props["aria-label"].endsWith("承接方式")) node.props.onChange("self");
    if (node.type === "TextArea") node.props.onChange({ target: { value: "核对说明" } });
  }
  button(footer(), "核对分工").onClick();
  button(footer(), "返回修改").onClick();
  assert.deepEqual([...selector().value], []);
  assert.equal(ui.calls.length, 0);
  button(footer(), "核对分工").onClick();
  await button(footer(), "确认创建团队任务").onClick();
  await flush();
  assert.equal(ui.calls.length, 1);
  assert.deepEqual([...ui.calls[0][1].body.assignments[1].dependsOn], []);
  ui.remount();
  delete props.handoff.suggestedDependencies;
  assert.deepEqual([...selector().value], []);
  selector().onChange([0]);
  assert.deepEqual([...selector().value], [0]);
});

test("the inline meeting editor calls only the preview route, and discards a stale lab response", async () => {
  const ui = await fixture("TeamTreeAssistPanel"), props = { labId: "lab-1", onClose() {}, onSaved() {}, onPreview(value) { props.preview = value; } };
  assert.equal(button(ui.render(props), "预览整理").disabled, true);
  ui.render(props).find(node => node.type === "TextArea").props.onChange({ target: { value: "项目 B 下核对结果" } });
  button(ui.render(props), "预览整理").onClick();
  assert.equal(ui.calls[0][0], "previewTeamTaskTree");
  assert.deepEqual(ui.calls[0][1].body, { text: "项目 B 下核对结果" });
  assert.equal(button(ui.render(props), "预览整理").disabled, true);
  ui.switchLab("lab-2");
  ui.render(props);
  assert.equal(ui.calls[0][1].signal.aborted, true);
  ui.pending[0].resolve({ data: preview });
  await flush();
  assert.equal(ui.render(props).some(node => node.type === "TeamTreePreviewCard"), false);
  assert.equal(ui.render(props).find(node => node.type === "TextArea").props.value, "");
});

test("preview branches preserve parent paths and mark only proposed nodes as new", async () => {
  const ui = await fixture("TeamTreePreviewCard");
  const tree = ui.exports.TeamTreePreviewBranches({ preview });
  const cards = flatten(tree).filter(node => node.props?.className === "team-tree-preview-node");
  assert.deepEqual(cards.map(node => node.props["data-new"]), [false, false, true, true]);
  const root = tree.props.children[0];
  assert.equal(root.props.children[1].type, "ul");
  const project = root.props.children[1].props.children[0];
  assert.equal(project.props.children[1].props.children.length, 2);
});

test("confirm suppresses double submission, retries with the same key and remembers a successful chat receipt on remount", async () => {
  const ui = await fixture("TeamTreePreviewCard");
  const props = { preview };
  const confirm = button(ui.render(props), "确认添加草稿");
  confirm.onClick();
  confirm.onClick();
  await flush();
  assert.equal(ui.calls.length, 1);
  const [route, options] = ui.calls[0];
  assert.equal(route, "confirmTeamTaskTree");
  assert.deepEqual(options.body, { preview });
  assert.match(options.idempotencyKey, /^[A-Za-z0-9_-]{16,128}$/);
  ui.pending[0].reject(new Error("服务连接失败"));
  await flush();
  assert.ok(ui.render(props).some(node => node.type === "Alert" && node.props.type === "error"));
  button(ui.render(props), "确认添加草稿").onClick();
  await flush();
  assert.equal(ui.calls[1][1].idempotencyKey, options.idempotencyKey);
  ui.pending[1].resolve({ data: { created: 2, reused: 2 } });
  await flush();
  assert.equal(button(ui.render(props), "确认添加草稿"), undefined);
  ui.remount();
  assert.equal(button(ui.render(props), "确认添加草稿"), undefined);
  assert.ok(ui.render(props).some(node => node.type === "Alert" && node.props.message === "已创建 2 个草稿节点，复用 2 个已有节点。"));
});

test("cancelling a chat preview sends no mutation and a different lab cannot confirm", async () => {
  const ui = await fixture("TeamTreePreviewCard"), props = { preview };
  button(ui.render(props), "取消").onClick();
  assert.equal(ui.calls.length, 0);
  ui.remount();
  assert.equal(button(ui.render(props), "确认添加草稿"), undefined);
  ui.switchLab("lab-2");
  assert.equal(button(ui.render(props), "确认添加草稿"), undefined);
  assert.ok(ui.render(props).some(node => node.type === "Alert" && node.props.type === "warning"));
});

test("a reopened chat handoff shows authorized receipt links instead of offering dispatch again", async () => {
  const ui = await fixture("ChatTeamTreePreview");
  const props = { preview: {
    ...preview,
    token: `${Buffer.from(JSON.stringify({ handoff: { turnId: "turn-1" } })).toString("base64url")}.synthetic`,
    nodes: [{ kind: "project", title: "样本项目", parent: null, existingId: null },
      { kind: "task", title: "核对样本", parent: 0, existingId: null }],
  } };
  let view = ui.render(props);
  assert.equal(view.find(node => node.type === "TeamTreePreviewCard").props.checking, true);
  const pending = ui.lookup();
  assert.equal(ui.calls[0][0], "prepareTeamTaskHandoff");
  assert.deepEqual(ui.calls[0][1].body, { preview: props.preview, receiptOnly: true });
  const result = { data: { receipt: { kind: "tasks", tasks: [{ id: "confirmed-task", stepIndex: 0 }] } } };
  ui.pending[0].resolve(result);
  await pending;
  ui.readResult(result);
  view = ui.render(props);
  assert.equal(view.some(node => node.type === "TeamTreePreviewCard"), false);
  const description = view.find(node => node.type === "Alert").props.description;
  assert.deepEqual(flatten(description).find(node => node.type === "Link").props,
    { className: "task-chain-link", to: "/workbench?task=confirmed-task", children: "核对样本" });
  ui.switchLab("other-lab");
  assert.equal(ui.render(props).some(node => node.props?.description), false);
  assert.equal(ui.lookup(), undefined);
  assert.equal(ui.calls.length, 1);
});
