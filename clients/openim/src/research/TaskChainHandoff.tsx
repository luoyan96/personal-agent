import type { TeamHandoffOptions, TeamTreeStepAssignment } from "@research-agent-platform/contracts";
import { Alert, Button, Input, Modal, Select } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import { teamTreeConfirmationKey, type TeamTreePreview } from "./TeamTreePreviewCard";
import { usePersonalOperation } from "./usePersonalOperation";
import { workbenchChainTaskPath } from "./workbench-links";

type StepFields = { allocation: string; deliverable: string; acceptanceCriteria: string; dependsOn: number[] };

function stepAssignment(fields: StepFields): TeamTreeStepAssignment {
  const allocation: TeamTreeStepAssignment["allocation"] = fields.allocation === "self" ? { kind: "self" } :
    fields.allocation === "claim" ? { kind: "claim" } : { kind: "invitation", memberId: fields.allocation.slice("member:".length) };
  return { allocation, deliverable: fields.deliverable.trim(), acceptanceCriteria: fields.acceptanceCriteria.trim(), dependsOn: fields.dependsOn };
}

export function TaskChainHandoff({ preview, handoff, onClose, onSaved }: {
  preview: TeamTreePreview;
  handoff: TeamHandoffOptions;
  onClose: () => void;
  onSaved: (taskIds: string[]) => void | Promise<void>;
}) {
  const actor = useResearchStore(state => state.actor);
  const operation = usePersonalOperation(actor?.spaceKind === "laboratory" && actor.member.labId === preview.labId,
    `task-chain-handoff:${preview.labId}:${preview.token}`);
  const steps = preview.nodes.slice(1);
  const [fields, setFields] = useState<StepFields[]>(() => steps.map((_, index) => ({
    allocation: "", deliverable: "", acceptanceCriteria: "",
    dependsOn: handoff.suggestedDependencies?.[index]?.filter(step => Number.isInteger(step) && step >= 0 && step < index) ?? [],
  })));
  const [review, setReview] = useState(false);
  const [receipt, setReceipt] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef<AbortController>();
  useLayoutEffect(() => () => { flight.current?.abort(); }, [operation.scope]);
  const members = handoff.members.filter(member => member.id !== actor?.member.id);
  const names = new Map(members.map(member => [member.id, member.displayName]));
  const allocationLabel = (value: string) => value === "self" ? "由我执行" : value === "claim" ? "开放给课题组成员认领" :
    `邀请 ${names.get(value.slice("member:".length))}`;
  const complete = fields.every(step => step.allocation && step.deliverable.trim() && step.acceptanceCriteria.trim());
  const hasInvitations = fields.some(step => step.allocation.startsWith("member:"));
  const invitationPreviews = members.map(member=>({member,steps:steps.flatMap((step,index)=>
    fields[index].allocation===`member:${member.id}`?[{title:step.title,fields:fields[index]}]:[])})).filter(group=>group.steps.length>0);
  const update = (index: number, values: Partial<StepFields>) => setFields(current =>
    current.map((step, position) => position === index ? { ...step, ...values } : step));
  const submit = async () => {
    const { isCurrent } = operation.capture();
    if (!complete || !review || receipt || flight.current || !isCurrent()) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError("");
    try {
      const idempotencyKey = await teamTreeConfirmationKey(preview.token);
      if (!isCurrent()) return;
      const { data } = await researchApi("confirmTeamTaskTree", {
        params: { id: preview.labId },
        body: { preview, assignments: fields.map(stepAssignment) },
        idempotencyKey,
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.taskIds?.length !== steps.length) throw new Error("尚未收到完整的团队任务回执。请重试确认。");
      setReceipt(data.taskIds);
      void onSaved(data.taskIds);
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "安排结果暂未确认，请重试。");
    } finally {
      if (flight.current === controller) flight.current = undefined;
      if (isCurrent()) setBusy(false);
    }
  };
  return <Modal open width={680} title={receipt ? "团队任务已创建" : review ? "核对团队分工" : "安排团队任务"}
    onCancel={() => { if (!busy) onClose(); }} closable={!busy} maskClosable={!busy} keyboard={!busy}
    footer={receipt ? <Button type="primary" onClick={onClose}>关闭</Button> : <>
      <Button disabled={busy} onClick={review ? () => { setReview(false); setError(""); } : onClose}>
        {review ? "返回修改" : "取消"}
      </Button>
      <Button type="primary" disabled={!complete} loading={busy} onClick={review ? () => void submit() : () => setReview(true)}>
        {review ? (hasInvitations ? "确认创建并发出邀请" : "确认创建团队任务") : "核对分工"}
      </Button>
    </>}>
    <div className="task-chain-handoff">
      <p><strong>{preview.labName} · {preview.nodes[0]?.title}</strong></p>
      {receipt ? <>
        <Alert type="success" showIcon message={`已创建 ${receipt.length} 项团队任务`} />
        <ul>{receipt.map((id, index) => <li key={id}>
          <Link className="task-chain-link" to={workbenchChainTaskPath(id, "lab")} onClick={onClose}>{steps[index].title}</Link>
          <span className="task-chain-muted"> · {fields[index].allocation === "self" ? "由我执行" :
            fields[index].allocation === "claim" ? "已开放认领" : "等待成员回应"}</span>
        </li>)}</ul>
      </> : <>
        <p className="task-chain-muted">{review ? "确认后将在团队任务树创建这些任务。受邀成员可在工作台回应，开放认领的任务摘要对课题组成员可见。" :
          handoff.suggestedDependencies?.some(deps => deps.length) ?
            "请核对助理建议的前置步骤，可修改或清空。再选择承接方式并填写交付要求。" :
            "为各步骤选择承接方式并填写交付要求。可关联前置步骤作为执行提示。"}</p>
        {review && invitationPreviews.map(group=><section key={group.member.id}>
          <h3>{group.member.displayName} · 待发送邀请</h3>
          <ul>{group.steps.map((step,index)=><li key={index}><strong>{step.title}</strong>
            <div>{step.fields.deliverable.trim()}</div><div>{step.fields.acceptanceCriteria.trim()}</div></li>)}</ul>
        </section>)}
        {steps.map((step, index) => {
          const entry = fields[index];
          const suggestions = handoff.suggestions[index] ?? [];
          const ordered = [...members].sort((a, b) =>
            Number(suggestions.some(suggestion => suggestion.memberId === b.id)) - Number(suggestions.some(suggestion => suggestion.memberId === a.id)));
          return <fieldset key={index}>
            <legend>{step.title}</legend>
            {review ? <dl>
              <dt>承接方式</dt><dd>{allocationLabel(entry.allocation)}</dd>
              <dt>交付物</dt><dd>{entry.deliverable.trim()}</dd>
              <dt>验收标准</dt><dd>{entry.acceptanceCriteria.trim()}</dd>
              <dt>前置步骤</dt><dd>{entry.dependsOn.map(dependency => steps[dependency].title).join("、") || "无"}</dd>
            </dl> : <>
              <label>承接方式
                <Select aria-label={`${step.title}承接方式`} value={entry.allocation || undefined} placeholder="选择承接方式"
                  showSearch optionFilterProp="label" onChange={allocation => update(index, { allocation })}
                  options={[
                    { value: "self", label: allocationLabel("self") },
                    { value: "claim", label: allocationLabel("claim") },
                    ...ordered.map(member => ({ value: `member:${member.id}`, label: allocationLabel(`member:${member.id}`) })),
                  ]} />
              </label>
              {suggestions.length > 0 && <p className="task-chain-muted">公开能力资料关键词匹配 · {suggestions.map(suggestion =>
                `${names.get(suggestion.memberId)}（${suggestion.matchingTerms.join("、")}）`).join("，")}</p>}
              {suggestions.find(suggestion=>names.has(suggestion.memberId)) && <Button
                onClick={()=>update(index,{allocation:`member:${suggestions.find(suggestion=>names.has(suggestion.memberId))!.memberId}`})}>采用成员建议</Button>}
              <label>交付物
                <Input.TextArea aria-label={`${step.title}交付物`} value={entry.deliverable} maxLength={8000}
                  autoSize={{ minRows: 2, maxRows: 5 }} onChange={event => update(index, { deliverable: event.target.value })} />
              </label>
              <label>验收标准
                <Input.TextArea aria-label={`${step.title}验收标准`} value={entry.acceptanceCriteria} maxLength={8000}
                  autoSize={{ minRows: 2, maxRows: 5 }} onChange={event => update(index, { acceptanceCriteria: event.target.value })} />
              </label>
              {index > 0 && <label>前置步骤
                <Select aria-label={`${step.title}前置步骤`} mode="multiple" placeholder="选择前置步骤"
                  value={entry.dependsOn} onChange={dependsOn => update(index, { dependsOn })}
                  options={steps.slice(0, index).map((earlier, value) => ({ value, label: earlier.title }))} />
              </label>}
            </>}
          </fieldset>;
        })}
      </>}
      {error && <Alert type="error" showIcon message={error} />}
    </div>
  </Modal>;
}
