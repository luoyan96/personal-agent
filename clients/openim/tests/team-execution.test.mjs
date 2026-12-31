import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildLocalDshRuntime} from '../../../integrations/deepseek-harness/desktop/build.mjs';
const module={exports:{}};
vm.runInNewContext(buildLocalDshRuntime(fileURLToPath(new URL('../',import.meta.url))).outputFiles[0].text,{module,exports:module.exports,require:createRequire(import.meta.url),process,Buffer,TextEncoder,URL,setTimeout,clearTimeout,setInterval,clearInterval});
const {DshTaskWorkspace,TeamExecution}=module.exports;
const target={kind:'research',taskId:'synthetic_task',title:'Literature',goal:'Cite the fixture sources',version:1};
const inputs={fingerprint:'original',entries:[],omitted:[]};
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'acceptcat-team-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const sessions=new Map(),workspaces=new Map(),events=[],requests=new Set(),promptArgs=[];
 let running=false,execution=null,deny=false,lose=false,loseClaim=false,cancels=0,prompts=0;
 const rpc=async(method,args)=>{
  if(method==='workspace/create'){const id='workspace_'+workspaces.size;workspaces.set(id,args.path);return {workspace:{workspaceId:id}};}
  if(method==='session/create'){sessions.set(args.sessionId,workspaces.get(args.workspaceId));return {sessionId:args.sessionId};}
  if(method==='session/projections')return sessions.has(args.sessionId)?{kind:'sequenced',asOfSeq:events.at(-1)?.seq||0,
   values:{permissions:{currentValue:'workspace-write'},workingDirectory:sessions.get(args.sessionId)}}:null;
  if(method==='session/events')return {cursor:args.throughSeq,records:events.map(event=>({event})),hasMore:false};
  if(method==='session/state')return {cursor:events.at(-1)?.seq??-1,running,pendingInput:[],queue:[]};
  if(method==='session/prompt'){if(!requests.has(args.requestId)){requests.add(args.requestId);prompts++;promptArgs.push(args);}if(lose){lose=false;throw Error('lost acknowledgement');}return {};}
  if(method==='session/cancel'){cancels++;return {};}
  return {};
 };
 const business=async(url,body)=>{
  if(url.endsWith('heartbeat'))return {};
  if(!body)return {execution,team:{}};
  if(url.endsWith('/claim')){
   if(execution?.requestId===body.requestId)return execution;
   if(execution&&['claimed','running','uncertain'].includes(execution.phase))throw Error('occupied');
   execution={id:'execution_'+body.requestId,deviceId:body.deviceId,requestId:body.requestId,phase:'claimed',deadlineAt:new Date(Date.now()+180000).toISOString()};
   if(body.scope)Object.assign(execution,{scope:body.scope,turnId:body.requestId,expiresAt:body.expiresAt});
   if(loseClaim){loseClaim=false;throw Error('lost claim acknowledgement');}
   return execution;
  }
  if(deny&&body.phase==='running')throw Error('permission revoked');
  if(execution?.scope&&body.turnId!==execution.turnId)throw Object.assign(Error('stale turn'),{status:409});
  if(execution?.scope&&body.phase==='claimed')return execution;
  execution={...execution,phase:body.phase,...(body.checkpoint?{checkpoint:body.checkpoint}:{}),...(body.retryable?{retryable:body.retryable}:{})};return execution;
 };
 const store=new DshTaskWorkspace(root,rpc,async()=>{});await store.open(target);
 const make=()=>{const c=new TeamExecution(store,business,async()=>{});t.after(()=>c.dispose());return c;};
 const coordinator=make();await coordinator.start();coordinator.dispose();
 return {root,store,coordinator,make,events,promptArgs,execution:()=>execution,prompts:()=>prompts,cancels:()=>cancels,
  advance: changes=>{execution={...execution,...changes};return execution;},
  deny:()=>deny=true,lose:()=>lose=true,loseClaim:()=>loseClaim=true,running:v=>running=v,expire:()=>execution.deadlineAt='2020-01-01T00:00:00.000Z'};
}
test('queue acknowledgement and an older completion never release the execution lock',async t=>{
 const f=await fixture(t);f.events.push({seq:1,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.prompt(target,'Compare sources','request_one',inputs);await f.coordinator.tick();assert.equal(f.execution().phase,'running');
 await assert.rejects(f.coordinator.prompt(target,'New intent','request_two',inputs),/occupied/);
 f.events.push({seq:2,type:'turn/start',data:{}},{seq:3,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();assert.equal(f.execution().phase,'finished');
 await f.coordinator.prompt(target,'Compare sources','request_one',inputs);assert.equal(f.prompts(),1);
});
test('lost prompt response and application restart retain the same request and identity',async t=>{
 const f=await fixture(t),id=(await f.store.load(target)).deviceId;f.lose();
 await assert.rejects(f.coordinator.prompt(target,'Compare sources','request_lost',inputs),/lost/);assert.equal(f.execution().phase,'uncertain');
 const restarted=f.make();await restarted.start();restarted.dispose();
 await restarted.prompt(target,'Compare sources','request_lost',inputs);assert.equal(f.prompts(),1);assert.equal((await f.store.load(target)).deviceId,id);
 f.events.push({seq:1,type:'turn/end',data:{reason:{kind:'completed'}}});await restarted.tick();assert.equal(f.execution().phase,'finished');
});
test('revocation or deadline requests local cancellation and keeps uncertain until terminal evidence',async t=>{
 const f=await fixture(t);await f.coordinator.prompt(target,'Compare sources','request_cancel',inputs);f.running(true);f.deny();
 await f.coordinator.tick();assert.equal(f.cancels(),1);assert.equal(f.execution().phase,'uncertain');
 f.expire();await f.coordinator.tick();assert.equal(f.execution().phase,'uncertain');
 f.running(false);f.events.push({seq:1,type:'turn/end',data:{reason:{kind:'aborted'}}});await f.coordinator.tick();assert.equal(f.execution().phase,'stopped');
});
test('different installations use different persistent device identities',async t=>{
 const a=await fixture(t),b=await fixture(t);assert.notEqual((await a.store.load(target)).deviceId,(await b.store.load(target)).deviceId);
 assert.equal((await a.store.open({...target,taskId:'another_task'})).deviceId,(await a.store.load(target)).deviceId);
});
test('an already running unmanaged local session cannot reserve a new server execution',async t=>{
 const f=await fixture(t);f.running(true);
 await assert.rejects(f.coordinator.prompt(target,'Compare sources','request_occupied',inputs),/已有运行/);
 assert.equal(f.execution(),null);assert.equal(f.prompts(),0);
});
test('a lost claim acknowledgement is recovered by exact request and device before dispatch',async t=>{
 const f=await fixture(t);f.loseClaim();
 const confirmation={fingerprint:'approved',verify:async()=>{}};
 const receipt=await f.coordinator.prompt(target,'Compare sources','request_confirmed',inputs,undefined,confirmation);
 assert.equal(receipt.phase,'running');
 assert.equal(f.prompts(),1);
 f.events.push({seq:1,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();assert.equal(f.execution().phase,'running');
 f.events.push({seq:2,type:'user/message',data:{source:{kind:'user-rpc',rpcId:'request_confirmed'}}},
  {seq:3,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();assert.equal(f.execution().phase,'finished');
 await f.coordinator.prompt(target,'Compare sources','request_confirmed',inputs,undefined,confirmation);
 assert.equal(f.prompts(),1);
});
test('an earlier assistant job with a missing journal finishes on its original device without a second prompt', async t => {
 const f = await fixture(t);
 const personal = {...target, kind:'personal', taskId:'existing_assistant_job'};
 const requestId = 'assistant_existing_request';
 await f.store.open(personal, undefined, true);
 const execution = await f.coordinator.prompt(personal, 'Prepare the report', requestId, inputs, async () => {});
 assert.equal(execution.phase, 'claimed');
 await fs.unlink(path.join(f.store.root, 'executions', 'personal-existing_assistant_job.json'));
 const restarted = f.make();
 await restarted.start();
 restarted.dispose();
 const binding = await f.store.load(personal);
 await restarted.restoreAssistantReceipt(personal, binding, {...execution, deviceId:'other-device'});
 assert.deepEqual(await fs.readdir(path.join(f.store.root, 'executions')), []);
 await restarted.restoreAssistantReceipt(personal, binding, execution);
 f.events.push({seq:1,type:'turn/start',data:{}},
   {seq:2,type:'user/message',data:{source:{kind:'user',rpcId:requestId}}},
   {seq:3,type:'turn/end',data:{reason:{kind:'completed'}}});
 await restarted.tick();
 assert.equal(f.execution().phase, 'finished');
 assert.equal(f.prompts(), 1);
 assert.deepEqual((await f.store.status(personal)).events.map(event => event.type).join(','), 'turn/start,turn/end');
});
test('an RC1 failure that restores the admitted input is reported without treating queue admission as completion', async t => {
 const f = await fixture(t);
 const personal = {...target, kind:'personal', taskId:'pre_step_failure'};
 const requestId = 'assistant_pre_step_failure';
 await f.store.open(personal, undefined, true);
 await f.coordinator.prompt(personal, 'Prepare the report', requestId, inputs, async () => {});
 const item = { id:'input-item', role:'user', source:{kind:'user',rpcId:requestId} };
 f.events.push({seq:1,type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[item]}},
   {seq:2,type:'turn/start',data:{turn:1}},
   {seq:3,type:'agent/inbox/spliced',data:{target:'next-turn',start:0,removedCount:1,inserted:[]}},
   {seq:4,type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[item]}},
   {seq:5,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
 await f.coordinator.tick();
 assert.equal(f.execution().phase, 'claimed');
 f.events.at(-1).data.reason.kind = 'error';
 await f.coordinator.tick();
 assert.equal(f.execution().phase, 'failed');
 assert.equal(await f.store.assistantFinishedTurn(personal, requestId), undefined);
 assert.equal(f.prompts(), 1);
});
test('scoped execution stages only selected files and continues a question in the same session',async t=>{
 const f=await fixture(t),requestId='9f784cd5-5e79-4cab-a761-d840fdd9b82f';
 const original=await f.store.load(target);
 await fs.writeFile(path.join(original.directory,'private.txt'),'private notes');
 const approved=path.join(f.root,'selected.txt');
 await fs.writeFile(approved,'approved source');
 await f.store.importLocal(target,[approved]);
 const [{sha256}]=(await f.store.load(target)).localMaterials;
 const materials=[{kind:'local',id:sha256,version:sha256}];
 const scope={fingerprint:'a'.repeat(64),goal:'Compare sources',taskVersion:target.version,materials,writes:'task_workspace',tools:['workspace']};
 const confirmation={scope,fingerprint:scope.fingerprint,
  prepare:()=>f.store.prepareExecutionWorkspace(target,requestId,materials),
  verify:b=>f.store.verifyTaskExecutionPermissions(b)};
 const first=await f.coordinator.prompt(target,scope.goal,requestId,inputs,undefined,confirmation);
 const binding=await f.store.load(target);
 assert.notEqual(binding.sessionId,original.sessionId);
 assert.deepEqual(await fs.readdir(binding.executionWorkspace.directory),['input-1-selected.txt']);
 assert.equal(await fs.readFile(path.join(binding.executionWorkspace.directory,'input-1-selected.txt'),'utf8'),'approved source');
 assert.match(f.promptArgs[0].content[0].text,/input-1-selected\.txt/);
 assert.doesNotMatch(f.promptArgs[0].content[0].text,/private\.txt|private notes/);
 f.events.push({seq:1,type:'user/message',data:{source:{kind:'user-rpc',rpcId:requestId}}},
  {seq:2,type:'assistant/message',data:{message:{content:[{type:'text',text:'<acceptcat-question>{"question":"Which unit?","progress":"Prepared the table."}</acceptcat-question>'}]}}},
  {seq:3,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'waiting_input');
 assert.equal(f.execution().checkpoint.question,'Which unit?');
 assert.equal(f.execution().checkpoint.portable,false);
 const resumed=f.advance({phase:'claimed',turnId:'continue_one',continuation:{action:'answer',answer:'Use grams'}});
 assert.equal((await f.coordinator.continue(target,resumed,inputs,confirmation)).id,first.id);
 assert.equal(f.promptArgs[1].sessionId,binding.sessionId);
 assert.match(f.promptArgs[1].content[0].text,/Prepared the table.*Use grams/s);
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'claimed');
 f.events.push({seq:4,type:'user/message',data:{source:{kind:'user-rpc',rpcId:'continue_one'}}},
  {seq:5,type:'turn/start',data:{}});
 f.running(true);
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'running');
 f.running(false);
 f.events.push({seq:6,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'finished');
 assert.equal(f.prompts(),2);
});
test('pause keeps the run before a terminal device event and resumes the same local workspace',async t=>{
 const f=await fixture(t),requestId='447f9440-3c17-471b-96db-a02587ff6c1b';
 const scope={fingerprint:'b'.repeat(64),goal:'Check files',taskVersion:target.version,materials:[],writes:'task_workspace',tools:[]};
 const confirmation={scope,fingerprint:scope.fingerprint,
  prepare:()=>f.store.prepareExecutionWorkspace(target,requestId,[]),
  verify:b=>f.store.verifyTaskExecutionPermissions(b)};
 await f.coordinator.prompt(target,scope.goal,requestId,inputs,undefined,confirmation);
 f.running(true);
 f.advance({phase:'pause_requested'});
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'pause_requested');
 assert.equal(f.cancels(),1);
 f.running(false);
 f.events.push({seq:1,type:'user/message',data:{source:{kind:'user-rpc',rpcId:requestId}}},
  {seq:2,type:'assistant/message',data:{message:{content:[{type:'text',text:'Identified the two textual notes.'}]}}},
  {seq:3,type:'turn/end',data:{reason:{kind:'aborted'}}});
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'paused');
 assert.equal(f.execution().checkpoint.portable,true);
 assert.equal(f.execution().checkpoint.progress,'Identified the two textual notes.');
 await f.coordinator.continue(target,f.advance({phase:'claimed',turnId:'resume_one',continuation:{action:'resume'}}),inputs,confirmation);
 assert.equal(f.prompts(),2);
 assert.equal(f.promptArgs[0].sessionId,f.promptArgs[1].sessionId);
});

test('restarting a scoped session with no live turn keeps the lock for the original device',async t=>{
 const f=await fixture(t),requestId='scoped_disconnect';
 const scope={fingerprint:'c'.repeat(64),goal:'Check synthetic files',taskVersion:target.version,materials:[],writes:'task_workspace',tools:[]};
 const confirmation={scope,fingerprint:scope.fingerprint,
  prepare:()=>f.store.prepareExecutionWorkspace(target,requestId,[]),
  verify:b=>f.store.verifyTaskExecutionPermissions(b)};
 const first=await f.coordinator.prompt(target,scope.goal,requestId,inputs,undefined,confirmation);
 assert.equal(first.phase,'claimed');
 f.events.push({seq:1,type:'user/message',data:{source:{kind:'user-rpc',rpcId:requestId}}},
  {seq:2,type:'turn/start',data:{}});
 f.running(true);
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'running');
 f.running(false);
 const restarted=f.make();await restarted.start();restarted.dispose();
 await restarted.tick();
 assert.equal(f.execution().phase,'uncertain');
 await restarted.tick();
 assert.equal(f.execution().phase,'uncertain');
 await assert.rejects(restarted.prompt(target,scope.goal,'new_request',inputs,undefined,confirmation),/occupied/);
 assert.equal(f.prompts(),1);
 f.events.push({seq:3,type:'turn/end',data:{reason:{kind:'completed'}}});
 await restarted.tick();
 assert.equal(f.execution().phase,'finished');
});

test('a question reached after a tool call stays tied to the original local workspace',async t=>{
 const f=await fixture(t),requestId='scoped_tool_question';
 const scope={fingerprint:'d'.repeat(64),goal:'Check synthetic sources',taskVersion:target.version,materials:[],writes:'task_workspace',tools:[]};
 const confirmation={scope,fingerprint:scope.fingerprint,
  prepare:()=>f.store.prepareExecutionWorkspace(target,requestId,[]),
  verify:b=>f.store.verifyTaskExecutionPermissions(b)};
 await f.coordinator.prompt(target,scope.goal,requestId,inputs,undefined,confirmation);
 f.events.push({seq:1,type:'user/message',data:{source:{kind:'user-rpc',rpcId:requestId}}},
  {seq:2,type:'tool/call',data:{}},
  {seq:3,type:'assistant/message',data:{message:{content:[{type:'text',text:'<acceptcat-question>{"question":"Which unit?","progress":"Checked the workspace."}</acceptcat-question>'}]}}},
  {seq:4,type:'turn/end',data:{reason:{kind:'completed'}}});
 await f.coordinator.tick();
 assert.equal(f.execution().phase,'waiting_input');
 assert.equal(f.execution().checkpoint.portable,false);
});

test('the device assigned to a portable checkpoint restores the progress and answer in its own session',async t=>{
 const source=await fixture(t),destination=await fixture(t);
 const sourceBinding=await source.store.load(target);
 const destinationBinding=await destination.store.load(target);
 const requestId='scoped_portable',scope={fingerprint:'e'.repeat(64),goal:'Compare the notes',
  taskVersion:target.version,materials:[],writes:'task_workspace',tools:[]};
 const execution={id:'original_execution',requestId,deviceId:destinationBinding.deviceId,
  phase:'claimed',turnId:'continued_on_second_device',scope,deadlineAt:new Date(Date.now()+180000).toISOString(),
  checkpoint:{portable:true,progress:'Listed two measurements.',question:'Which unit?'},
  continuation:{action:'answer',answer:'Use grams.'}};
 const confirmation={scope,fingerprint:scope.fingerprint,
  prepare:()=>destination.store.prepareExecutionWorkspace(target,requestId,[]),
  verify:b=>destination.store.verifyTaskExecutionPermissions(b)};
 await assert.rejects(source.coordinator.continue(target,execution,inputs,confirmation),/本设备未领取/);
 const claimed=destination.advance(execution);
 assert.equal((await destination.coordinator.continue(target,claimed,inputs,confirmation)).id,execution.id);
 assert.equal(source.prompts(),0);
 assert.equal(destination.prompts(),1);
 const [prompt]=destination.promptArgs;
 assert.notEqual(prompt.sessionId,sourceBinding.sessionId);
 assert.equal(prompt.sessionId,(await destination.store.load(target)).sessionId);
 assert.match(prompt.content[0].text,/Listed two measurements\..*Which unit\?.*Use grams\./s);
});
