import { Alert, Button, Input, Modal } from "antd";
import { useEffect, useRef, useState } from "react";
import type { PersonalWorkTask } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { usePersonalOperation } from "./usePersonalOperation";

export async function startFirstPersonalExecution(task:PersonalWorkTask) {
  const target={kind:"personal" as const,taskId:task.id};
  const bridge=window.electronAPI?.localDsh;
  const initial=task.firstExecution;
  if (!initial || initial.taskVersion!==task.version || !task.goal || !task.allowedActions.includes("run"))
    throw Error("任务或首次授权已变化，请在任务页重新确认执行。");
  if (!bridge?.taskExecutionPreview || !bridge.taskExecute) throw Error("请在已连接的桌面工作台执行。");
  const {data}=await researchApi("workExecution",{params:{id:task.id,kind:"personal"}});
  if (data.execution?.requestId===initial.requestId && ["running","finished","paused","waiting_input","failed","stopped","revoked"].includes(data.execution.phase)) return data.execution;
  if (data.execution && data.execution.requestId!==initial.requestId) throw Error("任务已有其他执行，请核对当前运行。");
  const preview=await bridge.taskExecutionPreview(target);
  if (preview.version!==initial.taskVersion || preview.goal!==task.goal || !preview.materials || !preview.config?.modelId)
    throw Error(preview.configurationOptions?.unavailable ?? "首次执行的任务目标或配置已变化，请在任务页检查。");
  const receipt=await bridge.taskExecute(target,task.goal,initial.requestId,{version:preview.version,fingerprint:preview.fingerprint,materials:[],config:preview.config});
  if (receipt?.requestId!==initial.requestId) throw Error("工作台尚未确认首次请求。请核对或重试原请求。");
  return receipt;
}

export function CreatePersonalWorkspace({selectedTask,onCreated,onClose,onStarted}: {
  selectedTask?:string; onCreated:(task:PersonalWorkTask)=>void; onClose:()=>void; onStarted:()=>Promise<void>;
}) {
  const [title,setTitle]=useState("");
  const [goal,setGoal]=useState("");
  const [preview,setPreview]=useState(false);
  const [task,setTask]=useState<PersonalWorkTask>();
  const [busy,setBusy]=useState(false);
  const [failure,setFailure]=useState("");
  const autoStarted=useRef(false);
  const inFlight=useRef(false);
  const attempt=useRef<{key:string;requestId:string;run:boolean}>();
  const operation=usePersonalOperation(true,"create-personal-workspace");
  const canExecute=Boolean(window.electronAPI?.localDsh?.taskExecute);

  const start=async (created:PersonalWorkTask) => {
    if(inFlight.current || selectedTask!==created.id)return;
    const {isCurrent}=operation.capture();
    inFlight.current=true;
    setBusy(true);
    setFailure("");
    try {
      await startFirstPersonalExecution(created);
      if(isCurrent()){
        await onStarted();
        if(isCurrent())onClose();
      }
    } catch(error){
      if(isCurrent())setFailure(error instanceof Error?error.message:"工作台尚未确认首次请求。");
    } finally {
      inFlight.current=false;
      if(isCurrent())setBusy(false);
    }
  };
  useEffect(()=>{
    if(task&&selectedTask===task.id&&!autoStarted.current){
      autoStarted.current=true;
      void start(task);
    }
  },[task,selectedTask]);

  const create=async (run:boolean)=>{
    if(inFlight.current||!title.trim()||!goal.trim())return;
    const {isCurrent}=operation.capture();
    inFlight.current=true;
    setBusy(true);
    setFailure("");
    attempt.current??={key:crypto.randomUUID(),requestId:crypto.randomUUID(),run};
    const {key,requestId}=attempt.current;
    try {
      const {data}=await researchApi("createPersonalTodo",{idempotencyKey:key,body:{title:title.trim(),workspace:{goal:goal.trim(),
        ...(run?{firstRequestId:requestId}:{})}}});
      if(!isCurrent())return;
      onCreated(data);
      if(run)setTask(data);
      else onClose();
    } catch(error){
      if(isCurrent())setFailure(error instanceof Error?error.message:"任务创建未获回执，请重试原请求。");
    } finally {
      inFlight.current=false;
      if(isCurrent())setBusy(false);
    }
  };
  return <Modal open title={task ? "首次执行" : preview ? "预览个人工作" : "新建个人工作"}
    onCancel={()=>{if(!busy)onClose();}} closable={!busy} maskClosable={false}
    footer={task ? <><Button disabled={busy} onClick={onClose}>返回任务</Button>
      <Button type="primary" disabled={!failure} loading={busy} onClick={()=>void start(task)}>重试首次执行</Button></> : preview ? <>
      <Button disabled={busy||!!attempt.current} onClick={()=>setPreview(false)}>返回编辑</Button>
      <Button disabled={busy||attempt.current?.run===true} onClick={()=>void create(false)}>仅创建</Button>
      <Button type="primary" disabled={!canExecute||attempt.current?.run===false} loading={busy} onClick={()=>void create(true)}>创建并执行</Button>
    </> : <Button type="primary" disabled={!title.trim()||!goal.trim()} onClick={()=>setPreview(true)}>预览</Button>}>
    {failure&&<Alert showIcon type="warning" message={failure} />}
    {preview ? <>
      <p><strong>{title}</strong></p><p>{goal}</p>
      <p>本人负责 · 本机工作台 · 仅写入本轮工作目录</p>
      <p>输入材料未选择。工作台按当前账号的可用配置执行，任务成果由本人核对。</p>
      {task&&busy&&<p role="status">任务已创建，等待工作台回执。</p>}
    </> : <div className="personal-record-expansion">
      <label>标题<Input value={title} maxLength={200} onChange={event=>setTitle(event.target.value)} /></label>
      <label>工作目标<Input.TextArea value={goal} maxLength={8000} rows={4} onChange={event=>setGoal(event.target.value)} /></label>
    </div>}
  </Modal>;
}
