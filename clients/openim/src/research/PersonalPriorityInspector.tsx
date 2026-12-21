import { BarChartOutlined, CalendarOutlined, ClockCircleOutlined, FlagOutlined, StarOutlined } from "@ant-design/icons";
import { Alert, Button, InputNumber, Select } from "antd";
import { useState, type CSSProperties } from "react";
import type { PersonalPriority, WorkbenchCard } from "@research-agent-platform/contracts";
import { durationLabel, quadrants, visibleProgress, type PriorityPatch, type PriorityQuadrant } from "./PersonalPriorityMatrix";

/** The priority overlay is private to the member. It never changes the underlying task status. */
export function PersonalPriorityInspector({ card, priority, deadline, busy, available, failure, onUpdate }: {
  card: WorkbenchCard;
  priority?: PersonalPriority;
  deadline?: string;
  busy: boolean;
  available: boolean;
  failure?: string;
  onUpdate: (priority: PersonalPriority, patch: PriorityPatch, done?: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [patch, setPatch] = useState<PriorityPatch>({});
  const [progressDraft, setProgressDraft] = useState<number>();
  const currentQuadrant = quadrants.find((item) => item.key === priority?.quadrant);
  const progress = visibleProgress(card, priority);
  const progressValue = progressDraft ?? progress;
  const canUpdate = available && !!priority;
  const change = (next: PriorityPatch) => setPatch((previous) => ({ ...previous, ...next }));
  const saveProgress = (value: number) => {
    if (progressDraft === undefined) return;
    setProgressDraft(undefined);
    if (value !== progress && priority) onUpdate(priority, { progressPercent: value });
  };
  return <section className="priority-inspector" aria-label="个人任务安排">
    <h2>{card.title}</h2>
    <dl className="priority-inspector-facts">
      <div><dt><FlagOutlined aria-hidden />优先级</dt><dd><span className="priority-inspector-badge" data-tone={currentQuadrant?.tone}>
        {currentQuadrant?.title || "待分类"}
      </span></dd></div>
      <div><dt><CalendarOutlined aria-hidden />截止时间</dt><dd>{deadline || "未设置"}</dd></div>
      <div><dt><ClockCircleOutlined aria-hidden />预计用时</dt><dd>{priority?.estimatedMinutes != null ? durationLabel(priority.estimatedMinutes) : "未估时"}</dd></div>
      <div><dt><BarChartOutlined aria-hidden />个人进度</dt><dd className="priority-inspector-progress">
        {canUpdate && card.status !== "completed" && <input type="range" min={0} max={100} value={progressValue ?? 0} disabled={busy}
          style={{ "--priority-progress": `${progressValue ?? 0}%` } as CSSProperties}
          aria-label="个人进度" onChange={(event) => setProgressDraft(event.target.valueAsNumber)}
          onPointerUp={(event) => saveProgress(event.currentTarget.valueAsNumber)}
          onKeyUp={(event) => saveProgress(event.currentTarget.valueAsNumber)}
          onBlur={(event) => saveProgress(event.currentTarget.valueAsNumber)} />}
        <span>{progressValue !== undefined ? `${progressValue}%` : "未填写"}</span>
      </dd></div>
    </dl>
    <div className="priority-inspector-reason">
      <h3><StarOutlined aria-hidden />分类依据</h3>
      <p>{!available ? "服务端暂不支持个人优先级。" : !priority ? "尚未读取分类依据。" :
        priority.origin === "manual" ? "由你手动安排。" : priority.reason || "助理尚未提供分类依据。"}</p>
    </div>
    {failure && <Alert className="priority-inspector-failure" type="error" showIcon message={failure} />}
    {canUpdate && priority && <>
      <Button type="link" className="priority-inspector-adjust" onClick={() => { setEditing(!editing); setPatch({}); }}
        disabled={busy}>调整分类</Button>
      {editing && <div className="priority-inspector-form">
        <label>优先级<Select<PriorityQuadrant | "auto"> aria-label="优先级"
          value={(patch.quadrant !== undefined ? patch.quadrant : priority.origin === "manual" ? priority.quadrant : null) ?? "auto"}
          options={[{ value: "auto", label: "由 AI 自动分类" }, ...quadrants.map(({ key, title }) => ({ value: key, label: title }))]}
          disabled={busy} onChange={(value) => change({ quadrant: value === "auto" ? null : value })} /></label>
        <label>预估用时（分钟）<InputNumber min={1} max={600000} precision={0} aria-label="预估用时（分钟）"
          value={patch.estimatedMinutes !== undefined ? patch.estimatedMinutes : priority.estimatedMinutesOrigin === "manual" ? priority.estimatedMinutes : null}
          placeholder={priority.estimatedMinutesOrigin === "ai" && priority.estimatedMinutes != null ? `AI 建议 ${priority.estimatedMinutes}` : "自动估时"}
          disabled={busy} onChange={(value) => change({ estimatedMinutes: value })} /></label>
        <label>个人记录进度（%）<InputNumber min={0} max={100} precision={0} aria-label="个人记录进度（%）"
          value={patch.progressPercent !== undefined ? patch.progressPercent : priority.progressPercent} placeholder="跟随任务进度"
          disabled={busy} onChange={(value) => change({ progressPercent: value })} /></label>
        <div><Button size="small" disabled={busy} onClick={() => { setEditing(false); setPatch({}); }}>取消</Button>
          <Button size="small" type="primary" loading={busy} disabled={!Object.keys(patch).length}
            onClick={() => onUpdate(priority, patch, () => { setEditing(false); setPatch({}); })}>保存</Button></div>
      </div>}
    </>}
  </section>;
}
