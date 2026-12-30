import { Alert, Button, Input, Modal, Select, Space } from "antd";
import { useState } from "react";
import type { RequestFor, ResearchWorkspaceRow, TaskModel } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { isFullTask } from "./research-team";
import { planDate } from "./task-planning";

type Draft = { key: number; taskId?: string; memberId?: string; role: "lead" | "collaborator"; scope: string; date: string };
type BatchBody = RequestFor<"dispatchTeamAssignments">["body"];
type Receipt = { body: BatchBody; labels: Map<string,string>; recipients: Map<string,string>; key: string };
const newRow = (key: number): Draft => ({key,role:"collaborator",scope:"",date:""});

export function TeamAssignmentBatch({labId,actorId,tasks,members,onClose,onDispatched}: {
  labId: string;
  actorId: string;
  tasks: ResearchWorkspaceRow[];
  members: ReadonlyMap<string,string>;
  onClose: () => void;
  onDispatched: () => void;
}) {
  const [draft,setDraft] = useState([newRow(0)]);
  const [nextKey,setNextKey] = useState(1);
  const [preview,setPreview] = useState<Receipt>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const available = new Map(tasks.filter(row=>isFullTask(row.task) && row.task.initiatorId===actorId &&
    !["completed","cancelled"].includes(row.task.status)).map(row=>[row.task.id,row.task as TaskModel]));
  const memberOptions=Array.from(members,([value,label])=>({value,label})).filter(option=>option.value!==actorId);
  const taskOptions=Array.from(available,([value,task])=>({value,label:task.title}));
  const offers=new Map<string,Set<string>>();
  const leads=new Set<string>();
  const valid = draft.length>0 && draft.every(row=>{
    const task=available.get(row.taskId??"");
    if (!task || !row.memberId || !members.has(row.memberId) || !row.scope.trim()) return false;
    const recipients=offers.get(task.id)??new Set<string>();
    if (recipients.has(row.memberId)) return false;
    recipients.add(row.memberId);
    offers.set(task.id,recipients);
    if (row.role==="lead") {
      if (!task.allowedActions.includes("invite") || leads.has(task.id)) return false;
      leads.add(task.id);
    }
    return true;
  });
  const update=(key:number,patch:Partial<Draft>)=>setDraft(rows=>rows.map(row=>row.key===key?{...row,...patch}:row));
  const schedule=(task:TaskModel,row:Draft):TaskModel["schedule"]=>({
    ...task.schedule, committed:null,
    ...(row.date?{suggested:{value:{kind:"date",date:row.date,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone},source:"suggestion",confirmed:false}}:{}),
  });
  async function dispatch() {
    setError("");
    if (busy) return;
    if (!preview) {
      if (!valid) return;
      const entries=Array.from(offers,([taskId])=>{
        const task=available.get(taskId)!;
        return {taskId,expectedVersion:task.version,invitations:draft.filter(row=>row.taskId===taskId).map(row=>({
          memberId:row.memberId!,role:row.role,scope:row.scope.trim(),schedule:schedule(task,row),
        }))};
      });
      setPreview({body:{tasks:entries},labels:new Map(taskOptions.map(option=>[option.value,option.label])),recipients:new Map(members),key:crypto.randomUUID()});
      return;
    }
    if (preview.body.tasks.some(task=>available.get(task.taskId)?.version!==task.expectedVersion)) {
      setError("任务已变化，请返回编辑并重新预览邀请。");
      return;
    }
    setBusy(true);
    try {
      await researchApi("dispatchTeamAssignments",{params:{id:labId},body:preview.body,idempotencyKey:preview.key});
      onDispatched();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error?failure.message:"未能发出分派邀请，请刷新任务状态。");
    } finally { setBusy(false); }
  }
  const groups=new Map<string,{taskId:string;offer:BatchBody["tasks"][number]["invitations"][number]}[]>();
  for (const task of preview?.body.tasks??[]) for (const offer of task.invitations) {
    const entries=groups.get(offer.memberId)??[];
    entries.push({taskId:task.taskId,offer});
    groups.set(offer.memberId,entries);
  }
  return <Modal title={preview?"按成员核对邀请":"批量分派"} open width={680}
    okText={preview?"统一发送邀请":"预览邀请"} cancelText={preview?"返回编辑":"取消"}
    confirmLoading={busy} okButtonProps={{disabled:!preview&&!valid}}
    onCancel={()=>{if (!busy) preview?setPreview(undefined):onClose();}} onOk={()=>void dispatch()}>
    {!taskOptions.length && <Alert type="info" message="当前没有你发起且仍开放的任务。" />}
    {preview ? <div className="space-y-3">{Array.from(groups,([memberId,rows])=><section key={memberId}>
      <h3>{preview.recipients.get(memberId)}</h3><ul>{rows.map(({taskId,offer})=>{
        const time=offer.schedule;
        return <li key={taskId}><strong>{preview.labels.get(taskId)} · {offer.role==="lead"?"主要责任":"协作"}</strong><div>{offer.scope}</div>
          {time.suggested && <div>建议时间 {planDate(time.suggested)}</div>}
          {time.hardDeadline && <div>截止时间 {planDate(time.hardDeadline)}</div>}</li>;
      })}</ul>
    </section>)}<p>成员各自确认后才计入已承接或已协作。</p></div> : <>
      {draft.map((row)=><fieldset key={row.key} className="space-y-2">
        <Space wrap>
          <Select aria-label="分派任务" placeholder="选择任务" options={taskOptions} value={row.taskId} showSearch optionFilterProp="label"
            onChange={(taskId)=>update(row.key,{taskId,scope:row.scope||available.get(taskId)?.goal||""})} />
          <Select aria-label="受邀成员" placeholder="选择成员" options={memberOptions} value={row.memberId} showSearch optionFilterProp="label"
            onChange={(memberId)=>update(row.key,{memberId})} />
          <Select aria-label="分派角色" value={row.role} onChange={(role)=>update(row.key,{role})}
            options={[{value:"lead",label:"主要责任"},{value:"collaborator",label:"协作"}]} />
          <Button disabled={draft.length===1} onClick={()=>setDraft(rows=>rows.filter(item=>item.key!==row.key))}>移除</Button>
        </Space>
        <Input.TextArea aria-label="工作范围" placeholder="这位成员负责哪些工作" value={row.scope} maxLength={8000}
          onChange={event=>update(row.key,{scope:event.target.value})} />
        <label>建议日期（选填） <Input type="date" value={row.date} onChange={event=>update(row.key,{date:event.target.value})} /></label>
      </fieldset>)}
      <Button disabled={draft.length>=20 || !taskOptions.length} onClick={()=>{setDraft(rows=>[...rows,newRow(nextKey)]);setNextKey(nextKey+1);}}>添加分派</Button>
    </>}
    {error && <Alert type="error" message={error} />}
  </Modal>;
}
