import type { ChangeProposalModel, TaskModel } from "@research-agent-platform/contracts";
import { Alert, Button, Input, Modal, Select } from "antd";
import { useState } from "react";
import { researchApi } from "./api";
import { collectTeamMembers } from "./research-team";
import { supportsTeamCoordination, supportsTeamTaskAdjustments } from "./service-version";
import { readTeamTaskOptions } from "./team-task-options";
import { useResearchRead } from "./useResearchRead";

type AdjustmentMode = "terms" | "reassignment";

export function TeamTaskAdjustments({ task, changes, assignmentScope, actorId, names, busy, command }: {
  task: TaskModel;
  changes: ChangeProposalModel[];
  assignmentScope?: string;
  actorId?: string;
  names?: ReadonlyMap<string, string>;
  busy: boolean;
  command: (action: () => Promise<unknown>, propagate?: boolean) => Promise<void>;
}) {
  const [mode, setMode] = useState<AdjustmentMode>();
  const [goal, setGoal] = useState("");
  const [criteria, setCriteria] = useState("");
  const [reason, setReason] = useState("");
  const [member, setMember] = useState<string>();
  const [error, setError] = useState("");
  const [dependencies,setDependencies]=useState<TaskModel["dependencies"]>([]);
  const supportsReplacement = supportsTeamTaskAdjustments();
  const formal = task.completionMode !== "direct";
  const termsValid = Boolean(goal.trim() && (!formal || criteria.trim()));
  const members = useResearchRead(async signal => {
    const entries = await collectTeamMembers(cursor => researchApi("members", {
      params: { id: task.labId }, query: { limit: 100, cursor }, signal,
    }));
    return entries.filter(entry => entry.id !== actorId).map(entry => ({ value: entry.id, label: entry.displayName }));
  }, `task-adjustment-members:${task.labId}`, mode === "reassignment");
  const taskOptions=useResearchRead(signal=>readTeamTaskOptions(task.labId,task.id,signal),`task-adjustment-dependencies:${task.id}`,mode==="terms" && supportsTeamCoordination());
  const pending = changes.find(proposal => proposal.status === "pending");
  const canApply = Boolean(actorId && task.allowedActions.includes("propose_change"));
  const canReplace = supportsReplacement && ["ready", "in_progress", "changes_requested", "in_review"].includes(task.status);
  const canDecide = Boolean(pending && actorId && pending.requiredMemberIds.includes(actorId) &&
    !pending.decisions.some(decision => decision.memberId === actorId));
  const name = (id: string) => names?.get(id) || members.data?.find(entry => entry.value === id)?.label || "该成员";
  function open() {
    setGoal(task.goal);
    setCriteria(task.acceptanceCriteria);
    setReason("");
    setMember(undefined);
    setError("");
    setDependencies(task.dependencies);
    setMode("terms");
  }
  async function submit() {
    const replacement = mode === "reassignment";
    if (replacement ? !member : !termsValid) return;
    try {
      await command(() => researchApi("proposeChange", {
        params: { id: task.id },
        body: {
          expectedVersion: task.version,
          scope: assignmentScope || task.goal,
          goal: replacement ? task.goal : goal.trim(),
          acceptanceCriteria: replacement || !formal ? task.acceptanceCriteria : criteria.trim(),
          dependencies: replacement ? task.dependencies : dependencies,
          schedule: task.schedule,
          proposedLeadId: replacement ? member! : task.leadId,
          reason: reason.trim() || (replacement ? "申请更换承接人" : "申请修改任务"),
        },
      }), true);
      setMode(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "暂时无法提交调整申请。");
    }
  }
  const reassignment = pending && pending.proposedLeadId && pending.proposedLeadId !== task.leadId;
  return <>
    {canApply && !pending && <Button onClick={open} disabled={busy}>申请调整</Button>}
    {pending && <details>
      <summary>{reassignment ? "改派申请待确认" : "任务调整待确认"}</summary>
      {reassignment ? <p>拟由 {name(pending.proposedLeadId!)} 接替</p> : <dl>
        <div><dt>调整后的目标</dt><dd>{pending.goal}</dd></div>
        {formal && <div><dt>调整后的验收要求</dt><dd>{pending.acceptanceCriteria}</dd></div>}
      </dl>}
      <p>{pending.reason}</p>
      {canDecide && (["accepted", "declined"] as const).map(decision => <Button key={decision}
        disabled={busy} onClick={() => void command(() => researchApi("decideChange", {
          params: { id: pending.id }, body: { expectedVersion: pending.version, decision },
        }))}>{decision === "accepted" ? "同意调整" : "拒绝调整"}</Button>)}
    </details>}
    {mode && <Modal title="申请调整" open confirmLoading={busy} okText="提交申请" cancelText="取消"
      onCancel={() => { if (!busy) setMode(undefined); }} onOk={() => void submit()}
      okButtonProps={{ disabled: mode === "reassignment" ? !member : !termsValid }}>
      <div className="space-y-3">
        {canReplace && <Select aria-label="调整类型" value={mode} onChange={setMode}
          options={[{ value: "terms", label: "修改任务要求" }, { value: "reassignment", label: "更换承接人" }]} />}
        {mode === "reassignment" ? <>
          <label>拟接替成员 <Select aria-label="拟接替成员" showSearch optionFilterProp="label"
            options={members.data || []} loading={members.loading} value={member} onChange={setMember} /></label>
          <p>{actorId === task.leadId ? "必要确认齐备后会邀请该成员，对方接受前由你继续负责。" : "当前负责人确认后会邀请该成员，对方接受前由当前负责人继续负责。"}</p>
          {members.error && <Alert type="error" message={members.error} action={<Button onClick={members.refresh}>重试</Button>} />}
        </> : <>
          <label>任务目标 <Input.TextArea aria-label="任务目标" value={goal} maxLength={8000} onChange={event => setGoal(event.target.value)} /></label>
          {formal && <label>验收要求 <Input.TextArea aria-label="验收要求" value={criteria} maxLength={8000} onChange={event => setCriteria(event.target.value)} /></label>}
          {supportsTeamCoordination() && <fieldset className="space-y-2">
            <legend>任务依赖</legend>
            {dependencies.map(dependency=><div key={dependency.taskId}>
              <span>{taskOptions.data?.find(item=>item.id===dependency.taskId)?.title??"上游任务"}</span>
              <Select aria-label="依赖方式" placeholder="沿用现有关系" value={dependency.phase}
                options={[{value:"before_start",label:"开始前满足"},{value:"before_submit",label:"提交前满足"},{value:"reference",label:"仅供参考"}]}
                onChange={(phase)=>setDependencies(items=>items.map(item=>item.taskId===dependency.taskId?{...item,phase}:item))} />
              <Button onClick={()=>setDependencies(items=>items.filter(item=>item.taskId!==dependency.taskId))}>移除</Button>
            </div>)}
            <Select<string> aria-label="添加上游任务" placeholder="添加上游任务" value={undefined} showSearch optionFilterProp="label"
              loading={taskOptions.loading} options={(taskOptions.data??[]).filter(item=>!dependencies.some(dependency=>dependency.taskId===item.id))
                .map(item=>({value:item.id,label:item.title}))}
              onChange={(taskId)=>setDependencies(items=>[...items,{taskId,kind:"accepted_deliverable",
                requiredRevision:null,phase:taskOptions.data?.find(item=>item.id===taskId)?.completionMode==="direct"?"reference":"before_start"}])} />
            {taskOptions.error && <Alert type="error" message={taskOptions.error} action={<Button onClick={taskOptions.refresh}>重试</Button>} />}
          </fieldset>}
        </>}
        <label>{mode === "reassignment" ? "交接说明（可选）" : "原因（可选）"}
          <Input.TextArea maxLength={8000} value={reason} onChange={event => setReason(event.target.value)} /></label>
        {error && <Alert type="error" message={error} />}
      </div>
    </Modal>}
  </>;
}
