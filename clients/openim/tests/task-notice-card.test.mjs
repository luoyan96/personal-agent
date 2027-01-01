import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

import { TaskStatus, PersonalWorkStatus, WorkExecutionPhase, TeamWorkItem } from "@research-agent-platform/contracts";
import { taskStateLabels, teamTaskLabel, teamWorkLabel, workspaceStatusLabel, deviceExecutionLabels } from "../src/research/workspace-labels.ts";

async function load(file, imports = {}) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText,
    {
      module,
      exports: module.exports,
      require: (name) => {
        if (name in imports) return imports[name];
        throw Error("Unexpected import: " + name);
      },
    },
    { filename: file },
  );
  return module.exports;
}

const { isTaskNotice, splitTaskResources, taskStatusLabel, legacyTaskInvitation, invitationTitle, serviceNoticePreview } =
  await load("../src/research/task-notice.ts", { "./workspace-labels": await load("../src/research/workspace-labels.ts") });

const task = (id, version = 1) => ({ kind: "task", ref: { id, version } });
const artifact = (id) => ({ kind: "artifact", ref: { id, version: 1 } });

test("a historical text-only invitation shows the original and opens even a cancelled task only after selection", async () => {
  const calls = [], navigation = [], values = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const { LegacyTaskInviteCard } = await load("../src/research/ResearchTaskCard.tsx", {
    react: { useEffect() {}, useState(initial) {
      const index = cursor++;
      if (!(index in values)) values[index] = initial;
      return [values[index], next => { values[index] = next; }];
    } },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-router-dom": { useNavigate: () => path => navigation.push(path) },
    antd: { Button: "Button" },
    "./api": { researchApi: async (name, input) => {
      calls.push({ name, query: input.query });
      return { data: [{ taskId: "historical", title: "复核图表", source: "research_task", status: "cancelled",
        owner: { displayName: "合成负责人" }, updatedAt: "2026-12-01T00:00:00Z" }], nextCursor: null };
    } },
    "./AssistantProgressSettings": { useProjectInsights: () => true },
    "./usePersonalOperation": { usePersonalOperation: () => ({ capture: () => ({ isCurrent: () => true }) }) },
    "./task-notice": { legacyTaskInvitation, invitationTitle, taskStatusLabel },
    "./store": {},
    "./useResearchRead": {},
    "./task-invitation-decision": {},
    "./NativeWorkbenchTaskButton": { NativeWorkbenchTaskButton: "NativeWorkbenchTaskButton" },
    "./SafeMessageMarkdown": { default: "SafeMessageMarkdown" },
    "./workbench-links": { workbenchTaskPath: (id, kind) => `/${kind}/${id}` },
  });
  const text = "合成负责人邀请你承接任务「复核图表」。请在任务待办中查看详情并决定是否接受。";
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === "object"
    ? [node, ...flatten(node.props?.children)] : [];
  const render = () => { cursor = 0; return flatten(LegacyTaskInviteCard({ text })); };
  assert.ok(render().some(node => node.props?.children === text));
  render().find(node => node.type === "Button" && node.props.children === "查找历史任务").props.onClick();
  await new Promise(setImmediate);
  assert.equal(calls[0].query.taskHome, "v1");
  assert.deepEqual(navigation, []);
  render().find(node => node.type === "Button" && node.props.children !== "查找历史任务").props.onClick();
  assert.deepEqual(navigation, ["/research/historical"]);
});

test("only a service notice that carries one task reference becomes a card", () => {
  assert.equal(
    isTaskNotice({ origin: "service", turnId: null, resources: [task("task_a")] }),
    true,
  );
  // A model reply may quote a task but stays a normal message.
  assert.equal(
    isTaskNotice({ origin: "model", turnId: null, resources: [task("task_a")] }),
    false,
  );
  // A group-creation or decision receipt can carry several resources; the
  // sentence is the message there, not an invitation.
  assert.equal(
    isTaskNotice({
      origin: "service",
      turnId: null,
      resources: [task("task_a"), artifact("artifact_a")],
    }),
    false,
  );
  assert.equal(
    isTaskNotice({ origin: "service", turnId: null, resources: [artifact("a")] }),
    false,
  );
  // A service receipt that answers a turn is a reply, not an invitation.
  assert.equal(
    isTaskNotice({ origin: "service", turnId: "turn_a", resources: [task("t")] }),
    false,
  );
  assert.equal(isTaskNotice(undefined), false);
  assert.equal(isTaskNotice({ origin: "service", turnId: null, resources: [] }), false);
});

test("the original notice binds its task and invitation, including after loss of task access", () => {
  const fact = { origin: "service", turnId: null, text: "甲邀请你协作处理任务「复核图例」。" };
  const invitation = { kind: "assignment", ref: { id: "offer-b", version: 1 } };
  assert.equal(isTaskNotice({ ...fact, resources: [task("task-a"), invitation] }), true);
  assert.equal(isTaskNotice({ ...fact, resources: [invitation] }), true);
  assert.equal(isTaskNotice({ ...fact, origin: "human", resources: [task("task-a"), invitation] }), false);
  assert.equal(isTaskNotice({ ...fact, text: "已建立课题组任务", resources: [task("task-a"), invitation] }), false);
});

test("invitation actions require the actor's still-pending offer and use the versions on the current projection", async () => {
  const requests = [];
  const { readOwnInvitation, decideTaskInvitation } = await load("../src/research/task-invitation-decision.ts", {
    "./api": { researchApi: async (name, args) => { requests.push(JSON.stringify({ name, ...args })); } },
  });
  const offer = { id: "offer-b", version: 1, status: "pending", memberId: "member-b" };
  const notice = { taskVersion: 2, offer: { id: offer.id, version: offer.version } };
  const detail = { task: { version: 3, status: "in_progress" }, assignments: [offer] };
  assert.equal(readOwnInvitation(detail, "member-a", notice), undefined);
  assert.equal(readOwnInvitation(detail, "member-b", { taskVersion: 2 }), undefined);
  assert.equal(readOwnInvitation({ ...detail, assignments: [{ ...offer, id: "new-invite" }] }, "member-b", notice), undefined);
  assert.equal(readOwnInvitation({ ...detail, assignments: [{ ...offer, version: 2 }] }, "member-b", notice), undefined);
  assert.equal(readOwnInvitation({ ...detail, assignments: [{ ...offer, status: "accepted" }] }, "member-b", notice), undefined);
  const current = readOwnInvitation(detail, "member-b", notice);
  await decideTaskInvitation(current, "declined");
  assert.deepEqual(JSON.parse(requests[0]), {
    name: "invitationDecision", params: { id: "offer-b" },
    body: { expectedVersion: 1, expectedTaskVersion: 3, decision: "declined", comment: null },
  });
  const summary = { version: 3, visibleStatus: "in_progress", allowedActions: ["decide"], pendingInvitation: { ...offer, scope: "检查图例" } };
  assert.equal(readOwnInvitation(summary, "member-b", notice).scope, "检查图例");
});

test("the original card submits a decision once and refreshes a stale invitation", async () => {
  const events = [];
  const title = "复核图例", offer = { id: "offer-b", version: 1, scope: title };
  let taskDetail = { title, version: 2, visibleStatus: "awaiting_acceptance", allowedActions: ["decide"], pendingInvitation: offer };
  let resolveDecision;
  const researchApi = async (name, input) => {
    if (name === "task") return { data: taskDetail };
    assert.equal(name, "invitationDecision");
    events.push(input.body.decision);
    return new Promise(resolve => { resolveDecision = resolve; });
  };
  const decisions = await load("../src/research/task-invitation-decision.ts", { "./api": { researchApi } });
  const values = [], jsx = (type, props) => ({ type, props });
  let index, facts, read;
  const { ResearchTaskCard } = await load("../src/research/ResearchTaskCard.tsx", {
    react: {
      useEffect() {},
      useRef() { return values[index++] ??= {}; },
      useState() {
        const slot = index++;
        return [values[slot], value => { values[slot] = value; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-router-dom": { useNavigate: () => () => {} },
    antd: { Button: "Button" },
    "./api": { researchApi },
    "./store": { useResearchStore: select => select({ actor: { member: { id: "member-b" } } }) },
    "./task-notice": { invitationTitle, taskStatusLabel },
    "./task-invitation-decision": decisions,
    "./useResearchRead": { useResearchRead(reader, identity, enabled, options) {
      assert.equal(enabled, true);
      read = async () => { facts = await reader(new AbortController().signal); };
      assert.equal(typeof options.poll, "function");
      return { data: facts, refresh: read, invalidate() { facts = undefined; } };
    } },
    "./AssistantProgressSettings": { useProjectInsights: () => true },
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "session-a", capture: () => ({ isCurrent: () => true }) }) },
    "./NativeWorkbenchTaskButton": { NativeWorkbenchTaskButton: "NativeWorkbenchTaskButton" },
    "./SafeMessageMarkdown": { default: "SafeMessageMarkdown" },
    "./workbench-links": { workbenchTaskPath: () => "/task" },
  });
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === "object"
    ? [node, ...flatten(node.props?.children)] : [];
  const shell = ResearchTaskCard({ resource: task("task-a", 2), invitationOffer: offer, text: `甲邀请你承接任务「${title}」。` });
  const body = flatten(shell).find(node => typeof node.type === "function");
  const render = () => { index = 0; return flatten(body.type(body.props)); };
  render();
  await read();
  const buttons = render();
  const button = name => buttons.find(node => node.type === "Button" && node.props.children === name);
  button("接受任务").props.onClick();
  button("拒绝邀请").props.onClick();
  assert.deepEqual(events, ["accepted"]);
  taskDetail = { task: { title, version: 3, status: "ready" }, assignments: [{ ...offer, version: 2, memberId: "member-b", status: "accepted" }] };
  resolveDecision({ data: taskDetail.assignments[0] });
  await new Promise(setImmediate);
  const refreshed = render();
  assert.ok(refreshed.some(node => node.props.children === "已接受邀请"));
  assert.ok(!refreshed.some(node => node.props.children === "接受任务" || node.props.children === "拒绝邀请"));
});

test("task references leave the material list and keep their order", () => {
  const { tasks, others } = splitTaskResources([
    artifact("artifact_a"),
    task("task_a"),
    task("task_b"),
  ]);
  assert.deepEqual(
    tasks.map((resource) => resource.ref.id),
    ["task_a", "task_b"],
  );
  assert.deepEqual(
    others.map((resource) => resource.ref.id),
    ["artifact_a"],
  );
});

test("status labels are reader-facing and never leak raw enums", () => {
  assert.equal(taskStatusLabel("awaiting_acceptance"), "待承接");
  assert.equal(taskStatusLabel("ready"), "准备开始");
  assert.equal(taskStatusLabel("in_progress"), "进行中");
  assert.equal(taskStatusLabel("completed"), "已完成");
  assert.equal(taskStatusLabel("some_new_state"), "");
  assert.equal(taskStatusLabel(undefined), "");
});

test("an older text-only invitation is still recognised as one", () => {
  assert.equal(
    legacyTaskInvitation("吴繁理邀请你承接任务「汇总可评审方案」。请在任务待办中查看详情并决定是否接受。"),
    "汇总可评审方案",
  );
  // Nothing else becomes an invitation card.
  assert.equal(legacyTaskInvitation("吴繁理需要你帮忙：核对实验条件。"), undefined);
  assert.equal(legacyTaskInvitation(""), undefined);
  assert.equal(legacyTaskInvitation(null), undefined);
});

test("folded notices distinguish requests that share the same sender header", () => {
  assert.equal(serviceNoticePreview("合成成员需要你帮忙：\n\n核对实验条件。"), "核对实验条件。");
  assert.equal(serviceNoticePreview("合成成员需要你帮忙：\r\n整理评审问题。"), "整理评审问题。");
  assert.equal(serviceNoticePreview("协作更新：\n任务「实验条件核对」有了新的说明。"), "实验条件核对");
  assert.equal(serviceNoticePreview("同步已取消。\n详细原因保留在正文。"), "同步已取消。");
  assert.equal(serviceNoticePreview("合成成员需要你帮忙："), "合成成员需要你帮忙：");
  assert.equal(serviceNoticePreview("  \n  "), "系统通知");
});

test("the message renderer shows the card instead of a duplicated sentence", async () => {
  const source = await readFile(
    new URL("../src/research/ResearchMessageRender.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /isTaskNotice\(read\.data\?\.fact\)/);
  assert.match(source, /<ResearchTaskCard[\s\S]*?text=\{read\.data\.fact\.text \|\| undefined\}/);
  assert.match(source, /<LegacyTaskInviteCard text=\{read\.data\.fact\.text\}/);
  assert.match(source, /splitTaskResources\(/);
  assert.match(source, /otherResources\.map/);
});
test("the reported task and device status vocabularies have reader labels", () => {
  for (const status of TaskStatus.options) {
    assert.ok(taskStateLabels[status], status);
    assert.ok(workspaceStatusLabel[status], status);
    assert.ok(teamTaskLabel(status, false), status);
    assert.notEqual(teamWorkLabel(status), status);
    assert.ok(taskStatusLabel(status), status);
  }
  for (const status of PersonalWorkStatus.options) {
    assert.ok(workspaceStatusLabel[status], status);
    assert.ok(taskStatusLabel(status), status);
  }
  for (const phase of WorkExecutionPhase.options) {
    assert.equal(teamWorkLabel(phase), deviceExecutionLabels[phase]);
    assert.notEqual(teamWorkLabel(phase), phase);
  }
  assert.equal(teamTaskLabel("ready", true), "待认领");
  assert.equal(teamTaskLabel("in_review", false), "待验收");
  assert.equal(taskStatusLabel("in_review"), taskStatusLabel("awaiting_review"));
  assert.equal(taskStatusLabel("changes_requested"), "待修改");
  assert.equal(workspaceStatusLabel.running, "正在处理");
  assert.equal(deviceExecutionLabels.running, "本机正在执行");
  assert.equal(deviceExecutionLabels.finished, "本轮结束，待提交成果");
  assert.equal(TeamWorkItem.shape.status.safeParse("future_state").success, true);
  assert.equal(teamWorkLabel("future_state"), "future_state");
});
