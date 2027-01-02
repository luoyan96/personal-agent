import { Alert, Button, Input, Modal } from "antd";
import { useEffect, useRef, useState } from "react";
import type { TaskBinding, TaskExecutionPreview, TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { taskStatusFailure, taskStatusRouteMatches } from "./task-status-read";
import { usePersonalOperation } from "./usePersonalOperation";
import type { ExecutionScope, TaskExecutionConfig } from "@research-agent-platform/contracts";
import { TaskExecutionConfiguration } from "./TaskExecutionConfiguration";

type Authorization = TaskExecutionPreview & { requestId: string };
const materialKey = (material:ExecutionScope["materials"][number]) => [material.kind,material.id,material.version].join(":");

export function TaskWorkbenchExecution({
  target, title, goal, version, pending, disabled, onDispatched,
}: {
  target: TaskTarget;
  title: string;
  goal: string;
  version: number;
  pending?: TaskBinding["pending"];
  disabled: boolean;
  onDispatched: () => Promise<void>;
}) {
  const bridge = window.electronAPI?.localDsh;
  const previewExecution = bridge?.taskExecutionPreview;
  const execute = bridge?.taskExecute;
  const operation = usePersonalOperation(true, `task-execution:${target.kind}:${target.taskId}`);
  const [authorization, setAuthorization] = useState<Authorization>();
  const [draft, setDraft] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [awaitingReceipt, setAwaitingReceipt] = useState(false);
  const [materials,setMaterials] = useState<ExecutionScope["materials"]>([]);
  const [expiry,setExpiry] = useState("");
  const flight = useRef<symbol>();
  useEffect(() => {
    setAuthorization(undefined);
    setDraft("");
    setAttempted(false);
    setBusy(false);
    setError("");
    setAwaitingReceipt(false);
    setMaterials([]);
    setExpiry("");
    return () => { flight.current = undefined; };
  }, [operation.scope]);
  if (!previewExecution || !execute) return null;

  const openPreview = async () => {
    if (disabled || flight.current) return;
    const { isCurrent } = operation.capture();
    const ticket = Symbol();
    flight.current = ticket;
    setBusy(true);
    setError("");
    try {
      const preview = await previewExecution(target);
      if (isCurrent()) {
        if (preview.version !== version || (!preview.materials && pending?.approval &&
            (pending.approval.version !== preview.version || pending.approval.fingerprint !== preview.fingerprint)))
          throw Error("任务或原授权已变化，请先在原工作区核对本轮。");
        setAuthorization({ ...preview, requestId: pending?.requestId ?? crypto.randomUUID() });
        setDraft(pending?.userText ?? (goal || title));
        setAttempted(Boolean(pending));
        setMaterials(preview.original?.materials??preview.materials?.filter(item=>item.required)
          .map(({kind,id,version})=>({kind,id,version}))??[]);
        const expiry=preview.original?.expiresAt?new Date(preview.original.expiresAt):undefined;
        setExpiry(expiry?new Date(expiry.getTime()-expiry.getTimezoneOffset()*60000).toISOString().slice(0,16):"");
      }
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法读取工作台连接。"));
    } finally {
      if (flight.current === ticket) flight.current = undefined;
      if (isCurrent()) setBusy(false);
    }
  };

  const start = async () => {
    if (!authorization || disabled || flight.current || !draft.trim()) return;
    const { isCurrent } = operation.capture();
    const current = () => isCurrent() && taskStatusRouteMatches(window.location.hash, target);
    const ticket = Symbol();
    flight.current = ticket;
    setBusy(true);
    setError("");
    try {
      if (!current()) return;
      if (version !== authorization.version) throw Error("任务版本已变化，请重新预览授权。");
      if(expiry&&Date.parse(expiry)<=Date.now())throw Error("授权截止时间须晚于当前时间。");
      setAttempted(true);
      setAwaitingReceipt(true);
      const receipt = await execute(target, draft.trim(), authorization.requestId, {
        version: authorization.version, fingerprint: authorization.fingerprint,
        ...(authorization.config?{config:authorization.config}:{}),
        ...(authorization.materials?{materials,...(authorization.original?.expiresAt
          ?{expiresAt:authorization.original.expiresAt}:expiry?{expiresAt:new Date(expiry).toISOString()}:{} )}:{}),
      });
      if (!current()) return;
      if (receipt?.requestId !== authorization.requestId)
        throw Error("工作台未返回本轮接收回执，请核对原请求。");
      setAuthorization(undefined);
      await onDispatched();
    } catch (failure) {
      if (current()) {
        setError(taskStatusFailure(failure, "工作台未返回接收回执，请核对本轮状态。"));
        await onDispatched().catch(() => {});
      }
    } finally {
      if (flight.current === ticket) flight.current = undefined;
      if (isCurrent()) {
        setAwaitingReceipt(false);
        setBusy(false);
      }
    }
  };

  const configure=async(config:TaskExecutionConfig)=>{
    if(!authorization||attempted||flight.current)return;
    const {isCurrent}=operation.capture();
    const ticket=Symbol();
    flight.current=ticket;
    setBusy(true);
    setError("");
    try{
      const preview=await previewExecution(target,config);
      if(isCurrent()){
        if(preview.version!==authorization.version)throw Error("任务版本已变化，请重新预览授权。");
        const required=preview.materials?.filter(item=>item.required).map(({kind,id,version})=>({kind,id,version}))??[];
        setMaterials(current=>[...current,...required.filter(item=>!current.some(value=>materialKey(item)===materialKey(value)))]);
        setAuthorization({...preview,requestId:authorization.requestId});
      }
    }catch(failure){
      if(isCurrent())setError(taskStatusFailure(failure,"执行设置当前不可用。"));
    }finally{
      if(flight.current===ticket)flight.current=undefined;
      if(isCurrent())setBusy(false);
    }
  };

  return <>
    <Button type="primary" loading={busy && !authorization} disabled={disabled} onClick={() => void openPreview()}>
      {pending ? "核对并重试原请求" : "交给 AI"}
    </Button>
    {!authorization && error && <Alert type="warning" message={error} />}
    <Modal open={Boolean(authorization)} title="预览 AI 执行授权" confirmLoading={busy}
      okText={attempted ? "核对并重试原请求" : "确认并开始执行"}
      okButtonProps={{ disabled: disabled || !draft.trim() || Boolean(authorization?.configurationOptions?.unavailable) }}
      cancelText={attempted ? "返回任务核对" : "取消"}
      onCancel={() => { if (!busy) { setAuthorization(undefined); setError(""); } }}
      onOk={() => void start()}>
      <p><strong>{title}</strong>{authorization ? ` · 任务版本 ${authorization.version}` : ""}</p>
      {authorization && <>
        <p>{authorization.goal || goal || title}</p>
        <p>执行设备 · {authorization.device}</p>
        <p>写入范围 · <strong>{authorization.directory}</strong>{authorization.materials ? " 下的本轮目录" : ""}</p>
        {authorization.tools && <p>可用工具 · {authorization.tools.join("、")}</p>}
        {authorization.configurationOptions&&<TaskExecutionConfiguration options={authorization.configurationOptions}
          value={authorization.config??{}} onChange={value=>void configure(value)} disabled={busy||attempted} />}
        {authorization.materials && <>
          {authorization.materials.length>0 && <fieldset disabled={busy || attempted}>
            <legend>选择本轮读取的材料</legend>
            {authorization.materials.map(({kind,id,version,title,required})=>{
              const material={kind,id,version},key=materialKey(material);
              return <div key={key}><label><input type="checkbox" disabled={required}
                checked={materials.some(item=>materialKey(item)===key)}
                onChange={event=>setMaterials(event.target.checked?[...materials,material]:materials.filter(item=>materialKey(item)!==key))}
              /> {title} · {typeof version==="string"?version.slice(0,12):`v${version}`}{required ? " · 冻结依据" : ""}</label></div>;
            })}
          </fieldset>}
          <label>授权截止时间（可选） <Input type="datetime-local" aria-label="授权截止时间" value={expiry}
            disabled={busy || attempted} onChange={event=>setExpiry(event.target.value)} /></label>
        </>}
        {authorization.inputs.length > 0 && <details>
          <summary>查看输入版本（{authorization.inputs.length}）</summary>
          <ul>{authorization.inputs.map(({ title, version }, index) => <li key={index}>{title} · {version}</li>)}</ul>
        </details>}
      </>}
      <Input.TextArea aria-label="本轮执行要求" value={draft} maxLength={authorization?.materials?8000:16000} rows={4}
        disabled={busy || attempted} onChange={(event) => setDraft(event.target.value)} />
      {awaitingReceipt && <p role="status">请求已发出，正在等待设备回执。</p>}
      {error && <Alert type="warning" message={error} />}
    </Modal>
  </>;
}
