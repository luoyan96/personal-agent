import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

async function load(file) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
    {
      module,
      exports: module.exports,
      require: (name) => {
        throw Error("Unexpected import: " + name);
      },
    },
    { filename: file },
  );
  return module.exports;
}

const { workbenchView, teamProjectView, personalTaskTitle } = await load(
  "../src/research/workbench-view.ts",
);

test("the workbench defaults to tasks and supports the full history page", () => {
  const initial = workbenchView(new URLSearchParams());
  // Fields are compared one by one: the module is evaluated in another context,
  // so its objects do not share this realm's prototype.
  assert.equal(initial.tab, "tasks");
  assert.equal(initial.planId, undefined);
  assert.equal(initial.requestId, undefined);
  assert.equal(initial.filter, "all");
  assert.equal(initial.layout, "list");
  assert.equal(workbenchView(new URLSearchParams(), "matrix").layout, "matrix");
  assert.equal(workbenchView(new URLSearchParams("layout=list"), "matrix").layout, "list");
  assert.equal(workbenchView(new URLSearchParams("layout=matrix")).layout, "matrix");
  assert.equal(workbenchView(new URLSearchParams("category=completed"), "matrix").layout, "list");
  assert.equal(workbenchView(new URLSearchParams("category=completed&layout=week"), "matrix").layout, "list");
  assert.equal(workbenchView(new URLSearchParams("view=tasks&layout=list")).layout, "list");
  assert.equal(workbenchView(new URLSearchParams("view=team")).layout, "list");
  assert.equal(workbenchView(new URLSearchParams("view=team&layout=week")).layout, "week");
  assert.equal(workbenchView(new URLSearchParams("view=team")).tab, "team");
  const history = workbenchView(new URLSearchParams("view=history&plan=plan_demo"));
  assert.equal(history.tab, "history");
  assert.equal(history.planId, "plan_demo");
  assert.equal(
    workbenchView(new URLSearchParams("view=tasks&category=completed")).filter,
    "completed",
  );
});

test("saved planning links resolve to history with the exact linked record", () => {
  const planning = workbenchView(new URLSearchParams("view=planning"));
  assert.equal(planning.tab, "history");

  const plan = workbenchView(new URLSearchParams("view=tasks&plan=plan_abc123"));
  assert.equal(plan.tab, "history");
  assert.equal(plan.planId, "plan_abc123");

  const request = workbenchView(
    new URLSearchParams("view=tasks&planning=request_xyz789"),
  );
  assert.equal(request.tab, "history");
  assert.equal(request.requestId, "request_xyz789");
});

test("a team view stays selected, and junk ids are ignored", () => {
  const team = workbenchView(new URLSearchParams("view=team&plan=plan_abc123"));
  assert.equal(team.tab, "team");
  assert.equal(team.planId, "plan_abc123");
  assert.equal(teamProjectView(new URLSearchParams("view=team")), "tree");
  assert.equal(teamProjectView(new URLSearchParams("view=team&projectView=allocation")), "allocation");
  assert.equal(teamProjectView(new URLSearchParams("view=team&projectView=dependencies")), "dependencies");
  assert.equal(teamProjectView(new URLSearchParams("view=team&projectView=unknown")), "tree");

  const junk = workbenchView(new URLSearchParams("view=tasks&plan=not an id"));
  assert.equal(junk.planId, undefined);
  assert.equal(junk.tab, "tasks");
});

test("the task menu offers both creation paths and existing plan links still resolve", async () => {
  const page = await readFile(
    new URL("../src/research/DesktopWorkbench.tsx", import.meta.url),
    "utf8",
  );
  const primary = page.match(/aria-label="任务视图"[\s\S]*?options=\{\[([\s\S]*?)\]\}/)?.[1] ?? "";
  assert.deepEqual(Array.from(primary.matchAll(/label: "([^"]+)"/g), match => match[1]), ["我的任务", "课题组项目", "四象限"]);
  assert.match(page, /key: "archive", label: "全部已结束任务"/);
  assert.match(page, /key: "week", label: "周安排"/);
  assert.match(page, /key: "plans", label: "计划记录"/);
  assert.match(page, /<PlanningHistory/);
  assert.doesNotMatch(page, /label: "计划"/);
  assert.doesNotMatch(page, /label: "定时"/);
  assert.match(page, /新建课题组任务/);
  assert.match(page, /新建个人任务/);
  assert.match(page, /<Dropdown/);
  assert.doesNotMatch(page, /PlanningAgent|继续计划讨论/);
  assert.doesNotMatch(page, /label: "和个人助理讨论"/);
  assert.match(page, /disabled: !teamCreationAvailable/);
  assert.match(page, /teamTreeAvailable = teamCreationAvailable && availability\.supports\(68\)/);
  assert.match(page, /treeAvailable=\{teamTreeAvailable\}/);
  assert.match(page, /key === "personal" \|\| key === "research"/);
  assert.match(page, /researchApi\("createPersonalWorkTask"/);
  assert.match(page, /researchApi\("createPlan"/);
  assert.match(page, /researchApi\("confirmPlan"/);
  assert.match(page, /aria-label="任务目标"/);
  assert.doesNotMatch(page, /aria-label="任务名称"/);
});

test("a personal task name comes from its first sentence", () => {
  assert.equal(personalTaskTitle("把上周的实验数据整理成一张表"), "把上周的实验数据整理成一张表");
  assert.equal(
    personalTaskTitle("整理实验数据。顺便画两张图。"),
    "整理实验数据",
  );
  assert.equal(personalTaskTitle("- 1. 写一份组会报告\n细节以后再说"), "写一份组会报告");
  assert.equal(personalTaskTitle("\n\n  先看文献  \n再写综述"), "先看文献");
  // A short fragment before the full stop stays whole instead of becoming "好".
  assert.equal(personalTaskTitle("好。"), "好");
  assert.equal(personalTaskTitle("").length, 0);
  assert.equal(personalTaskTitle("长".repeat(100)).length, 60);
});
