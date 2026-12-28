import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import * as contracts from "@research-agent-platform/contracts";
import * as stickerMessage from "../src/research/chat-sticker-message.ts";

const require = createRequire(import.meta.url);
const { create } = require("zustand");
const stamp = "2026-11-14T00:00:00.000Z";
const message = { id: "synthetic_message", conversationId: "synthetic_chat", sequence: 1, senderContactId: "synthetic_self", origin: "human", text: "合成需求", mentions: [], resources: [], actionIds: [], turnId: "synthetic_turn", createdAt: stamp };
const turn = { id: "synthetic_turn", conversationId: message.conversationId, inputMessageId: message.id, agentContactId: "synthetic_agent", status: "failed", failure: "MODEL_FAILED", availability: { status: "available", reason: null }, outputMessageId: null, usage: null, budget: { maxTokens: 4000, maxSeconds: 90 }, remainingBudget: { maxTokens: 3000, maxSeconds: 60 }, allowedActions: ["retry"], version: 2, createdAt: stamp, updatedAt: stamp };
const entry = (id = "synthetic_request") => ({ id, generation: 1, conversationID: "synthetic_im", recvID: "synthetic_agent", groupID: "", html: "<p>合成需求</p>", text: "合成需求", state: "acknowledged", request: { route: "agentChatMessage", conversationId: message.conversationId, body: { text: "合成需求", continuous: true } }, receipt: { message, turns: [turn] } });
async function compiled(file, imports, globals = {}) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, TextEncoder, Date, Set, Map, ...globals, require: name => {
    if (!(name in imports)) throw Error(`Unexpected dependency ${name}`);
    return imports[name];
  } });
  return module.exports;
}
async function fixture(quotaBytes = Infinity) {
  const storage = new Map();
  const actor = create(() => ({ generation: 1, actor: { member: { id: "synthetic_A" } }, sessionActorId: "synthetic_A" }));
  const load = () => compiled("../src/research/chat-outbox.ts", { zustand: { create }, "./store": { useResearchStore: actor }, "@research-agent-platform/contracts": contracts, "./chat-sticker-message": stickerMessage }, { sessionStorage: { getItem: id => storage.get(id), setItem: (id, value) => {
    if (new TextEncoder().encode(value).byteLength > quotaBytes) throw Error("Synthetic storage quota");
    storage.set(id, value);
  }, removeItem: id => storage.delete(id) } });
  return { actor, storage, load, outbox: await load() };
}

test("delayed pointer keeps exact acknowledgement and queue can send the next sentence", async () => {
  const { outbox } = await fixture();
  outbox.useChatOutbox.setState({ items: [entry(), { ...entry("next"), state: "queued", receipt: undefined }] });
  outbox.reconcileAcknowledgedMessages(1, "synthetic_im", new Set());
  assert.equal(outbox.useChatOutbox.getState().items[0].receipt.message.id, message.id);
  assert.equal(outbox.pendingSubmissions(outbox.useChatOutbox.getState().items, 1, "synthetic_im")[0].id, "next");
  outbox.reconcileAcknowledgedMessages(1, "synthetic_im", new Set(["same_text_different_message"]));
  assert.equal(outbox.useChatOutbox.getState().items.length, 2);
  outbox.reconcileAcknowledgedMessages(1, "synthetic_im", new Set([message.id]));
  assert.equal(outbox.useChatOutbox.getState().items.length, 1);
});

test("merged turn follows its latest input and late canonical output replaces progress even after history reload", async () => {
  const { projectTurnTimeline } = await compiled("../src/research/agent-turn-timeline.ts", {});
  const sdk = (id, sequence) => ({ clientMsgID: "sdk_" + id, pointer: { messageId: id, sequence } });
  const a = sdk("a", 1), b = sdk("b", 2), c = sdk("c", 3), reply = sdk("reply", 4);
  const progress = { turnId: "turn", inputMessageId: "a", progress: {
    inputMessageIds: ["a", "b"], phase: "final", finalMessageId: "reply",
  } };
  const run = (messages, turns, visible, receipts = []) => projectTurnTimeline(messages,
    m => m.pointer, m => m.clientMsgID, receipts, r => r.receipt.message,
    turns, visible, new Set(messages.map(m => m.pointer.messageId)));
  const keys = rows => Array.from(rows, row => row.key);
  assert.deepEqual(keys(run([c, a, b], [progress], [progress])), [
    "message:a", "message:b", "turn:turn", "message:c",
  ]);
  const canonical = run([a, b, c, reply, { ...reply, clientMsgID: "duplicate" }], [progress], [progress]);
  assert.deepEqual(keys(canonical), ["message:a", "message:b", "turn:turn", "message:c"]);
  assert.equal(canonical[2].message.clientMsgID, "sdk_reply");
  assert.deepEqual(keys(run([a, b, c, reply], [{ turnId: "turn", inputMessageId: "b", finalMessageId: "reply" }], [])), keys(canonical));
  // A late SDK input keeps the exact API-acknowledged row and progress key.
  const receipt = { receipt: { message: { id: "b", sequence: 2 } } };
  assert.deepEqual(keys(run([a, c, reply], [progress], [progress], [receipt])), keys(canonical));
  // No guessing from an earlier member of an incomplete merged batch.
  assert.deepEqual(keys(run([a, c], [progress], [progress])), ["message:a", "message:c"]);
});

test("out-of-order concurrent answers, superseded turns and absent historical anchors do not duplicate rows", async () => {
  const { projectTurnTimeline, progressActivityLabel } = await compiled("../src/research/agent-turn-timeline.ts", {});
  const sdk = (id, sequence) => ({ clientMsgID: "sdk_" + id, pointer: { messageId: id, sequence } });
  const a = sdk("a", 1), b = sdk("b", 2), answerB = sdk("answerB", 3), answerA = sdk("answerA", 4);
  const first = { turnId: "first", inputMessageId: "a", finalMessageId: "answerA" };
  const second = { turnId: "second", inputMessageId: "b", finalMessageId: "answerB" };
  const staleFailure = { turnId: "first", inputMessageId: "a", progress: {
    phase: "stopped", inputMessageIds: ["a"], finalMessageId: null,
  } };
  const otherFailure = { ...staleFailure, turnId: "other" };
  const superseded = { turnId: "old", progress: { phase: "superseded", inputMessageIds: ["a"] } };
  const run = (messages, turns, visible) => projectTurnTimeline(messages, m => m.pointer, m => m.clientMsgID,
    [], () => { throw Error("no receipt"); }, turns, visible, new Set(messages.map(m => m.pointer.messageId)));
  assert.deepEqual(Array.from(run([a, b, answerB, answerA], [first, second, superseded],
    [first, second, superseded]), row => row.key),
    ["message:a", "turn:first", "message:b", "turn:second"]);
  assert.deepEqual(Array.from(run([b, answerB, answerA], [first, second], []), row => row.key),
    ["message:b", "turn:second", "turn:first"]);
  assert.deepEqual(Array.from(run([a, b, answerB, answerA], [first, second, staleFailure, otherFailure],
    [staleFailure, otherFailure]), row => row.key),
    ["message:a", "turn:first", "turn:other", "message:b", "turn:second"]);
  assert.equal(progressActivityLabel({ phase: "streaming", activity: "memory" }), "正在查找相关记忆");
  assert.equal(progressActivityLabel({ phase: "streaming", activity: "history" }), "正在查找聊天记录");
  assert.equal(progressActivityLabel({ phase: "streaming" }), undefined);
  assert.equal(progressActivityLabel({ phase: "final", activity: "memory" }), undefined);
});

test("history recovery never revives old completed turns awaiting an absent pointer", async () => {
  const { recentUnseenReply } = await compiled("../src/research/agent-progress-state.ts", {});
  const now = Date.parse("2026-12-18T00:00:00Z");
  const finished = { outputMessageId: "reply", updatedAt: "2026-12-17T23:59:00Z" };
  assert.equal(recentUnseenReply(finished, new Set(), now), true);
  assert.equal(recentUnseenReply(finished, new Set(["reply"]), now), false);
  assert.equal(recentUnseenReply({ ...finished, updatedAt: "2026-12-17T00:00:00Z" }, new Set(), now), false);
  assert.equal(recentUnseenReply({ ...finished, outputMessageId: null }, new Set(), now), false);
});

test("a failed sticker survives reload with its original SDK message ID", async () => {
  const f = await fixture();
  const sticker = {
    id: "sticker_request", generation: 1, conversationID: "synthetic_im",
    recvID: "synthetic_agent", groupID: "", html: "", text: "[贴纸] 挥手打招呼",
    stickerId: "wave", state: "failed",
    nativeMessage: { contentType: 115, clientMsgID: "original_face_id", faceElem: stickerMessage.stickerFace("wave") },
  };
  f.outbox.useChatOutbox.setState({ items: [sticker] });
  const [restored] = (await f.load()).useChatOutbox.getState().items;
  assert.equal(restored.stickerId, "wave");
  assert.equal(restored.nativeMessage.clientMsgID, "original_face_id");
  assert.equal(restored.state, "paused");
});

test("acknowledgement survives reload as acknowledged, while uncertain/cancelled wait stays paused", async () => {
  const f = await fixture();
  f.outbox.useChatOutbox.setState({ items: [entry(), { ...entry("uncertain"), state: "sending", receipt: undefined, error: "已停止等待" }] });
  const restarted = await f.load();
  const items = restarted.useChatOutbox.getState().items;
  assert.equal(items[0].state, "acknowledged");
  assert.equal(items[0].receipt.turns[0].failure, "MODEL_FAILED");
  assert.equal(items[1].state, "paused");
  assert.match(items[1].error, /尚未确认/);
  assert.equal(restarted.pendingSubmissions(items, 1, "synthetic_im").length, 1);
});

test("same actor reconnect rebinds receipt generation without dispatch; account change clears it", async () => {
  const f = await fixture();
  f.outbox.useChatOutbox.setState({ items: [entry()] });
  f.actor.setState({ generation: 2 });
  assert.equal(f.outbox.useChatOutbox.getState().items[0].generation, 2);
  assert.equal(f.outbox.useChatOutbox.getState().items[0].state, "acknowledged");
  f.outbox.reconcileAcknowledgedMessages(1, "synthetic_im", new Set([message.id]));
  assert.equal(f.outbox.useChatOutbox.getState().items.length, 1);
  f.actor.setState({ generation: 3, actor: { member: { id: "synthetic_B" } }, sessionActorId: "synthetic_B" });
  assert.equal(f.outbox.useChatOutbox.getState().items.length, 0);
  assert.equal((await f.load()).useChatOutbox.getState().items.length, 0);
});

test("cross-conversation receipt is rejected rather than restoring authority", async () => {
  const f = await fixture();
  f.outbox.useChatOutbox.setState({ items: [{ ...entry(), receipt: { message: { ...message, conversationId: "different_chat" }, turns: [turn] } }] });
  assert.equal((await f.load()).useChatOutbox.getState().items.length, 0);
});

test("an idempotent replay of an earlier continuous input restores its receipt and shared updated turn", async () => {
  const f = await fixture();
  const replay = { ...entry(), receipt: { message, turns: [{ ...turn, inputMessageId: "newer_batch_input", version: 4 }] } };
  f.outbox.useChatOutbox.setState({ items: [replay, { ...entry("next_sentence"), receipt: undefined, state: "queued" }] });
  const restored = await f.load();
  const items = restored.useChatOutbox.getState().items;
  assert.equal(items[0].state, "acknowledged");
  assert.equal(items[0].receipt.message.id, message.id);
  assert.equal(items[0].receipt.turns[0].inputMessageId, "newer_batch_input");
  assert.equal(items[1].state, "paused");
  assert.equal(restored.pendingSubmissions(items, 1)[0].id, "next_sentence");
  assert.equal(items.filter(item => item.state === "queued").length, 0);
});

test("acknowledged images do not consume the pending-image limit across conversations", async () => {
  const { outbox } = await fixture();
  const { imagePasteLimits } = await compiled("../src/types/imageClipboard.ts", {});
  const { assertImageQueueCapacity } = await compiled("../src/research/chat-image-submission.ts", { "@/types/imageClipboard": { imagePasteLimits } });
  const images = Array.from({ length: 20 }, (_, i) => ({ id: `image_${i}`, size: 100, sent: true }));
  const acknowledged = { ...entry(), images };
  assert.doesNotThrow(() => assertImageQueueCapacity([{ id: "new_image", size: 100 }], outbox.pendingSubmissions([acknowledged], 1)));
  assert.throws(() => assertImageQueueCapacity([{ id: "new_image", size: 100 }], outbox.pendingSubmissions([{ ...acknowledged, state: "paused" }], 1)), /待发图片较多/);
});

test("the full 50-receipt bound restores without converting any receipt into a send", async () => {
  const f = await fixture();
  const entries = Array.from({ length: 50 }, (_, i) => ({ ...entry(`request_${i}`), receipt: { message: { ...message, id: `message_${i}`, turnId: `turn_${i}` }, turns: [{ ...turn, id: `turn_${i}`, inputMessageId: `message_${i}` }] } }));
  f.outbox.useChatOutbox.setState({ items: entries });
  const restored = await f.load();
  assert.equal(restored.useChatOutbox.getState().items.length, 50);
  assert.equal(restored.pendingSubmissions(restored.useChatOutbox.getState().items, 1).length, 0);
  assert.equal(restored.useChatOutbox.getState().notice, "");
});

test("50 acknowledged receipts leave capacity for the next pending request and reload never dispatches it", async () => {
  const f = await fixture();
  const receipts = Array.from({ length: 50 }, (_, i) => entry(`saved_${i}`));
  f.outbox.useChatOutbox.setState({ items: receipts });
  assert.doesNotThrow(() => f.outbox.assertSubmissionCapacity(f.outbox.useChatOutbox.getState().items, 1, "synthetic_im"));
  const pending = { ...entry("original_next_request_key"), state: "queued", receipt: undefined };
  f.outbox.useChatOutbox.setState({ items: [...receipts, pending] });
  const restarted = await f.load();
  const items = restarted.useChatOutbox.getState().items;
  assert.equal(items.length, 51);
  assert.equal(items.filter(item => item.state === "acknowledged").length, 50);
  assert.equal(items.filter(item => item.state === "queued" || item.state === "sending").length, 0);
  const restoredPending = restarted.pendingSubmissions(items, 1);
  assert.equal(restoredPending.length, 1);
  assert.equal(restoredPending[0].id, pending.id);
  assert.equal(restoredPending[0].state, "paused");
  assert.equal(JSON.stringify(restoredPending[0].request), JSON.stringify(pending.request));
});

test("the 51st success prunes only the oldest temporary receipt and explains the retention boundary", async () => {
  const f = await fixture();
  const receipts = Array.from({ length: 50 }, (_, i) => entry(`saved_${i}`));
  const waiting = { ...entry("waiting_original_key"), state: "failed", receipt: undefined };
  const sending = { ...entry("new_success"), state: "sending", receipt: undefined };
  f.outbox.useChatOutbox.setState({ items: [...receipts, waiting, sending] });
  f.outbox.updateSubmission(sending.id, { state: "acknowledged", receipt: entry().receipt });
  const items = f.outbox.useChatOutbox.getState().items;
  assert.equal(items.length, 51);
  assert.equal(items.some(item => item.id === "saved_0"), false);
  assert.equal(items.some(item => item.id === "saved_1"), true);
  assert.equal(items.some(item => item.id === "new_success" && item.state === "acknowledged"), true);
  assert.equal(items.find(item => item.id === waiting.id), waiting);
  assert.equal(f.outbox.useChatOutbox.getState().notice, "较早的已保存回执已收起；同步后可在聊天记录中查看。待发内容保留。");
  const restarted = await f.load();
  assert.equal(restarted.useChatOutbox.getState().items.length, 51);
  assert.equal(restarted.pendingSubmissions(restarted.useChatOutbox.getState().items, 1)[0].id, waiting.id);
});

test("byte pressure discards acknowledged UI receipts before any original pending request or draft", async () => {
  const f = await fixture();
  const text = "合成内容".repeat(1900);
  const receipts = Array.from({ length: 30 }, (_, i) => ({
    ...entry(`large_saved_${i}`), text, html: `<p>${text}</p>`,
    request: { ...entry().request, body: { text, continuous: true } },
    receipt: { ...entry().receipt, message: { ...message, text } },
  }));
  const pending = { ...entry("must_keep_original_key"), state: "queued", receipt: undefined };
  const draft = "未发送的草稿".repeat(3000);
  f.outbox.saveChatDraft("draft_conversation", draft);
  f.outbox.useChatOutbox.setState({ items: [...receipts, pending] });
  const items = f.outbox.useChatOutbox.getState().items;
  assert.ok(items.length < 31 && items.length > 1, "only enough oldest receipts should be removed to fit");
  assert.equal(items.find(item => item.id === pending.id), pending);
  assert.equal(f.outbox.chatDrafts.get("draft_conversation"), draft);
  const stored = [...f.storage.values()][0];
  assert.ok(new TextEncoder().encode(stored).byteLength <= 512 * 1024);
  assert.match(f.outbox.useChatOutbox.getState().notice, /待发内容保留/);
  const restarted = await f.load();
  const restoredPending = restarted.pendingSubmissions(restarted.useChatOutbox.getState().items, 1);
  assert.equal(restoredPending.length, 1);
  assert.equal(restoredPending[0].id, pending.id);
  assert.equal(restoredPending[0].state, "paused");
  assert.equal(JSON.stringify(restoredPending[0].request), JSON.stringify(pending.request));
  assert.equal(restarted.chatDrafts.get("draft_conversation"), draft);
});

test("50 actual pending requests still block new sends and each conversation retains its 20-pending limit", async () => {
  const { outbox } = await fixture();
  const pending = Array.from({ length: 50 }, (_, i) => ({
    ...entry(`pending_${i}`), conversationID: `conversation_${i}`, state: "paused", receipt: undefined,
  }));
  assert.throws(() => outbox.assertSubmissionCapacity(pending, 1, "new_conversation"), /还有较多消息未发送/);
  assert.doesNotThrow(() => outbox.assertSubmissionCapacity(pending.slice(1), 1, "new_conversation"));
  const oneConversation = pending.slice(0, 20).map(item => ({ ...item, conversationID: "same_conversation" }));
  assert.throws(() => outbox.assertSubmissionCapacity(oneConversation, 1, "same_conversation"), /还有较多消息未发送/);
  assert.doesNotThrow(() => outbox.assertSubmissionCapacity(oneConversation, 1, "different_conversation"));
});

test("the independent 50-pending and 50-receipt bounds restore all 100 records", async () => {
  const f = await fixture();
  const receipts = Array.from({ length: 50 }, (_, i) => entry(`saved_${i}`));
  const pending = Array.from({ length: 50 }, (_, i) => ({
    ...entry(`pending_${i}`), conversationID: `conversation_${i}`, state: "paused", receipt: undefined,
  }));
  f.outbox.useChatOutbox.setState({ items: [...receipts, ...pending] });
  const restarted = await f.load();
  const items = restarted.useChatOutbox.getState().items;
  assert.equal(items.length, 100);
  assert.equal(restarted.pendingSubmissions(items, 1).length, 50);
  assert.equal(items.filter(item => item.state === "acknowledged").length, 50);
  assert.equal(items.filter(item => item.state === "queued" || item.state === "sending").length, 0);
});

test("a lower browser quota also sheds success receipts before giving up on pending storage", async () => {
  const f = await fixture(10000);
  const text = "synthetic saved text ".repeat(300);
  const receipt = {
    ...entry("large_saved"), text, html: `<p>${text}</p>`,
    request: { ...entry().request, body: { text, continuous: true } },
    receipt: { ...entry().receipt, message: { ...message, text } },
  };
  const pending = { ...entry("pending_original_key"), state: "failed", receipt: undefined };
  f.outbox.saveChatDraft("draft_conversation", "synthetic unsent draft");
  f.outbox.useChatOutbox.setState({ items: [receipt, pending] });
  assert.equal(f.outbox.useChatOutbox.getState().items.length, 1);
  assert.equal(f.outbox.useChatOutbox.getState().items[0], pending);
  assert.match(f.outbox.useChatOutbox.getState().notice, /待发内容保留/);
  const restarted = await f.load();
  assert.equal(restarted.useChatOutbox.getState().items[0].id, pending.id);
  assert.equal(restarted.useChatOutbox.getState().items[0].state, "paused");
  assert.equal(restarted.chatDrafts.get("draft_conversation"), "synthetic unsent draft");
});

test("receipt acceptance still rejects altered request bodies and non-human message receipts", async () => {
  for (const change of [
    { request: { ...entry().request, body: { text: "altered original text", continuous: true } } },
    { receipt: { message: { ...message, origin: "model" }, turns: [turn] } },
  ]) {
    const f = await fixture();
    f.outbox.useChatOutbox.setState({ items: [{ ...entry(), ...change }] });
    assert.equal((await f.load()).useChatOutbox.getState().items.length, 0);
  }
});

test("stopped and superseded progress revalidate once after navigation; live updates still poll", async () => {
  const { progressNeedsRead } = await compiled("../src/research/agent-progress-state.ts", {});
  const stopped = { validation: "previous_mount", progress: { phase: "stopped" } };
  assert.equal(progressNeedsRead(stopped, "new_mount"), true);
  assert.equal(progressNeedsRead({ ...stopped, validation: "new_mount" }, "new_mount"), false);
  assert.equal(progressNeedsRead({ validation: "old", progress: { phase: "superseded" } }, "new"), true);
  assert.equal(progressNeedsRead({ validation: "new", progress: { phase: "streaming" } }, "new"), true);
  assert.equal(progressNeedsRead({ ...stopped, canonicalSeen: "canonical" }, "new_mount"), false);
  assert.equal(progressNeedsRead({ ...stopped, validation: "new", error: "offline", checkedAt: undefined }, "new", 16000), true);
  assert.equal(progressNeedsRead({ error: "temporary", validation: "new", checkedAt: 10000 }, "new", 11000), false);
  assert.equal(progressNeedsRead({ error: "temporary", validation: "new", checkedAt: 10000 }, "new", 16000), true);
});

async function progressFixture(anchored = false) {
  let clock = 10000, cursor = 0, nextTimer = 0;
  const timers = new Map(), hooks = [], effects = [];
  const createStore = initialize => {
    let state = initialize();
    const listeners = new Set();
    return Object.assign(select => select(state), {
      getState: () => state,
      setState: value => {
        const previous = state;
        state = { ...state, ...(typeof value === "function" ? value(state) : value) };
        listeners.forEach(listener => listener(state, previous));
      },
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    });
  };
  const actor = createStore(() => ({ generation: 1, mappings: [{ imConversationID: "synthetic_im", researchConversationId: message.conversationId }] }));
  const conversation = createStore(() => ({ currentConversation: { conversationID: "synthetic_im" } }));
  const react = {
    createContext: value => value,
    useRef: value => hooks[cursor++] ??= { current: value },
    useMemo(callback, deps) {
      const i = cursor++, old = hooks[i];
      if (!old || !deps.every((value, index) => Object.is(value, old.deps[index])))
        hooks[i] = { deps, value: callback() };
      return hooks[i].value;
    },
    useEffect(callback, deps) {
      const i = cursor++, old = hooks[i];
      if (!old || !deps.every((value, index) => Object.is(value, old.deps[index]))) {
        hooks[i] = { deps, cleanup: old?.cleanup };
        effects.push(() => { hooks[i].cleanup?.(); hooks[i].cleanup = callback(); });
      }
    },
  };
  const globals = {
    AbortController, DOMException, Error, Date: { now: () => clock }, crypto,
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    setTimeout: (callback, ms) => { const id = ++nextTimer; timers.set(id, { callback, at: clock + ms }); return id; },
    clearTimeout: id => timers.delete(id),
  };
  const progress = { turnId: turn.id, conversationId: turn.conversationId, inputMessageIds: [turn.inputMessageId], revision: 3, phase: "streaming", text: "已读取的回复", finalMessageId: null, supersededByTurnId: null, updatedAt: stamp };
  const f = { actor, conversation, progress, read: async () => ({ data: progress }), calls: 0, queries: [], submissions: [], reconciled: [] };
  const imports = {
    react, "react/jsx-runtime": {}, zustand: { create: createStore }, "@/store": { useConversationStore: conversation },
    "./store": { useResearchStore: actor }, "./api": { researchApi: async (name, options) => {
      f.calls++; f.queries.push({ name, ...options });
      const value = await f.read(name, options);
      if (name !== "chatTurnLive" || value.data.progress) return value;
      const progress = value.data;
      return { data: { turn: { ...turn, id: options.params.id, status: "running" }, progress, cursor: String(progress.revision) } };
    } },
    "./SafeMessageMarkdown": {}, "@/research/ResearchAvatar": {}, "./DesktopWorkCard": {}, "./GroupChatRoster": {},
    "./chat-outbox": { useChatOutbox: select => select({ items: f.submissions }), reconcileAcknowledgedMessages(_generation, _imID, ids) {
      f.reconciled.push(...ids);
      if (ids.size) f.submissions = f.submissions.filter(item => !ids.has(item.receipt.message.id));
    } },
    "./chat-record-cache": { onChatRecordChange: listener => { f.recordChange = listener; return () => { f.recordChange = undefined; }; } }, "./ResearchTurnStatus": {}, "./chat-reply": {}, "./ChatSticker": {},
    "./agent-turn-timeline": {}, "./agent-progress-state": await compiled("../src/research/agent-progress-state.ts", {}, globals),
  };
  imports["./request-deadline"] = await compiled("../src/research/request-deadline.ts", {}, globals);
  imports["./read-errors"] = await compiled("../src/research/read-errors.ts", imports, globals);
  imports["./reply-read"] = await compiled("../src/research/reply-read.ts", imports, globals);
  const module = await compiled("../src/research/agent-progress.tsx", imports, globals);
  f.history = { messageIds: new Set(), resolvedMessageIds: new Set() };
  f.register = value => module.registerAgentProgress(1, "synthetic_im", value);
  f.acknowledge = id => module.acknowledgeAgentReply(1, "synthetic_im", turn.id, id);
  f.render = () => {
    cursor = 0;
    f.result = module.useAgentReplyProgress(f.history, "synthetic_im", anchored);
    effects.splice(0).forEach(fn => fn());
    return f.result;
  };
  f.settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); return f.render(); };
  f.advance = async ms => {
    clock += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= clock && timers.delete(id)) timer.callback();
    return f.settle();
  };
  f.close = () => hooks.forEach(hook => hook.cleanup?.());
  f.register(turn);
  f.render();
  await f.settle();
  return f;
}

test("personal SDK pointers retain scoped handoff bodies only until details settle outside the viewport", async t => {
  const f = await progressFixture(true); t.after(f.close);
  const outputMessageId = "exact_output";
  f.read = async () => ({ data: {
    progress: { ...f.progress, revision: 4, phase: "final", finalMessageId: outputMessageId },
    turn: { ...turn, status: "succeeded", outputMessageId }, cursor: "4",
  } });
  await f.advance(500);
  assert.equal(f.result.visible[0].progress.phase, "final");

  f.submissions = [entry()];
  f.history.messageIds = new Set([message.id, outputMessageId]);
  const waiting = f.render();
  assert.equal(waiting.receipts.length, 0);
  assert.equal(waiting.visible.length, 0);
  assert.equal(waiting.handoff.inputs.get(message.id).receipt.message.text, message.text);
  assert.equal(waiting.handoff.replies.get(outputMessageId).progress.text, f.progress.text);
  assert.deepEqual(f.reconciled, []);

  f.history.resolvedMessageIds = new Set([message.id, outputMessageId]);
  f.render();
  const settled = f.render();
  assert.equal(settled.handoff, undefined);
  assert.equal(settled.entries[0].canonicalSeen, outputMessageId);
  f.acknowledge(outputMessageId);
  assert.equal(f.render().entries[0], settled.entries[0], "A remounted canonical row keeps settled progress unchanged");
});

test("personal handoff drops the exact receipt when transcript permissions change", async t => {
  const f = await progressFixture(true); t.after(f.close);
  f.submissions = [entry()];
  f.history.messageIds = new Set([message.id]);
  assert.equal(f.render().handoff.inputs.size, 1);
  f.recordChange({ kind: "message", unavailable: true, id: message.id, generation: 2, conversation: message.conversationId });
  assert.equal(f.render().handoff.inputs.size, 1);
  f.recordChange({ kind: "message", unavailable: true, id: message.id, generation: 1, conversation: message.conversationId });
  assert.equal(f.render().handoff, undefined);
});

test("budget guidance distinguishes a known single-call output limit, recorded overages and unknown causes", async () => {
  const { turnGuidance } = await compiled("../src/research/turn-guidance.ts", { "./api-errors": {} });
  const failure = { ...turn, budget: { maxTokens: 16000, maxSeconds: 90 }, failure: "BUDGET_EXCEEDED",
    usage: { inputTokens: 3011, outputTokens: 4096, elapsedMs: 33400 } };
  assert.match(turnGuidance(failure).nextStep, /无法确定触发了哪项限制/);
  assert.equal(turnGuidance({ ...failure, budgetReason: "output_limit" }).title, "本次回复达到单次输出上限");
  assert.equal(turnGuidance({ ...failure, usage: { ...failure.usage, inputTokens: 14500 } }).title, "本次上下文与回复总量超出预算");
  assert.equal(turnGuidance({ ...failure, usage: { ...failure.usage, elapsedMs: 90500 } }).title, "本次处理耗时超出预算");
});

test("one intermittent reply progress read failure keeps the visible provisional reply until recovery", async t => {
  const f = await progressFixture(); t.after(f.close);
  assert.equal(f.result.visible[0].progress.text, f.progress.text);
  f.read = async () => { throw Object.assign(Error("busy"), { status: 503, code: "SERVICE_UNAVAILABLE" }); };
  await f.advance(500);
  assert.equal(f.result.visible[0].error, undefined);
  assert.equal(f.result.visible[0].progress.text, f.progress.text);
  f.read = async () => ({ data: { ...f.progress, revision: 4, text: "已恢复的回复" } });
  await f.advance(500);
  assert.equal(f.result.visible[0].progress.text, "已恢复的回复");
});

test("persistent unavailability clears provisional text after one retry and later polling recovers", async t => {
  const f = await progressFixture(); t.after(f.close);
  f.read = async () => { throw Object.assign(Error("busy"), { status: 503, code: "SERVICE_UNAVAILABLE" }); };
  const before = f.calls;
  await f.advance(500);
  assert.equal(f.calls, before + 1);
  assert.equal(f.result.visible[0].error, undefined);
  await f.advance(500);
  assert.equal(f.calls, before + 2);
  assert.equal(f.result.visible[0].progress, undefined);
  assert.equal(f.result.visible[0].error, "busy");
  await f.advance(500);
  assert.equal(f.calls, before + 2);
  f.read = async () => ({ data: { ...f.progress, revision: 2, text: "过期回复" } });
  await f.advance(5000);
  assert.equal(f.result.visible[0].progress, undefined);
  assert.equal(f.result.visible[0].error, "busy");
  f.read = async () => ({ data: { ...f.progress, revision: 4 } });
  await f.advance(500);
  assert.equal(f.result.visible[0].error, undefined);
});

test("permissions and malformed responses clear provisional progress without a retry", async t => {
  for (const failure of [Object.assign(Error("forbidden"), { status: 403 }), Object.assign(Error("invalid reply"), { status: 200, code: "INVALID_RESPONSE" })]) {
    const f = await progressFixture(); t.after(f.close);
    const before = f.calls;
    f.read = async () => { throw failure; };
    await f.advance(500);
    assert.equal(f.result.visible[0].progress, undefined);
    assert.equal(f.result.visible[0].error, failure.message);
    await f.advance(500);
    assert.equal(f.calls, before + 1);
  }
});

test("late failures cannot replace a newer registered input", async t => {
  const f = await progressFixture(); t.after(f.close);
  let reject;
  f.read = () => new Promise((_, fail) => { reject = fail; });
  await f.advance(500);
  f.register({ ...turn, version: turn.version + 1, inputMessageId: "newer_input" });
  reject(Object.assign(Error("forbidden"), { status: 403 }));
  await f.settle();
  assert.equal(f.result.entries[0].inputMessageId, "newer_input");
  assert.equal(f.result.entries[0].error, undefined);
});

test("a canonical reply arriving during recovery ends provisional polling", async t => {
  const f = await progressFixture(); t.after(f.close);
  f.read = async () => { throw Object.assign(Error("busy"), { status: 503, code: "SERVICE_UNAVAILABLE" }); };
  await f.advance(500);
  const before = f.calls;
  f.acknowledge("canonical_message");
  await f.advance(500);
  assert.equal(f.calls, before);
  assert.equal(f.result.visible.length, 0);
  assert.equal(f.result.entries[0].error, undefined);
});

test("a stalled retry has a finite deadline and exposes a read failure", async t => {
  const f = await progressFixture(); t.after(f.close);
  f.read = async () => { throw Object.assign(Error("busy"), { status: 503, code: "SERVICE_UNAVAILABLE" }); };
  await f.advance(500);
  f.read = () => new Promise(() => {});
  await f.advance(500);
  assert.equal(f.result.visible[0].error, undefined);
  await f.advance(5500);
  assert.equal(f.result.visible[0].progress, undefined);
  assert.match(f.result.visible[0].error, /超时/);
});

test("leaving a conversation before retry does not poll it again or publish a late error", async t => {
  const f = await progressFixture(); t.after(f.close);
  f.read = async () => { throw Object.assign(Error("busy"), { status: 503, code: "SERVICE_UNAVAILABLE" }); };
  await f.advance(500);
  const before = f.calls;
  f.conversation.setState({ currentConversation: { conversationID: "other_im" } });
  await f.advance(500);
  assert.equal(f.calls, before);
  assert.equal(f.result.entries[0].error, undefined);
});

test("live refresh uses the prior cursor, updates a single snapshot, and clears on missing reply", async t => {
  const f = await progressFixture(); t.after(f.close);
  assert.equal(f.queries[0].name, "chatTurnLive");
  assert.equal(f.queries[0].query.cursor, undefined);
  assert.deepEqual(f.queries.map(query => query.query.cursor), [undefined, "3"]);
  const before = f.calls;
  f.read = async () => ({ data: { ...f.progress, revision: 4, text: "新回复片段" } });
  await f.advance(500);
  assert.deepEqual(f.queries.slice(before).map(query => query.query.cursor), ["3", "4"]);
  assert.equal(f.result.visible[0].progress.text, "新回复片段");
  assert.equal(f.result.visible[0].turn.id, turn.id);
  f.read = async () => { throw Object.assign(Error("missing"), { status: 404 }); };
  await f.advance(500);
  assert.equal(f.queries.at(-1).query.cursor, "4");
  assert.equal(f.result.visible[0].progress, undefined);
  assert.equal(f.result.visible[0].turn, undefined);
  const calls = f.calls;
  await f.advance(5000);
  assert.equal(f.calls, calls);
});

test("a held live cursor renews immediately after settling and never overlaps that turn", async t => {
  const f = await progressFixture(); t.after(f.close);
  let resolve;
  const pending = [];
  f.read = (_name, options) => new Promise(done => {
    pending.push(options.query.cursor);
    resolve = done;
  });
  await f.advance(500);
  await f.advance(500);
  assert.deepEqual(pending, ["3"]);
  resolve({ data: { ...f.progress, revision: 4, text: "授权的新片段" } });
  await f.settle();
  assert.deepEqual(pending, ["3", "4"]);
  assert.equal(f.result.visible[0].progress.text, "授权的新片段");
  await f.advance(500);
  assert.deepEqual(pending, ["3", "4"]);
  resolve({ data: { ...f.progress, revision: 4, text: "授权的新片段" } });
  await f.settle();
  assert.deepEqual(pending, ["3", "4", "4"]);
});

test("a waiting cursor on one turn does not block another turn and can be cancelled by acknowledgement", async t => {
  const f = await progressFixture(); t.after(f.close);
  let waiting;
  f.read = (name, options) => {
    if (options.params.id === turn.id) {
      waiting = options.signal;
      return new Promise(() => {});
    }
    return Promise.resolve({ data: { ...f.progress, turnId: options.params.id, text: "并行回复" } });
  };
  await f.advance(500);
  assert.equal(waiting.aborted, false);
  f.register({ ...turn, id: "parallel_turn" });
  await f.advance(500);
  assert.equal(f.result.visible.find(entry => entry.turnId === "parallel_turn").progress.text, "并行回复");
  assert.equal(waiting.aborted, false);
  f.acknowledge("canonical_message");
  await f.advance(500);
  assert.equal(waiting.aborted, true);
  assert.equal(f.result.visible.some(entry => entry.turnId === turn.id), false);
});
