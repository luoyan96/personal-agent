import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(
  new URL("../src/research/TopicPanel.tsx", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function fixture() {
  const state = [],
    requests = [];
  let index = 0;
  let scope = "owner-session-1";
  let inspection = {};
  let readInspection;
  const at = "2026-12-14T00:00:00.000Z";
  const topic = {
    id: "topic_a",
    assistantId: "assistant_a",
    title: "合成讨论",
    summary: "讨论条件",
    state: "paused",
    origin: "curator",
    version: 2,
    lastActiveAt: at,
    context: "这是可读的背景",
    entries: [
      {
        id: "decision_a",
        section: "decision",
        text: "这是可读的结论",
        status: "active",
        position: 1,
      },
      {
        id: "revoked_a",
        section: "next",
        text: "已撤回的合成条目",
        status: "revoked",
        position: 2,
      },
    ],
  };
  const data = {
    assistantId: topic.assistantId,
    topics: [topic],
    health: { pendingCount: 2, lastSucceededAt: null, lastFailedAt: at },
    jobs: [
      {
        id: "job_a",
        status: "failed",
        action: "over_limit",
        topicId: topic.id,
        failure: "PAYLOAD_TOO_LARGE",
        modelSource: null,
        createdAt: at,
        updatedAt: at,
      },
    ],
  };
  class ResearchApiError extends Error {
    constructor(status) {
      super("raw error details");
      this.status = status;
    }
  }
  const jsx = (type, props) => ({ type, props });
  const imports = {
    antd: { Button: "Button", Alert: "Alert" },
    react: {
      useLayoutEffect() {},
      useSyncExternalStore: () => true,
      useState(value) {
        const next = index++;
        if (!(next in state)) state[next] = value;
        return [
          state[next],
          (updated) => {
            state[next] = updated;
          },
        ];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./usePersonalOperation": {
      usePersonalOperation: () => ({ scope, actorId: "owner" }),
    },
    "./TaskChainPanel": { TaskChainPanel: () => null },
    "./service-version": {},
    "./personal-memory.scss": {},
    "./api": {
      ResearchApiError,
      researchApi: async (name, options) => {
        requests.push({ name, options });
        if (inspection.unavailable) throw new ResearchApiError(404);
        return { data };
      },
    },
    "./useResearchRead": {
      useResearchRead(read, key, enabled, options) {
        if (!key.startsWith("assistant-topic-inspection:")) {
          return { data: enabled ? { data: [topic] } : undefined };
        }
        assert.equal(options.poll, false);
        readInspection = read;
        return { data: inspection.data, error: inspection.error };
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    require: (name) => imports[name],
    Error,
  });
  const render = (canInspect = true) => {
    index = 0;
    const nodes = [],
      words = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node === "function") return;
      if (typeof node === "string" || typeof node === "number") return words.push(node);
      if (!node?.props) return;
      if (typeof node.type === "function") return walk(node.type(node.props));
      nodes.push(node);
      walk(node.props.children);
    };
    walk(
      module.exports.TopicPanel({
        assistantId: topic.assistantId,
        canViewEntries: true,
        canInspect,
      }),
    );
    return {
      text: words.join(" ").replace(/\s+/g, " "),
      button: (label) =>
        nodes.find((node) => node.type === "Button" && node.props.children === label),
    };
  };
  return {
    render,
    requests,
    switchAccount: () => {
      scope = "owner-session-2";
    },
    fetchInspection: (signal) => readInspection(signal),
    setLoaded: () => {
      inspection = { data };
    },
    setUnavailable: () => {
      inspection = { unavailable: true };
    },
  };
}

test("opens an inline read-only inspection and closes it when the personal scope changes", async () => {
  const f = fixture();
  assert.equal(f.render(false).button("查看整理记录（只读）"), undefined);
  assert(f.render().button("继续这个话题"));
  f.render().button("查看整理记录（只读）").props.onClick();
  assert.match(f.render().text, /正在读取整理记录/);
  const signal = new AbortController().signal;
  await f.fetchInspection(signal);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].name, "assistantTopicInspection");
  assert.equal(f.requests[0].options.query.assistantId, "assistant_a");
  assert.equal(f.requests[0].options.signal, signal);
  f.setLoaded();
  const inspection = f.render();
  for (const words of [
    "待处理 2 项",
    "最近成功 暂无",
    "背景",
    "结论",
    "模型来源 未记录",
    "话题内容超限",
  ]) {
    assert(inspection.text.includes(words), inspection.text);
  }
  assert.doesNotMatch(inspection.text, /已撤回的合成条目|继续这个话题/);
  f.setUnavailable();
  await assert.rejects(f.fetchInspection(signal), /当前服务无法提供这位助理的整理记录/);
  f.switchAccount();
  assert(f.render().button("继续这个话题"));
  assert.equal(f.render().button("返回话题列表"), undefined);
});
