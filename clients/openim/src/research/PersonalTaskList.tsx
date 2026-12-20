import {
  CalendarOutlined,
  CheckOutlined,
  CloseOutlined,
  DownOutlined,
  FileTextOutlined,
  LockOutlined,
  PlusOutlined,
  RedoOutlined,
  ReloadOutlined,
  SearchOutlined,
  StarOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { Alert, Button, Dropdown, Input, Segmented, type InputRef } from "antd";
import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { WorkbenchCard } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { todoDateGroups, workbenchNextAction } from "./task-inbox";
import { taskDate } from "./TaskWeekSchedule";
import { usePersonalOperation } from "./usePersonalOperation";
import { PersonalPriorityMatrix, type PriorityQuadrant } from "./PersonalPriorityMatrix";
import { usePersonalPriorities } from "./usePersonalPriorities";
import type { WorkbenchLayout } from "./workbench-view";
import "./personal-task-list.scss";

export const taskSortLabels = {
  recent: "按更新时间",
  oldest: "最早更新优先",
  title: "按任务名称",
};

export type TaskSort = keyof typeof taskSortLabels;

function TaskOrigin({ card, memberName }: { card: WorkbenchCard; memberName: string }) {
  if (card.source === "research_task")
    return <small><TeamOutlined aria-hidden />团队任务 · {memberName}</small>;
  if (card.source === "followup")
    return <small><CalendarOutlined aria-hidden />定时安排</small>;
  if (card.todoSource === "assistant")
    return <small><StarOutlined aria-hidden />个人助理</small>;
  if (card.personalTodo)
    return <small><LockOutlined aria-hidden />个人待办</small>;
  return <small><FileTextOutlined aria-hidden />个人协作 · {memberName}</small>;
}

export function PersonalTaskList({
  layout,
  priorityAvailable,
  cards,
  cardRevision,
  groups,
  deadline,
  activeCount,
  completedCount,
  truncated,
  completed,
  writable,
  loading,
  loaded,
  search,
  sort,
  notices,
  children,
  matches,
  memberName,
  onSearch,
  onSort,
  onCategory,
  onLayout,
  onOpenWeek,
  onCloseDetail,
  onSelect,
  onRefresh,
  onCreated,
  onStateChanged,
}: {
  layout: "matrix" | "list";
  priorityAvailable: boolean;
  cards: WorkbenchCard[];
  cardRevision: string;
  groups: ReturnType<typeof todoDateGroups>;
  deadline: (card: WorkbenchCard) => string | undefined;
  activeCount: number;
  completedCount: number;
  truncated: boolean;
  completed: boolean;
  writable: boolean;
  loading: boolean;
  loaded: boolean;
  search: string;
  sort: TaskSort;
  notices: ReactNode;
  children?: ReactNode;
  matches: (card: WorkbenchCard) => boolean;
  memberName: (card: WorkbenchCard) => string;
  onSearch: (value: string) => void;
  onSort: (value: TaskSort) => void;
  onCategory: (completed: boolean) => void;
  onLayout: (layout: WorkbenchLayout) => void;
  onOpenWeek: () => void;
  onCloseDetail: () => void;
  onSelect: (card: WorkbenchCard) => void;
  onRefresh: () => Promise<void>;
  onCreated: (id: string) => void;
  onStateChanged: (card: WorkbenchCard) => void;
}) {
  const now = new Date();
  const today = taskDate(now);
  const todayLabel = `${now.getMonth() + 1} 月 ${now.getDate()} 日 · 周${"日一二三四五六"[now.getDay()]}`;
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const titleInput = useRef<InputRef>(null);
  const attempt = useRef<{ title: string; key: string }>();
  const inFlight = useRef<symbol>();
  const operation = usePersonalOperation(true, "personal-todo-list");
  const matrix = layout === "matrix";
  const priorities = usePersonalPriorities(matrix && priorityAvailable, cardRevision);
  useLayoutEffect(() => {
    inFlight.current = undefined;
    setBusy("");
    setFailure("");
  }, [operation.scope]);

  const write = async <T,>(key: string, action: () => Promise<T>, done: (result: T) => void) => {
    const { isCurrent } = operation.capture();
    if (inFlight.current || !isCurrent()) return;
    const ticket = Symbol();
    inFlight.current = ticket;
    setBusy(key);
    setFailure("");
    try {
      const result = await action();
      if (!isCurrent()) return;
      await onRefresh();
      if (isCurrent() && matrix && priorityAvailable) await priorities.reload();
      if (isCurrent()) done(result);
    } catch (error) {
      if (!isCurrent()) return;
      setFailure(error instanceof Error ? error.message : "待办操作未完成，请重试。");
      await onRefresh();
      if (isCurrent() && matrix && priorityAvailable) await priorities.reload();
    } finally {
      if (inFlight.current === ticket) {
        inFlight.current = undefined;
        if (isCurrent()) setBusy("");
      }
    }
  };
  const createTodo = (trimmed: string, quadrant?: PriorityQuadrant, done?: () => void) => {
    if (!trimmed || inFlight.current || !writable) return;
    const fingerprint = JSON.stringify([trimmed, quadrant]);
    if (attempt.current?.title !== fingerprint)
      attempt.current = { title: fingerprint, key: crypto.randomUUID() };
    const idempotencyKey = attempt.current.key;
    void write("create", () => researchApi("createPersonalTodo", {
      body: { title: trimmed, ...(quadrant ? { quadrant } : {}) },
      idempotencyKey,
    }), ({ data }) => {
      attempt.current = undefined;
      if (done) done();
      else {
        setTitle("");
        if (!matrix) onCreated(data.id);
        titleInput.current?.focus();
      }
    });
  };
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    createTodo(title.trim());
  };
  const toggle = (card: WorkbenchCard) => {
    if (!card.personalTodo || !card.taskId) return;
    const action = card.allowedActions.includes("complete") ? "completePersonalTodo" :
      card.allowedActions.includes("reopen") ? "reopenPersonalTodo" : undefined;
    if (!action) return;
    const taskId = card.taskId;
    void write(card.id, () => researchApi(action, {
      params: { id: taskId },
      body: { expectedVersion: card.version },
    }), () => onStateChanged(card));
  };
  return (
    <section className="personal-task-list" aria-label="我的待办">
      <header className="personal-task-list-heading">
        <div><h2>我的待办</h2><time dateTime={today}>{todayLabel}</time></div>
        <div>
          <Input aria-label="查找我的任务" placeholder="搜索任务" prefix={<SearchOutlined aria-hidden />}
            allowClear value={search} onChange={(event) => onSearch(event.target.value)} />
          <Segmented aria-label="待办展示方式" value={layout} options={[{ value: "matrix", label: "四象限" }, { value: "list", label: "列表" }]}
            onChange={(value) => onLayout(value as WorkbenchLayout)} />
          <Button icon={<CalendarOutlined aria-hidden />} onClick={onOpenWeek}>周安排</Button>
        </div>
      </header>
      <div className={`personal-task-split${children ? " has-detail" : ""}${matrix ? " is-matrix" : ""}`}>
        <aside aria-label={matrix ? "任务四象限" : "任务列表"}>
          <div className="personal-task-list-controls">
            <div className="personal-task-views" role="group" aria-label="完成状态">
              <button type="button" aria-pressed={!completed} onClick={() => onCategory(false)}>
                待办{loaded && !truncated && <span>{activeCount}</span>}
              </button>
              <button type="button" aria-pressed={completed} onClick={() => onCategory(true)}>
                已完成{loaded && !truncated && <span>{completedCount}</span>}
              </button>
              <Dropdown trigger={["click"]} menu={{
                selectedKeys: [sort],
                items: [
                  ...Object.entries(taskSortLabels).map(([key, label]) => ({ key, label })),
                  { type: "divider" },
                  { key: "refresh", label: "刷新" },
                ],
                onClick: ({ key }) => {
                  if (key === "refresh") {
                    void onRefresh();
                    if (matrix && priorityAvailable) void priorities.reload();
                  }
                  else onSort(key as TaskSort);
                },
              }}>
                <Button type="text" size="small" aria-label="任务排序" title="任务排序" loading={loading} icon={<DownOutlined />} />
              </Dropdown>
            </div>
            {writable && (!matrix || !completed) && (
              <form className="personal-task-quick" onSubmit={create}>
                <Input ref={titleInput} aria-label="新建个人待办" placeholder={matrix && priorityAvailable ? "输入待办标题，由 AI 自动分类" : "输入待办标题"} maxLength={200}
                  prefix={<PlusOutlined aria-hidden />} value={title}
                  readOnly={busy === "create"}
                  onChange={(event) => setTitle(event.target.value)}
                  suffix={<Button htmlType="submit" type="text" size="small" loading={busy === "create"}
                    disabled={!title.trim() || Boolean(busy)} title="按回车添加">添加 ↵</Button>} />
              </form>
            )}
          </div>
          <div className={`personal-task-groups${matrix ? " priority-matrix-scroll" : ""}`}>
            {notices}
            {failure && <Alert type="error" message={failure} />}
            {matrix ? <>
              {!priorityAvailable ? <Alert type="warning" showIcon message="四象限安排需要更新服务端，现有任务仍可查看。" /> :
                <div className="priority-board-toolbar">
                  <span role="status"><StarOutlined aria-hidden />{priorities.error ? `优先级读取失败 · ${priorities.error}` :
                    priorities.status?.running ? priorities.status.label : priorities.loading ? "正在读取任务优先级…" :
                    !priorities.data ? "读取任务优先级…" : priorities.needsRefresh ? priorities.status?.label || "等待 AI 分类" : "优先级随任务变化自动更新"}</span>
                  <Button size="small" icon={<ReloadOutlined />} loading={priorities.status?.running || priorities.loading} disabled={Boolean(busy) || (!priorities.error && !priorities.needsRefresh)}
                    onClick={() => { if (priorities.error) void priorities.reload(); else void priorities.classify(); }}>
                    {priorities.error ? "重新读取" : "AI 整理待更新"}</Button>
                </div>}
              {priorities.data?.truncated && <Alert type="warning" message="当前仅显示已读取的优先级。" />}
              <PersonalPriorityMatrix cards={cards} entries={priorities.data?.entries} loaded={loaded} writable={writable}
                available={priorityAvailable} completed={completed} busy={busy} failure={failure} scope={operation.scope}
                onDismissFailure={() => setFailure("")}
                deadline={deadline} matches={matches} renderOrigin={(card) => <TaskOrigin card={card} memberName={memberName(card)} />}
                onSelect={onSelect} onToggle={toggle} onCreate={(quadrant, value, done) => createTodo(value, quadrant, done)}
                onUpdate={(priority, patch, done) => void write(priority.cardId, () => researchApi("updatePersonalPriority", {
                  body: { cardId: priority.cardId, expectedVersion: priority.version, ...patch },
                }), () => done?.())} />
            </> : groups.filter((group) => group.items.length > 0).map((group) => (
              <section className="personal-task-group" key={group.label} aria-label={group.label}>
                {!completed && <h3>{group.label}{!truncated && <span>{group.items.length}</span>}</h3>}
                <ul>
                  {group.items.map((card) => {
                    const selected = matches(card);
                    const due = deadline(card);
                    const done = card.status === "completed";
                    const canToggle = card.personalTodo && card.taskId &&
                      card.allowedActions.some((action) => action === "complete" || action === "reopen");
                    return (
                      <li className="personal-task-row" key={card.id} data-selected={selected}>
                        {canToggle ? (
                          <button type="button" className="personal-task-check" data-completed={done}
                            disabled={Boolean(busy)}
                            aria-label={`${done ? "重新打开" : "完成"}：${card.title}`}
                            onClick={() => toggle(card)}>
                            {done && <RedoOutlined aria-hidden />}
                          </button>
                        ) : (
                          <span className="personal-task-row-icon" aria-hidden>
                            {done ? <CheckOutlined /> : <FileTextOutlined />}
                          </span>
                        )}
                        <button type="button" className="personal-task-row-main" aria-current={selected || undefined}
                          title={workbenchNextAction(card)} onClick={() => onSelect(card)}>
                          <span className="personal-task-row-copy">
                            <strong>{card.title}</strong>
                            <TaskOrigin card={card} memberName={memberName(card)} />
                          </span>
                          {due && (
                            <time dateTime={due} data-today={!done && due === today} data-overdue={!done && due < today}>
                              {due === today ? "今天" : `${Number(due.slice(5, 7))}/${Number(due.slice(8))}`}
                            </time>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {loaded && !groups.some((group) => group.items.length > 0) && (!matrix || search.trim()) && (
              <div className="personal-task-empty" role="status">
                <FileTextOutlined aria-hidden />
                <p>{search.trim() ? "没有找到匹配的任务" : completed ? "暂无已完成任务" : "暂无待办"}</p>
                {search.trim() && <Button onClick={() => onSearch("")}>清除搜索</Button>}
              </div>
            )}
          </div>
        </aside>
        {children && <main className="workspace-detail-pane" aria-label="任务详情">
          {matrix && <div className="priority-detail-tools"><Button type="text" icon={<CloseOutlined />} aria-label="关闭任务详情" onClick={onCloseDetail} /></div>}
          {children}
        </main>}
      </div>
    </section>
  );
}
