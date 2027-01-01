import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildLocalDshRuntime } from '../../../integrations/deepseek-harness/desktop/build.mjs';
import { libraryFixture } from './helpers/team-library.mjs';
const require = createRequire(import.meta.url), client = fileURLToPath(new URL('../', import.meta.url));
const accountIdentity = 'a'.repeat(64);
const esbuild = createRequire(require.resolve('vite'))('esbuild');
const bundled = await esbuild.build({ entryPoints: [path.join(client, 'electron/main/taskDshManage.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['electron', './localDshRuntime', '@research-agent-platform/research-skills/import', 'adm-zip', 'pdfjs-dist/*', 'web-streams-polyfill/dist/ponyfill.js'],
  plugins: [{ name: 'isolated-window-authority', setup(build) {
    build.onLoad({filter:/teamLibraryManage\.ts$/},()=>({contents:'export const teamLibraryContext=e=>globalThis.teamLibraryFixture(e);',loader:'js'}));
    build.onLoad({ filter: /desktopAccount\.ts$/ }, () => ({
      contents: "export const desktopAccountIdentity=(_service,id)=>id; export const desktopCredentials=async()=>null;",
      loader: 'js',
    }));
    build.onLoad({ filter: /localFolderManage\.ts$/ }, () => ({
      contents: "export const authority=e=>({contents:e.sender}); export { parseLocalDocument as parseIsolatedLocalDocument } from '../utils/localFolderParser';",
      resolveDir: path.join(client, 'electron', 'main'), loader: 'js',
    }));
  } }],
});
const runtimeCode = buildLocalDshRuntime(client).outputFiles[0].text;
async function fixture(t, library, kind = "research", {
  scopedMemory = false, legacySetup = false, instruction, downloadOnly = false, modernWorkingFiles=false,
  title = instruction ? '文档修改' : 'Synthetic task', goal = instruction || 'Local work',
  contractVersion = modernWorkingFiles ? '0.78.0' : '0.38.0',
  workbenchGuidance, draftChatReceipt = false,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acceptcat-material-bridge-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'work'));
  const target = {kind,taskId:'synthetic-task'}, handlers = new Map(), timers=[];
  let hash = `#/workbench?task=synthetic-task&taskKind=${kind}`, picker = {canceled:false,filePaths:[path.join(root,'work')]};
  let valid = true, owned = true, scope = 'lab_shared', running = false, sessionId;
  let duringPicker = () => {}, duringDownload = () => {}, uploads = 0, original, newerOriginal;
  const downloadSizes=[], submissions=[];
  let fileDeliverySupported=true;
  let deliveryMode=false, collectionVersion=1, canSubmit=true, loseSubmit=false, conflictUpload=false, duringCollection=()=>{};
  let job, setup, knownChatSource, execution, workDirectory, permission = 'workspace-write', summaryOnly = false;
  let workbenchReady = true;
  const setupRequests = [], createdSessions = [];
  const events = [], prompts = [], blocked = [], uploaded = [], ticks = [];
  const selectedSessions = [], composerFiles = [];
  const nativeHistory = new Map(), fileResults = new Map();
  const revealed = [], opened = [];
  let shellError = '';
  const requests = [];
  const rejectsSetupProtocol = url => legacySetup &&
    (url.includes('originals=chat-v2') || legacySetup === true && url.includes('originals=chat-v1'));
  const respond = (resolve, headers = {}, status = 200) => {
    const req = new EventEmitter();req.setHeader = () => {};req.abort = () => {};
    req.end = body => queueMicrotask(() => {
      try { const res=new EventEmitter();res.statusCode=status;res.headers=headers;req.emit('response',res);const value=resolve(body);res.emit('data',Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value)));res.emit('end'); }
      catch(e){req.emit('error',e);}
    });return req;
  };
  const electron = {
    app:{getPath:()=>root,getAppPath:()=>client},BrowserWindow:{fromWebContents:()=>({})},ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},
    dialog:{showOpenDialog:async()=>{duringPicker();return picker;},showSaveDialog:async()=>{duringPicker();return {canceled:false,filePath:path.join(root,'saved.pptx')};}},
    shell:{openPath:async file=>{opened.push(file);revealed.push(file);return shellError;},showItemInFolder:file=>revealed.push(file)},
    net:{request:()=>respond(raw=>{
      const {method,payload}=JSON.parse(raw),args=payload.args.request;
      let value={};
      if(method==='session/projections')value=sessionId===args.sessionId||nativeHistory.has(args.sessionId)?{kind:'sequenced',asOfSeq:(nativeHistory.get(args.sessionId)??events).at(-1)?.seq || 0,values:{permissions:{currentValue:permission},workingDirectory:workDirectory}}:null;
      if(method==='workspace/create'){workDirectory=args.path;value={workspace:{workspaceId:'local'}};}
      if(method==='session/create'){sessionId=args.sessionId;createdSessions.push(sessionId);value={sessionId};}
      if(method==='session/events')value={cursor:args.throughSeq,records:(nativeHistory.get(args.address.sessionId)??events)
        .filter(event=>event.seq<=args.throughSeq&&(args.beforeSeq===undefined||event.seq<args.beforeSeq)).map(event=>({event})),hasMore:false};
      if(method==='session/state')value={cursor:(nativeHistory.get(args.sessionId)??events).at(-1)?.seq??-1,running,pendingInput:[],queue:[]};
      if(method==='session/prompt'){prompts.push(args);running=true;}
      return{result:{ok:true,value}};
    })},
  };
  const runtime={exports:{}};
  vm.runInNewContext(runtimeCode,{module:runtime,exports:runtime.exports,require,process,Buffer,TextEncoder,TextDecoder,URL,setTimeout,clearTimeout,
    setInterval:(fn,ms)=>{const id=setInterval(fn,ms);timers.push(id);ticks.push(fn);return id;},clearInterval});
  t.after(()=>timers.forEach(clearInterval));
  const mod={exports:{}};
  vm.runInNewContext(bundled.outputFiles[0].text,{module:mod,exports:mod.exports,teamLibraryFixture:()=>library,require:id=>id==='electron'?electron:id==='./localDshRuntime'?runtime.exports:require(id),process,Buffer,TextEncoder,TextDecoder,URL,URLSearchParams,AbortSignal,setTimeout,clearTimeout},
    {importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  const account={metadata:{memberId:'member_A'},identity:accountIdentity,lease:'one',csrf:'synthetic',valid:async()=>{if(!valid)throw Error('expired');},request:url=>respond(raw=>{
    requests.push(url);
    const body=raw ? JSON.parse(raw) : undefined;
    if(url==='/api/v1/research-library/collections'&&body){duringCollection();deliveryMode=true;return{data:{id:'collection',name:body.name,scope:body.scope,taskIds:body.taskIds,owned:true,version:1}};}
    if(url.endsWith('/deliverables') || url.endsWith('/result')){submissions.push(body);if(loseSubmit){loseSubmit=false;throw Error('response lost');}if(body.workbenchRequestId)job.status='awaiting_review';return{data:{id:'delivery'}};}
    if(url==='/api/v1/health/ready')return{data:{status:'ok',contractVersion}};
    if(modernWorkingFiles&&url==='/api/v1/work/todos')return{data:{id:target.taskId}};
    if(modernWorkingFiles&&url===`/api/v1/work/tasks/${target.kind}/${target.taskId}/files`)return{data:{files:[],canWrite:true}};
    if(url==='/api/v1/tasks/synthetic-task')return{data:{task:{title:'Synthetic task',goal:'Local work',version:1,allowedActions:canSubmit?['submit']:[]},deliverables:submissions.map(item=>({sources:item.sources}))}};
    if(url.startsWith('/api/v1/me/workbench-jobs'))return{data:job&&!job.authorizationRequired&&!['awaiting_review','blocked'].includes(job.status)?[{taskId:target.taskId,requestId:job.requestId}]:[]};
    if(rejectsSetupProtocol(url))return {error:{code:'VALIDATION_ERROR'}};
    if(url.startsWith('/api/v1/me/workbench-setups?'))return {data:setup&&!job&&(!setup.workspaceReady||setup.source||setup.chatSource)?[{taskId:target.taskId,requestId:setup.requestId}]:[]};
    if(url.split('?')[0].endsWith('/workbench-setup')){
      setupRequests.push(body);
      assert.equal(body.requestId,setup.requestId);
      if(body.action==='ready'){
        assert.equal(body.claimToken,setup.claimToken);
        setup.workspaceReady=true;
        if(body.sourceSha256){assert.equal(body.sourceSha256,(setup.source||setup.chatSource).sha256);delete setup.source;delete setup.chatSource;}
      }
      return {data:setup};
    }
    if(url.endsWith('/workbench-setup/chat-original')&&body){
      assert.deepEqual(body,{requestId:setup.requestId,claimToken:setup.claimToken,deviceId:setupRequests[0].deviceId});
      assert.equal(setup.workspaceReady,true);
      return original;
    }
    if(knownChatSource&&url.split('?')[0].endsWith(`/workbench-setup/chat-original/${knownChatSource.messageId}`))return {data:knownChatSource};
    if(url.endsWith('/workbench-job/blocked')){blocked.push(body);job.status='blocked';return{data:job};}
    if(url.endsWith('/workbench-learned-guidance') && workbenchGuidance) {
      assert.equal(body.researchSkills, 'catalog-v1');
      assert.equal(body.requestId, job.requestId);
      assert.equal(body.deviceId, execution.deviceId);
      return workbenchGuidance;
    }
    if(url==='/api/v1/work/tasks/synthetic-task')return{data:{id:target.taskId,title,goal,version:1,createdAt:'2026-12-08T12:00:00',summaryOnly,fileDeliverySupported,workbenchJob:job,allowedActions:canSubmit?['submit']:[],
      result:fileResults.get('fixture-word-result')?.result ?? (submissions.length?{sources:submissions.at(-1).sources||[]}:null),
      ...(instruction&&{owner:{contactId:'synthetic-owner'},conversationId:'assistant-chat',sourceConversationId:'assistant-chat',sourceMessageId:'document-request'}),
      ...(draftChatReceipt&&{agentContactId:'assistant-agent',turnId:'task-intake'})}};
    if(url==='/api/v1/chat/conversations/assistant-chat/messages/document-request/details')return {data:{version:1,withdrawn:false,
      message:{id:'document-request',conversationId:'assistant-chat',origin:'human',senderContactId:'synthetic-owner',text:instruction,resources:[]}}};
    const resultMessage=/^\/api\/v1\/chat\/conversations\/assistant-chat\/messages\/([^/]+)\/(details|project-notice\?workbench=result-v2)$/.exec(url);
    if(resultMessage){
      const [,id,endpoint]=resultMessage,receipt=fileResults.get(id);
      if(!receipt)return{data:null};
      return {data:endpoint==='details'
        ? {withdrawn:receipt.withdrawn??false,message:{id,conversationId:'assistant-chat',senderContactId:'assistant-agent',...receipt.message}}
        : receipt.failed ? {kind:'workbench_failure',taskId:target.taskId}
        : {kind:receipt.result?'result':'workbench_result',taskId:target.taskId,receipt:{sources:[receipt.source]}}};
    }
    const deliveredFile=/^\/api\/v1\/research-library\/files\/(fixture-(?:v[12]|word-(?:source|result)|output))(?:\/content\?)?/.exec(url);
    if(deliveredFile){
      const value=fileResults.get(deliveredFile[1]);
      if(url.includes('/content?'))return value.bytes;
      return{data:{file:{status:'available'},versions:[{...value.metadata}]}};
    }
    if(url===`/api/v1/work-context/personal/${target.taskId}`)return{data:{platform:{version:'test',content:'Synthetic rule'},scopes:[],records:[],privateMemoryAllowed:scopedMemory}};
    if(url.startsWith('/api/v1/work-execution/')){
      if(url.endsWith('/claim')){if(!execution)execution={...body,id:'exec-test',actorId:'member_A',phase:'claimed',deadlineAt:new Date(Date.now()+180000).toISOString()};return {data:execution};}
      if(url.endsWith('/report')){execution={...execution,phase:body.phase};return {data:execution};}
      return{data:{execution}};
    }
    if(url.includes('/collections?'))return{data:[{id:'collection',name:'Synthetic',owned,scope:deliveryMode?'task_scoped':scope,taskIds:['synthetic-task'],version:collectionVersion,status:'available'}]};
    if(url==='/api/v1/research-library/files/file' && original)return{data:{file:{status:'available'},versions:[original, newerOriginal].filter(Boolean).map((bytes,index)=>({version:index+1,filename:'saved.pptx',mediaType:'application/octet-stream',byteLength:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}))}};
    if(url.startsWith('/api/v1/research-library/files/file/content')){const q=new URL('http://fixture'+url).searchParams,bytes=q.get('version')==='2'?newerOriginal:original;if(!q.has('offset'))return bytes;const offset=Number(q.get('offset')),length=Number(q.get('length'));downloadSizes.push(length);duringDownload(offset,length);return bytes.subarray(offset,offset+length);}
    if(url==='/api/v1/research-library/files/large-source')return{data:{file:{status:'available'},versions:[{version:1,filename:'large-source.pptx',byteLength:original.length,sha256:createHash('sha256').update(original).digest('hex')}]}};
    if(url.startsWith('/api/v1/research-library/files/large-source/content')){const q=new URL('http://fixture'+url).searchParams,offset=Number(q.get('offset')),length=Number(q.get('length'));downloadSizes.push(length);return original.subarray(offset,offset+length);}
    if(url.endsWith('/collections/collection/files')){if(conflictUpload){conflictUpload=false;collectionVersion++;throw Object.assign(Error('collection changed'),{code:'VERSION_CONFLICT'});}uploads++;uploaded.push(body);collectionVersion++;return{data:{id:'file',version:1,sha256:body?.contentBase64?createHash('sha256').update(Buffer.from(body.contentBase64,'base64')).digest('hex'):'a'.repeat(64),extraction:'original_only'}};}
    return{data:{}};
  },scopedMemory?{'x-acceptcat-scoped-memory':'files-v1'}:{},rejectsSetupProtocol(url)?400:200)};
  const connection={account,session:{},origin:'http://127.0.0.1:1',get workbenchReady(){return workbenchReady;}};
  const hooks = mod.exports.registerTaskDshBridge(async()=>{
    if(downloadOnly)throw Error('Model not configured');
    return connection;
  },
    async (sessionId, composer) => selectedSessions.push({ sessionId, composer }),
    (sessionId, files) => composerFiles.push({ sessionId, files }),
    undefined, undefined, async () => connection);
  const event={sender:{getURL:()=>`http://fixture/${hash}`}};
  const invoke=(name,...args)=>handlers.get(name)(event,...args);
  const call=(name,...args)=>invoke(name,target,...args);
  return {root,call,invoke,requests,submissions,uploads:()=>uploads,revealed,opened,shellFailure:value=>{shellError=value;},
    downloadSizes,selectedSessions,composerFiles,nativeHistory,fileResults,
    conversationFile:(kind,session,seq,action,confirm=account.valid)=>hooks.conversationFile(event,connection,kind,session,seq,action,confirm),
    worker:{
    grant:value=>job={...value}, permission:value=>permission=value, ready:value=>{workbenchReady=value;}, workDirectory:()=>workDirectory,
    summaryOnly:value=>{summaryOnly=value;},
    execution:value=>{execution={...execution,...value};},
    failedDraft:async (requestId, bytes) => {
      const store = new runtime.exports.DshTaskWorkspace(path.join(root, 'task-workspaces', accountIdentity),
        async () => { throw Error('Draft display does not use DSH'); }, account.valid);
      const directory = path.join(store.root, 'assistant-jobs', target.taskId);
      await fs.mkdir(directory, { recursive: true });
      const deviceId = await runtime.exports.localDeviceId(store.root);
      const sessionId = 'acceptcat-job-failed-draft';
      execution = { actorId: 'member_A', deviceId, requestId, phase: 'failed' };
      await fs.writeFile(path.join(store.root, runtime.exports.taskKey(target) + '.json'), JSON.stringify({
        ...target, directory, deviceId, sources: [], sessionId, assistantManaged: true, lastRequestId: requestId,
      }));
      return { deviceId, ...await store.recordAssistantWordDraft(target, sessionId, requestId,
        '合成草稿.docx', bytes, 'd'.repeat(64), 'e'.repeat(64), async () => {}) };
    },
    setup:value=>{setup={...value};if(value.chatSource)knownChatSource=value.chatSource;}, setupRequests, createdSessions,
    pass:(id='member_A')=>invoke('local-dsh-run-pending-assistant-workbench-jobs',id),
    save:doc=>hooks.taskOutput(sessionId,doc), sources:()=>hooks.taskSources(sessionId), context:()=>hooks.taskContext(sessionId),
    tick:async()=>{ticks.forEach(fn=>fn());const end=Date.now()+3000;while(execution?.phase!=='finished'&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,10));},
    prompts, blocked, uploaded,
    finish:(requestId)=>{events.push({type:'turn/start',seq:1,data:{turn:1}},{type:'user/message',seq:2,data:{source:{kind:'user',rpcId:requestId}}},
      {type:'user/message',seq:3,data:{source:{kind:'runtime-context'}}},
      {type:'turn/end',seq:4,data:{turn:1,reason:{kind:'completed'}}});running=false;},
  },set:values=>{if('fileDeliverySupported'in values)fileDeliverySupported=values.fileDeliverySupported;if('conflictUpload'in values)conflictUpload=values.conflictUpload;if('duringCollection'in values)duringCollection=values.duringCollection;if('canSubmit'in values)canSubmit=values.canSubmit;if('loseSubmit'in values)loseSubmit=values.loseSubmit;if('original'in values)original=values.original;if('hash'in values)hash=values.hash;if('picker'in values)picker=values.picker;if('valid'in values)valid=values.valid;if('owned'in values)owned=values.owned;if('scope'in values)scope=values.scope;if('running'in values)running=values.running;if('duringPicker'in values)duringPicker=values.duringPicker;if('duringDownload'in values)duringDownload=values.duringDownload;if('newerOriginal'in values)newerOriginal=values.newerOriginal;}};
}
test('free-workspace transfer confirms selected files and a pasted excerpt through the actual desktop IPC',async t=>{
  const f=await fixture(t,undefined,'personal',{modernWorkingFiles:true});
  const selected=path.join(f.root,'picked.md'), unselected=path.join(f.root,'private.md');
  await fs.writeFile(selected,'selected source version');
  await fs.writeFile(unselected,'private data');
  f.set({hash:'#/dsh',picker:{canceled:false,filePaths:[selected]}});
  const preview=await f.invoke('task-dsh-pick-free-files',true);
  assert.equal(preview.files.length,1);
  assert.equal(preview.files[0].filename,'picked.md');
  assert.equal(preview.files[0].version,createHash('sha256').update('selected source version').digest('hex'));
  assert.equal(f.requests.includes('/api/v1/work/todos'),false);
  const done=await f.invoke('task-dsh-transfer-free-files',preview.token,{kind:'personal',title:'Check notes',goal:'Check the selected material',text:'Only the pasted text'});
  assert.equal(done.target.taskId,'synthetic-task');
  assert.equal(done.copies.length,2);
  const work=f.worker.workDirectory();
  assert.equal(await fs.readFile(path.join(work,done.copies[0].name),'utf8'),'selected source version');
  assert.equal(await fs.readFile(path.join(work,done.copies[1].name),'utf8'),'Only the pasted text');
  assert.equal(await fs.readFile(unselected,'utf8'),'private data');
  assert.equal(f.worker.prompts.length,0);
  assert.equal(f.submissions.length,0);
  assert.equal(f.uploads(),0);
});
test('document task continuation hands the exact private request and copied original to the same native session', async t => {
  const instruction = '我想在工作台做一个文档修改查看的任务，帮我创立一个';
  const f = await fixture(t, undefined, 'personal', { instruction });
  const original = Buffer.from('# 合成文稿\r\n会议草案\r\n');
  const filename = '合成文稿.md';
  const sha256 = createHash('sha256').update(original).digest('hex');
  f.set({ hash: '#/chat', original });
  f.worker.setup({ requestId: 'create-task-workspace', claimToken: 'setup-token', workspaceReady: false });
  await f.worker.pass();
  const [sessionId] = f.worker.createdSessions;
  f.set({ hash: '#/dsh?task=synthetic-task&taskKind=personal' });
  await f.call('task-dsh-open');
  const prepared = await f.call('task-dsh-attach-context');
  assert.equal(path.basename(path.dirname(prepared.binding.directory)), '20261208');
  const daily = await fs.readFile(path.join(path.dirname(prepared.binding.directory), '当日记录.md'), 'utf8');
  assert.match(daily, /文档修改/);
  assert.match(daily, /消息 document-request/);
  assert.equal(prepared.assistantDocumentComposer, true);
  assert.equal(f.selectedSessions.at(-1).sessionId, sessionId);
  const initial = f.selectedSessions.at(-1).composer;
  assert.equal(initial.draft, instruction);
  assert.equal(initial.files.length, 0);
  assert.equal(f.worker.prompts.length, 0);

  f.worker.setup({ requestId: 'add-original-to-workspace', claimToken: 'setup-token', workspaceReady: true,
    chatSource: { messageId: 'synthetic-chat-file', filename, byteLength: original.length, sha256 } });
  await f.worker.pass();
  await f.call('task-dsh-status');
  assert.equal(f.composerFiles.at(-1).sessionId, sessionId);
  assert.equal(f.composerFiles.at(-1).files[0].filename, filename);
  const reopened = await f.call('task-dsh-attach-context');
  const copy = f.selectedSessions.at(-1).composer.files[0];
  assert.equal(reopened.binding.sessionId, sessionId);
  assert.equal(copy.localName, filename);
  assert.deepEqual(await fs.readFile(path.join(reopened.binding.directory, copy.localName)), original);
  assert.equal(f.worker.createdSessions.length, 1);
  assert.equal(f.worker.prompts.length, 0);
});

test('private delivery opens the historical native session and previews its immutable HTML version', async t => {
  const f=await fixture(t,undefined,'personal',{instruction:'修改展示网页'});
  const root=path.join(f.root,'task-workspaces',accountIdentity);
  await fs.mkdir(root,{recursive:true});
  const old='acceptcat-job-html-first',current='acceptcat-job-html-second';
  const directory=path.join(root,'assistant-jobs','synthetic-task');
  await fs.mkdir(directory,{recursive:true});
  const binding={kind:'personal',taskId:'synthetic-task',directory,assistantManaged:true,
    sessionId:current,sessionHistory:[{sessionId:old,title:'First',at:'2026-12-01T00:00:00Z'}],sources:[]};
  await fs.writeFile(path.join(root,'personal-synthetic-task.json'),JSON.stringify(binding));
  f.worker.grant({format:'html',requestId:'request_2',status:'awaiting_review'});
  const filename='修订稿-网页.html';
  for(const [version,session] of [[1,old],[2,current]]){
    const messageId=`fixture-v${version}`,requestId=`request_${version}`;
    const bytes=Buffer.from(`<h1>合成网页第 ${version} 版</h1>`);
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const source={label:filename,locator:`research-library:${messageId}:v${version}:${sha256}`};
    f.fileResults.set(messageId,{bytes,source,metadata:{version,filename,sha256,byteLength:bytes.length}});
    await fs.writeFile(path.join(directory,filename),bytes);
    const id=`00000000-0000-0000-0000-00000000000${version}`;
    await fs.writeFile(path.join(root,`personal-synthetic-task.delivery.${id}.json`),JSON.stringify({
      id,done:true,workbenchRequestId:requestId,...(version===2&&{sessionId:session}),result:{result:{messageId,sources:[source]}},
    }));
    f.nativeHistory.set(session,[
      {type:'turn/start',seq:1,data:{turn:1}},
      {type:'user/message',seq:2,data:{source:{kind:'user',rpcId:requestId}}},
      {type:'user/message',seq:3,data:{source:{kind:'runtime-context'}}},
      {type:'assistant/message',seq:4,data:{message:{content:[{type:'text',text:'交付物：../../private.html'}]}}},
      {type:'turn/end',seq:5,data:{reason:{kind:'completed'}}},
      {type:'turn/start',seq:6,data:{turn:2}},
      {type:'user/message',seq:7,data:{source:{kind:'user',rpcId:'another_request'}}},
      {type:'turn/end',seq:8,data:{reason:{kind:'completed'}}},
    ]);
  }
  const route='#/dsh?task=synthetic-task&taskKind=personal&deliveryMessage=';
  f.set({hash:route+'fixture-v1'});
  await assert.rejects(f.call('task-dsh-open-delivery-session','fixture-v2'),/对应交付记录/);
  await f.call('task-dsh-open-delivery-session','fixture-v1');
  assert.equal(f.selectedSessions.at(-1).sessionId,old);
  f.set({hash:route+'fixture-v2'});
  await f.call('task-dsh-open-delivery-session','fixture-v2');
  assert.equal(f.selectedSessions.at(-1).sessionId,current);
  assert.equal(f.worker.createdSessions.length,0);
  assert.equal(f.worker.prompts.length,0);
  const delivery = (session,seq,action) => f.conversationFile('delivery',session,seq,action);
  assert.equal((await delivery(old,5,'describe')).filename,filename);
  assert.equal((await delivery(old,5,'preview')).html,'<h1>合成网页第 1 版</h1>');
  assert.equal((await delivery(current,5,'preview')).html,'<h1>合成网页第 2 版</h1>');
  await assert.rejects(delivery(old,5,'reveal'),/未通过版本校验/);
  assert.equal((await delivery(current,5,'reveal')).done,true);
  assert.equal(await delivery(current,5,'open'),undefined);
  assert.deepEqual(f.revealed,[await fs.realpath(path.join(directory,filename))]);
  assert.deepEqual(f.opened,[]);
  assert.equal(await delivery(old,8,'preview'),undefined);
  assert.equal(await delivery('../private.html',5,'preview'),undefined);
  f.fileResults.get('fixture-v1').bytes=Buffer.from('<h1>篡改网页第 1 版</h1>');
  await assert.rejects(delivery(old,5,'preview'),/未通过校验/);
  f.fileResults.get('fixture-v2').withdrawn=true;
  await assert.rejects(delivery(current,5,'preview'),/已不可用/);
  await assert.rejects(delivery(current,5,'reveal'),/已不可用/);

  const original = Buffer.from('<h1>合成原始网页</h1>');
  const originalName = '原始网页.html';
  const originalDigest = createHash('sha256').update(original).digest('hex');
  binding.sources.push({kind:'chat',id:'source-html',version:1,filename:originalName,localName:originalName,sha256:originalDigest});
  f.worker.setup({chatSource:{messageId:'source-html',filename:originalName,byteLength:original.length,sha256:originalDigest}});
  await fs.writeFile(path.join(directory,originalName),original);
  await fs.writeFile(path.join(root,'personal-synthetic-task.json'),JSON.stringify(binding));
  const source = (session,seq,action) => f.conversationFile('source',session,seq,action);
  assert.equal((await source(current,2,'describe')).primary,'preview');
  assert.equal((await source(current,2,'preview')).html,original.toString());
  assert.equal((await source(current,2,'reveal')).done,true);
  assert.equal(await source(current,3,'reveal'),undefined);
  assert.equal(await source(old,2,'reveal'),undefined);
  await fs.unlink(path.join(directory,originalName));
  await assert.rejects(source(current,2,'reveal'),{code:'ENOENT'});
});

test('native Word file actions use the authorized original and exact submitted version on this device', async t => {
  const f = await fixture(t,undefined,'personal',{instruction:'核对合成 Word 文档并交回 Word'});
  const root = path.join(f.root,'task-workspaces',accountIdentity);
  const directory = path.join(root,'assistant-jobs','synthetic-task');
  await fs.mkdir(directory,{recursive:true});
  const sessionId = 'acceptcat-job-word';
  const requestId = 'word_request';
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const docx = text => {
    const zip = new (require('adm-zip'))();
    const entry = (name, value) => zip.addFile(name,Buffer.from(value));
    entry('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    entry('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    entry('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
    return zip.toBuffer();
  };
  const originalName = '合成原件.docx', deliveryName = '合成交付.docx';
  const original = docx('Synthetic original'), revised = docx('Synthetic revision');
  const originalPath = path.join(directory,originalName), resultPath = path.join(directory,deliveryName);
  await fs.writeFile(originalPath,original);
  await fs.writeFile(resultPath,revised);
  const source = {kind:'library',id:'fixture-word-source',version:1,filename:originalName,localName:originalName,sha256:digest(original)};
  f.fileResults.set(source.id,{metadata:{version:1,filename:originalName,byteLength:original.length,sha256:source.sha256}});
  const messageId = 'fixture-word-result';
  const resultSource = {label:deliveryName,locator:`research-library:${messageId}:v1:${digest(revised)}`};
  const result = {messageId,sources:[resultSource]};
  f.fileResults.set(messageId,{source:resultSource,result,metadata:{version:1,filename:deliveryName,byteLength:revised.length,sha256:digest(revised)}});
  const job = {format:'docx',requestId,status:'awaiting_review',sourceFiles:[{id:source.id,version:1,sha256:source.sha256}]};
  f.worker.grant(job);
  const binding = {kind:'personal',taskId:'synthetic-task',directory,assistantManaged:true,sessionId,sources:[source]};
  await fs.writeFile(path.join(root,'personal-synthetic-task.json'),JSON.stringify(binding));
  const receiptId = '00000000-0000-0000-0000-000000000031';
  await fs.writeFile(path.join(root,`personal-synthetic-task.delivery.${receiptId}.json`),JSON.stringify({
    id:receiptId,done:true,workbenchRequestId:requestId,sessionId,names:[deliveryName],result:{result},
  }));
  f.nativeHistory.set(sessionId,[
    {type:'turn/start',seq:1,data:{}},
    {type:'user/message',seq:2,data:{source:{kind:'user',rpcId:requestId}}},
    {type:'turn/end',seq:3,data:{reason:{kind:'completed'}}},
  ]);
  f.set({hash:`#/dsh?task=${binding.taskId}&taskKind=personal&deliveryMessage=${messageId}`});
  await f.call('task-dsh-open-delivery-session',messageId);
  assert.equal(f.selectedSessions.at(-1).sessionId,sessionId);
  const file = (kind,action,seq=kind==='source'?2:3,confirm) => f.conversationFile(kind,sessionId,seq,action,confirm);
  for (const [kind,filename] of [['source',originalName],['delivery',deliveryName]]) {
    const entry = await file(kind,'describe');
    assert.equal(entry.filename,filename);
    assert.equal(entry.primary,'open');
    assert.deepEqual(Object.keys(entry),['filename','primary']);
    assert.equal(await file(kind,'preview'),undefined);
    assert.equal((await file(kind,'open')).done,true);
    assert.equal((await file(kind,'reveal')).done,true);
  }
  const paths = await Promise.all([fs.realpath(originalPath),fs.realpath(resultPath)]);
  assert.deepEqual(f.opened,paths);
  assert.deepEqual(f.revealed,[paths[0],paths[0],paths[1],paths[1]]);
  assert.equal(await file('source','open',3),undefined);
  assert.equal(await file('delivery','reveal',2),undefined);
  await assert.rejects(file('source','reveal',2,async()=>{throw Error('connection changed');}),/connection changed/);
  assert.equal(f.revealed.length,4);
  f.shellFailure('No configured application');
  assert.equal((await file('source','open')).openFailed,true);
  f.worker.grant({...job,sourceFiles:[]});
  assert.equal(await file('source','open'),undefined);
  f.worker.grant(job);
  await fs.writeFile(originalPath,Buffer.alloc(original.length));
  await assert.rejects(file('source','open'),/未通过版本校验/);
  await assert.rejects(file('source','reveal'),/未通过版本校验/);
  f.fileResults.get(messageId).withdrawn = true;
  await assert.rejects(file('delivery','open'),/已不可用/);
  assert.deepEqual(f.opened,[...paths,paths[0]]);
});

test('presentation, spreadsheet, PDF, and TeX receipts select their exact completed native turn and file', async t => {
  const office = part => {
    const zip = new (require('adm-zip'))();
    zip.addFile('[Content_Types].xml',Buffer.from('<Types/>'));
    zip.addFile(part,Buffer.from('<fixture/>'));
    return zip.toBuffer();
  };
  for (const [format, bytes] of Object.entries({pptx:office('ppt/presentation.xml'),xlsx:office('xl/workbook.xml'),
    pdf:Buffer.from('%PDF-1.7\n%%EOF\n'), tex:Buffer.from('\\documentclass{article}\n\\begin{document}fixture\\end{document}')})) {
    await t.test(format,async t=>{
      const f = await fixture(t,undefined,'personal',{instruction:'打开本轮合成交付'});
      const root = path.join(f.root,'task-workspaces',accountIdentity);
      const directory = path.join(root,'assistant-jobs','synthetic-task');
      await fs.mkdir(directory,{recursive:true});
      const taskId='synthetic-task',messageId='fixture-output',sessionId=`acceptcat-job-${format}`,requestId=`request-${format}`;
      const filename=`合成交付.${format}`, file=path.join(directory,filename);
      const sha256=createHash('sha256').update(bytes).digest('hex');
      const source={label:filename,locator:`research-library:${messageId}:v1:${sha256}`};
      const receiptId='00000000-0000-0000-0000-000000000032';
      f.worker.grant({format,requestId,status:'awaiting_review',delegation:true});
      f.fileResults.set(messageId,{source,metadata:{version:1,filename,byteLength:bytes.length,sha256}});
      await fs.writeFile(file,bytes);
      await fs.writeFile(path.join(root,`personal-${taskId}.json`),JSON.stringify({kind:'personal',taskId,assistantManaged:true,sessionId,directory,sources:[]}));
      await fs.writeFile(path.join(root,`personal-${taskId}.delivery.${receiptId}.json`),JSON.stringify({id:receiptId,done:true,
        workbenchRequestId:requestId,sessionId,names:[filename],result:{result:{messageId,sources:[source]}}}));
      const events=[{type:'turn/start',seq:1,data:{}},{type:'user/message',seq:2,data:{source:{kind:'user',rpcId:requestId}}},
        {type:'turn/end',seq:3,data:{reason:{kind:'completed'}}}];
      f.set({hash:`#/dsh?task=${taskId}&taskKind=personal&deliveryMessage=${messageId}`});
      f.nativeHistory.set(sessionId,events);
      await f.call('task-dsh-open-delivery-session',messageId);
      assert.equal(f.selectedSessions.at(-1).sessionId,sessionId);
      const action=format==='tex'?'reveal':'open';
      const delivery=(action,seq=3)=>f.conversationFile('delivery',sessionId,seq,action);
      assert.equal((await delivery('describe')).primary,action);
      assert.equal(await delivery('describe',2),undefined);
      assert.equal((await delivery(action)).done,true);
      assert.deepEqual(action==='reveal'?f.revealed:f.opened,[await fs.realpath(file)]);
      f.nativeHistory.delete(sessionId);
      await assert.rejects(f.call('task-dsh-open-delivery-session',messageId),/还没有这次执行的会话/);
      assert.equal(f.selectedSessions.length,1);
      assert.equal(f.worker.createdSessions.length,0);
    });
  }
});

test('webpage handoff opens one editable session with the original HTML and full owner instructions', async t => {
  const instruction = '弄到工作台里面去';
  const goal = `首页标题改为「研究进展」。\n\n我想在工作台做一个网页修改\n\n${instruction}`;
  const filename = '组会网页.html';
  const f = await fixture(t, undefined, 'personal', { instruction, title: `网页修改 · ${filename}`, goal });
  const original = Buffer.from('<!doctype html>\r\n<h1>组会草稿</h1>\r\n');
  const sha256 = createHash('sha256').update(original).digest('hex');
  f.set({ hash: '#/chat', original });
  f.worker.setup({ requestId: 'create-webpage-workspace', claimToken: 'setup-token', workspaceReady: false,
    chatSource: { messageId: 'synthetic-html', filename, byteLength: original.length, sha256 } });
  await f.worker.pass();
  assert.equal(f.worker.createdSessions.length, 1);
  const [sessionId] = f.worker.createdSessions;
  f.set({ hash: '#/dsh?task=synthetic-task&taskKind=personal' });
  await f.call('task-dsh-open');
  const prepared = await f.call('task-dsh-attach-context');
  assert.equal(prepared.assistantDocumentComposer, true);
  const selected = f.selectedSessions.at(-1);
  assert.equal(selected.sessionId, sessionId);
  assert.equal(selected.composer.draft, goal);
  assert.equal(selected.composer.files.length, 1);
  const copy = selected.composer.files[0];
  assert.equal(copy.filename, filename);
  assert.equal(copy.localName, filename);
  assert.deepEqual(await fs.readFile(path.join(prepared.binding.directory, copy.localName)), original);
  assert.equal(f.worker.prompts.length, 0);
  assert.equal(f.submissions.length, 0);
});

test('native background claim creates one task workspace, then adds the verified original to that same session',async t=>{
  const f=await fixture(t,undefined,'personal');
  const original=Buffer.from('Synthetic original document bytes');
  f.set({hash:'#/chat',original});
  f.worker.setup({requestId:'workspace-before-source',claimToken:'workspace-claim-token',workspaceReady:false});
  await f.worker.pass('member_B');
  assert.deepEqual(f.worker.setupRequests,[]);
  await f.worker.pass();
  await f.worker.pass();
  assert.deepEqual(f.worker.setupRequests.map(body=>body.action),['claim','ready']);
  assert.equal(f.worker.createdSessions.length,1);
  const workspaceRoot=await fs.realpath(path.join(f.root,'task-workspaces',accountIdentity,'assistant-days','20261208'));
  const workDirectory=await fs.realpath(f.worker.workDirectory());
  assert.equal(path.relative(workspaceRoot,workDirectory),'task-synthetic-task');
  assert.deepEqual(await fs.readdir(f.worker.workDirectory()),[]);
  assert.equal(f.worker.prompts.length,0);
  assert.equal(f.submissions.length,0);

  const sha256=createHash('sha256').update(original).digest('hex');
  f.worker.setup({requestId:'workspace-with-original',claimToken:'workspace-claim-token',workspaceReady:true,
    source:{id:'file',version:1,sha256}});
  await f.worker.pass();
  await f.worker.pass();
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=personal'});
  const binding=(await f.call('task-dsh-status')).binding;
  assert.equal(f.worker.createdSessions.length,1);
  assert.equal(binding.sessionId,f.worker.createdSessions[0]);
  assert.equal(binding.sources.length,1);
  assert.deepEqual(await fs.readFile(path.join(binding.directory,binding.sources[0].localName)),original);
  assert.equal(f.worker.setupRequests.filter(body=>body.sourceSha256===sha256).length,1);
  assert.equal(f.worker.prompts.length,0);
  assert.equal(f.submissions.length,0);
});

test('the opt-in native worker verifies an uploaded Markdown checksum and retains its basename and bytes',async t=>{
  const f=await fixture(t,undefined,'personal');
  const original=Buffer.from('\ufeff# Synthetic original\r\n合成草稿  \r\n');
  const filename='合成 草稿.md',sha256=createHash('sha256').update(original).digest('hex');
  f.set({hash:'#/chat',original:Buffer.alloc(original.length)});
  f.worker.setup({requestId:'workspace-chat-source',claimToken:'workspace-claim-token',workspaceReady:false,
    chatSource:{messageId:'synthetic-chat-file',filename,byteLength:original.length,sha256}});
  await f.worker.pass();
  assert.equal(f.worker.createdSessions.length,1);
  assert.deepEqual(await fs.readdir(f.worker.workDirectory()),[]);
  assert.equal(f.worker.setupRequests.filter(body=>body.sourceSha256).length,0);
  f.set({original});
  await f.worker.pass();
  await f.worker.pass();
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=personal'});
  const binding=(await f.call('task-dsh-status')).binding;
  assert.equal(f.worker.createdSessions.length,1);
  assert.equal(binding.sources.length,1);
  assert.equal(binding.sources[0].kind,'chat');
  assert.equal(binding.sources[0].filename,filename);
  assert.equal(binding.sources[0].localName,filename);
  assert.deepEqual(await fs.readFile(path.join(binding.directory,filename)),original);
  assert.equal(f.worker.setupRequests.filter(body=>body.sourceSha256===sha256).length,1);
  assert.equal(f.worker.prompts.length,0);
  assert.equal(f.submissions.length,0);
});

test('the native runner falls back to the previous API workspace setup contract',async t=>{
  const f=await fixture(t,undefined,'personal',{legacySetup:true});
  f.set({hash:'#/chat'});
  f.worker.setup({requestId:'legacy-setup',claimToken:'legacy-claim-token',workspaceReady:false});
  await f.worker.pass();
  assert.deepEqual(f.worker.setupRequests.map(body=>body.action),['claim','ready']);
  assert.equal(f.worker.createdSessions.length,1);
  assert.equal(f.requests.filter(url=>url.includes('originals=chat-v2')).length,1);
  assert.equal(f.requests.filter(url=>url.includes('originals=chat-v1')).length,1);
});

test('the HTML-capable native runner keeps the original bytes and reads inert source in task files',async t=>{
  const f=await fixture(t,undefined,'personal');
  const text='<h1>合成团队聊天</h1>\r\n<script>window.synthetic = "not-run"</script>\r\n';
  const original=Buffer.from('\ufeff'+text),filename='team-chat-v3.html';
  const sha256=createHash('sha256').update(original).digest('hex');
  f.set({hash:'#/chat',original});
  f.worker.setup({requestId:'html-source',claimToken:'html-token',workspaceReady:false,
    chatSource:{messageId:'html-message',filename,byteLength:original.length,sha256}});
  await f.worker.pass();
  assert.ok(f.requests.some(url=>url.includes('/workbench-setup?originals=chat-v2')));
  assert.ok(!f.requests.some(url=>url.includes('originals=chat-v1')));
  f.set({hash:'#/dsh?task=synthetic-task&taskKind=personal'});
  const binding=(await f.call('task-dsh-status')).binding;
  assert.deepEqual(await fs.readFile(path.join(binding.directory,filename)),original);
  assert.equal(binding.sources.at(-1).sha256,sha256);
  const document=await f.call('task-dsh-read-document',filename);
  assert.equal(document.text,text.replaceAll('\r\n','\n'));
  assert.equal(document.editable,false);
  assert.equal(f.worker.prompts.length,0);
});

test('the native runner can still import a Markdown original from a chat-v1 server',async t=>{
  const f=await fixture(t,undefined,'personal',{legacySetup:'chat-v1'});
  const original=Buffer.from('# 合成原件'),filename='fixture.md';
  f.set({hash:'#/chat',original});
  f.worker.setup({requestId:'v1-source',claimToken:'v1-token',workspaceReady:false,
    chatSource:{messageId:'v1-message',filename,byteLength:original.length,sha256:createHash('sha256').update(original).digest('hex')}});
  await f.worker.pass();
  assert.equal(f.requests.filter(url=>url.includes('originals=chat-v2')).length,1);
  assert.ok(f.requests.some(url=>url.includes('/workbench-setup?originals=chat-v1')));
  assert.deepEqual(await fs.readFile(path.join(f.worker.workDirectory(),filename)),original);
});

test('native material picker cancels without reading, rechecks navigation after selection, and reveals only workspace files',async t=>{
  const f=await fixture(t);await f.call('task-dsh-open',true);
  const input=path.join(f.root,'input.txt');await fs.writeFile(input,'synthetic');
  f.set({picker:{canceled:true,filePaths:[]}});assert.equal(await f.call('task-dsh-add-local'),false);
  f.set({picker:{canceled:false,filePaths:[input]},duringPicker:()=>f.set({hash:'#/chat'})});
  await assert.rejects(f.call('task-dsh-add-local'),/任务工作页/);
  assert.deepEqual(await fs.readdir(path.join(f.root,'work')),[]);
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=research',duringPicker:()=>{}});
  assert.equal(await f.call('task-dsh-add-local'),true);assert.equal(f.uploads(),0);
  await f.call('task-dsh-reveal');assert.equal(await fs.realpath(f.revealed[0]),await fs.realpath(path.join(f.root,'work')));
  await assert.rejects(f.call('task-dsh-reveal','../input.txt'),/路径/);
});

test('private files enter a task only through explicit import from the current account', async t => {
  const f = await fixture(t);
  await f.call('task-dsh-open', true);
  const home = path.join(f.root, 'personal-files');
  const mine = path.join(home, accountIdentity, 'myfiles');
  const other = path.join(home, 'b'.repeat(64), 'myfiles');
  await fs.mkdir(mine, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  await fs.writeFile(path.join(mine, 'private.zip'), 'synthetic original');
  await fs.writeFile(path.join(other, 'other.txt'), 'different account');
  await assert.rejects(f.call('task-dsh-import-personal-library', [path.relative(mine, path.join(other, 'other.txt'))]), /不在登记/);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'work')), []);
  await assert.rejects(f.call('task-dsh-import-library', ['private.zip']), /还没有登记课题组/);
  await f.call('task-dsh-import-personal-library', ['private.zip']);
  const state = await f.call('task-dsh-status');
  assert.equal(state.binding.localMaterials.length, 1);
  assert.equal(await fs.readFile(path.join(f.root, 'work', state.binding.localMaterials[0].localName), 'utf8'), 'synthetic original');
  assert.equal(await fs.readFile(path.join(mine, 'private.zip'), 'utf8'), 'synthetic original');
  assert.equal(f.uploads(), 0);
});
test('archive IPC enforces writable collection, confirmed sharing scope, idle local host and current account',async t=>{
  const f=await fixture(t);await f.call('task-dsh-open',true);await fs.writeFile(path.join(f.root,'work','plan.pptx'),'synthetic');
  const selection={requestId:'archive_native_fixture_001',collectionId:'collection',collectionName:'Synthetic',scope:'lab_shared',expectedCollectionVersion:1,names:['plan.pptx']};
  f.set({owned:false});await assert.rejects(f.call('task-dsh-archive',selection),/可写/);
  f.set({owned:true,scope:'public'});await assert.rejects(f.call('task-dsh-archive',selection),/共享范围/);
  f.set({scope:'lab_shared',running:true});await assert.rejects(f.call('task-dsh-archive',selection),/本轮结束/);
  assert.equal(f.uploads(),0);
  f.set({running:false});assert.equal((await f.call('task-dsh-archive',selection)).status,'archived');assert.equal(f.uploads(),1);
  f.set({valid:false});await assert.rejects(f.call('task-dsh-archive',selection),/expired/);assert.equal(f.uploads(),1);
});

test('large shared original uses bounded authenticated download requests and lands as an intact working file',async t=>{
  const f=await fixture(t);await f.call('task-dsh-open',true);
  const original=Buffer.alloc(11*1048576+7,51);f.set({original});
  const result=await f.call('task-dsh-import',{kind:'library',id:'large-source',version:1});
  assert.equal(f.downloadSizes.length,12);assert(f.downloadSizes.every(n=>n>0&&n<=1048576));
  assert.deepEqual(await fs.readFile(path.join(f.root,'work',result.localName)),original);
  assert.equal(f.uploads(),0);
});

test('the task page and the workbench route may both work on the same task, and nothing else may',async t=>{
  const f=await fixture(t);
  f.set({hash:'#/workbench?view=team'});
  await assert.rejects(f.call('task-dsh-status'),/任务工作页/);
  f.set({hash:'#/workbench?view=team&task=synthetic-task&taskKind=research'});
  assert.equal((await f.call('task-dsh-open',false)).binding.taskId,'synthetic-task');
  assert.equal((await f.call('task-dsh-status')).binding.taskId,'synthetic-task');
  f.set({hash:'#/dsh?task=synthetic-task&taskKind=personal'});
  await assert.rejects(f.call('task-dsh-status'),/任务工作页/);
  f.set({hash:'#/dsh?task=synthetic-task&taskKind=research&mode=assistant'});
  assert.equal((await f.call('task-dsh-open',false)).binding.taskId,'synthetic-task');
  assert.equal((await f.call('task-dsh-status')).binding.taskId,'synthetic-task');
  f.set({hash:'#/dsh?task=another-task'});
  await assert.rejects(f.call('task-dsh-status'),/任务工作页/);
  f.set({hash:'#/chat?task=synthetic-task'});
  await assert.rejects(f.call('task-dsh-status'),/任务工作页/);
});

test('published Git original → native IPC → task folder preserves the exact bytes and source revision',async t=>{
  const git=await libraryFixture(t),snapshot=await git.store.sync();
  const library={store:git.store,binding:git.binding,valid:async()=>{},current:async()=>{},memberId:'member_A'};
  const f=await fixture(t,library);await f.call('task-dsh-open',true);
  const receipt=await f.call('task-dsh-import-team-library',{revision:snapshot.revision,entryId:git.entry.id,includeRules:true});
  assert.equal(receipt.count,1);assert.equal(receipt.revision,snapshot.revision);
  const status=await f.call('task-dsh-status'),materials=status.binding.localMaterials;
  const original=materials.find(m=>m.filename===git.entry.name),provenance=materials.find(m=>m.filename.endsWith('.json'));
  assert.equal(await fs.readFile(path.join(f.root,'work',original.localName),'utf8'),git.text);
  const source=JSON.parse(await fs.readFile(path.join(f.root,'work',provenance.localName),'utf8'));
  assert.equal(source.revision,snapshot.revision);assert.equal(source.entries[0].sha256,git.entry.source.sha256);
  assert.equal(f.uploads(),0);
  library.memberId='member_B';await assert.rejects(f.call('task-dsh-import-team-library',{revision:snapshot.revision,entryId:git.entry.id}),/账号不一致/);
});

test('two selected papers in a Git folder are added to the specific meeting task once, with durable source receipts', async t => {
  const git = await libraryFixture(t);
  const files = new Map([
    ['papers/第一篇.pdf', Buffer.from('%PDF-1.4\n% synthetic source one\n%%EOF\n')],
    ['papers/第二篇.pdf', Buffer.from('%PDF-1.4\n% synthetic source two\n%%EOF\n')],
    ['papers/not-a-paper.pdf', Buffer.from('unverified file')],
  ]);
  await fs.mkdir(path.join(git.work, 'papers'));
  await Promise.all([...files].map(([name, bytes]) => fs.writeFile(path.join(git.work, name), bytes)));
  await git.publish(git.manifest);
  const snapshot = await git.store.sync();
  let checks = 0, revokeOn = Infinity, duringCheck = () => {};
  const library = {
    store: git.store, binding: git.binding, memberId: 'member_A',
    current: async () => { duringCheck(); if (++checks >= revokeOn) throw Error('仓库授权已撤回'); },
  };
  const f = await fixture(t, library);
  const [first, second, invalid] = [...files.keys()].map(path => ({ path, repository: git.binding.url, revision: snapshot.revision }));
  const write = (papers = [first, second], member = 'member_A') => f.call('task-dsh-import-team-papers', papers, member);
  f.set({ hash: '#/library?scope=mine' });
  await assert.rejects(write(), /对应任务页/);
  f.set({ hash: '#/workbench?task=another-task&taskKind=research' });
  await assert.rejects(write(), /对应任务页/);
  f.set({ hash: '#/library' });
  await assert.rejects(write([first, second], 'member_B'), /账号不一致/);
  await assert.rejects(write([{ ...first, repository: 'https://github.com/elsewhere/fork.git' }]), /仓库已变化/);
  await assert.rejects(write([{ ...first, path: '../第一篇.pdf' }]), /路径无效/);
  f.set({ canSubmit: false });
  await assert.rejects(write(), /不能执行/);
  f.set({ canSubmit: true });
  await assert.rejects(write([first, invalid]), /不符合 PDF/);
  checks = 0;
  revokeOn = 3;
  await assert.rejects(write(), /授权已撤回/);
  f.set({ hash: '#/workbench?task=synthetic-task&taskKind=research' });
  const empty = await f.call('task-dsh-status');
  assert.equal(empty.binding.localMaterials?.length ?? 0, 0);
  assert.deepEqual(await fs.readdir(empty.binding.directory), []);

  revokeOn = Infinity;
  f.set({ hash: '#/library' });
  duringCheck = () => f.set({ hash: '#/chat' });
  await assert.rejects(write(), /对应任务页/);
  duringCheck = () => {};
  f.set({ hash: '#/library' });
  const [one, two] = await Promise.all([write(), write([first, second, first])]);
  assert.deepEqual([...one, ...two].map(receipt => receipt.existing).sort(), [false, false, true, true]);
  f.set({ hash: '#/workbench?task=synthetic-task&taskKind=research' });
  const persisted = await f.call('task-dsh-status');
  assert.equal(persisted.binding.localMaterials.length, 2);
  for (const material of persisted.binding.localMaterials) {
    const bytes = files.get(material.paper.path);
    assert.deepEqual(await fs.readFile(path.join(persisted.binding.directory, material.localName)), bytes);
    assert.equal(material.paper.revision, snapshot.revision);
    assert.equal(material.paper.repository, git.binding.url);
    assert.equal(material.sha256, createHash('sha256').update(bytes).digest('hex'));
  }
  assert.equal(f.uploads(), 0);
  await fs.writeFile(path.join(git.work, 'new.txt'), 'synthetic next commit');
  await git.publish(git.manifest);
  await assert.rejects(write(), /版本已变化/);
  assert.equal((await f.call('task-dsh-status')).binding.localMaterials.length, 2);
});

test('a template and figure are imported together with deduplicated project rules and source versions',async t=>{
  const git=await libraryFixture(t);
  const ppt=Buffer.from([80,75,0,255]),image=Buffer.from([137,80,78,71,0,13,10]);
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(git.work,'组会模板.pptx'),ppt);
  await fs.writeFile(path.join(git.work,'实验图.png'),image);
  const template={...git.entry,id:'template1',name:'组会模板.pptx',purpose:'template',source:{kind:'git',path:'组会模板.pptx',sha256:hash(ppt)}};
  const figure={...git.entry,id:'figure1',name:'实验图.png',purpose:'figure',source:{kind:'git',path:'实验图.png',sha256:hash(image)}};
  await git.publish({...git.manifest,entries:[git.entry,template,figure]});
  const snapshot=await git.store.sync();
  const library={store:git.store,binding:git.binding,valid:async()=>{},current:async()=>{},memberId:'member_A'};
  const f=await fixture(t,library);await f.call('task-dsh-open',true);
  const selection={revision:snapshot.revision,entryId:template.id,entryIds:[template.id,figure.id,template.id],includeRules:true};
  const receipt=await f.call('task-dsh-import-team-library',selection);
  assert.equal(receipt.count,3);
  const materials=(await f.call('task-dsh-status')).binding.localMaterials;
  for(const [entry,bytes] of [[template,ppt],[figure,image]]){
    const copied=materials.find(item=>item.filename===entry.name);
    assert.deepEqual(await fs.readFile(path.join(f.root,'work',copied.localName)),bytes);
  }
  const provenance=materials.find(item=>item.filename.endsWith('.json'));
  const source=JSON.parse(await fs.readFile(path.join(f.root,'work',provenance.localName),'utf8'));
  assert.equal(source.revision,snapshot.revision);assert.equal(source.entries.length,3);
  await assert.rejects(f.call('task-dsh-import-team-library',{...selection,entryIds:['missing']}),/资料已变化/);
});

test('direct task delivery stages picker or drop, uploads task-scoped original and submits its immutable reference',async t=>{
  const f=await fixture(t);
  const input=path.join(f.root,'report.pptx');await fs.writeFile(input,'synthetic office original');
  f.set({picker:{canceled:true,filePaths:[]}});
  assert.deepEqual(Array.from(await f.call('task-dsh-stage-delivery')),[]);
  f.set({picker:{canceled:false,filePaths:[input]},duringPicker:()=>f.set({hash:'#/chat'})});
  await assert.rejects(f.call('task-dsh-stage-delivery'),/任务工作页/);
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=research',duringPicker:()=>{}});
  const names=await f.call('task-dsh-stage-delivery',[input]);
  const state=await f.call('task-dsh-status');
  assert.equal(state.binding.submissionOnly,true);
  assert.equal(f.uploads(),0);
  await f.call('task-dsh-submit','Report',names);
  assert.equal(f.uploads(),1);
  assert.equal(f.submissions.length,1);
  assert.equal(f.submissions[0].sources[0].locator,`research-library:file:v1:${createHash('sha256').update('synthetic office original').digest('hex')}`);
  assert.equal((await f.call('task-dsh-status')).binding.delivery.status,'submitted');
});

test('delivery download verifies the current task reference and saves large originals in bounded chunks',async t=>{
  const f=await fixture(t);
  const original=Buffer.alloc(11*1048576+3,51);f.set({original});
  const locator=`research-library:file:v1:${createHash('sha256').update(original).digest('hex')}`;
  await assert.rejects(f.call('task-dsh-download-delivery',locator),/交付记录/);
  f.submissions.push({sources:[{locator}]});
  assert.equal(await f.call('task-dsh-download-delivery',locator),true);
  assert.deepEqual(await fs.readFile(path.join(f.root,'saved.pptx')),original);
  assert.equal(f.downloadSizes.length,12);
  assert(f.downloadSizes.every(size=>size<=1048576));
  await assert.rejects(f.call('task-dsh-download-delivery',locator.replace(/.$/,'a')),/交付记录/);
  f.set({valid:false});await assert.rejects(f.call('task-dsh-download-delivery',locator),/expired/);
});

test('version acceptance saves a historical original above 32 MiB with exact locator and rechecks the receipt after the save dialog', async t => {
  const f = await fixture(t, undefined, 'research', { downloadOnly: true });
  const original = Buffer.alloc(33 * 1048576 + 3, 51);
  const newerOriginal = Buffer.from('newer contents');
  f.set({ original, newerOriginal, hash: '#/workbench?view=team&task=synthetic-task&taskKind=research&detail=1' });
  const locator = `research-library:file:v1:${createHash('sha256').update(original).digest('hex')}`;
  const first = { sources: [{ locator }] };
  f.submissions.push(first, { sources: [{ locator: `research-library:file:v2:${createHash('sha256').update(newerOriginal).digest('hex')}` }] });
  assert.equal(await f.call('task-dsh-download-delivery', locator), true);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'saved.pptx')), original);
  assert.equal(f.downloadSizes.length, 34);
  assert(f.downloadSizes.every(size => size <= 1048576));
  assert(f.requests.filter(url => url.includes('/content?')).every(url => url.includes('version=1')));

  f.set({ duringPicker: () => f.submissions.shift() });
  await assert.rejects(f.call('task-dsh-download-delivery', locator), /交付记录/);
  assert.equal(f.downloadSizes.length, 34);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'saved.pptx')), original);

  f.submissions.unshift(first);
  f.set({ duringPicker: () => {}, duringDownload: () => { if (f.submissions[0] === first) f.submissions.shift(); } });
  await fs.unlink(path.join(f.root, 'saved.pptx'));
  await assert.rejects(f.call('task-dsh-download-delivery', locator), /交付记录/);
  assert.equal((await fs.readdir(f.root)).some(name => name === 'saved.pptx' || name.endsWith('.download')), false);
});

test('lost delivery acknowledgement replays original intent after submit action disappears',async t=>{
  const f=await fixture(t), input=path.join(f.root,'report.pdf');
  await fs.writeFile(input,'synthetic report');
  const names=await f.call('task-dsh-stage-delivery',[input]);
  f.set({loseSubmit:true});
  await assert.rejects(f.call('task-dsh-submit','Report',names),/response lost/);
  f.set({canSubmit:false});
  await f.call('task-dsh-submit','Report',names);
  assert.equal(f.uploads(),1);
  assert.equal(f.submissions.length,2);
  assert.deepEqual(f.submissions[0],f.submissions[1]);
  assert.equal((await f.call('task-dsh-status')).binding.delivery.status,'submitted');
});

test('review-returned same-path output and same summary create a new delivery with the changed file',async t=>{
  const f=await fixture(t);await f.call('task-dsh-open',true);
  const output=path.join(f.root,'work','report.pdf');await fs.writeFile(output,'synthetic report v1');
  await f.call('task-dsh-submit','Report',['report.pdf']);
  const first=(await f.call('task-dsh-status')).binding.delivery.id;
  f.set({canSubmit:false});await f.call('task-dsh-submit','Report',['report.pdf']);
  assert.equal(f.submissions.length,1);
  await fs.writeFile(output,'synthetic report v2');f.set({canSubmit:true});
  await f.call('task-dsh-submit','Report',['report.pdf']);
  const second=(await f.call('task-dsh-status')).binding.delivery.id;
  assert.notEqual(first,second);
  assert.equal(f.submissions.length,2);assert.equal(f.uploads(),2);
  assert.notEqual(f.submissions[0].sources[0].locator,f.submissions[1].sources[0].locator);
  assert.equal(f.submissions[1].sources[0].locator,`research-library:file:v1:${createHash('sha256').update('synthetic report v2').digest('hex')}`);
});
test('file replacement after confirmation hash and before archive snapshot cannot upload changed bytes',async t=>{
  for(const size of [37,11*1048576]){
    const f=await fixture(t), input=path.join(f.root,'report.pptx');
    await fs.writeFile(input,Buffer.alloc(size,51));
    const names=await f.call('task-dsh-stage-delivery',[input]);
    const state=await f.call('task-dsh-status');
    f.set({duringCollection:()=>require('node:fs').writeFileSync(path.join(state.binding.directory,names[0]),Buffer.alloc(size,52))});
    await assert.rejects(f.call('task-dsh-submit','Report',names),/文件已经变化/);
    assert.equal(f.uploads(),0);assert.equal(f.submissions.length,0);
    assert.equal((await fs.readdir(path.dirname(path.dirname(state.binding.directory)))).some(name=>name.endsWith('.snapshot')),false);
  }
});

test('definite automatic collection conflict retries the frozen batch with the current collection version',async t=>{
  const f=await fixture(t), input=path.join(f.root,'report.pdf');await fs.writeFile(input,'synthetic report');
  const names=await f.call('task-dsh-stage-delivery',[input]);
  f.set({conflictUpload:true});await assert.rejects(f.call('task-dsh-submit','Report',names),/collection changed/);
  assert.equal((await f.call('task-dsh-status')).binding.archive.versionConflict,true);
  await f.call('task-dsh-submit','Report',names);
  assert.equal(f.uploads(),1);assert.equal(f.submissions.length,1);
  assert.equal((await f.call('task-dsh-status')).binding.delivery.status,'submitted');
});


test('personal direct file delivery uses the same verified upload, receipt, and authorized download',async t=>{
  const f=await fixture(t,undefined,'personal'),input=path.join(f.root,'report.pptx'),bytes=Buffer.from('synthetic personal original');
  await fs.writeFile(input,bytes);f.set({original:bytes});
  const names=await f.call('task-dsh-stage-delivery',[input]);
  await f.call('task-dsh-submit','Personal report',names);
  assert.equal(f.uploads(),1);
  assert.equal(f.submissions.length,1);
  assert.equal(f.submissions[0].text,'Personal report');
  const locator=f.submissions[0].sources[0].locator;
  assert.equal(await f.call('task-dsh-download-delivery',locator),true);
  assert.deepEqual(await fs.readFile(path.join(f.root,'saved.pptx')),bytes);
  await assert.rejects(f.call('task-dsh-download-delivery',locator.replace(/.$/,'a')),/交付记录/);
});
test('an old personal backend rejects file selection before uploading while exact text still submits',async t=>{
  const f=await fixture(t,undefined,'personal');f.set({fileDeliverySupported:false});
  await assert.rejects(f.call('task-dsh-stage-delivery',[path.join(f.root,'absent.pptx')]),/升级配套后台/);
  assert.equal(f.uploads(),0);
  await f.call('task-dsh-submit','Exact personal text',[]);
  assert.equal(f.submissions[0].text,'Exact personal text');
  assert.equal(f.submissions[0].sources,undefined);
});

const assistantGrant = { requestId: 'assistant-fixture-0001', status: 'pending_device', format: 'docx',
  instructions: 'Generate the requested document using the task notes.', acceptanceCriteria: 'One readable DOCX.' };

function fixtureDocx(body = 'Scoped workbench delivery fixture.') {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'));
  zip.addFile('_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'));
  zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${body}</w:t></w:r></w:p></w:body></w:document>`));
  return zip.toBuffer();
}

test('failed Word draft stays on the executing device and is disclosed only to the current request and receipt', async t => {
  const f = await fixture(t, undefined, 'personal', { instruction: '整理为 Word 草稿。', downloadOnly: true, draftChatReceipt: true });
  const requestId = 'current-request';
  const job = { ...assistantGrant, requestId, status: 'blocked', delegation: true, failure: 'missing_output' };
  const channel = 'task-dsh-failed-word-draft';
  const current = (action = 'describe') => f.call(channel, requestId, 'failure-notice', 'workbench_failure', action);
  f.set({ hash: '#/chat/synthetic' });
  f.worker.grant(job);
  f.fileResults.set('failure-notice', { failed: true });
  f.fileResults.set('dispatch', { message: { turnId: 'task-intake', origin: 'model' } });
  assert.equal(await current(), undefined);

  const { file, deviceId } = await f.worker.failedDraft(requestId, fixtureDocx());
  const filename = '合成草稿.docx';
  assert.equal((await current()).filename, filename);
  assert.equal((await f.call(channel, requestId, 'dispatch', 'receipt', 'describe')).filename, filename);
  assert.equal(await f.call(channel, requestId, 'failure-notice', 'receipt', 'describe'), undefined);
  assert.equal(await f.call(channel, requestId, 'dispatch', 'workbench_failure', 'describe'), undefined);
  assert.equal(await f.call(channel, 'superseded-request', 'failure-notice', 'workbench_failure', 'reveal'), undefined);
  assert.equal(await f.call(channel, requestId, 'historical-notice', 'workbench_failure', 'reveal'), undefined);
  f.fileResults.set('failure-notice', { failed: true, withdrawn: true });
  assert.equal(await current('reveal'), undefined);
  f.fileResults.set('failure-notice', { failed: true });
  f.worker.execution({ deviceId: 'another-device' });
  assert.equal(await current('reveal'), undefined);
  f.worker.execution({ deviceId });
  f.worker.grant({ ...job, requestId: 'new-request' });
  assert.equal(await current('reveal'), undefined);
  f.worker.grant({ ...job, failure: 'authority_changed' });
  assert.equal(await current('reveal'), undefined);
  f.worker.grant(job);
  f.worker.summaryOnly(true);
  assert.equal(await current('reveal'), undefined);
  f.worker.summaryOnly(false);
  f.set({ hash: '#/workbench?task=synthetic-task' });
  assert.equal(await current('reveal'), undefined);
  f.set({ hash: '#/chat/synthetic' });
  assert.deepEqual(f.revealed, []);

  assert.equal((await current('reveal')).filename, filename);
  assert.equal(await fs.realpath(f.revealed[0]), await fs.realpath(file));
  await fs.writeFile(file, fixtureDocx('Changed copy'));
  assert.equal(await current('reveal'), undefined);
  assert.equal(f.revealed.length, 1);
  assert.equal(f.uploads(), 0);
  assert.equal(f.submissions.length, 0);
});

const officeArchive = path.join(client,'tools','plugins','dsh-research-workbench-0.7.2-deepchat-cordis.tgz');
const bundledOfficeExporter = await fs.stat(officeArchive).then(stat=>stat.isFile(),()=>false);

async function officeExporterDirectory(root) {
  const dir = path.join(root,'local-dsh','accounts',accountIdentity,'profiles','web','node_modules','dsh-research-workbench');
  await fs.mkdir(path.join(dir,'lib','workbench'),{recursive:true});
  return dir;
}

async function installOfficeExporter(root) {
  const dir = await officeExporterDirectory(root);
  for (const name of ['package.json','lib/workbench/office.js']) {
    const bytes = execFileSync('tar',['-xOf',officeArchive,`package/${name}`]);
    await fs.writeFile(path.join(dir,name),bytes);
  }
}

function assistantJobFixture(t, options={}) {
  return fixture(t, undefined, 'personal', {contractVersion:'0.78.0',...options});
}

test(`canonical personal job queues once on the correct account and delivers only its exact finished ${bundledOfficeExporter?'DOCX':'TeX'}`,async t=>{
  const researchGuidance = [{ selection: { groupId: 'analysis', skillId: 'fixture-method', moduleId: 'fixture-module' },
    documents: [{ kind: 'module', path: 'fixture/workflow.md', content: 'Check the protocol against independently obtained observations.' }], truncated: false }];
  const f=await assistantJobFixture(t,{scopedMemory:true,workbenchGuidance:{data:null,researchGuidance}}), worker=f.worker;
  const format = bundledOfficeExporter ? 'docx' : 'tex';
  if (bundledOfficeExporter) await installOfficeExporter(f.root);
  f.set({hash:'#/chat'});
  await worker.pass();
  assert.equal(worker.prompts.length,0);
  const filename=`用户指定名称.${format}`;
  const grant={...assistantGrant,format,delegation:true,outputFilename:filename,acceptanceCriteria:`One readable ${format.toUpperCase()}.`};
  worker.grant({...grant,authorizationRequired:true});
  worker.setup({requestId:assistantGrant.requestId,claimToken:'setup-token',workspaceReady:false});
  await worker.pass();
  assert.equal(worker.prompts.length,0);
  assert.deepEqual(worker.setupRequests,[]);
  worker.grant(grant);
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=personal'});
  await assert.rejects(f.call('task-dsh-prompt','Renderer provided alternate text',assistantGrant.requestId),/由工作台领取/);
  f.set({hash:'#/chat'});
  await worker.pass('member_B');
  assert.equal(worker.prompts.length,0);
  worker.ready(false);
  await worker.pass();
  assert.equal(worker.prompts.length,0);
  assert.deepEqual(worker.setupRequests,[]);
  worker.ready(true);
  await Promise.all([worker.pass(),worker.pass()]);
  assert.equal(worker.prompts.length,1);
  assert.equal(worker.prompts[0].requestId,assistantGrant.requestId);
  assert.ok(f.requests.includes('/api/v1/work-context/personal/synthetic-task'));
  assert.equal(f.requests.some(url=>url.endsWith('/scoped-memory')),false);
  assert.ok(f.requests.includes('/api/v1/me/workbench-jobs?edit=files-v1'));
  assert.ok(f.requests.includes('/api/v1/work/tasks/synthetic-task/workbench-setup?originals=chat-v2&edit=files-v1'));
  assert.equal(path.basename(worker.workDirectory()),'task-synthetic-task');
  assert.equal(path.basename(path.dirname(worker.workDirectory())),'20261208');
  const context = await worker.context();
  assert.match(context.content, /用户指定的原件和模板/);
  assert.match(context.content, /fixture-module/);
  assert.match(context.content, /independently obtained observations/);
  const saved = await worker.save(bundledOfficeExporter ? {title:'Scoped workbench test',body:'Verified fixture output.'}
    : {title:'Scoped workbench test',sections:[{title:'Scoped workbench test',body:'Verified fixture output.'}]});
  assert.equal(saved.filename,filename);
  const outputDirectory = bundledOfficeExporter ? path.join(worker.workDirectory(),`output-${assistantGrant.requestId}`) : worker.workDirectory();
  const bytes = await fs.readFile(path.join(outputDirectory,filename));
  const text = bundledOfficeExporter ? new (require('adm-zip'))(bytes).readAsText('word/document.xml') : bytes.toString('utf8');
  assert.match(text,/Verified fixture output/);
  if (bundledOfficeExporter) assert.equal([...text.matchAll(/Scoped workbench test/g)].length,1);
  await fs.writeFile(path.join(worker.workDirectory(),'unrelated.docx'),fixtureDocx());
  await worker.pass();
  assert.equal(f.submissions.length,0);
  assert.equal(worker.prompts.length,1);
  worker.finish(assistantGrant.requestId);
  await worker.tick();
  await worker.pass('member_B');
  assert.equal(f.submissions.length,0);
  f.set({valid:false});
  await assert.rejects(worker.pass(),/expired/);
  assert.equal(f.submissions.length,0);
  f.set({valid:true});
  await worker.pass();
  await worker.pass();
  assert.deepEqual(worker.blocked,[]);
  assert.equal(f.submissions.length,1);
  assert.equal(worker.uploaded.length,1);
  assert.equal(worker.uploaded[0].filename,filename);
  assert.deepEqual(Buffer.from(worker.uploaded[0].contentBase64,'base64'),bytes);
  assert.equal(f.submissions[0].workbenchRequestId,assistantGrant.requestId);
  assert.equal(f.submissions[0].sources.length,1);
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=personal',original:bytes});
  assert.equal(await f.call('task-dsh-download-delivery',f.submissions[0].sources[0].locator),true);
  assert.deepEqual(await fs.readFile(path.join(f.root,'saved.pptx')),bytes);
});

test('Word output respects literal instructions, named sections and filesystem basenames',
  { skip: !bundledOfficeExporter && 'Pinned Office exporter bundle has not been prepared' }, async t => {
  const cases = [
    { instruction: '请生成 Word，内容是「请携带 A & B。」；文档名叫「讨论记录」。', filename: '讨论记录.docx',
      model: { title: '模型另起标题', sections: [{ title: '默认小标题', body: '模型另写正文' }] },
      expected: ['讨论记录', '请携带 A &amp; B。'] },
    { instruction: '请新建一份 Word 文档\n标题：进展通报\n正文：请周五之前确认。', filename: '进展通报.docx',
      model: { title: '模型另起标题', body: '模型另写正文' }, expected: ['进展通报', '请周五之前确认。'] },
    { instruction: '写一份 Word，标题叫“组会记录”，正文写“周五讨论”。再加一节“准备材料”。', filename: '组会文件.docx',
      requested: '组会文件.docx', model: { title: '组会记录', sections: [{ title: '准备材料', body: '周五讨论' }] },
      expected: ['组会记录', '准备材料', '周五讨论'] },
    { instruction: '写一份 Word，整理本周进展。', filename: '_CON.._汇报.docx',
      model: { title: 'CON../汇报', body: '第一段。\n第二段。' }, expected: ['CON../汇报', '第一段。', '第二段。'] },
  ];
  for (const item of cases) await t.test(item.filename, async t => {
    const f = await assistantJobFixture(t, { instruction: item.instruction }), { worker } = f;
    await installOfficeExporter(f.root);
    worker.grant({ ...assistantGrant, delegation: true, instructions: item.instruction,
      ...(item.requested ? { outputFilename: item.requested } : {}) });
    worker.setup({requestId:assistantGrant.requestId,claimToken:'setup-token',workspaceReady:false});
    await worker.pass();
    const results = await Promise.all([worker.save(item.model), worker.save(item.model)]);
    assert.deepEqual(results.map(result => result.filename), [item.filename, item.filename]);
    const directory = path.join(worker.workDirectory(), `output-${assistantGrant.requestId}`);
    const bytes = await fs.readFile(path.join(directory, item.filename));
    assert.deepEqual(await fs.readdir(directory), [item.filename]);
    const xml = new (require('adm-zip'))(bytes).readAsText('word/document.xml');
    assert.deepEqual([...xml.matchAll(/<w:p>.*?<w:t[^>]*>(.*?)<\/w:t><\/w:r><\/w:p>/gu)].map(match => match[1]), item.expected);
  });
});

test('a delegated chat original must have authorized readable content before dispatch',async t=>{
  const original=Buffer.from('合成委托原文');
  const chatSource={messageId:'chat-input',filename:'源材料.txt',byteLength:original.length,sha256:createHash('sha256').update(original).digest('hex')};
  for (const readable of [true,false]) await t.test(readable?'readable text':'missing selected PDF pages',async t=>{
    const f=await assistantJobFixture(t,{instruction:'根据原文生成合成材料'}), worker=f.worker;
    f.set({hash:'#/chat',original});
    const material=readable ? chatSource : {...chatSource,filename:'没有可读页面.pdf'};
    worker.grant({...assistantGrant,format:'tex',delegation:true,chatSource:material});
    worker.setup({requestId:assistantGrant.requestId,claimToken:'setup-token',workspaceReady:false,chatSource:material});
    await worker.pass();
    if (readable) {
      assert.equal(worker.prompts.length,1);
      assert.deepEqual(JSON.parse(JSON.stringify((await worker.sources()).files)),[{filename:chatSource.filename,text:original.toString(),
        note:'根据原件正文另存一份新文件。'}]);
      assert.deepEqual(worker.blocked,[]);
    } else {
      assert.equal(worker.prompts.length,0);
      assert.equal(worker.blocked[0].reason,'unsupported_input');
      assert.equal(f.submissions.length,0);
    }
  });
});

test('assistant job skips unconfined permissions and a completed turn without the exact file leaves no delivery',async t=>{
  const f=await assistantJobFixture(t), worker=f.worker;
  worker.grant(assistantGrant);
  worker.permission('danger-full-access');
  await assert.rejects(worker.pass(),/工作目录写入权限/);
  assert.equal(worker.prompts.length,0);
  worker.permission('workspace-write');
  await worker.pass();
  await fs.writeFile(path.join(worker.workDirectory(),'different.docx'),fixtureDocx());
  worker.finish(assistantGrant.requestId);
  await worker.tick();
  await worker.pass();
  assert.equal(worker.blocked[0].reason,'missing_output');
  assert.equal(f.submissions.length,0);
  assert.equal(worker.uploaded.length,0);
});

test('workbench PPTX delivery preserves both generated slides after an authorized download',
  {skip: !bundledOfficeExporter && 'Pinned Office exporter bundle has not been prepared'},async t=>{
  const f=await assistantJobFixture(t), worker=f.worker;
  await installOfficeExporter(f.root);
  worker.grant({...assistantGrant,format:'pptx'});
  await worker.pass();
  const slides=[{title:'Evidence overview',body:'Summarize the supplied evidence.'},{title:'Next experiments',body:'Keep proposals separate from findings.'}];
  const saved=await worker.save({title:'Synthetic presentation',sections:slides});
  assert.match(saved.filename,/\.pptx$/);
  worker.finish(assistantGrant.requestId);
  await worker.tick();
  await worker.pass();
  const bytes=await fs.readFile(path.join(worker.workDirectory(),saved.filename));
  assert.equal(f.submissions.length,1);
  f.set({hash:'#/workbench?task=synthetic-task&taskKind=personal',original:bytes});
  await f.call('task-dsh-download-delivery',f.submissions[0].sources[0].locator);
  const opened=new (require('adm-zip'))(await fs.readFile(path.join(f.root,'saved.pptx')));
  assert.match(opened.readAsText('ppt/slides/slide1.xml'),/Evidence overview/);
  assert.match(opened.readAsText('ppt/slides/slide2.xml'),/Next experiments/);
});

test('new delegations read the real bytes of previously generated PPTX and XLSX outputs without carrying over their formatting',
  {skip: !bundledOfficeExporter && 'Pinned Office exporter bundle has not been prepared'}, async t=>{
  const content={pptx:{title:'实验汇报',sections:[{title:'现有结论',body:'样本 A & B'},{title:'下一步',body:'重新核对'}]},
    xlsx:{title:'实验表',rows:[['实验组','观察'],['A','复核 & 列表'],['B','']]}};
  for (const format of ['pptx','xlsx']) await t.test(format,async t=>{
    const previous=await assistantJobFixture(t,{instruction:'生成初版文件'});
    await installOfficeExporter(previous.root);
    previous.worker.grant({...assistantGrant,format});
    await previous.worker.pass();
    const {filename}=await previous.worker.save(content[format]);
    const bytes=await fs.readFile(path.join(previous.worker.workDirectory(),filename));
    const version=1, sha256=createHash('sha256').update(bytes).digest('hex');
    const original={id:'fixture-output',version,sha256};
    const f=await assistantJobFixture(t,{instruction:'根据这份初版另交一份修订稿'});
    f.fileResults.set(original.id,{bytes,metadata:{version,filename,sha256,byteLength:bytes.length}});
    f.worker.grant({...assistantGrant,format,delegation:true,sourceFiles:[original]});
    f.worker.setup({requestId:assistantGrant.requestId,claimToken:'setup-token',workspaceReady:false,source:original});
    await f.worker.pass();
    assert.equal(f.worker.prompts.length,1,JSON.stringify(f.worker.blocked));
    const [file]=(await f.worker.sources()).files;
    assert.equal(file.filename,filename);
    if(format==='pptx') assert.equal(file.excerpts[0].text,'第 1 张\n现有结论\n样本 A & B\n\n第 2 张\n下一步\n重新核对');
    else assert.deepEqual(JSON.parse(file.excerpts[0].text),content.xlsx.rows);
    assert.deepEqual(f.worker.blocked,[]);
  });
});

test('the expected manifest and byte length cannot authorize a modified Office exporter',async t=>{
  const f=await assistantJobFixture(t), worker=f.worker;
  const dir=await officeExporterDirectory(f.root);
  await fs.writeFile(path.join(dir,'package.json'),JSON.stringify({type:'module',name:'dsh-research-workbench',version:'0.7.2'}));
  const replacement=Buffer.alloc(17709,0x20);
  replacement.write('throw Error("unverified exporter was executed");');
  await fs.writeFile(path.join(dir,'lib','workbench','office.js'),replacement);
  worker.grant(assistantGrant);
  await worker.pass();
  await assert.rejects(worker.save({title:'Synthetic',sections:[{title:'Summary',body:'Fixture'}]}),/完整性校验/);
  assert.deepEqual(await fs.readdir(worker.workDirectory()),[]);
  assert.equal(f.submissions.length,0);
});
