import { Alert, Button, Checkbox, Input } from "antd";
import { useRef, useState, useSyncExternalStore } from "react";
import type { ProgressScopeKind, ResponseFor } from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { subscribeServiceVersion, supportsPlatformKnowledge } from "./service-version";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

type Settings = ResponseFor<"assistantProgressPreferences">["data"];

export function useProjectInsights() {
  return useSyncExternalStore(subscribeServiceVersion, supportsPlatformKnowledge);
}

export function AssistantProgressSettings() {
  const source = useResearchRead(async signal => (await researchApi("assistantProgressPreferences", { signal })).data,
    "assistant-progress-settings", true, { poll: false });
  const proactive = useResearchRead(async signal => (await researchApi("assistantProactiveSettings", { signal })).data,
    "assistant-progress-proactive", true, { poll: false });
  return <>
    {source.error && <Alert type="error" message={source.error} action={<Button onClick={source.refresh}>重试读取</Button>} />}
    {source.loading && !source.data && <p role="status">正在读取跟进设置…</p>}
    {proactive.data && (proactive.data.mode !== "contextual" || !proactive.data.learnFromChat) &&
      <Alert type="info" message="主动跟进还需要启用情境式主动问候和从对话了解你。" />}
    {source.data && <ProgressForm key={source.data.version} initial={source.data} refresh={source.refresh} />}
  </>;
}

function ProgressForm({ initial, refresh }: { initial: Settings; refresh: () => Promise<void> }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  const [quiet, setQuiet] = useState(Boolean(initial.quietHours));
  const [start, setStart] = useState(initial.quietHours?.start ?? "22:00");
  const [end, setEnd] = useState(initial.quietHours?.end ?? "08:00");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const operation = usePersonalOperation(true, `assistant-progress-settings:${initial.version}`);
  const save = async () => {
    if (flight.current) return;
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await researchApi("saveAssistantProgressPreferences", { body: {
        expectedVersion: initial.version, enabled, timeZone: timeZone.trim(), quietHours: quiet ? { start, end } : null,
      } });
      if (isCurrent()) await refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "跟进设置未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  return <form className="project-insight-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <Checkbox checked={enabled} onChange={event => setEnabled(event.target.checked)}>允许个人助理主动跟进</Checkbox>
    <Checkbox checked={quiet} onChange={event => setQuiet(event.target.checked)}>设定安静时段</Checkbox>
    {quiet && <>
      <label>时区 <Input value={timeZone} onChange={event => setTimeZone(event.target.value)} placeholder="Asia/Shanghai" required /></label>
      <label>开始时间 <Input type="time" value={start} onChange={event => setStart(event.target.value)} required /></label>
      <label>结束时间 <Input type="time" value={end} onChange={event => setEnd(event.target.value)} required /></label>
    </>}
    {error && <Alert type="error" message={error} action={<Button onClick={refresh}>读取当前设置</Button>} />}
    <Button htmlType="submit" type="primary" loading={busy} disabled={quiet && (!timeZone.trim() || start === end)}>保存设置</Button>
  </form>;
}

export function AssistantProgressScope({ kind, id }: { kind: ProgressScopeKind; id: string }) {
  const supported = useProjectInsights();
  return supported ? <ScopeButton key={`${kind}:${id}`} kind={kind} id={id} /> : null;
}

function ScopeButton({ kind, id }: { kind: ProgressScopeKind; id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef(false);
  const operation = usePersonalOperation(true, `follow-up:${kind}:${id}`);
  const read = useResearchRead(async signal => {
    try { return (await researchApi("assistantProgressScope", { params: { kind, id }, signal })).data; }
    catch (failure) {
      if (kind === "personal_project" && failure instanceof ResearchApiError && failure.status === 404) return null;
      throw failure;
    }
  },
    `follow-up:${kind}:${id}`, true, { poll: false });
  const current = read.data;
  const task = kind === "task" || kind === "personal_task";
  const label = task ? (current?.reduced ? "恢复常规跟进" : "减少此任务的追问") :
    (current?.reduced ? "恢复主动跟进" : kind === "personal_project" ? "暂停此项目的主动跟进" : "暂停主动跟进");
  const toggle = async () => {
    if (flight.current || !current) return;
    flight.current = true;
    const { isCurrent } = operation.capture();
    setBusy(true);
    setError("");
    try {
      await researchApi("saveAssistantProgressScope", { params: { kind, id },
        body: { reduced: !current.reduced, expectedVersion: current.version } });
      if (isCurrent()) await read.refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "跟进设置未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  if (!current && !read.error) return null;
  return <div className="project-scope-setting">
    {current && <Button size="small" loading={busy} aria-pressed={current.reduced} onClick={() => void toggle()}>{label}</Button>}
    {(error || read.error) && <Alert type="error" message={error || read.error} action={<Button size="small" onClick={read.refresh}>重新读取</Button>} />}
  </div>;
}
