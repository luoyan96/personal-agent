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

const statusError = "回复状态暂时无法读取";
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

(async () => {
  const browser = await chromium.launch({
    channel: process.env.ACCEPTCAT_CHAT_UI_BROWSER || "msedge",
    headless: true,
  });
  const checks = [], requests = [], errors = [];
  const timeout = 20000;
  let page;
  async function open(scenario, initial = {}) {
    page = await browser.newPage({ viewport: { width: 1000, height: 740 } });
    const modes = { progress: 200, detail: 200, ...initial };
    page.on("pageerror", error => errors.push(error.message));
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
      const kind = pathname === `/api/v1/chat/turns/${turn.id}/progress` ? "progress" :
        pathname === `/api/v1/chat/turns/${turn.id}` ? "detail" : "unexpected";
      let status = 500;
      if (kind !== "unexpected" && request.method() === "GET") {
        status = Array.isArray(modes[kind]) ? modes[kind].shift() ?? 200 : modes[kind];
      }
      requests.push({ scenario, method: request.method(), pathname, kind, status, time: Date.now() });
      const value = status === 200 ? { data: kind === "progress" ? progress : turn } : {
        error: { code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: "合成读取错误", requestId: "synthetic_error" },
      };
      await route.fulfill({ status, json: value, headers: { "X-Contract-Version": "0.71.0" } });
    });
    await page.goto("http://127.0.0.1:4391");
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
  try {
    // Both initial read failures are HTTP 503; the second request to each
    // endpoint succeeds while the same reply remains in progress.
    await open("transient", { progress: [503, 200], detail: [503, 200] });
    await ready();
    await expect(page.getByRole("button", { name: "停止回复" })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.readErrorFlashes), []);
    for (const kind of ["progress", "detail"]) {
      const statuses = requests.filter(r => r.scenario === "transient" && r.kind === kind).map(r => r.status);
      assert.deepEqual(statuses.slice(0, 2), [503, 200]);
    }
    await screenshot("01-transient-recovered");
    checks.push("A single HTTP 503 on each read recovers automatically without either error label appearing in the DOM");
    await page.close();

    // Fail a fresh read after displaying known text. The bounded retry must
    // surface the error and suppress the old provisional text.
    const progressModes = await open("persistent-progress");
    await ready();
    progressModes.progress = 503;
    await expect(errorLabel(statusError)).toBeVisible({ timeout });
    await expect(reply()).toHaveCount(0);
    assert(requests.filter(r => r.scenario === "persistent-progress" && r.kind === "progress" && r.status === 503).length >= 2);
    await screenshot("02-persistent-progress");
    checks.push("Persistent progress 503 displays a readable error after retry and removes stale text");
    progressModes.progress = 200;
    await expect(errorLabel(statusError)).toHaveCount(0, { timeout });
    await ready();
    await screenshot("02b-persistent-progress-recovered");
    checks.push("Once progress service recovers, polling clears the error and restores the reply without user action");
    await page.close();

    // Force the detail refresh through the real transcript record notifier
    // with a modal open, so stale detail data would be observable.
    const detailModes = await open("persistent-detail");
    await ready();
    await detailButton().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByText("请求状态：正在回复")).toBeVisible();
    detailModes.detail = 503;
    await page.evaluate(() => window.fixture.notifyTurnChanged());
    await expect(errorLabel(detailError)).toBeVisible({ timeout });
    await expect(page.getByText("请求状态：正在回复")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止回复" })).toHaveCount(0);
    assert(requests.filter(r => r.scenario === "persistent-detail" && r.kind === "detail" && r.status === 503).length >= 2);
    await screenshot("03-persistent-detail");
    checks.push("Persistent detail 503 displays a readable error and removes stale detail facts and actions");
    await page.close();

    const revokeModes = await open("revoked");
    await ready();
    await detailButton().click();
    await expect(page.getByText("请求状态：正在回复")).toBeVisible();
    revokeModes.detail = 403;
    await page.evaluate(() => window.fixture.notifyTurnChanged());
    await expect(errorLabel(detailError)).toBeVisible({ timeout });
    await expect(page.getByText("请求状态：正在回复")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止回复" })).toHaveCount(0);
    // The transient retry runs in 500 ms. Authorization failures must not
    // participate in it, even briefly while the old detail modal is closing.
    await page.waitForTimeout(800);
    assert.equal(requests.filter(r => r.scenario === "revoked" && r.kind === "detail" && r.status === 403).length, 1);
    await screenshot("04-revoked-detail");
    revokeModes.progress = 403;
    await expect(errorLabel(statusError)).toBeVisible({ timeout });
    await expect(reply()).toHaveCount(0);
    await page.waitForTimeout(800);
    assert.equal(requests.filter(r => r.scenario === "revoked" && r.kind === "progress" && r.status === 403).length, 1);
    await screenshot("05-revoked-progress");
    checks.push("HTTP 403 clears unauthorized progress and detail facts on the first failure, without retry grace");
    assert(requests.every(r => r.method === "GET" && r.kind !== "unexpected"));
    assert.deepEqual(errors, []);
    checks.push("Only the intended two GET endpoints were called, with no send, cancel, or retry mutation and no runtime errors");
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
