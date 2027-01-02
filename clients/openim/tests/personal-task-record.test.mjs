import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const read = (file) => readFile(new URL("../src/research/" + file, import.meta.url), "utf8");
async function timeline() {
  const module = { exports: {} };
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(ts.transpileModule(await read("TaskProgressTimeline.tsx"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    module, exports: module.exports, URL, Date, Promise,
    require: (name) => {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "fragment" };
      if (name === "react") return { useState: (value) => [value, () => {}], useRef: (value) => ({ current: value }) };
      if (name === "antd") return { Alert: "alert", Button: "button", Input: { TextArea: "textarea" }, Popconfirm: "confirm" };
      return {};
    },
  });
  return module.exports;
}
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}

test("progress reference links allow web URLs without embedded credentials", async () => {
  const { safeProgressUrl } = await timeline();
  assert.equal(safeProgressUrl("https://example.org/notes"), "https://example.org/notes");
  for (const forbidden of ["javascript:alert(1)", "file:///x", "https://user:password@example.org", "https://example.org/" + "x".repeat(2048)]) {
    assert.equal(safeProgressUrl(forbidden), undefined);
  }
});

test("timeline displays newest entry first and honors individual write permission", async () => {
  const { TaskProgressTimeline } = await timeline();
  const first = { id: "first", text: "First note", references: [], createdAt: "2026-12-20T12:00:00Z", updatedAt: "2026-12-20T12:00:00Z", canEdit: false };
  const second = { ...first, id: "second", text: "Recent note", createdAt: "2026-12-21T12:00:00Z", canEdit: true };
  const state = TaskProgressTimeline({ entries: [first, second], onUpdate: async () => {}, onDelete: async () => {} });
  const items = nodes(state).filter((node) => node.type === "li");
  assert.equal(nodes(items[0]).find((node) => node.type === "p").props.children, "Recent note");
  assert.equal(nodes(items[1]).find((node) => node.type === "p").props.children, "First note");
  assert.equal(nodes(state).filter((node) => node.props?.["aria-label"] === "编辑进展").length, 1);
  assert.equal(nodes(state).filter((node) => node.type === "textarea").length, 0);
});

test("private record uses existing task and direct complete/reopen actions", async () => {
  const source = await read("PersonalTaskRecord.tsx");
  const desktop = await read("DesktopWorkbench.tsx");
  assert.match(desktop, /<PersonalTaskRecord/);
  assert.match(desktop, /openPersonalRecord \? null/);
  assert.match(source, /completePersonalTodo/);
  assert.match(source, /reopenPersonalTodo/);
  assert.match(source, /updatePersonalTodoProgress/);
  assert.match(source, /deletePersonalTodoProgress/);
  assert.match(source, /<TaskExecutionRecords taskId=\{taskId\} scope="personal" label="查看任务链" showChain/);
  const supplemental = source.slice(source.indexOf("<PersonalTodoDetails"), source.indexOf("</PersonalTodoDetails>"));
  assert.match(supplemental, /executionRecords=\{executionRecords\}/);
  assert.doesNotMatch(supplemental, /personal-record-source|PersonalTaskDelivery|OutcomeFollowUpSource/);
  assert.match(source, /<Modal open centered/);
  assert.match(await read("personal-task-record.scss"), /max-height: min\(calc\(100dvh/);
  assert.doesNotMatch(source, /reviewPersonalWorkResult|activatePersonalWorkTask|submitPersonalWorkResult/);
});
