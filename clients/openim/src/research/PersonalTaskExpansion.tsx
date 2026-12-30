import { Alert, Input, Modal, Select } from "antd";
import type { PersonalWorkTask, RequestFor } from "@research-agent-platform/contracts";
import { useState } from "react";
import { currentTimeZone } from "./personal-time";

type Expansion = RequestFor<"expandPersonalTodo">["body"];
type Choice = {value: string; label: string};
export type TaskExpansionOptions = {
  labId?: string;
  members: Choice[];
  dependencies: Choice[];
};
type Draft = {
  kind: Expansion["kind"];
  goal: string;
  completionMode: "direct" | "formal";
  leadId?: string;
  reviewerId?: string;
  deadline: string;
  deliverable: string;
  acceptanceCriteria: string;
  dependencyIds: string[];
};

export function PersonalTaskExpansion({task, options, busy, failure, onClose, onConfirm}: {
  task: PersonalWorkTask;
  options: TaskExpansionOptions;
  busy: boolean;
  failure: string;
  onClose: () => void;
  onConfirm: (request: Expansion) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => ({
    kind: task.personalWorkspace && options.labId ? "team" : "personal",
    goal: task.personalWorkspace ? task.goal ?? "" : "",
    completionMode: "direct", deadline: "", deliverable: "", acceptanceCriteria: "", dependencyIds: [],
  }));
  const [preview, setPreview] = useState<Expansion>();
  const update = (patch: Partial<Draft>) => setDraft(previous => ({...previous, ...patch}));
  const ready = !!draft.goal.trim() && (draft.kind === "personal" || !!options.labId && (
    draft.completionMode === "direct" || !!draft.deliverable.trim() && !!draft.acceptanceCriteria.trim()
  ));
  const stale = !!preview && (preview.expectedVersion !== task.version || !task.allowedActions.includes("edit"));
  const prepare = () => {
    if (!ready) return;
    const common = {expectedVersion: task.version, goal: draft.goal.trim()};
    if (draft.kind === "personal") {
      setPreview({...common, kind: "personal"});
    } else if (options.labId) {
      setPreview({
        ...common, kind: "team", labId: options.labId, leadId: draft.leadId,
        completionMode: draft.completionMode,
        ...(draft.deadline ? {deadline: {kind: "date", date: draft.deadline, timezone: currentTimeZone()}} : {}),
        ...(draft.completionMode === "formal" ? {
          reviewerId: draft.reviewerId, deliverable: draft.deliverable.trim(), acceptanceCriteria: draft.acceptanceCriteria.trim(),
        } : {}),
        dependencies: draft.dependencyIds.map(taskId => ({taskId, kind: "accepted_deliverable", requiredRevision: null})),
      });
    }
  };
  const memberName = (id?: string) => options.members.find(option => option.value === id)?.label ?? "本人";
  return <Modal open title={preview ? "确认任务扩展" : "扩展任务"}
    okText={preview ? "确认扩展" : "预览"} cancelText={preview ? "返回编辑" : "取消"}
    closable={!busy} confirmLoading={busy} maskClosable={false}
    okButtonProps={{disabled: preview ? stale : !ready}}
    onCancel={() => { if (!busy) { if (preview) setPreview(undefined); else onClose(); } }}
    onOk={() => { if (!busy) { if (preview && !stale) onConfirm(preview); else prepare(); } }}>
    {failure && <Alert type="error" showIcon message={failure} />}
    {preview ? <div className="personal-record-expansion">
      {stale && <Alert type="warning" message="任务版本已更新，请返回重新核对。" />}
      <div><strong>{task.title}</strong><p>{preview.goal}</p></div>
      {preview.kind === "team" ? <>
        <div>团队任务 · {preview.completionMode === "direct" ? "按约定直接办结" : "提交成果版本后验收"}</div>
        <div>主要责任人　{memberName(preview.leadId)}</div>
        {preview.completionMode === "formal" && <>
          <div>审阅人　{memberName(preview.reviewerId)}</div>
          <div>交付内容　{preview.deliverable}</div>
          <div>验收要求　{preview.acceptanceCriteria}</div>
        </>}
        {preview.deadline?.kind === "date" && <div>截止日期　{preview.deadline.date}</div>}
        {!!preview.dependencies?.length && <div>前置成果　{preview.dependencies.map(({taskId}) =>
          options.dependencies.find(option => option.value === taskId)?.label ?? taskId).join("、")}</div>}
        <Alert type="info" message="团队成员按分工获权查看此处列出的内容。原私人备注、计划、进展、引用和工作文件仍留在原私人记录。" />
      </> : <Alert type="info" message="为这项任务增加私人工作目标和工作台入口，原记录继续保留。" />}
    </div> : <div className="personal-record-expansion">
      <label>用途<Select value={draft.kind} onChange={kind => update({kind})}
        options={[{value: "personal", label: "个人工作"}, ...(options.labId ? [{value: "team", label: "团队协作"}] : [])]} /></label>
      <label>工作目标<Input.TextArea value={draft.goal} rows={3} maxLength={8000}
        onChange={event => update({goal: event.target.value})} /></label>
      {draft.kind === "team" && <>
        <label>办结方式<Select value={draft.completionMode} onChange={completionMode => update({completionMode})}
          options={[{value: "direct", label: "按约定直接办结"}, {value: "formal", label: "提交成果版本后验收"}]} /></label>
        <label>主要责任人<Select allowClear showSearch optionFilterProp="label" placeholder="本人"
          options={options.members} value={draft.leadId}
          onChange={leadId => update({leadId, ...(leadId === draft.reviewerId ? {reviewerId: undefined} : {})})} /></label>
        {draft.completionMode === "formal" && <>
          <label>审阅人<Select allowClear showSearch optionFilterProp="label" placeholder="本人"
            options={options.members.filter(option => option.value !== draft.leadId)} value={draft.reviewerId}
            onChange={reviewerId => update({reviewerId})} /></label>
          <label>交付内容<Input.TextArea value={draft.deliverable} rows={2} maxLength={8000}
            onChange={event => update({deliverable: event.target.value})} /></label>
          <label>验收要求<Input.TextArea value={draft.acceptanceCriteria} rows={2} maxLength={8000}
            onChange={event => update({acceptanceCriteria: event.target.value})} /></label>
        </>}
        <label>截止日期<Input type="date" value={draft.deadline} onChange={event => update({deadline: event.target.value})} /></label>
        {!!options.dependencies.length && <label>所需前置成果<Select mode="multiple" showSearch optionFilterProp="label"
          options={options.dependencies.map(option => ({...option, disabled: draft.dependencyIds.length >= 20 && !draft.dependencyIds.includes(option.value)}))}
          value={draft.dependencyIds}
          onChange={dependencyIds => update({dependencyIds})} /></label>}
      </>}
    </div>}
  </Modal>;
}
