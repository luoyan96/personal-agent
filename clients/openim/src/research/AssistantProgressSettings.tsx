import { Alert, Button, Checkbox, Dropdown, Input, Select } from "antd";
import { useRef, useState, useSyncExternalStore } from "react";
import type { ProgressIntensity, ProgressScopeKind, ResponseFor } from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { subscribeServiceVersion, supportsIndependentProjectFollowup, supportsPlatformKnowledge } from "./service-version";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

type Settings = ResponseFor<"assistantProgressPreferences">["data"];
type Policy = ResponseFor<"assistantProgressPolicy">["data"];

const intensityOptions = [
  { value: "quiet", label: "安静" },
  { value: "balanced", label: "适中" },
  { value: "active", label: "积极" },
] satisfies { value: ProgressIntensity; label: string }[];

const modelMessages = {
  service_disabled: "服务暂未启用模型调用，项目跟进目前无法运行。",
  model_missing: "请先设置可用的个人默认模型，助理才可以判断是否需要跟进。",
  model_disabled: "个人默认模型已停用，项目跟进目前无法运行。",
  model_unavailable: "个人默认模型目前不可用，请检查模型配置。",
};

function focusExpiry(until: string, timeZone: string) {
  return new Intl.DateTimeFormat("zh-CN", { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(until));
}

export function useProjectInsights() {
  return useSyncExternalStore(subscribeServiceVersion, supportsPlatformKnowledge);
}

export function AssistantProgressSettings() {
  const independent = useSyncExternalStore(subscribeServiceVersion, supportsIndependentProjectFollowup);
  return independent ? <IndependentProgressSettings /> : <LegacyProgressSettings />;
}

function IndependentProgressSettings() {
  const source = useResearchRead(async signal => (await researchApi("assistantProgressPolicy", { signal })).data,
    "assistant-progress-policy", true, { poll: false });
  return <>
    {source.error && <Alert type="error" message={source.error} action={<Button onClick={source.refresh}>重试读取</Button>} />}
    {source.loading && !source.data && <p role="status">正在读取跟进设置…</p>}
    {source.data && <ProgressForm key={source.data.version} initial={source.data} policy={source.data} refresh={source.refresh} />}
  </>;
}

function LegacyProgressSettings() {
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

function ProgressForm({ initial, policy, refresh }: { initial: Settings; policy?: Policy; refresh: () => Promise<void> }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  const [quiet, setQuiet] = useState(Boolean(initial.quietHours));
  const [start, setStart] = useState(initial.quietHours?.start ?? "22:00");
  const [end, setEnd] = useState(initial.quietHours?.end ?? "08:00");
  const [intensity, setIntensity] = useState<ProgressIntensity>(policy?.intensity ?? "balanced");
  const [focus, setFocus] = useState(policy?.focus);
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
      const body = {
        expectedVersion: initial.version, enabled, timeZone: timeZone.trim(), quietHours: quiet ? { start, end } : null,
      };
      if (policy) await researchApi("saveAssistantProgressPolicy", { body: { ...body, intensity,
        focus: focus && Date.parse(focus.until) > Date.now() ? focus : null } });
      else await researchApi("saveAssistantProgressPreferences", { body });
      if (isCurrent()) await refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "跟进设置未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  return <form className="project-insight-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <Checkbox checked={enabled} onChange={event => setEnabled(event.target.checked)}>
      {policy ? "允许主动跟进任务和项目" : "允许个人助理主动跟进"}
    </Checkbox>
    {policy && <>
      {enabled && <small>{policy.includeChat ? "助理可结合已授权的任务、项目和近期交流判断是否跟进。" : "助理只使用有权查看的任务和项目记录。"}</small>}
      {enabled && policy.modelStatus !== "ready" && <Alert type="info" message={modelMessages[policy.modelStatus]} />}
      <label>主动程度
        <Select aria-label="主动程度" value={intensity} options={intensityOptions} onChange={setIntensity} />
      </label>
      <small>主动程度会影响助理判断何时值得联系你。</small>
      {focus && policy.focusTitle && <div className="project-scope-setting">
        <span>临时重点 · {policy.focusTitle} · {focusExpiry(focus.until, initial.timeZone)} 到期</span>
        <Button size="small" onClick={() => setFocus(null)}>清除临时重点</Button>
      </div>}
    </>}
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
  const independent = useSyncExternalStore(subscribeServiceVersion, supportsIndependentProjectFollowup);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [focusUntil, setFocusUntil] = useState("");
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
      if (isCurrent()) {
        if (!current.reduced) setFocusUntil("");
        await read.refresh();
      }
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "跟进设置未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const makeFocus = async (days: number) => {
    if (flight.current || !current || current.reduced) return;
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const { data: policy } = await researchApi("assistantProgressPolicy", {});
      if (!isCurrent()) return;
      const { enabled, intensity, quietHours, timeZone, version } = policy;
      const until = new Date(Date.now() + days * 86_400_000).toISOString();
      const { data } = await researchApi("saveAssistantProgressPolicy", { body: {
        expectedVersion: version, enabled, intensity, quietHours, timeZone, focus: { kind, id, until },
      } });
      if (isCurrent() && data.focus) setFocusUntil(focusExpiry(data.focus.until, data.timeZone));
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "临时重点未保存。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  if (!current && !read.error) return null;
  return <div className="project-scope-setting">
    {current && <Button size="small" loading={busy} aria-pressed={current.reduced} onClick={() => void toggle()}>{label}</Button>}
    {independent && current && !current.reduced && <Dropdown trigger={["click"]} menu={{
      items: [1, 3, 7].map(days => ({ key: String(days), label: `${days} 天` })),
      onClick: ({ key }) => void makeFocus(Number(key)),
    }}>
      <Button size="small" disabled={busy}>设为临时重点</Button>
    </Dropdown>}
    {focusUntil && <small role="status">临时重点 · {focusUntil} 到期</small>}
    {(error || read.error) && <Alert type="error" message={error || read.error} action={<Button size="small" onClick={read.refresh}>重新读取</Button>} />}
  </div>;
}
