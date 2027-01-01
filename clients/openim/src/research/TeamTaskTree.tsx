import "./team-task-tree.scss";
import "./team-task-canvas.scss";
import "./team-project.scss";
import {
  CalendarOutlined,
  DownOutlined,
  ExpandOutlined,
  FileTextOutlined,
  FolderOutlined,
  MinusOutlined,
  NodeIndexOutlined,
  PlusOutlined,
  RightOutlined,
  StarOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Alert, Button, Dropdown, Input } from "antd";
import { Link } from "react-router-dom";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ResearchWorkspaceRow,
  TeamProjectTaskReference,
  TeamTaskNodeModel,
} from "@research-agent-platform/contracts";
import OIMAvatar from "@/components/OIMAvatar";
import { useContactStore, useConversationStore, useUserStore } from "@/store";
import { researchApi } from "./api";
import { AssistantProgressScope, useProjectInsights } from "./AssistantProgressSettings";
import { ProjectAnalysisButton } from "./ProjectInsights";
import { ProjectHandoffs } from "./ProjectHandoffs";
import { ProjectGroupReferences, TeamProjectChanges } from "./TeamProjectReferences";
import { supportsResearchCollaboration } from "./service-version";
import { isFullTask } from "./research-team";
import { useResearchStore } from "./store";
import { taskDate, taskDateTime, taskDeadline } from "./TaskWeekSchedule";
import {
  defaultClosedProjects,
  filterTeamTaskForest,
  includeProjectTaskReferences,
  isProjectReferenceNode,
  layoutTeamTaskForest,
  overlayTeamTreePreview,
  splitTeamTaskRoots,
  teamNodeLabel,
  teamTaskForest,
  teamTaskSearchText,
  type TeamTaskBranch,
} from "./team-task-tree";
import { layoutProjectDependencies, projectDeliverable, projectDependencies, projectDependencyLabel, projectGraphCard, projectTaskStatus, type ProjectDependency } from "./team-project";
import {
  TeamNodeCreate,
  TeamTaskNodeEditor,
  TeamTaskPlacement,
  type TeamNodeCreation,
} from "./TeamTaskNodeEditor";
import { usePersonalOperation } from "./usePersonalOperation";
import { teamTaskLabel } from "./workspace-labels";
import { TeamTreeAssistPanel } from "./TeamTreeAssistPanel";
import { teamTreeSavedLabel, type TeamTreePreview, type TeamTreeSaveResult } from "./TeamTreePreviewCard";
import type { TeamProjectView } from "./workbench-view";

const kindIcons = {
  direction: NodeIndexOutlined,
  project: FolderOutlined,
  task: FileTextOutlined,
};

const nodeKinds = Object.entries(teamNodeLabel).map(([key, label]) => ({
  key,
  label: `新建${label}`,
}));

function projectStatusLabel(status: ReturnType<typeof projectTaskStatus>, task?: ResearchWorkspaceRow["task"]) {
  if (status === "draft") return "草稿";
  if (status === "unavailable") return "状态暂不可见";
  return teamTaskLabel(status, Boolean(task?.allowedActions.includes("claim")));
}

function allocationSchedule(task?: ResearchWorkspaceRow["task"], draft?: TeamTaskNodeModel["draft"]) {
  const schedule = task?.schedule;
  const due = schedule?.hardDeadline;
  const commitment = schedule?.committed;
  return [
    { label: "建议", date: schedule?.suggested?.value },
    { label: due?.confirmed && due.source !== "suggestion" ? "截止" : "待确认截止", date: due?.value },
    { label: commitment?.confirmed && commitment.source !== "suggestion" ? "承诺" : "待确认承诺", date: commitment?.value },
    { label: "检查点", date: schedule?.checkpoint },
    { label: "拟定截止", date: task ? undefined : draft?.deadline },
  ];
}

function useTeamAvatars(actorId: string) {
  const contacts = useResearchStore((state) => state.contacts);
  const friends = useContactStore((state) => state.friendList);
  const conversations = useConversationStore((state) => state.conversationList);
  const selfAvatar = useUserStore((state) => state.selfInfo.faceURL);
  return useMemo(() => {
    const byUser = new Map<string, string>();
    for (const { userID, faceURL } of conversations) {
      if (userID && faceURL) byUser.set(userID, faceURL);
    }
    for (const { userID, faceURL } of friends) {
      if (faceURL) byUser.set(userID, faceURL);
    }
    const avatars = new Map<string, string>();
    for (const { contact, userID } of contacts) {
      const src = byUser.get(userID);
      if (src && contact.identity.kind === "human")
        avatars.set(contact.identity.memberId, src);
    }
    if (selfAvatar) avatars.set(actorId, selfAvatar);
    return avatars;
  }, [actorId, contacts, conversations, friends, selfAvatar]);
}

function taskMetadata({
  row,
  draft,
  people,
  avatars,
  actorId,
}: {
  row?: ResearchWorkspaceRow;
  draft?: TeamTaskNodeModel["draft"];
  people: Map<string, string>;
  avatars: Map<string, string>;
  actorId: string;
}) {
  const task = row?.task;
  const full = task && isFullTask(task) ? task : undefined;
  const status = projectTaskStatus(row, draft);
  const statusLabel = projectStatusLabel(status, task);
  const invitationMember = task && !isFullTask(task) ? task.pendingInvitation ? actorId : undefined : row?.pendingInvitation?.memberId;
  const memberId = full ? row?.acceptedAssignment?.memberId || full.leadId || invitationMember : invitationMember ?? draft?.memberId;
  const ownerName = memberId ? people.get(memberId) : undefined;
  const due = draft?.deadline;
  const date = task
    ? taskDeadline(task.schedule)
    : due?.kind === "date"
      ? due.date
      : due
        ? taskDate(due.at)
        : undefined;
  const hardDeadline = task?.schedule.hardDeadline;
  const deadlineLabel = task && (!hardDeadline?.confirmed || hardDeadline.source === "suggestion")
    ? "承诺"
    : "截止";
  const ownerLabel = memberId
    ? `${!full?.leadId && !row?.acceptedAssignment ? "拟分工 · " : ""}${ownerName || "成员姓名待读取"}`
    : (task && !full) || status === "unavailable"
      ? "负责人暂不可见"
      : "未分配";
  const waitingMember = status === "awaiting_acceptance" ? invitationMember
    : status === "in_review" ? full?.reviewerId
      : status === "blocked" ? full?.blocker?.requestedMemberId
        : status === "changes_requested" ? memberId : null;
  const waitingAction = status === "awaiting_acceptance" && (invitationMember || !task?.allowedActions.includes("claim")) ? "确认分工"
    : status === "in_review" ? "验收"
      : status === "blocked" ? "处理阻碍"
        : status === "changes_requested" ? "修订" : null;
  const waiting = waitingAction ? `等待${waitingMember === actorId ? "你" : waitingMember ? people.get(waitingMember) || "相关成员" : ""}${waitingAction}`
    : invitationMember ? `等待${invitationMember === actorId ? "你" : people.get(invitationMember) || "相关成员"}确认承接` : undefined;
  const owner = (
    <span className="team-canvas-owner" title={ownerLabel}>
      <span aria-hidden="true">
        <OIMAvatar
          shape="circle"
          size={26}
          src={memberId ? avatars.get(memberId) : undefined}
          text={ownerName ? Array.from(ownerName).slice(-2).join("") : undefined}
          icon={ownerName ? undefined : <UserOutlined />}
        />
      </span>
      <span>{ownerLabel}</span>
    </span>
  );
  const deadline = date ? <time dateTime={date}>{date} {deadlineLabel}</time> : undefined;
  return {
    status: <span className="team-canvas-status" data-status={status}>{statusLabel}</span>,
    owner,
    collaborators: full?.participantIds?.filter(id => id !== memberId).map(id => people.get(id) || "成员姓名待读取"),
    deliverable: projectDeliverable(row) || draft?.deliverable,
    deadline,
    waiting,
    byline: (
      <span className="team-canvas-byline">
        {owner}
        <span className="team-canvas-due">
          <CalendarOutlined aria-hidden />
          {deadline || (status === "unavailable" ? "截止日期暂不可见" : "无截止日期")}
        </span>
      </span>
    ),
  };
}

type UnclassifiedTask = {
  id: string;
  title: string;
  node?: TeamTaskNodeModel;
  row?: ResearchWorkspaceRow;
};
type TeamTaskTreeProps = {
  labId: string;
  actorId: string;
  data?: { nodes: TeamTaskNodeModel[]; truncated: boolean; references?: { references: TeamProjectTaskReference[]; truncated: boolean } };
  rows: ResearchWorkspaceRow[];
  matchingRows: Map<string, ResearchWorkspaceRow>;
  people: Map<string, string>;
  search: string;
  parentId?: string;
  view: TeamProjectView;
  onViewChange: (view: TeamProjectView) => void;
  draftMatches: (node: TeamTaskNodeModel) => boolean;
  filterTasks: boolean;
  selectedTask?: string;
  rootCreationRequested?: TeamTaskNodeModel["kind"];
  onRootCreationHandled: () => void;
  onOpenTask: (id: string) => void;
  onRefresh: () => void;
  onClearFilters: () => void;
  renderToolbar: (quickCreate: ReactNode, previewing?: boolean) => ReactNode;
  renderBatchAssignment?: (tasks: ResearchWorkspaceRow[]) => ReactNode;
  rowsTruncated: boolean;
};

const noNodes: TeamTaskNodeModel[] = [];
const noClosedNodes: ReadonlySet<string> = new Set();

export function TeamTaskTree({
  labId,
  actorId,
  data,
  rows,
  matchingRows,
  people,
  search,
  parentId,
  view,
  onViewChange,
  draftMatches,
  filterTasks,
  selectedTask,
  rootCreationRequested,
  onRootCreationHandled,
  onOpenTask,
  onRefresh,
  onClearFilters,
  renderToolbar,
  renderBatchAssignment,
  rowsTruncated,
}: TeamTaskTreeProps) {
  const nodes = data?.nodes || noNodes;
  const projectInsights = useProjectInsights();
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const projectId = parentId && byId.get(parentId)?.kind === "project" ? parentId : undefined;
  const byTaskId = useMemo(
    () => new Map(rows.map((row) => [row.task.id, row])),
    [rows],
  );
  const placedIds = useMemo(() => new Set(nodes.map((node) => node.taskId)), [nodes]);
  const forest = useMemo(() => teamTaskForest(includeProjectTaskReferences(nodes,data?.references?.references ?? [],rows)),
    [nodes,data?.references,rows]);
  const avatars = useTeamAvatars(actorId);
  const rootCreation = useRef(onRootCreationHandled);
  rootCreation.current = onRootCreationHandled;
  const [creation, setCreation] = useState<TeamNodeCreation>();
  const [editingId, setEditingId] = useState<string>();
  const [placingId, setPlacingId] = useState<string>();
  const [showUnclassified, setShowUnclassified] = useState(false);
  const [newUnclassifiedId, setNewUnclassifiedId] = useState<string>();
  const unclassifiedId = useId();
  const [collapse, setCollapse] = useState<{ filterKey: string; ids: Set<string> }>();
  const [lastOpenedTask, setLastOpenedTask] = useState<{ parentId?: string; id: string }>();
  const highlightedTask = selectedTask ?? (lastOpenedTask?.parentId === parentId ? lastOpenedTask?.id : undefined);
  const filterKey = JSON.stringify([search, parentId, filterTasks]);
  const closed = collapse?.filterKey === filterKey ? collapse.ids
    : defaultClosedProjects(nodes,Boolean(parentId || search || filterTasks));
  const [quickTitle, setQuickTitle] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState("");
  const [assistOpen, setAssistOpen] = useState(false);
  const [assistPreview, setAssistPreview] = useState<TeamTreePreview>();
  const [assistResult, setAssistResult] = useState<TeamTreeSaveResult>();
  const overlay = useMemo(() => assistPreview && overlayTeamTreePreview(nodes, assistPreview, actorId),
    [nodes, assistPreview, actorId]);
  const quickFlight = useRef<symbol>();
  const quickAttempt = useRef<{ title: string; key: string }>();
  const quickOperation = usePersonalOperation(true, `team-quick-create:${labId}`);
  useLayoutEffect(() => {
    quickFlight.current = undefined;
    setQuickBusy(false);
    setQuickError("");
  }, [quickOperation.scope]);

  useEffect(() => {
    if (rootCreationRequested) {
      setCreation({ parentId: null, kind: rootCreationRequested });
      rootCreation.current();
    }
  }, [rootCreationRequested]);

  const { hierarchy, unclassified: rootTasks } = splitTeamTaskRoots(overlay
    ? teamTaskForest(overlay.nodes)
    : filterTeamTaskForest(forest, { rows: matchingRows, search, parentId, draftMatches, filterTasks }));
  const unclassified: UnclassifiedTask[] = rootTasks.map((node) => ({
    id: node.id,
    title: node.title,
    node,
    row: node.taskId ? byTaskId.get(node.taskId) : undefined,
  }));
  if (data && !data.truncated && (!parentId || overlay)) {
    for (const row of rows) {
      if (!placedIds.has(row.task.id) && (overlay || (matchingRows.has(row.task.id) &&
          (!search || teamTaskSearchText(row).includes(search))))) {
        unclassified.push({ id: row.task.id, title: row.task.title, row });
      }
    }
  }
  const newTaskIndex = unclassified.findIndex(({ id }) => id === newUnclassifiedId);
  if (newTaskIndex > 0) unclassified.unshift(...unclassified.splice(newTaskIndex, 1));

  const taskDetails = (row?: ResearchWorkspaceRow, draft?: TeamTaskNodeModel["draft"]) =>
    taskMetadata({ row, draft, people, avatars, actorId });
  const visibleIds = new Set<string>();
  const statusCounts = new Map<string, number>();
  let completed = 0, total = 0;
  const countTask = (row?: ResearchWorkspaceRow, node?: TeamTaskNodeModel) => {
    const taskId = row?.task.id ?? node?.taskId;
    if (taskId && visibleIds.has(taskId)) return;
    if (taskId) visibleIds.add(taskId);
    const status = projectTaskStatus(row, node?.draft);
    const label = projectStatusLabel(status, row?.task);
    statusCounts.set(label, (statusCounts.get(label) ?? 0) + 1);
    if (status === "completed") completed++;
    if (status !== "draft" && status !== "unavailable" && status !== "cancelled") total++;
  };
  const countBranches = (branches: TeamTaskBranch[]) => {
    for (const { node, children } of branches) {
      if (node.kind === "task") countTask(node.taskId ? byTaskId.get(node.taskId) : undefined, node);
      countBranches(children);
    }
  };
  if (!overlay) {
    countBranches(hierarchy);
    for (const { row, node } of unclassified) countTask(row, node);
  }
  const dependencies = projectDependencies(rows, visibleIds);
  const currentView = overlay ? "tree" : view;

  const editing = editingId ? byId.get(editingId) : undefined;
  const placing = placingId ? byTaskId.get(placingId) : undefined;
  const onChanged = (node: TeamTaskNodeModel) => {
    if (node.parentId && closed.has(node.parentId)) {
      const ids = new Set(closed);
      ids.delete(node.parentId);
      setCollapse({ filterKey, ids });
    } else if (!node.parentId && node.kind === "task") {
      setShowUnclassified(true);
    }
    onRefresh();
  };
  const onCreated = (node: TeamTaskNodeModel) => {
    if (node.kind === "task" && !node.parentId) {
      setNewUnclassifiedId(node.id);
      onClearFilters();
    }
    onChanged(node);
  };
  const openTask = (id: string) => {
    setLastOpenedTask({ parentId, id });
    onOpenTask(id);
  };
  const openNode = (node: TeamTaskNodeModel) => {
    if (node.taskId) openTask(node.taskId);
    else setEditingId(node.id);
  };
  const toggleNode = (id: string) => {
    const ids = new Set(closed);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    setCollapse({ filterKey, ids });
  };
  const quickCreate = async () => {
    const title = quickTitle.trim();
    const { isCurrent } = quickOperation.capture();
    if (!title || overlay || quickFlight.current || !isCurrent()) return;
    if (quickAttempt.current?.title !== title)
      quickAttempt.current = { title, key: crypto.randomUUID() };
    const ticket = Symbol();
    quickFlight.current = ticket;
    setQuickBusy(true);
    setQuickError("");
    try {
      const { data: created } = await researchApi("createTeamTaskNode", {
        params: { id: labId },
        body: { kind: "task", title, parentId: null },
        idempotencyKey: quickAttempt.current.key,
      });
      if (!isCurrent()) return;
      setQuickTitle("");
      quickAttempt.current = undefined;
      onCreated(created);
    } catch (error) {
      if (isCurrent()) setQuickError(error instanceof Error ? error.message : "创建任务失败，请重试。");
    } finally {
      if (quickFlight.current === ticket) {
        quickFlight.current = undefined;
        if (isCurrent()) setQuickBusy(false);
      }
    }
  };

  const quickInput = (<>
    <form className="team-canvas-quick" onSubmit={(event) => {
      event.preventDefault();
      void quickCreate();
    }}>
      <Input
        aria-label="快速新建任务（仅标题）"
        placeholder="输入任务标题"
        value={quickTitle}
        prefix={<PlusOutlined aria-hidden />}
        suffix={quickTitle.trim() ? (
          <Button size="small" type="text" htmlType="submit" loading={quickBusy}>创建 ↵</Button>
        ) : null}
        onChange={(event) => setQuickTitle(event.target.value)}
        maxLength={200}
        disabled={!data || !!overlay}
        readOnly={quickBusy}
      />
    </form>
    <Button icon={<StarOutlined />} aria-expanded={assistOpen} disabled={!data || assistOpen}
      onClick={() => { setAssistResult(undefined); setAssistOpen(true); }}>让助理整理</Button>
  </>);
  const renderUnclassified = ({ id, title, node, row }: UnclassifiedTask) => {
    const meta = taskDetails(row, node?.draft);
    const marker = overlay?.markers.get(id);
    if (overlay) return <div className="team-canvas-task-row" key={id} data-preview={marker}>
      <div className="team-canvas-task-row-main">
        <span className="team-canvas-row-title"><FileTextOutlined aria-hidden /><strong>{title}</strong></span>
        {marker && <span className="team-canvas-preview-marker">{marker === "new" ? "＋ 新增" : "已有"}</span>}
        {marker === "new" ? <span className="team-tree-preview-note">待保存 · 未分工</span> : meta.status}
      </div>
    </div>;
    const canPlace = !node && row && isFullTask(row.task) && row.task.initiatorId === actorId;
    const canMove = node?.taskId && node.canEdit;
    return (
      <div className="team-canvas-task-row" key={id} aria-current={Boolean(row && row.task.id === highlightedTask) || undefined}>
        <button
          type="button"
          className="team-canvas-task-row-main"
          title={node && !node.taskId ? "打开任务草稿" : "打开任务工作页"}
          onClick={() => {
            if (node) openNode(node);
            else if (row) openTask(row.task.id);
          }}
        >
          <span className="team-canvas-row-title" title={title}>
            <FileTextOutlined aria-hidden /><strong>{title}</strong>
          </span>
          {meta.status}{meta.byline}
        </button>
        {(canPlace || canMove) && (
          <button
            type="button"
            className="team-canvas-icon"
            title="归类任务"
            aria-label={`归类 ${title}`}
            onClick={() => node ? setEditingId(node.id) : row && setPlacingId(row.task.id)}
          >
            <NodeIndexOutlined aria-hidden />
          </button>
        )}
      </div>
    );
  };
  const renderAllocation = (branches: TeamTaskBranch[], depth = 0): ReactNode => branches.map(({ node, children }) => {
    const task = node.kind === "task";
    const Icon = kindIcons[node.kind];
    const open = !closed.has(node.id);
    const row=node.taskId?byTaskId.get(node.taskId):undefined;
    const meta = task ? taskDetails(row, node.draft) : undefined;
    const schedule = task ? allocationSchedule(row?.task, node.draft) : [];
    const estimatedHours = row?.task.schedule?.estimatedHumanHours;
    const parentTask = row && isFullTask(row.task) && row.task.parentTaskId
      ? byTaskId.get(row.task.parentTaskId)?.task : undefined;
    const links = node.taskId ? dependencies.byTask.get(node.taskId) : undefined;
    return (
      <Fragment key={node.id}>
        <tr data-kind={node.kind} aria-current={Boolean(node.taskId && node.taskId === highlightedTask) || undefined}>
          <th scope="row">
            <div className="team-project-task" style={{ paddingInlineStart: 12 + Math.min(depth, 12) * 18 }}>
              {children.length > 0 && (
                <button type="button" className="team-canvas-icon" aria-expanded={open}
                  aria-label={`${open ? "收起" : "展开"} ${node.title}`} onClick={() => toggleNode(node.id)}>
                  {open ? <DownOutlined aria-hidden /> : <RightOutlined aria-hidden />}
                </button>
              )}
              <Icon aria-hidden />
              <button type="button" className="team-project-title" onClick={() => openNode(node)}>{node.title}</button>
              {isProjectReferenceNode(node) && <span className="team-project-kind">引用</span>}
              {parentTask && <Button type="link" onClick={()=>openTask(parentTask.id)}>父任务 · {parentTask.title}</Button>}
              {!task && <span className="team-project-kind">{teamNodeLabel[node.kind]}</span>}
            </div>
          </th>
          <td>{meta?.owner}{Boolean(meta?.collaborators?.length) && <div className="team-project-waiting">协作 {meta?.collaborators?.join("、")}</div>}</td>
          <td>
            {schedule.map(({ label, date }) => date && (
              <div key={label}>{label} <time dateTime={date.kind === "date" ? date.date : date.at}>
                {date.kind === "date" ? date.date : taskDateTime(date.at)}
              </time></div>
            ))}
            {estimatedHours != null && <div>预计 {estimatedHours} 人时</div>}
          </td>
          <td>{meta?.deliverable}</td>
          <td>{meta?.status}{row?.parentGoalReady ? <div className="team-project-waiting">待核对整体目标</div> :
            meta?.waiting && <div className="team-project-waiting">{meta.waiting}</div>}</td>
          <td>{links && (
            <details className="team-project-relations">
              <summary>上游 {links.upstream.length} · 下游 {links.downstream.length}</summary>
              {links.upstream.map(({ from, condition }) => (
                <div key={`up:${from.id}:${condition.kind}`}>上游 <button type="button" className="team-project-title"
                  onClick={() => openTask(from.id)}>{from.title}</button>{projectDeliverable(byTaskId.get(from.id)) && ` · ${projectDeliverable(byTaskId.get(from.id))}`} · {projectDependencyLabel(condition)}</div>
              ))}
              {links.downstream.map(({ to, condition }) => (
                <div key={`down:${to.id}:${condition.kind}`}>下游 <button type="button" className="team-project-title"
                  onClick={() => openTask(to.id)}>{to.title}</button>{projectDeliverable(byTaskId.get(to.id)) && ` · ${projectDeliverable(byTaskId.get(to.id))}`} · {projectDependencyLabel(condition)}</div>
              ))}
            </details>
          )}</td>
          <td>
            {!task && (
              <Dropdown trigger={["click"]} menu={{
                items: nodeKinds,
                onClick: ({ key }) => setCreation({ kind: key as TeamTaskNodeModel["kind"], parentId: node.id }),
              }}>
                <button type="button" className="team-canvas-icon" aria-label={`在 ${node.title} 下新建`} title="新建下级">
                  <PlusOutlined aria-hidden />
                </button>
              </Dropdown>
            )}
            {task && node.taskId && node.canEdit && (
              <button type="button" className="team-canvas-icon" aria-label={`移动 ${node.title}`}
                title="移动任务" onClick={() => setEditingId(node.id)}><NodeIndexOutlined aria-hidden /></button>
            )}
          </td>
        </tr>
        {open && renderAllocation(children, depth + 1)}
      </Fragment>
    );
  });
  const filtered = Boolean(parentId || search || filterTasks);
  const displayUnclassified = showUnclassified || Boolean(overlay && rootTasks.some(node => overlay.markers.has(node.id)));
  const showEmpty = data && !hierarchy.length && !unclassified.length && !data.truncated && !rowsTruncated;

  return (
    <>
      {renderToolbar(quickInput, !!overlay)}
      {assistOpen && <TeamTreeAssistPanel labId={labId}
        preview={assistPreview} onPreview={setAssistPreview}
        onClose={() => { setAssistPreview(undefined); setAssistOpen(false); }}
        onSaved={result => {
          setAssistPreview(undefined);
          setAssistOpen(false);
          setAssistResult(result);
          setCollapse(undefined);
          onClearFilters();
          onRefresh();
        }} />}
      {assistResult && <Alert type="success" showIcon closable message={teamTreeSavedLabel(assistResult)}
        onClose={() => setAssistResult(undefined)} />}
      {quickError && <Alert type="error" message={quickError} />}
      {data?.truncated && <Alert type="warning" message="当前只显示已读取的任务树节点。" />}
      {data?.references?.truncated && <Alert type="warning" message="当前只显示已读取的项目引用。" />}
      {data && !overlay && (
        <div className="team-project-view">
          <div className="team-project-tabs" role="group" aria-label="项目视图">
            <Button aria-pressed={currentView === "tree"} onClick={() => onViewChange("tree")}>归属树</Button>
            <Button aria-pressed={currentView === "allocation"} onClick={() => onViewChange("allocation")}>分工表</Button>
            <Button aria-pressed={currentView === "dependencies"}
              onClick={() => onViewChange("dependencies")}>依赖图</Button>
            {supportsResearchCollaboration() &&
              <TeamProjectChanges key={projectId ?? ""} labId={labId} projectId={projectId} onOpenTask={openTask} />}
            {(projectInsights || (supportsResearchCollaboration() && projectId)) && <details className="team-project-more">
              <summary>更多</summary>
              <div className="team-project-more-actions">
                {supportsResearchCollaboration() && projectId && <>
                  <ProjectGroupReferences key={`group:${projectId}`} labId={labId} projectId={projectId} />
                  <ProjectHandoffs key={`handoff:${projectId}`} labId={labId} projectId={projectId} actorId={actorId}
                    members={Array.from(people, ([id,displayName]) => ({ id,displayName }))} onOpenTask={openTask} onChanged={onRefresh} />
                </>}
                {projectInsights && projectId && <>
                  <ProjectAnalysisButton key={`analysis:${projectId}`} labId={labId} projectId={projectId} onOpenTask={openTask} />
                  <AssistantProgressScope kind="project" id={projectId} />
                </>}
                {projectInsights && <Link to="/contact?view=research-group">课题组通讯录</Link>}
              </div>
            </details>}
          </div>
          {statusCounts.size > 0 && <details className="team-project-progress" aria-label="读到的任务状态">
            <summary>任务状态</summary>
            {total > 0 && <span className="team-project-completed">已完成 {completed} 项，共 {total} 项正式任务</span>}
            {Array.from(statusCounts, ([label, count]) => label !== "已完成" && <span key={label}>{label} {count}</span>)}
          </details>}
        </div>
      )}
      {currentView !== "dependencies" && data && (!parentId || overlay) && unclassified.length > 0 && (
        <section className="team-canvas-unclassified" aria-label="未归类任务">
          <div className="team-canvas-unclassified-head">
            <button
              type="button"
              className="team-canvas-unclassified-label"
              aria-expanded={displayUnclassified}
              aria-controls={displayUnclassified ? unclassifiedId : undefined}
              disabled={!!overlay}
              onClick={() => setShowUnclassified(!showUnclassified)}
            >
              未归类 <span>{unclassified.length}</span>
            </button>
            {!displayUnclassified && renderUnclassified(unclassified[0])}
            <button
              type="button"
              className="team-canvas-icon team-canvas-unclassified-toggle"
              aria-label={displayUnclassified ? "收起未归类任务" : "展开未归类任务"}
              aria-expanded={displayUnclassified}
              aria-controls={displayUnclassified ? unclassifiedId : undefined}
              disabled={!!overlay}
              onClick={() => setShowUnclassified(!showUnclassified)}
            >
              {displayUnclassified ? <DownOutlined aria-hidden /> : <RightOutlined aria-hidden />}
            </button>
          </div>
          {displayUnclassified && (
            <div className="team-canvas-unclassified-list" id={unclassifiedId}>
              {unclassified.map(renderUnclassified)}
            </div>
          )}
        </section>
      )}
      {currentView === "allocation" && data && renderBatchAssignment && <div className="team-project-allocation-actions">
        {renderBatchAssignment(rows.filter(row => visibleIds.has(row.task.id)))}
      </div>}
      {currentView === "allocation" && hierarchy.length > 0 && (
        <div className="team-project-table-wrap" tabIndex={0} role="region" aria-label="项目分工表，可滚动">
          <table className="team-project-table" aria-label="项目分工表">
            <thead><tr><th scope="col">方向、项目与任务</th><th scope="col">主要责任人与协作</th><th scope="col">时间</th><th scope="col">预期交付</th>
              <th scope="col">状态与等待事项</th><th scope="col">任务依赖</th><th scope="col"><span className="team-project-sr-only">操作</span></th></tr></thead>
            <tbody>{renderAllocation(hierarchy)}</tbody>
          </table>
        </div>
      )}
      {currentView === "dependencies" && data && <>
        {!dependencies.edges.length && <p className="workspace-task-list-note">当前选择没有可查看的依赖关系。</p>}
        {visibleIds.size > 0 && <ProjectDependencyGraph edges={dependencies.edges} tasks={rows.flatMap(({ task }) => visibleIds.has(task.id) ? [task] : [])}
          visibleIds={visibleIds} selectedTask={highlightedTask}
          details={task => taskDetails(byTaskId.get(task.id))} onOpenTask={openTask} />}
      </>}
      {currentView === "tree" && hierarchy.length > 0 && (
        <TreeCanvas
          layout={layoutTeamTaskForest(hierarchy, overlay ? noClosedNodes : closed)}
          previewMarkers={overlay?.markers}
          renderNode={({ node, left, top, width, height, root, hasChildren }) => {
            const task = node.kind === "task";
            const Icon = kindIcons[node.kind];
            const meta = task ? taskDetails(node.taskId ? byTaskId.get(node.taskId) : undefined, node.draft) : undefined;
            const open = !closed.has(node.id);
            const marker = overlay?.markers.get(node.id);
            return (
              <article
                key={node.id}
                className="team-canvas-node"
                data-kind={root ? "root" : node.kind}
                data-preview={marker}
                aria-current={Boolean(node.taskId && node.taskId === highlightedTask) || undefined}
                style={{ left, top, width, height }}
              >
                <Icon className="team-canvas-node-icon" aria-hidden />
                {!root && <span className="team-canvas-kind">{teamNodeLabel[node.kind]}</span>}
                {isProjectReferenceNode(node) && <span className="team-project-kind">引用</span>}
                {overlay ? <strong className="team-canvas-node-title" title={node.title}>{node.title}</strong> :
                  <button type="button" className="team-canvas-node-title"
                    title={node.taskId ? `打开任务工作页：${node.title}` : node.title} onClick={() => openNode(node)}>{node.title}</button>}
                <div className="team-canvas-tools">
                  {marker && <span className="team-canvas-preview-marker">{marker === "new" ? "＋ 新增" : "已有"}</span>}
                  {marker !== "new" && meta?.status}
                  {!overlay && hasChildren && (
                    <button
                      type="button"
                      className="team-canvas-icon"
                      aria-expanded={open}
                      aria-label={`${open ? "收起" : "展开"} ${node.title}`}
                      onClick={() => toggleNode(node.id)}
                    >
                      {open ? <DownOutlined aria-hidden /> : <RightOutlined aria-hidden />}
                    </button>
                  )}
                  {!overlay && !task && (
                    <Dropdown trigger={["click"]} menu={{
                      items: nodeKinds,
                      onClick: ({ key }) => setCreation({ kind: key as TeamTaskNodeModel["kind"], parentId: node.id }),
                    }}>
                      <button type="button" className="team-canvas-icon" aria-label={`在 ${node.title} 下新建`} title="新建下级">
                        <PlusOutlined aria-hidden />
                      </button>
                    </Dropdown>
                  )}
                  {!overlay && task && node.taskId && node.canEdit && (
                    <button
                      type="button"
                      className="team-canvas-icon"
                      aria-label={`移动 ${node.title}`}
                      title="移动任务"
                      onClick={() => setEditingId(node.id)}
                    >
                      <NodeIndexOutlined aria-hidden />
                    </button>
                  )}
                </div>
                {marker === "new" && task ? <span className="team-canvas-byline team-tree-preview-note">待保存 · 未分工</span> : meta?.byline}
              </article>
            );
          }}
        />
      )}
      {showEmpty && (
        <div className="team-canvas-empty">
          <NodeIndexOutlined aria-hidden />
          <h2>{filtered ? "没有符合当前筛选的节点" : "还没有任务树节点"}</h2>
          {!filtered && (
            <Button type="primary" icon={<PlusOutlined aria-hidden />}
              onClick={() => setCreation({ parentId: null, kind: "direction" })}>
              新建方向
            </Button>
          )}
        </div>
      )}
      {creation && (
        <TeamNodeCreate labId={labId} nodes={nodes} creation={creation}
          onClose={() => setCreation(undefined)} onChanged={onCreated} />
      )}
      {editing && (
        <TeamTaskNodeEditor key={editing.id} labId={labId} actorId={actorId}
          node={editing} nodes={nodes} people={people} onClose={() => setEditingId(undefined)}
          onChanged={onChanged} onRefresh={onRefresh} onActivate={openTask} />
      )}
      {placing && (
        <TeamTaskPlacement key={placing.task.id} labId={labId} nodes={nodes}
          row={placing} onClose={() => setPlacingId(undefined)} onChanged={onChanged} />
      )}
    </>
  );
}

function ProjectDependencyGraph({ edges, tasks, visibleIds, selectedTask, details, onOpenTask }: {
  edges: ProjectDependency[];
  tasks: ResearchWorkspaceRow["task"][];
  visibleIds: ReadonlySet<string>;
  selectedTask?: string;
  details: (task: ResearchWorkspaceRow["task"]) => ReturnType<typeof taskMetadata>;
  onOpenTask: (id: string) => void;
}) {
  const arrow = useId();
  const { nodes, width, height } = layoutProjectDependencies(edges, tasks);
  const positions = new Map(nodes.map(node => [node.task.id, node]));
  return (
    <section className="team-project-graph" aria-label="任务依赖图">
      <div className="team-project-graph-scroll" tabIndex={0} role="region" aria-label="依赖图画布，可滚动">
        <div className="team-project-graph-plane" style={{ width, height }}>
          <svg width={width} height={height} aria-hidden="true">
            <defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" />
            </marker></defs>
            {edges.map(({ from, to, condition }) => {
              const source = positions.get(from.id)!, target = positions.get(to.id)!;
              const startX = source.x + projectGraphCard.width;
              const startY = source.y + projectGraphCard.height / 2;
              const endX = target.x - 3, endY = target.y + projectGraphCard.height / 2;
              const midpoint = (startX + endX) / 2;
              return <path key={JSON.stringify([from.id, to.id, condition.kind])} className="team-project-edge"
                d={`M ${startX} ${startY} C ${midpoint} ${startY}, ${midpoint} ${endY}, ${endX} ${endY}`}
                markerEnd={`url(#${arrow})`} />;
            })}
          </svg>
          {nodes.map(({ task, x, y }) => {
            const meta = details(task);
            return (
              <button key={task.id} type="button" className="team-project-graph-card" aria-current={selectedTask === task.id || undefined}
                style={{ left: x, top: y, ...projectGraphCard }} title={task.title} onClick={() => onOpenTask(task.id)}>
                <strong>{task.title}</strong>
                <span>{meta.status}{!visibleIds.has(task.id) && <span className="team-project-kind">关联任务</span>}</span>
                {meta.owner}
                {meta.waiting && <span className="team-project-waiting" title={meta.waiting}>{meta.waiting}</span>}
              </button>
            );
          })}
        </div>
      </div>
      {edges.length > 0 && <details className="team-project-graph-edges">
        <summary>查看依赖关系（{edges.length} 条）</summary>
        <ul>{edges.map(({ from, to, condition }) => (
          <li key={JSON.stringify([from.id, to.id, condition.kind])}>
            <button type="button" className="team-project-title" onClick={() => onOpenTask(from.id)}>{from.title}</button>
            <span> → </span>
            <button type="button" className="team-project-title" onClick={() => onOpenTask(to.id)}>{to.title}</button>
            <span> · {projectDependencyLabel(condition)}</span>
          </li>
        ))}</ul>
      </details>}
    </section>
  );
}

type CanvasLayout = ReturnType<typeof layoutTeamTaskForest>;

function TreeCanvas({
  layout,
  renderNode,
  previewMarkers,
}: {
  layout: CanvasLayout;
  renderNode: (node: CanvasLayout["nodes"][number]) => ReactNode;
  previewMarkers?: ReadonlyMap<string, "new" | "existing">;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number>();
  const pendingCenter = useRef<{ x: number; y: number }>();
  const fit = size.width && size.height
    ? Math.min(size.width / layout.width, size.height / layout.height, 1.2)
    : 1;
  const zoomLevel = zoom ?? Math.max(100, Math.ceil(7 / fit) * 10);
  const zoomStep = Math.max(10, Math.round(zoomLevel / 100) * 10);
  const maxZoom = Math.max(160, Math.ceil(16 / fit) * 10);
  const scale = fit * zoomLevel / 100;
  const scaledWidth = layout.width * scale;
  const scaledHeight = layout.height * scale;
  const offsetX = Math.max(0, (size.width - scaledWidth) / 2);

  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    function measure() {
      if (area?.clientWidth && area.clientHeight)
        setSize({ width: area.clientWidth, height: area.clientHeight });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const center = pendingCenter.current;
    const area = viewport.current;
    if (!area) return;
    if (!center) {
      if (zoom === undefined) area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2;
      return;
    }
    pendingCenter.current = undefined;
    area.scrollLeft = center.x * scale + offsetX - area.clientWidth / 2;
    area.scrollTop = center.y * scale - area.clientHeight / 2;
  }, [offsetX, scale, scaledWidth, zoom]);

  const changeZoom = (next: number) => {
    const area = viewport.current;
    if (!area) return;
    pendingCenter.current = {
      x: (area.scrollLeft + area.clientWidth / 2 - offsetX) / scale,
      y: (area.scrollTop + area.clientHeight / 2) / scale,
    };
    setZoom(next);
  };

  return (
    <div className="team-canvas">
      <div className="team-canvas-viewport" ref={viewport} tabIndex={0} role="region" aria-label="任务树画布，可滚动">
        <div className="team-canvas-spacer" style={{ width: scaledWidth, height: scaledHeight }}>
          <div className="team-canvas-plane" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
            <svg className="team-canvas-connectors" width={layout.width} height={layout.height} aria-hidden="true">
              {layout.links.map(({ from, to }) => {
                const x = from.left + from.width / 2;
                const startY = from.top + from.height;
                const endY = to[0].top;
                const middle = startY + (endY - startY) * 0.57;
                return (
                  <g key={from.node.id}>
                    <path d={`M ${x} ${startY} V ${middle}`} />
                    {to.map((child) => (
                      <path key={child.node.id} data-preview={previewMarkers?.get(child.node.id)} d={`M ${x} ${middle} H ${child.left + child.width / 2} V ${endY}`} />
                    ))}
                  </g>
                );
              })}
            </svg>
            {layout.nodes.map(renderNode)}
          </div>
        </div>
      </div>
      <div className="team-canvas-zoom" aria-label="任务树缩放">
        <button type="button" className="team-canvas-icon" title="适应画布" aria-label="适应画布"
          onClick={() => changeZoom(100)}><ExpandOutlined aria-hidden /></button>
        <button type="button" className="team-canvas-icon" aria-label="缩小任务树" disabled={zoomLevel <= 50}
          onClick={() => changeZoom(Math.max(50, zoomLevel - zoomStep))}><MinusOutlined aria-hidden /></button>
        <output aria-live="polite">{zoomLevel}%</output>
        <button type="button" className="team-canvas-icon" aria-label="放大任务树" disabled={zoomLevel >= maxZoom}
          onClick={() => changeZoom(Math.min(maxZoom, zoomLevel + zoomStep))}><PlusOutlined aria-hidden /></button>
      </div>
    </div>
  );
}
