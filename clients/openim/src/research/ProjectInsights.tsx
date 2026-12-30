import { Alert, Button, Modal } from "antd";
import { useEffect, useRef, useState } from "react";
import type { InsightEvidence, ResponseFor, ReviewBinding } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { usePersonalOperation } from "./usePersonalOperation";
import "./project-insights.scss";

type ResultState = ResponseFor<"analyzeTeamProject">["data"]["state"];
const unavailable: Partial<Record<ResultState, string>> = {
  model_unavailable: "个人模型暂不可用，可以查看已核对的依据。",
  invalid_model_response: "模型结果未通过核对，可以查看已核对的依据。",
  no_evidence: "当前没有可分析的计划依据。",
};

function Evidence({ items, onOpenTask, expanded }: { items: InsightEvidence[]; onOpenTask?: (id: string) => void; expanded?: boolean }) {
  if (!items.length) return null;
  return <details className="project-insight-evidence" open={expanded}>
    <summary>已核对的依据（{items.length}）</summary>
    <ul>
      {items.map(item => <li key={item.ref}>
        <strong>{item.ref.toUpperCase()} · {item.title}</strong>
        {item.revision && <span> · v{item.revision}</span>}
        <p>{item.detail}</p>
        {item.deadline && <p>确认时间 {item.deadline.kind === "date" ? `${item.deadline.date} (${item.deadline.timezone})`
          : new Date(item.deadline.at).toLocaleString()}</p>}
        {onOpenTask && item.taskId && <Button type="link" size="small" onClick={() => onOpenTask(item.taskId!)}>打开任务</Button>}
      </li>)}
    </ul>
  </details>;
}

function InsightNotes({ title, notes }: { title: string; notes: Array<{ text: string; refs: string[]; label?: string }> }) {
  if (!notes.length) return null;
  return <section className="project-insight-notes">
    <h3>{title}</h3>
    <ul>{notes.map((note, index) => <li key={index}>
      {note.label && <strong>{note.label}　</strong>}{note.text}
      <small>依据 {note.refs.map(ref => ref.toUpperCase()).join("、")}</small>
    </li>)}</ul>
  </section>;
}

function Unverified({ gaps, state }: { gaps: string[]; state: ResultState }) {
  return <>
    {unavailable[state] && <Alert type="info" showIcon message={unavailable[state]} />}
    {gaps.length > 0 && <section className="project-insight-notes">
      <h3>待人工核实</h3>
      <ul>{gaps.map(gap => <li key={gap}>{gap}</li>)}</ul>
    </section>}
  </>;
}

export function ProjectAnalysisButton({ labId, projectId, onOpenTask }: {
  labId: string; projectId: string; onOpenTask: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ResponseFor<"analyzeTeamProject">["data"]>();
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);
  const operation = usePersonalOperation(true, `project-analysis:${labId}:${projectId}`);
  const close = () => {
    request.current?.abort();
    setOpen(false);
    setResult(undefined);
  };
  const analyze = async () => {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    const { isCurrent } = operation.capture();
    const current = () => isCurrent() && !controller.signal.aborted;
    setOpen(true);
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const { data } = await researchApi("analyzeTeamProject", {
        params: { id: labId, projectId }, body: {}, signal: controller.signal,
      });
      if (current()) setResult(data);
    } catch (failure) {
      if (current()) setError(failure instanceof Error ? failure.message : "项目分析暂不可用。");
    } finally {
      if (request.current === controller) request.current = undefined;
      if (current()) setBusy(false);
    }
  };
  return <>
    <Button loading={open && busy} onClick={() => void analyze()}>分析项目</Button>
    <Modal open={open} onCancel={close} title={result?.title ? `项目分析 · ${result.title}` : "项目分析"}
      footer={<Button onClick={close}>关闭</Button>} width={700} destroyOnClose>
      {busy && <p role="status">正在核对计划、依赖和交付…</p>}
      {error && <Alert type="error" message={error} action={<Button onClick={() => void analyze()}>重新分析</Button>} />}
      {result && <>
        <p>核对时间 {new Date(result.checkedAt).toLocaleString()}</p>
        <Unverified gaps={result.gaps} state={result.state} />
        <InsightNotes title="风险推断" notes={result.risks} />
        <InsightNotes title="建议" notes={result.suggestions} />
        <Evidence items={result.evidence} expanded={result.state === "ready" ? undefined : true}
          onOpenTask={id => { close(); onOpenTask(id); }} />
      </>}
    </Modal>
  </>;
}

const checkLabel = { supported: "有支持材料", possible_gap: "可能缺项", verify_manually: "待人工核实" };

export function AssistedReviewPanel({ id, binding }: { id: string; binding: ReviewBinding }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ResponseFor<"assistTeamReview">["data"]>();
  const request = useRef(false);
  const operation = usePersonalOperation(true, `assisted-review:${id}:${binding.taskVersion}:${binding.deliveryVersion}:${binding.reviewSessionId}`);
  const check = async () => {
    if (request.current) return;
    request.current = true;
    const { isCurrent } = operation.capture();
    setError("");
    setResult(undefined);
    setBusy(true);
    try {
      const { data } = await researchApi("assistTeamReview", { params: { id }, body: binding });
      if (isCurrent()) setResult(data);
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "辅助验收暂不可用。");
    } finally {
      request.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  return <section aria-label="辅助验收" className="project-insight-review">
    <Button loading={busy} onClick={() => void check()}>请 AI 核对 v{binding.revision}</Button>
    {error && <Alert type="error" message={error} />}
    {result && <>
      <Unverified gaps={result.gaps} state={result.state} />
      <InsightNotes title="辅助检查" notes={result.checks.map(item => ({ ...item, label: checkLabel[item.status] }))} />
      <Evidence items={result.evidence} />
    </>}
  </section>;
}
