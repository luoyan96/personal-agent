import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import * as workspaceLabels from "../src/research/workspace-labels.ts";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("the task page leads with goal and acceptance, not a next-step banner", async () => {
  const page = await read("../src/research/TaskWorkPage.tsx");
  assert.doesNotMatch(page, /task-work-next/);
  assert.match(page, /team-task-current-next/);
  assert.match(page, /TaskBrief/);
  const sections = await read("../src/research/TaskWorkSections.tsx");
  assert.match(sections, /逐条对照，全部满足才算完成/);
  assert.match(sections, /checklist/);
  // Only a real blocker keeps an action row, and it is not called a next step.
  assert.match(page, /className="task-work-start"/);
  assert.match(page, /开始任务/);
});

test("task delivery has one area and keeps server review history beside the files", async () => {
  const page = await read("../src/research/TaskWorkPage.tsx");
  const panel = await read("../src/research/TaskDeliveryPanel.tsx");
  assert.equal((page.match(/<TaskDeliveryPanel/g) || []).length, 1);
  assert.doesNotMatch(page, /title="成果与提交"|提交这些文件/);
  assert.match(page, /aria-label="交付成果"/);
  assert.match(page, /binding\.sources \|\| \[\]\)\.map/);
  assert.match(page, /binding\.localMaterials \|\| \[\]\)\.map/);
  assert.match(page, /latestAccepted/);
  assert.match(page, /personalResult\.summary/);
  const personal = await read("../src/research/PersonalWorkDetail.tsx");
  assert.match(personal, /task.result && !task.summaryOnly && !embedded/);
  assert.match(personal, /!embedded \|\| !window.electronAPI/);
  assert.match(page, /TaskDeliveryDownload/);
  assert.match(page, /delivery\.review\.comment/);
  assert.match(page, /taskRebase/);
  assert.match(panel, /setSelection\(names\)/);
  assert.doesNotMatch(panel, /if \(direct\) await submit/);
  assert.match(panel, /确认提交/);
  assert.match(page, /取用共享资料（可选）/);
  assert.match(page, /归档到资料（可选）/);
});

test("the schedule section no longer repeats acceptance and shows labelled dates", async () => {
  const page = await read("../src/research/TaskWorkPage.tsx");
  assert.match(page, /title="安排"/);
  assert.doesNotMatch(page, /title="安排与验收"/);
  const panel = await read("../src/research/ResearchTaskPanel.tsx");
  // A labelled schedule replaces the unlabelled line.
  assert.match(panel, /research-task-schedule/);
  assert.match(panel, /label: "建议"/);
  assert.match(panel, /label: "承诺"/);
  assert.match(panel, /label: "截止"/);
  // Uploading and submitting happen once, in 成果与提交, not twice.
  assert.match(panel, /allowed\("upload"\) && !embedded/);
  assert.match(panel, /allowed\("submit"\) && !embedded/);
});

test("rules are summarised instead of asking for more input", async () => {
  const panel = await read("../src/research/TaskKnowledgePanel.tsx");
  assert.match(panel, /当前可用：平台规则/);
  assert.match(panel, /上轮实际带入/);
  assert.match(panel, /看具体规则/);
  // No more search box, no add/edit editor, no rule history in this panel.
  assert.doesNotMatch(panel, /搜索规则、记忆/);
  assert.doesNotMatch(panel, /新增规则或记忆/);
  assert.doesNotMatch(panel, /aria-label="规则标题"/);
  assert.doesNotMatch(panel, /管理我的记忆/);
});

async function loadTaskWorkDependencies(ts, vm, dependencies) {
  dependencies["./SafeMessageMarkdown"] = { default: "Markdown" };
  dependencies["./useWorkspaceAvailability"] = { useWorkspaceAvailability: () => ({supports: () => true}) };
  dependencies["./TaskDeliveryDownload"] = { TaskDeliveryDownload: "TaskDeliveryDownload" };
  dependencies["./AssistantProgressSettings"] = { AssistantProgressScope: "AssistantProgressScope" };
  dependencies["./TaskExploration"] = { TaskExploration: "TaskExploration" };
  dependencies["@ant-design/icons"] = new Proxy({}, { get: (_, key) => String(key) });
  dependencies["./workbench-links"] = {
    nativeWorkbenchTaskPath: (id, kind) => `/dsh?task=${id}&taskKind=${kind}`,
    nativeWorkbenchDeliveryPath: (id, messageId) => `/dsh?task=${id}&taskKind=personal&deliveryMessage=${messageId}`,
  };
  for (const [name, file] of [
    ["./task-work-state", "task-work-state.ts"],
    ["./TaskWorkSections", "TaskWorkSections.tsx"],
    ["./TeamTaskVersionComparison", "TeamTaskVersionComparison.tsx"],
    ["./task-workbench-route", "task-workbench-route.ts"],
    ["./task-status-read", "task-status-read.ts"],
    ["./workbench-job-status", "workbench-job-status.ts"],
    ["./DeliverySummary", "DeliverySummary.tsx"],
    ["./PersonalTodoDetails", "PersonalTodoDetails.tsx"],
    ["./delivery-references", "delivery-references.ts"],
    ["./DeliveryReferences", "DeliveryReferences.tsx"],
    ["./PersonalTaskDelivery", "PersonalTaskDelivery.tsx"],
  ]) {
    const module = { exports: {} };
    const source = await read("../src/research/" + file);
    vm.runInNewContext(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText, { module, exports: module.exports, Error, URLSearchParams, require: name => dependencies[name] });
    dependencies[name] = module.exports;
  }
}

// Execute the actual work page against returned service snapshots. Transport and
// the React host are controlled; no account data or desktop IPC is touched.
async function workPageHost({ kind = "research", status = "completed", completionMode, deliveries = [], result, localState, allowedActions = [], bridge, materialsOpen = false, cancellation, conversationId, sourceConversationId, onOpenConversation, todo = false, todoSourceDetails, dueDate, notes, progressEntries, canRecordProgress, workbenchJob, onNavigate, search = "", summaryOnly = false } = {}) {
  const ts = (await import("typescript")).default;
  const vm = await import("node:vm");
  const source = await read("../src/research/TaskWorkPage.tsx");
  const task = { id: "synthetic_task", title: "Synthetic report", goal: "Compare the evidence", acceptanceCriteria: "Show source limitations", version: 3, status, allowedActions, ...(summaryOnly ? { summaryOnly } : {}), ...(kind === "research" ? {schedule: {}, leadId: "lead", reviewerId: "reviewer", completionMode } : {}), ...(kind === "personal" ? {
    owner: { contactId: "synthetic_owner", displayName: "Synthetic owner", kind: "human", status: "accepted" },
    result, conversationId, sourceConversationId, workbenchJob,
  } : {}), ...(todo ? { personalTodo: true, fileDeliverySupported: false, sourceMessageId: "synthetic_source", conversationId: null, dueDate, notes } : {}) };
  const jsx = (type, props) => typeof type === "function" ? type(props) : { type, props };
  let hook = 0;
  const state = [];
  const dependencies = {
    react: { useState(value) {
      const index = hook++;
      if (!(index in state)) state[index] = index === 1 ? localState : value;
      return [state[index], (next) => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
    }, useRef: value => ({ current: value }), useEffect() {} },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "react-router-dom": { useNavigate: () => onNavigate ?? (() => {}), useLocation: () => ({ key: "work-page" }), useSearchParams: () => [new URLSearchParams(search)], Link: "Link" },
    "./workspace-api": { useWorkspaceConversation: () => async (id, isCurrent, kind) => { if (isCurrent()) onOpenConversation?.(id, kind); } },
    antd: { Alert: "Alert", App: { useApp: () => ({ modal: { confirm: cancellation?.confirm } }) }, Button: "Button", Checkbox: "Checkbox", Input: { TextArea: "TextArea" }, Select: "Select" },
    "./task-delivery-command": { stagedDeliveryNames: () => undefined, deliveryFilename: name => name.split(/[\\/]/).at(-1), deliveryDisplaySummary: summary => summary.replace(/delivery-[a-f0-9]{64}[\\/]/g, "") },
    "./api": { researchApi: async (route, request) => {
      if (!cancellation?.write) throw Error("render must not write");
      await cancellation.write(route, request, task);
      if (route === "updatePersonalTodo") {
        const {title, dueDate, notes} = request.body;
        Object.assign(task, {title, dueDate, notes, version: task.version + 1});
      } else {
        task.status = route === "completePersonalTodo" ? "completed" : route === "reopenPersonalTodo" ? "ready" : "cancelled";
        task.allowedActions = [];
      }
    } },
    "./useResearchRead": { useResearchRead: (_read, key, enabled) => ({ data: key.startsWith("work-page:") ? { task, artifacts: [], deliverables: deliveries, teamTask: kind === "research" ? task : undefined, progressEntries, canRecordProgress } : key.startsWith("todo-source:") && enabled && todoSourceDetails ? { data: todoSourceDetails } : undefined, refresh: async () => cancellation?.refresh?.(), invalidate: () => cancellation?.invalidate?.() }) },
    "./task-planning": { planDate: () => undefined },
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "synthetic", capture: () => ({ isCurrent: () => cancellation?.isCurrent?.() ?? true }) }) },
    "./task-dsh-events": { taskEventRows: () => [] },
    "./workspace-labels": workspaceLabels,
  };
  await loadTaskWorkDependencies(ts, vm, dependencies);
  const module = { exports: {} };
  const context = { module, exports: module.exports, Error, window: { electronAPI: { localDsh: bridge } }, require: name => dependencies[name] || new Proxy({}, { get: (_, key) => String(key) }) };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, context);
  return () => {
    hook = 0;
    return module.exports.TaskWorkPage({ taskId: task.id, kind, materialsOpen, onChanged: async () => cancellation?.onChanged?.(), children: () => "Arrangement controls" });
  };
}
async function renderWorkPage(options) {
  return (await workPageHost(options))();
}
function renderText(node) {
  if (Array.isArray(node)) return node.map(renderText).join(" ");
  if (node && typeof node === "object") return [node.props?.text || "", renderText(node.props?.children)].join(" ");
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

test("a personal to-do uses the task page completion action and bypasses delivery", async () => {
  const requests = [];
  const render = await workPageHost({
    kind: "personal", status: "ready", todo: true, allowedActions: ["complete", "cancel"],
    sourceConversationId: "synthetic_personal_chat",
    cancellation: { write: async (route, request) => requests.push([route, JSON.parse(JSON.stringify(request))]) },
  });
  const before = render();
  assert.equal(before.props["aria-label"], "个人待办");
  const chain = nodes(before).find(node => node.type === "TaskExecutionRecords");
  assert.equal(chain.props.scope, "personal");
  assert.equal(chain.props.showChain, true);
  assert.doesNotMatch(renderText(before), /交付成果|验收标准|在工作台继续/);
  const complete = (tree) => nodes(tree).find(node => node.type === "Button" && node.props.children === "标为完成");
  complete(before).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [["completePersonalTodo", { params: { id: "synthetic_task" }, body: { expectedVersion: 3 } }]]);
  const after = render();
  assert.match(renderText(after), /已完成/);
  assert.equal(complete(after), undefined);
  const legacy = await renderWorkPage({ kind: "personal", status: "ready", todo: true, allowedActions: ["cancel"] });
  assert.equal(complete(legacy), undefined);
});

test("a personal to-do puts secondary controls in one closed disclosure and keeps delivery, source and completion visible", async () => {
  const task = { kind: "personal", status: "ready", todo: true, allowedActions: ["complete"],
    sourceConversationId: "synthetic_personal_chat", notes: "Supplementary notes",
    result: { messageId: "synthetic_delivery", summary: "Existing result" } };
  const details = tree => nodes(tree).find(node => node.type === "details" &&
    nodes(node).some(child => child.type === "summary" && child.props.children === "待办详情"));
  const tree = await renderWorkPage(task);
  const supplementary = details(tree);
  assert.equal(supplementary.props.open, false);
  const extra = nodes(supplementary);
  for (const kind of ["TaskExecutionRecords", "AssistantProgressScope", "TaskExploration"]) {
    assert.equal(extra.filter(node => node.type === kind).length, 1);
    assert.equal(nodes(tree).filter(node => node.type === kind).length, 1);
  }
  assert.match(renderText(supplementary), /Supplementary notes/);
  assert.doesNotMatch(renderText(supplementary), /Existing result|返回个人助理|标为完成|待开始/);
  assert.match(renderText(tree), /Existing result.*返回个人助理.*标为完成/);
  const deepLink = await renderWorkPage({ ...task, search: "?task=synthetic_task&chain=1" });
  assert.equal(details(deepLink).props.open, true);
  const summary = await renderWorkPage({ ...task, summaryOnly: true, allowedActions: [] });
  assert.doesNotMatch(renderText(summary), /Existing result|返回个人助理|助理通知设置/);
});

test("actual team and personal work task pages expose one task-scoped execution record section", async () => {
  for (const [kind, scope] of [["research", "lab"], ["personal", "personal"]]) {
    const tree = await renderWorkPage({ kind, status: "ready" });
    const record = nodes(tree).filter(node => node.type === "TaskExecutionRecords");
    assert.equal(record.length, 1);
    assert.equal(record[0].props.scope, scope);
    assert.equal(record[0].props.taskId, "synthetic_task");
    assert.equal(record[0].props.teamHistory, kind === "research");
    assert.equal(record[0].props.showChain, kind === "personal");
  }
});

test("team detail orders its action, responsibility, dependency, work document, delivery and history regions", async () => {
  const tree = nodes(await renderWorkPage({ status: "in_progress", allowedActions: ["submit"] }));
  const index = (match) => tree.findIndex(match);
  const sections = [
    index(node => node.props?.["aria-label"] === "当前动作"),
    index(node => node.props?.["aria-label"] === "责任分工"),
    index(node => node.type === "TeamTaskDependencies"),
    index(node => node.props?.["aria-label"] === "工作文档"),
    index(node => node.props?.["aria-label"] === "交付成果"),
    index(node => node.type === "TaskExecutionRecords"),
  ];
  assert.ok(sections.every((position, at) => position > (sections[at - 1] ?? -1)));
  const notifications = tree.find(node => node.type === "details" && nodes(node).some(child => child.type === "AssistantProgressScope"));
  assert.equal(notifications.props.open, undefined);
  assert.equal(nodes(notifications).find(node => node.type === "AssistantProgressScope").props.kind, "task");
  assert.ok(tree.find(node => node.type === "TeamTaskAdjustments"));
  assert.equal(tree.some(node => node.type === "TaskResultReview"), false);
});

test("direct team work displays completion without asking for delivery or review", async () => {
  const ready = await renderWorkPage({ status: "ready", completionMode: "direct", allowedActions: ["complete"] });
  assert.ok(nodes(ready).some(node => node.type === "Button" && node.props.children === "完成任务"));
  const completed = await renderWorkPage({ status: "completed", completionMode: "direct" });
  assert.match(renderText(completed), /已完成/);
  assert.doesNotMatch(renderText(completed), /已验收|验收标准|验收记录待核对|暂无可查看的交付记录/);
  assert.equal(nodes(completed).some(node => node.props?.["aria-label"] === "交付成果"), false);
});

test("returned work keeps direct resubmission available without a misleading start action", async () => {
  const tree = await renderWorkPage({ status: "changes_requested", deliveries: [delivery(1, "changes_requested")], allowedActions: ["start", "submit"] });
  assert.equal(nodes(tree).some(node => node.props?.className === "task-work-start"), false);
  const panels = nodes(tree).filter(node => node.type === "TaskDeliveryPanel");
  assert.equal(panels.length, 1);
  assert.equal(panels[0].props.canSubmit, true);
  assert.equal(panels[0].props.filesSupported, false);
  assert.equal(panels[0].props.summary, "");
  assert.equal(nodes(tree).some(node => node.type === "NativeWorkbenchTaskButton"), false);
  const next = nodes(tree).find(node => node.props?.className === "team-task-current-next");
  assert.match(renderText(next), /按 v1 退回意见修改/);
  const ready = await renderWorkPage({ status: "ready", allowedActions: ["start"] });
  assert.match(renderText(ready), /开始任务/);
  const accepted = await renderWorkPage({ status: "completed", deliveries: [delivery(2, "accepted")] });
  assert.equal(nodes(accepted).some(node => node.props?.className === "team-task-current-next"), false);
  const reviewer = await renderWorkPage({ status: "in_review", deliveries: [{ ...delivery(2), review: null }], allowedActions: ["review"], progressEntries: [
    { id: "first", version: 1, authorName: "First author", text: "Older note", createdAt: "2026-12-18T10:00:00Z" },
    { id: "latest", version: 1, authorName: "Latest author", text: "Latest note", createdAt: "2026-12-19T10:00:00Z" },
  ] });
  const current = nodes(reviewer).find(node => node.props?.["aria-label"] === "当前动作");
  assert.match(renderText(current), /Latest author.*Latest note/);
  assert.doesNotMatch(renderText(current), /Older note/);
  assert.match(renderText(current), /核对.*v2.*验收决定/);
});

test("revised or deleted progress rebinds the open team history and existing write grants", async () => {
  const progressEntries = [{ id: "progress_1", version: 1, canEdit: true }];
  const host = await workPageHost({ status: "in_progress", progressEntries, canRecordProgress: true });
  const find = (tree, type) => nodes(tree).find(node => node.type === type);
  const initial = host();
  const timeline = find(initial, "TaskProgressTimeline");
  assert.equal(timeline.props.compact, true);
  assert.equal(typeof timeline.props.onCreate, "function");
  assert.equal(typeof timeline.props.onUpdate, "function");
  assert.equal(typeof timeline.props.onDelete, "function");
  const before = find(initial, "TaskExecutionRecords").props.refreshKey;
  progressEntries[0].version++;
  const after = find(host(), "TaskExecutionRecords").props.refreshKey;
  assert.notEqual(before, after);
  progressEntries.pop();
  assert.notEqual(find(host(), "TaskExecutionRecords").props.refreshKey, after);
  const viewer = await renderWorkPage({ progressEntries, canRecordProgress: false });
  assert.equal(find(viewer, "TaskProgressTimeline").props.onCreate, undefined);
});

test("to-do excerpts show only the current authorized, unwithdrawn message", async () => {
  const options = {
    kind: "personal", status: "ready", todo: true, sourceConversationId: "synthetic_personal_chat",
  };
  const message = { text: "Find the synthetic notebook." };
  const authorized = await renderWorkPage({ ...options, todoSourceDetails: { withdrawn: false, message } });
  assert.match(renderText(authorized), /Find the synthetic notebook/);
  const withdrawn = await renderWorkPage({ ...options, todoSourceDetails: { withdrawn: true, message } });
  assert.match(renderText(withdrawn), /原消息已撤回/);
  assert.doesNotMatch(renderText(withdrawn), /Find the synthetic notebook/);
});

test("edit and reopen use the granted private to-do actions and exact task version", async () => {
  const writes = [];
  const cancellation = { write: async (route, request) => writes.push([route, JSON.parse(JSON.stringify(request))]) };
  const options = { kind: "personal", todo: true, cancellation };
  const button = (tree, label) => nodes(tree).find((node) => node.type === "Button" && node.props.children === label);
  const completed = await workPageHost({ ...options, status: "completed", allowedActions: ["reopen"] });
  assert.equal(button(completed(), "编辑"), undefined);
  button(completed(), "重新打开").props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const active = await workPageHost({ ...options, status: "ready", dueDate: "2026-12-21", notes: "Synthetic notes", allowedActions: ["edit"] });
  assert.match(renderText(active()), /2026 年 12 月 21 日/);
  button(active(), "编辑").props.onClick();
  const editForm = nodes(active()).find((node) => node.type === "form");
  editForm.props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [
    ["reopenPersonalTodo", { params: {id: "synthetic_task"}, body: {expectedVersion: 3} }],
    ["updatePersonalTodo", { params: {id: "synthetic_task"}, body: {
      expectedVersion: 3, title: "Synthetic report", dueDate: "2026-12-21", notes: "Synthetic notes",
    } }],
  ]);
});

test("personal work and result headers cancel only after confirmation and preserve results", async () => {
  for (const { status, actions, page, changesRequested } of [
    { status: "proposed", actions: [], page: "任务工作页" },
    { status: "ready", actions: [], page: "任务工作页", changesRequested: true },
    { status: "awaiting_review", actions: ["review"], page: "成果验收", changesRequested: false },
    { status: "ready", actions: ["submit"], page: "退回修改详情", changesRequested: true },
  ]) {
    let confirmation;
    const events = [];
    const render = await workPageHost({
      kind: "personal",
      status,
      allowedActions: ["cancel", ...actions],
      result: changesRequested === undefined ? undefined : {
        messageId: "previous_result", summary: "Keep the earlier result", changesRequested,
      },
      cancellation: {
        confirm: (options) => { confirmation = options; },
        write: async (route, request) => events.push([route, JSON.parse(JSON.stringify(request))]),
        invalidate: () => events.push("invalidate task"),
        refresh: () => events.push("refresh task"),
        onChanged: () => events.push("refresh inbox"),
      },
    });
    const rendered = render();
    const isCancel = (node) => node.type === "Button" && node.props.children === "取消任务";
    assert.equal(rendered.props["aria-label"], page);
    assert.equal(nodes(rendered).filter(isCancel).length, 1);
    const header = nodes(rendered).find(node => node.type === "header");
    nodes(header).find(isCancel).props.onClick();
    assert.equal(confirmation.okText, "取消任务");
    assert.equal(confirmation.cancelText, "保留任务");
    assert.deepEqual(events, []);
    await confirmation.onOk();
    assert.deepEqual(events, [
      ["cancelPersonalWorkTask", { params: { id: "synthetic_task" }, body: { expectedVersion: 3 } }],
      "invalidate task", "refresh task", "refresh inbox",
    ]);
    const cancelled = render();
    assert.match(renderText(cancelled), /已取消/);
    if (changesRequested !== undefined) assert.match(renderText(cancelled), /Keep the earlier result/);
    assert.equal(nodes(cancelled).some(isCancel), false);
  }
});

test("only a current personal task with a cancel grant can invoke cancellation", async () => {
  const hasCancel = (tree) => nodes(tree).some(node => node.type === "Button" && node.props.children === "取消任务");
  assert.equal(hasCancel(await renderWorkPage({ kind: "personal", status: "ready" })), false);
  assert.equal(hasCancel(await renderWorkPage({ kind: "personal", status: "completed", allowedActions: ["cancel"], result: { accepted: true, summary: "An accepted result" } })), false);
  assert.equal(hasCancel(await renderWorkPage({ kind: "research", status: "in_progress", allowedActions: ["cancel"] })), false);

  let current = true, confirmation;
  const render = await workPageHost({
    kind: "personal",
    status: "ready",
    allowedActions: ["cancel"],
    cancellation: { confirm: (options) => { confirmation = options; }, isCurrent: () => current, write: async () => assert.fail("stale task cannot be cancelled") },
  });
  nodes(render()).find(node => node.type === "Button" && node.props.children === "取消任务").props.onClick();
  current = false;
  await confirmation.onOk();
});

test("a stale cancellation refreshes the task permissions and active inbox", async () => {
  let confirmation;
  const events = [];
  const render = await workPageHost({
    kind: "personal",
    status: "ready",
    allowedActions: ["cancel"],
    cancellation: {
      confirm: (options) => { confirmation = options; },
      write: async (_route, _request, task) => {
        task.status = "cancelled";
        task.allowedActions = [];
        throw Error("任务版本已变化");
      },
      invalidate: () => events.push("invalidate task"),
      refresh: () => events.push("refresh task"),
      onChanged: () => events.push("refresh inbox"),
    },
  });
  nodes(render()).find(node => node.type === "Button" && node.props.children === "取消任务").props.onClick();
  await confirmation.onOk();
  assert.deepEqual(events, ["invalidate task", "refresh task", "refresh inbox"]);
  const updated = render();
  assert.equal(nodes(updated).some(node => node.type === "Button" && node.props.children === "取消任务"), false);
  assert.ok(nodes(updated).some(node => node.type === "Alert" && node.props.message === "任务版本已变化"));
});

test("a task materials link opens the persisted PDF with its source path and checksum", async () => {
  const state = { phase: "ready", events: [], files: [], binding: {
    directory: "http-fixture", sources: [], localMaterials: [{ filename: "demo.pdf", localName: "paper-demo.pdf",
      sha256: "a".repeat(64), size: 20, paper: { path: "papers/demo.pdf", revision: "b".repeat(40), repository: "synthetic" } }],
  } };
  const tree = await renderWorkPage({ localState: state, materialsOpen: true });
  assert.match(renderText(tree).replace(/\s+/g, " "), /papers\/demo\.pdf · bbbbbbbb · SHA256 aaaaaaaaaaaa/);
});
const delivery = (revision, decision) => ({ id: `delivery_${revision}`, revision, version: 1, submittedBy: "lead", submittedAt: "2026-12-22T08:00:00.000Z", summary: `Report revision ${revision}`, artifactRefs: [], sources: [{ label: `report-v${revision}.pdf`, locator: "synthetic" }], review: { decision, comment: `Review ${revision}`, reviewerId: "reviewer", at: "2026-12-22T09:00:00.000Z" } });
test("a completed task shows its reviewed delivery and keeps an empty work area collapsed", async () => {
  const text = renderText(await renderWorkPage({ deliveries: [delivery(1, "accepted")] }));
  assert.match(text, /已验收第\s+1\s+版\s+· report-v1.pdf/);
  assert.match(text, /Report revision 1/);
  assert.match(text, /Review 1/);
  assert.doesNotMatch(text, /开始任务后，这里会出现本机工作区/);
  assert.doesNotMatch(text, /暂无可查看的交付记录/);
});
test("an older accepted revision cannot certify the latest unaccepted delivery", async () => {
  const text = renderText(await renderWorkPage({ deliveries: [delivery(1, "accepted"), delivery(2, "changes_requested")] }));
  assert.match(text, /已结束 · 验收记录待核对/);
  assert.match(text, /要求修改/);
});
test("personal accepted text results stay visible in the single delivery area without a local receipt", async () => {
  const text = renderText(await renderWorkPage({ kind: "personal", result: { accepted: true, summary: "Synthetic accepted text" } }));
  assert.match(text, /已验收/);
  assert.match(text, /Synthetic accepted text/);
  assert.doesNotMatch(text, /暂无可查看的交付记录/);
  assert.doesNotMatch(text, /开始任务后，这里会出现本机工作区/);
});

test("the current delivery opens a focused review and details keep historical files and upload controls", async () => {
  const latest = { ...delivery(2), review: undefined };
  const render = await workPageHost({
    status: "in_review",
    deliveries: [delivery(1, "accepted"), latest],
    allowedActions: ["submit", "review"],
    bridge: { taskStageDelivery: async () => [] },
  });
  const ordered = nodes(render());
  const currentSource = ordered.findIndex(node => node.type === "TaskDeliveryDownload" && node.props.label === "report-v2.pdf");
  const review = ordered.findIndex(node => node.type === "TaskResultReview" && node.props.delivery === latest);
  assert.ok(currentSource >= 0 && currentSource < review);
  assert.equal(ordered.some(node => node.type === "TaskDeliveryPanel"), false);
  assert.ok(ordered.some(node => node.type === "TaskDeliveryDownload" && node.props.label === "report-v1.pdf" && node.props.appearance === "version"));
  assert.equal(ordered[review].props.criteria, "Show source limitations");
  ordered.find(node => node.type === "Button" && node.props.children === "任务工作页").props.onClick();
  const detail = nodes(render());
  assert.ok(detail.some(node => node.type === "TaskDeliveryDownload" && node.props.label === "report-v1.pdf"));
  assert.ok(detail.some(node => node.type === "TaskDeliveryPanel"));
  detail.find(node => node.type === "Button" && node.props.children === "查看成果并验收").props.onClick();
  assert.ok(nodes(render()).some(node => node.type === "TaskResultReview"));
});

test("a text-only personal submission keeps its full text below the exact review action", async () => {
  const summary = ("Long result text for manual review and copy.\n").repeat(60).trim();
  const result = { messageId: "personal_current", summary, accepted: false };
  const tree = await renderWorkPage({ kind: "personal", status: "awaiting_review", result, allowedActions: ["review"] });
  const ordered = nodes(tree);
  const fullText = ordered.findIndex(node => node.props?.text === summary);
  const review = ordered.findIndex(node => node.type === "TaskResultReview" && node.props.messageId === "personal_current" && node.props.taskVersion === 3);
  assert.ok(review >= 0 && review < fullText);
  assert.equal(ordered.some(node => node.type === "summary" && node.props.children === "交付说明"), false);
});

test("personal file delivery puts the exact download and workbench session beside review before the collapsed explanation and references", async () => {
  const summary = ("Long report explanation for manual review.\n").repeat(60).trim();
  const result = {
    messageId: "personal_receipt", deliverableId: "current_version", summary, accepted: false,
    sources: [{ locator: "research-library:report:v3:" + "a".repeat(64), label: "report.pptx" }],
    learnedSources: [{
      sourceId: "library", fileId: "paper", relativePath: "references/paper.md",
      locations: [{ revision: "a".repeat(64), start: 4, end: 45 }, { revision: "a".repeat(64), start: 60, end: 90 }],
    }],
  };
  const routes = [];
  const tree = await renderWorkPage({
    kind: "personal", status: "awaiting_review", result, allowedActions: ["review"],
    workbenchJob: { status: "awaiting_review", format: "pptx", delegation: true },
    bridge: { taskOpenDeliverySession: async () => {} }, onNavigate: path => routes.push(path),
  });
  const ordered = nodes(tree);
  const download = ordered.findIndex(node => node.type === "TaskDeliveryDownload" && node.props.locator === result.sources[0].locator);
  const openWorkbench = ordered.findIndex(node => node.type === "Button" && node.props.children === "去工作台查看");
  const review = ordered.findIndex(node => node.type === "TaskResultReview" && node.props.personalDeliveryId === result.deliverableId);
  const explanation = ordered.findIndex(node => node.type === "details" && nodes(node).some(child => child.props.text === summary));
  assert.ok(download >= 0 && download < openWorkbench && openWorkbench < review && review < explanation);
  assert.equal(ordered[explanation].props.open, undefined);
  assert.equal(ordered.filter(node => node.type === "summary" && node.props.children === "references/paper.md").length, 1);
  assert.match(renderText(tree), /参考资料（1 份）/);
  ordered[openWorkbench].props.onClick();
  assert.deepEqual(routes, ["/dsh?task=synthetic_task&taskKind=personal&deliveryMessage=personal_receipt"]);
});

test("personal work shows a tool confirmation and a real execution failure with its transcript folded", async () => {
  const options = { kind: "personal", status: "running", allowedActions: ["run"] };
  const localState = { events: [], files: [], binding: { sessionTitle: "Evidence check", directory: "C:/synthetic/task", sources: [] } };
  const waiting = await renderWorkPage({ ...options, localState: { ...localState, phase: "running", needsApproval: true } });
  const approval = nodes(waiting).find(node => node.type === "Alert" && node.props.message === "工具正在等待你确认");
  assert.ok(approval);
  assert.ok(nodes(approval.props.description).some(node => node.props.to === "/dsh?task=synthetic_task&taskKind=personal"));
  assert.equal(nodes(waiting).find(node => node.props.className === "task-work-transcript"), undefined);
  const failed = await renderWorkPage({ ...options, localState: { ...localState, phase: "failed", failureReason: "output_limit" } });
  assert.ok(nodes(failed).some(node => node.type === "Alert" && node.props.message === "模型达到单次输出上限"));
});

test("a team delivery containing artifact references never claims that it has no files or offers a guessed version", async () => {
  const receipt = { ...delivery(1), review: null, sources: [], artifactRefs: ["artifact_from_receipt"] };
  const tree = await renderWorkPage({ status: "in_review", deliveries: [receipt], allowedActions: ["review"] });
  assert.match(renderText(tree), /artifact_from_receipt/);
  assert.match(renderText(tree), /未提供可验证的材料版本/);
  assert.doesNotMatch(renderText(tree), /此版未附交付文件/);
  assert.equal(nodes(tree).some(node => node.type === "TaskDeliveryDownload"), false);
});

test("a confirmed personal result returns to its exact source conversation", async () => {
  const opened = [];
  const options = {
    kind: "personal", status: "awaiting_review", allowedActions: ["review"],
    conversationId: "original_chat", sourceConversationId: "original_chat",
    result: { messageId: "delivered", summary: "Completed update", accepted: false },
    onOpenConversation: (...args) => opened.push(args),
  };
  const read = viewer => nodes(viewer).find(node => node.type === "Button" && node.props.children === "返回个人助理");
  const action = read(await renderWorkPage(options));
  assert.ok(action);
  action.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, [["original_chat", "personal"]]);
  assert.equal(read(await renderWorkPage({ ...options, sourceConversationId: "other_conversation" })), undefined);
});

async function statusHost(readStatus) {
  const ts = (await import("typescript")).default;
  const vm = await import("node:vm");
  const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const slots = [], effects = [], timers = [];
  let cursor = 0, reads = 0;
  const location = { hash: "#/workbench?view=tasks&task=synthetic_task&taskKind=research" };
  const jsx = (type, props) => typeof type === "function" ? type(props) : { type, props };
  const dependencies = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
      },
      useRef(initial) { const index = cursor++; return slots[index] ||= { current: initial }; },
      useEffect(effect, deps) {
        const index = cursor++, old = slots[index];
        if (!old || deps.some((dep, i) => dep !== old.deps[i])) {
          old?.cleanup?.();
          slots[index] = { deps };
          effects.push(() => { slots[index].cleanup = effect(); });
        }
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "react-router-dom": { useNavigate: () => () => {}, useLocation: () => ({ key: "status-page" }), Link: "Link" },
    "./workspace-api": { useWorkspaceConversation: () => async () => {} },
    "./task-delivery-command": { stagedDeliveryNames: () => undefined },
    antd: { Alert: "Alert", App: { useApp: () => ({ modal: {} }) }, Button: "Button", Checkbox: "Checkbox", Input: { TextArea: "TextArea" }, Select: "Select" },
    "./usePersonalOperation": { usePersonalOperation: () => ({ scope: "synthetic", capture: () => ({ isCurrent: () => true }) }) },
    "./useResearchRead": { useResearchRead: (_read, key) => ({ data: key.startsWith("work-page:") ? { task: { id: "synthetic_task", title: "Synthetic task", status: "completed", allowedActions: [] }, artifacts: [], deliverables: [] } : undefined, refresh: async () => {} }) },
    "./task-dsh-events": { taskEventRows: () => [] },
    "./workspace-labels": workspaceLabels,
  };
  await loadTaskWorkDependencies(ts, vm, dependencies);
  const module = { exports: {} };
  vm.runInNewContext(compile(await read("../src/research/TaskWorkPage.tsx")), {
    module, exports: module.exports,
    require: name => dependencies[name] || new Proxy({}, { get: (_, key) => String(key) }),
    window: { location, electronAPI: { localDsh: { taskStatus: async () => { ++reads; return readStatus(); } } }, setInterval: callback => { timers.push(callback); return timers.length; } },
    clearInterval() {},
  });
  const render = () => {
    cursor = 0;
    const tree = module.exports.TaskWorkPage({ taskId: "synthetic_task", kind: "research", onChanged: async () => {}, children: () => "Arrangement" });
    while (effects.length) effects.shift()();
    return tree;
  };
  return { render, location, timers, get reads() { return reads; }, helper: dependencies["./task-status-read"] };
}
function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== "object") return [];
  return [node, ...nodes(node.props?.children)];
}
const settleStatus = () => new Promise(resolve => setImmediate(resolve));

test("a pending IPC rejection cannot follow query-only navigation to the team page", async () => {
  let reject;
  const host = await statusHost(() => new Promise((_, no) => { reject = no; }));
  host.render();
  assert.equal(host.reads, 1);
  host.location.hash = "#/workbench?view=team";
  reject(Error("Error invoking remote method 'task-dsh-status': Error: 请在对应任务工作页操作。"));
  await settleStatus();
  for (const timer of host.timers) await timer();
  assert.equal(host.reads, 1);
  assert.equal(nodes(host.render()).some(node => node.type === "Alert" && node.props.type === "warning"), false);
});
test("current task IPC failures retain the actual cause and recover without a false connection claim", async () => {
  let fail = true;
  const host = await statusHost(async () => {
    if (fail) throw Error("Error invoking remote method 'task-dsh-status': Error: 任务服务请求超时，请重试原操作。");
    return undefined;
  });
  host.render();
  await settleStatus();
  let tree = host.render();
  const alert = nodes(tree).find(node => node.type === "Alert" && node.props.type === "warning");
  assert.equal(alert.props.message, "暂时无法读取这项任务的本机进度");
  assert.equal(alert.props.description, "任务服务请求超时，请重试原操作。");
  assert.doesNotMatch(renderText(tree), /连接中断/);
  fail = false;
  await host.timers[0]();
  tree = host.render();
  assert.equal(nodes(tree).some(node => node.type === "Alert" && node.props.type === "warning"), false);
});
test("status reads require the exact task and kind on either supported route", async () => {
  const host = await statusHost(async () => undefined);
  const match = host.helper.taskStatusRouteMatches;
  const target = { taskId: "synthetic_task", kind: "research" };
  assert.equal(match("#/dsh?task=synthetic_task&taskKind=research", target), true);
  assert.equal(match("#/workbench?view=team&task=synthetic_task&taskKind=research", target), true);
  assert.equal(match("#/workbench?task=synthetic_task&taskKind=personal", target), false);
  assert.equal(match("#/workbench?task=another_task&taskKind=research", target), false);
  assert.equal(match("#/workbench?view=team", target), false);
});

test("a terminal service result takes priority over an earlier local execution receipt", async () => {
  const localState = { phase: "finished", files: [], events: [], binding: { directory: "synthetic_folder", sources: [] } };
  const tree = await renderWorkPage({ deliveries: [delivery(1, "accepted")], localState });
  const text = renderText(tree);
  assert.match(text, /已验收/);
  assert.doesNotMatch(text, /本轮已结束.*待核对成果/);
  assert.equal(nodes(tree).some(node => node.type === "TaskExecutionStatus"), false);
  assert.equal(nodes(tree).some(node => node.type === "NativeWorkbenchTaskButton"), false);
});
test("work folder headings keep the verified path available while hiding legacy hash names", async () => {
  for (const [name, label] of [["report-files", "report-files"], ["a".repeat(64), "本机工作文件夹"]]) {
    const directory = `C:\\Synthetic\\tasks\\${name}`;
    const localState = { phase: "finished", files: [], events: [], binding: { directory, sources: [] } };
    const tree = await renderWorkPage({ deliveries: [delivery(1, "accepted")], localState });
    const hint = nodes(tree).find(node => node.props?.className === "task-work-section-hint" && node.props.title === directory);
    assert.equal(hint?.props.children, label);
  }
});

test("local task materials copy from the explicitly selected personal or shared folder", async () => {
  const calls = [];
  const render = await workPageHost({
    status: "in_progress",
    allowedActions: ["submit"],
    localState: { phase: "ready", files: [], events: [], binding: { directory: "synthetic_folder", sources: [] } },
    bridge: {
      taskImportPersonalLibrary: async (_target, rels) => { calls.push(["personal", ...rels]); },
      taskImportLibrary: async (_target, rels) => { calls.push(["shared", ...rels]); },
    },
  });
  const openSection = (title) => {
    const section = nodes(render()).find(node => node.type === "section" && node.props["aria-label"] === title);
    const heading = nodes(section).find(node => node.type === "button" && node.props.className === "task-work-section-head");
    if (!heading.props["aria-expanded"]) heading.props.onClick();
  };
  const click = (label) => nodes(render())
    .find(node => node.type === "Button" && node.props.children === label)
    .props.onClick();
  const pick = (source, rel) => {
    const modal = nodes(render()).find(node => node.type === "LocalLibraryPicker");
    assert.equal(modal.props.source, source);
    assert.equal(modal.props.open, true);
    modal.props.onPick([rel]);
  };
  openSection("工作");
  click("从我的资料取用");
  pick("personal", "personal.md");
  await new Promise(setImmediate);
  openSection("工作文档");
  click("从课题组本机目录取用");
  pick("shared", "group.md");
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["personal", "personal.md"], ["shared", "group.md"]]);
});
test("review grants place exactly one control by the latest result for both task types", async () => {
  const team = await renderWorkPage({ status: "in_review", deliveries: [delivery(1, "changes_requested"), { ...delivery(2), review: null }], allowedActions: ["review"] });
  const reviews = nodes(team).filter(node => node.type === "TaskResultReview");
  assert.equal(reviews.length, 1); assert.equal(reviews[0].props.delivery.id, "delivery_2");
  const personal = await renderWorkPage({ kind: "personal", status: "awaiting_review", result: { messageId: "personal_message", accepted: false, summary: "Result" }, allowedActions: ["review"] });
  assert.equal(nodes(personal).filter(node => node.type === "TaskResultReview").length, 1);
  const stillRunning = await renderWorkPage({ kind: "personal", status: "running", result: { messageId: "personal_message", accepted: false, summary: "Current result" }, allowedActions: ["review"] });
  assert.equal(nodes(stillRunning).find(node => node.type === "TaskResultReview")?.props.messageId, "personal_message");
  const observer = await renderWorkPage({ status: "in_review", deliveries: [delivery(1, "pending")] });
  assert.equal(nodes(observer).some(node => node.type === "TaskResultReview"), false);
});

test("a returned personal result retains files and feedback while asking for a fresh submission", async () => {
  const source = { locator: "research-library:file:v1:" + "a".repeat(64), label: "report.pptx" };
  const tree = await renderWorkPage({ kind: "personal", status: "ready", result: { messageId: "returned_message", summary: "Original report", accepted: false, changesRequested: true, reviewComment: "Revise slide four", sources: [source] }, allowedActions: ["submit", "review"] });
  const text = renderText(tree);
  assert.match(text, /待修改/);
  assert.match(text, /Original report/);
  const feedback = nodes(tree).find(node => node.type === "Alert" && node.props.message === "修改意见");
  assert.match(renderText(feedback?.props.description), /Revise slide four/);
  assert.equal(nodes(tree).some(node => node.type === "TaskResultReview"), false);
  assert.equal(nodes(tree).find(node => node.type === "TaskDeliveryDownload").props.locator, source.locator);
});
