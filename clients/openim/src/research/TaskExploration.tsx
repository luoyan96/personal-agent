import { Alert, Button, Collapse, Input, Select } from "antd";
import { useRef, useState } from "react";
import type { ResponseFor } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { useProjectInsights } from "./AssistantProgressSettings";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

type Exploration = ResponseFor<"taskExploration">["data"];
const findings = [
  { value: "observed", label: "观察结果" },
  { value: "negative", label: "负面结论" },
  { value: "inconclusive", label: "暂无定论" },
] as const;

export function TaskExploration({ taskId }: { taskId: string }) {
  const supported = useProjectInsights();
  return supported ? <Collapse items={[{ key: "exploration", label: "探索计划", children: <ExplorationSection key={taskId} taskId={taskId} /> }]} /> : null;
}

function ExplorationSection({ taskId }: { taskId: string }) {
  const read = useResearchRead(async signal => (await researchApi("taskExploration", { params: { id: taskId }, signal })).data,
    `exploration:${taskId}`, true, { poll: false });
  if (read.error) return <Alert type="error" message={read.error} action={<Button onClick={read.refresh}>重试读取</Button>} />;
  if (!read.data) return <p role="status">正在读取探索计划…</p>;
  return <ExplorationForm key={read.data.version} initial={read.data} taskId={taskId} refresh={read.refresh} />;
}

function ExplorationForm({ initial, taskId, refresh }: { initial: Exploration; taskId: string; refresh: () => Promise<void> }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const operation = usePersonalOperation(true, `exploration:${taskId}:${initial.version}`);
  const text = (field: "question" | "boundary" | "nextStep" | "finding", label: string, maxLength = 2000) =>
    <label>{label}<Input.TextArea rows={2} maxLength={maxLength} value={value[field]}
      onChange={event => setValue(previous => ({ ...previous, [field]: event.target.value }))} /></label>;
  const save = async () => {
    if (flight.current) return;
    flight.current = true;
    const { isCurrent } = operation.capture();
    setBusy(true);
    setError("");
    try {
      const { version, ...document } = value;
      await researchApi("saveTaskExploration", { params: { id: taskId }, body: {
        ...document, findingKind: document.finding.trim() ? document.findingKind : null, expectedVersion: version,
      } });
      if (isCurrent()) await refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "探索计划未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  return <form className="project-insight-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    {text("question", "研究问题")}
    {text("boundary", "边界")}
    {text("nextStep", "下一步")}
    <label>结论类型
      <Select allowClear value={value.findingKind ?? undefined} placeholder="暂不记录结论" options={[...findings]}
        onChange={findingKind => setValue(previous => ({ ...previous, findingKind: findingKind ?? null }))} />
    </label>
    {text("finding", "结论与依据", 4000)}
    {error && <Alert type="error" message={error} action={<Button onClick={refresh}>读取当前版本</Button>} />}
    <Button type="primary" htmlType="submit" loading={busy} disabled={Boolean(value.finding.trim()) && !value.findingKind}>保存探索计划</Button>
  </form>;
}
