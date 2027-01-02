import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import * as file from "../../../integrations/deepseek-harness/desktop/task-file-preview.ts";

async function load(file, context = {}) {
  const module = { exports: {} };
  const source = await readFile(new URL(`../src/research/${file}`, import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { module, exports: module.exports, Error, URLSearchParams, ...context });
  return module.exports;
}

const route = await load("task-workbench-route.ts");
const status = await load("task-status-read.ts");
const target = { taskId: "task_1", kind: "research" };

test("the workbench retains the originating task's filters and delivery uses the same route", () => {
  const path = "/workbench?view=team&task=task_1&taskKind=research&chain=1&delivery=0";
  assert.equal(route.taskWorkbenchReturn(path, target), path);
  assert.equal(route.taskDeliveryRoute(path), path.replace("delivery=0", "delivery=1"));
  assert.equal(route.taskWorkbenchReturn(path.replace("task_1", "task_2"), target), undefined);
  assert.equal(route.taskWorkbenchReturn(path.replace("research", "personal"), target), undefined);
  assert.equal(route.taskWorkbenchReturn("https://example.test" + path, target), undefined);
});

async function host({ failFirstPrompt = false, materials } = {}) {
  const calls = [], state = [];
  const current = { version: 7, allowed: true };
  let cursor = 0, prompts = 0;
  const location = { hash: "#/workbench?view=team&task=task_1&taskKind=research" };
  const jsx = (type, props) => ({ type, props });
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = initial;
        return [state[i], (value) => { state[i] = typeof value === "function" ? value(state[i]) : value; }];
      },
      useRef() { return state[cursor++] ??= {}; },
      useEffect() {},
    },
    antd: { Alert: "Alert", Button: "Button", Input: { TextArea: "TextArea" }, Modal: "Modal" },
    "./task-status-read": status,
    "./TaskExecutionConfiguration": { TaskExecutionConfiguration: "Configuration" },
    "./usePersonalOperation": { usePersonalOperation: () => ({
      scope: "synthetic", capture: () => ({ isCurrent: () => true }),
    }) },
  };
  const bridge = {
    taskExecutionPreview: async () => {
      calls.push("preview");
      return { version: current.version, goal: "Check the evidence", device: "Synthetic desktop",
        directory: "Task folder", inputs: [{ title: "Pinned artifact", version: 3 }], fingerprint: "approved_inputs",
        ...(materials ? { materials, config: {}, configurationOptions: {} } : {}) };
    },
    taskExecute: async (_target, text, requestId, approval) => {
      if (!current.allowed || current.version !== approval.version) throw Error("Approval expired");
      if (materials) current.approval = approval;
      calls.push(["prompt", text, requestId, approval.version, approval.fingerprint]);
      if (++prompts === 1 && failFirstPrompt) throw Error("Synthetic missing acknowledgement");
      return { requestId, phase: "running" };
    },
  };
  const { TaskWorkbenchExecution } = await load("TaskWorkbenchExecution.tsx", {
    require: (name) => imports[name],
    crypto: { randomUUID: () => "same_request_id" },
    window: { location, electronAPI: { localDsh: bridge } },
  });
  function render() {
    cursor = 0;
    return TaskWorkbenchExecution({ target, title: "Synthetic task", goal: "Check the evidence", version: 7,
      disabled: false, onDispatched: async () => { calls.push("refresh"); } }).props.children;
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { calls, current, location, render,
    preview: async () => { render()[0].props.onClick(); await settle(); },
    confirm: async () => { render()[2].props.onOk(); await settle(); },
  };
}

test("opening and cancelling authorization does not open a workspace or execute a prompt", async () => {
  const page = await host();
  await page.preview();
  assert.equal(page.render()[2].props.open, true);
  assert.deepEqual(page.calls, ["preview"]);
  page.render()[2].props.onCancel();
  assert.equal(page.render()[2].props.open, false);
  assert.deepEqual(page.calls, ["preview"]);
});

test("confirmation checks the version and sends one request on the same task page", async () => {
  const page = await host({ failFirstPrompt: true });
  await page.preview();
  await page.confirm();
  assert.deepEqual(page.calls, ["preview", ["prompt", "Check the evidence", "same_request_id", 7, "approved_inputs"], "refresh"]);
  assert.equal(page.render()[2].props.okText, "核对并重试原请求");
  await page.confirm();
  assert.deepEqual(page.calls.filter(call => call[0] === "prompt"), [
    ["prompt", "Check the evidence", "same_request_id", 7, "approved_inputs"],
    ["prompt", "Check the evidence", "same_request_id", 7, "approved_inputs"],
  ]);
  assert.equal(page.render()[2].props.open, false);
});

test("stale versions, revoked permissions, and a different route block dispatch", async () => {
  for (const change of [
    page => { page.current.version++; },
    page => { page.current.allowed = false; },
    page => { page.location.hash = "#/workbench?task=task_2&taskKind=research"; },
  ]) {
    const page = await host();
    await page.preview();
    change(page);
    await page.confirm();
    assert.deepEqual(page.calls.filter(Array.isArray), []);
  }
});

test("frozen outcome files start selected and remain required when execution settings refresh", async () => {
  const materials = [{ kind: "outcome_library", id: "data", version: 7, title: "Frozen data.csv", required: true }];
  const page = await host({ materials });
  await page.preview();
  const nodes = value => Array.isArray(value) ? value.flatMap(nodes) : value?.props ? [value, ...nodes(value.props.children)] : [];
  let tree = nodes(page.render());
  assert.equal(tree.find(node => node.type === "input").props.checked, true);
  assert.equal(tree.find(node => node.type === "input").props.disabled, true);
  tree.find(node => node.type === "Configuration").props.onChange({ mode: "assisted" });
  await new Promise(resolve => setImmediate(resolve));
  tree = nodes(page.render());
  assert.equal(tree.find(node => node.type === "input").props.checked, true);
  await page.confirm();
  assert.equal(JSON.stringify(page.current.approval.materials), JSON.stringify([{ kind: "outcome_library", id: "data", version: 7 }]));
});

test("previews only bounded UTF-8 text and matching raster file signatures", () => {
  const encode = new TextEncoder();
  for (const name of ["a.svg", "a.html", "notpng", "x.exe"]) assert.equal(file.taskFilePreviewLimit(name), 0);
  for (const [name, signature, type] of [
    ["report.png", [137, 80, 78, 71, 13, 10, 26, 10], "image/png"],
    ["report.jpg", [255, 216, 255], "image/jpeg"],
    ["report.gif", [71, 73, 70, 56, 57, 97], "image/gif"],
    ["report.webp", [82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80], "image/webp"],
  ]) assert.equal(file.taskFileContents(name, new Uint8Array(signature)).mediaType, type);
  assert.throws(() => file.taskFileContents("payload.jpg", encode.encode("<script>alert(1)</script>")), /图片格式/);
  const literal = "<script>alert(1)</script>\n工作记录";
  assert.equal(file.taskFileContents("report.md", encode.encode(literal)).text, literal);
  assert.throws(() => file.taskFileContents("report.csv", new Uint8Array([255])), /文字编码/);
  assert.throws(() => file.taskFileContents("report.txt", new Uint8Array(file.taskFilePreviewLimit("report.txt")+1)), /预览范围/);
});
