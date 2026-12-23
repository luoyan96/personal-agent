import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const modules = new Map();
for (const file of ["task-chain-history.ts", "TaskChainPoints.tsx", "TaskExecutionRecords.tsx", "TaskChainPanel.tsx"]) {
  const source = await readFile(new URL(`../src/research/${file}`, import.meta.url), "utf8");
  modules.set(`./${file.replace(/\.tsx?$/, "")}`, ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText);
}

const at = "2026-12-18T00:00:00Z";
const counts = { pending: 1, active: 1, blocked: 0, inReview: 0, changesRequested: 0, completed: 0, cancelled: 0 };
const index = {
  id: "chain_1", scope: "lab", unitId: "plan_1", version: 3,
  header: { title: "合成研究计划", goal: "合成研究目标", memberIds: ["member_A"], statusCounts: counts, updatedAt: at },
};
const detail = {
  ...index,
  route: {
    nextBeforeSeq: 2,
    nodes: [
      { id: "task_1", title: "核对合成数据", status: "in_review", displayStatus: "in_review", ownerId: "member_B", dependsOn: [], summaryOnly: false },
      { id: "task_2", title: "摘要节点", status: "awaiting_acceptance", displayStatus: "pending", ownerId: null, dependsOn: [], summaryOnly: true },
    ],
    edges: [],
    points: [{
      id: "point_1", chainId: "chain_1", seq: 2, occurredAt: at, actorId: "member_B", action: "submitted", nodeRef: "task_1",
      fromStatus: "in_progress", toStatus: "in_review", sourceKind: "deliverable", sourceId: "delivery_1", sourceVersion: 1,
      detail: "提交交付", contentRefs: [{ kind: "deliverable", id: "delivery_1", version: 1, label: "交付 v1" }],
    }, {
      id: "point_hidden", chainId: "chain_1", seq: 3, occurredAt: at, actorId: "member_C", action: "private", nodeRef: "task_2",
      detail: "禁止展示的摘要记录",
    }],
  },
};
const older = {
  ...detail, route: { ...detail.route, nextBeforeSeq: null, points: [{
    id: "point_old", chainId: "chain_1", seq: 1, occurredAt: at, actorId: "member_unknown", nodeRef: "task_1", detail: "更早的合成记录",
  }] },
};
const summary = { visibleTaskCount: 1, summaryOnlyCount: 0, acceptedTaskCount: 0, progressCount: 1, latestProgressAt: "2026-12-19T00:00:00Z" };
const modernPoint = { ...detail.route.points[0], id: "progress_1", seq: 4, occurredAt: summary.latestProgressAt, sourceKind: "task_progress", action: "progress_recorded", detail: "日常进展", contentRefs: [], fromStatus: null, toStatus: null, progress: {
  id: "progress_1", taskId: "task_1", authorId: "member_B", authorName: "合成成员", text: "已补充真实来源。", references: [{ label: "来源链接", url: "https://example.test/source" }], canEdit: true, version: 2, createdAt: at, updatedAt: summary.latestProgressAt,
} };
const cursorPoint = `${detail.route.points[0].occurredAt}|${detail.route.points[0].id}`;
const modernDetail = { ...detail, header: { ...detail.header, teamSummary: summary }, route: { ...detail.route, points: [...detail.route.points, modernPoint], nextBeforePoint: cursorPoint } };
const modernOlder = { ...older, header: modernDetail.header, route: { ...older.route, nextBeforePoint: null } };

function fixture({ taskScope = "lab", taskId = "task_1", absent = false, modern = false, oldServer = false } = {}) {
  const state = [];
  let cursor = 0;
  const listReads = [];
  const detailReads = [];
  const apiCalls = [];
  const jsx = (type, props) => ({ type, props });
  const actor = { member: { id: "member_A", displayName: "当前用户" } };
  const contacts = [{ userID: "im_B", contact: { displayName: "合成成员", identity: { kind: "human", memberId: "member_B" } } }];
  const generation = { value: 1 };
  const taskDetail = (before) => {
    if (absent) return null;
    if (taskScope === "personal") return {
      ...detail, scope: "personal", unitId: taskId, route: { ...detail.route, nodes: [detail.route.nodes[0]] },
    };
    if (modern && !oldServer) return before ? modernOlder : modernDetail;
    return before ? older : detail;
  };
  class ResearchApiError extends Error { constructor(status) { super("unavailable"); this.status = status; } }
  const imports = {
    antd: { Alert: "Alert", Button: "Button" },
    react: {
      Suspense: "Suspense",
      lazy() { return props => imports["./TaskChainPoints"].TaskChainPoints(props); },
      useState(value) {
        const slot = cursor++;
        if (!(slot in state)) state[slot] = value;
        return [state[slot], (next) => { state[slot] = typeof next === "function" ? next(state[slot]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./api": {
      ResearchApiError,
      researchApi: async (name, options) => {
        apiCalls.push({ name, options });
        if (name === "taskChains") return { data: [index] };
        if (name === "taskChain") {
          if (oldServer && options.query.teamHistory) throw new ResearchApiError(400);
          const data = taskDetail(options.query.beforePoint ?? options.query.beforeSeq);
          if (!data) throw new ResearchApiError(404);
          return { data };
        }
        throw new Error(`unexpected API call ${name}`);
      },
    },
    "./useResearchRead": {
      useResearchRead(read, identity) {
        if (identity === "task-chains") {
          listReads.push(read);
          return { data: [index], error: undefined, refresh: async () => {} };
        }
        if (identity.startsWith("task-chain:")) {
          detailReads.push(read);
          return { data: taskDetail(identity.endsWith(":latest") ? undefined : 2), error: undefined, refresh: async () => {} };
        }
        return { data: undefined, error: undefined, refresh: async () => {} };
      },
    },
    "./personal-memory.scss": {},
    "./task-chain-records.scss": {},
    "./store": { useResearchStore: selector => selector({ actor, contacts, generation: generation.value }) },
    "@/store": {
      useContactStore: selector => selector({ friendList: [{ userID: "im_B", faceURL: "https://example.test/avatar.png" }] }),
      useConversationStore: selector => selector({ conversationList: [] }),
      useUserStore: selector => selector({ selfInfo: {} }),
    },
    "@/components/OIMAvatar": { default: "Avatar" },
    "@ant-design/icons": { UserOutlined: "UserIcon", ApartmentOutlined: "ChainIcon", RightOutlined: "RightIcon" },
    "./TaskProgressTimeline": { ProgressReferenceLink: ({ reference }) => jsx("a", { href: reference.url, children: reference.label }) },
  };
  for (const [name, compiled] of modules) {
    const module = { exports: {} };
    vm.runInNewContext(compiled, { module, exports: module.exports, require: (name) => imports[name] });
    imports[name] = module.exports;
  }
  const render = (execution = false, props = {}) => {
    cursor = 0;
    const nodes = [];
    const words = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node === "function") return;
      if (typeof node === "string" || typeof node === "number") return words.push(String(node));
      if (!node?.props) return;
      if (typeof node.type === "function") return walk(node.type(node.props));
      nodes.push(node);
      walk(node.props.children);
    };
    walk(execution ? imports["./TaskExecutionRecords"].TaskExecutionRecords({ taskId, scope: taskScope, ...props }) : imports["./TaskChainPanel"].TaskChainPanel());
    return {
      nodes,
      text: words.join(" ").replace(/\s+/g, " "),
      button(label) {
        return nodes.find((node) => node.type === "Button" && node.props.children === label);
      },
    };
  };
  return { render, listReads, detailReads, apiCalls, generation };
}

test("opens the read-only task chain card on click and shows summary-only nodes without their history", async () => {
  const f = fixture();
  const initial = f.render();
  assert.match(initial.text, /任务链（只读）/);
  assert.doesNotMatch(initial.text, /合成研究计划|正在读取任务链/);
  assert.equal(f.listReads.length, 0);
  initial.button("查看任务链").props.onClick();
  const list = f.render();
  assert.equal(f.listReads.length, 1);
  assert.match(list.text, /合成研究计划/);
  assert.match(list.text, /待开始 1 · 进行中 1/);
  list.button("查看路线").props.onClick();
  const opened = f.render();
  assert.equal(f.detailReads.length, 1);
  for (const text of ["合成研究目标", "核对合成数据", "提交交付", "交付 v1", "当前账号仅有摘要权限，节点详情和历史记录不展示"]) {
    assert(opened.text.includes(text), `${text} missing in ${opened.text}`);
  }
  assert.doesNotMatch(opened.text, /禁止展示的摘要记录|member_B/);
  assert.match(opened.text, /合成成员/);
  assert.equal(opened.nodes.find(node => node.type === "Avatar").props.src, "https://example.test/avatar.png");
  await f.listReads[0](new AbortController().signal);
  await f.detailReads[0](new AbortController().signal);
  assert.equal(JSON.stringify(f.apiCalls.map((call) => call.name)), JSON.stringify(["taskChains", "taskChain"]));
  assert.equal(f.apiCalls[0].options.query.limit, 100);
  assert.equal(f.apiCalls[1].options.params.id, "chain_1");
});

test("task execution records fetch only after expansion and page by task ID", async () => {
  const f = fixture();
  const initial = f.render(true);
  assert.match(initial.text, /执行记录/);
  assert.equal(f.detailReads.length, 0);
  initial.nodes.find(node => node.type === "button").props.onClick();
  let opened = f.render(true);
  assert.equal(f.detailReads.length, 1);
  assert.match(opened.text, /提交交付/);
  assert.doesNotMatch(opened.text, /禁止展示的摘要记录/);
  await f.detailReads.at(-1)(new AbortController().signal);
  assert.equal(f.apiCalls[0].options.params.id, "task_1");
  assert.equal(f.apiCalls[0].options.query.taskScope, "lab");
  assert.equal(f.apiCalls[0].options.query.limit, 200);
  assert.equal(f.apiCalls[0].options.query.beforeSeq, undefined);
  opened.button("更早记录").props.onClick();
  opened = f.render(true);
  assert.match(opened.text, /更早的合成记录/);
  assert.match(opened.text, /成员姓名暂不可读/);
  assert.doesNotMatch(opened.text, /member_unknown|提交交付/);
  await f.detailReads.at(-1)(new AbortController().signal);
  assert.equal(f.apiCalls[1].options.query.beforeSeq, 2);
  opened.button("较新记录").props.onClick();
  opened = f.render(true);
  assert.match(opened.text, /提交交付/);
  f.generation.value++;
  const changed = f.render(true);
  assert.equal(changed.nodes.find(node => node.type === "button").props["aria-expanded"], false);
  assert.doesNotMatch(changed.text, /提交交付/);
});

test("personal execution records and absent history use the same task detail entry", async () => {
  const personal = fixture({ taskScope: "personal" });
  personal.render(true).nodes.find(node => node.type === "button").props.onClick();
  assert.match(personal.render(true).text, /提交交付/);
  await personal.detailReads.at(-1)(new AbortController().signal);
  assert.equal(personal.apiCalls[0].options.query.taskScope, "personal");
  const legacy = fixture({ absent: true });
  legacy.render(true).nodes.find(node => node.type === "button").props.onClick();
  assert.match(legacy.render(true).text, /暂无可查看的执行记录/);
  assert.equal(await legacy.detailReads.at(-1)(new AbortController().signal), null);
  const summary = fixture({ taskId: "task_2" });
  summary.render(true).nodes.find(node => node.type === "button").props.onClick();
  assert.match(summary.render(true).text, /仅有摘要权限/);
  assert.doesNotMatch(summary.render(true).text, /禁止展示的摘要记录/);
});

test("modern team records show actual progress and references, paginate by stable point cursor, and retain the old service fallback", async () => {
  const f = fixture({ modern: true });
  const props = { teamHistory: true, label: "查看任务链" };
  f.render(true, props).nodes.find(node => node.type === "button").props.onClick();
  const opened = f.render(true, props);
  assert.match(opened.text, /进展摘要.*1 条可见进展.*暂无验收通过记录/);
  assert.match(opened.text, /已补充真实来源。.*来源链接.*提交交付/);
  assert.doesNotMatch(opened.text, /禁止展示的摘要记录|交付：交付 v1/);
  assert.equal(opened.nodes.find(node => node.type === "a").props.href, "https://example.test/source");
  await f.detailReads.at(-1)(new AbortController().signal);
  assert.equal(f.apiCalls.at(-1).options.query.teamHistory, "v2");
  assert.equal(f.apiCalls.at(-1).options.query.limit, 30);
  opened.button("更早记录").props.onClick();
  assert.match(f.render(true, props).text, /更早的合成记录/);
  await f.detailReads.at(-1)(new AbortController().signal);
  assert.equal(f.apiCalls.at(-1).options.query.beforePoint, cursorPoint);
  assert.equal(f.apiCalls.at(-1).options.query.beforeSeq, undefined);
  const newer = f.render(true, props);
  newer.nodes.find(node => node.type === "button").props.onClick();
  const collapsed = f.render(true, props);
  assert.equal(collapsed.nodes.find(node => node.type === "button").props["aria-expanded"], false);
  assert.doesNotMatch(collapsed.text, /更早的合成记录/);
  const old = fixture({ modern: true, oldServer: true });
  old.render(true, props).nodes.find(node => node.type === "button").props.onClick();
  assert.match(old.render(true, props).text, /当前服务提供部分执行记录/);
  await old.detailReads.at(-1)(new AbortController().signal);
  assert.equal(old.apiCalls[0].options.query.teamHistory, "v2");
  assert.equal(old.apiCalls[1].options.query.teamHistory, undefined);
});
