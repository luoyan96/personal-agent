import { Alert,Button,Select,Space } from "antd";
import { useEffect,useRef,useState } from "react";
import type { LocalDshBridge } from "@/types/localDsh";
import type { DshTaskState,TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { usePersonalOperation } from "./usePersonalOperation";
import { deliveryFilename } from "./task-delivery-command";

export function TaskWorkingFilesSync({bridge,target,workspace,refresh,canShare,disabled=false}:{
  bridge:LocalDshBridge;target:TaskTarget;workspace?:DshTaskState;refresh:()=>Promise<void>;canShare:boolean;disabled?:boolean;
}){
  const [selected,setSelected]=useState("");
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const flight=useRef(false);
  const op=usePersonalOperation(true,`working-files:${target.kind}:${target.taskId}`);
  const synchronized=workspace?.binding.synchronizedFiles??[];
  const sourceNames=new Set([...workspace?.binding.sources??[],...workspace?.binding.localMaterials??[]].map(file=>file.localName));
  const files=workspace?.files.filter(file=>file.size>0&&file.size<=10*1024*1024&&
    !/^(execution|delivery|revision|method|shared-version)-/i.test(file.name)&&!sourceNames.has(file.name))??[];
  const sync=async(name?:string)=>{
    if(!bridge.taskSyncWorkingFiles||disabled||flight.current)return;
    const {isCurrent}=op.capture();
    flight.current=true;
    setBusy(true);setMessage("");setError("");
    try{
      const result=await bridge.taskSyncWorkingFiles!(target,name);
      if(!isCurrent())return;
      setSelected("");
      await refresh();
      if(isCurrent())setMessage(result.conflicts?"检测到并发修改，已保留两个工作版本。":result.changes?"工作版本已同步。":"工作版本已核对。");
    }catch(failure){if(isCurrent())setError(failure instanceof Error?failure.message:"暂时无法同步，工作稿仍保存在本机。");}
    finally{flight.current=false;if(isCurrent())setBusy(false);}
  };
  const enrolled=Boolean(synchronized.length), syncLatest=useRef(sync);
  syncLatest.current=sync;
  useEffect(()=>{
    if(!enrolled||disabled||!bridge.taskSyncWorkingFiles)return;
    const reconnect=()=>void syncLatest.current();
    window.addEventListener("online",reconnect);
    return()=>window.removeEventListener("online",reconnect);
  },[bridge,enrolled,disabled,target.kind,target.taskId]);
  if(!bridge.taskSyncWorkingFiles)return null;
  return <details>
    <summary>工作文件同步</summary>
    <Space wrap>
      <Button size="small" disabled={disabled} loading={busy} onClick={()=>void sync()}>同步已授权版本</Button>
      {canShare&&files.length>0&&<>
        <Select size="small" aria-label="选择同步的工作文件" placeholder="选择工作文件" value={selected||undefined}
          disabled={disabled||busy} onChange={setSelected} options={files.map(file=>({value:file.name,label:deliveryFilename(file.name)}))}/>
        <Button size="small" type="primary" disabled={disabled||!selected||busy} onClick={()=>void sync(selected)}>允许任务内同步</Button>
      </>}
    </Space>
    {synchronized.length>0&&<ul>{synchronized.map(file=><li key={file.id}>
      {deliveryFilename(file.localName)} · v{file.version}{file.conflictOf?" · 冲突副本":""}
    </li>)}</ul>}
    {!!workspace?.binding.freeWorkspaceCopies?.length&&<details>
      <summary>自由工作区复制来源</summary>
      <ul>{workspace.binding.freeWorkspaceCopies.map(copy=><li key={copy.name}>
        {copy.sourceName} · {copy.sha256.slice(0,12)}
      </li>)}</ul>
    </details>}
    {message&&<p role="status">{message}</p>}
    {error&&<Alert type="warning" message={error} />}
  </details>;
}
