import { Alert, Button, Drawer, Dropdown, Input, Modal, Segmented, Select } from "antd";
import { ArrowLeftOutlined, EllipsisOutlined, PlusOutlined, SettingOutlined } from "@ant-design/icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router-dom";
import type { PendingProjectHandoff, PersonalFollowup, TeamTaskNodeModel, WorkbenchCard } from "@research-agent-platform/contracts";
import { useResearchRead } from "./useResearchRead";
import { useBrowserOnline } from "./useBrowserOnline";
import { useResearchStore } from "./store";
import { usePersonalOperation } from "./usePersonalOperation";
import { researchApi } from "./api";
import { useWorkspaceConversation } from "./workspace-api";
import { workspaceMemberLabel, workspaceStatusLabel } from "./workspace-labels";
import {
  TaskWorkspace,
  TaskReadNotice,
  WorkspaceTaskDetail,
} from "./TaskWorkspace";
import { transientReadFailure } from "./read-errors";
import { collectTaskInbox } from "./task-inbox";
import { readDefaultTaskHome, readTodayTaskPlans, saveDefaultTaskHome, saveTodayTaskPlans, taskHasEnded, type PersonalTaskHome } from "./personal-task-home";
import { collectTeamWorkspace } from "./team-progress";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import "./workspace.scss";
import "./blue-task-page.scss";
import { TaskWeekSchedule, taskDate, taskDateTime, taskDeadline, taskDeadlineValue, taskSchedule } from "./TaskWeekSchedule";
import { PersonalAssistantPanel } from "./PersonalAssistantPanel";
import { useWorkspaceAvailability } from "./useWorkspaceAvailability";
import { WorkspaceUnavailable } from "./WorkspaceUnavailable";

import { ResearchTeamWorkbench } from "./ResearchTeamWorkbench";
import { relocatedWorkspace } from "./workspace-navigation";
import { PlanningHistory } from "./PlanningHistory";
import { emptySchedule } from "./task-planning";
import { useOwnAssistantConversation } from "./useOwnAssistantConversation";
import { workbenchTaskPath, workbenchTaskTarget } from "./workbench-links";
import { workbenchView, teamProjectView, personalTaskTitle, type WorkbenchTab, type WorkbenchLayout } from "./workbench-view";
import { PersonalTaskList, type TaskSort } from "./PersonalTaskList";
import { PendingProjectHandoffDialog } from "./ProjectHandoffs";
import { PersonalTaskRecord } from "./PersonalTaskRecord";
import { PersonalTaskDelivery } from "./PersonalTaskDelivery";
import { DeliveryDetails } from "./DeliverySummary";
import { CreatePersonalWorkspace } from "./CreatePersonalWorkspace";
import { TaskChainBrowser } from "./TaskChainPanel";
import { usePersonalPriorities } from "./usePersonalPriorities";
import { TaskPriorityDialog } from "./PersonalPriorityInspector";
import { currentTimeZone, followupAuthorizationNotice } from "./personal-time";

const emptyTaskForm = {
  goal: "",
  contactIds: [] as string[],
  deliverable: "",
  acceptanceCriteria: "",
  memberId: "",
};

function WorkbenchOverview({ card }: { card: WorkbenchCard }) {
  const operation = usePersonalOperation(true, `workspace-overview:${card.id}`),
    openConversation = useWorkspaceConversation();
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const showPersonalDelivery = card.source === "personal_task" && !card.summaryOnly && Boolean(card.taskId && card.result);
  const taskInformation = <>
    <div className="workspace-task-goal">
      {card.goal ? <SafeMessageMarkdown text={card.goal} /> : <p className="workspace-muted">
        当前只获准查看任务摘要，接受邀请后可查看具体目标。
      </p>}
    </div>
    <h3>负责人和成员</h3>
    <div className="workspace-member-list">
      <p>
        <strong>{card.owner.displayName}</strong>
        <span className="workspace-kind">负责人</span>
      </p>
      {card.participants
        .filter((p) => p.contactId !== card.owner.contactId)
        .map((p) => (
          <p key={p.contactId}>
            {p.displayName}
            <span className={`workspace-kind ${p.kind === "agent" ? "agent" : "human"}`}>
              {p.kind === "agent" ? "Agent" : "个人"}
            </span>
            <small>{workspaceMemberLabel[p.status]}</small>
          </p>
        ))}
    </div>
  </>;
  return (
    <section className="workspace-task-detail" aria-label="任务概览">
      <header>
        <span className="workspace-eyebrow">
          {card.source === "research_task"
            ? "科研协作"
            : card.source === "followup"
            ? "定时安排"
            : "个人协作"}
        </span>
        <h2>{card.title}</h2>
        <span className="workspace-status">
          {(card.result?.changesRequested ? "待修改" : workspaceStatusLabel[card.status]) || card.progress.label || "查看状态"}
        </span>
      </header>
      {showPersonalDelivery && card.taskId && card.result && (
        <PersonalTaskDelivery taskId={card.taskId} result={card.result} title="交付成果"
          actions={<Link to={workbenchTaskPath(card.taskId)}>{card.allowedActions.includes("review") ? "查看并验收" : "打开任务"}</Link>} />
      )}
      {showPersonalDelivery ? <DeliveryDetails label="任务信息">{taskInformation}</DeliveryDetails> : taskInformation}
      {(!showPersonalDelivery || card.progress.total > 1) && <section className="workspace-task-progress">
        <h3>进展</h3>
        {!showPersonalDelivery && <p>
          {workspaceStatusLabel[card.progress.label] ||
            card.progress.label ||
            "当前进展尚未提供"}
        </p>}
        {card.progress.total > 0 && (
          <p className="workspace-muted">
            已完成 {card.progress.completed} / {card.progress.total} 项
          </p>
        )}
      </section>}
      {card.result && !showPersonalDelivery && (
        <section className="workspace-result">
          <h3>{card.result.accepted ? "已验收结果" : "当前结果 · 待核对"}</h3>
          <SafeMessageMarkdown text={card.result.summary} />
        </section>
      )}
      {failure?.scope === operation.scope && (
        <Alert type="warning" message={failure.message} />
      )}
      <div className="workspace-card-actions">
        {card.conversationId && !card.summaryOnly && (
          <Button
            onClick={async () => {
              const { isCurrent } = operation.capture();
              try {
                await openConversation(card.conversationId!, isCurrent);
              } catch (e) {
                if (isCurrent())
                  setFailure({
                    scope: operation.scope,
                    message: e instanceof Error ? e.message : "聊天暂不可用。",
                  });
              }
            }}
          >
            返回聊天
          </Button>
        )}
      </div>
    </section>
  );
}

export function DesktopWorkbench() {
  const online = useBrowserOnline();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const relocated = relocatedWorkspace(params);
  const generation = useResearchStore((s) => s.generation),
    actor = useResearchStore((s) => s.actor),
    contacts = useResearchStore((s) => s.contacts);
  const [, refreshTaskHome] = useState(0);
  const [day, setDay] = useState(() => taskDate(new Date()));
  useEffect(() => {
    const refresh = () => setDay(taskDate(new Date()));
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const availability = useWorkspaceAvailability(!relocated);
  const accountPreferences = availability.supports(77);
  const preferences = useResearchRead(
    (signal) => researchApi("taskHomePreferences", {query: {day}, signal}),
    `task-home-preferences:${day}`,
    !!actor && accountPreferences && !relocated,
    { keepDataOnError: transientReadFailure },
  );
  const defaultTaskHome = preferences.data?.data.defaultLayout ?? readDefaultTaskHome(actor?.member.id);
  const classificationMode = preferences.data?.data.classificationMode;
  const { tab, layout, planId, requestId, filter } = workbenchView(params, defaultTaskHome);
  const openPersonalAssistant = useOwnAssistantConversation();
  const [creating, setCreating] = useState<"personal" | "research">();
  const [creatingPersonalWorkspace, setCreatingPersonalWorkspace] = useState(false);
  const [workbenchRevision, setWorkbenchRevision] = useState(0);
  const [teamRootCreation, setTeamRootCreation] = useState<TeamTaskNodeModel["kind"]>();
  const {
    id: requestedTask,
    kind: requestedKind,
    valid: requestedValid,
  } = workbenchTaskTarget(params);
  const [taskSearch, setTaskSearch] = useState("");
  const [taskSearchOpen, setTaskSearchOpen] = useState(false);
  const [taskSort, setTaskSort] = useState<TaskSort>("recent");
  const [reminderId, setReminderId] = useState<string>();
  const [remindersOpen, setRemindersOpen] = useState(false);
  const chainScope = tab === "team" ? "lab" : "personal";
  const chainBrowserKey = `${generation}:${location.key}:${chainScope}`;
  const [chainBrowser, setChainBrowser] = useState<string>();
  const supported = availability.supports(21);
  const teamCreationAvailable = supported && availability.supports(23) &&
    actor?.spaceKind === "laboratory";
  const teamTreeAvailable = teamCreationAvailable && availability.supports(68);
  const read = useResearchRead(
    (signal) => collectTaskInbox(
        (cursor, signal) =>
          researchApi("workbench", {
            query: { category: "all", cursor, limit: 100, ...(accountPreferences ? {taskHome: "v1"} : {}) },
            signal,
          }),
        actor?.spaceKind === "laboratory" && availability.supports(23)
          ? (signal) =>
              collectTeamWorkspace(
                (query, signal) =>
                  researchApi("researchWorkspace", {
                    params: { id: actor.member.labId },
                    query: { scope: "mine", ...query },
                    signal,
                  }),
                signal,
              )
          : undefined,
        signal,
      ),
    `workbench:${actor?.member.labId}:${availability.supports(23)}:${accountPreferences}`,
    tab === "tasks" && supported && !!actor,
    { timeoutMs: 10000, keepDataOnError: transientReadFailure },
  );
  const running = (read.data?.data ?? []).flatMap(card => card.taskId && card.homeExecutionRequestId ? [{
    kind: card.source === "research_task" ? "research" as const : "personal" as const,
    taskId: card.taskId,
    requestId: card.homeExecutionRequestId,
  }] : []);
  const approvalStatus = window.electronAPI?.localDsh?.taskHomeApprovals;
  const localApprovals = useResearchRead(async signal => {
    const approvals = new Set<string>();
    for (let start = 0; start < running.length; start += 20) {
      signal.throwIfAborted();
      const tasks = await approvalStatus!(running.slice(start, start + 20));
      for (const task of tasks)
        approvals.add(`${task.kind === "research" ? "research_task" : "personal_task"}:${task.taskId}`);
    }
    return approvals;
  }, `task-home-approvals:${running.map(task => `${task.kind}:${task.taskId}:${task.requestId}`).sort().join("|")}`,
  tab === "tasks" && Boolean(approvalStatus && running.length), { timeoutMs: 5000 });
  const changeDecisions = useResearchRead(async (signal) => {
    const taskIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await researchApi("actionItems", {
        params: { id: actor!.member.labId }, query: { kind: "change_response", cursor, limit: 100 }, signal,
      });
      for (const item of result.data) if (item.kind === "change_response") taskIds.add(item.task.id);
      cursor = result.nextCursor ?? undefined;
      if (!cursor) return { taskIds, truncated: false };
      if (cursors.has(cursor)) throw new Error("待处理事项分页重复，请重新读取。");
      cursors.add(cursor);
    } while (cursors.size < 10);
    return { taskIds, truncated: true };
  }, `inbox-task-decisions:${actor?.member.labId}`,
  tab === "tasks" && actor?.spaceKind === "laboratory" && availability.supports(23),
  { keepDataOnError: transientReadFailure });
  const pendingHandoffs = useResearchRead(async signal => {
    const offers: PendingProjectHandoff[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await researchApi("pendingProjectHandoffs", {
        params: { id: actor!.member.labId }, query: { cursor, limit: 100 }, signal,
      });
      offers.push(...result.data);
      cursor = result.nextCursor ?? undefined;
      if (!cursor) return { offers, truncated: false };
      if (cursors.has(cursor)) throw new Error("研究交接分页重复，请重新读取。");
      cursors.add(cursor);
    } while (cursors.size < 10);
    return { offers, truncated: true };
  }, `pending-project-handoffs:${actor?.member.labId}`,
  tab === "tasks" && layout === "list" && actor?.spaceKind === "laboratory" && availability.supports(89),
  { timeoutMs: 10000 });
  const [selectedHandoff, setSelectedHandoff] = useState<{ generation: number; handoff: PendingProjectHandoff }>();
  const handoff = selectedHandoff?.generation === generation ? selectedHandoff?.handoff : undefined;
  const members = useResearchRead(
    (signal) => researchApi("members", {
      params: { id: actor!.member.labId },
      query: { limit: 100 },
      signal,
    }),
    `inbox-members:${actor?.member.labId}`,
    (tab === "tasks" || creating === "research") &&
      supported && actor?.spaceKind === "laboratory",
    { poll: false },
  );
  const reminders = useResearchRead(
    async (signal) => {
      const data: PersonalFollowup[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await researchApi("personalFollowups", {
          query: { status: "all", limit: 100, cursor },
          signal,
        });
        data.push(...result.data);
        cursor = result.nextCursor || undefined;
        if (!cursor) return { data, truncated: false };
        if (seen.has(cursor)) throw new Error("提醒分页重复，请重新读取。");
        seen.add(cursor);
      } while (seen.size < 10);
      return { data, truncated: true };
    },
    "inbox-week-reminders",
    tab === "tasks" && layout === "week" && !!actor && supported,
    { timeoutMs: 10000, keepDataOnError: transientReadFailure },
  );
  const [selected, setSelected] = useState<WorkbenchCard>();
  const selectionTrigger = useRef<HTMLElement>();
  const returnToList = useRef<HTMLElement>(null);
  const collectionRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  const [form, setForm] = useState(emptyTaskForm);
  const operation = usePersonalOperation(
    !!creating && supported,
    `create-workspace-task:${creating}`,
  );
  const inFlight = useRef<symbol>();
  const attempt = useRef<{ fingerprint: string; key: string }>();
  useLayoutEffect(() => {
    if (!supported || (creating === "research" && !teamCreationAvailable))
      setCreating(undefined);
  }, [supported, creating, teamCreationAvailable]);
  useLayoutEffect(() => {
    setSelected(undefined);
    selectionTrigger.current = undefined;
    setCreating(undefined);
    setTeamRootCreation(undefined);
    setTaskSearch("");
    setTaskSearchOpen(false);
    setTaskSort("recent");
    setReminderId(undefined);
    setRemindersOpen(false);
    setFailure("");
    setBusy(false);
    inFlight.current = undefined;
    attempt.current = undefined;
    setForm(emptyTaskForm);
  }, [generation]);
  const query = taskSearch.trim().toLocaleLowerCase();
  const completed = filter === "completed";
  const allCards = read.data?.data || [];
  const requestedCard = allCards.find((card) => card.source === "personal_task" && card.taskId === requestedTask);
  const selectedTeamTask = tab === "tasks" && requestedValid && requestedKind === "research";
  const teamTaskOpen = selectedTeamTask && (layout === "week" || params.get("detail") === "1");
  const requestedTeamCard = allCards.find((card) => card.source === "research_task" && card.taskId === requestedTask);
  const personalRead = useResearchRead(
    (signal) => researchApi("personalWorkTask", { params: { id: requestedTask! }, signal }),
    `personal-record-selection:${requestedTask}`,
    tab === "tasks" && supported && !!actor && requestedValid && requestedKind === "personal" && (!requestedCard || !!requestedCard.personalTodo),
    { keepDataOnError: transientReadFailure },
  );
  const personalRecord = personalRead.data?.data;
  const openPersonalRecord = Boolean(requestedValid && requestedKind === "personal" &&
    (personalRecord?.personalTodo || !personalRecord && requestedCard?.personalTodo));
  const pendingPersonalRecord = requestedValid && requestedKind === "personal" && !personalRecord && !requestedCard;
  const priorities = usePersonalPriorities(tab === "tasks" && availability.supports(71) &&
    (layout === "matrix" || requestedValid || availability.supports(78)),
    `${classificationMode ?? ""}|${allCards.map((card) => `${card.id}:${card.version}:${card.updatedAt}`).sort().join("|")}`,
    availability.supports(78) ? classificationMode ?? "off" : "automatic");
  useLayoutEffect(() => {
    if (teamTaskOpen) returnToList.current?.focus();
  }, [teamTaskOpen, requestedTask]);
  const cards = allCards
    .filter((card) => !query || [card.title, card.goal, card.owner.displayName, ...card.participants.map((person) => person.displayName),
        card.source === "research_task" ? "团队任务" : card.source === "followup" ? "定时安排" :
          card.todoSource === "assistant" ? "个人助理" : card.personalTodo ? "个人待办" : "个人协作"]
        .join(" ").toLocaleLowerCase().includes(query))
    .sort((a, b) => taskSort === "title" ? a.title.localeCompare(b.title, "zh-CN") :
      taskSort === "oldest" ? Date.parse(a.updatedAt) - Date.parse(b.updatedAt) :
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const memberNames = new Map(members.data?.data.map((member) => [member.id, member.displayName]));
  for (const { contact } of contacts) {
    const identity = contact.identity;
    if (identity.kind === "human" && !memberNames.has(identity.memberId))
      memberNames.set(identity.memberId, contact.displayName);
  }
  if (actor) memberNames.set(actor.member.id, actor.member.displayName);
  const researchRow = (card: WorkbenchCard) =>
    card.source === "research_task" && card.taskId ? read.data?.researchRows.get(card.taskId) : undefined;
  const deadline = (card: WorkbenchCard) => {
    if (card.dueDate) return card.dueDate;
    const row = researchRow(card);
    return row ? taskDeadline(row.task.schedule) : undefined;
  };
  const deadlineLabel = (card: WorkbenchCard) => {
    const due = deadline(card);
    if (!due) return;
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const weekday = new Date(`${due}T12:00:00`);
    const daysAhead = Math.round((weekday.getTime() - new Date(`${taskDate(now)}T12:00:00`).getTime()) / 86400000);
    const dateLabel = due === taskDate(now) ? "今天" : due === taskDate(tomorrow) ? "明天" :
      daysAhead > 1 && daysAhead < 7 ? `周${"日一二三四五六"[weekday.getDay()]}` :
      weekday.getFullYear() === now.getFullYear() ? `${weekday.getMonth() + 1}/${weekday.getDate()}` : due;
    const row = researchRow(card);
    const schedule = row && taskDeadlineValue(row.task.schedule);
    return schedule?.kind === "instant" && !card.dueDate ? `${dateLabel} ${taskDateTime(schedule.at).slice(11)}` : dateLabel;
  };
  const cardMemberName = (card: WorkbenchCard) => {
    const row = researchRow(card);
    return memberNames.get(row?.acceptedAssignment?.memberId || row?.pendingInvitation?.memberId || "") ||
      card.participants.find((person) => person.kind === "human" && person.status === "accepted")?.displayName ||
      card.owner.displayName;
  };
  const selectedReminder = reminders.data?.data.find((item) => item.id === reminderId);
  const matches = (card: WorkbenchCard) => requestedTask
    ? card.taskId === requestedTask && (card.source === "research_task" ? "research" : "personal") === requestedKind
    : selected?.id === card.id && selected.source === card.source;
  const activeCard =
    selected &&
    cards.find(
      (card) => card.id === selected.id && card.source === selected.source,
    );
  const eligible = contacts
    .map((e) => e.contact)
    .filter(
      (c) =>
        c.allowedActions.includes("chat") &&
        (c.identity.kind === "human" ? c.identity.memberId !== actor?.member.id :
          c.identity.kind === "personal_agent" && c.identity.ownerMemberId === actor?.member.id && !c.agentRuntime),
    );
  const setTab = (value: WorkbenchTab) => {
    setSelected(undefined);
    setReminderId(undefined);
    setTaskSearch("");
    setTaskSearchOpen(false);
    setParams(new URLSearchParams({
      view: value,
      ...(value === "history" ? { returnTo: tab === "team" ? "team" : layout === "matrix" ? "matrix" : "tasks" } : {}),
    }));
  };
  const setLayout = (nextLayout: WorkbenchLayout) => {
    setTaskSearch("");
    setTaskSearchOpen(false);
    const next = new URLSearchParams(params);
    if (nextLayout === "week" || tab === "tasks") next.set("layout", nextLayout);
    else next.delete("layout");
    if (nextLayout === "week" && layout === "matrix") next.set("returnLayout", "matrix");
    else next.delete("returnLayout");
    next.delete("detail");
    setParams(next);
  };
  const setPersonalTaskView = (view: PersonalTaskHome | "completed") => {
    setSelected(undefined);
    setReminderId(undefined);
    setTaskSearch("");
    setTaskSearchOpen(false);
    setParams(new URLSearchParams({ view: "tasks", layout: view === "completed" ? "list" : view,
      ...(view === "completed" ? { category: "completed" } : {}) }));
  };
  const select = (card: WorkbenchCard, replace = false) => {
    if (document.activeElement instanceof HTMLElement) selectionTrigger.current = document.activeElement;
    setReminderId(undefined);
    const next = new URLSearchParams(params);
    next.delete("plan");
    next.delete("planning");
    next.delete("draft");
    next.delete("delivery");
    next.delete("chain");
    if (card.taskId && card.source !== "followup") {
      setSelected(undefined);
      next.set("view", "tasks");
      next.set("task", card.taskId);
      next.set("taskKind", card.source === "research_task" ? "research" : "personal");
    } else {
      setSelected(card);
      next.delete("task");
      next.delete("taskKind");
    }
    setParams(next, { replace });
  };

  const refreshCards = async () => {
    read.invalidate();
    changeDecisions.invalidate();
    pendingHandoffs.invalidate();
    await Promise.all([read.refresh(), changeDecisions.refresh(), pendingHandoffs.refresh()]);
  };
  const updateHomePreference = async (setting: {layout: PersonalTaskHome} | {task: string; planned: boolean}) => {
    const memberId = actor?.member.id;
    if (!memberId) return;
    const currentDay = taskDate(new Date());
    if (currentDay !== day) setDay(currentDay);
    if (accountPreferences) {
      await researchApi("updateTaskHomePreferences", {
        body: "layout" in setting ? {action: "default", day: currentDay, ...setting} : {action: "plan", day: currentDay, ...setting},
        idempotencyKey: crypto.randomUUID(),
      });
      if (useResearchStore.getState().generation !== generation) return;
      if ("layout" in setting) saveDefaultTaskHome(memberId, setting.layout);
      preferences.invalidate();
      await preferences.refreshChecked();
      return;
    }
    const tasks = readTodayTaskPlans(memberId, currentDay);
    const saved = "layout" in setting ? saveDefaultTaskHome(memberId, setting.layout) :
      saveTodayTaskPlans(memberId, currentDay, setting.planned ? [...new Set([...tasks, setting.task])] : tasks.filter(value => value !== setting.task));
    if (!saved) throw Error("当前设备无法保存个人设置。");
    refreshTaskHome(revision => revision + 1);
  };
  const clearSelection = () => {
    const next = new URLSearchParams(params);
    for (const key of ["task", "taskKind", "delivery", "materials", "chain", "detail"]) next.delete(key);
    setSelected(undefined);
    setReminderId(undefined);
    setParams(next, { replace: true });
    requestAnimationFrame(() => {
      const trigger = selectionTrigger.current;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else collectionRef.current?.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])")?.focus({ preventScroll: true });
      selectionTrigger.current = undefined;
    });
  };

  const canCreate = !!form.goal.trim() && (creating === "personal" ||
    (teamCreationAvailable && !!form.deliverable.trim() && !!form.acceptanceCriteria.trim()));
  const create = async () => {
    if (!actor || !creating || !supported || inFlight.current || !canCreate) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    const ticket = Symbol();
    inFlight.current = ticket;
    setBusy(true);
    setFailure("");
    try {
      const goal = form.goal.trim();
      const title = personalTaskTitle(goal);
      const fingerprint = JSON.stringify([creating, actor.member.id, actor.member.labId, form]);
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      const { key } = attempt.current;
      let taskId: string;
      if (creating === "research") {
        const { data: plan } = await researchApi("createPlan", {
          body: {
            labId: actor.member.labId,
            goal,
            unresolvedQuestions: [],
            proposedItems: [{
              id: key,
              title,
              goal,
              deliverable: form.deliverable.trim(),
              acceptanceCriteria: form.acceptanceCriteria.trim(),
              allocation: form.memberId
                ? { kind: "invitation", memberId: form.memberId }
                : { kind: "self" },
              dependencies: [],
              schedule: emptySchedule(),
              inputArtifactIds: [],
              budget: null,
              ...(availability.supports(35) ? { status: "可执行" as const } : {}),
            }],
          },
          idempotencyKey: key,
        });
        if (!isCurrent()) return;
        const confirmed = await researchApi("confirmPlan", {
          params: { id: plan.id },
          body: { expectedVersion: plan.version },
          idempotencyKey: `${key}_confirm`,
        });
        taskId = confirmed.data.taskIds[0];
        if (!taskId) throw new Error("计划已保存，任务暂不可读取。请稍后重新打开任务页核对。");
      } else {
        const created = await researchApi("createPersonalWorkTask", {
          body: { title, goal, contactIds: form.contactIds, agentContactId: null },
          idempotencyKey: key,
        });
        taskId = created.data.id;
      }
      if (!isCurrent()) return;
      setCreating(undefined);
      setForm(emptyTaskForm);
      attempt.current = undefined;
      const next = new URLSearchParams(
        workbenchTaskPath(taskId, creating === "research" ? "research" : "personal").split("?")[1],
      );
      if (layout === "week" || creating !== "research") next.set("layout", layout);
      if (creating === "research") {
        next.set("view", "team");
        if (layout !== "week") next.set("detail", "1");
        setWorkbenchRevision((value) => value + 1);
      }
      read.invalidate();
      setParams(next);
      if (tab === "tasks") void read.refresh();
    } catch (e) {
      if (isCurrent())
        setFailure(e instanceof Error ? e.message : "任务创建结果暂未确认，请重试。填写内容已保留。");
    } finally {
      if (inFlight.current === ticket) {
        inFlight.current = undefined;
        setBusy(false);
      }
    }
  };
  if (relocated) return <Navigate to={relocated} replace />;
  const startTeamNode = (kind: TeamTaskNodeModel["kind"]) => {
    setTeamRootCreation(kind);
    if (tab !== "team" || layout === "week" || params.has("detail")) {
      setSelected(undefined);
      setReminderId(undefined);
      setParams(new URLSearchParams({ view: "team" }));
    }
  };
  const startTask = (kind: "personal" | "research") => {
    if (kind === "research" && !teamCreationAvailable) return;
    if (kind === "research" && teamTreeAvailable) {
      startTeamNode("task");
      return;
    }
    setCreating(kind);
    setFailure("");
    setBusy(false);
  };
  const creationMenu = {
    items: [
      ...(tab === "tasks" && layout !== "week" ? [
        { key: "search", label: taskSearchOpen ? "收起搜索" : "搜索任务" },
        { key: "archive", label: "全部已结束任务", disabled: completed },
      ] : []),
      { key: "week", label: "周安排", disabled: layout === "week" || completed },
      { key: "plans", label: "计划记录" },
      { type: "divider" as const },
      { key: "personal", label: "新建个人协作任务", disabled: !actor },
      { key: "research", label: "新建课题组任务", disabled: !teamCreationAvailable },
      ...(tab === "team" && teamTreeAvailable ? [
        { key: "direction", label: "新建方向" },
        { key: "project", label: "新建项目" },
      ] : []),
      ...(tab === "tasks" && availability.supports(78) ? [{key:"personal-workspace",label:"新建个人工作",disabled:!actor}] : []),
      { key: "task-chains", label: tab === "team" ? "团队任务链" : "个人任务链", disabled: !actor || !availability.supports(70) },
      { key: "assistant-settings", label: <Link to="/me?view=assistant-settings"><SettingOutlined aria-hidden /> 个人助理设置</Link> },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === "personal" || key === "research") startTask(key);
      else if (key === "personal-workspace") setCreatingPersonalWorkspace(true);
      else if (key === "direction" || key === "project") startTeamNode(key);
      else if (key === "task-chains") setChainBrowser(chainBrowserKey);
      else if (key === "search") {
        if (taskSearchOpen) setTaskSearch("");
        setTaskSearchOpen(!taskSearchOpen);
      } else if (key === "archive") setPersonalTaskView("completed");
      else if (key === "week") setLayout("week");
      else if (key === "plans") setTab("history");
    },
  };
  const taskDetail = openPersonalRecord ? null : pendingPersonalRecord ? (
    <TaskReadNotice error={personalRead.error} stale={false} loading={personalRead.loading} onRetry={personalRead.refresh} />
  ) : requestedTask ? (
    requestedValid ? (
      <WorkspaceTaskDetail
        key={`${generation}:${requestedKind}:${requestedTask}`}
        taskId={requestedTask}
        kind={requestedKind === "research" ? "research" : "personal"}
        reviewContext={
          requestedKind === "research"
            ? read.data?.planGoals?.get(requestedTask) || "团队任务"
            : "我的待办"
        }
        memberNames={memberNames}
        deliveryOpen={params.get("delivery") === "1"}
        materialsOpen={params.get("materials") === "1"}
        onChanged={refreshCards}
        onTodoStateChanged={layout !== "week" ? clearSelection : undefined}
      />
    ) : (
      <Alert type="warning" message="任务链接无效，请从列表重新选择。" />
    )
  ) : activeCard ? (
    <WorkbenchOverview key={`${activeCard.source}:${activeCard.id}`} card={activeCard} />
  ) : layout === "week" && selectedReminder ? (
    <section className="workspace-task-detail" aria-label="定时安排详情">
      <header><h2>{selectedReminder.title}</h2></header>
      <p className="workspace-muted">{selectedReminder.status === "paused" ? "已暂停" : taskDateTime(
        selectedReminder.status === "active" ? selectedReminder.nextDeliveryAt :
          selectedReminder.lastRun?.scheduledAt || selectedReminder.dueAt,
      )}</p>
      <SafeMessageMarkdown text={selectedReminder.body} />
      {selectedReminder.execution?.expiresAt&&<p className="workspace-muted">
        {followupAuthorizationNotice(selectedReminder.execution.expiresAt,selectedReminder.timeZone)}
      </p>}
      <Button onClick={() => setRemindersOpen(true)}>管理任务与提醒</Button>
    </section>
  ) : null;
  const personalRecordDetail = tab === "tasks" && openPersonalRecord && requestedTask && <PersonalTaskRecord
    key={`${generation}:${requestedTask}`} taskId={requestedTask} task={personalRecord?.personalTodo ? personalRecord : undefined}
    progressAvailable={availability.supports(72)} priorityAvailable={availability.supports(71)} classificationMode={classificationMode} planningAvailable={availability.supports(78)}
    priority={requestedCard && priorities.data?.entries.get(requestedCard.id)}
    expansionOptions={accountPreferences ? {
      sharedPlanAvailable: availability.supports(78),
      labId: teamCreationAvailable ? actor?.member.labId : undefined,
      members: (members.data?.data ?? []).filter(member => member.id !== actor?.member.id)
        .map(member => ({value: member.id, label: member.displayName})),
      dependencies: [...read.data?.researchRows.values() ?? []].flatMap(({task}) =>
        "projection" in task || task.completionMode === "direct" || task.status === "cancelled" ? [] : [{value: task.id, label: task.title}]),
    } : undefined}
    onPriorityChanged={priorities.reload} loading={personalRead.loading} error={personalRead.error} startingFirstExecution={creatingPersonalWorkspace}
    onRefresh={async () => {
      personalRead.invalidate();
      await Promise.all([personalRead.refresh(), refreshCards()]);
    }}
    onClose={clearSelection} inline={layout !== "week"}
  />;
  const priorityCard = selectedTeamTask ? requestedTeamCard : !openPersonalRecord && !requestedCard?.summaryOnly ? requestedCard : undefined;
  const taskPriority = priorityCard && <TaskPriorityDialog key={`${generation}:${priorityCard.id}`} card={priorityCard}
    priority={priorities.data?.entries.get(priorityCard.id)} deadline={deadlineLabel(priorityCard)}
    available={availability.supports(71)} onRefresh={priorities.reload} />;
  const matrixHeader = tab === "tasks" && layout === "matrix" && supported;
  const primaryView = tab === "team" ? "team" : layout === "matrix" ? "matrix" : "list";
  return (
    <div className={`social-workspace workspace-workbench blue-task-page${matrixHeader ? " personal-matrix-page" : ""}`}>
      {actor && handoff && tab === "tasks" && layout === "list" && !completed &&
        <PendingProjectHandoffDialog key={handoff.id} handoff={handoff} labId={actor.member.labId}
          members={members.data?.data ?? []} onClose={() => setSelectedHandoff(undefined)} onChanged={refreshCards}
          onOpenTask={taskId => {
            setSelectedHandoff(undefined);
            setParams(new URLSearchParams(workbenchTaskPath(taskId, "research").split("?")[1]));
          }} />}
      {creatingPersonalWorkspace && actor && <CreatePersonalWorkspace key={generation} selectedTask={requestedTask??undefined}
        onCreated={task=>{
          const next=new URLSearchParams(workbenchTaskPath(task.id).split("?")[1]);
          next.set("layout",layout);
          setParams(next);
          void refreshCards();
        }} onClose={()=>setCreatingPersonalWorkspace(false)} onStarted={refreshCards} />}
      <header className="workspace-heading">
        <h1>任务</h1>
        <div className="workspace-heading-actions">
          <Segmented
            className="blue-task-scope-control"
            aria-label="任务视图"
            value={tab === "history" ? "history" : primaryView}
            onChange={(value) => {
              if (value === "team") setTab("team");
              else setPersonalTaskView(value as PersonalTaskHome);
            }}
            options={[
              { label: "我的任务", value: "list" },
              { label: "课题组项目", value: "team" },
              { label: "四象限", value: "matrix" },
            ]}
          />
          {(layout === "week" || completed && tab === "tasks") && (
            <Button icon={<ArrowLeftOutlined aria-hidden />} onClick={() => {
              if (completed) setPersonalTaskView("list");
              else setLayout(params.get("returnLayout") === "matrix" ? "matrix" : "list");
            }}>
              {completed ? "返回我的任务" : tab === "team" ? "返回课题组项目" : "返回任务"}
            </Button>
          )}
          {tab === "team" && (!teamTreeAvailable || layout === "week") && (
            <Button type="primary" icon={<PlusOutlined aria-hidden />} disabled={!teamCreationAvailable}
              onClick={() => startTask("research")}>新建任务</Button>
          )}
          {tab !== "history" && (
            <Dropdown trigger={["click"]} menu={creationMenu}>
              <Button aria-label="更多任务操作" icon={<EllipsisOutlined />} disabled={!supported} />
            </Dropdown>
          )}
        </div>
      </header>
      <div className="workbench-content">
        {!supported ? (
          <WorkspaceUnavailable
            feature="任务"
            pending={!availability.data && !availability.error}
            error={availability.error}
            onRetry={availability.refresh}
          />
        ) : tab === "history" ? (
          <PlanningHistory
            planId={planId}
            requestId={requestId}
            onBack={() => {
              const origin = params.get("returnTo");
              if (origin === "team") setTab("team");
              else if (origin === "matrix") setPersonalTaskView("matrix");
              else setTab("tasks");
            }}
            onOpenTask={(taskId) => {
              setParams(new URLSearchParams(workbenchTaskPath(taskId, "research").split("?")[1]));
            }}
            onDiscuss={openPersonalAssistant}
          />
        ) : tab === "team" ? (
          availability.supports(23) ? (
            <ResearchTeamWorkbench
              refresh={workbenchRevision}
              onCreate={teamCreationAvailable ? () => startTask("research") : undefined}
              treeAvailable={teamTreeAvailable}
              rootCreationRequested={teamRootCreation}
              onRootCreationHandled={() => setTeamRootCreation(undefined)}
              layout={layout === "week" ? "week" : "list"}
              projectView={teamProjectView(params)}
              requestedProject={params.get("project") || undefined}
              onProjectSelection={(projectId) => {
                const next = new URLSearchParams(params);
                if (projectId) next.set("project",projectId);
                else next.delete("project");
                next.delete("task");
                next.delete("taskKind");
                next.delete("detail");
                next.delete("chain");
                setParams(next);
              }}
              onProjectViewChange={(view) => {
                const next = new URLSearchParams(params);
                if (view === "tree") next.delete("projectView");
                else next.set("projectView", view);
                setParams(next);
              }}
              detailOpen={params.get("detail") === "1"}
              selectedTask={
                requestedKind === "research" && requestedValid
                  ? requestedTask || undefined
                  : undefined
              }
              onSelectTask={(id, details) => {
                const next = new URLSearchParams(params);
                next.delete("chain");
                if (id) {
                  next.set("task", id);
                  next.set("taskKind", "research");
                } else {
                  next.delete("task");
                  next.delete("taskKind");
                }
                if (details) next.set("detail", "1");
                else next.delete("detail");
                setParams(next);
              }}
            />
          ) : (
            <section className="workspace-empty workspace-unavailable" role="status">
              <h2>科研团队服务待升级</h2>
              <p>
                科研团队总览需要服务器契约 0.23
                或以上。已有任务、计划与聊天可以继续访问。
              </p>
              <div className="workspace-card-actions">
                <Button onClick={availability.refresh}>重新检查</Button>
                <Button type="primary" onClick={() => setTab("tasks")}>
                  查看已有任务
                </Button>
              </div>
            </section>
          )
        ) : <>
          {teamTaskOpen && <section className="personal-teams-task-workspace">
            <div>
              <Button ref={returnToList} icon={<ArrowLeftOutlined />} onClick={clearSelection}>返回任务列表</Button>
              {taskPriority}
            </div>
            {requestedTeamCard?.hasPrivateHistory && <Link to={workbenchTaskPath(requestedTeamCard.taskId!)}>查看原私人记录</Link>}
            {taskDetail}
          </section>}
          <div ref={collectionRef} className="personal-task-collection" hidden={teamTaskOpen}>
          {layout !== "week" ? (
          <PersonalTaskList
            key={generation}
            layout={layout}
            priorityAvailable={availability.supports(71)}
            priorities={priorities}
            cards={cards}
            researchRows={read.data?.researchRows}
            changeDecisions={changeDecisions.data?.taskIds}
            pendingHandoffs={pendingHandoffs.data?.offers.filter(offer =>
              offer.projectTitle.toLocaleLowerCase().includes(taskSearch.trim().toLocaleLowerCase()))}
            onOpenHandoff={handoff => setSelectedHandoff({ generation, handoff })}
            localApprovals={localApprovals.data}
            executionStatusAvailable={online && !read.error}
            today={day}
            planned={new Set(accountPreferences ? preferences.data?.data.plans : readTodayTaskPlans(actor?.member.id, day))}
            defaultLayout={defaultTaskHome}
            accountPreferences={accountPreferences}
            classificationMode={classificationMode}
            onClassificationMode={async (mode) => {
              await researchApi("updateTaskHomePreferences", {body: {action: "classification", day, mode}});
              if (useResearchStore.getState().generation !== generation) return;
              preferences.invalidate();
              await preferences.refreshChecked();
            }}
            onDefaultLayout={(layout) => updateHomePreference({layout})}
            onPlan={(task, planned) => updateHomePreference({task, planned})}
            deadline={deadline}
            deadlineLabel={deadlineLabel}
            searchOpen={taskSearchOpen}
            detailActions={selectedTeamTask && !teamTaskOpen ? <>
              {requestedTeamCard?.hasPrivateHistory && <Link to={workbenchTaskPath(requestedTeamCard.taskId!)}>查看原私人记录</Link>}
              {taskPriority}
              <Button size="small" onClick={() => {
                const next = new URLSearchParams(params);
                next.set("detail", "1");
                setParams(next);
              }}>展开完整页面</Button>
            </> : taskPriority}
            completed={completed}
            writable={!!actor && availability.supports(70)}
            loading={read.loading}
            loaded={Boolean(read.data)}
            search={taskSearch}
            sort={taskSort}
            notices={<>
              {read.data?.truncated && <Alert type="warning" message="当前仅显示已读取的任务。" />}
              {preferences.error && <TaskReadNotice error={preferences.error} stale={!!preferences.data}
                loading={preferences.loading} onRetry={preferences.refresh} />}
              {changeDecisions.data?.truncated && <Alert type="warning" message="当前仅显示已读取的变更待处理事项。" />}
              {changeDecisions.error && <TaskReadNotice error={changeDecisions.error} stale={!!changeDecisions.data}
                loading={changeDecisions.loading} onRetry={changeDecisions.refresh} />}
              {!completed && pendingHandoffs.data?.truncated && <Alert type="warning" message="当前仅显示已读取的待接收研究交接。" />}
              {!completed && pendingHandoffs.error && <TaskReadNotice error={pendingHandoffs.error} stale={false}
                loading={pendingHandoffs.loading} onRetry={pendingHandoffs.refresh} />}
              <TaskReadNotice error={read.error} stale={!!read.data} loading={read.loading} onRetry={read.refresh} />
              {!read.data && !read.error && <p className="workspace-task-list-note" role="status">正在读取任务…</p>}
            </>}
            matches={matches}
            memberName={cardMemberName}
            onSearch={setTaskSearch}
            onSort={setTaskSort}
            onCloseDetail={clearSelection}
            onSelect={select}
            onRefresh={refreshCards}
            onCreated={() => setTaskSearch("")}
            onStateChanged={(card) => { if (matches(card)) clearSelection(); }}
          >
            {!teamTaskOpen && (personalRecordDetail || taskDetail)}
          </PersonalTaskList>
        ) : (
          <TaskWorkspace
            weekly
            list={
              <TaskWeekSchedule
                onClearSelection={clearSelection}
                items={[
                  ...cards.filter((card) => taskHasEnded(card) === completed && (card.source !== "followup" || !reminders.data))
                    .map((card) => ({
                      id: card.id,
                      title: card.title,
                      note: card.goal,
                      when: card.dueDate ? { kind: "date" as const, date: card.dueDate, timezone: currentTimeZone() } :
                        taskSchedule(researchRow(card)?.task.schedule),
                      selected: matches(card),
                      onSelect: () => select(card),
                    })),
                  ...(reminders.data?.data || [])
                    .filter((item) => filter === "completed" ? item.status === "completed" :
                      item.status === "active" || item.status === "paused")
                    .map((item) => ({
                      id: `reminder:${item.id}`,
                      title: item.title,
                      note: item.body,
                      when: item.status === "paused" ? undefined : {
                        kind: "instant" as const,
                        at: item.status === "active" ? item.nextDeliveryAt : item.lastRun?.scheduledAt || item.dueAt,
                      },
                      selected: item.id === reminderId && !requestedTask,
                      onSelect: () => {
                        const next = new URLSearchParams(params);
                        next.delete("task");
                        next.delete("taskKind");
                        setParams(next);
                        setSelected(undefined);
                        setReminderId(item.id);
                      },
                    })),
                ]}
                notices={<>
                  <TaskReadNotice error={read.error} stale={!!read.data} loading={read.loading} onRetry={read.refresh} />
                  {reminders.error && <Alert type="warning" message="暂时无法读取定时安排" description={reminders.error}
                    action={<Button size="small" onClick={() => void reminders.refresh()}>重试</Button>} />}
                  {(read.data?.truncated || reminders.data?.truncated) && <Alert type="warning" message="周安排计数仅包含已读取的事项。" />}
                </>}
              />
            }
          >
            {!teamTaskOpen && (taskDetail || (read.data && <div className="workspace-empty"><h2>选择一项任务</h2></div>))}
          </TaskWorkspace>
          )}
          </div>
        </>}
      </div>
      {layout === "week" && personalRecordDetail}
      {remindersOpen && <PersonalAssistantPanel open initialTab="followups" onClose={() => setRemindersOpen(false)} />}
      {chainBrowser === chainBrowserKey && <Drawer open width={560} title={chainScope === "lab" ? "团队任务链" : "个人任务链"}
        onClose={() => setChainBrowser(undefined)}><TaskChainBrowser initialScope={chainScope} /></Drawer>}
      <Modal
        title={creating === "research" ? "新建课题组任务" : "新建个人任务"}
        open={!!creating}
        onCancel={() => { if (!busy) setCreating(undefined); }}
        closable={!busy}
        maskClosable={!busy}
        footer={null}
        destroyOnClose
        className="workspace-add-dialog blue-task-create-dialog"
      >
        <div className="workspace-task-form">
          <label>
            要做什么
            <Input.TextArea
              aria-label="任务目标"
              rows={3}
              maxLength={8000}
              placeholder="一句话说清，比如：把上周的实验数据整理成一张表"
              value={form.goal}
              disabled={busy}
              onChange={(e) => setForm((s) => ({ ...s, goal: e.target.value }))}
            />
          </label>
          {creating === "research" ? <>
            <label>
              交付物
              <Input aria-label="交付物" maxLength={8000} placeholder="例如：带原始数据链接的汇总表"
                value={form.deliverable} disabled={busy}
                onChange={(e) => setForm((s) => ({ ...s, deliverable: e.target.value }))} />
            </label>
            <label>
              验收标准
              <Input.TextArea aria-label="验收标准" rows={2} maxLength={8000}
                value={form.acceptanceCriteria} disabled={busy}
                onChange={(e) => setForm((s) => ({ ...s, acceptanceCriteria: e.target.value }))} />
            </label>
            <label>
              负责人
              <Select
                aria-label="负责人"
                value={form.memberId}
                disabled={busy}
                options={[
                  { value: "", label: "我自己" },
                  ...(members.data?.data || []).filter((member) => member.id !== actor?.member.id)
                    .map((member) => ({ value: member.id, label: member.displayName })),
                ]}
                onChange={(memberId) => setForm((s) => ({ ...s, memberId }))}
              />
            </label>
            {members.error && <Alert type="warning" message="暂时无法读取成员"
              action={<Button size="small" onClick={() => void members.refresh()}>重试</Button>} />}
            {form.memberId && <p className="workspace-muted">创建后会邀请这位成员接受任务。</p>}
          </> : <>
          <label>
            一起参与的联系人（可留空）
            <Select
              aria-label="任务成员"
              mode="multiple"
              allowClear
              value={form.contactIds}
              disabled={busy}
              placeholder="只给自己做就不用选"
              options={eligible.map((c) => ({
                value: c.id,
                label: `${c.displayName}${
                  c.identity.kind === "human" ? "" : " · Agent"
                }`,
              }))}
              onChange={(contactIds) => setForm((s) => ({ ...s, contactIds }))}
            />
          </label>
          <p className="workspace-muted">
            只给自己或朋友安排：不建课题组群，也不占课题组资料；要请 Agent
            处理时在任务里选。
          </p>
          </>}
          {failure && <Alert type="error" message={failure} />}
          <div className="workspace-task-form-actions">
            <Button disabled={busy} onClick={() => setCreating(undefined)}>取消</Button>
          <Button
            type="primary"
            loading={busy}
            disabled={!canCreate}
            onClick={() => void create()}
          >
            建好任务
          </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
