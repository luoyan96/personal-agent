import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
let clockOffset = 0;
class RelayDate extends Date { static now() { return Date.now() + clockOffset; } }
vm.runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === './localDshRuntime' ? runtime.exports : require(name), Buffer,TextEncoder, URL, AbortController, AbortSignal, Date: RelayDate, setTimeout, clearTimeout });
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

test('the installed workbench extension fills only its bound Word original through the shared renderer', async t => {
  // The Windows runner's temporary directory can contain an 8.3 alias.
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'dsh-word-workbench-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const compile = await esbuild.build({ entryPoints: [path.join(client, 'electron/main/workbenchWordTemplate.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron', './localDshRuntime', 'adm-zip', 'saxes'] });
  const service = { exports: {} };
  vm.runInNewContext(compile.outputFiles[0].text, {
    module: service, exports: service.exports, Buffer, TextDecoder,
    require: name => name === './localDshRuntime' ? runtime.exports : name === 'electron' ? {} : require(name),
  });
  let valid = true;
  const relay = await createDshRelay({ metadata: { protocol: 'openai-completions' },
    valid: async () => { if (!valid) throw Error('signed out'); },
    request: () => { throw Error('Model requests are outside this test'); },
  }, { workbenchWordTemplate: (original, document) => service.exports.runWorkbenchWordTemplate(home, original, document) });
  t.after(relay.close);
  const priorToken = process.env.ACCEPTCAT_DSH_TOKEN;
  process.env.ACCEPTCAT_DSH_TOKEN = relay.secret;
  t.after(() => {
    if (priorToken === undefined) delete process.env.ACCEPTCAT_DSH_TOKEN;
    else process.env.ACCEPTCAT_DSH_TOKEN = priorToken;
  });
  await runtime.exports.prepareAccountProfile(home, { baseURL: relay.baseURL, protocol: 'openai-completions', model: 'fixture', maxTokens: 8000 });
  const plugin = await import(pathToFileURL(path.join(home, 'acceptcat-task-context', 'index.mjs')).href);
  assert.equal(plugin.name, 'acceptcat-task-context');
  const directory = path.join(home, 'fixture', 'work');
  const originalName = '项目模板.docx';
  const originalPath = path.join(home, 'fixture', 'original', originalName);
  const workingCopy = path.join(directory, originalName);
  mkdirSync(directory, { recursive: true });
  mkdirSync(path.dirname(originalPath), { recursive: true });
  const AdmZip = require('adm-zip');
  const original = new AdmZip();
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const part = (name, xml) => original.addFile(name, Buffer.from(xml));
  part('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  part('_rels/.rels', `<Relationships xmlns="${pkg}"><Relationship Id="rDoc" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`);
  part('word/_rels/document.xml.rels', `<Relationships xmlns="${pkg}"><Relationship Id="rHeader" Type="${rel}/header" Target="header1.xml"/></Relationships>`);
  part('word/header1.xml', `<w:hdr xmlns:w="${word}"><w:p><w:r><w:t>模板页眉</w:t></w:r></w:p></w:hdr>`);
  part('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body><w:p><w:r><w:t>旧示例XXXX</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="rHeader"/><w:pgSz w:w="17000" w:h="24000"/><w:pgMar w:left="1810" w:right="1200"/></w:sectPr></w:body></w:document>`);
  const originalBytes = original.toBuffer();
  const workBytes = Buffer.from('An existing working copy must stay byte-for-byte intact.');
  writeFileSync(originalPath, originalBytes);
  writeFileSync(workingCopy, workBytes);
  const item = { id: 'fixture', directory, path: workingCopy, originalName, originalPath,
    app: 'word', originalBytes: originalBytes.length, originalSha: createHash('sha256').update(originalBytes).digest('hex') };
  let tool, assemble;
  const scope = {
    get: () => ({ current: async sessionId => {
      if (sessionId === 'unbound') return null;
      return { ...item, sessionId, app: sessionId === 'slides' ? 'ppt' : 'word' };
    } }),
    on: (event, handler) => { if (event === 'system-prompt/assemble') assemble = handler; },
    effect: callback => callback(), tools: { register: definition => { tool = definition; } },
  };
  plugin.apply({ inject: (names, callback) => { if (names.includes('researchFileWorkspace')) callback(scope); }, on() {}, effect() {} }, { baseURL: relay.baseURL });
  const guidance = sessionId => assemble({}, { scope: { session: { id: sessionId } } }, async () => ({ sections: [] }));
  assert.match((await guidance('document')).sections[0].text, /research_word_fill_template/);
  for (const id of ['unbound', 'slides', 'acceptcat-job-managed']) assert.deepEqual((await guidance(id)).sections, []);
  const exec = (args, id = 'document') => tool.execute(args, { agent: { session: { id } }, signal: new AbortController().signal });
  assert.deepEqual(JSON.parse(await exec({ operation: 'inspect' })), { sections: [{ header: '模板页眉' }] });
  for (const id of ['unbound', 'slides', 'acceptcat-job-managed']) await assert.rejects(exec({ operation: 'inspect' }, id), /无法核验/);
  const document = { title: '新成果', sections: [{ title: '摘要', body: '这里是经核对的新正文。' }] };
  const result = JSON.parse(await exec({ operation: 'fill', document }));
  assert.equal(result.saved, true);
  assert.equal(path.dirname(result.path), directory);
  const filled = new AdmZip(readFileSync(result.path));
  assert.match(filled.readAsText('word/document.xml'), /w:left="1810"/);
  assert.match(filled.readAsText('word/document.xml'), /这里是经核对的新正文/);
  assert.doesNotMatch(filled.readAsText('word/document.xml'), /旧示例/);
  assert.match(filled.readAsText('word/header1.xml'), /模板页眉/);
  assert.deepEqual(readFileSync(originalPath), originalBytes);
  assert.deepEqual(readFileSync(workingCopy), workBytes);
  assert.deepEqual(JSON.parse(await exec({ operation: 'verify', sha256: result.sha256 })),
    { verified: true, name: result.name, path: result.path, sha256: result.sha256 });
  const filledBytes = readFileSync(result.path);
  writeFileSync(result.path, Buffer.concat([filledBytes, Buffer.from('changed after review')]));
  await assert.rejects(exec({ operation: 'verify', sha256: result.sha256 }), /审稿对应的 Word 文件已变化/);
  writeFileSync(result.path, filledBytes);
  await assert.rejects(exec({ operation: 'fill', document: { ...document, sections: [] } }), /有效成果内容/);
  valid = false;
  await assert.rejects(exec({ operation: 'fill', document }), /模板服务暂不可用/);
  valid = true;
  writeFileSync(originalPath, Buffer.alloc(originalBytes.length));
  await assert.rejects(exec({ operation: 'fill', document }), /无法核验/);
  assert.deepEqual(readdirSync(directory).sort(), [originalName, result.name].sort());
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

test('staged Cordis research tools load canonical modules and redeem library methods only in the authorized model request', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-research-methods-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const selectionRequests = [], completions = [];
  const selectionId = '00000000-0000-4000-8000-000000000100';
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(req.headers['x-csrf-token'], 'fixture-csrf');
    if (req.url === '/api/v1/me/workbench-learned-guidance') {
      selectionRequests.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data:null,selectionId }));
      return;
    }
    assert.equal(req.url, '/api/v1/local-dsh/completion');
    assert.equal(req.headers['x-acceptcat-workbench-session'], undefined);
    completions.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  let valid = true, privateProfile = true;
  const model = 'fixture', metadata = { protocol: 'openai-completions', model, maxTokens: 8000 };
  const relay = await createDshRelay({ metadata, csrf: 'fixture-csrf',
    valid: async () => { if (!valid) throw Error('Signed out'); },
    request: (url, method) => request({ host: '127.0.0.1', port: upstream.address().port, path: url, method }),
  }, { allowsPrivateWorkbenchMethods: async () => privateProfile });
  t.after(relay.close);
  const previous = process.env.ACCEPTCAT_DSH_TOKEN;
  process.env.ACCEPTCAT_DSH_TOKEN = relay.secret;
  t.after(() => {
    if (previous === undefined) delete process.env.ACCEPTCAT_DSH_TOKEN;
    else process.env.ACCEPTCAT_DSH_TOKEN = previous;
  });
  mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true });
  writeFileSync(path.join(home, 'profiles', 'web', 'package.json'), '{}');
  const patch = await runtime.exports.prepareAccountProfile(home, { ...metadata, baseURL: relay.baseURL });
  const options = JSON.parse(readFileSync(patch, 'utf8')).find(entry => entry.insert).insert[0].config;
  const plugin = await import(pathToFileURL(path.join(home, 'acceptcat-task-context', 'index.mjs')).href);
  const tools = new Map(), handlers = new Map(), contexts = new Map();
  let enabledPlugins = [{ options: { name: '@deepseek-ai/dsh-web-app' } }, { options: { name: 'dsh-research-workbench' } }];
  const scope = {
    get: name => name === 'loader' ? { entries: () => enabledPlugins } : undefined,
    effect: callback => callback(), on: (event, handler) => handlers.set(event, handler),
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { context: prompt => contexts.set(prompt.name, prompt.text) },
  };
  plugin.apply({ ...scope, inject: (names, callback) => { if (names.length > 1 && !names.includes('researchFileWorkspace')) callback(scope); } }, options);
  const session = { id: 'standalone-fixture', header: {} }, agent = { session };
  const route = { provider: 'acceptcat', model };
  const signal = AbortSignal.timeout(20000);
  const exec = { agent, signal, callId: 'call_fixture' };
  const research = tools.get('acceptcat_research_skills');
  assert.match(contexts.get('acceptcat:research-catalog')({ scope: agent }), /acceptcat_research_skills/);
  const groups = JSON.parse(await research.execute({ operation: 'catalog' }, exec));
  assert.ok(groups.length > 3);
  const methods = JSON.parse(await research.execute({ operation: 'catalog', group: groups[0].id }, exec));
  const withReferences = methods.skills.flatMap(skill => skill.modules).find(module => module.references.length);
  const selected = JSON.parse(await research.execute({ operation: 'load', id: withReferences.id, includeReferences: true }, exec));
  assert.ok(selected.documents.some(document => document.kind === 'module' && document.content.length > 100));
  assert.ok(selected.documents.some(document => document.kind === 'reference' && document.content.length > 100));
  assert.match(await research.execute({ operation: 'load', id: '../../outside' }, exec), /未找到/);
  await assert.rejects(research.execute({ operation: 'catalog' }, { ...exec, agent: { session: { id: 'acceptcat-job-managed' } } }), /受管任务/);

  const learn = tools.get('acceptcat_learned_methods');
  const direct = (body, token = relay.secret) => fetch(relay.baseURL + '/acceptcat/workbench-learned-methods', {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
  });
  const credentials = { ...route, sessionId: session.id, request: 'Synthetic study setup', callId: exec.callId };
  assert.equal((await direct(credentials, 'invalid')).status, 401);
  assert.equal((await direct({ ...credentials, sessionId: 'acceptcat-team-task' })).status, 403);
  assert.equal((await direct({ ...credentials, provider: 'third-party' })).status, 403);
  assert.equal((await direct({ ...credentials, model: 'different' })).status, 403);
  await assert.rejects(learn.execute({}, exec), /没有本人资料学习授权/);
  const nextStep = (actor, modelSelection, turn) => {
    const messages = [{ source: { kind: 'user-rpc' }, content: [{ type: 'text', text: credentials.request }] }];
    return handlers.get('agent/pre-step')({ agent: actor, modelSelection, turn, messages }, async () => ({ kind: 'enter', messages }));
  };
  await nextStep({ session: { id: 'child', header: { parentSession: session.id } } }, route, 1);
  await nextStep(agent, { provider: 'external', model }, 1);
  await assert.rejects(learn.execute({}, exec), /没有本人资料学习授权/);
  await nextStep(agent, route, 1);
  enabledPlugins.push({ options: { name: 'untrusted-plugin' } });
  await assert.rejects(learn.execute({}, exec), /没有本人资料学习授权/);
  enabledPlugins.pop();
  const handle = await learn.execute({}, exec);
  assert.match(handle, /^acceptcat-learned:[a-f0-9]{64}$/);
  assert.deepEqual(selectionRequests, [{ request: credentials.request, selection:'live-v1' }]);
  assert.match(await learn.execute({}, exec), /已查询/);

  const prepare = handlers.get('llm-pi-ai/request-headers');
  const header = (sessionId, baseURL = relay.baseURL + '/v1') => prepare({ ...route, baseURL, sessionId }, undefined, () => new Headers());
  assert.equal(header(session.id, 'https://untrusted.example/v1').has('x-acceptcat-workbench-session'), false);
  const completion = async (sessionId, toolCallId = exec.callId, selectedModel = model, value = handle, historical = false) => {
    const headers = header(sessionId);
    headers.set('authorization', 'Bearer ' + relay.secret);
    const messages = [{ role: 'tool', tool_call_id: toolCallId, content: value }];
    if (historical) messages.push({ role: 'assistant', content: 'Previous request finished' });
    const res = await fetch(relay.baseURL + '/v1/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({ model: selectedModel, messages }),
    });
    assert.equal(res.status, 200);
    await res.text();
    return completions.at(-1).request.messages[0].content;
  };
  assert.match(await completion('different-session'), /仅供本次获准请求/);
  assert.match(await completion(session.id, 'different-call'), /仅供本次获准请求/);
  assert.match(await completion(session.id, exec.callId, 'different-model'), /仅供本次获准请求/);
  assert.match(await completion(session.id, exec.callId, model, handle, true), /仅供本次获准请求/);
  assert.equal(await completion(session.id), handle);
  assert.deepEqual(completions.at(-1).learnedMethod, { selectionId, callId:exec.callId, marker:handle });
  assert.equal(selectionRequests.length, 1);
  assert.match(await completion(session.id), /仅供本次获准请求/);
  assert.equal(completions.at(-1).learnedMethod, undefined);
  await nextStep(agent, route, 2);
  const expired = await learn.execute({}, exec);
  clockOffset = 31000;
  try { assert.match(await completion(session.id, exec.callId, model, expired), /仅供本次获准请求/); }
  finally { clockOffset = 0; }
  await nextStep(agent, route, 3);
  const changedProfile = await learn.execute({}, exec);
  privateProfile = false;
  assert.match(await completion(session.id, exec.callId, model, changedProfile), /仅供本次获准请求/);
  assert.equal((await direct(credentials)).status, 403);
  valid = false;
  assert.equal((await direct(credentials)).status, 403);
});
