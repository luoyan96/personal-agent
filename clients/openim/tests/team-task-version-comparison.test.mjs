import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/research/TeamTaskVersionComparison.tsx", import.meta.url), "utf8");
const jsx = (type, props) => typeof type === "function" ? type(props) : { type, props };
const module = { exports: {} };
const imports = {
  "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
  "@ant-design/icons": new Proxy({}, { get: (_, key) => String(key) }),
  "./SafeMessageMarkdown": { default: "Markdown" },
  "./TaskDeliveryDownload": { TaskDeliveryDownload: "TaskDeliveryDownload" },
  "./task-delivery-command": { deliveryDisplaySummary: value => value },
};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, { module, exports: module.exports, require: name => imports[name] });
const { TeamTaskVersionComparison, TeamTaskHandoffs } = module.exports;
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) :
  node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];

function delivery(revision, summary, submittedAt) {
  return {
    id: `receipt-${revision}`, revision, summary, submittedAt, submittedBy: "student",
    sources: [{ label: "report.xlsx", locator: `exact-source-v${revision}` }],
    artifactRefs: [],
  };
}

test("version comparison uses the nearest visible predecessor and keeps exact locators even when filenames match", () => {
  const v1 = delivery(1, "Unrelated earlier summary", "2026-12-20T00:00:00Z");
  const v2 = { ...delivery(2, "Returned summary", "2026-12-21T00:00:00Z"),
    review: { decision: "changes_requested", reviewerId: "reviewer", comment: "Check sources", at: "2026-12-21T01:00:00Z" } };
  const v3 = delivery(3, "Current summary", "2026-12-22T00:00:00Z");
  const v4 = delivery(4, "Later summary", "2026-12-23T00:00:00Z");
  const target = { kind: "research", taskId: "task" };
  const view = nodes(TeamTaskVersionComparison({ target, delivery: v3, deliveries: [v4, v2, v1, v3] }));
  assert.equal(view.filter(node => node.type === "table").length, 1);
  assert.deepEqual(view.filter(node => node.type === "Markdown").map(node => node.props.text),
    ["Returned summary", "Current summary", "Check sources"]);
  assert.deepEqual(view.filter(node => node.type === "TaskDeliveryDownload").map(node => node.props.locator),
    ["exact-source-v2", "exact-source-v3"]);
  assert.ok(view.filter(node => node.type === "TaskDeliveryDownload").every(node => node.props.target === target && node.props.appearance === "version"));
});

test("handoff timeline orders actual submission and review instants across time zone offsets", () => {
  const v1 = { ...delivery(1, "", "2026-12-21T13:30:00+08:00"),
    review: { decision: "changes_requested", reviewerId: "reviewer", comment: "", at: "2026-12-21T14:00:00+08:00" } };
  const v2 = delivery(2, "", "2026-12-21T07:00:00Z");
  const view = nodes(TeamTaskHandoffs({ deliveries: [v1, v2] }));
  const instants = view.filter(node => node.type === "time").map(node => node.props.dateTime);
  assert.deepEqual(instants, [v2.submittedAt, v1.review.at, v1.submittedAt]);
});

test("a text-only receipt does not suggest downloading an absent original", () => {
  const receipt = { ...delivery(1, "Only text", "2026-12-21T00:00:00Z"), sources: [] };
  const view = nodes(TeamTaskVersionComparison({ target: { kind: "research", taskId: "task" }, delivery: receipt, deliveries: [receipt] }));
  assert.equal(view.some(node => node.type === "TaskDeliveryDownload"), false);
  assert.equal(view.some(node => node.type === "p" && /核对原件/.test(String(node.props.children))), false);
});
