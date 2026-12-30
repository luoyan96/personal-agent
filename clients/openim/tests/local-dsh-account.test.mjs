import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer, request } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { buildLocalDshRuntime } from '../../../integrations/deepseek-harness/desktop/build.mjs';

const require = createRequire(import.meta.url), esbuild = createRequire(require.resolve('vite'))('esbuild');
const client = path.resolve(new URL('../', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const runtime = { exports: {} };
vm.runInNewContext(buildLocalDshRuntime(client).outputFiles[0].text, { module: runtime, exports: runtime.exports, require, process, Buffer,TextEncoder, URL, setTimeout, clearTimeout });
const compiled = await esbuild.build({ entryPoints: [new URL('../electron/main/localDshAccount.ts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')], bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['./localDshRuntime'],
  plugins: [{ name: 'native-boundary', setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const net = {};' }));
    build.onLoad({ filter: /localFolderManage\.ts$/ }, () => ({ contents: 'export function authority(){throw Error("not an IPC test")}' }));
    build.onLoad({ filter: /windowManage\.ts$/ }, () => ({ contents: 'export function getResearchServiceStatus(){throw Error("not an IPC test")}' }));
  } }],
});
const module = { exports: {} };
vm.runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === './localDshRuntime' ? runtime.exports : require(name), Buffer,TextEncoder, URL, setTimeout, clearTimeout });
const { createDshRelay } = module.exports;

test('loopback relay rejects browser-origin, wrong and non-ASCII tokens, restricts routes, fences accounts and closes sockets', async t => {
  let calls = 0, valid = true;
  const upstream = createServer((req, res) => {
    calls++; assert.equal(req.headers['x-csrf-token'], 'synthetic-csrf'); assert.equal(req.headers.authorization, undefined);
    const chunks = []; req.on('data', chunk => chunks.push(chunk)); req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks)); assert.equal(body.fingerprint, 'synthetic-version');
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: synthetic\n\n');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => upstream.close(r)));
  const relay = await createDshRelay({ metadata: { protocol: 'openai-completions', fingerprint: 'synthetic-version' }, csrf: 'synthetic-csrf',
    valid: async () => { if (!valid) throw Error('revoked') }, request: () => request({ host: '127.0.0.1', port: upstream.address().port, method: 'POST' }),
  });
  t.after(() => relay.close());
  const call = (headers = {}, suffix = '/v1/chat/completions') => fetch(relay.baseURL + suffix, { method: 'POST', headers: { authorization: 'Bearer ' + relay.secret, ...headers }, body: JSON.stringify({ model: 'synthetic', messages: [] }) });
  assert.equal((await call({ authorization: 'Bearer ' + 'é'.repeat(64) })).status, 401);
  assert.equal((await call({ origin: 'https://untrusted.example' })).status, 401);
  assert.equal((await call({ authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await call({}, '/other')).status, 404);
  assert.equal(calls, 0);
  const response = await call(); assert.equal(response.status, 200); assert.equal(await response.text(), 'data: synthetic\n\n');
  valid = false; assert.equal((await call()).status, 401); assert.equal(calls, 1);
  await relay.close(); await assert.rejects(call());
});

test('embedded workbench overrides the official DSH brand slots and supplies a real welcome label', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-brand-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const avatar = 'data:image/png;base64,fixture';
  await runtime.exports.prepareAccountProfile(home, {
    baseURL: 'http://127.0.0.1:1', model: 'fixture', protocol: 'openai-completions', maxTokens: 1000,
  }, avatar);
  const components = new Map();
  const projections = new Map();
  const brandSlots = new Set(['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark']);
  const element = (type, props) => ({ type, ...props });
  const window = { dispatchEvent() {}, __DSH_CONVERSATION_FILES__: { describe() {} }, __ModuleLoader__: {
    load({ factory }) {
      factory(() => ({ jsx: element, jsxs: element })).apply({
        uiConversation: { events: { register(definition) { projections.set(definition.kind, definition); } } },
        slots: {
          inject(name, callback) { callback()?.[Symbol.iterator]?.()?.next(); },
          register({ name, priority }, component) {
            if (brandSlots.has(name))
              assert.ok(priority < 0, 'brand must precede the built-in slot at priority zero');
            components.set(name, component);
          },
        },
        effect() {},
      });
    },
  } };
  vm.runInNewContext(readFileSync(path.join(home, 'acceptcat-task-context/client.mjs'), 'utf8'), { window, CustomEvent });
  assert.equal(components.get('sidebar.brand.mark')({ size: 24 }), null);
  assert.equal(components.get('sidebar.brand.name')().className, 'deepchat-sidebar-layout');
  const hero = components.get('conversation.hero.brand.mark')();
  assert.equal(hero.children.find(node => node.type === 'img').src, avatar);
  assert.ok(hero.children.some(node => node.type === 'span' && node.children.includes('？')));
  const renderDelivery = components.get('conversation.chat.turnTail');
  const sessionId = 'acceptcat-job-html-fixture';
  const turn = { end: { seq: 7, data: { reason: { kind: 'completed' } } } };
  assert.equal(renderDelivery({ sessionId: 'acceptcat-unrelated', turn }), null);
  assert.equal(renderDelivery({ sessionId, turn: {} }), null);
  const delivery = renderDelivery({ sessionId, turn });
  assert.equal(delivery.sessionId, sessionId);
  assert.equal(delivery.seq, turn.end.seq);
  const projection=projections.get('deepchat-conversation-source');
  const event={ type:'user/message', surfaceOp:'append', seq:3, data:{
    id:'input_3',source:{kind:'user',rpcId:'request_3'},
    content:[{type:'text',text:'以下为 DeepChat 当前工作上下文。\n[{"kind":"platform"}]\n本次要求：改海报标题。'}],
  } };
  const match=projection.match['user/message'];
  assert.equal(match(event)?.id,'input_3');
  assert.equal(match({...event,data:{...event.data,content:[]}})?.id,'input_3');
  assert.equal(match({...event,data:{...event.data,source:{kind:'runtime-context'}}}),null);
  assert.equal(match({...event,surfaceOp:'replace'}),null);
  const start={event,location:{kind:'turn'}};
  const state=projection.start({},start);
  const node=projection.buildViewNode({key:'item-3',id:'input_3',state,start});
  const renderSource=components.get('conversation.chat.node');
  assert.equal(renderSource({sessionId:'unmanaged-session',node}),null);
  assert.equal(renderSource({sessionId,node}).seq,event.seq);
  const events = [];
  const tools = components.get('sidebar.panellist.actions')({
    entries: [
      { id: 'research-slides', label: 'PPT 工作台', active: false },
      { id: 'research-ip', label: '专利与软著', active: true },
      { id: 'independent-plugin', label: '其他插件', active: false },
    ],
    onDismiss: () => events.push('dismiss'),
    onOpen: id => events.push(id),
  });
  assert.deepEqual(Array.from(tools, row => row.children), ['专利与软著']);
  assert.equal(tools[0].current, true);
  tools[0].onSelect();
  assert.deepEqual(events, ['dismiss', 'research-ip']);
});

test('installed extension reports the documented native panel snapshot and unsubscribes on disposal', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-panel-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await runtime.exports.prepareAccountProfile(home, {
    baseURL: 'http://127.0.0.1:1', model: 'fixture', protocol: 'openai-completions', maxTokens: 1000,
  });
  const installed = path.join(home, 'acceptcat-task-context');
  const manifest = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'));
  const events = new Map(), reports = [], cleanups = [];
  let activePanelId = 'research-slides', onChange;
  const window = {
    __DSH_WORKBENCH_PANEL__: { report: async id => { reports.push(id); } },
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: name => events.delete(name),
    dispatchEvent() {},
    __ModuleLoader__: { load({ factory }) {
      const plugin = factory(() => ({}));
      assert.ok(plugin.inject.includes('layout'));
      plugin.apply({
        effect: run => cleanups.push(run()),
        slots: { inject() {} },
        layout: { panelInfo: {
          getSnapshot: () => ({ activePanelId }),
          subscribe: callback => { onChange = callback; return () => { onChange = undefined; }; },
        } },
      });
    } },
  };
  vm.runInNewContext(readFileSync(path.join(installed, 'client.mjs'), 'utf8'), { window, CustomEvent });
  onChange();
  activePanelId = 'research-literature'; onChange();
  events.get('dsh-workbench-panel-request')();
  activePanelId = null; onChange();
  assert.deepEqual(reports, ['research-slides', 'research-literature', 'research-literature', null]);
  cleanups.forEach(cleanup => cleanup());
  assert.equal(onChange, undefined);
  assert.equal(events.has('dsh-workbench-panel-request'), false);
});

test('managed account overlay preserves user plugins and contains only a credential reference', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-profile-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const client = path.resolve(new URL('../', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
  const built = buildLocalDshRuntime(client), runtime = { exports: {} };
  vm.runInNewContext(built.outputFiles[0].text, { module: runtime, exports: runtime.exports, require, process, Buffer,TextEncoder, URL, setTimeout, clearTimeout });
  writeFileSync(path.join(home, 'cordis.patch.yml'), 'synthetic user plugin settings');
  const file = await runtime.exports.prepareAccountProfile(home, { baseURL: 'http://127.0.0.1:4321', model: 'synthetic-model', protocol: 'openai-completions', maxTokens: 8192 });
  const entries = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(entries[0].config.providers.acceptcat.displayName, 'DeepChat');
  assert.equal(entries[0].config.providers.acceptcat.models[0].name, 'synthetic-model · DeepChat');
  assert.equal(entries[0].config.providers.acceptcat.apiKeyEnv, 'ACCEPTCAT_DSH_TOKEN');
  assert.equal(entries[0].config.providers.acceptcat.retryPolicy.maxRetries, 0);
  assert.equal(entries[1].config.provider, 'acceptcat');
  assert.equal(readFileSync(path.join(home, 'cordis.patch.yml'), 'utf8'), 'synthetic user plugin settings');
  for (const [provider, model, contextWindow] of [
    ['deepseek', 'deepseek-flash', 1048576], ['deepseek', 'deepseek-v4-pro', 1048576],
    ['qwen', 'deepseek-flash', 65536], ['deepseek', 'unknown-future-model', 65536],
  ]) {
    await runtime.exports.prepareAccountProfile(home, { provider, model, baseURL: 'http://127.0.0.1:4321', protocol: 'anthropic-messages', maxTokens: 8192 });
    const configured = JSON.parse(readFileSync(file, 'utf8'))[0].config.providers.acceptcat;
    assert.equal(configured.defaultContextWindow, contextWindow);
    assert.equal(configured.models[0].contextWindow, contextWindow);
    assert.equal(configured.models[0].maxTokens, 8192);
    const overlay = JSON.parse(readFileSync(file, 'utf8'));
    const native = overlay.find(entry => entry.id === 'llm-deepseek');
    if (provider === 'deepseek' && model !== 'unknown-future-model') {
      assert.equal(native.config.apiKeyEnv, 'ACCEPTCAT_DSH_TOKEN');
      assert.equal(native.config.baseURL, 'http://127.0.0.1:4321');
      assert.deepEqual(native.config.models, [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow, maxTokens: 8192 },
        { id: 'deepseek-v4-pro', name: 'DeepSeek Pro', contextWindow, maxTokens: 8192 },
      ]);
      assert.deepEqual(configured.models.map(entry => entry.id), [model]);
      assert.equal(native.config.thinking, undefined); // DSH owns effort semantics/defaults.
      assert.deepEqual(overlay.find(entry => entry.id === 'agent-default-model').config, { provider: 'deepseek-official', model });
      assert.equal(overlay.find(entry => entry.id === 'session-log-deepseek').config.enabled, false);
      assert.equal(overlay.find(entry => entry.id === 'plugin-package-inventory-deepseek').config.enabled, false);
    } else assert.equal(native, undefined);
  }
});

test('a custom namespaced model uses only the OpenAI loopback profile', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-custom-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const model = 'vendor/deepseek-v4-pro';
  const metadata = runtime.exports.LocalDshConfiguration.parse({
    memberId: 'synthetic-member', enabled: true, provider: 'custom', model,
    protocol: 'openai-completions', fingerprint: 'custom-version', maxTokens: 8192,
  });
  const upstreamBodies = [];
  const upstream = createServer((req, res) => {
    assert.equal(req.url, '/api/v1/local-dsh/completion');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['x-csrf-token'], 'synthetic-csrf');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      upstreamBodies.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const relay = await createDshRelay({
    metadata, csrf: 'synthetic-csrf', valid: async () => {},
    request: (url, method) => request({ host: '127.0.0.1', port: upstream.address().port, path: url, method }),
  });
  t.after(relay.close);
  const overlay = await runtime.exports.prepareAccountProfile(home, { ...metadata, baseURL: relay.baseURL });
  const serialized = readFileSync(overlay, 'utf8');
  const entries = JSON.parse(serialized);
  const profile = entries.find(entry => entry.id === 'llm-pi-ai').config.providers.acceptcat;
  assert.equal(profile.api, 'openai-completions');
  assert.equal(profile.baseURL, relay.baseURL + '/v1');
  assert.equal(profile.apiKeyEnv, 'ACCEPTCAT_DSH_TOKEN');
  assert.deepEqual(profile.models.map(entry => entry.id), [model]);
  assert.equal(entries.some(entry => entry.id === 'llm-deepseek'), false);
  assert.deepEqual(entries.find(entry => entry.id === 'agent-default-model').config, { provider: 'acceptcat', model });
  assert.equal(serialized.includes(relay.secret), false);
  const body = { model, messages: [{ role: 'user', content: 'Synthetic greeting' }], stream: true, max_tokens: 8192 };
  const response = await fetch(profile.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + relay.secret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'data: [DONE]\n\n');
  assert.deepEqual(upstreamBodies, [{ fingerprint: metadata.fingerprint, protocol: metadata.protocol, request: body }]);
});

test('Anthropic relay accepts the bundled SDK beta messages route without allowing other operations or queries', async t => {
  const received = [];
  const upstream = createServer((req, res) => {
    assert.equal(req.url, '/api/v1/local-dsh/completion');
    assert.equal(req.headers['x-csrf-token'], 'synthetic-csrf');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => upstream.close(r)));
  const relay = await createDshRelay({ metadata: { protocol: 'anthropic-messages', fingerprint: 'synthetic-version' }, csrf: 'synthetic-csrf',
    valid: async () => {}, request: (url, method) => request({ host: '127.0.0.1', port: upstream.address().port, path: url, method }),
  });
  t.after(() => relay.close());
  const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'Synthetic greeting' }], stream: true, max_tokens: 8192 };
  const call = (route, key = relay.secret) => fetch(relay.baseURL + route, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await call('/v1/messages?beta=true', 'wrong')).status, 401);
  for (const route of ['/v1/messages/count_tokens?beta=true', '/v1/messages/batches', '/v1/chat/completions', '/v1/messages?beta=false', '/v1/messages?beta=true&url=https://example.com', '/v1/messages?beta=true&beta=true'])
    assert.equal((await call(route)).status, 404, route);
  assert.equal(received.length, 0);
  for (const route of ['/v1/messages', '/v1/messages?beta=true']) {
    const response = await call(route);
    assert.equal(response.status, 200, route);
    assert.match(await response.text(), /message_stop/);
  }
  assert.equal(received.length, 2);
  for (const envelope of received) assert.deepEqual(envelope, { fingerprint: 'synthetic-version', protocol: 'anthropic-messages', request: body });
});
