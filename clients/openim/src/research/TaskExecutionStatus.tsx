import { Alert, Button, Input, Modal, Space } from 'antd';
import { useEffect, useState } from 'react';
import type { RequestFor } from '@research-agent-platform/contracts';
import { ResearchApiError, researchApi } from './api';
import { useResearchRead } from './useResearchRead';
import { deviceExecutionLabels, teamWorkLabel } from './workspace-labels';
import type { TaskTarget } from '../../../../integrations/deepseek-harness/desktop/task-workspace';
import { usePersonalOperation } from './usePersonalOperation';
import { useBrowserOnline } from './useBrowserOnline';
import { DeliveryDetails } from './DeliverySummary';

type Action = RequestFor<'controlWorkExecution'>['body']['action'];
const labels:Record<Action,string> = {
  pause:'暂停本轮', resume:'恢复本轮', stop:'停止本轮', revoke:'撤销执行授权',
  renew:'续期授权', answer:'回答并继续', retry:'重试未完成步骤',
};

export function TaskExecutionStatus({target,failure,compact=false,showReceipt=false}: {
  target:TaskTarget; failure?: { title:string; description:string }; compact?: boolean; showReceipt?: boolean;
}){
  const online=useBrowserOnline();
  const read=useResearchRead(
    signal=>researchApi('workExecution',{params:{kind:target.kind,id:target.taskId},signal}),
    `execution:${target.kind}:${target.taskId}`, online,
    {keepDataOnError: failure => !(failure instanceof ResearchApiError) || failure.status >= 500},
  );
  const operation=usePersonalOperation(true,`execution-controls:${target.kind}:${target.taskId}`);
  const [dialog,setDialog]=useState<{action:Action;executionId:string;revision:number;initial?:string}>();
  const [value,setValue]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    if(!online)setDialog(undefined);
  },[online]);
  const e=read.data?.data.execution,team=read.data?.data.team;
  const control=window.electronAPI?.localDsh?.taskExecutionControl;
  if(!online)return <Alert type="warning" message="当前离线，联网后可核对执行状态。"/>;
  if(read.error)return <Alert type="warning" message="暂时无法核对共享执行状态" description={<>
    <p>{read.error}</p>
    {e && <p>设备上次回执 <time dateTime={e.heartbeatAt}>{new Date(e.heartbeatAt).toLocaleString()}</time></p>}
  </>}/>;
  if(!team&&!e)return null;
  const expiresAt=e?.expiresAt?Date.parse(e.expiresAt):Infinity;
  const expired=expiresAt<=Date.now();
  const expiring=expiresAt-Date.now()<=86400000;
  const mayControl=e?.scope&&e.revision!==undefined&&control&&!e.revokedAt;
  const canRenew=!!(mayControl&&e?.expiresAt&&['claimed','running','uncertain','paused','waiting_input','pause_requested'].includes(e.phase));
  const canPause=!!(mayControl&&!expired&&['claimed','running','uncertain'].includes(e!.phase));
  const canStop=!!(mayControl&&['claimed','running','uncertain','paused','waiting_input','pause_requested','failed'].includes(e!.phase));
  const open=(action:Action)=>{
    if(!e||e.revision===undefined)return;
    setValue(action==='answer'?e.continuation?.answer??"":"");
    setError("");
    setDialog({action,executionId:e.id,revision:e.revision,initial:action==='answer'?e.continuation?.answer:undefined});
  };
  const submit=async()=>{
    if(!dialog||busy||!control||dialog.executionId!==e?.id)return;
    const {isCurrent}=operation.capture();
    setBusy(true);
    setError("");
    try{
      let expiry:string|undefined;
      if(dialog.action==='renew'){
        const time=Date.parse(value);
        if(!Number.isFinite(time)||time<=Math.max(Date.now(),expiresAt))throw Error("请选择晚于原授权截止时间的新时间。");
        expiry=new Date(time).toISOString();
      }
      await control(target,{action:dialog.action,executionId:dialog.executionId,revision:dialog.revision,
        ...(dialog.action==='answer'?{answer:value.trim()}:{}),...(expiry?{expiresAt:expiry}:{})});
      if(isCurrent())setDialog(undefined);
    }catch(failure){
      if(isCurrent())setError(failure instanceof Error?failure.message:"操作未收到设备回执，请核对本轮。");
    }finally{
      if(isCurrent()){
        setBusy(false);
        await read.refresh();
      }
    }
  };
  const pendingContinuation=e?.continuation&&['claimed','uncertain'].includes(e.phase)?e.continuation:undefined;
  const timestamps = e && <p>
      第 {e.rounds} 轮 · 设备领取 <time dateTime={e.startedAt}>{new Date(e.startedAt).toLocaleString()}</time>
      {" · "}上次回执 <time dateTime={e.heartbeatAt}>{new Date(e.heartbeatAt).toLocaleString()}</time>
    </p>;
  const routineStatus = compact && showReceipt && e && ['claimed','running','finished'].includes(e.phase) &&
    !pendingContinuation && !canStop && !canRenew;
  const panel = <Alert type={e?.phase==='uncertain'||e?.phase==='failed'||(compact&&(expired||e?.phase==='waiting_input'))?'warning':'info'}
    message={team?`${team.agentName} · ${team.ownerName}的助手 · ${teamWorkLabel(team.status)}`:e ? deviceExecutionLabels[e.phase] : teamWorkLabel('ready')} description={<>
    {!compact && timestamps}
    {e?.phase==='uncertain'&&<p>请在原设备打开本任务，核对工作台会话、文件及原请求。</p>}
    {e?.phase==='failed'&&<p>{failure?.description ?? '请到工作台查看失败位置和已生成的文件。'}</p>}
    {e?.expiresAt && (!compact || expired || (expiring && canRenew)) && <p>
      授权{expired?"已到期":"截止"} <time dateTime={e.expiresAt}>{new Date(e.expiresAt).toLocaleString()}</time>
      {expiring&&!expired&&canRenew&&"，可在此续期"}
    </p>}
    {e?.phase==='waiting_input'&&e.checkpoint&&<p><strong>{e.checkpoint.question}</strong></p>}
    {e?.scope&&['paused','waiting_input'].includes(e.phase)&&<p>
      {e.checkpoint?.portable?"可在本账号的其他在线设备继续。":"恢复点与本机记录关联，请在原设备继续。"}
    </p>}
    {mayControl&&<Space wrap>
      {canPause&&<Button size="small" onClick={()=>open('pause')}>{labels.pause}</Button>}
      {!expired&&e?.phase==='paused'&&<Button size="small" type="primary" onClick={()=>open('resume')}>{labels.resume}</Button>}
      {!expired&&e?.phase==='waiting_input'&&<Button size="small" type="primary" onClick={()=>open('answer')}>{labels.answer}</Button>}
      {!expired&&pendingContinuation&&<Button size="small" onClick={()=>open(pendingContinuation.action)}>核对并继续原请求</Button>}
      {!expired&&!pendingContinuation&&e?.phase==='uncertain'&&e.turnId===e.requestId&&
        <Button size="small" onClick={()=>open('resume')}>核对原运行</Button>}
      {!expired&&e?.phase==='failed'&&e.retryable&&<Button size="small" onClick={()=>open('retry')}>{labels.retry}</Button>}
      {canStop&&<Button size="small" onClick={()=>open('stop')}>{labels.stop}</Button>}
      {canRenew&&<Button size="small" onClick={()=>open('renew')}>{labels.renew}</Button>}
      {canStop&&<Button size="small" danger onClick={()=>open('revoke')}>{labels.revoke}</Button>}
    </Space>}
    {compact && e && <DeliveryDetails label="执行详情">
      {timestamps}
      {e.expiresAt && !expired && !(expiring && canRenew) &&
        <p>授权截止 <time dateTime={e.expiresAt}>{new Date(e.expiresAt).toLocaleString()}</time></p>}
    </DeliveryDetails>}
    <Modal open={!!dialog&&dialog.executionId===e?.id} title={dialog?labels[dialog.action]:""}
      okText={dialog?labels[dialog.action]:"确认"} confirmLoading={busy}
      okButtonProps={{disabled:dialog?.action==='answer'&&!value.trim()||dialog?.action==='renew'&&!value}}
      onCancel={()=>{if(!busy)setDialog(undefined);}} onOk={()=>void submit()}>
      {dialog?.action==='pause'&&<p>设备确认暂停后，可以在任务中继续原工作。</p>}
      {dialog?.action==='stop'&&<p>停止后将结束本轮，保留任务与已经保存的文件。</p>}
      {dialog?.action==='revoke'&&<p>原授权立即失效，等待执行设备确认停止。本轮工作稿留在原设备。</p>}
      {dialog?.action==='renew'&&<label>新的授权截止时间 <Input type="datetime-local" value={value} onChange={event=>setValue(event.target.value)} /></label>}
      {dialog?.action==='answer'&&<>
        <p>{e?.checkpoint?.question}</p>
        <Input.TextArea aria-label="回答 AI 的问题" value={value} maxLength={4000} rows={3}
          disabled={!!dialog.initial} onChange={event=>setValue(event.target.value)} />
      </>}
      {error&&<Alert type="warning" message={error} />}
    </Modal>
  </>}/>;
  return routineStatus ? <DeliveryDetails label="执行回执">{panel}</DeliveryDetails> : panel;
}
