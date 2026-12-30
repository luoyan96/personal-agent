import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compiled = ts.transpileModule(await readFile(new URL("../src/research/TopicCorrections.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

test("shows two separate task references and uses current versions for editing, forgetting and remembering", async () => {
  const requests = [], remembered = [], state = [];
  let index = 0, current = true, refreshes = 0;
  const topic = { id: "topic", version: 7, title: "合成话题", entries: [{ id: "entry", section: "decision", status: "active", text: "采用合成参数" }] };
  const sources = { id: topic.id, version: topic.version, entries: [{ entryId: "entry", version: 5,
    source: { kind: "message", id: "message", conversationId: "chat", sequence: 1 },
    tasks: [{ id: "task-a", version: 2, title: "甲任务" }, { id: "task-b", version: 3, title: "乙任务" }],
  }] };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    antd: { Alert: "Alert", Button: "Button", Input: { TextArea: "TextArea" }, Modal: "Modal", Popconfirm: "Popconfirm", Select: "Select", Space: "Space" },
    react: { useState() { const slot = index++; return [state[slot], value => { state[slot] = value; }]; } },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./api": { researchApi: async (name, options) => { requests.push({ name, options }); return { data: sources }; } },
    "./ResearchTaskPanel": { ResearchTaskPanel: "ResearchTaskPanel" },
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "owner", capture: () => ({ isCurrent: () => current }) }) },
    "./useResearchRead": { useResearchRead: (_read, scope) => ({ data: scope === "owner" ? sources : undefined }) },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, require: name => modules[name] });
  const render = () => {
    index = 0;
    const nodes = [];
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      nodes.push(node);
      visit(node.props.children);
    };
    visit(module.exports.TopicCorrections({ topic, onSaved: async () => { refreshes++; }, onRemember: draft => remembered.push(draft) }));
    return nodes;
  };
  const button = label => render().find(node => node.type === "Button" && node.props.children === label);
  assert(button("查看来源消息"));
  assert(button("甲任务"));
  button("乙任务").props.onClick();
  assert.equal(render().find(node => node.type === "ResearchTaskPanel").props.taskId, "task-b");
  button("设为长期记忆候选").props.onClick();
  assert.equal(remembered[0].source.version, 5);
  assert.equal(remembered[0].source.entryId, "entry");
  button("纠正条目").props.onClick();
  render().find(node => node.type === "Select").props.onChange("constraint");
  render().find(node => node.type === "TextArea").props.onChange({ target: { value: "更新后的实验参数" } });
  render().find(node => node.type === "Modal" && node.props.title === "纠正话题条目").props.onOk();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0])), { name: "correctAssistantTopic", options: { params: { id: "topic" }, body: {
    action: "replace_entry", entryId: "entry", text: "更新后的实验参数", expectedVersion: 7, section: "constraint",
  } } });
  assert.equal(refreshes, 1);
  current = false;
  await render().find(node => node.type === "Popconfirm" && node.props.title === "删除这个条目？").props.onConfirm();
  assert.equal(requests.length, 1);
});
