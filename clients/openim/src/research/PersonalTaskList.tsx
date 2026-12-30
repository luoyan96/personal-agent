import {
  CalendarOutlined,
  CheckOutlined,
  CloseOutlined,
  DownOutlined,
  EnterOutlined,
  FileTextOutlined,
  FolderOutlined,
  LockOutlined,
  PlusOutlined,
  RedoOutlined,
  SearchOutlined,
  StarOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { Alert, Button, Dropdown, Input, type InputRef } from "antd";
import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { PersonalPriority, ResearchWorkspaceRow, TaskClassificationMode, WorkbenchCard } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { workbenchNextAction } from "./task-inbox";
import { personalTaskKey, taskHasEnded, taskHomeEntries, taskHomeSections, type PersonalTaskHome } from "./personal-task-home";
import { usePersonalOperation } from "./usePersonalOperation";
import { PersonalPriorityMatrix, type PriorityQuadrant, type PriorityPatch } from "./PersonalPriorityMatrix";
import { PersonalPriorityInspector } from "./PersonalPriorityInspector";
import { usePersonalPriorities } from "./usePersonalPriorities";
import "./personal-task-list.scss";
import "./personal-task-home.scss";

export const taskSortLabels = {
  recent: "按更新时间",
  oldest: "最早更新优先",
  title: "按任务名称",
};

export type TaskSort = keyof typeof taskSortLabels;

function TaskOrigin({ card, memberName, compact }: { card: WorkbenchCard; memberName: string; compact?: boolean }) {
  if (compact) {
    if (card.source === "research_task") return <small title={`团队任务 · ${memberName}`} aria-label={`团队任务 · ${memberName}`}><TeamOutlined aria-hidden /></small>;
    if (card.source === "followup") return <small title="定时安排" aria-label="定时安排"><CalendarOutlined aria-hidden /></small>;
    if (card.todoSource === "assistant") return <small title="个人助理" aria-label="个人助理"><StarOutlined aria-hidden /></small>;
    if (!card.personalTodo) return <small title={`个人协作 · ${memberName}`} aria-label={`个人协作 · ${memberName}`}><TeamOutlined aria-hidden /></small>;
    return null;
  }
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
  priorities,
  cards,
  researchRows,
  changeDecisions,
  localApprovals,
  executionStatusAvailable,
  today,
  planned,
  onPlan,
  defaultLayout,
  accountPreferences,
  onDefaultLayout,
  classificationMode,
  onClassificationMode,
  deadline,
  deadlineLabel,
  truncated,
  completed,
  writable,
  loading,
  loaded,
  search,
  searchOpen = false,
  externalMatrixHeader = false,
  showPriorityInspector = true,
  detailActions,
  matrixToolbarExtra,
  sort,
  notices,
  children,
  matches,
  memberName,
  onSearch,
  onSort,
  onOpenWeek,
  onCloseDetail,
  onSelect,
  onRefresh,
  onCreated,
  onStateChanged,
}: {
  layout: "matrix" | "list";
  priorityAvailable: boolean;
  priorities: ReturnType<typeof usePersonalPriorities>;
  cards: WorkbenchCard[];
  researchRows?: ReadonlyMap<string, ResearchWorkspaceRow>;
  changeDecisions?: ReadonlySet<string>;
  localApprovals?: ReadonlySet<string>;
  executionStatusAvailable: boolean;
  today: string;
  planned: ReadonlySet<string>;
  onPlan: (key: string, planned: boolean) => Promise<void>;
  defaultLayout?: PersonalTaskHome;
  accountPreferences: boolean;
  onDefaultLayout?: (layout: PersonalTaskHome) => Promise<void>;
  classificationMode?: TaskClassificationMode;
  onClassificationMode?: (mode: TaskClassificationMode) => Promise<void>;
  deadline: (card: WorkbenchCard) => string | undefined;
  deadlineLabel?: (card: WorkbenchCard) => string | undefined;
  truncated: boolean;
  completed: boolean;
  writable: boolean;
  loading: boolean;
  loaded: boolean;
  search: string;
  searchOpen?: boolean;
  externalMatrixHeader?: boolean;
  showPriorityInspector?: boolean;
  detailActions?: ReactNode;
  matrixToolbarExtra?: ReactNode;
  sort: TaskSort;
  notices: ReactNode;
  children?: ReactNode;
  matches: (card: WorkbenchCard) => boolean;
  memberName: (card: WorkbenchCard) => string;
  onSearch: (value: string) => void;
  onSort: (value: TaskSort) => void;
  onOpenWeek: () => void;
  onCloseDetail: () => void;
  onSelect: (card: WorkbenchCard) => void;
  onRefresh: () => Promise<void>;
  onCreated: (id: string) => void;
  onStateChanged: (card: WorkbenchCard) => void;
}) {
  const now = new Date(`${today}T12:00:00`);
  const todayLabel = `${now.getMonth() + 1} 月 ${now.getDate()} 日 · 周${"日一二三四五六"[now.getDay()]}`;
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const [failureKey, setFailureKey] = useState("");
  const [pendingOpen, setPendingOpen] = useState<boolean>();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [localFailure, setLocalFailure] = useState("");
  const [planning, setPlanning] = useState(false);
  const planInFlight = useRef(false);
  const titleInput = useRef<InputRef>(null);
  const boardPane = useRef<HTMLElement>(null);
  const boardScroll = useRef<HTMLDivElement>(null);
  const scrollBeforeDetail = useRef<number>();
  const detailPane = useRef<HTMLElement>(null);
  const closeTools = useRef<HTMLDivElement>(null);
  const selectionTrigger = useRef<HTMLElement>();
  const attempt = useRef<{ title: string; key: string }>();
  const inFlight = useRef<symbol>();
  const operation = usePersonalOperation(true, "personal-todo-list");
  const matrix = layout === "matrix";
  const entries = taskHomeEntries(cards, researchRows, changeDecisions, completed, operation.actorId,
    localApprovals, executionStatusAvailable);
  const matrixCards = entries.filter((entry) => entry.actionable).map(({ card }) => card);
  const groups = completed ? [{ id: "completed", label: "已结束", items: entries }] : taskHomeSections(entries, today, planned, deadline);
  const selectedCard = (matrix ? matrixCards : cards).find(matches);
  const selectedPriority = selectedCard && priorities.data?.entries.get(selectedCard.id);
  const unclassifiedCount = matrixCards.filter((card) => !priorities.data?.entries.get(card.id)?.quadrant).length;
  const showUnclassified = !priorityAvailable || !!search.trim() || (pendingOpen ?? true);
  const hasDetail = Boolean(children);
  const inspectorFailure = showPriorityInspector && matrix && hasDetail && failureKey === selectedCard?.id ? failure : "";
  useLayoutEffect(() => {
    if (detailPane.current) detailPane.current.scrollTop = 0;
  }, [selectedCard?.id]);
  useLayoutEffect(() => {
    if (!hasDetail) return;
    const small = window.matchMedia("(max-width: 880px)");
    const updateOverlay = () => {
      boardPane.current?.toggleAttribute("inert", small.matches);
      if (small.matches) closeTools.current?.querySelector<HTMLButtonElement>('button[aria-label="关闭任务详情"]')?.focus();
    };
    updateOverlay();
    small.addEventListener("change", updateOverlay);
    return () => {
      small.removeEventListener("change", updateOverlay);
      boardPane.current?.removeAttribute("inert");
    };
  }, [hasDetail]);
  useLayoutEffect(() => {
    inFlight.current = undefined;
    setBusy("");
    setFailure("");
    setFailureKey("");
    setPendingOpen(undefined);
  }, [operation.scope]);

  const savePreference = async (save: () => Promise<void>) => {
    if (!operation.actorId || planInFlight.current) return;
    const { isCurrent } = operation.capture();
    planInFlight.current = true;
    setPlanning(true);
    setLocalFailure("");
    try {
      await save();
    } catch (failure) {
      if (isCurrent()) setLocalFailure(failure instanceof Error ? failure.message : "无法保存个人设置，请重试。");
    } finally {
      planInFlight.current = false;
      setPlanning(false);
    }
  };

  const write = async <T,>(key: string, action: () => Promise<T>, done: (result: T) => void) => {
    const { isCurrent } = operation.capture();
    if (inFlight.current || !isCurrent()) return;
    const ticket = Symbol();
    inFlight.current = ticket;
    setBusy(key);
    setFailure("");
    setFailureKey("");
    try {
      const result = await action();
      if (!isCurrent()) return;
      await onRefresh();
      if (isCurrent() && matrix && priorityAvailable) await priorities.reload();
      if (isCurrent()) done(result);
    } catch (error) {
      if (!isCurrent()) return;
      setFailure(error instanceof Error ? error.message : "待办操作未完成，请重试。");
      setFailureKey(key);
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
    if (!card.taskId) return;
    const taskId = card.taskId;
    if (card.source === "research_task" && card.allowedActions.includes("complete")) {
      void write(card.id, () => researchApi("completeTeamTask", {
        params: { id: taskId }, body: { expectedVersion: card.version },
      }), () => onStateChanged(card));
      return;
    }
    if (!card.personalTodo) return;
    const action = card.allowedActions.includes("complete") ? "completePersonalTodo" :
      card.allowedActions.includes("reopen") ? "reopenPersonalTodo" : undefined;
    if (!action) return;
    void write(card.id, () => researchApi(action, {
      params: { id: taskId },
      body: { expectedVersion: card.version },
    }), () => onStateChanged(card));
  };
  const updatePriority = (priority: PersonalPriority, patch: PriorityPatch, done?: () => void) =>
    void write(priority.cardId, () => researchApi("updatePersonalPriority", {
      body: { cardId: priority.cardId, expectedVersion: priority.version, ...patch },
    }), () => done?.());
  const selectTask = (card: WorkbenchCard) => {
    if (document.activeElement instanceof HTMLElement) selectionTrigger.current = document.activeElement;
    scrollBeforeDetail.current ??= boardScroll.current?.scrollTop;
    onSelect(card);
  };
  const closeDetail = () => {
    onCloseDetail();
    requestAnimationFrame(() => {
      if (selectionTrigger.current?.isConnected) selectionTrigger.current.focus({ preventScroll: true });
      if (boardScroll.current && scrollBeforeDetail.current !== undefined) boardScroll.current.scrollTop = scrollBeforeDetail.current;
      scrollBeforeDetail.current = undefined;
    });
  };
  const sortMenu = {
    selectedKeys: [sort],
    items: [
      ...Object.entries(taskSortLabels).map(([key, label]) => ({ key, label })),
      { type: "divider" as const },
      { key: "refresh", label: "刷新" },
      ...(!completed && classificationMode && onClassificationMode ? [{ key: "classification", label: "AI 分类", children: [
        {key: "automatic", label: "自动分类", disabled: planning || classificationMode === "automatic"},
        {key: "suggest", label: "仅提供建议", disabled: planning || classificationMode === "suggest"},
        {key: "off", label: "关闭 AI 分类", disabled: planning || classificationMode === "off"},
      ] }] : []),
      ...(!completed && onDefaultLayout && operation.actorId ? [
        { type: "divider" as const },
        { key: "default-list", label: accountPreferences ? "默认打开我的任务" : "在此设备默认打开我的任务", disabled: planning || defaultLayout === "list" },
        { key: "default-matrix", label: accountPreferences ? "默认打开四象限" : "在此设备默认打开四象限", disabled: planning || defaultLayout === "matrix" },
      ] : []),
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === "refresh") {
        void onRefresh();
        if (matrix && priorityAvailable) void priorities.reload();
      } else if (key === "automatic" || key === "suggest" || key === "off") {
        if (onClassificationMode) void savePreference(() => onClassificationMode(key));
      } else if (key === "default-list" || key === "default-matrix") {
        if (onDefaultLayout) void savePreference(() => onDefaultLayout(key === "default-list" ? "list" : "matrix"));
      }
      else onSort(key as TaskSort);
    },
  };
  const searchInput = <Input aria-label="查找我的任务" placeholder="搜索任务" prefix={<SearchOutlined aria-hidden />}
    allowClear value={search} onChange={(event) => onSearch(event.target.value)} />;
  const quickInput = <form className="personal-task-quick" onSubmit={create}>
    <Input ref={titleInput} aria-label="新建个人待办" placeholder={matrix && priorityAvailable && (!classificationMode || classificationMode === "automatic") ? "添加待办，交给助理分类" : "输入待办标题"} maxLength={200}
      prefix={<PlusOutlined aria-hidden />} value={title} readOnly={busy === "create"}
      onChange={(event) => setTitle(event.target.value)}
      suffix={<Button htmlType="submit" type="text" size="small" loading={busy === "create"}
        disabled={!title.trim() || Boolean(busy)} title="按回车添加" aria-label="添加待办">{matrix ? <EnterOutlined /> : "添加 ↵"}</Button>} />
  </form>;
  const priorityMessage = priorities.error ? `优先级读取失败 · ${priorities.error}` : priorities.status?.running ? priorities.status.label :
    priorities.loading || !priorities.data ? "正在读取任务优先级…" : priorities.status?.label;
  return (
    <section className={`personal-task-list${matrix ? " matrix-layout" : ""}`} aria-label="我的任务">
      {(!matrix || !externalMatrixHeader) && <header className="personal-task-list-heading">
        <div><h2>{completed ? "已结束" : "我的任务"}</h2><time dateTime={today}>{todayLabel}</time></div>
        <div>
          {searchInput}
          <Button icon={<CalendarOutlined aria-hidden />} onClick={onOpenWeek}>周安排</Button>
        </div>
      </header>}
      {matrix && <div className="personal-matrix-toolbar">
        {externalMatrixHeader && (searchOpen || !!search.trim()) && <div className="personal-matrix-search">{searchInput}</div>}
        {!completed && writable ? quickInput : <div className="personal-matrix-active-label">{completed ? "已完成" : "待办"}</div>}
        <div className="personal-matrix-toolbar-actions">
          {unclassifiedCount > 0 && <Button className="priority-pending-button" aria-pressed={showUnclassified} icon={<FolderOutlined aria-hidden />}
            onClick={() => setPendingOpen(!showUnclassified)} disabled={!unclassifiedCount || !priorityAvailable || !priorities.data}>
            待分类 <span className="priority-pending-count">{priorityAvailable && !priorities.data ? "…" : unclassifiedCount}</span></Button>}
          {priorityAvailable && <Button type="primary" icon={<StarOutlined aria-hidden />} loading={priorities.status?.running || priorities.loading}
            disabled={Boolean(busy) || (!priorities.error && !priorities.needsRefresh)}
            onClick={() => { if (priorities.error) void priorities.reload(); else void priorities.classify(); }}>
            {priorities.error ? "重新读取" : "AI 整理"}</Button>}
          <Dropdown trigger={["click"]} menu={sortMenu}>
            <Button icon={<DownOutlined />} aria-label="排序和视图设置" title="排序、刷新和默认视图" loading={loading} />
          </Dropdown>
          {matrixToolbarExtra}
        </div>
      </div>}
      <div className={`personal-task-split${children ? " has-detail" : ""}${matrix ? " is-matrix" : ""}`}>
        <aside ref={boardPane} aria-label={matrix ? "任务四象限" : "任务列表"}>
          {!matrix && <div className="personal-task-list-controls">
            <div className="personal-task-views">
              <Dropdown trigger={["click"]} menu={sortMenu}>
                <Button type="text" size="small" aria-label="排序和视图设置" title="排序、刷新和默认视图" loading={loading} icon={<DownOutlined />} />
              </Dropdown>
            </div>
            {!completed && writable && quickInput}
          </div>}
          <div ref={boardScroll} className={`personal-task-groups${matrix ? " priority-matrix-scroll" : ""}`}>
            {notices}
            {localFailure && <Alert type="error" message={localFailure} />}
            {failure && !inspectorFailure && <Alert type="error" message={failure} />}
            {matrix ? <>
              {!priorityAvailable ? <Alert type="warning" showIcon message="四象限安排需要更新服务端，现有任务仍可查看。" /> :
                priorityMessage && (priorities.error || priorities.needsRefresh || priorities.loading || !priorities.data) &&
                <div className="priority-board-toolbar" role="status"><StarOutlined aria-hidden />{priorityMessage}</div>}
              {priorities.data?.truncated && <Alert type="warning" message="当前仅显示已读取的优先级。" />}
              <PersonalPriorityMatrix key={operation.generation} cards={matrixCards} entries={priorities.data?.entries} loaded={loaded} writable={writable}
                available={priorityAvailable} completed={completed} busy={busy} failure={failure} scope={operation.scope}
                showUnclassified={showUnclassified} deadlineLabel={deadlineLabel}
                onDismissFailure={() => setFailure("")}
                deadline={deadline} matches={matches} renderOrigin={(card) => <TaskOrigin compact card={card} memberName={memberName(card)} />}
                onSelect={selectTask} onToggle={toggle} onCreate={(quadrant, value, done) => createTodo(value, quadrant, done)}
                onUpdate={updatePriority} />
            </> : groups.filter((group) => group.items.length > 0).map((group) => (
              <section className="personal-task-group" key={group.id} aria-label={group.label}>
                {!completed && <h3><button type="button" className="personal-task-section-toggle" aria-expanded={!collapsed.has(group.id)}
                  aria-controls={`personal-task-section-${group.id}`} onClick={() => setCollapsed((current) => {
                    const next = new Set(current);
                    if (!next.delete(group.id)) next.add(group.id);
                    return next;
                  })}>
                  <DownOutlined aria-hidden />{group.label}{!truncated && <span>{group.items.length}</span>}
                </button></h3>}
                <ul id={`personal-task-section-${group.id}`} hidden={collapsed.has(group.id)}>
                  {group.items.map(({ card, actionable, decisions, waiting }) => {
                    const selected = matches(card);
                    const due = deadline(card);
                    const done = card.status === "completed";
                    const plannedToday = planned.has(personalTaskKey(card));
                    const canToggle = card.taskId && (actionable && card.allowedActions.includes("complete") ||
                      card.personalTodo && card.allowedActions.includes("reopen"));
                    return (
                      <li className="personal-task-row" key={personalTaskKey(card)} data-selected={selected}>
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
                          title={decisions.join(" · ") || waiting || workbenchNextAction(card)} onClick={() => selectTask(card)}>
                          <span className="personal-task-row-copy">
                            <strong>{card.title}</strong>
                            <TaskOrigin card={card} memberName={memberName(card)} />
                            {!completed && (decisions.length > 0 || waiting) && <small className="personal-task-next">{[...decisions, waiting].filter(Boolean).join(" · ")}</small>}
                            {completed && <small className="personal-task-next">{card.status === "cancelled" ? "已取消" : card.completionMode === "direct" ? "已办结" : card.result?.accepted ? "已验收" : "已完成"}</small>}
                          </span>
                          {due && (
                            <time dateTime={due} data-today={!taskHasEnded(card) && due === today} data-overdue={!taskHasEnded(card) && due < today}>
                              {due === today ? "今天到期" : `${Number(due.slice(5, 7))}/${Number(due.slice(8))}`}
                            </time>
                          )}
                        </button>
                        {!completed && operation.actorId && (plannedToday || actionable && due !== today) &&
                          <Button type="text" size="small" className="personal-task-today-action"
                            disabled={planning}
                            title={plannedToday ? "移出个人今日安排" : "安排到今天（保留任务原期限）"}
                            aria-label={`${plannedToday ? "移出今天安排" : "安排到今天"}：${card.title}`}
                            onClick={() => void savePreference(() => onPlan(personalTaskKey(card), !plannedToday))}>{plannedToday ? "移出今天" : "安排到今天"}</Button>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {loaded && (matrix ? Boolean(search.trim()) && !matrixCards.length : !groups.some((group) => group.items.length > 0)) && (
              <div className="personal-task-empty" role="status">
                <FileTextOutlined aria-hidden />
                <p>{search.trim() ? "没有找到匹配的任务" : completed ? "暂无已结束任务" : "暂无任务"}</p>
                {search.trim() && <Button onClick={() => onSearch("")}>清除搜索</Button>}
              </div>
            )}
          </div>
        </aside>
        {children && <main className="workspace-detail-pane personal-task-detail-pane" aria-label="任务详情" ref={detailPane}>
          <div className="personal-task-detail-tools" ref={closeTools}>
            {detailActions}
            <Button type="text" icon={<CloseOutlined />} aria-label="关闭任务详情" onClick={closeDetail} />
          </div>
          {matrix && showPriorityInspector && selectedCard && <PersonalPriorityInspector key={`${operation.scope}:${selectedCard.id}:${selectedPriority?.version ?? "unknown"}`}
            card={selectedCard} priority={selectedPriority} deadline={deadlineLabel?.(selectedCard) || deadline(selectedCard)}
            busy={Boolean(busy)} available={priorityAvailable} failure={inspectorFailure} onUpdate={updatePriority} />}
          {children}
        </main>}
      </div>
    </section>
  );
}
