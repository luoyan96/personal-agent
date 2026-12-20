import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/research/usePersonalPriorities.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture() {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, clock = 0, nextTimer = 0, dirty = false;
  const state = { generation: 1, cardRevision: "one", calls: 0, reads: 0, status: "unavailable", entries: new Map([["one", { cardId: "one", version: 0, stale: true }]]) };
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(value) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value };
      return [slots[index].value, (next) => { slots[index].value = typeof next === "function" ? next(slots[index].value) : next; dirty = true; }];
    },
    useRef(value) { const index = cursor++; return slots[index] ||= { current: value }; },
    useEffect(callback, deps) {
      const index = cursor++;
      if (equal(slots[index]?.deps, deps)) return;
      const old = slots[index];
      slots[index] = { deps };
      effects.push(() => { old?.cleanup?.(); slots[index].cleanup = callback(); });
    },
  };
  const refresh = async () => { state.reads++; };
  const imports = {
    react,
    "./api": { researchApi: async (name) => {
      assert.equal(name, "refreshPersonalPriorities");
      state.calls++;
      if (state.pending) return state.pending;
      return { data: { status: state.status, remaining: state.status === "updated" ? 0 : 1 } };
    } },
    "./usePersonalOperation": { usePersonalOperation: () => {
      const generation = state.generation;
      return { generation, scope: String(generation), capture: () => ({ isCurrent: () => state.generation === generation }) };
    } },
    "./useResearchRead": { useResearchRead: () => ({ data: { entries: state.entries }, loading: false, error: "", refresh, invalidate() {} }) },
    "./read-errors": { transientReadFailure() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, require: (name) => imports[name], AbortController,
    Date: { now: () => clock }, document: { visibilityState: "visible" },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval(callback, ms) { const id = ++nextTimer; timers.set(id, { callback, ms, at: clock + ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  });
  const render = () => {
    dirty = false;
    cursor = 0;
    state.result = module.exports.usePersonalPriorities(true, state.cardRevision);
    effects.splice(0).forEach((effect) => effect());
  };
  const settle = async () => {
    for (let i = 0; i < 12; i++) { await Promise.resolve(); if (dirty) render(); }
  };
  const advance = async (ms) => {
    clock += ms;
    for (const timer of [...timers.values()]) if (timer.at <= clock) { timer.at = clock + timer.ms; timer.callback(); }
    await settle();
  };
  return { state, render, settle, advance, close: () => slots.forEach((slot) => slot?.cleanup?.()) };
}

test("unavailable automatic classification pauses until a task needs a new classification or the user retries", async (t) => {
  const f = fixture(); t.after(f.close);
  f.render(); await f.settle();
  assert.equal(f.state.calls, 1);
  assert.match(f.state.result.status.label, /AI 分类暂不可用/);
  await f.advance(120_000);
  assert.equal(f.state.calls, 1);
  assert.equal(f.state.reads, 2); // One acknowledged refresh, one 30-second metadata interval.

  f.state.entries = new Map([...f.state.entries, ["two", { cardId: "two", version: 0, stale: true }]]);
  f.state.cardRevision = "two";
  f.render(); await f.settle();
  assert.equal(f.state.calls, 2);
  await f.state.result.classify(); await f.settle();
  assert.equal(f.state.calls, 3);
});

test("a late classification result cannot establish the next account's status", async (t) => {
  const f = fixture(); t.after(f.close);
  let finish;
  f.state.pending = new Promise((resolve) => { finish = resolve; });
  f.render(); await f.settle();
  assert.equal(f.state.result.status.running, true);
  f.state.generation++;
  f.state.entries = new Map();
  f.render(); await f.settle();
  finish({ data: { status: "updated", remaining: 0 } });
  await f.settle();
  assert.equal(f.state.result.status, undefined);
  assert.equal(f.state.reads, 0);
  await f.state.result.classify();
  assert.equal(f.state.calls, 1);
});
