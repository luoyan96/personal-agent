import { Alert,Button,Checkbox,Input,Modal,Radio,Select } from "antd";
import { useState } from "react";
import type { LocalDshBridge } from "@/types/localDsh";
import type { FreeWorkspaceSelection,TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { usePersonalOperation } from "./usePersonalOperation";

export function FreeWorkspaceTransfer({bridge,onOpenTask}:{
  bridge:LocalDshBridge;onOpenTask:(target:TaskTarget)=>void;
}){
  const [selection,setSelection]=useState<FreeWorkspaceSelection>();
  const [mode,setMode]=useState<"existing"|"personal">("existing");
  const [task,setTask]=useState("");
  const [title,setTitle]=useState("");
  const [goal,setGoal]=useState("");
  const [text,setText]=useState("");
  const [sync,setSync]=useState(false);
  const [busy,setBusy]=useState(false);
  const [sent,setSent]=useState(false);
  const [error,setError]=useState("");
  const op=usePersonalOperation(true,"free-workspace-transfer");
  const tasks=useResearchRead(signal=>researchApi("workbench",{query:{category:"ongoing",limit:100,taskHome:"v1"},signal}),
    `free-transfer:${op.scope}`,!!selection&&mode==="existing",{poll:false});
  const choices=tasks.data?.data.filter(item=>item.taskId&&!item.summaryOnly&&
    (item.source==="personal_task"||item.source==="research_task"&&item.allowedActions.some(action=>["workbench","upload","submit"].includes(action))))??[];
  const selected=choices.find(item=>item.id===task);
  if(!bridge.taskPickFreeFiles||!bridge.taskTransferFreeFiles)return null;
  const pick=async(files:boolean)=>{
    const {isCurrent}=op.capture();
    setBusy(true);
    setError("");
    try{
      const result=await bridge.taskPickFreeFiles!(files);
      if(result&&isCurrent()){
        setSelection(result);
        setSync(false);
        if(!files){setSent(false);setTask("");setTitle("");setGoal("");setText("");}
      }
    }catch(failure){if(isCurrent())setError(failure instanceof Error?failure.message:"暂时无法选择工作文件。");}
    finally{if(isCurrent())setBusy(false);}
  };
  const confirm=async()=>{
    if(!selection||busy)return;
    const {isCurrent}=op.capture();
    setBusy(true);
    setSent(true);
    setError("");
    try{
      const choice=mode==="personal"
        ? {kind:"personal" as const,title:title.trim(),goal:goal.trim()||title.trim(),sync,text}
        : selected?.taskId?{kind:"existing" as const,target:{taskId:selected.taskId,kind:selected.source==="research_task"?"research" as const:"personal" as const},
          version:selected.version,sync,text}:undefined;
      if(!choice)return;
      const done=await bridge.taskTransferFreeFiles!(selection.token,choice);
      if(isCurrent()){setSelection(undefined);onOpenTask(done.target);}
    }catch(failure){if(isCurrent())setError(failure instanceof Error?failure.message:"暂时无法复制。");}
    finally{if(isCurrent())setBusy(false);}
  };
  return <>
    <Button loading={busy&&!selection} onClick={()=>void pick(false)}>转入任务</Button>
    {!selection&&error&&<Alert type="warning" message={error} />}
    <Modal title="确认复制到任务" open={!!selection} confirmLoading={busy} okText={sent?"重试原复制":"确认复制"}
      okButtonProps={{disabled:!(selection?.files.length||text.trim())||(mode==="personal"?!title.trim():!selected)}}
      onCancel={()=>{if(!busy){setSelection(undefined);setError("");}}} onOk={()=>void confirm()}>
      <Radio.Group value={mode} disabled={busy||sent} onChange={event=>{setMode(event.target.value);setSync(false);}}
        options={[{label:"已有任务",value:"existing"},{label:"新建个人任务",value:"personal"}]}/>
      {mode==="existing"?<>
        <Select aria-label="目标任务" value={task||undefined} disabled={busy||sent} showSearch style={{width:"100%"}}
          optionFilterProp="label" placeholder="选择已有任务" options={choices.map(item=>({value:item.id,label:item.title}))}
          onChange={value=>{setTask(value);setSync(false);}} />
        {selected?.goal&&<p>{selected.goal}</p>}
        {tasks.error&&<Alert type="warning" message={tasks.error} />}
      </>:<>
        <Input aria-label="新任务标题" maxLength={200} value={title} disabled={busy||sent} onChange={event=>setTitle(event.target.value)} />
        <Input.TextArea aria-label="新任务目标" maxLength={8000} value={goal} disabled={busy||sent} onChange={event=>setGoal(event.target.value)} />
      </>}
      <Button disabled={busy||sent} onClick={()=>void pick(true)}>选择文件</Button>
      <ul>{selection?.files.map((file,index)=><li key={index}>{file.filename} · {file.version.slice(0,12)} · {file.size} 字节</li>)}</ul>
      <Input.TextArea aria-label="要转入任务的文字" placeholder="粘贴要转入的工作摘录（可选）" maxLength={8000}
        value={text} disabled={busy||sent} onChange={event=>setText(event.target.value)} />
      <p>文件和工作摘录将复制成独立工作稿。原文件和会话留在自由工作区。</p>
      <Checkbox checked={sync} disabled={busy||sent} onChange={event=>setSync(event.target.checked)}>
        {selected?.source==="research_task"?"同步给有任务文件权限的成员":"同步到本人有权限的任务工作区"}
      </Checkbox>
      {error&&<Alert type="warning" message={error} />}
    </Modal>
  </>;
}
