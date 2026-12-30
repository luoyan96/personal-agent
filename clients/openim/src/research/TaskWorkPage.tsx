import "./task-work-page.scss";
import "./personal-task-list.scss";

import { ApartmentOutlined, CalendarOutlined, CheckCircleOutlined, CheckOutlined, CommentOutlined, EditOutlined, LockOutlined, PaperClipOutlined, ProfileOutlined, RedoOutlined, RightOutlined, StarOutlined, UserOutlined } from "@ant-design/icons";
import type { TaskProgressEntry, TaskStatus } from "@research-agent-platform/contracts";
import { Alert, App, Button, Input, Select } from "antd";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import type {
  DshTaskState,
  TaskTarget,
} from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { researchApi } from "./api";
import { LocalLibraryPicker } from "./LocalLibraryPicker";
import { researchScopeLabels } from "./research-library-api";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { taskEventRows } from "./task-dsh-events";
import { TaskResultReview } from "./TaskResultReview";
import { AssistantProgressScope } from "./AssistantProgressSettings";
import { TaskExploration } from "./TaskExploration";
import { deliveryFilename, deliveryDisplaySummary, stagedDeliveryNames } from "./task-delivery-command";
import { useWorkspaceConversation } from "./workspace-api";
import { TaskDeliveryPanel } from "./TaskDeliveryPanel";
import { TaskDeliveryDownload } from "./TaskDeliveryDownload";
import { taskWorkState } from "./task-work-state";
import { Section, TaskBrief } from "./TaskWorkSections";
import { TaskArchivePanel } from "./TaskArchivePanel";
import { TaskOutcomeArchive } from "./TaskOutcomeArchive";
import { TaskExecutionStatus } from "./TaskExecutionStatus";
import { TaskWorkingFilesSync } from "./TaskWorkingFilesSync";
import { TaskKnowledgePanel } from "./TaskKnowledgePanel";
import { TaskCommunicationPanel } from "./TaskCommunicationPanel";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import { useWorkspaceAvailability } from "./useWorkspaceAvailability";
import { workbenchJobLabel } from "./workbench-job-status";
import { nativeWorkbenchTaskPath } from "./workbench-links";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
import { TaskWorkbenchExecution } from "./TaskWorkbenchExecution";
import { SharedPersonalTaskPlan } from "./SharedPersonalTaskPlan";
import { taskWorkbenchReturn } from "./task-workbench-route";
import { taskFilePreviewLimit } from "./task-file-preview";
import { taskRunFailureNotice, taskStatusFailure, taskStatusRouteMatches } from "./task-status-read";
import { taskDate } from "./TaskWeekSchedule";
import { TaskExecutionRecords } from "./TaskExecutionRecords";
import { TaskProgressTimeline } from "./TaskProgressTimeline";
import { TeamTaskVersionComparison, TeamTaskHandoffs } from "./TeamTaskVersionComparison";
import { TeamTaskAdjustments } from "./TeamTaskAdjustments";
import { TeamTaskDependencies } from "./TeamTaskDependencies";
import { TeamTaskParent } from "./TeamTaskParent";
import type { ProjectTaskRelations } from "./team-project";
import { TaskArtifactDownload } from "./TaskArtifactDownload";
import { planDate } from "./task-planning";
import "./team-task-work-page.scss";

const phases = {
  ready: "可以开始",
  running: "正在执行",
  finished: "本轮已结束 · 待核对成果",
  interrupted: "执行中断 · 结果待核对",
  failed: "本轮未完成",
} satisfies Record<DshTaskState["phase"], string>;

/** A blank note box is one more thing to type; state the phase in one line. */
function progressNote(state: DshTaskState) {
  if (state.phase === "running") return "助手正在工作台执行，工具确认在工作台完成。";
  if (state.phase === "finished")
    return "本轮已结束，可核对本机工作文件与回复。";
  if (state.phase === "interrupted")
    return "本轮执行中断，结果待核对；确认没有执行完再继续。";
  if (state.phase === "failed") return "本轮未完成，先核对文件与工具记录再继续。";
  return "";
}

export function TaskWorkPage({
  taskId,
  kind,
  children,
  onChanged,
  reviewContext,
  memberNames,
  taskRelations,
  onOpenRelatedTask,
  deliveryOpen,
  materialsOpen = false,
  onTodoStateChanged,
}: TaskTarget & {
  children: (refresh: () => Promise<void>) => ReactNode;
  onChanged: () => Promise<void>;
  reviewContext?: string;
  memberNames?: Map<string, string>;
  taskRelations?: ProjectTaskRelations;
  onOpenRelatedTask?: (id: string) => void;
  deliveryOpen?: boolean;
  materialsOpen?: boolean;
  onTodoStateChanged?: () => void;
}) {
  const bridge = window.electronAPI?.localDsh;
  const navigate = useNavigate();
  const location = useLocation();
  const openConversation = useWorkspaceConversation();
  const { modal } = App.useApp();
  const target = { taskId, kind },
    operation = usePersonalOperation(true, `task-work:${kind}:${taskId}`);
  const initialDeliveryNames = stagedDeliveryNames(location.state, target, operation.actorId, operation.generation);
  const [section, setSection] = useState<Record<string, boolean>>({}),
    [state, setState] = useState<DshTaskState>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [connectionError, setConnectionError] = useState("");
  const [note, setNote] = useState(""),
    [noteText, setNoteText] = useState(""),
    [preview, setPreview] = useState<{ name: string; text?: string; image?: string }>();
  const [lastCheckedAt, setLastCheckedAt] = useState<number>();
  const [librarySelection, setLibrarySelection] = useState<{
    scope: string;
    source: "personal" | "shared";
  }>();
  const librarySource = librarySelection?.scope === operation.scope
    ? librarySelection.source
    : undefined;
  const [showTaskDetails, setShowTaskDetails] = useState(Boolean(deliveryOpen));
  const [collection, setCollection] = useState(""),
    [notice, setNotice] = useState("");
  const flight = useRef(false),
    noteLoaded = useRef(false),
    statusTicket = useRef(0);
  const transcript = useRef<HTMLDivElement>(null),
    materialsRef = useRef<HTMLElement>(null),
    planRef = useRef<HTMLElement>(null),
    follow = useRef(true);
  const [todoEdit, setTodoEdit] = useState<{
    version: number;
    title: string;
    dueDate: string;
    notes: string;
  }>();
  const [focusedModule, setFocusedModule] = useState<string>();
  const page = useRef<HTMLElement>(null);
  const scrollBeforeFocus = useRef(0);
  useEffect(() => {
    flight.current = false;
    setBusy(false);
    setSection({});
    setState(undefined);
    setNote("");
    setNoteText("");
    setPreview(undefined);
    setLastCheckedAt(undefined);
    setCollection("");
    setNotice("");
    setTodoEdit(undefined);
    setError("");
    setConnectionError("");
    setShowTaskDetails(Boolean(deliveryOpen));
    setFocusedModule(undefined);
    noteLoaded.current = false;
  }, [operation.scope]);
  const detail = useResearchRead(async (signal) => {
    if (kind === "personal") {
      const r = await researchApi("personalWorkTask", {
        params: { id: taskId },
        signal,
      });
      return { task: r.data, artifacts: [], deliverables: [] };
    }
    const r = await researchApi("task", { params: { id: taskId }, signal });
    return "task" in r.data
      ? {
          task: r.data.task,
          artifacts: r.data.artifacts || [],
          deliverables: r.data.deliverables || [],
          teamTask: r.data.task,
          assignments: r.data.assignments,
          changes: r.data.changes,
          reviewSession: r.data.reviewSession,
          parentGoalReady: r.data.parentGoalReady,
          canSetParent: r.data.canSetParent,
          dependencyVersions: r.data.dependencyVersions,
          progressEntries: r.data.progressEntries,
          canRecordProgress: r.data.canRecordProgress,
        }
      : { task: r.data, artifacts: [], deliverables: [] };
  }, `work-page:${kind}:${taskId}`);
  const canReadCollections = (kind === "personal" || Boolean(detail.data?.teamTask)) &&
    (section.materials ?? (materialsOpen || kind === "research"));
  const collections = useResearchRead(
    () => researchApi("researchCollections", { query: { limit: 100 } }),
    `task-collections:${taskId}`,
    canReadCollections,
  );
  const library = useResearchRead(
    () =>
      researchApi("researchFiles", {
        params: { id: collection },
        query: { limit: 100 },
      }),
    `task-library:${collection}`,
    canReadCollections && Boolean(collection),
  );
  const task = detail.data?.task,
    actions: string[] = task?.allowedActions || [];
  const todoTask = kind === "personal" && task && "personalTodo" in task && task.personalTodo
      ? task : undefined;
  const personalTodo = !!todoTask;
  const executionRecords = task && (
    <TaskExecutionRecords taskId={taskId} scope={kind === "personal" ? "personal" : "lab"} memberNames={memberNames}
      label={kind === "research" ? "历史与任务链" : "查看任务链"} showChain={kind === "personal"} teamHistory={kind === "research"}
      refreshKey={`${task.version}:${detail.data?.progressEntries?.map(entry => `${entry.id}:${entry.version}`).join("|") ?? ""}`} />
  );
  const nativeStatusReady = !personalTodo && Boolean(task && !("projection" in task) && !("summaryOnly" in task && task.summaryOnly));
  const todoSourceConversation = todoTask?.sourceConversationId;
  const todoSourceMessage = todoTask?.sourceMessageId;
  const todoSource = useResearchRead(
    (signal) => researchApi("chatMessageDetails", {
      params: { id: todoSourceConversation!, messageId: todoSourceMessage! },
      signal,
    }),
    `todo-source:${todoSourceConversation}:${todoSourceMessage}`,
    Boolean(todoSourceConversation && todoSourceMessage && !todoTask?.summaryOnly),
  );
  const workbenchJob = task && "workbenchJob" in task ? task.workbenchJob : undefined;
  const workbenchService=useWorkspaceAvailability(Boolean(workbenchJob||bridge?.taskSyncWorkingFiles));
  const legacyWorkbenchConfirm=Boolean(bridge?.taskConfirmLegacyAssistantJob&&workbenchService.supports(60)&&!workbenchService.supports(78)&&workbenchJob?.status==='pending_device');
  const serviceStatus = task && "status" in task ? task.status : "";
  const personalResult =
    kind === "personal" && task && "result" in task ? task.result : undefined;
  const deliveries = detail.data?.deliverables || [];
  const teamTask = detail.data?.teamTask;
  const personalOwnerId = task && "result" in task && task.status === "completed" && personalResult?.accepted
    ? task.owner?.contactId : undefined;
  const personalOwner = useResearchRead(
    signal => researchApi("chatContact", { params: { id: personalOwnerId! }, signal }),
    `outcome-owner:${personalOwnerId}`, Boolean(personalOwnerId), { poll: false },
  ).data?.data.identity;
  const personalSource = personalResult?.deliverableId ?? personalResult?.messageId;
  const archiveCandidates = teamTask?.status === "completed" && teamTask.reviewerId === operation.actorId
    ? deliveries.filter(delivery => delivery.review?.decision === "accepted" && delivery.review.reviewerId === operation.actorId)
    : [];
  const {
    hasServerDelivery, latestDelivery, latestAccepted, completed, awaitingReview,
    statusLabel, reviewMessageId, reviewPersonalDeliveryId, reviewDelivery, currentResult, returnedDelivery, returnedResult,
  } = taskWorkState(kind, serviceStatus, deliveries, personalResult, actions, teamTask?.completionMode);
  const canWork =
    kind === "research"
      ? actions.includes("workbench") || actions.includes("submit") || actions.includes("complete")
      : actions.some((a) => ["run", "submit"].includes(a));
  const version = task && "version" in task ? task.version : undefined;
  const taskReturn = taskWorkbenchReturn(location.pathname + location.search, target);
  const managedExecution = Boolean(workbenchJob && (workbenchJob.delegation || workbenchJob.format === "html" ||
    ["pending_device", "running"].includes(workbenchJob.status)));
  const canStart = kind === "research" && actions.includes("start") && Boolean(version);
  const canClaim = kind === "research" && actions.includes("claim") && Boolean(version);
  const canActivate =
    kind === "personal" && actions.includes("activate") && Boolean(version);
  const canCancel =
    kind === "personal" &&
    !completed &&
    actions.includes("cancel") &&
    version !== undefined;
  const isOpen = (id: string) => {
    if (section[id] !== undefined) return section[id];
    if (id === "materials") return materialsOpen || kind === "research";
    if (id === "plan") return !canWork && !completed;
    return id === "work" && state?.phase === "running" && !completed;
  };
  const toggle = (id: string) =>
    setSection((value) => ({ ...value, [id]: !isOpen(id) }));
  const focusModule = (id: string) => {
    const restore = focusedModule === id;
    if (!restore) {
      scrollBeforeFocus.current = page.current?.scrollTop || 0;
      setSection(value => ({ ...value, [id]: true }));
    }
    setFocusedModule(restore ? undefined : id);
    window.requestAnimationFrame(() => page.current?.scrollTo({ top: restore ? scrollBeforeFocus.current : 0 }));
  };
  const focusProps = (id: string) => kind === "research" ? { moduleId: id,
    focused: focusedModule === id, onFocus: () => focusModule(id) } : {};
  // Opening a section from the next-step button should also bring it into view.
  const reveal = (id: "materials" | "plan") => {
    if (focusedModule && focusedModule !== id) setFocusedModule(id);
    setSection((value) => ({ ...value, [id]: true }));
    window.requestAnimationFrame(() =>
      (id === "materials" ? materialsRef : planRef).current?.scrollIntoView({
        block: "start",
        behavior: "smooth",
      }),
    );
  };
  const refresh = async () => {
    if (!nativeStatusReady || !bridge?.taskStatus) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent() || !taskStatusRouteMatches(window.location.hash, target)) return;
    const ticket = ++statusTicket.current;
    const current = () =>
      isCurrent() && ticket === statusTicket.current && taskStatusRouteMatches(window.location.hash, target);
    try {
      const next = await bridge.taskStatus(target);
      if (current()) {
        setConnectionError("");
        setState(next);
        setLastCheckedAt(Date.now());
        if (next && !noteLoaded.current) {
          // A saved note wins; otherwise start from the phase so the box is never blank.
          setNote(next.binding.note || progressNote(next));
          noteLoaded.current = true;
        }
      }
    } catch (failure) {
      if (current()) {
        setState(undefined);
        setConnectionError(taskStatusFailure(failure));
      }
    }
  };
  useEffect(() => {
    if (!nativeStatusReady) return;
    const { isCurrent } = operation.capture();
    let cancelled = false,
      reading = false;
    const poll = async () => {
      if (
        reading ||
        cancelled ||
        !isCurrent() ||
        !bridge?.taskStatus ||
        !taskStatusRouteMatches(window.location.hash, target)
      )
        return;
      reading = true;
      try {
        await refresh();
      } finally {
        reading = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 3500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [operation.scope, bridge, nativeStatusReady]);
  const rows = taskEventRows(state?.events || []).slice(-8);
  useEffect(() => {
    if (follow.current && transcript.current)
      transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [state?.events.at(-1)?.seq]);
  const command = async (action: () => Promise<unknown>, propagate = false) => {
    if (flight.current) {
      if (propagate) throw Error("这项任务有操作正在进行，请等回执。");
      return;
    }
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (isCurrent()) {
        await refresh();
        if (!isCurrent()) return;
        await detail.refresh();
        if (isCurrent()) await onChanged();
      }
    } catch (e) {
      if (isCurrent()) {
        setError(e instanceof Error ? e.message : "操作未完成，请重试。");
        await refresh().catch(() => {});
      }
      if (propagate) throw e;
    } finally {
      if (isCurrent()) {
        flight.current = false;
        setBusy(false);
      }
    }
  };
  const currentVersion = () => {
    if (version === undefined) throw new Error("任务版本尚未读取，请刷新后重试。");
    return version;
  };
  const cancelTask = () => {
    const { isCurrent } = operation.capture();
    modal.confirm({
      title: "取消这项任务？",
      content: "取消后，任务会从我的待办中移除。已有的聊天、用量和成果会保留。",
      okText: "取消任务",
      cancelText: "保留任务",
      okButtonProps: { danger: true },
      onOk: () => {
        if (!isCurrent()) return;
        return command(async () => {
          try {
            await researchApi("cancelPersonalWorkTask", {
              params: { id: taskId },
              body: { expectedVersion: currentVersion() },
            });
          } catch (failure) {
            if (isCurrent()) {
              detail.invalidate();
              await detail.refresh();
              if (isCurrent()) await onChanged();
            }
            throw failure;
          }
          if (isCurrent()) {
            detail.invalidate();
            setNotice("任务已取消。");
          }
        });
      },
    });
  };
  const cancelAction = canCancel && (
    <Button size="small" danger disabled={busy} onClick={cancelTask}>
      取消任务
    </Button>
  );
  const commandError = (error || detail.error) && (
    <Alert
      type="error"
      message={error || detail.error}
      action={<Button onClick={() => void command(async () => {})}>刷新核对</Button>}
    />
  );
  const reviewShortcut = (
    <Button size="small" type="primary" onClick={() => setShowTaskDetails(false)}>
      查看成果并验收
    </Button>
  );
  const start = () =>
    command(() =>
      researchApi(kind === "personal" ? "activatePersonalWorkTask" : "start", {
        params: { id: taskId },
        body: { expectedVersion: currentVersion() },
      }),
    );
  const claim = () =>
    command(() =>
      researchApi("claim", {
        params: { id: taskId },
        body: { expectedVersion: currentVersion() },
      }),
    );
  const openWorkspace = (pick = false) =>
    command(async () => {
      const { isCurrent } = operation.capture();
      const workspace = await bridge!.taskOpen(target, pick);
      if (workspace && isCurrent()) navigate(nativeWorkbenchTaskPath(taskId, kind), { state: { taskReturn } });
    });
  // New prompts start in the workbench; here only an unconfirmed request can be retried.
  const send = () =>
    command(async () => {
      const pending = state?.binding.pending;
      if (!pending) return;
      await bridge!.taskPrompt(
        target,
        pending.userText || pending.text,
        pending.requestId,
      );
    });
  const importFile = (source: {
    kind: "artifact" | "library";
    id: string;
    version: number;
  }) =>
    command(async () => {
      const { isCurrent } = operation.capture();
      await bridge!.taskImport(target, source);
      if (isCurrent())
        setNotice("已将选定版本保存到本任务目录，相同内容的已选素材会复用本地副本。");
    });
  // What this task produced is what gets submitted; the material it read is not.
  const inputNames = new Set([
    ...(state?.binding.sources || []).map((source) => source.localName),
    ...(state?.binding.localMaterials || []).map((source) => source.localName),
  ]);
  const outputs = (state?.files || []).filter((file) => !inputNames.has(file.name));
  const previewOutput = (name: string) => void command(async () => {
    const { isCurrent } = operation.capture();
    const output = await bridge!.taskOutput(target, name);
    if (isCurrent()) setPreview({
      name: output.filename,
      text: output.preview,
      image: /^image\/(png|jpeg|gif|webp)$/.test(output.mediaType) && output.contentBase64
        ? `data:${output.mediaType};base64,${output.contentBase64}` : undefined,
    });
  });
  const submitted =
    state?.binding.delivery?.status === "submitted"
      ? state.binding.delivery
      : undefined;
  const directory = state?.binding.directory;
  const directoryName = directory?.split(/[\\/]/).filter(Boolean).at(-1);
  const directoryHint =
    directoryName && !/^[a-f0-9]{32,}$/i.test(directoryName)
      ? directoryName
      : directory
      ? "本机工作文件夹"
      : "本机文件夹与 DSH 会话";
  const pendingReplacement = kind === "research" && serviceStatus === "in_review" && actions.includes("submit") && latestDelivery;
  const replacement = pendingReplacement ? { id: pendingReplacement.id, version: pendingReplacement.version } : undefined;
  const submit = (names: string[], summaryText?: string) =>
    command(async () => {
      const { isCurrent } = operation.capture();
      const summary =
        summaryText ||
        (names.length
          ? `提交 ${names.length} 个文件：${names.map(deliveryFilename).join("、")}`
          : "提交本任务成果");
      if (kind === "research" && !names.length && (!bridge?.taskSubmit || !state)) {
        await researchApi("submit", { params: { id: taskId }, body: { expectedVersion: currentVersion(), summary, artifactRefs: [], sources: [], ...(replacement ? {replaces:replacement} : {}) } });
      } else if (bridge?.taskSubmit) {
        await bridge.taskSubmit(target, summary, names, undefined, replacement ? {...replacement,taskVersion:currentVersion()} : undefined);
      } else {
        throw Error("当前客户端无法提交这项成果。");
      }
      if (isCurrent()) {
        detail.invalidate();
        setNoteText("");
        setNotice("提交回执已确认。");
        setSection((value) => ({ ...value, plan: true, materials: false }));
      }
    }, true);
  const sourceConversation = task && "sourceConversationId" in task &&
    (personalTodo || (personalResult && task.sourceConversationId === task.conversationId))
      ? task.sourceConversationId : undefined;
  const returnToAssistant = sourceConversation && (
    <Button disabled={busy} onClick={() => void command(async () => {
      await openConversation(sourceConversation, operation.capture().isCurrent, "personal");
    })}>
      返回个人助理
    </Button>
  );
  const toggleTodo = (route: "completePersonalTodo" | "reopenPersonalTodo") => {
    if (flight.current) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    void command(async () => {
      try {
        await researchApi(route, {
          params: { id: taskId }, body: { expectedVersion: currentVersion() },
        });
      } catch (failure) {
        if (isCurrent()) {
          detail.invalidate();
          await detail.refresh();
          if (isCurrent()) await onChanged();
        }
        throw failure;
      }
      if (isCurrent()) detail.invalidate();
    }, true).then(() => {
      if (isCurrent()) onTodoStateChanged?.();
    }).catch(() => {});
  };
  if (todoTask) {
    const assistant = todoTask.todoSource === "assistant" || Boolean(todoSourceConversation);
    const due = todoTask.dueDate;
    const notes = todoTask.notes ?? (todoTask.goal !== todoTask.title ? todoTask.goal : undefined);
    const message = todoSource.data?.data;
    const excerpt = message && !message.withdrawn ? message.message.text?.trim() || "" : "";
    const canComplete = actions.includes("complete");
    const canReopen = actions.includes("reopen");
    return (
      <section className="personal-todo-detail" aria-label="个人待办">
        <header className="personal-todo-detail-bar">
          <span><ProfileOutlined aria-hidden />任务详情</span>
          {actions.includes("edit") && !todoEdit && (
            <Button icon={<EditOutlined aria-hidden />} disabled={busy} onClick={() => setTodoEdit({
              version: todoTask.version, title: todoTask.title, dueDate: due || "", notes: todoTask.notes || "",
            })}>编辑</Button>
          )}
        </header>
        <div className="personal-todo-detail-body">
          {commandError}
          {todoEdit ? (
            <form className="personal-todo-edit" onSubmit={(event) => {
              event.preventDefault();
              if (busy || !todoEdit.title.trim()) return;
              const { isCurrent } = operation.capture();
              void command(async () => {
                try {
                  await researchApi("updatePersonalTodo", {
                    params: { id: taskId },
                    body: {
                      expectedVersion: todoEdit.version,
                      title: todoEdit.title.trim(),
                      dueDate: todoEdit.dueDate || null,
                      notes: todoEdit.notes.trim(),
                    },
                  });
                } catch (failure) {
                  if (isCurrent()) {
                    detail.invalidate();
                    await detail.refresh();
                  }
                  throw failure;
                }
                if (isCurrent()) {
                  detail.invalidate();
                  setTodoEdit(undefined);
                }
              });
            }}>
              <label>标题<Input autoFocus required disabled={busy} value={todoEdit.title} maxLength={200}
                onChange={(event) => setTodoEdit({ ...todoEdit, title: event.target.value })} /></label>
              <label>截止日期<Input type="date" disabled={busy} value={todoEdit.dueDate}
                onChange={(event) => setTodoEdit({ ...todoEdit, dueDate: event.target.value })} /></label>
              <label>备注<Input.TextArea rows={5} maxLength={8000} disabled={busy} value={todoEdit.notes}
                onChange={(event) => setTodoEdit({ ...todoEdit, notes: event.target.value })} /></label>
              <div>
                <Button disabled={busy} onClick={() => { setTodoEdit(undefined); setError(""); }}>取消</Button>
                <Button type="primary" htmlType="submit" loading={busy} disabled={!todoEdit.title.trim()}>保存</Button>
              </div>
            </form>
          ) : (
            <>
              <div className="personal-todo-detail-heading">
                <span className="personal-todo-glyph"><ProfileOutlined aria-hidden /></span>
                <div>
                  <span>{assistant ? <StarOutlined aria-hidden /> : <LockOutlined aria-hidden />}
                    {assistant ? "个人助理" : "个人待办"}</span>
                  <h2>{todoTask.title}</h2>
                </div>
              </div>
              <dl className="personal-todo-facts" data-terminal={completed}>
                <div><dt><CheckCircleOutlined aria-hidden />状态</dt>
                  <dd><span data-completed={serviceStatus === "completed"}>{completed ? statusLabel : "待开始"}</span></dd></div>
                <div><dt><CalendarOutlined aria-hidden />截止日期</dt>
                  <dd>{due ? <time dateTime={due}>
                    {`${due.slice(0, 4)} 年 ${Number(due.slice(5, 7))} 月 ${Number(due.slice(8))} 日`}
                  </time> : "未设置"}</dd></div>
              </dl>
              <section className="personal-todo-note" aria-label="备注">
                <h3>备注</h3>
                {notes ? <SafeMessageMarkdown text={notes} /> : <p>暂无备注</p>}
              </section>
            </>
          )}
          <TaskExploration key={taskId} taskId={taskId} />
          <AssistantProgressScope kind="personal_task" id={taskId} />
          {executionRecords}
          {todoSourceConversation && todoSourceMessage && (
            <section className="personal-todo-source" aria-label="来源">
              <h3>来源</h3>
              <div>
                <strong><StarOutlined aria-hidden />个人助理 · 对话</strong>
                {excerpt ? <blockquote>{excerpt.length > 500 ? excerpt.slice(0, 500) + "…" : excerpt}</blockquote> :
                  <p>{message?.withdrawn ? "原消息已撤回" : todoSource.error ? "原消息暂不可用" :
                    message ? "原消息没有文字摘录" : "正在读取原消息…"}</p>}
                {returnToAssistant}
              </div>
            </section>
          )}
        </div>
        {!todoEdit && (canComplete || canReopen || canCancel) && (
          <footer className="personal-todo-detail-footer">
            {canComplete && <Button type="primary" icon={<CheckOutlined aria-hidden />} loading={busy}
              onClick={() => void toggleTodo("completePersonalTodo")}>标为完成</Button>}
            {canReopen && <Button icon={<RedoOutlined aria-hidden />} loading={busy}
              onClick={() => void toggleTodo("reopenPersonalTodo")}>重新打开</Button>}
            {cancelAction}
          </footer>
        )}
      </section>
    );
  }
  const submittedBy = memberNames?.get(latestDelivery?.submittedBy || "");
  const feedbackBy = returnedDelivery?.review
    ? memberNames?.get(returnedDelivery.review.reviewerId)
    : task && "owner" in task ? task.owner.displayName : undefined;
  const teamNextByStatus: Partial<Record<TaskStatus, string>> = {
    in_review: actions.includes("review") ? `核对${latestDelivery ? ` v${latestDelivery.revision}` : "成果"}并作出验收决定` : `等待验收${latestDelivery ? ` v${latestDelivery.revision}` : ""}${replacement ? " · 审阅开始前可补交" : ""}`,
    changes_requested: teamTask?.completionMode === "direct" ? "按调整要求处理后办结"
      : returnedDelivery?.review ? `按 v${returnedDelivery.revision} 退回意见修改：${returnedDelivery.review.comment}` : "修改后重新提交验收",
    ready: "开始任务",
    awaiting_acceptance: "等待确认承接",
    unassigned: "安排负责人",
    in_progress: teamTask?.completionMode === "direct" ? "完成后记录结果" : "准备本轮交付成果",
  };
  const unmetDependency = teamTask?.dependencies?.find(edge=>{
    const required = edge.phase === "before_start" || (edge.phase === "before_submit" && ["in_progress","changes_requested"].includes(teamTask.status));
    const availability = detail.data?.dependencyVersions?.find(item=>item.taskId===edge.taskId);
    return required && availability && (availability.currentRevision === null ? availability.latestAcceptedRevision === null : !availability.currentUsable);
  });
  const teamNextStep = teamTask && !completed && (teamTask.blocker
    ? teamTask.blocker.requestedAction || "处理当前阻塞"
    : unmetDependency?.phase === "before_submit" ? "可以准备，正式提交需等待上游成果通过验收"
    : unmetDependency ? "等待上游成果通过验收后开始" : teamNextByStatus[teamTask.status]);
  const reviewRecentProgress = reviewDelivery && !showTaskDetails
    ? detail.data?.progressEntries?.reduce<TaskProgressEntry | undefined>((latest, entry) => !latest || Date.parse(entry.createdAt) > Date.parse(latest.createdAt) ? entry : latest, undefined) : undefined;
  const teamCurrent = kind === "research" && <section className="team-task-current" aria-label="责任分工">
    <h3 className="team-task-module-title"><ApartmentOutlined aria-hidden /> 责任分工</h3>
    {teamTask && <div className="team-task-current-details">
      <ul className="team-task-current-people">
        {[["负责", teamTask.leadId], ["发起", teamTask.initiatorId],
          ...(teamTask.completionMode === "direct" ? [] : [["验收", teamTask.reviewerId]]),
          ...(teamTask.participantIds || []).filter(id => id !== teamTask.leadId).map(id => ["协作", id]),
        ].map(([role, id]) => {
          const name = id ? memberNames?.get(id) : undefined;
          return <li key={`${role}:${id}`}>
            <span className="team-task-member-avatar" aria-hidden>{name ? Array.from(name).slice(-2).join("") : <UserOutlined />}</span>
            <strong>{name || (id ? "成员姓名暂不可读" : "未指定")}</strong>
            <span className="team-task-role">{role}</span>
          </li>;
        })}
      </ul>
      <div className="team-task-current-deadline"><CalendarOutlined aria-hidden /><span>截止</span><strong>{planDate(teamTask.schedule.hardDeadline) || "未设置"}{teamTask.schedule.hardDeadline && !teamTask.schedule.hardDeadline.confirmed ? "（待确认）" : ""}</strong></div>
      {teamTask.goal && <details className="team-task-current-goal">
        <summary><strong>目标</strong><span>{teamTask.goal}</span><RightOutlined aria-hidden /></summary>
      </details>}
    </div>}
  </section>;
  const relatedTasks = teamTask && <TeamTaskDependencies key={taskId} id={taskId} task={teamTask} relations={taskRelations} names={memberNames}
    versions={detail.data?.dependencyVersions} actorId={operation.actorId} onOpen={onOpenRelatedTask} command={command} />;
  const refreshTeamTask = async () => {
    setNotice("");
    await detail.refresh();
    await onChanged();
  };
  const teamActions = teamTask && <section className="team-task-current" aria-label="当前动作">
    <h3 className="team-task-module-title">当前动作</h3>
    {reviewRecentProgress && <p className="team-task-current-next"><strong>最近进展</strong><span title={reviewRecentProgress.text}>{reviewRecentProgress.authorName} · {reviewRecentProgress.text}</span></p>}
    {teamTask.blocker && <p className="team-task-current-blocker"><strong>当前阻塞</strong> {teamTask.blocker.reason}</p>}
    {teamNextStep && <p className="team-task-current-next"><strong>下一步</strong><span title={teamNextStep}>{teamNextStep}</span></p>}
    {detail.data?.parentGoalReady && <Alert type="info" message="子任务均已完成，请核对整体目标" />}
    <div className="task-work-handoff">
      {actions.includes("complete") && <Button type="primary" loading={busy} onClick={() => {
        const { isCurrent } = operation.capture();
        modal.confirm({ title: "确认这项任务已完成？", okText: "完成任务", cancelText: "继续处理", onOk: () => {
          if (isCurrent()) return command(() => researchApi("completeTeamTask", {
            params: { id: taskId }, body: { expectedVersion: teamTask.version },
          }), true);
        } });
      }}>完成任务</Button>}
      <TeamTaskAdjustments key={operation.scope} task={teamTask} changes={detail.data?.changes || []}
        assignmentScope={detail.data?.assignments?.find(assignment => assignment.status === "accepted" && assignment.role !== "collaborator")?.commitment?.scope}
        actorId={operation.actorId} names={memberNames} busy={busy} command={command} />
      {detail.data?.canSetParent && <TeamTaskParent key={taskId} task={teamTask} actorId={operation.actorId} command={command} />}
    </div>
    {children(refreshTeamTask)}
  </section>;

  if (kind === "research" && task && "projection" in task) {
    return <section className="task-work-page" aria-label="任务摘要">{children(refreshTeamTask)}</section>;
  }

  if (teamTask && reviewDelivery && !showTaskDetails) {
    return (
      <section className="task-work-page team-task-work-page" aria-label="版本验收">
        <header className="task-work-heading">
          <div>
            {reviewContext && <p className="team-task-context">{reviewContext}</p>}
            <div className="task-work-title-row"><h2>{teamTask.title}</h2><span className="workspace-status" data-task-status={serviceStatus}>{statusLabel}</span></div>
          </div>
          <Button onClick={() => setShowTaskDetails(true)}>任务工作页</Button>
        </header>
        {commandError}
        <div className="team-task-work-grid">
          <TeamTaskVersionComparison target={target} delivery={reviewDelivery} deliveries={deliveries} memberNames={memberNames} artifacts={detail.data?.artifacts} />
          <aside className="team-task-work-corner">
            <TaskResultReview key={`${taskId}:${teamTask.version}:${reviewDelivery.id}:${reviewDelivery.version}:${reviewDelivery.revision}`}
              target={target} taskVersion={teamTask.version} delivery={reviewDelivery} criteria={teamTask.acceptanceCriteria} reviewSessionId={detail.data?.reviewSession?.id}
              onChanged={async () => { detail.invalidate(true); await detail.refresh(); await onChanged(); }} />
            {teamActions}
            <TeamTaskHandoffs deliveries={deliveries} memberNames={memberNames} />
            {teamCurrent}
            {relatedTasks}
            {executionRecords}
          </aside>
        </div>
      </section>
    );
  }
  if (kind === "personal" && task && version !== undefined && currentResult && !showTaskDetails) {
    const sources = currentResult.sources || [];
    const submittedAt = reviewDelivery?.submittedAt;
    return (
      <section className="task-work-review-page" aria-label="稿件审阅">
        <div className="task-review-document">
          <article className="task-review-manuscript">
            <header>
              <h2>{task.title}</h2>
              <div className="blue-task-review-meta">
                <span>{[submittedBy && `${submittedBy} 提交`,
                  reviewDelivery ? `第 ${reviewDelivery.revision} 版` : "当前版本"].filter(Boolean).join(" · ")}</span>
                {submittedAt && <time dateTime={submittedAt}>{taskDate(submittedAt)}</time>}
                {cancelAction}
                {returnToAssistant}
              </div>
            </header>
            {commandError}
            <SafeMessageMarkdown className="task-review-prose" text={deliveryDisplaySummary(currentResult.summary)} />
            {sources.length > 0 && (
              <div className="task-review-sources">
                <span><PaperClipOutlined aria-hidden /> 附件（{sources.length}）</span>
                <ul>
                  {sources.map((source, index) => (
                    <li key={`${source.locator}:${index}`}>
                      <TaskDeliveryDownload appearance="attachment" target={target}
                        locator={source.locator} label={source.label} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {reviewDelivery && reviewDelivery.artifactRefs.length > 0 && (
              <p className="task-review-artifacts">关联材料：{reviewDelivery.artifactRefs.join("、")}</p>
            )}
            <div className="task-review-breadcrumb">
              <button type="button" onClick={() => setShowTaskDetails(true)}>任务详情</button>
              {reviewContext && <span title={reviewContext}>/　{reviewContext}</span>}
            </div>
            {executionRecords}
          </article>
        </div>
        <TaskResultReview
          key={`${taskId}:${version}:${reviewDelivery?.id || reviewPersonalDeliveryId || reviewMessageId}:${reviewDelivery?.version || ""}`}
          target={target}
          taskVersion={version}
          messageId={reviewMessageId}
          personalDeliveryId={reviewPersonalDeliveryId}
          delivery={reviewDelivery}
          supportsComment={Boolean(
            "fileDeliverySupported" in task && task.fileDeliverySupported,
          )}
          onChanged={async () => {
            // A read started before the write cannot keep old review controls alive.
            detail.invalidate(true);
            await detail.refresh();
            await onChanged();
          }}
        />
      </section>
    );
  }
  if (kind === "personal" && task && returnedResult && canWork && !showTaskDetails) {
    const sources = returnedResult.sources || [];
    const date = returnedDelivery?.review?.at;
    const feedback = returnedDelivery?.review?.comment || personalResult?.reviewComment;
    return (
      <section className="task-work-review-page blue-task-returned" aria-label="退回修改详情">
        <div className="task-review-document">
          <article className="task-review-manuscript">
            <header>
              <div className="blue-task-returned-title"><h2>{task.title}</h2><span>退回修改</span></div>
              <div className="blue-task-review-meta">
                <span>{[submittedBy, returnedDelivery ? `第 ${returnedDelivery.revision} 版` : "上一版"].filter(Boolean).join(" · ")}</span>
                {date && <time dateTime={date}>{taskDate(date)}</time>}
                {cancelAction}
                {returnToAssistant}
              </div>
            </header>
            {commandError}
            <dl className="blue-task-feedback">
              {submittedBy && <div><dt><UserOutlined aria-hidden /> 提交人</dt><dd>{submittedBy}</dd></div>}
              <div><dt><ProfileOutlined aria-hidden /> 状态</dt><dd><span>待修改</span></dd></div>
              <div>
                <dt><CommentOutlined aria-hidden /> 审阅反馈</dt>
                <dd>{feedbackBy}{feedback && <blockquote>{feedback}</blockquote>}</dd>
              </div>
            </dl>
            {sources.length > 0 && (
              <div className="task-review-sources">
                <span><PaperClipOutlined aria-hidden /> 上一版附件</span>
                <ul>{sources.map((source, index) => (
                  <li key={`${source.locator}:${index}`}>
                    <TaskDeliveryDownload appearance="attachment" target={target} locator={source.locator} label={source.label} />
                  </li>
                ))}</ul>
              </div>
            )}
            {bridge?.taskAttachContext && <NativeWorkbenchTaskButton target={target} primary revision />}
            <div className="task-review-breadcrumb">
              <button type="button" onClick={() => setShowTaskDetails(true)}>任务详情与重新提交</button>
            </div>
            <details className="blue-task-returned-summary" open={!sources.length || undefined}>
              <summary>上一版交付说明</summary>
              <SafeMessageMarkdown text={deliveryDisplaySummary(returnedResult.summary)} />
            </details>
            {executionRecords}
          </article>
        </div>
      </section>
    );
  }
  const deliverySection = (
      <section data-module="delivery" className="task-work-delivery" aria-label="交付成果">
        {kind === "research" && <div className="task-work-module-header"><h3 className="team-task-module-title">本轮交付</h3><button className="team-task-focus-button" type="button" onClick={() => focusModule("delivery")}>{focusedModule === "delivery" ? "还原布局" : "放大"}</button></div>}
        {kind === "research" && returnedDelivery?.review && (
          <div className="team-task-feedback">
            <strong>{feedbackBy || "审阅人"} · v{returnedDelivery.revision} 退回意见</strong>
            <SafeMessageMarkdown text={returnedDelivery.review.comment} />
            {bridge?.taskAttachContext && canWork && <NativeWorkbenchTaskButton target={target} primary revision />}
          </div>
        )}
        {personalResult && (
          <div className="task-work-submitted">
            <div className="task-work-result-heading">
              <strong>
                {personalResult.changesRequested
                  ? "已退回，待修改"
                  : personalResult.accepted
                  ? "已验收结果"
                  : awaitingReview
                  ? "待验收结果"
                  : "待核对结果"}
              </strong>
              {(reviewMessageId||reviewPersonalDeliveryId) && reviewShortcut}
              {returnToAssistant}
            </div>
            <SafeMessageMarkdown
              text={deliveryDisplaySummary(personalResult.summary)}
            />
            {personalResult.reviewComment && (
              <p>审阅意见：{personalResult.reviewComment}</p>
            )}
            {(personalResult.sources || []).map((source) => (
              <TaskDeliveryDownload
                key={source.locator}
                target={target}
                locator={source.locator}
                label={source.label}
              />
            ))}
          </div>
        )}
        {deliveries.length > 0 && (
          <div className="task-work-delivery-history">
            {[
              latestDelivery,
              ...deliveries.filter((item) => item.id !== latestDelivery?.id),
            ]
              .filter((item): item is NonNullable<typeof item> => Boolean(item))
              .map((delivery, index) => (
                <details key={delivery.id} open={index === 0 && !(kind === "research" && delivery.id === returnedDelivery?.id)}>
                  <summary>
                    第 {delivery.revision} 版 ·{" "}
                    {delivery.review?.decision === "accepted"
                      ? "已验收"
                      : delivery.review?.decision === "changes_requested"
                      ? "要求修改"
                      : "等待验收"}
                  </summary>
                  {delivery.id === reviewDelivery?.id && reviewShortcut}
                  <SafeMessageMarkdown
                    text={deliveryDisplaySummary(delivery.summary)}
                  />
                  {delivery.review && (
                    <p className="research-task-feedback">
                      审阅意见：{delivery.review.comment}
                    </p>
                  )}
                  {delivery.artifactRefs.length > 0 && (
                    <p>关联材料：{delivery.artifactRefs.join("、")}</p>
                  )}
                  {delivery.sources.map((source, index) => (
                    <TaskDeliveryDownload
                      key={index}
                      target={target}
                      locator={source.locator}
                      label={source.label}
                    />
                  ))}
                </details>
              ))}
          </div>
        )}
        {task?.version && archiveCandidates.length > 0 && <TaskOutcomeArchive
          taskId={taskId} kind="research" taskVersion={task.version} candidates={archiveCandidates} />}
        {task?.version && personalSource && personalResult?.accepted && personalOwner?.kind === "human" &&
          personalOwner.memberId === operation.actorId && <TaskOutcomeArchive taskId={taskId} kind="personal"
            taskVersion={task.version} candidates={[{ id: personalSource, version: task.version, summary: personalResult.summary }]} />}
        {(actions.includes("submit") ||
          state?.binding.delivery?.status === "pending" ||
          (submitted && !hasServerDelivery)) &&
          (kind === "research" || bridge?.taskSubmit) && (
            <TaskDeliveryPanel
              key={`${operation.scope}:${location.key}`}
              target={target}
              initialNames={initialDeliveryNames}
              title={task?.title || "当前任务"}
              outputs={outputs}
              currentStatus={serviceStatus}
              supplementRevision={pendingReplacement ? pendingReplacement.revision : undefined}
              canSubmit={actions.includes("submit")}
              summary={noteText}
              onSummaryChange={setNoteText}
              filesSupported={
                Boolean(bridge?.taskStageDelivery) && (kind === "research" ||
                Boolean(
                  task && "fileDeliverySupported" in task && task.fileDeliverySupported,
                ))
              }
              disabled={
                busy ||
                !actions.includes("submit") ||
                Boolean(connectionError || state?.binding.pending) || state?.phase === "running" ||
                state?.binding.delivery?.status === "pending"
              }
              submitted={hasServerDelivery ? undefined : submitted}
              submit={submit}
              pending={state?.binding.delivery?.status === "pending" && !state.binding.delivery.versionConflict}
              revealFile={bridge && ((name) => void command(() => bridge.taskReveal(target, name)))}
              previewFile={bridge?.taskOutput && previewOutput}
              retry={() =>
                command(async () => {
                  const delivery = state?.binding.delivery;
                  if (delivery && bridge?.taskSubmit)
                    await bridge.taskSubmit(target, delivery.summary, delivery.names, undefined, delivery.replaces ? {...delivery.replaces,taskVersion:currentVersion()} : undefined);
                }, true)
              }
              stage={async (paths) => {
                if (!bridge?.taskStageDelivery) return [];
                const names = await bridge.taskStageDelivery(target, paths);
                if (names.length) await refresh();
                return names;
              }}
            />
          )}
        {actions.includes("submit") &&
          outputs.map((file) => (
            <div className="task-work-file" key={file.name}>
              <span title={file.name}>
                {deliveryFilename(file.name)} · {file.size} 字节
              </span>
              <div className="task-material-actions">
                <Button
                  disabled={busy}
                  onClick={() =>
                    void command(() => bridge!.taskReveal(target, file.name))
                  }
                >
                  在文件夹中显示
                </Button>
                {taskFilePreviewLimit(file.name) > 0 && <Button
                  disabled={busy}
                  onClick={() => previewOutput(file.name)}
                >
                  预览
                </Button>}
              </div>
            </div>
          ))}
        {preview && <section aria-label={`成果预览 ${preview.name}`}>
          <Button onClick={() => setPreview(undefined)}>关闭预览</Button>
          {preview.image ? <img alt={preview.name} src={preview.image} style={{ maxWidth: "100%" }} />
            : <pre className="task-work-preview">{preview.text}</pre>}
        </section>}
        {state?.binding.delivery?.versionConflict && (
          <Alert
            type="warning"
            message="提交时任务已被更新"
            description="先展开「安排」核对变更；确认仍按这一版成果提交后，使用最新任务版本重试。已上传文件会继续复用。"
            action={
              <Button
                disabled={busy || !actions.includes("submit")}
                onClick={() =>
                  void command(async () => {
                    const { isCurrent } = operation.capture();
                    const delivery = state.binding.delivery!;
                    await bridge!.taskRebase(target);
                    if (!isCurrent()) return;
                    await bridge!.taskSubmit(target, delivery.summary, delivery.names, undefined, delivery.replaces ? {...delivery.replaces,taskVersion:currentVersion()} : undefined);
                    if (!isCurrent()) return;
                    detail.invalidate();
                    setSection((value) => ({
                      ...value,
                      plan: true,
                      materials: false,
                    }));
                    setNotice("提交回执已确认。");
                  })
                }
              >
                已核对，重新提交此版
              </Button>
            }
          />
        )}
        {!deliveries.length &&
          !personalResult &&
          !state?.binding.delivery &&
          !actions.includes("submit") && (
            <p className="task-work-muted">暂无可查看的交付记录。</p>
          )}
      </section>
  );
  return (
    <section ref={page} className={`task-work-page${kind === "research" ? " team-task-work-page" : ""}`} aria-label="任务工作页">
      <header className="task-work-heading">
        <div>
          {kind === "research" && reviewContext && <p className="team-task-context">{reviewContext}</p>}
          <div className="task-work-title-row">
            <h2>{task?.title || "正在读取任务…"}</h2>
            {(workbenchJob || statusLabel) && (
              <span className="workspace-status" data-task-status={kind === "research" ? serviceStatus : undefined} role={workbenchJob ? "status" : undefined}>
                {kind === "personal" && workbenchJob ? legacyWorkbenchConfirm ? "等你确认工作台授权" : workbenchJobLabel(workbenchJob) : statusLabel || (workbenchJob && workbenchJobLabel(workbenchJob))}
              </span>
            )}
            {teamTask?.completionMode === "direct" && <span className="workspace-status">直接办结</span>}
            {cancelAction}
          </div>
          {latestAccepted && (
            <p className="task-work-accepted-note">
              已验收第 {latestAccepted.revision} 版
              {latestAccepted.sources.length
                ? ` · ${latestAccepted.sources
                    .map((source) => source.label)
                    .join("、")}`
                : " · 文字成果"}
            </p>
          )}
        </div>
        {!completed && Boolean(connectionError || state) && (
          <span role="status">{connectionError ? "本机进度待核对" : state?.needsApproval ? "等待工具确认" : taskRunFailureNotice(state)?.title || phases[state!.phase]}</span>
        )}
        {kind === "research" && actions.includes("submit") && bridge?.taskStageDelivery && (
          <Button type="primary" disabled={busy} onClick={() => {
            if (focusedModule !== "delivery") focusModule("delivery");
            else page.current?.scrollTo({ top: 0, behavior: "smooth" });
          }}>准备 v{(latestDelivery?.revision || 0) + 1} 交付</Button>
        )}
      </header>
      {teamTask && <AssistantProgressScope kind="task" id={taskId} />}
      {kind === "personal" && task && "sourceMessageId" in task && task.sourceMessageId &&
        <AssistantProgressScope kind="personal_project" id={taskId} />}
      {workbenchJob && (workbenchJob.authorizationRequired || legacyWorkbenchConfirm) && version !== undefined && <div className="task-work-handoff">
        <Button type="primary" disabled={busy} onClick={()=>modal.confirm({
          title:"确认工作台委托",okText:"授权执行",cancelText:"返回任务",
          content:<>
            <p>{workbenchJob.instructions}</p>
            <p>交付要求　{workbenchJob.acceptanceCriteria}</p>
            <p>执行设备　已连接的个人桌面工作台</p>
            {workbenchJob.chatSource && <p>聊天原件　{workbenchJob.chatSource.filename}</p>}
            {workbenchJob.sourceFiles?.map(source=><p key={source.id}>资料版本　{source.id} · v{source.version}</p>)}
          </>,
          onOk:()=>command(async()=>{
            if (legacyWorkbenchConfirm) await bridge!.taskConfirmLegacyAssistantJob!(taskId,version,workbenchJob.requestId);
            else await researchApi("confirmAssistantWorkbenchJob",{params:{id:taskId},body:{expectedVersion:version, requestId:workbenchJob.requestId}});
            await detail.refresh();
            await onChanged();
          },true),
        })}>预览并确认执行</Button>
      </div>}
      {task && !("projection" in task) && !("summaryOnly" in task && task.summaryOnly) && !workbenchJob?.authorizationRequired && !legacyWorkbenchConfirm && canWork && bridge?.taskOpen && (
        <div className="task-work-handoff">
          <NativeWorkbenchTaskButton target={target} label="进入工作台" />
          {!managedExecution && version !== undefined && (
            <TaskWorkbenchExecution target={target} title={task.title} goal={"goal" in task ? task.goal || "" : ""} version={version}
              pending={state?.binding.pending?.approval ? state.binding.pending : undefined}
              disabled={busy || Boolean(connectionError || (state?.binding.pending && !state.binding.pending.approval)) ||
                (state?.phase === "running" && !state.binding.pending?.approval)}
              onDispatched={async () => { await refresh(); await detail.refresh(); }} />
          )}
        </div>
      )}
      {kind === "personal" && returnedResult && canWork && (
        <div className="task-work-handoff">
          {bridge?.taskAttachContext && <NativeWorkbenchTaskButton target={target} primary revision />}
          <Button onClick={() => setShowTaskDetails(false)}>查看修改意见</Button>
        </div>
      )}
      {!completed && !awaitingReview && <TaskExecutionStatus target={target} failure={taskRunFailureNotice(state)} />}
      {!state && ((canStart && !canWork) || canClaim || canActivate) && (
        <div className="task-work-start" role="status">
          <Button
            type="primary"
            loading={busy}
            disabled={!task}
            onClick={() => void (canClaim ? claim() : start())}
          >
            {canStart ? "开始任务" : canClaim ? "确认认领" : "确认任务并开始"}
          </Button>
          <span>
            {canActivate
              ? "确认安排后，协作者可以在任务列表办理承接。"
              : teamTask?.completionMode === "direct" ? "确认开始后可记录进展，工作完成后直接办结。" : "确认开始后可记录进展，并在完成后提交验收。"}
          </span>
        </div>
      )}
      {commandError}
      {connectionError && (
        <Alert
          type="warning"
          message="暂时无法读取这项任务的本机进度"
          description={lastCheckedAt !== undefined ? `${connectionError} · 上次核对 ${new Date(lastCheckedAt).toLocaleString()}` : connectionError}
          action={
            <Button onClick={() => void command(async () => {})}>重新读取进度</Button>
          }
        />
      )}
      {notice && <Alert type="success" message={notice} />}
      <div className={kind === "research" ? "team-task-work-grid team-task-detail-order" : "task-work-legacy-layout"}>
      <div data-focused={focusedModule} className={kind === "research" ? "team-task-work-main" : "task-work-legacy-layout"}>
      {teamActions}
      {teamCurrent}
      {relatedTasks}
      {kind === "personal" && deliverySection}
      {awaitingReview && <TaskExecutionStatus target={target} />}
      {task && "goal" in task && task.goal && teamTask?.completionMode !== "direct" && (
        <TaskBrief
          team={kind === "research"}
          goal={task.goal}
          accepted={
            serviceStatus === "completed" &&
            latestDelivery?.review?.decision === "accepted"
          }
          acceptance={"acceptanceCriteria" in task ? task.acceptanceCriteria : ""}
        />
      )}
      {kind === "personal" && executionRecords}
      {kind === "research" && teamTask && <SharedPersonalTaskPlan taskId={taskId} />}
      <Section
        title="工作"
        {...focusProps("work")}
        hint={directoryHint}
        hintTitle={directory}
        open={isOpen("work")}
        onToggle={() => toggle("work")}
      >
        {!state ? (
          <div className="task-work-empty">
            <p>
              {kind === "research" && !bridge?.taskOpen
                ? "可在本页记录进展和交付。本机工作台在桌面端可用。"
                : canWork
                ? "选一个已有素材所在的工作文件夹即可开始，无需先上传到资料库。DSH 在此目录读取、修改和生成文件，使用当前 DeepChat 模型。"
                : "开始任务后，这里会出现本机工作区。"}
            </p>
            {canWork && bridge?.taskOpen && (
              <div className="task-material-actions">
                <Button
                  type="primary"
                  disabled={busy}
                  onClick={() => void openWorkspace(true)}
                >
                  选择本地工作文件夹
                </Button>
                <Button disabled={busy} onClick={() => void openWorkspace()}>
                  新建空白工作区
                </Button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="task-material-actions">
              <Button
                disabled={busy || !canWork || state.phase === "running"}
                onClick={() =>
                  void command(async () => {
                    const { isCurrent } = operation.capture();
                    const added = await bridge!.taskAddLocal(target);
                    if (added && isCurrent())
                      setNotice("素材已加入本机工作文件夹，未上传到资料服务。");
                  })
                }
              >
                添加本地素材
              </Button>
              {bridge?.taskImportPersonalLibrary && (
                <Button
                  disabled={busy || !canWork || state.phase === "running"}
                  onClick={() => setLibrarySelection({ scope: operation.scope, source: "personal" })}
                >
                  从我的资料取用
                </Button>
              )}
              <Button
                disabled={busy}
                onClick={() => void command(() => bridge!.taskReveal(target))}
              >
                打开工作文件夹
              </Button>
              <Button onClick={() => reveal("materials")}>资料与归档</Button>
            </div>
            <p className="task-work-muted">
              本地文件是主要工作材料，补充素材只复制到本机；使用模型时，读取的相关内容可能作为上下文发送。
            </p>
            <div
              className="task-work-transcript"
              ref={transcript}
              onScroll={() => {
                const e = transcript.current!;
                follow.current = e.scrollHeight - e.scrollTop - e.clientHeight < 70;
              }}
            >
              <p className="task-work-muted">最近执行记录。<Link to={nativeWorkbenchTaskPath(taskId, kind)} state={{ taskReturn }}>在工作台查看完整会话</Link></p>
              {rows.map((row) => (
                <article key={row.seq} className={`task-work-message ${row.role}`}>
                  <strong>
                    {row.role === "user"
                      ? "你"
                      : row.role === "assistant"
                      ? "本机 DSH"
                      : "工具记录"}
                  </strong>
                  <SafeMessageMarkdown text={row.text} />
                  {row.role === "assistant" && actions.includes("submit") && (
                    <Button
                      size="small"
                      onClick={() => {
                        setNoteText(row.text.trim().slice(0, 500));
                        setNotice("已将这条回复放入交付说明，可在交付区核对。");
                      }}
                    >
                      用作提交说明
                    </Button>
                  )}
                </article>
              ))}
              {canWork && state.needsApproval && (
                <Alert
                  type="warning"
                  message="工具正在等待你确认"
                  description={
                    <>
                      请到{" "}
                      <Link to={nativeWorkbenchTaskPath(taskId, kind)} state={{ taskReturn }}>工作台</Link>
                      选择“
                      {state.binding.sessionTitle || task?.title}
                      ”会话，核对操作并允许一次或拒绝，然后回到此任务继续查看。
                    </>
                  }
                />
              )}
              {state.phase === "running" && (
                <p role="status">正在执行，工具与回复记录会持续更新…</p>
              )}
              {["failed", "interrupted"].includes(state.phase) && (
                <Alert
                  type="warning"
                  message="请先核对文件与工具记录，再继续；不会自动重复执行。"
                />
              )}
            </div>
            {canWork && state.binding.pending && (
              <Alert
                type="warning"
                message="上一条请求结果待核对"
                description="回执可能丢失。先在工作台核对实际结果，确认没有执行完再按原内容重试，不会重复已完成的部分。"
                action={!state.binding.pending.approval && (
                  <Button size="small" loading={busy} onClick={() => void send()}>
                    核对并重试原请求
                  </Button>
                )}
              />
            )}
            {canWork && (
              <div className="task-work-handoff">
                {state.phase === "running" && !state.binding.executionWorkspace && (
                  <Button
                    disabled={busy}
                    onClick={() => void command(() => bridge!.taskCancel(target))}
                  >
                    停止本轮
                  </Button>
                )}
                <span className="task-work-muted">
                  {state.phase === "running"
                    ? "助手正在工作台执行。工具确认、追问和完整轨迹都在工作台完成。"
                    : "任务背景、目标、资料版本和工作目录会一起带过去，不需要再复述一遍。"}
                </span>
              </div>
            )}
            <details>
              <summary>进度与下一步</summary>
              <p className="task-work-muted">
                本机备注，不代表任务已验收。工作目录：{state.binding.directory}
              </p>
              <Input.TextArea
                aria-label="任务进度备注"
                value={note}
                maxLength={4000}
                onChange={(e) => setNote(e.target.value)}
                placeholder="已经完成什么、下一步、当前阻碍"
              />
              <Button
                disabled={busy || !canWork}
                onClick={() => void command(() => bridge!.taskNote(target, note))}
              >
                保存进度
              </Button>
            </details>
          </>
        )}
      </Section>
      <Section
        {...focusProps("materials")}
        title={kind === "research" ? "工作文档" : "资料与归档"}
        hint="取用共享资料，或归档本机产出"
        open={isOpen("materials")}
        onToggle={() => toggle("materials")}
        nodeRef={materialsRef}
      >
        {bridge?.taskSyncWorkingFiles&&workbenchService.supports(78)&&task&&
          !(("projection" in task)||("summaryOnly" in task&&task.summaryOnly))&&
          <TaskWorkingFilesSync bridge={bridge} target={target} workspace={state} disabled={busy||state?.phase==="running"}
            canShare={canWork||actions.includes("upload")} refresh={refresh} />}
        {kind === "research" && detail.data?.artifacts.map((artifact) => <TaskArtifactDownload key={artifact.id} artifact={artifact} />)}
        {(state?.binding.localMaterials ?? []).map(material => material.paper ? (
          <div className="task-work-file" key={material.localName}>
            <div>
              <strong>{material.filename}</strong>
              <p className="task-work-muted">{material.paper.path} · {material.paper.revision.slice(0, 8)} · SHA256 {material.sha256.slice(0, 12)}</p>
            </div>
            {bridge?.taskReveal && <Button size="small" onClick={() => void command(() => bridge.taskReveal(target, material.localName))}>
              在文件夹中显示
            </Button>}
          </div>
        ) : null)}
        <details className="task-work-more">
          <summary>取用共享资料（可选）</summary>
          <p>只把你选定的版本取到本机，不必先上传本地素材。</p>
          {state && bridge?.taskImportLibrary && (
            <Button
              disabled={busy || !canWork || state.phase === "running"}
              onClick={() => setLibrarySelection({ scope: operation.scope, source: "shared" })}
            >
              从课题组本机目录取用
            </Button>
          )}
          {detail.data?.artifacts.map((a) => (
            <div className="task-work-file" key={a.id}>
              <span>
                {a.filename} · v{a.version}
              </span>
              <Button
                disabled={!state || busy || !canWork || a.accessStatus === "revoked"}
                onClick={() =>
                  void importFile({
                    kind: "artifact",
                    id: a.id,
                    version: a.version,
                  })
                }
              >
                用于本任务
              </Button>
            </div>
          ))}
          <Select
            aria-label="资料集"
            placeholder="选择资料板块中的资料集"
            value={collection || undefined}
            onChange={setCollection}
            options={collections.data?.data
              .filter((c) => !c.externalSource)
              .map((c) => ({
                value: c.id,
                label: `${c.name} · ${researchScopeLabels[c.scope]}`,
              }))}
          />
          {(collections.error || library.error) && (
            <Alert type="error" message={collections.error || library.error} />
          )}
          {library.data?.data.map((f) => (
            <div className="task-work-file" key={f.id}>
              <span>
                {f.filename} · v{f.version}
              </span>
              <Button
                disabled={!state || busy || !canWork || f.status !== "available"}
                onClick={() =>
                  void importFile({
                    kind: "library",
                    id: f.id,
                    version: f.version,
                  })
                }
              >
                用于本任务
              </Button>
            </div>
          ))}
          {state !== undefined && state.binding.sources.length > 0 && (
            <details>
              <summary>已选入的资料版本</summary>
              {state.binding.sources.map((source) => (
                <p key={`${source.kind}:${source.id}:${source.version}`}>
                  {source.filename} · v{source.version} · {source.localName}
                </p>
              ))}
            </details>
          )}
        </details>
        <details className="task-work-more">
          <summary>归档到资料（可选）</summary>
          <p className="task-work-muted">
            PPT、Word、Excel 原件请先归档，再在提交说明里写明集合与文件名。
          </p>
          <TaskArchivePanel
            target={target}
            state={state}
            selected={outputs.map((file) => file.name)}
            collections={collections.data?.data || []}
            busy={busy}
            command={command}
            refreshCollections={collections.refresh}
          />
        </details>
      </Section>
      {teamTask && (teamTask.completionMode === "direct" ? (serviceStatus === "completed" && teamTask.completionNote && <p>{teamTask.completionNote}</p>) : deliverySection)}
      {teamTask && <TaskCommunicationPanel key={taskId} taskId={taskId}/>}
      {kind === "personal" && <Section
        {...focusProps("plan")}
        title="安排"
        hint="负责人、时间与承接"
        open={isOpen("plan")}
        onToggle={() => toggle("plan")}
        nodeRef={planRef}
      >
        {children(refreshTeamTask)}
      </Section>}
      <Section
        {...focusProps("knowledge")}
        title="规则与记忆"
        hint="本轮使用哪些规则、记忆和方法"
        open={isOpen("knowledge")}
        onToggle={() => toggle("knowledge")}
      >
        <TaskKnowledgePanel
          key={`${kind}:${taskId}`}
          target={target}
          state={state}
          canWork={canWork}
          busy={busy}
          command={command}
        />
      </Section>
      </div>
      {kind === "research" && (
        <aside className="team-task-work-corner">
          {executionRecords}
          {teamTask && (
            <section className="team-task-progress">
              {detail.data?.progressEntries ? <TaskProgressTimeline key={operation.scope}
                heading="记进展" showAuthor compact entries={detail.data.progressEntries} busy={busy}
                onCreate={detail.data.canRecordProgress && detail.data.progressEntries.length < 200 ? (input) => command(async () => {
                  await researchApi("createTeamTaskProgress", { params: { id: taskId }, body: input });
                  detail.invalidate();
                }, true) : undefined}
                onUpdate={(entry: TaskProgressEntry, input) => command(async () => {
                  await researchApi("updateTeamTaskProgress", { params: { id: taskId, entryId: entry.id }, body: { ...input, expectedVersion: entry.version } });
                  detail.invalidate();
                }, true)}
                onDelete={(entry: TaskProgressEntry) => command(async () => {
                  await researchApi("deleteTeamTaskProgress", { params: { id: taskId, entryId: entry.id }, body: { expectedVersion: entry.version } });
                  detail.invalidate();
                }, true)} /> : <><h3 className="team-task-module-title">记进展</h3><p className="task-work-muted">当前服务未提供进展记录。</p></>}
              {(detail.data?.progressEntries?.length || 0) >= 200 && <p className="task-work-muted">已达到 200 条进展上限。</p>}
            </section>
          )}
        </aside>
      )}
      </div>
      <LocalLibraryPicker
        key={operation.scope}
        open={Boolean(librarySource)}
        source={librarySource}
        confirmLabel="复制到工作文件夹"
        onClose={() => setLibrarySelection(undefined)}
        onPick={(rels) => {
          setLibrarySelection(undefined);
          void command(async () => {
            const { isCurrent } = operation.capture();
            if (librarySource === "personal") await bridge!.taskImportPersonalLibrary(target, rels);
            else await bridge!.taskImportLibrary(target, rels);
            if (isCurrent())
              setNotice(
                `已复制 ${rels.length} 个文件到本机工作文件夹。`,
              );
          });
        }}
      />
    </section>
  );
}
