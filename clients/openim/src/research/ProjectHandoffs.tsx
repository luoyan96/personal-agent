import { Alert, Button, Checkbox, Collapse, Input, Modal, Select, Space } from "antd";
import { useRef, useState } from "react";
import type { PendingProjectHandoff, ProjectHandoffModel, ProjectHandoffTask } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { ResearchRecord } from "./TeamTaskResearch";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";

const states: Record<ProjectHandoffModel["state"], string> = {
  pending: "等接收", accepted: "已接收", declined: "已拒绝", cancelled: "已取消", expired: "已过期",
};
type Member = { id: string; displayName: string };
type HandoffAction = "accept" | "decline" | "cancel";
type Props = {
  labId: string;
  projectId: string;
  actorId?: string;
  members: Member[];
  onOpenTask: (id: string) => void;
  onChanged: () => void;
};

export function ProjectHandoffs(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <Button onClick={() => setOpen(true)}>研究交接</Button>
    <Modal title="研究交接" open={open} footer={null} width={680} onCancel={() => setOpen(false)}>
      {open && <Handoffs {...props} onOpenTask={id => {
        setOpen(false);
        props.onOpenTask(id);
      }} />}
    </Modal>
  </>;
}

export function PendingProjectHandoffDialog({ handoff, labId, members, onClose, onOpenTask, onChanged }: {
  handoff: PendingProjectHandoff;
  labId: string;
  members: Member[];
  onClose: () => void;
  onOpenTask: (id: string) => void;
  onChanged: () => Promise<void>;
}) {
  const { projectId, id } = handoff;
  const params = { id: labId, projectId };
  const scope = `pending-project-handoff:${labId}:${projectId}:${id}`;
  const read = useResearchRead(async signal => (await researchApi("projectHandoffs", {
    params, query: { handoffId: id }, signal,
  })).data.offers[0], scope);
  const operation = usePersonalOperation(true, scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef(false);
  const offer = read.data;
  const decide = async (action: HandoffAction) => {
    const { isCurrent } = operation.capture();
    if (flight.current || !isCurrent() || !offer?.canDecide || action === "cancel") return;
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await researchApi("decideProjectHandoff", {
        params: { ...params, handoffId: id }, body: { expectedVersion: offer.version, action },
      });
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "交接未更新。");
    } finally {
      if (isCurrent()) {
        read.invalidate();
        await Promise.all([read.refresh(), onChanged()]);
        if (isCurrent()) setBusy(false);
      }
      flight.current = false;
    }
  };
  return <Modal open title={`研究交接 · ${handoff.projectTitle}`} footer={null} width={680} onCancel={onClose}>
    {(error || read.error) && <Alert type="error" showIcon message={error || read.error}
      action={<Button size="small" onClick={() => void read.refresh()}>刷新</Button>} />}
    {offer && <HandoffOffer offer={offer} memberName={memberLabel(members)} busy={busy}
      onOpenTask={onOpenTask} onDecide={action => void decide(action)} />}
    {!offer && !read.error && <p role="status">正在读取交接…</p>}
  </Modal>;
}

const memberLabel = (members: Member[]) => (id: string) => members.find(member => member.id === id)?.displayName ?? id;

function Handoffs({ labId, projectId, actorId, members, onOpenTask, onChanged }: Props) {
  const [receiverId, setReceiver] = useState<string>();
  const [chosen, setChosen] = useState<Pick<ProjectHandoffTask, "taskId" | "taskVersion" | "researchVersion">[]>([]);
  const [note, setNote] = useState("");
  const [expiresInDays, setExpiry] = useState(7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef(false);
  const params = { id: labId, projectId };
  const read = useResearchRead(async signal => (await researchApi("projectHandoffs", {
    params, query: receiverId ? { receiverId } : {}, signal,
  })).data, `project-handoffs:${labId}:${projectId}:${receiverId || ""}`, true);
  const operation = usePersonalOperation(true, `handoff:${labId}:${projectId}:${receiverId || ""}`);
  const memberName = memberLabel(members);
  const selected = new Map(chosen.map(task => [task.taskId, task]));
  const transfer = read.data?.candidates.filter(task => {
    const captured = selected.get(task.taskId);
    return captured?.taskVersion === task.taskVersion && captured.researchVersion === task.researchVersion;
  }) ?? [];
  const needsNewSelection = transfer.length !== chosen.length;
  const command = async (run: () => Promise<unknown>, onSuccess?: () => void) => {
    if (flight.current) return;
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await run();
      if (isCurrent()) {
        onSuccess?.();
        await read.refresh();
        onChanged();
      }
    } catch (failure) {
      if (isCurrent()) {
        setError(failure instanceof Error ? failure.message : "交接未更新。");
        await read.refresh();
      }
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const send = () => {
    if (!receiverId || !transfer.length || needsNewSelection) return;
    void command(() => researchApi("createProjectHandoff", {
      params, body: {
        receiverId, expiresInDays, note,
        tasks: chosen,
      },
    }), () => { setChosen([]); setNote(""); });
  };
  const decide = (offer: ProjectHandoffModel, action: HandoffAction) => {
    void command(() => researchApi("decideProjectHandoff", {
      params: { ...params, handoffId: offer.id }, body: { expectedVersion: offer.version, action },
    }));
  };

  return <Space direction="vertical" size="middle" style={{ display: "flex" }}>
    {(error || read.error) && <Alert type="error" showIcon message={error || read.error}
      action={<Button size="small" onClick={() => void read.refresh()}>刷新</Button>} />}
    {!read.data && !read.error && <p role="status">正在读取交接…</p>}
    {read.data?.offers.map(offer => <HandoffOffer key={offer.id} offer={offer} memberName={memberName}
      busy={busy} onOpenTask={onOpenTask} onDecide={action => decide(offer, action)} />)}
    <details>
      <summary>准备交接</summary>
      <form className="project-insight-form" onSubmit={event => { event.preventDefault(); send(); }}>
        <label>接收人<Select aria-label="接收人" value={receiverId} disabled={busy} showSearch optionFilterProp="label"
          options={members.filter(member => member.id !== actorId).map(member => ({ value: member.id, label: member.displayName }))}
          onChange={id => { setReceiver(id); setChosen([]); setError(""); }} /></label>
        {receiverId && read.data && !read.data.candidates.length && <p>当前没有可转交给此成员的任务。</p>}
        {needsNewSelection && <Alert showIcon type="warning" message="所选任务或研究记录已更新。请清空后重新核对。"
          action={<Button size="small" onClick={() => setChosen([])}>清空选择</Button>} />}
        {!!read.data?.candidates.length && <>
          <p>选择要交接的任务。接收人确认后变更主要责任人。</p>
          {read.data.candidates.map(task => <div key={task.taskId}>
            <Checkbox checked={selected.has(task.taskId)} disabled={busy || (chosen.length >= 30 && !selected.has(task.taskId))}
              onChange={event => setChosen(tasks => event.target.checked
                ? [...tasks, { taskId: task.taskId, taskVersion: task.taskVersion, researchVersion: task.researchVersion }]
                : tasks.filter(selection => selection.taskId !== task.taskId))}>
              {task.title} · {memberName(task.leadId)}
            </Checkbox>
            {selected.has(task.taskId) && <HandoffTask task={task} memberName={memberName} onOpenTask={onOpenTask} />}
          </div>)}
          <label>交接说明<Input.TextArea value={note} maxLength={2000} rows={3} onChange={event => setNote(event.target.value)} /></label>
          <label>有效期<Select aria-label="交接有效期" value={expiresInDays} disabled={busy} onChange={setExpiry}
            options={[1, 7, 14, 30].map(days => ({ value: days, label: `${days} 天` }))} /></label>
          <Button htmlType="submit" type="primary" loading={busy}
            disabled={!transfer.length || needsNewSelection}>发送交接邀请</Button>
        </>}
      </form>
    </details>
  </Space>;
}

function HandoffOffer({ offer, memberName, busy, onOpenTask, onDecide }: {
  offer: ProjectHandoffModel;
  memberName: (id: string) => string;
  busy: boolean;
  onOpenTask: (id: string) => void;
  onDecide: (action: HandoffAction) => void;
}) {
  return <section>
    <h3>{memberName(offer.createdBy)} → {memberName(offer.receiverId)} · {states[offer.state]}</h3>
    {offer.state === "pending" && <p>有效至 {new Date(offer.expiresAt).toLocaleString()}</p>}
    {offer.note && <p className="whitespace-pre-wrap">{offer.note}</p>}
    <Collapse items={offer.tasks.map(task => ({
      key: task.taskId, label: task.title,
      children: <HandoffTask task={task} memberName={memberName} onOpenTask={onOpenTask} />,
    }))} />
    <Space wrap>
      {offer.canDecide && offer.tasks.length > 0 && <Button type="primary" disabled={busy} onClick={() => onDecide("accept")}>接收任务</Button>}
      {offer.canDecide && <Button disabled={busy} onClick={() => onDecide("decline")}>拒绝</Button>}
      {offer.canCancel && <Button disabled={busy} onClick={() => onDecide("cancel")}>取消交接</Button>}
    </Space>
  </section>;
}

function HandoffTask({ task, memberName, onOpenTask }: {
  task: ProjectHandoffTask; memberName: (id: string) => string; onOpenTask: (id: string) => void;
}) {
  return <div>
    <p>原负责人 {memberName(task.leadId)}</p>
    {task.research ? <ResearchRecord record={task.research} /> : <p>交接预览仅显示当前获准查看的内容。</p>}
    {task.canOpen && <Button type="link" onClick={() => onOpenTask(task.taskId)}>打开任务</Button>}
  </div>;
}
