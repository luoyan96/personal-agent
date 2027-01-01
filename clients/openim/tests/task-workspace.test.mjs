import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { routes } from "../../../packages/contracts/dist/routes.js";
import { buildLocalDshRuntime } from "../../../integrations/deepseek-harness/desktop/build.mjs";
const require = createRequire(import.meta.url),
  module = { exports: {} };
vm.runInNewContext(
  buildLocalDshRuntime(fileURLToPath(new URL("../", import.meta.url))).outputFiles[0]
    .text,
  {
    module,
    exports: module.exports,
    require,
    process,
    Buffer, TextDecoder, TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
  },
);
const { DshTaskWorkspace, localDelegationDate } = module.exports;
const context = {
  kind: "research",
  taskId: "task_synthetic",
  title: "Synthetic comparison",
  goal: "Compare the fixture papers",
  version: 3,
};
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acceptcat-task-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessions = new Map(),
    calls = [];
  let lose = false,
    deny = false;
  const rpc = async (method, args) => {
    calls.push({ method, args });
    if (method === "session/projections")
      return sessions.has(args.sessionId) ? { kind: "sequenced", asOfSeq: 0,
        values: { permissions: { currentValue: "workspace-write" }, workingDirectory: sessions.get(args.sessionId).workspaceId } } : null;
    if (method === "workspace/create") return { workspace: { workspaceId: args.path } };
    if (method === "session/create") {
      sessions.set(args.sessionId, args);
      return { sessionId: args.sessionId };
    }
    if (method === "session/selectModel") return { selected: { provider: args.provider, model: args.model } };
    if (method === "session/prompt" && lose) {
      lose = false;
      throw Error("response lost");
    }
    if (method === "session/events") return { cursor: -1, records: [], hasMore: false };
    if (method === "session/state") return { cursor: -1, running: false, pendingInput: [], queue: [] };
    return {};
  };
  const valid = async () => {
    if (deny) throw Error("session expired");
  };
  return {
    root,
    calls,
    sessions,
    store: new DshTaskWorkspace(root, rpc, valid),
    restart: () => new DshTaskWorkspace(root, rpc, valid),
    lose: () => (lose = true),
    deny: () => (deny = true),
  };
}
test("a confirmed model and native agent team are applied before the scoped prompt", async (t) => {
  const {store,calls}=await fixture(t);
  const configured={...context,modelSelection:{provider:"acceptcat",model:"synthetic-model"},executionMode:"multi_agent"};
  const binding=await store.open(configured);
  await store.prompt(configured,"Check the instruments", "synthetic-request", {fingerprint:"same",entries:[],omitted:[]}, undefined,
    {fingerprint:"a".repeat(64),scoped:true,verify:async()=>{}});
  assert.deepEqual(calls.slice(-3).map(({method})=>method),["session/selectModel","agentTeams/setEnabled","session/prompt"]);
  assert.equal(calls.at(-3).args.model,"synthetic-model");
  assert.equal(calls.at(-2).args.agentId,binding.sessionId);
  assert.match(calls.at(-1).args.content[0].text,/工作台团队工具/);
});
test("concurrent open and restart recover the exact task session; another task has a separate directory", async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.store.open(context), f.store.open(context)]);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(f.calls.filter((c) => c.method === "session/create").length, 1);
  assert.equal((await f.restart().open(context)).sessionId, a.sessionId);
  const c = await f.store.open({ ...context, taskId: "other" });
  assert.notEqual(a.directory, c.directory);
  assert.notEqual(a.sessionId, c.sessionId);
});

test("new personal delegations share a date workspace, keeping permissions, restarts, and delivery receipts per task", async (t) => {
  const { root, store, restart, sessions, calls } = await fixture(t);
  const local = new Date(2026, 11, 8, 0, 2);
  assert.equal(localDelegationDate(local.toISOString()), "20261208");
  const task = (taskId, title, date = "20261208") => ({
    ...context, kind: "personal", taskId, title,
    assistantDelegation: { date, conversationId: "synthetic-private-chat", messageId: "request-" + taskId },
  });
  const [slides, page, tomorrow] = await Promise.all([
    store.open(task("slides", "组会讲稿"), undefined, true),
    store.open(task("web", "主页修订"), undefined, "html"),
    store.open(task("next", "下一天的资料", "20261209"), undefined, true),
  ]);
  const day = path.join(await fs.realpath(root), "assistant-days", "20261208");
  assert.equal(path.dirname(slides.directory), day);
  assert.equal(path.dirname(page.directory), day);
  assert.notEqual(page.directory, slides.directory);
  assert.equal(path.basename(path.dirname(tomorrow.directory)), "20261209");
  assert.ok(calls.some(({ method, args }) => method === "workspace/create" && args.path === day));
  assert.equal(sessions.get(page.sessionId).workspaceId, page.directory);
  await assert.rejects(store.filePath(slides, "../task-web/paper.md", true), /文件路径无效/);
  await store.verifyAssistantPermissions(page);
  sessions.get(page.sessionId).workspaceId = slides.directory;
  await assert.rejects(store.verifyAssistantPermissions(page), /执行目录/);
  sessions.get(page.sessionId).workspaceId = page.directory;
  const reopened = await restart().open(task("web", "主页修订", "20261210"), undefined, "html");
  assert.equal(reopened.sessionId, page.sessionId);
  assert.equal(reopened.directory, page.directory);
  const recordPath = path.join(day, "当日记录.md");
  await fs.appendFile(recordPath, "等周会确认配色。\n");
  await Promise.all([
    store.deliver(task("slides", "组会讲稿"), "已交付合成汇报", [], async () => ({ result: { messageId: "slides-result" } }), true),
    store.deliver(task("web", "主页修订"), "已交付合成修订", [], async () => ({ result: { messageId: "web-result", summary: "服务确认收到修订稿。" } }), true),
  ]);
  const record = await fs.readFile(recordPath, "utf8");
  for (const expected of ["组会讲稿", "主页修订", "slides-result", "web-result", "Compare the fixture papers",
    "服务确认收到修订稿。", "等周会确认配色。"]) assert.ok(record.includes(expected));
  assert.ok(!record.includes("下一天"));
  const allowed = await restart().assistantDailyRecord("20261208", async (target) => target.taskId === "web");
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].deliveries[0].messageId, "web-result");
  assert.equal(await store.assistantDailyNotes("20261208"), "等周会确认配色。");
  await assert.rejects(store.assistantDailyRecord("../20261208"), /日期无效/);
  const legacyTask = { ...context, kind: "personal", taskId: "legacy" };
  const oldDirectory = path.join(root, "assistant-jobs", legacyTask.taskId);
  const legacy = await store.open(legacyTask, oldDirectory, true);
  const retained = await restart().open(task("legacy", "更早的会话"), undefined, true);
  assert.equal(retained.directory, await fs.realpath(oldDirectory));
  assert.equal(retained.sessionId, legacy.sessionId);
  assert.equal(retained.assistantDelegation, undefined);
});

test("workbench saves UTF-8 drafts without replacing a newer file or opening staged copies for edit", async (t) => {
  const { store } = await fixture(t);
  const binding = await store.open(context);
  const filename = "组会短稿.md";
  const file = path.join(binding.directory, filename);
  await fs.writeFile(file, "\uFEFF# 第一版\r\n\r\n原始内容\r\n");
  const first = await store.readDocument(context, filename);
  assert.equal(first.text, "# 第一版\n\n原始内容\n");
  assert.equal(first.editable, true);
  const edited = await store.saveDocument(context, filename, "# 第二版\n\n补充说明\n", first.digest);
  assert.notEqual(edited.digest, first.digest);
  assert.equal(await fs.readFile(file, "utf8"), "\uFEFF# 第二版\r\n\r\n补充说明\r\n");
  await assert.rejects(store.saveDocument(context, filename, "过期修改", first.digest), /已在别处修改/);
  const [staged] = await store.stageDelivery(context, [file]);
  const snapshot = await store.readDocument(context, staged);
  assert.equal(snapshot.editable, false);
  await assert.rejects(store.saveDocument(context, staged, "覆盖快照", snapshot.digest), /只能查看/);
  await assert.rejects(store.readDocument(context, "../组会短稿.md"), /可见的文件/);
});

test("managed Word retains each rendered draft and promotes only the latest reviewed bytes", async (t) => {
  const { store, restart } = await fixture(t);
  const job = { ...context, kind: "personal", taskId: "managed-docx" };
  const binding = await store.open(job, undefined, true);
  const session = binding.sessionId;
  const request = "word-request";
  const authorize = async () => {};
  await store.prompt(job, "Draft the task report", request);
  const filename = "Task report.docx";
  const first = Buffer.from("first synthetic render");
  const second = Buffer.from("second synthetic render");
  const draft = (character) => character.repeat(64);
  const audit = (logical, renderedSha256, result) => ({ draft: logical, renderedSha256, result,
    evidence: draft("f"), model: "fixture", completedAt: new Date().toISOString(), partDigests: [], changedParts: [] });
  const initial = await store.recordAssistantWordDraft(job, session, request, filename, first, draft("a"), draft("c"), authorize);
  await store.recordAssistantWordReview(job, session, request, audit(draft("a"), initial.receipt.sha256, "unavailable"), authorize);
  await assert.rejects(store.recordAssistantOutput(job, session, request, filename, first, authorize, true, draft("a")), /全文审稿/);
  const fromDisk = await restart().load(job);
  assert.equal((await store.assistantWordDraftPath(fromDisk, request)).file, initial.file);
  assert.equal(fromDisk.assistantOutput, undefined);
  await fs.writeFile(initial.file, "user edited the old draft");
  const updated = await store.recordAssistantWordDraft(job, session, request, filename, second, draft("b"), draft("c"), authorize);
  assert.notEqual(initial.file, updated.file);
  assert.equal(await fs.readFile(initial.file, "utf8"), "user edited the old draft");
  const preserved = await restart().load(job);
  assert.equal(preserved.assistantWordDraftVersions.length, 2);
  assert.equal((await store.assistantWordDraftReceiptPath(preserved, request, preserved.assistantWordDraftVersions[0])).file, initial.file);
  await assert.rejects(store.recordAssistantWordReview(job, session, request, audit(draft("a"), initial.receipt.sha256, "pass"), authorize), /草稿版本/);
  await store.recordAssistantWordReview(job, session, request, audit(draft("b"), updated.receipt.sha256, "pass"), authorize);
  await assert.rejects(store.recordAssistantOutput(job, session, request, filename, first, authorize, true, draft("b")), /全文审稿/);
  const tampered = Buffer.from(second);
  tampered[0] ^= 1;
  await fs.writeFile(updated.file, tampered);
  await assert.rejects(store.recordAssistantOutput(job, session, request, filename, second, authorize, true, draft("b")), /通过审稿的 Word 草稿已变化/);
  assert.equal((await restart().load(job)).assistantOutput, undefined);
  await fs.writeFile(updated.file, second);
  await store.recordAssistantOutput(job, session, request, filename, second, authorize, true, draft("b"));
  const passed = (await restart().load(job)).assistantOutput;
  assert.equal(passed.sha256, updated.receipt.sha256);
  assert.deepEqual(await store.readOutput(job, passed.name), second);
});

test('managed output must pass its saved-file check before a receipt exists', async t => {
  const { store, restart } = await fixture(t);
  const job = { ...context, kind: 'personal', taskId: 'managed-xlsx' };
  const binding = await store.open(job, undefined, true);
  const session = binding.sessionId;
  const request = 'xlsx-request';
  const filename = 'result.xlsx';
  const bytes = Buffer.from('saved sample output');
  await store.prompt(job, 'Produce the chart workbook', request);
  const original = path.join(binding.directory, 'original.xlsx');
  await fs.writeFile(original, 'original stays untouched');
  const authorize = async () => {};
  await assert.rejects(store.recordAssistantOutput(job, session, request, filename, bytes, authorize, true, undefined, async (file, sha256) => {
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    throw Error('broken spreadsheet formula');
  }), /broken spreadsheet formula/);
  assert.equal((await restart().load(job)).assistantOutput, undefined);
  const summary = { checked: ['chart links'], unchecked: ['chart presentation'] };
  await store.recordAssistantOutput(job, session, request, filename, bytes, authorize, true, undefined, async file => {
    assert.deepEqual(await fs.readFile(file), bytes);
    return summary;
  });
  const receipt = (await restart().load(job)).assistantOutput;
  assert.deepEqual(JSON.parse(JSON.stringify(receipt.checks)), summary);
  assert.equal(await fs.readFile(original, 'utf8'), 'original stays untouched');
});

test("workbench restores an exact revision once and reopens the same edited working copy", async (t) => {
  const { root, store } = await fixture(t);
  await store.open(context);
  const downloaded = path.join(root, "verified-download");
  const content = "# 原交付\n";
  await fs.writeFile(downloaded, content);
  const source = { id: "source_id", version: 2, filename: "组会短稿.md", sha256: createHash("sha256").update(content).digest("hex") };
  let downloads = 0;
  const download = async () => { downloads++; return downloaded; };
  const name = await store.restoreRevision(context, source, download);
  const initial = await store.readDocument(context, name);
  assert.equal(initial.text, content);
  await store.saveDocument(context, name, "# 已修订\n", initial.digest);
  assert.equal(await store.restoreRevision(context, source, download), name);
  assert.equal(downloads, 1);
  assert.equal((await store.readDocument(context, name)).text, "# 已修订\n");
  const original = path.join(root, "other.md");
  await fs.writeFile(original, "其他资料\n");
  const copied = await store.copyWorkingDocument(context, original);
  const draft = await store.readDocument(context, copied);
  await store.saveDocument(context, copied, "本机工作副本\n", draft.digest);
  assert.equal(await fs.readFile(original, "utf8"), "其他资料\n");
});
test("a default work folder is readable, stays under the account root, and never carries a bare task id", async (t) => {
  const f = await fixture(t);
  const b = await f.store.open({ ...context, title: 'Plan: A/B? 复盘' });
  assert.equal(path.basename(b.directory), "research-Plan-A-B-复盘-task_syn");
  // realpath: Windows runners may hand out 8.3 short names for the temp root.
  assert.equal(
    await fs.realpath(path.dirname(b.directory)),
    await fs.realpath(path.join(f.root, "files")),
  );
});
test("ambiguous prompt survives restart and retries the exact request, blocking a different intent", async (t) => {
  const f = await fixture(t);
  await f.store.open(context);
  f.lose();
  await assert.rejects(
    f.store.prompt(context, "read paper", "same_request_123"),
    /response lost/,
  );
  const restored = f.restart();
  await assert.rejects(
    restored.prompt(context, "write something", "another_request_123"),
    /上一条/,
  );
  await restored.prompt(
    context,
    "changed draft must not replace accepted content",
    "same_request_123",
  );
  const calls = f.calls.filter((c) => c.method === "session/prompt");
  assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(calls[0].args), JSON.stringify(calls[1].args));
  await restored.prompt(context, "duplicate click", "same_request_123");
  assert.equal(f.calls.filter((c) => c.method === "session/prompt").length, 2);
});
test("selected immutable source is hash checked; traversal and symlinks cannot expose another folder", async (t) => {
  const f = await fixture(t),
    b = await f.store.open(context),
    bytes = Buffer.from("synthetic paper");
  const s = {
    kind: "artifact",
    id: "paper_a",
    version: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    filename: "paper.txt",
  };
  await assert.rejects(f.store.importSource(context, s, Buffer.from("wrong")), /校验/);
  await f.store.importSource(context, s, bytes);
  await f.store.importSource(context, s, bytes);
  assert.equal((await f.store.load(context)).sources.length, 1);
  await assert.rejects(f.store.readOutput(context, "../secret.txt"), /路径/);
  const outside = path.join(f.root, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "private");
  await fs.symlink(outside, path.join(b.directory, "linked"), "junction");
  await assert.rejects(f.store.readOutput(context, "linked/secret.txt"), /链接/);
});
test("lost upload and submit responses retry persisted bytes and keys without a second deliverable", async (t) => {
  const f = await fixture(t),
    b = await f.store.open(context);
  await fs.writeFile(path.join(b.directory, "result.md"), "synthetic comparison");
  const accepted = new Map();
  let lostUpload = true,
    lostSubmit = true,
    version = 3,
    uploads = 0,
    submits = 0;
  const post = async (url, body, key) => {
    if (accepted.has(key)) {
      assert.equal(accepted.get(key).body, JSON.stringify(body));
      return accepted.get(key).value;
    }
    assert.equal(body.expectedVersion, version);
    const upload = url.endsWith("artifacts");
    const value = { id: upload ? "artifact-result" : "delivery-result" };
    accepted.set(key, { body: JSON.stringify(body), value });
    version++;
    if (upload) {
      uploads++;
      if (lostUpload) {
        lostUpload = false;
        throw Error("upload lost");
      }
    } else {
      submits++;
      if (lostSubmit) {
        lostSubmit = false;
        throw Error("submit lost");
      }
    }
    return value;
  };
  await assert.rejects(
    f.store.deliver(context, "Ready for review", ["result.md"], post, true),
    /upload lost/,
  );
  await fs.writeFile(path.join(b.directory, "result.md"), "changed after upload");
  await assert.rejects(
    f
      .restart()
      .deliver(
        { ...context, version: 4 },
        "Ready for review",
        ["result.md"],
        post,
        true,
      ),
    /submit lost/,
  );
  const r = await f
    .restart()
    .deliver(
      { ...context, version: 5 },
      "Ready for review",
      ["result.md"],
      post,
      false,
    );
  assert.equal(r.id, "delivery-result");
  assert.equal(uploads, 1);
  assert.equal(submits, 1);
  await f
    .restart()
    .deliver(
      { ...context, version: 5 },
      "Ready for review",
      ["result.md"],
      post,
      false,
    );
  assert.equal(submits, 1);
});
test("account lease expiry blocks local receipts and all later task operations", async (t) => {
  const f = await fixture(t);
  await f.store.open(context);
  f.deny();
  await assert.rejects(f.store.status(context), /expired/);
  await assert.rejects(f.store.prompt(context, "hello", "request_123"), /expired/);
});

test("delivery includes referenced source artifacts and obeys the actual submission contract", async (t) => {
  const f = await fixture(t),
    b = await f.store.open(context),
    bytes = Buffer.from("synthetic source");
  await f.store.importSource(
    context,
    {
      kind: "artifact",
      id: "source_a",
      version: 1,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      filename: "a.txt",
    },
    bytes,
  );
  await fs.writeFile(path.join(b.directory, "result.md"), "result");
  await f.store.deliver(
    context,
    "Reviewed comparison",
    ["result.md"],
    async (url, body) => {
      if (url.endsWith("/artifacts")) return { id: "output_a" };
      const parsed = routes.submit.request.shape.body.parse(body);
      assert.deepEqual([...parsed.artifactRefs], ["output_a", "source_a"]);
      assert.equal(parsed.sources[0].locator, "source_a");
      return { id: "delivered_a" };
    },
    true,
  );
});

test("definite version conflict can be explicitly rebased without reupload; ambiguous results cannot", async (t) => {
  const f = await fixture(t),
    b = await f.store.open(context);
  await fs.writeFile(path.join(b.directory, "result.md"), "result");
  let uploads = 0,
    conflict = true;
  const keys = [];
  const post = async (url, body, key) => {
    if (url.endsWith("/artifacts")) {
      uploads++;
      return { id: "out" };
    }
    keys.push(key);
    if (conflict) throw Object.assign(Error("conflict"), { code: "VERSION_CONFLICT" });
    assert.equal(body.expectedVersion, 8);
    return { id: "done" };
  };
  await assert.rejects(
    f.store.deliver(context, "summary", ["result.md"], post, true),
    /conflict/,
  );
  assert.equal((await f.store.load(context)).delivery.versionConflict, true);
  conflict = false;
  await f.restart().rebaseDelivery({ ...context, version: 8 });
  await f
    .restart()
    .deliver({ ...context, version: 8 }, "summary", ["result.md"], post, true);
  assert.equal(uploads, 1);
  assert.notEqual(keys[0], keys[1]);
  await assert.rejects(f.store.rebaseDelivery({ ...context, version: 9 }), /核对/);
});

test("official turn reasons, pending approvals and hidden injected context are projected accurately", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acceptcat-status-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let exists = false,
    running = true;
  const events = [
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    {
      seq: 2,
      type: "user/message",
      data: {
        source: { kind: "runtime-context" },
        content: [{ type: "text", text: "hidden" }],
      },
    },
    { seq: 3, type: "approval/asked", data: { id: "approve_a" } },
    {
      seq: 4,
      type: "assistant/message",
      data: {
        message: {
          content: [
            { type: "thinking", thinking: "private" },
            { type: "text", text: "visible" },
          ],
        },
      },
    },
  ];
  const s = new DshTaskWorkspace(
    root,
    async (m, a) => {
      if (m === "session/projections")
        return exists ? { kind: "sequenced", asOfSeq: events.length } : null;
      if (m === "workspace/create") return { workspace: { workspaceId: "work" } };
      if (m === "session/create") {
        exists = true;
        return { sessionId: a.sessionId };
      }
      if (m === "session/events")
        return { records: events.map((event) => ({ event })), hasMore: false };
      if (m === "session/state")
        return { cursor: events.at(-1).seq, running, pendingInput: running ? ["approval"] : [], queue: [] };
      return {};
    },
    async () => {},
  );
  await s.open(context);
  let state = await s.status(context);
  assert.equal(state.needsApproval, true);
  assert.equal(
    state.events.some((e) => e.type === "user/message"),
    false,
  );
  assert.equal(state.events.at(-1).data.message.content.length, 1);
  events.push(
    { seq: 5, type: "approval/decided", data: { id: "approve_a" } },
    { seq: 6, type: "turn/end", data: { reason: { kind: "completed" } } },
  );
  running = false;
  state = await s.status(context);
  assert.equal(state.phase, "finished");
  assert.equal(state.needsApproval, false);
  events.at(-1).data.reason.kind = "aborted";
  assert.equal((await s.status(context)).phase, "interrupted");
  events.at(-1).data.reason.kind = "max-tokens";
  const limited = await s.status(context);
  assert.equal(limited.phase, "failed");
  assert.equal(limited.failureReason, "output_limit");
  events.at(-1).data.reason.kind = "error";
  assert.equal((await s.status(context)).failureReason, undefined);
});

const {packWorkContext}=module.exports;
const workInput=(fingerprint='policy_v1',extra=[])=>({fingerprint,entries:[{id:'platform',version:1,kind:'platform',title:'Platform',content:'Require evidence.'},...extra],omitted:[]});
test('a greeting does not load task archives, handoff, personal memories, or skill bodies',()=>{
 const packed=packWorkContext('你好',workInput('v1',[{id:'secret',version:1,kind:'memory',title:'Private',content:'PRIVATE_SENTINEL'},{id:'method',version:1,kind:'skill',title:'Method',content:'SKILL_SENTINEL'}]),{id:'task',version:1,kind:'task',title:'Task',content:'ARCHIVE_SENTINEL'});
 assert(!packed.content.includes('PRIVATE_SENTINEL'));assert(!packed.content.includes('SKILL_SENTINEL'));assert(!packed.content.includes('ARCHIVE_SENTINEL'));
 assert.equal(packed.receipt.greeting,true);assert(packed.receipt.bytes<1500);
});
test('confirmed handoff follows a new session, original history and output hashes survive restart',async t=>{
 const f=await fixture(t),b=await f.store.open(context);
 await fs.writeFile(path.join(b.directory,'result.md'),'Synthetic result');
 await f.store.prompt(context,'Compare papers','checkpoint_request_1',workInput());
 const h=await f.store.checkpoint(context,{conclusion:'Compared A',evidence:'result.md',next:'Compare B',blockers:''},0,'policy_v1');
 assert.equal(h.outputs[0].sha256,createHash('sha256').update('Synthetic result').digest('hex'));
 await f.store.newSession(context);const next=await f.store.load(context);assert.notEqual(next.sessionId,b.sessionId);assert.equal(next.sessionHistory[0].sessionId,b.sessionId);
 await f.restart().prompt(context,'Continue','checkpoint_request_2',workInput());
 const message=f.calls.filter(c=>c.method==='session/prompt').at(-1).args.content[0].text;
 assert(message.includes('Compared A'));assert(message.includes('Compare B'));assert(message.includes('result.md'));
 await assert.rejects(f.store.checkpoint(context,{conclusion:'stale',evidence:'',next:'stale',blockers:''},0,'policy_v1'),/已更新/);
});
test('changed rules or corrected memories rotate the host session and exclude stale handoff',async t=>{
 const f=await fixture(t);await f.store.open(context);await f.store.prompt(context,'Work','old_request_1',workInput());
 const old=(await f.store.load(context)).sessionId;
 await f.store.checkpoint(context,{conclusion:'OLD_VALUE',evidence:'',next:'old step',blockers:''},0,'policy_v1');
 await f.store.prompt(context,'Continue','new_request_1',workInput('policy_v2',[{id:'personal',version:2,kind:'memory',title:'Preference',content:'NEW_VALUE'}]));
 const state=await f.store.load(context),last=f.calls.filter(c=>c.method==='session/prompt').at(-1);
 assert.notEqual(last.args.sessionId,old);assert(last.args.content[0].text.includes('NEW_VALUE'));assert(!last.args.content[0].text.includes('OLD_VALUE'));assert(state.contextReceipt.omitted.some(s=>s.includes('交接')));
});
test('a valid near-limit handoff and task memories survive packing beyond the personal preference budget',async t=>{
 const f=await fixture(t);await f.store.open(context);
 const inputs=workInput('policy_v1',[{id:'task-memory',version:1,kind:'memory',title:'Task memory',content:'M'.repeat(2500)}]);
 await f.store.prompt(context,'Work','long_handoff_request_1',inputs);
 const conclusion='C'.repeat(3600);
 await f.store.checkpoint(context,{conclusion,evidence:'result.md',next:'Continue with the accepted inputs',blockers:''},0,'policy_v1');
 await f.store.newSession(context);
 await f.restart().prompt(context,'Continue','long_handoff_request_2',inputs);
 const message=f.calls.filter(c=>c.method==='session/prompt').at(-1).args.content[0].text;
 assert(message.includes(conclusion));assert(message.includes('M'.repeat(2500)));
 const receipt=(await f.store.load(context)).contextReceipt;
 assert(receipt.entries.some(e=>e.kind==='handoff'));assert(receipt.entries.some(e=>e.id==='task-memory'));
 assert(!receipt.omitted.includes('Task memory'));
});
test('ambiguous request freezes its context and blocks replay after memory revocation',async t=>{
 const f=await fixture(t);await f.store.open(context);f.lose();
 await assert.rejects(f.store.prompt(context,'Work','uncertain_request_1',workInput()),/response lost/);
 const pending=(await f.store.load(context)).pending;assert.equal(pending.userText,'Work');
 await assert.rejects(f.restart().prompt(context,'Work','uncertain_request_1',workInput('revoked')),/已变化/);
 await f.restart().prompt(context,'Work','uncertain_request_1',workInput());
 assert.equal(f.calls.filter(c=>c.method==='session/prompt').at(-1).args.content[0].text,pending.text);
});
test('rules overflow fails explicitly; optional context is omitted with a visible receipt',()=>{
 const large={id:'r',version:1,kind:'rule',title:'Rule',content:'x'.repeat(13000)};
 assert.throws(()=>packWorkContext('work',workInput('x',[large]),{id:'t',version:1,kind:'task',title:'T',content:'G'}),/预算/);
 const packed=packWorkContext('work',workInput('x',[{...large,kind:'skill',content:'x'.repeat(40000)}]),{id:'t',version:1,kind:'task',title:'T',content:'G'});
 assert(packed.receipt.omitted.includes('Rule'));assert(packed.receipt.bytes<1500);
});


test('Electron CommonJS bundle validates canonical work context without requiring ESM contracts', () => {
  const { WorkContext } = module.exports;
  const policy = {platform:{version:'1',content:'Synthetic rule'},scopes:[],records:[],privateMemoryAllowed:false};
  assert.equal(WorkContext.parse(policy).privateMemoryAllowed, false);
  assert.equal(WorkContext.safeParse({...policy,privateMemoryAllowed:'yes'}).success, false);
  assert.equal(WorkContext.safeParse({...policy,unexpected:'not admitted'}).success, false);
});

test('personal constraints remain mandatory while reusable methods are optional and absent from a greeting',()=>{
 const entries=[{id:'personal',version:2,kind:'rule',layer:'personal',title:'本人偏好',content:'PERSONAL_CONSTRAINT'}, {id:'method',version:1,kind:'link',layer:'lab',title:'组内方法',content:'OPTIONAL_METHOD'}];
 const task={id:'t',version:1,kind:'task',title:'Task',content:'Synthetic goal'};
 const greeting=packWorkContext('你好',workInput('personal-v2',entries),task);
 assert(greeting.content.includes('PERSONAL_CONSTRAINT'));assert(!greeting.content.includes('OPTIONAL_METHOD'));
 const work=packWorkContext('开始工作',workInput('personal-v2',entries),task);
 assert(work.receipt.entries.some(e=>e.id==='personal'&&e.layer==='personal'&&e.version===2));
 assert(work.receipt.entries.some(e=>e.id==='method'&&e.kind==='link'));
});

test('local files stay local, same-content shared material reuses the copy, and the prompt lists provenance not file contents', async t => {
  const f = await fixture(t), dir = path.join(f.root, 'chosen-work');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'existing.csv'), 'actual,local\n1,2');
  const b = await f.store.open(context, dir), local = path.join(f.root, 'input.txt');
  await fs.writeFile(local, 'LOCAL_CONTENT_NOT_A_MEMORY');
  await f.store.importLocal(context, [local, path.join(dir, 'existing.csv')]);
  const recorded = (await f.store.load(context)).localMaterials;
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1].localName, 'existing.csv');
  const bytes = Buffer.from('LOCAL_CONTENT_NOT_A_MEMORY');
  const source = await f.store.importSource(context, {kind:'library',id:'library-source',version:2,filename:'different-name.txt',sha256:createHash('sha256').update(bytes).digest('hex')}, bytes);
  assert.equal(source.localName, recorded[0].localName);
  assert.equal((await fs.readdir(b.directory)).length, 2);
  await f.store.prompt(context, 'Make a presentation using the materials', 'local_material_request', workInput());
  const prompt = f.calls.filter(c => c.method === 'session/prompt').at(-1).args.content[0].text;
  assert(prompt.includes('existing.csv')); assert(prompt.includes('library-source'));
  assert(!prompt.includes('LOCAL_CONTENT_NOT_A_MEMORY'));
  assert(!f.calls.some(c => c.method.includes('upload')));
  await fs.writeFile(path.join(b.directory, source.localName), 'edited');
  const second = await f.store.importSource(context, {kind:'library',id:'another-source',version:1,filename:'original.txt',sha256:recorded[0].sha256}, bytes);
  assert.notEqual(second.localName, source.localName);
  assert.equal(await fs.readFile(path.join(b.directory, source.localName), 'utf8'), 'edited');
});

const archiveSelection = (names, overrides = {}) => ({requestId:'archive_request_fixture_001', collectionId:'collection_synthetic', collectionName:'Synthetic shared files', scope:'lab_shared', expectedCollectionVersion:1, names, ...overrides});
test('archive lost responses replay original PPT bytes and keys after restart; changed drafts do not create duplicates', async t => {
  const f=await fixture(t), b=await f.store.open(context);
  await fs.writeFile(path.join(b.directory,'plan.pptx'),'synthetic ppt bytes');
  await fs.writeFile(path.join(b.directory,'data.xlsx'),'synthetic workbook');
  const selection=archiveSelection(['plan.pptx','data.xlsx']), accepted=new Map();
  let version=1, lose=true;
  const post=async(url,body,key)=>{
    routes.importResearchFile.request.parse({params:{id:selection.collectionId},query:{},body,headers:{'Idempotency-Key':key}});
    assert.equal(url,'/api/v1/research-library/collections/collection_synthetic/files');
    if(accepted.has(key)){ assert.equal(JSON.stringify(body),accepted.get(key).body); return accepted.get(key).result; }
    assert.equal(body.expectedCollectionVersion,version++);
    assert(!body.metadata.note.includes(b.directory));
    assert(body.mediaType.includes('openxmlformats'));
    const result={id:'saved-'+version,version:1,sha256:createHash('sha256').update(Buffer.from(body.contentBase64,'base64')).digest('hex'),extraction:'original_only'};
    accepted.set(key,{body:JSON.stringify(body),result});
    if(lose){lose=false;throw Error('lost response');}
    return result;
  };
  await assert.rejects(f.store.archive(context,selection,async()=>{},post),/lost response/);
  await fs.writeFile(path.join(b.directory,'plan.pptx'),'changed after first upload');
  await assert.rejects(f.restart().archive(context,{...selection,names:['data.xlsx']},async()=>{},post),/原归档/);
  const result=await f.restart().archive(context,selection,async()=>{},post);
  assert.equal(result.status,'archived');assert.equal(result.files.length,2);assert.equal(accepted.size,2);
  assert.equal(result.files[0].sha256,createHash('sha256').update('synthetic ppt bytes').digest('hex'));
  await f.restart().archive(context,selection,async()=>{},post);assert.equal(accepted.size,2);
});

test('archive checks current collection permission on replay and only rebases a definite version rejection', async t => {
  const f=await fixture(t),b=await f.store.open(context);
  await fs.writeFile(path.join(b.directory,'result.md'),'synthetic result');
  const s=archiveSelection(['result.md']);let reject=true,calls=0;const keys=[];
  const post=async(_url,body,key)=>{calls++;keys.push(key);if(reject)throw Object.assign(Error('conflict'),{code:'VERSION_CONFLICT'});assert.equal(body.expectedCollectionVersion,5);return{id:'saved',version:1,sha256:'a'.repeat(64),extraction:'text_extracted'};};
  await assert.rejects(f.store.archive(context,s,async()=>{},post),/conflict/);
  assert.equal((await f.store.load(context)).archive.versionConflict,true);
  await assert.rejects(f.restart().archive(context,s,async()=>{throw Error('revoked');},post),/revoked/);assert.equal(calls,1);
  reject=false;
  await f.restart().archive(context,{...s,expectedCollectionVersion:5},async()=>{},post,true);
  assert.equal(calls,2);assert.notEqual(keys[0],keys[1]);
  const next=archiveSelection(['result.md'],{requestId:'archive_request_fixture_002',expectedCollectionVersion:6});
  await assert.rejects(f.store.archive(context,next,async()=>{},post,true),/原归档/);
});

test('archive rejects traversal, links and oversize files before any upload, and does not turn local files into submitted tasks', async t => {
  const f=await fixture(t),b=await f.store.open(context);let uploads=0;
  const post=async()=>{uploads++;return{};};
  await assert.rejects(f.store.archive(context,archiveSelection(['../private.txt']),async()=>{},post),/路径/);
  const outside=path.join(f.root,'outside-archive');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'private.txt'),'private');
  await fs.symlink(outside,path.join(b.directory,'linked'),'junction');
  await assert.rejects(f.store.archive(context,archiveSelection(['linked/private.txt']),async()=>{},post),/链接/);
  const oversized=await fs.open(path.join(b.directory,'large.pptx'),'w');await oversized.truncate(512*1048576+1);await oversized.close();
  await assert.rejects(f.store.archive(context,archiveSelection(['large.pptx']),async()=>{},post),/512 MiB/);
  assert.equal(uploads,0);assert.equal((await f.store.load(context)).delivery,undefined);
  f.deny();await assert.rejects(f.store.archive(context,archiveSelection(['large.pptx']),async()=>{},post),/expired/);
});

test('large originals use bounded chunks and persisted snapshots across interruption and lost completion acknowledgement',async t=>{
  const f=await fixture(t),b=await f.store.open(context),original=Buffer.alloc(11*1048576+3,81);
  const file=path.join(b.directory,'large.pptx');await fs.writeFile(file,original);
  const selected=archiveSelection(['large.pptx']);const parts=new Map();let manifest,stop=true,lose=true,published,chunkCalls=0;
  const post=async(url,body,key)=>{
    if(url.endsWith('/uploads')){manifest??=structuredClone(body);assert.equal(JSON.stringify(body),JSON.stringify(manifest));return{chunkBytes:1048576,receivedParts:[...parts.keys()]};}
    if(url.endsWith('/parts')){
      const bytes=Buffer.from(body.contentBase64,'base64');assert(bytes.length<=1048576);chunkCalls++;
      parts.set(body.index,bytes);if(body.index===2&&stop){stop=false;throw Error('network interruption');}return{accepted:true};
    }
    assert(url.endsWith('/complete'));
    if(!published){const bytes=Buffer.concat([...parts.entries()].sort((a,b)=>a[0]-b[0]).map(e=>e[1]));assert.deepEqual(bytes,original);published={id:'large',version:1,sha256:createHash('sha256').update(bytes).digest('hex'),extraction:'original_only'};}
    if(lose){lose=false;throw Error('lost completion');}return published;
  };
  await assert.rejects(f.store.archive(context,selected,async()=>{},post),/network interruption/);
  await fs.writeFile(file,'changed source after snapshot');
  await assert.rejects(f.restart().archive(context,selected,async()=>{},post),/lost completion/);
  const calls=chunkCalls;const result=await f.restart().archive(context,selected,async()=>{},post);
  assert.equal(result.status,'archived');assert.equal(chunkCalls,calls);assert.equal(parts.size,12);
  assert.equal((await fs.readdir(f.store.root)).filter(n=>n.endsWith('.snapshot')).length,0);
});

test('local material copies and shared originals larger than 10 MiB remain file based',async t=>{
  const f=await fixture(t),b=await f.store.open(context),original=Buffer.alloc(51*1048576,29),input=path.join(f.root,'large-local.pptx');
  await fs.writeFile(input,original);await f.store.importLocal(context,[input]);
  const saved=await f.store.load(context);assert.equal(saved.localMaterials[0].size,original.length);
  const source={kind:'library',id:'large_shared',version:1,filename:'shared.pptx',sha256:createHash('sha256').update(original).digest('hex')};
  const selected=await f.store.importOriginal(context,source,input);assert.equal(selected.localName,saved.localMaterials[0].localName);
  assert.deepEqual(await fs.readFile(path.join(b.directory,selected.localName)),original);
});

test("picked Office outputs stage without DSH, archive task-readable versions, and retry the same delivery", async t => {
  const f = await fixture(t);
  const picked = path.join(f.root, "report.pptx");
  await fs.writeFile(picked, "synthetic office original");
  const names = await f.store.stageDelivery(context, [picked]);
  assert.equal(names.length, 1);
  assert.equal(f.calls.length, 0);
  const state = await f.store.status(context);
  assert.equal(state.binding.submissionOnly, true);
  assert.equal(state.files.length, 1);
  const posts = [];
  const archived = await f.store.archive(context, { requestId: "archive_synthetic_12345", collectionId: "collection_synthetic", collectionName: "Synthetic delivery", scope: "task_scoped", expectedCollectionVersion: 1, names }, async () => {}, async (url, body) => {
    posts.push({ url, body });
    return { id: "file_synthetic", version: 1, sha256: createHash("sha256").update("synthetic office original").digest("hex"), extraction: "original_only" };
  });
  assert.equal(archived.status, "archived");
  let lost = true;
  const deliver = async (url, body, key) => {
    posts.push({ url, body, key });
    if (lost) { lost = false; throw Error("response lost"); }
    return { id: "delivery_synthetic" };
  };
  await assert.rejects(f.store.deliver(context, "Synthetic report", names, deliver, true), /response lost/);
  await f.restart().deliver(context, "Synthetic report", names, deliver, true);
  const writes = posts.filter(item => item.url.includes("deliverables"));
  assert.equal(writes.length, 2);
  assert.equal(writes[0].key, writes[1].key);
  assert.deepEqual(writes[0].body, writes[1].body);
  assert.equal(writes[0].body.sources[0].locator, `research-library:file_synthetic:v1:${archived.files[0].sha256}`);
  assert.equal(posts.some(item => item.url === "/api/v1/artifacts"), false);
  await f.store.open(context);
  assert.equal((await f.store.load(context)).submissionOnly, undefined);
});

test("a file supplement retries the same immutable pending revision and cannot retarget a newer one", async t => {
  const f = await fixture(t);
  const file = path.join(f.root,"supplement.txt");
  await fs.writeFile(file,"selected supplemental bytes");
  const names = await f.store.stageDelivery(context,[file]);
  const requests=[];
  let lost=true;
  const post=async(url,body,key)=>{
    requests.push({url,body,key});
    if(url==="/api/v1/artifacts")return {id:"selected_file"};
    if(lost){lost=false;throw Error("response lost");}
    return {id:"revised_delivery"};
  };
  const replaces={id:"prior_delivery",version:2};
  const submit=(store,ref)=>store.deliver(context,"Supplemental findings",names,post,true,undefined,undefined,undefined,ref);
  await assert.rejects(submit(f.store,replaces),/response lost/);
  await assert.rejects(submit(f.restart(),{id:"a_different_pending_revision",version:1}),/尚未确认/);
  const receipt=await submit(f.restart(),replaces);
  assert.equal(receipt.id,"revised_delivery");
  assert.equal(requests.filter(request=>request.url==="/api/v1/artifacts").length,1);
  const writes=requests.filter(request=>request.url.endsWith("/deliverables"));
  assert.equal(writes[0].key,writes[1].key);
  assert.equal(JSON.stringify(writes[0].body),JSON.stringify(writes[1].body));
  const body=routes.submit.request.shape.body.parse(writes[1].body);
  assert.deepEqual(body.replaces,replaces);
  assert.deepEqual(body.artifactRefs,["selected_file"]);
});

test("personal text delivery prepares a local receipt without starting a session", async t => {
  const f = await fixture(t), personal = { ...context, kind: "personal", taskId: "personal_synthetic" };
  await f.store.prepareDelivery(personal);
  assert.equal(f.calls.length, 0);
  const posted = [];
  await f.store.deliver(personal, "Synthetic completed result", [], async (url, body) => { posted.push({url, body}); return {id:"result_synthetic"}; }, true);
  assert.equal(posted[0].url, "/api/v1/work/tasks/personal_synthetic/result");
  assert.equal(posted[0].body.text, "Synthetic completed result");
  assert.equal((await f.store.status(personal)).binding.delivery.status, "submitted");
});


test("personal picked files reuse verified originals and the exact persisted submission receipt", async t => {
  const f = await fixture(t), personal = { ...context, kind: "personal", taskId: "personal_file_synthetic" };
  const picked = path.join(f.root, "report.pptx"), bytes = Buffer.from("synthetic personal Office original");
  await fs.writeFile(picked, bytes);
  const names = await f.store.stageDelivery(personal, [picked]);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.store.deliver(personal, "Report", names, async () => { throw Error("must not post"); }, true), /先完成文件上传/);
  const hash = createHash("sha256").update(bytes).digest("hex");
  await f.store.archive(personal, { requestId: "personal_archive_12345", collectionId: "collection_personal", collectionName: "Personal delivery", scope: "task_scoped", expectedCollectionVersion: 1, names }, async () => {}, async () => ({ id: "file_personal", version: 1, sha256: hash, extraction: "original_only" }));
  const calls = []; let lost = true;
  const post = async (url, body, key) => { calls.push({ url, body, key }); if (lost) { lost = false; throw Error("response lost"); } return { id: "personal_receipt" }; };
  await assert.rejects(f.store.deliver(personal, "Report", names, post, true), /response lost/);
  await f.restart().deliver(personal, "Report", names, post, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "/api/v1/work/tasks/personal_file_synthetic/result");
  assert.equal(calls[0].key, calls[1].key);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body.sources)), [{ kind: "note", locator: `research-library:file_personal:v1:${hash}`, label: "report.pptx" }]);
});
test("free work copies only confirmed bytes and text with separate task provenance",async t=>{
 const f=await fixture(t);
 const b=await f.store.open(context),other={...context,taskId:"other_synthetic"};
 const second=await f.store.open(other);
 const chosen=path.join(f.root,"picked.md"),privateFile=path.join(f.root,"private.md");
 await fs.writeFile(chosen,"selected v1");
 await fs.writeFile(privateFile,"private material");
 const checksum=value=>createHash("sha256").update(value).digest("hex");
 const files=[{path:chosen,filename:"picked.md",sha256:checksum("selected v1")},
  {text:"selected text only",filename:"工作摘录.txt",sha256:checksum("selected text only")}];
 const receipt=await f.store.copyFromFreeWorkspace(context,files,"transfer_1",async()=>{});
 const another=await f.store.copyFromFreeWorkspace(other,files,"transfer_1",async()=>{});
 assert.equal(receipt.length,2);
 assert.equal(receipt[0].sha256,checksum("selected v1"));
 assert.equal(await fs.readFile(path.join(b.directory,receipt[1].name),"utf8"),"selected text only");
 await fs.writeFile(chosen,"free v2");
 await fs.writeFile(path.join(b.directory,receipt[0].name),"task v2");
 assert.equal(await fs.readFile(path.join(second.directory,another[0].name),"utf8"),"selected v1");
 assert.equal(await fs.readFile(chosen,"utf8"),"free v2");
 assert.equal(await fs.readFile(privateFile,"utf8"),"private material");
 assert.equal((await f.store.status(context)).files.length,2);
 assert.equal((await f.store.load(context)).delivery,undefined);
 await assert.rejects(f.store.copyFromFreeWorkspace(context,files,"transfer_2",async()=>{}),/预览后已变化/);
 assert.equal((await f.store.status(context)).files.length,2);
});
test("offline edits use the saved baseline and keep both versions, while a downloaded same-name file stays local until enabled",async t=>{
 const f=await fixture(t),b=await f.store.open(context);
 const checksum=value=>createHash("sha256").update(value).digest("hex");
 const make=(id,name,version,text,conflictOf=null)=>({id,name,version,sha256:checksum(text),
  byteLength:Buffer.byteLength(text),updatedAt:"2026-01-01T00:00:00.000Z",conflictOf});
 let head=make("draft","Report.md",1,"shared v1"),conflict,online=true;
 const source=new Map([[head.sha256,"shared v1"]]),requests=[];
 const transport={
  list:async()=>{if(!online)throw Error("offline");return {files:[head,...(conflict?[conflict]:[])],canWrite:true};},
  fetch:async file=>({file,contentBase64:Buffer.from(source.get(file.sha256)).toString("base64")}),
  push:async (name,base,body,key)=>{
   requests.push({name,base,key});
   const text=Buffer.from(body,"base64").toString();
   if(base?.version===head.version){
    head=make(head.id,name,head.version+1,text);source.set(head.sha256,text);
    return {file:head,head};
   }
   conflict=make("conflict","Report（冲突）.md",1,text,head.id);
   source.set(conflict.sha256,text);
   return {file:conflict,head};
  },
 };
 const pathFor=name=>path.join(b.directory,name);
 await fs.writeFile(pathFor("Report.md"),"shared v1");
 const read=await f.store.syncWorkingFiles(context,transport,async()=>{});
 assert.equal(read.files[0].uploadEnabled,undefined);
 await fs.writeFile(pathFor("Report.md"),"private unselected edit");
 await f.store.syncWorkingFiles(context,transport,async()=>{});
 assert.equal(requests.length,0);
 await f.store.syncWorkingFiles(context,transport,async()=>{},"Report.md");
 assert.equal(requests[0].base.version,1);
 assert.equal((await f.store.load(context)).synchronizedFiles[0].uploadEnabled,true);
 online=false;
 await fs.writeFile(pathFor("Report.md"),"offline local edit");
 await assert.rejects(f.store.syncWorkingFiles(context,transport,async()=>{}),/offline/);
 assert.equal(await fs.readFile(pathFor("Report.md"),"utf8"),"offline local edit");
 head=make(head.id,head.name,3,"remote edit");source.set(head.sha256,"remote edit");
 online=true;
 const result=await f.store.syncWorkingFiles(context,transport,async()=>{});
 assert.equal(requests[1].base.version,2);
 assert.equal(result.conflicts,1);
 assert.equal(await fs.readFile(pathFor("Report.md"),"utf8"),"remote edit");
 assert.equal(await fs.readFile(pathFor("Report（冲突）.md"),"utf8"),"offline local edit");
 const localInput=path.join(f.root,"input.txt");
 await fs.writeFile(localInput,"original data");
 await f.store.importLocal(context,[localInput]);
 const [input]=(await f.store.load(context)).localMaterials;
 await assert.rejects(f.store.syncWorkingFiles(context,transport,async()=>{},input.localName.toUpperCase()),/固定来源/);
 await assert.rejects(f.store.syncWorkingFiles(context,transport,async()=>{},"execution-synthetic/result.md"),/授权执行/);
 assert.equal(requests.length,2);
});
