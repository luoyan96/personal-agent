import test from 'node:test';import assert from 'node:assert/strict';
import {createRequire} from 'node:module';import {mkdtemp,writeFile}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';import{fileURLToPath}from'node:url';
const require=createRequire(import.meta.url),{build}=createRequire(require.resolve('vite/package.json'))('esbuild');
const dir=await mkdtemp(path.join(tmpdir(),'acceptcat-service-version-')),src=fileURLToPath(new URL('../src/research/',import.meta.url));
await writeFile(path.join(dir,'entry.ts'),`export * from ${JSON.stringify(path.join(src,'api.ts'))};export * from ${JSON.stringify(path.join(src,'service-version.ts'))};export * from ${JSON.stringify(path.join(src,'workspace-availability.ts'))};`);
await build({entryPoints:[path.join(dir,'entry.ts')],outfile:path.join(dir,'entry.cjs'),bundle:true,platform:'node',format:'cjs',define:{'import.meta.env.VITE_RESEARCH_MODE':'true'},plugins:[{name:'synthetic-profile',setup(b){b.onResolve({filter:/^@\/utils\/storage$/},()=>({path:'storage',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export async function clearIMProfile(){}'}))}}]});
const api=require(path.join(dir,'entry.cjs'));
const session={data:{member:{id:'synthetic_A',labId:'synthetic_lab',displayName:'Synthetic',publicExpertise:[],availability:null,visibleCommitments:[],version:1},csrfToken:'synthetic_csrf',expiresAt:'2027-10-07T00:00:00.000Z',isLabManager:false,spaceKind:'personal'}};
test('only a successful schema-validated API response can establish the public service version',async t=>{
 const old=globalThis.fetch,window=globalThis.window;t.after(()=>{globalThis.fetch=old;globalThis.window=window});globalThis.window={dispatchEvent(){}};
 assert.equal(api.getServiceVersion(),undefined);
 assert.equal(api.getScopedMemorySupport(),undefined);
 assert.equal(api.supportsClosedTopicResume(),false);
 globalThis.fetch=async()=>Response.json({data:{}},{headers:{'X-Contract-Version':'0.49.0'}});
 await assert.rejects(api.researchApi('session'));assert.equal(api.getServiceVersion(),undefined);
 globalThis.fetch=async()=>Response.json(session,{headers:{'X-Contract-Version':'0.45.0'}});
 await api.researchApi('session');assert.equal(api.getServiceVersion(),'0.45.0');
 globalThis.fetch=async()=>Response.json({error:{code:'UNAUTHORIZED',message:'no',requestId:'synthetic_req'}},{status:401,headers:{'X-Contract-Version':'0.49.0'}});
 await assert.rejects(api.researchApi('session'));assert.equal(api.getServiceVersion(),'0.45.0');
 globalThis.fetch=async()=>Response.json(session,{headers:{'X-Contract-Version':'invalid'}});
 await api.researchApi('session');assert.equal(api.getServiceVersion(),'0.45.0');
});

test('scoped memory is negotiated independently of the workbench jobs version', async t => {
 const oldFetch = globalThis.fetch;
 t.after(() => { globalThis.fetch = oldFetch; });
 globalThis.fetch = async () => Response.json(session, { headers: { 'X-Contract-Version': '0.60.0' } });
 await api.researchApi('session');
 assert.equal(api.hasAssistantWorkbenchJobs(), true);
 assert.equal(api.getScopedMemorySupport(), false);

 const versionHeaders = { 'X-Contract-Version': '0.61.0' };
 const featureHeaders = { ...versionHeaders, [api.scopedMemoryHeader]: 'files-v1' };
 globalThis.fetch = async () => Response.json(session, { headers: versionHeaders });
 await api.researchApi('session');
 assert.equal(api.hasAssistantWorkbenchJobs(), true);
 assert.equal(api.getScopedMemorySupport(), false);

 const seen = [];
 const off = api.subscribeServiceVersion(() => seen.push(api.getScopedMemorySupport()));
 t.after(off);
 globalThis.fetch = async () => Response.json(session, { headers: featureHeaders });
 await api.researchApi('session');
 assert.equal(api.getScopedMemorySupport(), true);
 globalThis.fetch = async () => Response.json({ data: {} }, { headers: versionHeaders });
 await assert.rejects(api.researchApi('session'));
 assert.equal(api.getScopedMemorySupport(), true);
 globalThis.fetch = async () => Response.json({ data: { status: 'ok', contractVersion: '0.61.0' } });
 await api.readWorkspaceAvailability();
 assert.equal(api.getScopedMemorySupport(), false);
 assert.deepEqual(seen, [true, false]);
});
test('valid version changes notify once, malformed data cannot erase compatibility and subscriptions clean up',()=>{
 const seen=[],off=api.subscribeServiceVersion(()=>seen.push(api.getServiceVersion()));
 api.observeServiceVersion('0.44.0');api.observeServiceVersion('0.44.0');
 for(const invalid of[null,'unknown','0.044.0','0.44','0.44.0 suffix','1'.repeat(41)])api.observeServiceVersion(invalid);
 assert.deepEqual(seen,['0.44.0']);api.observeServiceVersion('0.45.0');assert.deepEqual(seen,['0.44.0','0.45.0']);off();api.observeServiceVersion('0.43.0');assert.equal(seen.length,2);
});

test('closed-topic resume follows the service version with the same topic list response', async t => {
 const oldFetch = globalThis.fetch;
 t.after(() => { globalThis.fetch = oldFetch; });
 const topic = {
  id: 'closed_topic',
  assistantId: 'test_assistant',
  title: 'Completed test topic',
  titleStatus: 'final',
  summary: 'Synthetic topic',
  state: 'closed',
  origin: 'owner',
  version: 2,
  lastActiveAt: '2026-11-26T00:00:00.000Z',
  updatedAt: '2026-11-26T00:00:00.000Z',
 };
 const list = { data: [topic], nextCursor: null };
 for (const [version, expected] of [['0.51.0', false], ['0.52.0', true], ['0.53.0', true], ['0.51.0', false]]) {
  globalThis.fetch = async () => Response.json(list, { headers: { 'X-Contract-Version': version } });
  assert.deepEqual(await api.researchApi('assistantTopics', { query: { assistantId: topic.assistantId } }), list);
  assert.equal(api.supportsClosedTopicResume(), expected, version);
 }
});

test('custom personal models are negotiated from validated settings and keep idempotent credential writes', async t => {
 const oldFetch = globalThis.fetch;
 t.after(() => { globalThis.fetch = oldFetch; api.clearResearchSession(); });
 api.clearResearchSession();
 const header = 'X-AcceptCat-Personal-Models';
 const headers = { 'X-Contract-Version': '0.75.0', [header]: 'custom-v1' };
 const endpoint = '/api/v1/me/model-configurations';
 const settings = { data: { configurations: [], version: 0, platformEnabled: true, defaultConfigurationId: null, source: 'unconfigured', legacyLabAvailable: false } };

 globalThis.fetch = async () => Response.json({ data: {} }, { headers });
 await assert.rejects(api.researchApi('personalModels'));
 assert.equal(api.supportsCustomPersonalModels(), false);
 globalThis.fetch = async (url, options) => {
  assert.equal(url, endpoint);
  assert.equal(options.headers[header], 'custom-v1');
  return Response.json(settings, { headers });
 };
 await api.researchApi('personalModels');
 assert.equal(api.supportsCustomPersonalModels(), true);

 const body = { name: 'Synthetic', provider: 'custom', model: 'vendor/synthetic',
  baseUrl: 'https://models.example.com/v1', enabled: true, apiKey: 'synthetic-original-key' };
 const { apiKey: _, ...publicFields } = body;
 const config = { data: { ...publicFields, id: 'synthetic_config', version: 1, hasApiKey: true, isDefault: true,
  createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z' } };
 const writes = [];
 globalThis.fetch = async (url, options) => {
  if (url === '/api/v1/auth/session') return Response.json(session);
  assert.equal(url, endpoint);
  assert.equal(options.headers[header], 'custom-v1');
  writes.push({ key: options.headers['Idempotency-Key'], body: JSON.parse(options.body) });
  if (writes.length === 1) throw Error('synthetic connection loss');
  return Response.json(config, { status: 201, headers });
 };
 await assert.rejects(api.researchApi('createPersonalModel', { body }), { code: 'NETWORK_ERROR' });
 await api.researchApi('createPersonalModel', { body: { ...body, apiKey: 'synthetic-replacement-key' } });
 assert.deepEqual(await api.researchApi('createPersonalModel', { body }), config);
 assert.equal(writes[0].key, writes[2].key);
 assert.notEqual(writes[1].key, writes[0].key);
 assert.equal(writes[2].body.apiKey, body.apiKey);

 globalThis.fetch = async () => Response.json(settings);
 await api.researchApi('personalModels');
 assert.equal(api.supportsCustomPersonalModels(), false);
});
