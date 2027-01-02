import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DshTaskWorkspace, taskKey, type DshTaskEvent, type TaskTarget, type TaskContext, type TaskBinding } from './task-workspace';
import type { WorkInputs } from './work-memory';
import type { ExecutionCheckpoint, ExecutionScope, WorkExecution } from '../../../packages/contracts/src/team-work';

import { localDeviceId } from './device-identity';
type Receipt={target:TaskTarget;execution:WorkExecution;sessionId:string;baseline:number;exactRequest?:boolean;networkFailures?:number};
type Business=(url:string,body?:unknown,key?:string)=>Promise<any>;
type ReportPhase = Exclude<WorkExecution['phase'],'pause_requested'|'stop_requested'|'revoked'>;
type Confirmation = {
  fingerprint:string;
  verify:(binding:TaskBinding)=>Promise<void>;
  scope?:ExecutionScope;
  expiresAt?:string;
  prepare?():Promise<TaskBinding>;
};
const active=(e:WorkExecution|null)=>!!e&&['claimed','running','uncertain','pause_requested','paused','waiting_input','stop_requested'].includes(e.phase);
const controllable=(e:WorkExecution)=>['claimed','running','uncertain'].includes(e.phase);
const terminalFailure=(error:unknown)=>[400,403,404,409].includes((error as {status?:number})?.status??0);

function lastVisibleReply(events:DshTaskEvent[]){
  const final=events.filter(e=>e.type==='assistant/message').at(-1);
  return final?.data.message?.content?.filter((part:{type:string})=>part.type==='text')
    .map((part:{text?:string})=>part.text??'').join('\n').trim();
}
function question(events:DshTaskEvent[],end:DshTaskEvent):Omit<ExecutionCheckpoint,'portable'>|undefined {
  const output=lastVisibleReply(events.filter(e=>e.seq<end.seq));
  const encoded=/^<acceptcat-question>([\s\S]{1,4000})<\/acceptcat-question>$/.exec(output??'')?.[1];
  if(!encoded)return;
  try{
    const parsed=JSON.parse(encoded);
    if(typeof parsed.question!=='string'||typeof parsed.progress!=='string')return;
    const question=parsed.question.trim(),progress=parsed.progress.trim();
    if(question&&question.length<=800&&progress&&progress.length<=2400)return {question,progress};
  }catch{/* Ordinary model output is left in the workbench. */}
}

function transient(end:DshTaskEvent) {
  const failure=end.data.reason?.failure;
  const code=String(failure?.code??end.data.reason?.code??'').toLowerCase();
  return ['timeout','request_timeout','overloaded','service_unavailable','rate_limit','rate_limited','network_error'].includes(code);
}

/** Journals survive renderer navigation/restart. A lost heartbeat never grants another device the lock. */
export class TeamExecution {
  private busy=false;
  private dispatching=new Set<string>();
  private timer?:ReturnType<typeof setInterval>;
  private receipts=new Map<string,Receipt>();
  private directory:string;
  constructor(private store:DshTaskWorkspace,private business:Business,private valid:()=>Promise<void>){
    this.directory=path.join(store.root,'executions');
  }
  private url(t:TaskTarget){return `/api/v1/work-execution/${t.kind}/${t.taskId}`;}
  private async save(r:Receipt){
    await mkdir(this.directory,{recursive:true});
    const file=path.join(this.directory,taskKey(r.target)+'.json'),temp=file+'.'+randomUUID()+'.tmp';
    await writeFile(temp,JSON.stringify(r),{mode:0o600});await rename(temp,file);
    this.receipts.set(taskKey(r.target),r);
  }
  async start(){
    await mkdir(this.directory,{recursive:true});
    for(const file of await readdir(this.directory))if(file.endsWith('.json')){
      const r=JSON.parse(await readFile(path.join(this.directory,file),'utf8')) as Receipt;
      if(file!==taskKey(r.target)+'.json')throw Error('本机执行记录损坏。');
      this.receipts.set(taskKey(r.target),r);
    }
    await this.heartbeat();
    this.timer=setInterval(()=>{void this.tick().catch(()=>{});},5000);this.timer.unref();
  }
  async heartbeat(){
    await this.business('/api/v1/work/devices/heartbeat',{deviceId:await localDeviceId(this.store.root)});
  }
  dispose(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}
  private report(r:Receipt,phase:ReportPhase,details?:{checkpoint?:ExecutionCheckpoint;retryable?:boolean}):Promise<WorkExecution>{
    return this.business(this.url(r.target)+'/report',{executionId:r.execution.id,deviceId:r.execution.deviceId,requestId:r.execution.requestId,phase,
      ...(r.execution.turnId?{turnId:r.execution.turnId}:{}),...details});
  }
  private async remove(r:Receipt){
    await unlink(path.join(this.directory,taskKey(r.target)+'.json')).catch((error:NodeJS.ErrnoException)=>{
      if(error.code!=='ENOENT')throw error;
    });
    this.receipts.delete(taskKey(r.target));
  }
  async idle(target:TaskTarget){
    const {execution}=await this.business(this.url(target));
    if(active(execution))throw Error('已有设备执行或结果待核对，请在原设备核对本轮结果后继续。');
  }
  async reconcileAssistantRetry(context: TaskContext, previousRequestId: string) {
    const key = taskKey(context);
    return this.store.exclusive({ ...context, taskId: context.taskId + '-lease' }, async () => {
      const receipt = this.receipts.get(key);
      const binding = await this.store.load(context);
      if (!receipt && binding?.pending?.requestId !== previousRequestId) return true;
      if (this.busy || !binding?.assistantManaged || receipt && receipt.execution.requestId !== previousRequestId) return false;
      this.dispatching.add(key);
      try {
        const { execution }: { execution: WorkExecution | null } = await this.business(this.url(context));
        if (!execution || execution.scope || execution.requestId !== previousRequestId ||
            execution.deviceId !== binding.deviceId || (receipt && receipt.execution.id !== execution.id) ||
            !['failed', 'stopped', 'finished'].includes(execution.phase)) return false;
        const state = await this.store.status(context, { requestId: previousRequestId, baseline: receipt?.baseline ?? -1 });
        if (!state || state.phase === 'running' || state.requestEvidence?.queued) return false;
        await this.valid();
        await this.store.abandonPending(context, previousRequestId);
        if (receipt) await this.remove(receipt);
        return true;
      } finally { this.dispatching.delete(key); }
    });
  }
  async restoreAssistantReceipt(target: TaskTarget, binding: TaskBinding, execution: WorkExecution) {
    const key = taskKey(target);
    if (target.kind !== 'personal' || taskKey(binding) !== key || !binding.assistantManaged || execution.scope ||
        !controllable(execution) || binding.deviceId !== execution.deviceId ||
        (binding.lastRequestId !== execution.requestId && binding.pending?.requestId !== execution.requestId)) return;
    await this.store.exclusive({ ...target, taskId: target.taskId + '-lease' }, async () => {
      const current = this.receipts.get(key);
      if (current && current.execution.id !== execution.id) throw Error('上一轮本机回执尚未核对。');
      if (current?.sessionId === binding.sessionId && current.exactRequest) return;
      await this.valid();
      // Earlier clients could lose the local journal after the server claim.
      // Reconcile existing evidence using the original request ID and session.
      await this.save({ target, execution, sessionId: binding.sessionId, baseline: -1, exactRequest: true });
    });
  }
  async prompt(context:TaskContext,text:string,requestId:string,inputs:WorkInputs,
    beforeDispatch?: (binding: TaskBinding) => Promise<void>,
    confirmation?: Confirmation){
    // One bridge invocation per task, including claim and its local durable receipt.
    return this.store.exclusive({...context,taskId:context.taskId+'-lease'},async()=>{
      const before=await this.store.status(context);if(!before)throw Error('请先打开工作区。');
      const previous=this.receipts.get(taskKey(context));
      if(before.phase==='running'&&previous?.execution.requestId!==requestId)
        throw Error('本机会话已有运行，请先核对。');
      const deviceId=await localDeviceId(this.store.root);
      const execution:WorkExecution=await this.business(this.url(context)+'/claim',{
        deviceId,requestId,...(confirmation?{expectedVersion:context.version}:{}),
        ...(confirmation?.scope?{scope:confirmation.scope,...(confirmation.expiresAt?{expiresAt:confirmation.expiresAt}:{})}:{}),
      },requestId).catch(async error=>{
        if(!confirmation || typeof (error as {status?:number}).status==='number')throw error;
        const current=await this.business(this.url(context)).catch(()=>undefined);
        if(current?.execution?.requestId===requestId&&current.execution.deviceId===deviceId)return current.execution;
        throw error;
      });
      if(execution.scope){
        if(!controllable(execution)||execution.turnId!==requestId)return execution;
        if(!confirmation?.scope)throw Error('请核对原授权。');
        return this.dispatchScoped(context,execution,text,inputs,confirmation);
      }
      if(!active(execution))return execution;
      const key=taskKey(context);
      let r=this.receipts.get(key);
      if(r&&r.execution.id!==execution.id)throw Error('上一轮本机回执尚未核对。');
      this.dispatching.add(key);
      try{
        if(!r){
          if(before.phase==='running')throw Error('本机会话已有运行，请先核对。');
          r={target:{kind:context.kind,taskId:context.taskId},execution,sessionId:before.binding.sessionId,
            baseline:Math.max(0,...before.events.map(e=>e.seq)),...(beforeDispatch||confirmation?{exactRequest:true}:{})};
          await this.save(r);
        }
        await this.store.prompt(context,text,requestId,inputs,beforeDispatch,confirmation);
        const b=await this.store.load(context);
        if(b&&b.sessionId!==r.sessionId){r.sessionId=b.sessionId;r.baseline=0;await this.save(r);}
        return beforeDispatch ? execution : await this.report(r,'running') as WorkExecution;
      }catch(error){if(r)await this.report(r,'uncertain').catch(()=>{});throw error;}
      finally{this.dispatching.delete(key);}
    });
  }
  async continue(context:TaskContext,execution:WorkExecution,inputs:WorkInputs,confirmation:Confirmation){
    if(!execution.scope||!execution.turnId||!execution.continuation||
        execution.deviceId!==await localDeviceId(this.store.root)||!controllable(execution))
      throw Error('本设备未领取该恢复点。');
    const {action,answer}=execution.continuation;
    const text=action==='answer'
      ? ['继续已中断的同一项执行。原要求：'+execution.scope.goal,
        '恢复点：'+(execution.checkpoint?.progress??''),'原问题：'+(execution.checkpoint?.question??''),'责任人的回答：'+answer].join('\n')
      : ['继续原执行目标：'+execution.scope.goal,
        action==='retry'?'上一步出现临时错误。核对本机已写入的文件，仅重试未完成的步骤。':'从恢复点、当前工作台记录和已保存的文件继续未完成的步骤。',
        ...(action==='resume'&&execution.checkpoint?.progress?['恢复点：'+execution.checkpoint.progress]:[])].join('\n');
    return this.store.exclusive({...context,taskId:context.taskId+'-lease'},()=>this.dispatchScoped(context,execution,text,inputs,confirmation));
  }
  private async dispatchScoped(context:TaskContext,execution:WorkExecution,text:string,inputs:WorkInputs,confirmation:Confirmation){
    const key=taskKey(context),turnId=execution.turnId!;
    const previous=this.receipts.get(key);
    if(previous&&previous.execution.id!==execution.id)throw Error('上一轮设备回执还待核对。');
    this.dispatching.add(key);
    let receipt:Receipt|undefined;
    try{
      const binding=await confirmation.prepare?.()??await this.store.load(context);
      if(!binding)throw Error('请先打开执行工作区。');
      const state=await this.store.status(context);
      if(!state)throw Error('工作区状态暂不可核对。');
      receipt=previous?.execution.turnId===turnId?previous:{
        target:{kind:context.kind,taskId:context.taskId},execution,sessionId:binding.sessionId,
        baseline:Math.max(0,...state.events.map(event=>event.seq)),exactRequest:true,
      };
      if(!previous||previous.execution.turnId!==turnId)await this.save(receipt);
      await this.report(receipt,'claimed');
      await this.store.prompt(context,text,turnId,inputs,undefined,{
        fingerprint:confirmation.fingerprint,scoped:true,
        verify:async current=>{
          await confirmation.verify(current);
          await this.report(receipt!,'claimed');
        },
      });
      // The prompt acknowledgement may represent a queued request. The next
      // poll independently verifies the matching live turn.
      return execution;
    }catch(error){
      if(receipt){
        if(terminalFailure(error))await this.store.cancel(context).catch(()=>{});
        await this.report(receipt,'uncertain').catch(()=>{});
      }
      throw error;
    }finally{this.dispatching.delete(key);}
  }
  private async tickScoped(r:Receipt){
    // Re-read the authoritative turn before inspecting or acknowledging a restarted process.
    const current:WorkExecution|null=(await this.business(this.url(r.target))).execution;
    const state=await this.store.status(r.target,{requestId:r.execution.turnId!,baseline:r.baseline});
    if(!state||state.binding.sessionId!==r.sessionId){
      await this.report(r,'uncertain');
      return;
    }
    if(!current||current.id!==r.execution.id||current.turnId!==r.execution.turnId||current.deviceId!==r.execution.deviceId){
      if(state.phase==='running')await this.store.cancel(r.target);
      else await this.remove(r);
      return;
    }
    r.execution=current;
    const end=state.requestEvidence?.end;
    const events=state.events.filter(e=>e.seq>r.baseline);
    if(current.phase==='paused'||current.phase==='waiting_input'||current.phase==='failed'||
        current.phase==='finished'||current.phase==='stopped'){
      if(state.phase==='running')await this.store.cancel(r.target);
      else await this.remove(r);
      return;
    }
    const expired=!!current.expiresAt&&Date.now()>=Date.parse(current.expiresAt);
    if(current.phase==='pause_requested'||current.phase==='stop_requested'||current.phase==='revoked'||expired){
      if(state.phase==='running')await this.store.cancel(r.target);
      else if(end||state.binding.lastRequestId!==current.turnId&&!state.binding.pending){
        if(current.phase==='pause_requested'&&!expired){
          const noLocalState=!current.scope?.materials.length&&
            !events.some(event=>event.type==='tool/call'||event.type==='tool/result')&&
            await this.store.portableExecutionCheckpoint(state.binding);
          const prior=current.checkpoint?.portable?current.checkpoint.progress:undefined;
          const progress=end?.data.reason?.kind==='aborted'
            ? (lastVisibleReply(events)??prior)?.slice(0,2400)
            : !end&&!current.continuation?'设备在派发前暂停，尚无已执行步骤。':undefined;
          await this.report(r,'paused',noLocalState&&progress?{checkpoint:{progress,portable:true}}:undefined);
        }else await this.report(r,'stopped');
        await this.remove(r);
      }
      return;
    }
    if(end&&state.phase!=='running'){
      if(end.data.reason?.kind==='completed'){
        const checkpoint=question(events.filter(event=>event.seq>(state.requestEvidence?.inputSeq??r.baseline)),end);
        if(checkpoint)await this.report(r,'waiting_input',{checkpoint:{
          ...checkpoint,portable:!current.scope?.materials.length&&
            !events.some(event=>event.type==='tool/call'||event.type==='tool/result')&&
            await this.store.portableExecutionCheckpoint(state.binding),
        }});
        else await this.report(r,'finished');
      }else if(end.data.reason?.kind==='aborted')await this.report(r,'stopped');
      else await this.report(r,'failed',{retryable:transient(end)});
      await this.remove(r);
      return;
    }
    if(events.filter(e=>e.type==='assistant/attempt').length>=12||Date.now()>=Date.parse(current.deadlineAt)){
      await this.store.cancel(r.target);
      await this.report(r,'uncertain');
      return;
    }
    const received=state.requestEvidence?.received;
    if(state.phase==='running'&&received&&!end)await this.report(r,'running');
    else if(current.phase==='running'||state.phase==='interrupted'&&received)await this.report(r,'uncertain');
  }
  async tick(){
    if(this.busy)return;this.busy=true;
    try{
      try{await this.valid();}catch{this.dispose();return;}
      await this.heartbeat().catch(()=>{});
      for(const r of this.receipts.values()){
        if(this.dispatching.has(taskKey(r.target)))continue;
        if(r.execution.scope){
          try{
            await this.tickScoped(r);
            r.networkFailures=0;
          }catch(error){
            r.networkFailures=(r.networkFailures??0)+1;
            if(terminalFailure(error)||r.networkFailures>=3){
              await this.store.cancel(r.target).catch(()=>{});
              const state=await this.store.status(r.target,{requestId:r.execution.turnId!,baseline:r.baseline}).catch(()=>undefined);
              if(state?.requestEvidence?.end?.data.reason?.kind==='aborted'&&state.phase!=='running')
                await this.report(r,'stopped').then(()=>this.remove(r)).catch(()=>{});
              else await this.report(r,'uncertain').catch(()=>{});
            }
          }
          continue;
        }
        let state;
        try {
          state=await this.store.status(r.target,r.exactRequest?{requestId:r.execution.requestId,baseline:r.baseline}:undefined);
        } catch {
          // Managed file tools recheck the live grant before they read or write.
          // Keep their receipt for reconciliation if passive DSH history is temporarily unavailable.
          const binding = await this.store.load(r.target).catch(() => undefined);
          if (!binding?.assistantManaged) await this.store.cancel(r.target).catch(()=>{});
          await this.report(r,'uncertain').catch(()=>{});
          continue;
        }
        try{
          if(!state||state.binding.sessionId!==r.sessionId){await this.report(r,'uncertain');continue;}
          const events=state.events.filter(e=>e.seq>r.baseline);
          const end=r.exactRequest
            ? state.requestEvidence?.end
            : [...events].reverse().find(e=>e.type==='turn/end');
          // queue acceptance, idle session, or an old turn/end alone is never proof of completion.
          if(end&&state.phase!=='running'){
            const phase=end.data.reason?.kind==='completed'?'finished':end.data.reason?.kind==='aborted'?'stopped':'failed';
            await this.report(r,phase);
            await unlink(path.join(this.directory,taskKey(r.target)+'.json'));
            this.receipts.delete(taskKey(r.target));continue;
          }
          const attempts=state.events.filter(e=>e.seq>r.baseline&&e.type==='assistant/attempt').length;
          if(Date.now()>=Date.parse(r.execution.deadlineAt)||attempts>=12){
            await this.store.cancel(r.target);await this.report(r,'uncertain');continue;
          }
          if (r.exactRequest && (!state.requestEvidence?.received || state.phase !== 'running')) {
            if (!state.requestEvidence?.received && (state.requestEvidence?.queued || state.binding.lastRequestId === r.execution.requestId)) continue;
            await this.report(r,'uncertain');
            continue;
          }
          await this.report(r,'running');
        }catch{
          // Permission revocation/network loss stops local work; retain the lock until a terminal event can be verified.
          await this.store.cancel(r.target).catch(()=>{});
          await this.report(r,'uncertain').catch(()=>{});
        }
      }
    }finally{this.busy=false;}
  }
}
