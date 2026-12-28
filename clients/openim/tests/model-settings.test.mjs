import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import * as contracts from "@research-agent-platform/contracts";
import ts from "typescript";

const source = await readFile(new URL("../src/research/ModelSettings.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const fallback = { id: "fallback", name: "备用", provider: "deepseek", model: "deepseek-flash", enabled: true, isDefault: false, version: 1 };
const primary = { id: "primary", name: "日常", provider: "qwen", model: "qwen-plus", enabled: true, isDefault: true, hasApiKey: true, version: 3 };
const maskedKey = "test••••last";
const nodes = (node) => Array.isArray(node) ? node.flatMap(nodes) :
  node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];

function fixture({ configurations = [fallback, primary], embedded = true } = {}) {
  const settings = { configurations, version: 4, platformEnabled: true, defaultConfigurationId: configurations.find(c => c.isDefault)?.id };
  const response = { data: settings };
  const actor = { actor: { member: { id: "synthetic" } }, generation: 1 };
  const store = Object.assign(select => select(actor), { getState: () => actor });
  const slots = [], effects = [], writes = [];
  let cursor = 0, closed = false;
  const memo = (value, deps) => {
    const index = cursor++;
    const previous = slots[index];
    if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return previous;
    return slots[index] = { deps, value };
  };
  const useEffect = (effect, deps) => {
    if (memo(effect, deps).value === effect) effects.push(effect);
  };
  const jsx = (type, props) => ({ type, props });
  const imports = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
      },
      useRef(initial) { return slots[cursor++] ??= { current: initial }; },
      useCallback: (callback, deps) => memo(callback, deps).value,
      useEffect, useLayoutEffect: useEffect,
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    antd: { Button: "Button", Input: { Password: "Password" }, Modal: "Modal" },
    "@ant-design/icons": {},
    "@research-agent-platform/contracts": contracts,
    "./store": { useResearchStore: store },
    "./model-settings.scss": {},
    "./SettingsDisclosure": {},
    "./ModelChecks": {},
    "./useResearchRead": {
      useResearchRead: (_read, key, enabled) => ({
        data: !enabled ? undefined : key.startsWith("personal-models:") ? response :
          { data: { configurationId: primary.id, version: settings.configurations.find(c => c.id === primary.id)?.version, apiKeyPreview: maskedKey } },
        refresh: async () => {},
      }),
    },
    "./api": {
      supportsCustomPersonalModels: () => true,
      researchApi: async (route, request) => {
        if (route === "personalModels") return response;
        writes.push({ route, request });
        assert.equal(route, "updatePersonalModel");
        const saved = { ...primary, model: request.body.model, version: primary.version + 1 };
        settings.configurations = [fallback, saved];
        return { data: saved };
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, require: name => imports[name] });
  function render() {
    cursor = 0;
    const tree = module.exports.ModelSettings({ open: !closed, embedded, onClose: () => { closed = true; } });
    const pending = effects.splice(0);
    pending.forEach(effect => effect());
    return pending.length ? render() : nodes(tree);
  }
  return {
    field: label => render().find(node => node.props["aria-label"] === label)?.props,
    button: label => render().find(node => node.type === "Button" && node.props.children === label)?.props,
    writes,
    get closed() { return closed; },
  };
}

test("the settings page directly edits the saved default, discards unsaved changes, and only sends editable model fields", async () => {
  const f = fixture();
  assert.equal(f.button("编辑模型"), undefined);
  assert.equal(f.field("配置名称").value, primary.name);
  assert.equal(f.field("默认用于日常 Agent 聊天").checked, true);
  assert.equal(f.field("已保存的 API Key").value, maskedKey);
  f.button("更换").onClick();
  f.field("模型 API Key").onChange({ target: { value: "synthetic-unsaved-key" } });
  f.field("模型").onChange("qwen-unsaved");
  f.button("取消").onClick();
  assert.equal(f.field("模型").value, primary.model);
  assert.equal(f.field("模型 API Key"), undefined);
  assert.equal(f.field("已保存的 API Key").value, maskedKey);
  assert.equal(f.closed, false);
  assert.deepEqual(f.writes, []);

  f.field("模型").onChange("qwen-updated");
  f.button("保存").onClick();
  await new Promise(resolve => setImmediate(resolve));
  const { route, request } = f.writes[0];
  assert.equal(route, "updatePersonalModel");
  assert.equal(request.params.id, primary.id);
  assert.equal(request.body.expectedVersion, primary.version);
  assert.equal(request.body.model, "qwen-updated");
  assert.equal(Object.hasOwn(request.body, "apiKey"), false);
  assert.equal(f.writes.length, 1);
  assert.equal(f.field("模型").value, "qwen-updated");
});

test("the first model still starts blank and selected as default, and cancel closes the empty editor", () => {
  const f = fixture({ configurations: [] });
  assert.equal(f.field("配置名称").value, "");
  assert.equal(f.field("模型").value, contracts.personalModelProviderPresets.deepseek.models[0]);
  assert.equal(f.field("默认用于日常 Agent 聊天").checked, true);
  f.button("取消").onClick();
  assert.equal(f.closed, true);
  assert.deepEqual(f.writes, []);
});

test("the model settings modal can still enter and leave its editor", () => {
  const f = fixture({ embedded: false });
  assert.equal(f.field("配置名称"), undefined);
  f.button("编辑模型").onClick();
  assert.equal(f.field("配置名称").value, primary.name);
  f.button("取消").onClick();
  assert.equal(f.field("配置名称"), undefined);
  assert.equal(f.closed, false);
});
