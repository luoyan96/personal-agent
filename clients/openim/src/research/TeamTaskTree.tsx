import "./team-task-tree.scss";
import "./team-task-canvas.scss";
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
import {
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
  TeamTaskNodeModel,
} from "@research-agent-platform/contracts";
import OIMAvatar from "@/components/OIMAvatar";
import { useContactStore, useConversationStore, useUserStore } from "@/store";
import { researchApi } from "./api";
import { isFullTask, teamTaskStatus } from "./research-team";
import { useResearchStore } from "./store";
import { taskDate, taskDeadline } from "./TaskWeekSchedule";
import {
  filterTeamTaskForest,
  layoutTeamTaskForest,
  overlayTeamTreePreview,
  splitTeamTaskRoots,
  teamNodeLabel,
  teamTaskForest,
  teamTaskSearchText,
} from "./team-task-tree";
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

const kindIcons = {
  direction: NodeIndexOutlined,
  project: FolderOutlined,
  task: FileTextOutlined,
};

const nodeKinds = Object.entries(teamNodeLabel).map(([key, label]) => ({
  key,
  label: `新建${label}`,
}));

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
}: {
  row?: ResearchWorkspaceRow;
  draft?: TeamTaskNodeModel["draft"];
  people: Map<string, string>;
  avatars: Map<string, string>;
}) {
  const task = row?.task;
  const status = task ? teamTaskStatus(task) : draft ? "draft" : "unavailable";
  const statusLabel = task
    ? teamTaskLabel(teamTaskStatus(task), task.allowedActions.includes("claim"))
    : draft ? "草稿" : "状态待读取";
  const memberId =
    row?.acceptedAssignment?.memberId ||
    row?.pendingInvitation?.memberId ||
    (task && isFullTask(task) ? task.leadId : draft?.memberId);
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
    ? ownerName || "成员姓名待读取"
    : (task && !isFullTask(task)) || status === "unavailable"
      ? "负责人暂不可见"
      : "未分配";
  return {
    status: <span className="team-canvas-status" data-status={status}>{statusLabel}</span>,
    byline: (
      <span className="team-canvas-byline">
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
        <span className="team-canvas-due">
          <CalendarOutlined aria-hidden />
          {date ? (
            <time dateTime={date}>
              {date} {deadlineLabel}
            </time>
          ) : status === "unavailable" ? "截止日期待读取" : "无截止日期"}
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
  data?: { nodes: TeamTaskNodeModel[]; truncated: boolean };
  rows: ResearchWorkspaceRow[];
  matchingRows: Map<string, ResearchWorkspaceRow>;
  people: Map<string, string>;
  search: string;
  parentId?: string;
  draftMatches: (node: TeamTaskNodeModel) => boolean;
  filterTasks: boolean;
  selectedTask?: string;
  rootCreationRequested?: TeamTaskNodeModel["kind"];
  onRootCreationHandled: () => void;
  onOpenTask: (id: string, detail: true) => void;
  onRefresh: () => void;
  onClearFilters: () => void;
  renderToolbar: (quickCreate: ReactNode, previewing?: boolean) => ReactNode;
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
  draftMatches,
  filterTasks,
  selectedTask,
  rootCreationRequested,
  onRootCreationHandled,
  onOpenTask,
  onRefresh,
  onClearFilters,
  renderToolbar,
  rowsTruncated,
}: TeamTaskTreeProps) {
  const nodes = data?.nodes || noNodes;
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const byTaskId = useMemo(
    () => new Map(rows.map((row) => [row.task.id, row])),
    [rows],
  );
  const placedIds = useMemo(() => new Set(nodes.map((node) => node.taskId)), [nodes]);
  const forest = useMemo(() => teamTaskForest(nodes), [nodes]);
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
  const filterKey = JSON.stringify([search, parentId, filterTasks]);
  const closed = collapse?.filterKey === filterKey ? collapse.ids : noClosedNodes;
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
  const openNode = (node: TeamTaskNodeModel) => {
    if (node.taskId) onOpenTask(node.taskId, true);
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
        placeholder="快速新建任务（仅标题）"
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
    const meta = taskMetadata({ row, draft: node?.draft, people, avatars });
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
      <div className="team-canvas-task-row" key={id} aria-current={Boolean(row && row.task.id === selectedTask) || undefined}>
        <button
          type="button"
          className="team-canvas-task-row-main"
          title={node && !node.taskId ? "打开任务草稿" : "打开任务工作页"}
          onClick={() => {
            if (node) openNode(node);
            else if (row) onOpenTask(row.task.id, true);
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
      {data && (!parentId || overlay) && (!data.truncated && !rowsTruncated || unclassified.length > 0) && (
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
            {!displayUnclassified && unclassified.length > 0 && renderUnclassified(unclassified[0])}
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
              {unclassified.length ? unclassified.map(renderUnclassified) : <p>暂无未归类任务</p>}
            </div>
          )}
        </section>
      )}
      {hierarchy.length > 0 && (
        <TreeCanvas
          layout={layoutTeamTaskForest(hierarchy, overlay ? noClosedNodes : closed)}
          previewMarkers={overlay?.markers}
          renderNode={({ node, left, top, width, height, root, hasChildren }) => {
            const task = node.kind === "task";
            const Icon = kindIcons[node.kind];
            const meta = task ? taskMetadata({
              row: node.taskId ? byTaskId.get(node.taskId) : undefined,
              draft: node.draft,
              people,
              avatars,
            }) : undefined;
            const open = !closed.has(node.id);
            const marker = overlay?.markers.get(node.id);
            return (
              <article
                key={node.id}
                className="team-canvas-node"
                data-kind={root ? "root" : node.kind}
                data-preview={marker}
                aria-current={Boolean(node.taskId && node.taskId === selectedTask) || undefined}
                style={{ left, top, width, height }}
              >
                <Icon className="team-canvas-node-icon" aria-hidden />
                {!root && <span className="team-canvas-kind">{teamNodeLabel[node.kind]}</span>}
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
          onChanged={onChanged} onRefresh={onRefresh} onActivate={(id) => onOpenTask(id, true)} />
      )}
      {placing && (
        <TeamTaskPlacement key={placing.task.id} labId={labId} nodes={nodes}
          row={placing} onClose={() => setPlacingId(undefined)} onChanged={onChanged} />
      )}
    </>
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
