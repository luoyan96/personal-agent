import { useState, type FormEvent, type ReactNode } from "react";
import { CheckOutlined, ClockCircleOutlined, FileTextOutlined, HolderOutlined, PlusOutlined, RedoOutlined, SettingOutlined, StarOutlined } from "@ant-design/icons";
import { Alert, Button, Input, InputNumber, Modal, Select, Tooltip } from "antd";
import type { PersonalPriority, WorkbenchCard } from "@research-agent-platform/contracts";
import { workbenchNextAction } from "./task-inbox";
import { taskDate } from "./TaskWeekSchedule";
import "./personal-priority-matrix.scss";

export type PriorityQuadrant = NonNullable<PersonalPriority["quadrant"]>;
export type PriorityPatch = {
  quadrant?: PriorityQuadrant | null;
  estimatedMinutes?: number | null;
  progressPercent?: number | null;
};

const quadrants = [
  { key: "urgent_important", title: "重要且紧急", hint: "优先处理", tone: "urgent" },
  { key: "important_not_urgent", title: "重要但不紧急", hint: "安排时间", tone: "important" },
  { key: "urgent_not_important", title: "紧急但不重要", hint: "集中处理", tone: "routine" },
  { key: "neither", title: "不重要且不紧急", hint: "择时处理", tone: "later" },
] as const;

function durationLabel(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return [hours ? `${hours} 小时` : "", remainder ? `${remainder} 分钟` : ""].filter(Boolean).join(" ");
}

function visibleProgress(card: WorkbenchCard, priority?: PersonalPriority) {
  if (card.status === "completed") return 100;
  if (priority?.progressPercent != null) return priority.progressPercent;
  return card.progress.total > 0 ? Math.round(100 * card.progress.completed / card.progress.total) : undefined;
}

type Editor = { card: WorkbenchCard; priority: PersonalPriority; values: Required<PriorityPatch>; initial: Required<PriorityPatch> };

export function PersonalPriorityMatrix({
  cards, entries, loaded, writable, available, completed, busy, failure, deadline, matches, renderOrigin,
  onSelect, onToggle, onCreate, onUpdate, onDismissFailure, scope,
}: {
  cards: WorkbenchCard[];
  entries: ReadonlyMap<string, PersonalPriority> | undefined;
  loaded: boolean;
  writable: boolean;
  available: boolean;
  completed: boolean;
  busy: string;
  failure: string;
  deadline: (card: WorkbenchCard) => string | undefined;
  matches: (card: WorkbenchCard) => boolean;
  renderOrigin: (card: WorkbenchCard) => ReactNode;
  onSelect: (card: WorkbenchCard) => void;
  onToggle: (card: WorkbenchCard) => void;
  onCreate: (quadrant: PriorityQuadrant, title: string, done: () => void) => void;
  onUpdate: (priority: PersonalPriority, patch: PriorityPatch, done?: () => void) => void;
  onDismissFailure: () => void;
  scope: string;
}) {
  const [quick, setQuick] = useState<{ quadrant: PriorityQuadrant; title: string }>();
  const [dragId, setDragId] = useState<string>();
  const [over, setOver] = useState<PriorityQuadrant>();
  const [editor, setEditor] = useState<Editor & { scope: string }>();
  const activeEditor = editor?.scope === scope ? editor : undefined;
  const today = taskDate(new Date());
  const canEdit = (card: WorkbenchCard) => available && Boolean(entries?.get(card.id));
  const entry = (card: WorkbenchCard) => entries?.get(card.id);
  const openEditor = (card: WorkbenchCard, priority: PersonalPriority) => {
    onDismissFailure();
    const initial = {
      quadrant: priority.origin === "manual" ? priority.quadrant : null,
      estimatedMinutes: priority.estimatedMinutesOrigin === "manual" ? priority.estimatedMinutes : null,
      progressPercent: priority.progressPercent,
    };
    setEditor({ scope, card, priority, values: initial, initial });
  };
  const updateValues = (patch: PriorityPatch) => setEditor((current) => current ? { ...current, values: { ...current.values, ...patch } } : undefined);
  const editorPatch: PriorityPatch = activeEditor ? {
    ...(activeEditor.values.quadrant !== activeEditor.initial.quadrant ? { quadrant: activeEditor.values.quadrant } : {}),
    ...(activeEditor.values.estimatedMinutes !== activeEditor.initial.estimatedMinutes ? { estimatedMinutes: activeEditor.values.estimatedMinutes } : {}),
    ...(activeEditor.values.progressPercent !== activeEditor.initial.progressPercent ? { progressPercent: activeEditor.values.progressPercent } : {}),
  } : {};
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!quick?.title.trim() || busy) return;
    onCreate(quick.quadrant, quick.title.trim(), () => setQuick({ quadrant: quick.quadrant, title: "" }));
  };

  const cardView = (card: WorkbenchCard) => {
    const priority = entry(card);
    const done = card.status === "completed";
    const due = deadline(card);
    const progress = visibleProgress(card, priority);
    const canToggle = card.personalTodo && card.taskId && card.allowedActions.some((action) => action === "complete" || action === "reopen");
    return (
      <article key={card.id} className="priority-card" data-selected={matches(card)} data-dragging={dragId === card.id}
        draggable={canEdit(card) && !completed && !busy}
        onDragStart={(event) => {
          if (!canEdit(card) || busy) { event.preventDefault(); return; }
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", card.id);
          setDragId(card.id);
        }}
        onDragEnd={() => { setDragId(undefined); setOver(undefined); }}>
        <div className="priority-card-main">
          {canToggle ? <button type="button" className="personal-task-check" data-completed={done} disabled={Boolean(busy)}
            aria-label={`${done ? "重新打开" : "完成"}：${card.title}`} onClick={() => onToggle(card)}>
            {done && <RedoOutlined aria-hidden />}
          </button> : <span className="personal-task-row-icon" aria-hidden>{done ? <CheckOutlined /> : <FileTextOutlined />}</span>}
          <button type="button" className="priority-card-title" aria-current={matches(card) || undefined} title={workbenchNextAction(card)} onClick={() => onSelect(card)}>
            <strong>{card.title}</strong>{renderOrigin(card)}
          </button>
          {priority && canEdit(card) && <Tooltip title="调整优先级、用时与进度"><Button className="priority-card-edit" type="text" size="small" disabled={Boolean(busy)}
            aria-label={`安排任务：${card.title}`} icon={<SettingOutlined />} onClick={() => openEditor(card, priority)} /></Tooltip>}
          {!completed && canEdit(card) && <HolderOutlined className="priority-drag-handle" aria-hidden />}
        </div>
        <div className="priority-card-info">
          {due && <time dateTime={due} data-overdue={!done && due < today}>{due === today ? "今天" : `${Number(due.slice(5, 7))}/${Number(due.slice(8))}`}</time>}
          <span title={priority?.estimatedMinutesOrigin === "ai" ? "AI 预估用时" : priority?.estimatedMinutesOrigin === "manual" ? "手动预估用时" : undefined}>
            <ClockCircleOutlined aria-hidden />{priority?.estimatedMinutes != null ? durationLabel(priority.estimatedMinutes) : "未估时"}
            {priority?.estimatedMinutesOrigin === "ai" && <small>AI</small>}
          </span>
          {progress != null && <span className="priority-progress" title={priority?.progressPercent != null && !done ? "个人记录进度" : "任务进度"}>
            <progress max={100} value={progress} aria-label={`${card.title}进度`} />{progress}%{priority?.progressPercent != null && !done && <small>个人</small>}
          </span>}
          {progress == null && <span>进度未填</span>}
        </div>
        {priority?.origin !== "unclassified" && priority?.quadrant && <div className="priority-card-reason">
          <span>{priority.origin === "manual" ? "手动安排" : <><StarOutlined aria-hidden /> AI 建议</>}</span>
          {priority.origin === "ai" && priority.reason && <Tooltip title={priority.reason} trigger={["hover", "focus"]}><small tabIndex={0}>{priority.reason}</small></Tooltip>}
        </div>}
      </article>
    );
  };

  const unclassified = cards.filter((card) => !entry(card)?.quadrant);
  return (
    <div className="priority-board" data-has-pending={unclassified.length > 0}>
      <div className="priority-matrix" aria-label="任务四象限">
        {quadrants.map((quadrant) => {
          const items = cards.filter((card) => entry(card)?.quadrant === quadrant.key);
          const estimated = items.reduce((total, card) => total + (entry(card)?.estimatedMinutes || 0), 0);
          return <section key={quadrant.key} className="priority-quadrant" data-tone={quadrant.tone}
            data-drop-target={over === quadrant.key} aria-label={quadrant.title}
            onDragOver={(event) => {
              if (!dragId || busy || completed) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(quadrant.key);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(undefined);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const priority = dragId ? entries?.get(dragId) : undefined;
              if (priority && !busy && priority.quadrant !== quadrant.key) onUpdate(priority, { quadrant: quadrant.key });
              setDragId(undefined);
              setOver(undefined);
            }}>
            <header><div><h3>{quadrant.title}</h3><small>{quadrant.hint}</small></div>
              <span>{items.length} 项{estimated > 0 && ` · ${durationLabel(estimated)}`}</span>
            </header>
            <div className="priority-quadrant-items">
              {items.map(cardView)}
              {loaded && items.length === 0 && <p className="priority-quadrant-empty">暂无任务</p>}
            </div>
            {available && writable && !completed && (quick?.quadrant === quadrant.key ? <form className="priority-quick-form" onSubmit={create}>
              <Input autoFocus aria-label={`在${quadrant.title}新建任务`} value={quick.title} maxLength={200} placeholder="输入待办标题" readOnly={busy === "create"}
                onChange={(event) => setQuick({ quadrant: quadrant.key, title: event.target.value })} />
              <Button type="primary" htmlType="submit" size="small" loading={busy === "create"} disabled={!quick.title.trim() || Boolean(busy)}>添加</Button>
              <Button type="text" size="small" disabled={Boolean(busy)} onClick={() => setQuick(undefined)}>取消</Button>
            </form> : <button type="button" className="priority-quick" disabled={Boolean(busy)} aria-label={`在${quadrant.title}新建`} onClick={() => setQuick({ quadrant: quadrant.key, title: "" })}>
              <PlusOutlined aria-hidden />添加待办
            </button>)}
          </section>;
        })}
      </div>
      {unclassified.length > 0 && <section className="priority-unclassified" aria-label="待分类任务">
        <header><h3>待分类</h3><span>{unclassified.length} 项</span></header>
        <div className="priority-unclassified-items">{unclassified.map(cardView)}</div>
      </section>}
      {activeEditor && <Modal open title={`安排任务 · ${activeEditor.card.title}`} onCancel={() => setEditor(undefined)}
        okText="保存" cancelText="取消" confirmLoading={busy === activeEditor.card.id} cancelButtonProps={{ disabled: !!busy }}
        okButtonProps={{ disabled: !Object.keys(editorPatch).length || !entries?.has(activeEditor.card.id) }}
        closable={!busy} maskClosable={!busy} onOk={() => onUpdate(failure ? entries?.get(activeEditor.card.id) ?? activeEditor.priority : activeEditor.priority, editorPatch, () => setEditor(undefined))}>
        <div className="priority-editor">
          {failure && <Alert type="error" message={failure} />}
          <label>优先级<Select<PriorityQuadrant | "auto"> aria-label="优先级" value={activeEditor.values.quadrant ?? "auto"} disabled={Boolean(busy)}
            options={[{ value: "auto", label: "由 AI 自动分类" }, ...quadrants.map(({ key, title }) => ({ value: key, label: title }))]}
            onChange={(value) => updateValues({ quadrant: value === "auto" ? null : value })} /></label>
          <label>预估用时（分钟）<InputNumber aria-label="预估用时（分钟）" min={1} max={600000} precision={0} value={activeEditor.values.estimatedMinutes}
            placeholder={activeEditor.priority.estimatedMinutesOrigin === "ai" && activeEditor.priority.estimatedMinutes != null ? `AI 建议 ${activeEditor.priority.estimatedMinutes}` : "自动估时"}
            disabled={Boolean(busy)} onChange={(value) => updateValues({ estimatedMinutes: value })} /></label>
          <label>个人记录进度（%）<InputNumber aria-label="个人记录进度（%）" min={0} max={100} precision={0} disabled={Boolean(busy)} value={activeEditor.values.progressPercent}
            placeholder="跟随任务进度" onChange={(value) => updateValues({ progressPercent: value })} /></label>
          <p>选择自动分类或留空预估用时可恢复 AI 建议。个人记录进度仅用于你的待办。</p>
        </div>
      </Modal>}
    </div>
  );
}
