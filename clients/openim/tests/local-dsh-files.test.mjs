import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildLocalDshRuntime } from '../../../integrations/deepseek-harness/desktop/build.mjs';

const require = createRequire(import.meta.url), client = fileURLToPath(new URL('../', import.meta.url));
const esbuild = createRequire(require.resolve('vite'))('esbuild');
const runtime = { exports: {} };
vm.runInNewContext(buildLocalDshRuntime(client).outputFiles[0].text, {module:runtime,exports:runtime.exports,require,Buffer,URL,TextEncoder,process,setTimeout,clearTimeout});
const preload = (await esbuild.build({entryPoints:[path.join(client,'electron/preload/localDsh.ts')],bundle:true,platform:'node',format:'cjs',external:['electron'],write:false})).outputFiles[0].text;

test('DSH file bridge accepts native Files and requires user activation for material selection and conversation file actions', async () => {
  class File { constructor(path) { this.path = path; } }
  for (const [main,protocol,hostname,enabled] of [[true,'http:','127.0.0.1',true],[false,'http:','127.0.0.1',false],[true,'https:','example.com',false]]) {
    const exposed={},calls=[],activation={isActive:false},subscribed=new Map(),events=[];
    vm.runInNewContext(preload,{File,Event,CustomEvent,window:{dispatchEvent:event=>events.push(event.type)},navigator:{userActivation:activation},process:{isMainFrame:main},location:{protocol,hostname},require:id=>{
      assert.equal(id,'electron');return{contextBridge:{exposeInMainWorld:(k,v)=>exposed[k]=v},ipcRenderer:{invoke:(...args)=>calls.push(args),on:(name,callback)=>subscribed.set(name,callback)},webUtils:{getPathForFile:f=>f.path||''}};
    }});
    assert.deepEqual(Object.keys(exposed).sort(),enabled?[
      '__DSH_ASSISTANT_COMPOSER__', '__DSH_ASSISTANT_DAYS__', '__DSH_CONVERSATION_FILES__', '__DSH_DIRECTORY_PICKER__', '__DSH_HOST_PATHS__',
      '__DSH_WORKBENCH_LITERATURE__', '__DSH_WORKBENCH_MATERIALS__', '__DSH_WORKBENCH_PANEL__',
    ]:[]);
    if(!enabled) continue;
    subscribed.get('dsh-workbench-literature-reset')();
    subscribed.get('dsh-workbench-panel-request')();
    subscribed.get('dsh-assistant-composer-files')(undefined, { files: [] });
    const deliverySession='acceptcat-job-html-fixture';
    subscribed.get('dsh-file-delivery-ready')(undefined, deliverySession);
    assert.deepEqual(events,['dsh-workbench-literature-reset','dsh-workbench-panel-request','dsh-assistant-composer-files','dsh-file-delivery-ready']);
    assert.equal(exposed.__DSH_HOST_PATHS__.pathFor(new File('C:\\public\\paper.pdf')),'C:\\public\\paper.pdf');
    assert.equal(exposed.__DSH_HOST_PATHS__.pathFor(new File()),'');
    assert.equal(exposed.__DSH_HOST_PATHS__.pathFor({path:'C:\\forged.pdf'}),'');
    await assert.rejects(exposed.__DSH_WORKBENCH_MATERIALS__.list({kind:'reference'}),/手动选择/);
    await assert.rejects(exposed.__DSH_WORKBENCH_MATERIALS__.read({kind:'reference',id:'synthetic'}),/手动选择/);
    await assert.rejects(exposed.__DSH_WORKBENCH_MATERIALS__.readMany({selections:[]}),/手动选择/);
    const conversation = exposed.__DSH_CONVERSATION_FILES__;
    for (const action of ['preview','reveal','open'])
      await assert.rejects(conversation.perform('delivery',deliverySession,7,action),/手动选择/);
    await assert.rejects(exposed.__DSH_ASSISTANT_DAYS__.record('20261208'),/手动选择/);
    assert.deepEqual(calls,[]);
    conversation.describe('delivery',deliverySession,7);
    conversation.describe('source',deliverySession,3);
    exposed.__DSH_WORKBENCH_PANEL__.report('research-slides');
    exposed.__DSH_WORKBENCH_PANEL__.report({ panel: 'research-slides', private: 'fixture' });
    assert.equal(exposed.__DSH_WORKBENCH_LITERATURE__.canRefresh,true);
    exposed.__DSH_WORKBENCH_LITERATURE__.listRecommendations({refresh:true,url:'https://forged.example',account:'other'});
    exposed.__DSH_WORKBENCH_LITERATURE__.listRecommendations({refresh:'true'});
    exposed.__DSH_WORKBENCH_LITERATURE__.listRecommendations();
    exposed.__DSH_ASSISTANT_COMPOSER__.saveDraft('acceptcat-document-session','token',1,'synthetic draft',10);
    activation.isActive=true;
    conversation.perform('delivery',deliverySession,7,'preview');
    conversation.perform('source',deliverySession,3,'reveal');
    conversation.perform('delivery',deliverySession,7,'open');
    exposed.__DSH_ASSISTANT_DAYS__.record('20261208');
    exposed.__DSH_DIRECTORY_PICKER__.pick();
    exposed.__DSH_WORKBENCH_MATERIALS__.list({kind:'template',extensions:['.pptx'],path:'forged'});
    exposed.__DSH_WORKBENCH_MATERIALS__.read({kind:'template',id:'selected',path:'forged'});
    exposed.__DSH_WORKBENCH_MATERIALS__.readMany({selections:[{kind:'reference',id:'other'}],path:'forged'});
    assert.deepEqual(JSON.parse(JSON.stringify(calls)),[
      ['dsh-conversation-file','delivery',deliverySession,7,'describe'],
      ['dsh-conversation-file','source',deliverySession,3,'describe'],
      ['dsh-workbench-panel-report','research-slides'],
      ['dsh-workbench-panel-report',null],
      ['dsh-workbench-literature-recommendations',true],
      ['dsh-workbench-literature-recommendations',false],
      ['dsh-workbench-literature-recommendations',false],
      ['dsh-assistant-composer-draft','acceptcat-document-session','token',1,'synthetic draft',10],
      ['dsh-conversation-file','delivery',deliverySession,7,'preview'],
      ['dsh-conversation-file','source',deliverySession,3,'reveal'],
      ['dsh-conversation-file','delivery',deliverySession,7,'open'],
      ['dsh-assistant-day-record','20261208'],
      ['local-dsh-pick-directory'],
      ['dsh-workbench-materials-list',{kind:'template',extensions:['.pptx']}],
      ['dsh-workbench-materials-read',{kind:'template',id:'selected'}],
      ['dsh-workbench-materials-read-many',{selections:[{kind:'reference',id:'other'}]}],
    ]);
  }
});

const managed = (await esbuild.build({entryPoints:[path.join(client,'electron/main/localDshManage.ts')],bundle:true,platform:'node',format:'cjs',write:false,external:['electron','./localDshRuntime'],
  plugins:[{name:'isolated-native-bridge',setup(build){
    build.onLoad({filter:/localFolderManage\.ts$/},()=>({contents:'export const authority=e=>({contents:e.sender});',loader:'js'}));
    build.onLoad({filter:/localDshAccount\.ts$/},()=>({contents:'export const dshAccount=()=>globalThis.fixtureAccount;export const createDshRelay=async()=>({baseURL:"http://127.0.0.1:1",secret:"synthetic",close:async()=>{}});',loader:'js'}));
    build.onLoad({filter:/taskDshManage\.ts$/},()=>({contents:'export const registerTaskDshBridge=()=>{};',loader:'js'}));
    build.onLoad({filter:/dshWorkbenchMaterials\.ts$/},()=>({contents:'export const registerDshWorkbenchMaterialBridge=connect=>globalThis.fixtureMaterials(connect);',loader:'js'}));
    // This fixture tests the frame/account boundary, not package installation.
    // The real bootstrap has separate filesystem/process tests in dsh-plugin.
    build.onLoad({filter:/dshPlugin\.ts$/},()=>({contents:`
      export const researchPlugin = { tarball: "fixture-plugin.tgz" };
      export const ensureResearchPlugin = async () => ({ changed: false });
      export const ensureTaskContextPlugin = async () => ({ changed: false });
      export const allowsPrivateWorkbenchMethods = async () => false;
    `,loader:'js'}));
  }}],
})).outputFiles[0].text;

test('the DSH main frame exclusively reads and refreshes the current account feed without leaking a late recommendation', async () => {
  const handlers=new Map();let view,valid=true,materials,hostUrl='http://app/#/dsh',afterPick=()=>{},selection={canceled:false,filePaths:['C:\\synthetic']},picks=0;
  const requests=[],events=[],hostEvents=[]; let accountChanged;
  const owner={isDestroyed:()=>false,removeBrowserView:()=>{}};
  const contents=Object.assign(new EventEmitter(),{getURL:()=>hostUrl,isDestroyed:()=>false,send:(...args)=>hostEvents.push(args)});
  class View {
    constructor(){view=this;let closed=false;const wc=this.webContents=Object.assign(new EventEmitter(),{isDestroyed:()=>closed,close:()=>{closed=true;},getURL:()=> 'http://127.0.0.1:1234/',loadURL:async()=>{},send:(...args)=>events.push(args),setWindowOpenHandler:()=>{},debugger:{attach:()=>{},sendCommand:async()=>{}}});wc.mainFrame={url:'http://127.0.0.1:1234/'};}
  }
  const account={identity:'synthetic',lease:'one',csrf:'synthetic-csrf',metadata:{enabled:true,fingerprint:'one',memberId:'member_A'},valid:async()=>{if(!valid)throw Error('expired');},
    watch: callback => { accountChanged=callback;return () => {accountChanged=undefined;}; },
    request: (route, method) => {
      const request=Object.assign(new EventEmitter(),{
        aborted:false, headers:{},
        setHeader(name,value){this.headers[name]=value;}, end(body){requests.push({route,method,request,body});}, abort(){this.aborted=true;},
      });
      return request;
    },
  };
  const mod={exports:{}};
  vm.runInNewContext(managed,{module:mod,exports:mod.exports,global:{pathConfig:{publicPath:client}},process,URL,AbortController,Buffer,setTimeout,clearTimeout,__dirname:path.join(client,'dist-electron/main'),fixtureAccount:account,fixtureMaterials:connect=>{materials=connect;},
    setInterval:()=>({unref(){}}),require:id=>id==='electron'?{
      nativeImage:{createFromPath:()=>({resize:()=>({toDataURL:()=>"data:image/png;base64,AA=="})})},
      app:{isPackaged:false,getAppPath:()=>client,getPath:()=>client,on:()=>{}},BrowserView:View,BrowserWindow:{fromWebContents:()=>owner},
      ipcMain:{handle:(k,v)=>handlers.set(k,v)},session:{fromPartition:()=>({setPermissionRequestHandler(){},setPermissionCheckHandler(){}})},
      dialog:{showOpenDialog:async()=>{picks++;afterPick();return selection;}},shell:{},
    }:id==='./localDshRuntime'?{
      prepareAccountProfile:async()=>'',dshBrowserCompatibility:'',
      allowedWorkbenchPanel:runtime.exports.allowedWorkbenchPanel,
      assistantLiteratureRoutes:runtime.exports.assistantLiteratureRoutes,
      LiteratureRecommendationFeed:runtime.exports.LiteratureRecommendationFeed,
      WorkbenchLiteratureRecommendationFeed:runtime.exports.WorkbenchLiteratureRecommendationFeed,
      LocalDshRuntime:class {state={phase:'stopped'};async start(){this.state.phase='running';return 'http://127.0.0.1:1234/';}async stop(){this.state.phase='stopped';}},
    }:require(id),
  });
  mod.exports.registerLocalDshBridge();const snapshot=await handlers.get('local-dsh-connect')({sender:contents});assert.equal(snapshot.error,undefined);
  const pick=handlers.get('local-dsh-pick-directory'),event=()=>({sender:view.webContents,senderFrame:view.webContents.mainFrame});
  const file=handlers.get('dsh-conversation-file');
  await assert.rejects(file(event(),'source','acceptcat-job-fixture',3,'C:/forged.docx'),/文件操作无效/);
  await assert.rejects(file({sender:view.webContents,senderFrame:{url:'http://127.0.0.1:1234/'}},'source','acceptcat-job-fixture',3,'open'),/连接已变化/);
  const report=handlers.get('dsh-workbench-panel-report');
  const state=()=>handlers.get('local-dsh-status')({sender:contents}).workbenchPanel;
  assert.deepEqual(events.shift(),['dsh-workbench-panel-request']);
  await assert.rejects(report({sender:contents,senderFrame:{url:'http://app/'}},'research-slides'),/页面已变化/);
  await assert.rejects(report({sender:view.webContents,senderFrame:{url:'http://127.0.0.1:1234/'}},'research-slides'),/页面已变化/);
  await report(event(),'research-slides');
  assert.equal(state().panelId,'research-slides');
  assert.equal(state().accountId,'member_A');
  assert.equal(hostEvents.at(-1)[0],'dsh-workbench-panel-changed');
  await report(event(),'research-unknown');
  assert.equal(state().panelId,undefined);
  assert.equal(state().accountId,undefined);
  await report(event(),'research-literature');
  await assert.rejects(pick({sender:contents,senderFrame:{url:'http://app/'}}),/连接已变化/);assert.equal(picks,0);
  await assert.rejects(pick({sender:view.webContents,senderFrame:{url:'http://127.0.0.1:1234/'}}),/连接已变化/);
  await assert.rejects(materials({sender:contents,senderFrame:{url:'http://app/'}}),/连接已变化/);
  await assert.rejects(materials({sender:view.webContents,senderFrame:{url:'http://127.0.0.1:1234/'}}),/连接已变化/);
  const authorized=await materials(event());
  assert.equal(authorized.account,account);
  assert.equal(authorized.hostEvent.sender,contents);
  hostUrl='http://app/#/chat';contents.emit('did-navigate-in-page',{},hostUrl,true);await assert.rejects(authorized.valid(),/连接已变化/);
  await assert.rejects(report(event(),'research-slides'),/连接已变化/);
  hostUrl='http://app/#/dsh';contents.emit('did-navigate-in-page',{},hostUrl,true);
  assert.deepEqual(events,[['dsh-workbench-literature-reset'],['dsh-workbench-panel-request']]);
  assert.equal(state().panelId,undefined);
  assert.equal(await pick(event()),'C:\\synthetic');
  selection={canceled:true,filePaths:[]};assert.equal(await pick(event()),undefined);
  const list=handlers.get('dsh-workbench-literature-recommendations');
  const unavailable={source:'unavailable',directions:[],items:[]};
  const simplify=value=>JSON.parse(JSON.stringify(value));
  assert.deepEqual(simplify(await list({sender:contents,senderFrame:{url:'http://app/'}})),unavailable);
  assert.deepEqual(simplify(await list({sender:view.webContents,senderFrame:{url:'http://127.0.0.1:1234/'}},true)),unavailable);
  hostUrl='http://app/#/chat';
  assert.deepEqual(simplify(await list(event(),true)),unavailable);
  hostUrl='http://app/#/dsh';
  assert.equal(requests.length,0);
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const respond=(request,data,statusCode=200)=>{
    const response=Object.assign(new EventEmitter(),{statusCode});
    request.emit('response',response);
    response.emit('data',Buffer.from(JSON.stringify({data})));
    response.emit('end');
  };
  const expected={id:'2502.12345',title:'Synthetic paper',authors:['Example Author'],summary:'Example abstract',reason:'Direction match'};
  const provenance={batchId:'internal-batch',messageId:'internal-message'};
  const paper={...expected,...provenance};
  const updatedAt='2026-11-01T00:00:00.000Z';
  const personalData={source:'personal',directions:['Learning theory'],items:[paper],updatedAt,...provenance};
  const personalProjection={source:'personal',directions:['Learning theory'],items:[expected],updatedAt};
  const legacyRoute='/api/v1/me/literature/recommendations';
  const workbenchRoute=legacyRoute+'/workbench';
  const personal=list(event(),{refresh:true,account:'forged',url:'https://forged.example'});
  await flush();
  assert.equal(requests[0].route,workbenchRoute);
  assert.equal(requests[0].method,'GET');
  assert.deepEqual(simplify(requests[0].request.headers),{Accept:'application/json','Cache-Control':'no-cache'});
  respond(requests[0].request,personalData);
  assert.deepEqual(simplify(await personal),personalProjection);

  const refresh=list(event(),true);
  await flush();
  const write=requests.at(-1);
  assert.equal(write.route,workbenchRoute);
  assert.equal(write.method,'POST');
  assert.equal(write.body,'{}');
  assert.deepEqual(simplify(write.request.headers),{
    Accept:'application/json','Cache-Control':'no-cache','Content-Type':'application/json',
    'X-CSRF-Token':'synthetic-csrf','Idempotency-Key':write.request.headers['Idempotency-Key'],
  });
  assert.match(write.request.headers['Idempotency-Key'],/^[a-f0-9-]{36}$/u);
  respond(write.request,{...personalData,stale:true,reason:'search_unavailable'});
  assert.deepEqual(simplify(await refresh),{...personalProjection,stale:true,reason:'search_unavailable'});

  const providerUnavailable=list(event(),true);
  await flush();
  const providerWrite=requests.at(-1);
  assert.notEqual(providerWrite.request.headers['Idempotency-Key'],write.request.headers['Idempotency-Key']);
  respond(providerWrite.request,{...unavailable,reason:'model_unavailable'});
  assert.deepEqual(simplify(await providerUnavailable),{...unavailable,reason:'model_unavailable'});

  const busy=list(event(),true);
  await flush();
  respond(requests.at(-1).request,undefined,429);
  await flush();
  assert.equal(requests.at(-1).route,workbenchRoute);
  assert.equal(requests.at(-1).method,'GET');
  respond(requests.at(-1).request,personalData);
  assert.deepEqual(simplify(await busy),{...personalProjection,stale:true,reason:'refresh_busy'});

  for(const [refresh,statusCode] of [[false,404],[true,405]]) {
    const legacy=list(event(),refresh);
    await flush();
    assert.equal(requests.at(-1).route,workbenchRoute);
    respond(requests.at(-1).request,undefined,statusCode);
    await flush();
    assert.equal(requests.at(-1).route,legacyRoute);
    assert.equal(requests.at(-1).method,'GET');
    respond(requests.at(-1).request,personalData);
    assert.deepEqual(simplify(await legacy),refresh
      ? {...personalProjection,stale:true,reason:'refresh_unsupported'}
      : personalProjection);
  }

  const late=list(event(),true);
  await flush();
  const oldWrite=requests.at(-1);
  const previousView=view;
  await report(event(),'research-contests');
  assert.equal(state().panelId,'research-contests');
  valid=false;accountChanged();
  await flush();
  assert.equal(previousView.webContents.isDestroyed(),true);
  assert.equal(oldWrite.request.aborted,true);
  await assert.rejects(authorized.valid(),/连接已变化/);

  valid=true;account.lease='two';account.identity='second';account.metadata.memberId='member_B';
  await handlers.get('local-dsh-connect')({sender:contents});
  assert.notEqual(view,previousView);
  assert.equal(state().panelId,undefined);
  await report(event(),'research-documents');
  assert.equal(state().accountId,'member_B');
  assert.equal(state().panelId,'research-documents');
  const team=list(event());
  await flush();
  respond(oldWrite.request,{source:'personal',directions:['Private direction'],items:[paper]});
  assert.deepEqual(simplify(await late),unavailable);
  const groupPaper={id:'2503.12345',title:'Synthetic group paper',authors:['Group Author']};
  respond(requests.at(-1).request,{source:'team',directions:['Shared direction'],items:[{...groupPaper,batchId:provenance.batchId}]});
  assert.deepEqual(simplify(await team),{source:'team',directions:['Shared direction'],items:[groupPaper]});

  const empty=list(event());
  await flush();
  respond(requests.at(-1).request,{source:'none',directions:[],items:[]});
  assert.deepEqual(simplify(await empty),{source:'none',directions:[],items:[]});

  selection={canceled:false,filePaths:['C:\\synthetic']};afterPick=()=>{valid=false;};await assert.rejects(pick(event()),/expired/);
});
