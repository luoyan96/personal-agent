import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";
import jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

async function load(file, imports) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    {
      module,
      exports: module.exports,
      require(name) {
        assert(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
        return imports[name];
      },
    },
  );
  return module.exports;
}

const guidance = await load("../src/research/turn-guidance.ts", { "./api-errors": {} });
const { ResearchTurnStatus } = await load("../src/research/ResearchTurnStatus.tsx", {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "@ant-design/icons": {},
  antd: {
    Alert: ({ message, description }) =>
      React.createElement("div", null, message, description),
    Button: ({ children }) => React.createElement("button", null, children),
    Modal: () => null,
  },
  "react-router-dom": { useLocation: () => ({ pathname: "/chat/synthetic" }) },
  "@/store": { useConversationStore: (select) => select({}) },
  "./store": { useResearchStore: (select) => select({ generation: 1, contacts: [] }) },
  "./api": {},
  "./turn-guidance": guidance,
  "./AgentFileReadSummary": {},
  "./chat-message-read": {},
  "./chat-transcript-sync": {},
});

const failed = {
  id: "synthetic_turn",
  status: "failed",
  failure: "MODEL_FAILED",
  budget: { maxTokens: 1000, maxSeconds: 60 },
  remainingBudget: null,
  allowedActions: [],
  version: 1,
};
const usage = { inputTokens: 30, outputTokens: 50, elapsedMs: 1000 };
const render = (turn) =>
  renderToStaticMarkup(
    React.createElement(ResearchTurnStatus, {
      turn,
      onRetried() {},
    }),
  );

test("a failed reply with unknown model usage explains why there is no retry action", () => {
  for (const unconfirmed of [
    null,
    { ...usage, inputTokens: null },
    { ...usage, outputTokens: null },
  ]) {
    const html = render({ ...failed, usage: unconfirmed });
    assert.match(html, /本次回复未完成/);
    assert.match(html, /本次模型用量尚未确认，当前无法重试这条请求/);
    assert.match(html, /系统不会自动重发/);
    assert.match(html, /如果反复出现，请到“我的 → 模型设置”检查当前服务/);
    assert.doesNotMatch(html, /没能收到|可以先重试|核对并重试/);
  }
});

test("a failed reply offers retry advice only when the retry action is available", () => {
  const blocked = render({ ...failed, usage });
  assert.match(blocked, /当前无法重试这条请求/);
  assert.doesNotMatch(blocked, /本次模型用量尚未确认|核对并重试/);

  const allowed = render({
    ...failed,
    usage,
    allowedActions: ["retry"],
    remainingBudget: failed.budget,
  });
  assert.match(allowed, /可以核对本轮剩余预算后重试/);
  assert.match(allowed, /核对并重试/);
  assert.doesNotMatch(allowed, /无法重试/);
});

test("a confirmed provider quota problem is distinct from a reply budget overage", () => {
  const html = render({ ...failed, usage: null, modelFailureReason: "quota" });
  assert.match(html, /模型服务额度不足/);
  assert.match(html, /服务商控制台检查账户余额或用量限额/);
  assert.match(html, /系统不会自动重发/);
  assert.doesNotMatch(html, /本次回复触发用量限制|核对并重试/);
});

test("the desktop opts into scoped metadata and accepts older responses", async () => {
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/research/api.ts", import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    define: { "import.meta.env.VITE_RESEARCH_MODE": "true" },
    plugins: [
      {
        name: "isolated-profile",
        setup(build) {
          build.onResolve({ filter: /^@\/utils\/storage$/ }, () => ({
            path: "storage",
            namespace: "fixture",
          }));
          build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents: "export function clearIMProfile() {}",
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  const headersByRoute = new Map();
  const createdAt = "2026-12-27T00:00:00.000Z";
  const turn = {
    ...failed,
    conversationId: "synthetic_chat",
    inputMessageId: "synthetic_input",
    agentContactId: "synthetic_agent",
    availability: { status: "available", reason: null },
    outputMessageId: null,
    usage: null,
    createdAt,
    updatedAt: createdAt,
  };
  const learnedSources = [{
    sourceId: "90a30525-c5b1-496c-bd81-a85d22eaf4f6",
    fileId: "fixture_file",
    relativePath: "example.docx",
    locations: [{ revision: "a".repeat(64), start: 0, end: 10 }],
  }];
  let supportsMetadata = true;
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    require,
    AbortController,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    fetch(url, options) {
      const { pathname } = new URL(url, "http://fixture.test");
      headersByRoute.set(pathname, [
        options.headers["X-AcceptCat-Chat-Model"],
        options.headers["X-AcceptCat-Learned-Sources"],
      ]);
      if (pathname === "/api/v1/chat/turns/synthetic_turn")
        return Response.json({
          data: supportsMetadata ? { ...turn, modelFailureReason: "quota" } : turn,
        });
      if (pathname === "/api/v1/chat/conversations/synthetic_chat/messages/fixture_message/details")
        return Response.json({
          data: {
            message: {
              id: "fixture_message", conversationId: turn.conversationId, sequence: 2,
              senderContactId: turn.agentContactId, origin: "model", text: "示例",
              mentions: [], resources: [], actionIds: [], turnId: turn.id, createdAt,
              ...(supportsMetadata ? { learnedSources } : {}),
            },
            withdrawn: false, version: 1, allowedActions: [], replyTo: null,
          },
        });
      return Response.json({}, { status: 503 });
    },
  });
  const { researchApi } = module.exports;
  const options = { params: { id: turn.id } };
  assert.equal(
    (await researchApi("chatTurn", options)).data.modelFailureReason,
    "quota",
  );
  const messageOptions = { params: { id: turn.conversationId, messageId: "fixture_message" } };
  const projectedSources = (await researchApi("chatMessageDetails", messageOptions)).data.message.learnedSources;
  assert.deepEqual(JSON.parse(JSON.stringify(projectedSources)), learnedSources);
  supportsMetadata = false;
  assert.equal(
    (await researchApi("chatTurn", options)).data.modelFailureReason,
    undefined,
  );
  assert.equal((await researchApi("chatMessageDetails", messageOptions)).data.message.learnedSources, undefined);
  await assert.rejects(researchApi("chatTurnLive", options), { status: 503 });
  await assert.rejects(researchApi("chatTurnProgress", options), { status: 503 });
  await assert.rejects(
    researchApi("chatTranscriptSync", {
      params: { id: turn.conversationId },
      query: { known: "[]" },
    }),
    { status: 503 },
  );
  assert.deepEqual(
    [...headersByRoute],
    [
      ["/api/v1/chat/turns/synthetic_turn", ["reason-v1", "files-v1"]],
      ["/api/v1/chat/conversations/synthetic_chat/messages/fixture_message/details", [undefined, "files-v1"]],
      ["/api/v1/chat/turns/synthetic_turn/live", ["reason-v1", "files-v1"]],
      ["/api/v1/chat/turns/synthetic_turn/progress", [undefined, "files-v1"]],
      ["/api/v1/chat/conversations/synthetic_chat/transcript-sync", ["reason-v1", "files-v1"]],
    ],
  );
});
