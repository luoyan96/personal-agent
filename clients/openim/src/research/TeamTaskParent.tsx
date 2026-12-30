import { Alert, Button, Modal, Select } from "antd";
import { useState } from "react";
import type { TaskModel } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { readTeamTaskOptions } from "./team-task-options";
import { useResearchRead } from "./useResearchRead";

export function TeamTaskParent({task,actorId,command}: {
  task: TaskModel;
  actorId?: string;
  command: (action:()=>Promise<unknown>,propagate?:boolean)=>Promise<void>;
}) {
  const [open,setOpen]=useState(false);
  const [parent,setParent]=useState<string>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const options=useResearchRead(signal=>readTeamTaskOptions(task.labId,task.id,signal),`team-parent:${task.id}`,open);
  const parents=(options.data??[]).filter(item=>item.status!=="completed" && (item.initiatorId===actorId || item.leadId===actorId))
    .map(item=>({value:item.id,label:item.title}));
  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await command(()=>researchApi("setTeamTaskParent",{params:{id:task.id},body:{expectedVersion:task.version,parentTaskId:parent??null}}),true);
      setOpen(false);
    } catch (failure) { setError(failure instanceof Error?failure.message:"未能保存父任务。"); }
    finally { setBusy(false); }
  }
  return <>
    <Button onClick={()=>{setError("");setParent(task.parentTaskId??undefined);setOpen(true);}}>{task.parentTaskId?"调整父任务":"关联父任务"}</Button>
    {open && <Modal title="关联父任务" open okText="保存" cancelText="取消" confirmLoading={busy}
      onOk={()=>void save()} onCancel={()=>{if(!busy)setOpen(false);}}
      okButtonProps={{disabled:(parent??null)===task.parentTaskId}}>
      <Select className="w-full" aria-label="选择父任务" allowClear showSearch optionFilterProp="label"
        placeholder="选择父任务" options={parents} value={parent} loading={options.loading} onChange={setParent} />
      {options.error && <Alert type="error" message={options.error} action={<Button onClick={options.refresh}>重试</Button>} />}
      {error && <Alert type="error" message={error} />}
    </Modal>}
  </>;
}
