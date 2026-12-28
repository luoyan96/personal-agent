import "./task-chain-records.scss";
import type { ResponseFor, TeamHandoffOptions } from "@research-agent-platform/contracts";
import { Alert, Button } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import { TaskChainHandoff } from "./TaskChainHandoff";
import { TeamTreePreviewCard, teamTreeSavedLabel, type TeamTreePreview } from "./TeamTreePreviewCard";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import { workbenchChainTaskPath } from "./workbench-links";

type HandoffReceipt = NonNullable<ResponseFor<"prepareTeamTaskHandoff">["data"]["receipt"]>;

function offersHandoff(token: string) {
  // Older clients can still display and confirm the same preview. This marker
  // only controls the button; the server verifies the signature and live turn.
  try {
    const [payload] = token.split(".");
    const data = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
    return typeof data?.handoff?.turnId === "string";
  } catch {
    return false;
  }
}

export function ChatTeamTreePreview({ preview }: { preview: TeamTreePreview }) {
  const inLab = useResearchStore(state => state.actor?.spaceKind === "laboratory" && state.actor.member.labId === preview.labId);
  const operation = usePersonalOperation(inLab, `chat-team-handoff:${preview.token}`);
  const supportsHandoff = offersHandoff(preview.token);
  const lookup = useResearchRead((signal) => researchApi("prepareTeamTaskHandoff", {
    params: { id: preview.labId }, body: { preview, receiptOnly: true }, signal,
  }), `chat-team-handoff-receipt:${preview.token}`, inLab && supportsHandoff, { poll: false });
  const [handoff, setHandoff] = useState<TeamHandoffOptions>();
  const [result, setResult] = useState<HandoffReceipt>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const flight = useRef<AbortController>();
  useLayoutEffect(() => {
    setHandoff(undefined);
    setResult(undefined);
    setError("");
    setBusy(false);
    return () => { flight.current?.abort(); flight.current = undefined; };
  }, [operation.scope]);
  const prepare = async () => {
    const { isCurrent } = operation.capture();
    if (flight.current || !isCurrent()) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError("");
    try {
      const { data } = await researchApi("prepareTeamTaskHandoff", {
        params: { id: preview.labId }, body: { preview }, signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.receipt) setResult(data.receipt);
      else if (data.options) setHandoff(data.options);
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "暂时无法读取团队分工选项。");
    } finally {
      if (flight.current === controller) flight.current = undefined;
      if (isCurrent()) setBusy(false);
    }
  };
  const saved = inLab ? result ?? lookup.data?.data.receipt : undefined;
  return <>
    {saved?.kind === "tasks" ? <Alert type="success" showIcon message="已创建团队任务"
      description={saved.tasks.length ? <ul>{saved.tasks.map(({ id, stepIndex }) => <li key={id}>
        <Link className="task-chain-link" to={workbenchChainTaskPath(id, "lab")}>{preview.nodes[stepIndex + 1].title}</Link>
      </li>)}</ul> : "当前没有可查看的关联任务。"} /> : saved?.kind === "draft" ?
      <Alert type="success" showIcon message={teamTreeSavedLabel(saved)}
        description={<Link className="task-chain-link" to="/workbench?view=team">打开团队任务</Link>} /> :
      <TeamTreePreviewCard preview={preview} arranging={busy} checking={Boolean(handoff) || supportsHandoff && !lookup.data}
        onArrange={supportsHandoff ? () => void prepare() : undefined}
        onSaved={data => { if (supportsHandoff) setResult({ kind: "draft", created: data.created, reused: data.reused }); }} />}
    {lookup.error && !saved && <Alert type="warning" showIcon message={lookup.error}
      action={<Button size="small" onClick={() => void lookup.refresh()}>重试</Button>} />}
    {error && <Alert type="error" showIcon message={error} />}
    {inLab && handoff && <TaskChainHandoff preview={preview} handoff={handoff} onClose={() => setHandoff(undefined)}
      onSaved={taskIds => setResult({ kind: "tasks", tasks: taskIds.map((id, stepIndex) => ({ id, stepIndex })) })} />}
  </>;
}
