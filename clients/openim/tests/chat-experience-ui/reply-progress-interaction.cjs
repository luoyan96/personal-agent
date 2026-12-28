// Start serve.cjs --reply-progress before running this isolated browser regression.
const { createRequire } = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const requireClient = createRequire(path.resolve(__dirname, "../../package.json"));
const { chromium, expect } = requireClient("@playwright/test");
const output = process.env.ACCEPTCAT_CHAT_UI_OUTPUT ||
  path.join(require("node:os").tmpdir(), "acceptcat-reply-progress-ui");
fs.mkdirSync(output, { recursive: true });

const statusError = "正在重新连接，消息无需重发";
const deniedError = "当前无法访问这条回复";
const detailError = "回复详情暂时无法读取";
const privateText = "合成回复：本周有一项待验收事项。";
const now = new Date().toISOString();
const turn = {
  id: "synthetic_turn", conversationId: "personal", inputMessageId: "synthetic_input",
  agentContactId: "agent_mine", status: "running", failure: null,
  availability: { status: "available", reason: null }, outputMessageId: null,
  usage: null, budget: { maxTokens: 16000, maxSeconds: 90 },
  remainingBudget: { maxTokens: 15000, maxSeconds: 80 }, allowedActions: ["cancel"],
  version: 1, createdAt: now, updatedAt: now,
};
const progress = {
  turnId: turn.id, conversationId: turn.conversationId,
  inputMessageIds: [turn.inputMessageId], revision: 1, phase: "streaming", text: privateText,
  finalMessageId: null, supersededByTurnId: null, updatedAt: now,
};
const ownAssistantMessage = (id, sequence, origin, text, turnId = turn.id) => ({
  id, conversationId: turn.conversationId, sequence, origin, text, turnId,
  senderContactId: origin === "human" ? "human_me" : turn.agentContactId,
  mentions: [], actionIds: [], resources: [], createdAt: now,
});
const details = message => ({ message, withdrawn: false, version: 1, allowedActions: [], replyTo: null });
const sdkPointer = message => ({
  clientMsgID: "sdk_" + message.id,
  sendID: message.origin === "human" ? "im_me" : "im_agent_mine",
  recvID: message.origin === "human" ? "im_agent_mine" : "im_me",
  groupID: "", senderNickname: "合成聊天", contentType: 110, status: 2,
  sendTime: Date.now(), seq: message.sequence,
  customElem: { data: JSON.stringify({
    type: "research_message", bridgeVersion: "1.0.0", conversationId: message.conversationId,
    messageId: message.id, sequence: message.sequence,
  }) },
});

(async () => {
  const browser = await chromium.launch({
    channel: process.env.ACCEPTCAT_CHAT_UI_BROWSER || "msedge",
    headless: true,
  });
  const checks = [], requests = [], errors = [];
  const timeout = 20000;
  let page;
  async function open(scenario, initial = {}, timeline = false) {
    page = await browser.newPage({
      viewport: timeline ? { width: 1278, height: 818 } : { width: 1000, height: 740 },
      deviceScaleFactor: timeline ? 2 : 1,
    });
    const modes = { live: 200, progress: 200, detail: 200, cursor: "1".repeat(64), progressData: progress, turnData: turn, ...initial };
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => {
      if (/maximum update depth|React error #185/i.test(message.text()))
        errors.push(message.text());
    });
    await page.addInitScript(({ statusError, detailError }) => {
      // Capture even a one-render flash, including text inserted and removed
      // between assertions in the runner.
      window.readErrorFlashes = [];
      const inspect = text => {
        for (const label of [statusError, detailError])
          if (text?.includes(label)) window.readErrorFlashes.push(label);
      };
      new MutationObserver(records => {
        for (const record of records) {
          inspect(record.oldValue);
          for (const node of record.addedNodes) inspect(node.textContent);
          for (const node of record.removedNodes) inspect(node.textContent);
          if (record.type === "characterData") inspect(record.target.textContent);
        }
        inspect(document.body?.textContent);
      }).observe(document, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
    }, { statusError, detailError });
    await page.route("**/api/v1/**", async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const cursor = new URL(request.url()).searchParams.get("cursor");
      const messageId = /^\/api\/v1\/chat\/conversations\/personal\/messages\/([^/]+)\/details$/.exec(pathname)?.[1];
      const message = messageId === turn.inputMessageId ? modes.messageData : modes.messages?.[messageId];
      const kind = messageId && (messageId === turn.inputMessageId || message) ? "message" :
        pathname === "/api/v1/chat/conversations/personal/transcript-sync" ? "transcript" :
        pathname === `/api/v1/chat/turns/${turn.id}/live` ? "live" :
        pathname === `/api/v1/chat/turns/${turn.id}/progress` ? "progress" :
        pathname === `/api/v1/chat/turns/${turn.id}` ? "detail" : "unexpected";
      let status = 500;
      if (kind !== "unexpected" && request.method() === "GET") {
        status = Array.isArray(modes[kind]) ? modes[kind].shift() ?? 200 : modes[kind];
      }
      requests.push({ scenario, method: request.method(), pathname, kind, cursor, status, time: Date.now(), budgetCapability: request.headers()["x-acceptcat-chat-budget"] });
      if (cursor && cursor === modes.cursor && status === 200)
        await new Promise(resolve => setTimeout(resolve, 500));
      if (messageId && messageId === modes.delayedMessageId) await modes.messageGate;
      const data = {
        live: { cursor: modes.cursor, progress: modes.progressData, turn: modes.turnData },
        progress: modes.progressData,
        detail: modes.turnData,
        message,
        transcript: { changes: [], unavailableIds: [] },
      };
      const value = status === 200 ? { data: data[kind] } : {
        error: { code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: "合成读取错误", requestId: "synthetic_error" },
      };
      await route.fulfill({ status, json: value, headers: { "X-Contract-Version": "0.71.0" } });
    });
    await page.goto("http://127.0.0.1:4391" + (timeline ? "/?timeline" : ""));
    return modes;
  }
  const screenshot = name => page.screenshot({ path: path.join(output, `${name}.png`) });
  const detailButton = () => page.getByRole("button", { name: "查看回复详情" });
  const reply = () => page.getByText(privateText);
  const errorLabel = label => page.getByText(label, { exact: false });
  const ready = async () => {
    await expect(reply()).toBeVisible({ timeout });
    await expect(detailButton()).toBeVisible({ timeout });
  };
  async function verifyOverlappingHandoffs() {
    const replyFact = ownAssistantMessage("synthetic_final", 2, "model", "合成历史回复已经送达");
    const nextInput = ownAssistantMessage("synthetic_next", 3, "human", "合成下一条消息等待同步", null);
    const finalTurn = { ...turn, version: 2, status: "succeeded", outputMessageId: replyFact.id, allowedActions: [] };
    let releaseMessage;
    const messageGate = new Promise(resolve => { releaseMessage = resolve; });
    try {
      await open("overlapping-canonical-handoffs", {
        message: 200, transcript: 200, turnData: finalTurn,
        messages: { [replyFact.id]: details(replyFact), [nextInput.id]: details(nextInput) },
        delayedMessageId: nextInput.id, messageGate,
      }, true);
      const list = page.locator("#chat-list");
      await expect(list).toBeVisible();
      await page.evaluate(pointer => window.fixture.pushMessage(pointer), sdkPointer(replyFact));
      await expect(list.getByText(replyFact.text, { exact: true })).toBeInViewport();
      await page.evaluate(message => window.fixture.acknowledgeInput({ message, turns: [] }), nextInput);
      await expect(list.locator("[data-acknowledged-message]")).toBeVisible();
      await page.evaluate(pointer => window.fixture.pushMessage(pointer), sdkPointer(nextInput));
      await expect(list.locator("#chat_sdk_synthetic_next")).toBeVisible();
      await expect(list.getByText(nextInput.text, { exact: true })).toHaveCount(1);
      await expect(list.getByText(replyFact.text, { exact: true })).toHaveCount(1);
      assert.deepEqual(errors, []);
      releaseMessage();
      await expect(list.locator('[data-canonical-message="synthetic_next"]')).toBeVisible();
      assert.deepEqual(errors, []);
      checks.push("An old canonical answer can remain visible while a new accepted input waits for its canonical read");
    } finally {
      releaseMessage();
    }
    await page.close();
  }
  async function verifyStreamingTimeline() {
    const input = ownAssistantMessage(turn.inputMessageId, 53, "human", "合成任务查询");
    const finalReply = ownAssistantMessage("synthetic_final", 54, "model", "");
    let releaseReply;
    const messageGate = new Promise(resolve => { releaseReply = resolve; });
    try {
      const modes = await open("streaming-virtual-timeline", {
        message: 200, messageData: details(input), transcript: 200,
        messages: { [finalReply.id]: details(finalReply) },
        delayedMessageId: finalReply.id, messageGate,
      }, true);
      const list = page.locator("#chat-list");
      await expect(list).toBeVisible();
      await page.evaluate(pointer => {
        for (let i = 1; i <= 52; i++) window.fixture.pushMessage({
          ...pointer, clientMsgID: `history_${i}`, contentType: 101,
          seq: i, textElem: { content: `较早的消息 ${i}` }, customElem: undefined,
        });
        window.fixture.pushMessage(pointer);
      }, sdkPointer(input));
      await expect(list.getByText(input.text, { exact: true })).toBeInViewport();
      await expect(list.getByText(privateText, { exact: true })).toBeInViewport();

      let text = privateText;
      for (let revision = 2; revision <= 9; revision++) {
        const marker = `可见增量 ${revision}`;
        text += `\n\n${"合成段落，核对请求上下文。".repeat(48)}\n\n${marker}`;
        modes.cursor = revision.toString(16).repeat(64);
        modes.progressData = { ...progress, revision, text };
        await expect(list.getByText(marker, { exact: true })).toBeInViewport({ timeout });
      }

      await list.press("Home");
      const returnToLatest = page.getByRole("button", { name: "回到最新消息" });
      await expect(returnToLatest).toBeVisible();
      await expect(list.getByText("较早的消息 1", { exact: true })).toBeInViewport();
      await page.setViewportSize({ width: 950, height: 645 });
      finalReply.text = text + "\n\n正式回复已完成";
      modes.cursor = "a".repeat(64);
      modes.turnData = { ...turn, version: 2, status: "succeeded", outputMessageId: finalReply.id, allowedActions: [] };
      modes.progressData = { ...progress, revision: 10, phase: "final", finalMessageId: finalReply.id, text: finalReply.text };
      await expect.poll(() => requests.some(request => request.scenario === "streaming-virtual-timeline" && request.cursor === modes.cursor)).toBe(true);
      await expect(list.getByText("较早的消息 1", { exact: true })).toBeInViewport();
      await expect(list.getByText("正式回复已完成", { exact: true })).toHaveCount(0);
      await returnToLatest.click();
      await expect(list.getByText("正式回复已完成", { exact: true })).toBeInViewport();

      await page.evaluate(pointer => window.fixture.pushMessage(pointer), sdkPointer(finalReply));
      await expect(list.locator("#chat_sdk_synthetic_final").getByText("正式回复已完成", { exact: true })).toBeInViewport();
      await expect(list.getByText("正式回复已完成", { exact: true })).toHaveCount(1);
      releaseReply();
      await expect(list.locator('[data-canonical-message="synthetic_final"]')).toBeVisible();
      await expect(list.getByText("正式回复已完成", { exact: true })).toHaveCount(1);
      assert.deepEqual(errors, []);
      checks.push("The virtualized transcript follows eight measured streaming updates, preserves history across resize and finalization, and renders exactly one answer during canonical handoff");
    } finally {
      releaseReply();
    }
    await page.close();
  }
  try {
    await verifyOverlappingHandoffs();
    if (process.argv.includes("--handoff-only")) return;
    await verifyStreamingTimeline();
    const modes = await open("live", { live: [503, 200] });
    await ready();
    await expect(page.getByRole("button", { name: "停止回复" })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.readErrorFlashes), []);
    assert.deepEqual(requests.filter(r => r.scenario === "live").map(r => r.status).slice(0, 2), [503, 200]);
    await expect.poll(() => requests.some(r => r.scenario === "live" && r.cursor === "1".repeat(64))).toBe(true);
    await detailButton().click();
    await expect(page.getByText("请求状态：正在回复")).toBeVisible();
    await page.getByRole("dialog").locator(".ant-modal-close").click();
    modes.cursor = "2".repeat(64);
    modes.progressData = { ...progress, revision: 2, text: privateText + " 逐步核对。" };
    await expect(page.getByText("逐步核对。", { exact: false })).toBeVisible({ timeout });
    modes.cursor = "3".repeat(64);
    modes.turnData = { ...turn, status: "succeeded", version: 2, outputMessageId: "synthetic_final", allowedActions: [] };
    modes.progressData = { ...progress, revision: 3, phase: "final", text: "合成正式答案。", finalMessageId: "synthetic_final" };
    await expect(page.getByText("合成正式答案。")).toBeVisible({ timeout });
    await expect(page.getByText("回复已生成，等待消息同步")).toBeVisible();
    await expect(page.getByRole("button", { name: "停止回复" })).toHaveCount(0);
    await screenshot("01-final-before-openim");
    await page.evaluate(() => window.fixture.acknowledge("synthetic_final"));
    await expect(page.getByText("合成正式答案。")).toHaveCount(0);
    assert(requests.filter(r => r.scenario === "live").every(r => r.kind === "live"));
    checks.push("A transient live read recovers without error flashes; cursor resumes incremental text, detail controls share the snapshot, final text appears before OpenIM and disappears after exact acknowledgement");
    await page.close();

    const streamModes = await open("stream-bursts", { progressData: { ...progress, text: "", activity: "tasks" } });
    await expect(page.getByText("正在调取任务信息")).toBeVisible({ timeout });
    await page.evaluate(() => {
      window.replySamples = [];
      window.segmentedLengths = [];
      const segment = Intl.Segmenter.prototype.segment;
      Intl.Segmenter.prototype.segment = function(text) {
        window.segmentedLengths.push(text.length);
        return segment.call(this, text);
      };
      new MutationObserver(() => {
        const message = document.querySelector(".desktop-streaming-prose");
        const status = document.querySelector("[data-progress-turn] [role=status]")?.textContent;
        const paragraph = message?.querySelector("p")?.textContent;
        if (paragraph && window.replySamples.at(-1)?.paragraph !== paragraph)
          window.replySamples.push({ paragraph, status, time: performance.now() });
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    const burst = "文字👩🏽‍🔬e\u0301".repeat(2700);
    const initialMarkdown = `## 本周计划\n\n${burst}\n\n- 已有记录\n- 待核对`;
    streamModes.cursor = "2".repeat(64);
    streamModes.progressData = { ...progress, revision: 2, text: initialMarkdown };
    await expect(page.locator(".desktop-streaming-prose p")).toHaveText(burst, { timeout });
    const samples = await page.evaluate(() => window.replySamples);
    const ends = new Set(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(burst), part => part.index + part.segment.length));
    const burstSamples = samples.filter(sample => burst.startsWith(sample.paragraph));
    assert(burstSamples.length >= 3, `Expected incremental rendered paragraphs; got ${burstSamples.length}`);
    assert(burstSamples.every(sample => ends.has(sample.paragraph.length)), "Every displayed prefix ends on a grapheme boundary");
    assert(burstSamples.at(-1).time - burstSamples[0].time <= 300, "Displayed bursts stay within the reveal deadline");
    await expect(page.locator(".desktop-streaming-prose li")).toHaveCount(2);
    await page.evaluate(() => {
      window.stableHeading = document.querySelector(".desktop-streaming-prose [role=heading]");
      window.segmentedLengths = [];
    });
    const fullMarkdown = `${initialMarkdown}\n\n\`\`\`text\n代码\n\n保留空行\n\`\`\`\n\n| 标题 | 值 |\n| --- | --- |\n| 数据 | **真实值** |`;
    streamModes.cursor = "3".repeat(64);
    streamModes.progressData = { ...progress, revision: 3, text: fullMarkdown };
    await expect(page.locator(".desktop-streaming-prose td strong")).toHaveText("真实值", { timeout });
    assert(await page.evaluate(() => document.querySelector(".desktop-streaming-prose [role=heading]") === window.stableHeading));
    const appendedLengths = await page.evaluate(() => window.segmentedLengths);
    assert(appendedLengths.length && Math.max(...appendedLengths) <= fullMarkdown.length - initialMarkdown.length + 16,
      `Appending after a long reply only segments the added text, including one prior grapheme; got ${appendedLengths}`);
    assert.equal(await page.locator(".desktop-streaming-prose pre code").textContent(), "代码\n\n保留空行");
    assert.equal(await page.locator(".desktop-streaming-prose li").count(), 2);
    streamModes.cursor = "4".repeat(64);
    streamModes.progressData = { ...progress, revision: 4, text: "授权后修订" };
    await expect(page.locator(".desktop-streaming-prose")).toHaveText("授权后修订", { timeout });
    assert.equal(await page.locator(".desktop-streaming-prose [role=heading]").count(), 0);
    const finalText = "正式回复".repeat(80);
    streamModes.cursor = "5".repeat(64);
    streamModes.turnData = { ...turn, status: "succeeded", version: 2, outputMessageId: "synthetic_final", allowedActions: [] };
    streamModes.progressData = { ...progress, revision: 5, phase: "final", text: finalText, finalMessageId: "synthetic_final" };
    await expect(page.getByText("回复已生成，等待消息同步")).toBeVisible({ timeout });
    assert.equal(await page.locator(".desktop-streaming-prose").textContent(), finalText);
    const finalSamples = await page.evaluate(() => window.replySamples.filter(sample => sample.status?.includes("回复已生成")));
    assert(finalSamples.length && finalSamples.every(sample => sample.paragraph === finalText), "Final state shows complete content at once");
    checks.push("Rendered streaming bursts progress on grapheme boundaries within 300 ms, preserve completed Markdown DOM, render code and tables safely, replace rewritten text and reveal the full final answer immediately");
    await page.close();

    const budgetTurn = { ...turn, status: "failed", failure: "BUDGET_EXCEEDED", allowedActions: [],
      usage: { inputTokens: 3011, outputTokens: 4096, elapsedMs: 33400, cost: null, currency: null } };
    const stopped = { ...progress, phase: "stopped", text: "" };
    await open("single-call-budget", { turnData: { ...budgetTurn, budgetReason: "output_limit" }, progressData: stopped });
    await expect(page.getByText("本次回复达到单次输出上限")).toBeVisible({ timeout });
    await page.getByRole("button", { name: "查看详情" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(/上下文与回复合计 16000 Token/)).toBeVisible();
    await expect(dialog.getByText(/耗时 33.4 秒/)).toBeVisible();
    assert(requests.filter(r => r.scenario === "single-call-budget").every(r => r.budgetCapability === "reason-v1"));
    checks.push("Single-call output caps appear in compact status and details while recorded turn totals still show the actual use");
    await page.close();

    await open("unknown-budget", { turnData: budgetTurn, progressData: stopped });
    await expect(page.getByText("本次回复触发用量限制")).toBeVisible({ timeout });
    await page.getByRole("button", { name: "查看详情" }).click();
    await expect(page.getByRole("dialog").getByText(/无法确定触发了哪项限制/)).toBeVisible();
    checks.push("Legacy responses with totals below the turn limits leave the specific cause unconfirmed");
    await page.close();

    const progressModes = await open("persistent-live");
    await ready();
    await detailButton().click();
    await expect(page.getByText("请求状态：正在回复")).toBeVisible();
    progressModes.live = 503;
    await expect(errorLabel(statusError)).toBeVisible({ timeout });
    await expect(reply()).toHaveCount(0);
    await expect(errorLabel(detailError)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止回复" })).toHaveCount(0);
    assert(requests.filter(r => r.scenario === "persistent-live" && r.status === 503).length >= 2);
    await screenshot("02-persistent-live");
    progressModes.live = 200;
    await expect(errorLabel(statusError)).toHaveCount(0, { timeout });
    await ready();
    checks.push("Persistent live failures remove stale text, modal and actions, surface one error, and automatically recover");
    await page.close();

    const revokeModes = await open("revoked");
    await ready();
    await detailButton().click();
    revokeModes.live = 403;
    await page.evaluate(() => window.fixture.notifyTurnChanged());
    await expect(errorLabel(deniedError)).toBeVisible({ timeout });
    await expect(reply()).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止回复" })).toHaveCount(0);
    await page.waitForTimeout(800);
    assert.equal(requests.filter(r => r.scenario === "revoked" && r.status === 403).length, 1);
    await screenshot("03-revoked");
    checks.push("HTTP 403 clears the unauthorized provisional text and controls on the first failure");
    await page.close();

    await open("legacy", { live: 404 });
    await ready();
    const legacy = requests.filter(r => r.scenario === "legacy");
    assert.equal(legacy[0].kind, "live");
    assert(legacy.some(r => r.kind === "progress"));
    assert(legacy.some(r => r.kind === "detail"));
    checks.push("Older endpoints remain usable when the live route is absent");
    await page.close();

    const failedTurn = {
      ...turn, status: "failed", failure: "MODEL_FAILED", allowedActions: ["retry"], version: 2,
      usage: { inputTokens: 100, outputTokens: 0, elapsedMs: 500, cost: null, currency: null },
    };
    const input = {
      id: turn.inputMessageId, conversationId: turn.conversationId, sequence: 1,
      senderContactId: "human_me", origin: "human", text: "你好", mentions: [],
      actionIds: [], resources: [], turnId: turn.id, createdAt: now,
    };
    await open("failed-privately", {
      message: 200, messageData: { message: input, withdrawn: false, version: 1, allowedActions: [], replyTo: null },
      transcript: 200,
      turnData: failedTurn, progressData: { ...stopped, text: "未完成的段落不能作为回复显示" },
    }, true);
    const list = page.locator("#chat-list");
    await expect(list).toBeVisible();
    await page.evaluate(({ input, failedTurn }) =>
      window.fixture.acknowledgeInput({ message: input, turns: [failedTurn] }),
    { input, failedTurn });
    await expect(list.getByText("你好", { exact: true })).toBeVisible();
    await expect(list.getByText("请求已保存 · 等待聊天记录同步")).toBeVisible();
    await page.evaluate(({ input }) => window.fixture.pushMessage({
      clientMsgID: "sdk_input", sendID: "im_me", recvID: "im_agent_mine", groupID: "",
      senderNickname: "测试老师", contentType: 110, status: 2, sendTime: Date.now(), seq: 1,
      customElem: { data: JSON.stringify({
        type: "research_message", bridgeVersion: "1.0.0", conversationId: input.conversationId,
        messageId: input.id, sequence: input.sequence,
      }) },
    }), { input });
    await expect(list.getByText("你好", { exact: true })).toHaveCount(1);
    await expect(list.getByText("请求已保存 · 等待聊天记录同步")).toHaveCount(0);
    await expect(list.locator("[data-ai-turn-status]")).toBeVisible();
    await expect(list.getByRole("button", { name: "核对并重试" })).toBeVisible();
    await expect(list.getByText("未完成的段落不能作为回复显示")).toHaveCount(0);
    await screenshot("04-failed-private-timeline");
    assert.deepEqual(errors, []);
    checks.push("A short own-assistant conversation keeps the accepted message and failed-turn controls across the OpenIM handoff");

    const broken = {
      clientMsgID: "sdk_broken", sendID: "im_me", recvID: "im_agent_mine",
      groupID: "", senderNickname: { invalid: true }, contentType: 101,
      status: 2, sendTime: Date.now(), seq: 2, textElem: { content: "更新后可读" },
    };
    await page.evaluate(message => window.fixture.pushMessage(message), broken);
    await expect(list.locator("#chat_sdk_broken[role=status]")).toHaveText("这条消息暂时无法显示");
    await expect(list.getByText("你好", { exact: true })).toBeVisible();
    await expect(list.getByRole("button", { name: "核对并重试" })).toBeVisible();
    await screenshot("05-single-row-failure");
    // Development React can report a caught render error on window.onerror.
    assert(errors.every(error => /objects are not valid as a react child|React error #31\b/i.test(error)), errors.join("\n"));
    errors.length = 0;
    await page.evaluate(message => window.fixture.updateMessage(message), {
      ...broken, senderNickname: "测试老师",
    });
    await expect(list.getByText("更新后可读", { exact: true })).toBeVisible();
    await expect(list.locator("#chat_sdk_broken[role=status]")).toHaveCount(0);
    checks.push("A malformed row shows a localized fallback and renders after a corrected SDK update; neighboring rows and controls stay available");

    await page.evaluate(message => {
      for (let i = 1; i <= 48; i++) window.fixture.pushMessage({
        ...message, senderNickname: "测试老师", clientMsgID: `sdk_history_${i}`,
        seq: i + 2, textElem: { content: `历史消息 ${i}` },
      });
    }, broken);
    await expect(list.getByText("历史消息 48", { exact: true })).toBeInViewport();
    await list.press("Home");
    await expect(page.getByRole("button", { name: "回到最新消息" })).toBeVisible();
    await expect(list.getByText("历史消息 48", { exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 940, height: 610 });
    await page.evaluate(message => window.fixture.pushMessage(message), {
      ...broken, senderNickname: "测试老师", clientMsgID: "sdk_after_resize",
      seq: 51, textElem: { content: "缩放后的新消息" },
    });
    await expect(list.getByText("缩放后的新消息", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "回到最新消息" }).click();
    await expect(list.getByText("缩放后的新消息", { exact: true })).toBeInViewport();
    checks.push("At 200% scale, a longer transcript follows new messages, preserves history reading through resize, and returns to the latest message on request");

    assert(requests.every(r => r.method === "GET" && r.kind !== "unexpected"));
    assert.deepEqual(errors, []);
  } catch (error) {
    errors.push(String(error));
    if (page && !page.isClosed()) await screenshot("failure");
    process.exitCode = 1;
    console.error(error);
  } finally {
    fs.writeFileSync(path.join(output, "reply-progress-results.json"), JSON.stringify({ checks, requests, errors }, null, 2));
    console.log(JSON.stringify({ checks, errors, output }, null, 2));
    await browser.close();
  }
})();
