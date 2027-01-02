import { Alert, Button, Collapse, Input, Select, Space } from "antd";
import { useRef, useState, useSyncExternalStore } from "react";
import type { ResponseFor, TeamResearchNotes, TeamResearchRecord } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { subscribeServiceVersion, supportsResearchCollaboration } from "./service-version";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

type ResearchView = ResponseFor<"teamTaskResearch">["data"];
type Artifact = ResponseFor<"artifact">["data"];
const researchFields = [
  ["question", "研究问题"],
  ["conditions", "适用条件"],
  ["finding", "结论"],
  ["decisions", "关键决定"],
  ["openQuestions", "未决问题"],
  ["nextStep", "下一步"],
] as const;
const findings = { observed: "观察结果", negative: "否定结果", inconclusive: "暂无定论" };

export function ResearchRecord({ record }: { record: TeamResearchRecord }) {
  return <dl>
    {(record.paused || record.pauseReason) && <>
      <dt>{record.paused ? "研究暂停" : "上次暂停原因"}</dt><dd>{record.pauseReason}</dd>
    </>}
    {researchFields.map(([key, label]) => record[key] && <div key={key}>
      <dt>{key === "finding" && record.findingKind ? findings[record.findingKind] : label}</dt>
      <dd className="whitespace-pre-wrap">{record[key]}</dd>
    </div>)}
    {!!record.materials.length && <div><dt>研究材料</dt><dd><ul>
      {record.materials.map(material => <li key={material.id}>{material.filename} · v{material.version}</li>)}
    </ul></dd></div>}
  </dl>;
}

export function TeamTaskResearch({ taskId, taskVersion, artifacts, onChanged }: {
  taskId: string; taskVersion: number; artifacts: Artifact[]; onChanged: () => Promise<void>;
}) {
  const supported = useSyncExternalStore(subscribeServiceVersion, supportsResearchCollaboration, () => false);
  return supported ? <TaskResearch key={taskId} taskId={taskId} taskVersion={taskVersion} artifacts={artifacts} onChanged={onChanged} /> : null;
}

function TaskResearch({ taskId, taskVersion, artifacts, onChanged }: {
  taskId: string; taskVersion: number; artifacts: Artifact[]; onChanged: () => Promise<void>;
}) {
  const params = { id: taskId };
  const read = useResearchRead(async signal => (await researchApi("teamTaskResearch", { params, signal })).data,
    `team-task-research:${taskId}`);
  return <Collapse items={[{
    key: "research", label: read.data?.paused ? "研究记录 · 已暂停" : "研究记录",
    children: read.error ? <Alert showIcon type="error" message={read.error}
      action={<Button size="small" onClick={() => void read.refresh()}>重试</Button>} /> : read.data
      ? <RecordEditor key={read.data.version} taskId={taskId} taskVersion={taskVersion} artifacts={artifacts}
        initial={read.data} refresh={async () => { await read.refresh(); await onChanged(); }} />
      : <p role="status">正在读取研究记录…</p>,
  }]} />;
}

function RecordEditor({ taskId, taskVersion, artifacts, initial, refresh }: {
  taskId: string; taskVersion: number; artifacts: Artifact[]; initial: ResearchView; refresh: () => Promise<void>;
}) {
  const { canEdit, canPause, version, paused, pauseReason, ...fields } = initial;
  const [value, setValue] = useState<TeamResearchNotes>(fields);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef(false);
  const operation = usePersonalOperation(true, `task-research:${taskId}:${version}`);
  const params = { id: taskId };
  const command = async (run: () => Promise<unknown>) => {
    if (flight.current) return;
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await run();
      if (isCurrent()) await refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "研究记录未更新。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const available = artifacts.filter(artifact => artifact.accessStatus !== "revoked");
  return <Space direction="vertical" size="middle" style={{ display: "flex" }}>
    {error && <Alert showIcon type="error" message={error} action={<Button size="small" onClick={() => void refresh()}>刷新</Button>} />}
    {!canEdit && <ResearchRecord record={initial} />}
    {canEdit && <form className="project-insight-form" onSubmit={event => {
      event.preventDefault();
      const findingKind = value.finding.trim() ? value.findingKind : null;
      void command(() => researchApi("saveTeamTaskResearch", { params, body: {
        ...value, findingKind, expectedVersion: version,
        materials: value.materials.map(({ id, version }) => ({ id, version })),
      } }));
    }}>
      {researchFields.map(([field, label]) => <label key={field}>{label}
        {field === "finding" && <Select aria-label="结论类型" allowClear placeholder="结论类型" value={value.findingKind ?? undefined}
          options={Object.entries(findings).map(([value, label]) => ({ value, label }))}
          onChange={findingKind => setValue(previous => ({ ...previous, findingKind: findingKind ?? null }))} />}
        <Input.TextArea rows={2} maxLength={2000} value={value[field]}
          onChange={event => setValue(previous => ({ ...previous, [field]: event.target.value }))} />
      </label>)}
      {!!available.length && <label>已共享的任务材料
        <Select<string[]> mode="multiple" aria-label="已共享的任务材料" optionFilterProp="label"
          value={value.materials.filter(ref => available.some(artifact => artifact.id === ref.id && artifact.version === ref.version)).map(ref => ref.id)}
          options={available.map(artifact => ({ value: artifact.id, label: `${artifact.filename} · v${artifact.version}`,
            disabled: value.materials.length >= 30 && !value.materials.some(ref => ref.id === artifact.id) }))}
          onChange={ids => setValue(previous => ({ ...previous, materials: available.filter(artifact => ids.includes(artifact.id))
            .map(({ id, version }) => ({ id, version })) }))} />
      </label>}
      <Button htmlType="submit" loading={busy} disabled={Boolean(value.finding.trim()) && !value.findingKind}>保存研究记录</Button>
    </form>}
    {canEdit && pauseReason && <p className="whitespace-pre-wrap">{paused ? "暂停原因" : "上次暂停原因"} · {pauseReason}</p>}
    {canPause && <form className="project-insight-form" onSubmit={event => {
      event.preventDefault();
      void command(() => researchApi("setTeamTaskResearchPause", { params, body: {
        action: paused ? "resume" : "pause", reason: paused ? "" : reason, expectedVersion: version, expectedTaskVersion: taskVersion,
      } }));
    }}>
      {!paused && <label>暂停原因<Input value={reason} maxLength={2000} onChange={event => setReason(event.target.value)} /></label>}
      <Button htmlType="submit" disabled={busy || (!paused && !reason.trim())}>{paused ? "恢复研究" : "暂停研究"}</Button>
    </form>}
  </Space>;
}
