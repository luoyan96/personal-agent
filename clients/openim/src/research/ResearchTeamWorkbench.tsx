import { Alert, Button, Drawer, Dropdown, Input, Segmented, Select } from "antd";
import type { TeamTaskNodeModel } from "@research-agent-platform/contracts";
import { ArrowLeftOutlined, DownOutlined, EllipsisOutlined, ExpandOutlined, FilterOutlined, RightOutlined } from "@ant-design/icons";
import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { researchApi, ResearchApiError } from "./api";
import { useResearchStore } from "./store";
import { useResearchRead } from "./useResearchRead";
import {
  collectTeamMembers,
  isFullTask,
  teamDeadline,
  teamTaskStatus,
} from "./research-team";
import { teamTaskLabel } from "./workspace-labels";
import { ResearchTeamAccountHint } from "./ResearchTeamAccountHint";
import { collectTeamWorkspace, teamDirections } from "./team-progress";
import {
  TaskWorkspace,
  TaskReadNotice,
  WorkspaceTaskDetail,
} from "./TaskWorkspace";
import { transientReadFailure } from "./read-errors";
import { TaskWeekSchedule, taskDeadline, taskSchedule } from "./TaskWeekSchedule";
import { TeamTaskTree } from "./TeamTaskTree";
import type { TeamProjectView } from "./workbench-view";
import { collectTeamTaskTree, teamParentOptions } from "./team-task-tree";
import { projectDependencies, projectTaskMember } from "./team-project";
import { TeamAssignmentBatch } from "./TeamAssignmentBatch";
import { supportsResearchCollaboration, supportsTeamCoordination } from "./service-version";

type Filter = "all" | "review" | "deadline";

export function ResearchTeamWorkbench({
  onCreate,
  refresh,
  selectedTask,
  onSelectTask,
  layout,
  detailOpen,
  treeAvailable,
  rootCreationRequested,
  onRootCreationHandled,
  projectView,
  onProjectViewChange,
  requestedProject,
  onProjectSelection,
}: {
  onCreate?: () => void;
  refresh?: number;
  selectedTask?: string;
  onSelectTask: (id?: string, detail?: boolean) => void;
  layout: "list" | "week";
  detailOpen: boolean;
  treeAvailable: boolean;
  rootCreationRequested?: TeamTaskNodeModel["kind"];
  onRootCreationHandled: () => void;
  projectView: TeamProjectView;
  onProjectViewChange: (view: TeamProjectView) => void;
  requestedProject?: string;
  onProjectSelection: (id?: string) => void;
}) {
  const actor = useResearchStore((s) => s.actor),
    generation = useResearchStore((s) => s.generation);
  const laboratory = actor?.spaceKind === "laboratory";
  const treeMode = treeAvailable && layout === "list";
  const [scope, setScope] = useState<"lab" | "mine">("lab");
  const [filter, setFilter] = useState<Filter>("all");
  const [stage, setStage] = useState("all");
  const [search, setSearch] = useState("");
  const [direction, setDirection] = useState<string>();
  const [projectMember, setProjectMember] = useState<string>();
  const [page, setPage] = useState(1);
  const [membersOpen, setMembersOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const read = useResearchRead(
    async (signal) => {
      const readWorkspace = async () => {
        const workspace = await collectTeamWorkspace(
          (query, signal) =>
            researchApi("researchWorkspace", {
              params: { id: actor!.member.labId },
              query: { scope: treeMode ? "lab" : scope, ...query },
              signal,
            }),
          signal,
        );
        if (!treeMode) return { ...workspace, tree: undefined };
        const treePromise = collectTeamTaskTree(
          (query, signal) => researchApi("teamTaskTree", {
            params: { id: actor!.member.labId },
            query,
            signal,
          }),
          workspace.snapshot.token,
          signal,
        );
        const [tree, references] = await Promise.all([treePromise, supportsResearchCollaboration()
          ? researchApi("labProjectTaskReferences", {
            params:{ id:actor!.member.labId },query:{ snapshot:workspace.snapshot.token },signal,
          }).then(result => result.data) : undefined]);
        return { ...workspace, tree: { ...tree, references } };
      };
      try {
        return await readWorkspace();
      } catch (error) {
        // Another member can save between the two reads. Retry the whole revision.
        if (!(treeMode && error instanceof ResearchApiError && error.code === "CURSOR_EXPIRED"))
          throw error;
        return readWorkspace();
      }
    },
    `team-progress:${actor?.member.labId}:${scope}:${treeMode}`,
    laboratory,
    { timeoutMs: 10000, keepDataOnError: transientReadFailure },
  );
  const members = useResearchRead(
    async (signal) => ({ data: await collectTeamMembers(cursor => researchApi("members", {
      params: { id: actor!.member.labId }, query: { limit: 100, cursor }, signal,
    })) }),
    `team-progress-members:${actor?.member.labId}`,
    laboratory,
    { timeoutMs: 10000 },
  );
  useEffect(() => {
    if (refresh) void read.refresh();
  }, [refresh, read.refresh]);
  useLayoutEffect(() => {
    setScope("lab");
    setFilter("all");
    setStage("all");
    setSearch("");
    setDirection(undefined);
    setProjectMember(undefined);
    setPage(1);
    setMembersOpen(false);
    setBatchOpen(false);
    setClosed(new Set());
    setFiltersOpen(false);
  }, [generation]);
  useLayoutEffect(() => { setDirection(undefined); }, [treeMode]);
  useLayoutEffect(() => { setBatchOpen(false); }, [projectView,requestedProject]);
  const refreshTree = () => {
    read.invalidate();
    void read.refresh();
  };
  const people = new Map(members.data?.data.map((m) => [m.id, m.displayName]));
  if (actor) people.set(actor.member.id, actor.member.displayName);
  const name = (id: string | null) =>
    id ? people.get(id) || "成员姓名待读取" : "未指定成员";
  const rows = read.data?.data || [];
  const projectNodes = read.data?.tree?.nodes.filter(node => node.kind === "project") || [];
  const projectIds = new Set(projectNodes.map(node => node.id));
  const projectOptions = teamParentOptions(read.data?.tree?.nodes || []).filter(node => projectIds.has(node.value));
  const currentProject = requestedProject && projectIds.has(requestedProject) ? requestedProject : undefined;
  const directions = useMemo(() => teamDirections(rows), [read.data]);
  const assignments = useMemo(() => {
    const counts = new Map<
      string,
      { working: number; review: number; invited: number }
    >();
    const add = (
      id: string | null | undefined,
      key: "working" | "review" | "invited",
    ) => {
      if (!id) return;
      const count = counts.get(id) || { working: 0, review: 0, invited: 0 };
      count[key]++;
      counts.set(id, count);
    };
    for (const row of rows) {
      const status = teamTaskStatus(row.task);
      if (["completed", "cancelled"].includes(status)) continue;
      add(row.acceptedAssignment?.memberId, "working");
      if (isFullTask(row.task) && status === "in_review")
        add(row.task.reviewerId, "review");
      add(
        row.pendingInvitation?.memberId ||
          (!isFullTask(row.task) && row.task.pendingInvitation
            ? actor?.member.id
            : undefined),
        "invited",
      );
    }
    return counts;
  }, [read.data, actor?.member.id]);
  const query = search.trim().toLocaleLowerCase();
  const visible = directions.flatMap((group) => {
    if (!treeMode && direction && direction !== group.id) return [];
    if (stage !== "all" && stage !== group.stage) return [];
    const matches = group.rows.filter((row) => {
      if (treeMode && projectMember && !projectTaskMember(row, projectMember, actor!.member.id)) return false;
      const status = teamTaskStatus(row.task),
        deadline = teamDeadline(row.task);
      return (
        (filter === "all" ||
          (filter === "review" && status === "in_review") ||
          (filter === "deadline" && (row.overdue || deadline.soon))) &&
        (treeMode || !query ||
          [
            group.title,
            row.task.title,
            isFullTask(row.task) ? row.task.goal : row.task.summary,
            row.latestDeliverable?.summary || "",
          ]
            .join(" ")
            .toLocaleLowerCase()
            .includes(query))
      );
    });
    return matches.length ? [{ ...group, matches }] : [];
  });
  const pageCount = Math.max(1, Math.ceil(visible.length / 8)),
    currentPage = Math.min(page, pageCount);
  const selectedRow = rows.find((row) => row.task.id === selectedTask);
  const taskRelations = selectedTask ? projectDependencies(rows, new Set([selectedTask])).byTask.get(selectedTask) : undefined;
  const fullTaskOpen = Boolean(selectedTask && (detailOpen || (layout === "list" && !treeMode)));
  const selectedNode = read.data?.tree?.nodes.find(node => node.taskId === selectedTask);
  const ancestors: string[] = [];
  const seenParents = new Set<string>();
  let parentId = selectedNode?.parentId;
  while (parentId && !seenParents.has(parentId)) {
    seenParents.add(parentId);
    const parent = read.data?.tree?.nodes.find(node => node.id === parentId);
    if (!parent) break;
    ancestors.unshift(parent.title);
    parentId = parent.parentId;
  }
  if (!actor) return <p role="status">正在确认课题组身份…</p>;
  if (!laboratory)
    return (
      <div className="workspace-empty">
        <h2>你还没有加入课题组</h2>
        <p>加入后，在这里查看课题组的任务、分工和成果进度。</p>
        <ResearchTeamAccountHint />
      </div>
    );
  const detail = selectedTask && (
    <WorkspaceTaskDetail
      key={`${generation}:research:${selectedTask}`}
      taskId={selectedTask}
      kind="research"
      reviewContext={ancestors.join(" / ") || selectedRow?.planGoal || "团队任务"}
      memberNames={people}
      taskRelations={taskRelations}
      onOpenRelatedTask={(id) => onSelectTask(id, detailOpen)}
      onChanged={async () => {
        read.invalidate();
        await read.refresh();
      }}
    />
  );
  const notices = (
    <>
      <TaskReadNotice error={read.error} stale={!!read.data} loading={read.loading} onRetry={read.refresh} />
      {!read.data && !read.error && (
        <p className="workspace-task-list-note" role="status">正在读取课题组任务…</p>
      )}
      {read.data?.truncated && (
        <Alert type="warning"
          message={`当前仅读取 ${rows.length} / ${read.data.summary.total} 项，进度仅统计已读取任务。`} />
      )}
      {members.error && <Alert type="warning" message="成员姓名暂不可用" action={<Button onClick={members.refresh}>重试</Button>} />}
    </>
  );
  const empty = read.data && !visible.length && (
    <div className="workspace-task-list-note">
      <p>{rows.length ? "没有符合当前筛选的任务。" : scope === "mine" ? "还没有你参与的课题组任务。" : "还没有课题组任务。"}</p>
      {!rows.length && (scope === "mine" || onCreate) && (
        <Button onClick={scope === "mine" ? () => setScope("lab") : onCreate}>
          {scope === "mine" ? "查看课题组可见任务" : "新建课题组任务"}
        </Button>
      )}
    </div>
  );
  const teamTools = {
    items: [
      { key: "refresh", label: "刷新" },
      { key: "members", label: "成员分工", disabled: !read.data },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === "refresh") void read.refresh();
      else if (key === "members") setMembersOpen(true);
    },
  };
  const toolbar = (quickCreate?: ReactNode, previewing = false) => (
    <div className="blue-team-tools">
      {quickCreate}
      <Button type="text" icon={<FilterOutlined />} disabled={previewing} aria-expanded={!previewing && filtersOpen}
        onClick={() => setFiltersOpen(!filtersOpen)}>筛选{scope === "mine" || stage !== "all" || filter !== "all" || query || projectMember ? "（已启用）" : ""}</Button>
      <Dropdown trigger={["click"]} menu={teamTools}>
        <Button icon={<EllipsisOutlined />} aria-label="更多课题组操作" disabled={previewing} loading={read.loading} />
      </Dropdown>
    </div>
  );
  const filters = filtersOpen && (
    <div className="blue-team-filters">
      {!treeMode && <Segmented aria-label="科研任务范围" value={scope}
        options={[{ label: "课题组可见", value: "lab" }, { label: "我参与的", value: "mine" }]}
        onChange={(value) => {
          setScope(value as typeof scope);
          setDirection(undefined);
          setPage(1);
          onSelectTask();
        }} />}
      {treeMode && <Select aria-label="按参与成员筛选" placeholder="全部成员" value={projectMember} allowClear
        showSearch optionFilterProp="label" options={Array.from(people, ([value, label]) => ({ value, label }))}
        onChange={(value) => { setProjectMember(value); onSelectTask(); }} />}
      <Input aria-label="查找课题组任务" placeholder={treeMode ? "搜索任务或分组名称" : "搜索目标、任务或成果"} value={search} allowClear
        onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
      <Select aria-label="计划阶段" value={stage}
        options={[
          { value: "all", label: "全部阶段" },
          { value: "active", label: "正在推进" },
          { value: "planned", label: "准备开展" },
          { value: "closed", label: "已结束" },
        ]}
        onChange={(value) => { setStage(value); setPage(1); }} />
      {!treeMode && <Select aria-label="按计划筛选"
        placeholder="全部计划" value={direction} allowClear
        onChange={(value) => { setDirection(value); setPage(1); }}
        options={directions.map((group) => ({ value: group.id, label: group.title }))} />}
      <Segmented aria-label="进度筛选" value={filter}
        options={[{ label: "全部", value: "all" }, { label: "待验收", value: "review" }, { label: "临近截止", value: "deadline" }]}
        onChange={(value) => { setFilter(value as Filter); setPage(1); }} />
    </div>
  );
  const projectSwitcher = (previewing?: boolean) => projectOptions.length > 0 && (
    <div className="blue-team-filters">
      <Select aria-label="搜索并切换项目" showSearch optionFilterProp="label" allowClear
        placeholder="全部项目 · 搜索切换" value={currentProject} options={projectOptions} disabled={previewing}
        onChange={(value) => {
          onProjectSelection(value);
          setProjectMember(undefined);
          setSearch("");
          setStage("all");
          setFilter("all");
        }} />
    </div>
  );
  const groups = visible.slice((currentPage - 1) * 8, currentPage * 8);
  return (
    <>
      {fullTaskOpen && selectedTask && <div className="team-task-full-page">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => onSelectTask(layout === "week" || treeMode ? selectedTask : undefined)}>
          {layout === "week" ? "返回周安排" : treeMode ? "返回项目详情" : "返回任务列表"}
        </Button>
        {detail}
      </div>}
      <div hidden={fullTaskOpen} className="team-task-list-host">
      {layout === "week" ? (
        <TaskWorkspace weekly list={
          <>
            {toolbar()}{filters}
            <TaskWeekSchedule onClearSelection={() => onSelectTask()} items={visible.flatMap((group) => group.matches.map((row) => ({
              id: row.task.id,
              title: row.task.title,
              note: isFullTask(row.task) ? row.task.goal : row.task.summary,
              when: taskSchedule(row.task.schedule),
              selected: selectedTask === row.task.id,
              onSelect: () => onSelectTask(row.task.id),
            })))} notices={notices} />
          </>
        }>
          {!fullTaskOpen && (selectedTask ? <>
            <div className="team-task-week-detail-actions">
              <Button type="link" icon={<ExpandOutlined />} onClick={() => onSelectTask(selectedTask, true)}>打开任务工作页</Button>
            </div>
            {detail}
          </> : <div className="workspace-empty"><h2>选择一项团队任务</h2></div>)}
        </TaskWorkspace>
      ) : treeMode ? (
        <section className="blue-team-list blue-team-tree" aria-label="课题组项目">
          <TeamTaskTree
            key={`${generation}:${actor.member.labId}`}
            labId={actor.member.labId}
            actorId={actor.member.id}
            data={read.data?.tree}
            rows={rows}
            matchingRows={new Map(
              visible.flatMap((group) => group.matches.map((row) => [row.task.id, row] as const)),
            )}
            people={people}
            search={query}
            parentId={currentProject}
            view={projectView}
            onViewChange={onProjectViewChange}
            draftMatches={(node) => filter === "all" && (stage === "all" || stage === "planned") &&
              (!projectMember || node.draft?.memberId === projectMember)}
            filterTasks={Boolean(projectMember) || stage !== "all" || filter !== "all"}
            selectedTask={selectedTask}
            rootCreationRequested={rootCreationRequested}
            onRootCreationHandled={onRootCreationHandled}
            onOpenTask={onSelectTask}
            onRefresh={refreshTree}
            onClearFilters={() => {
              setScope("lab");
              setStage("all");
              setFilter("all");
              setSearch("");
              setProjectMember(undefined);
              onProjectSelection();
            }}
            renderBatchAssignment={supportsTeamCoordination() ? (tasks) => <>
              <Button disabled={!tasks.length} onClick={() => setBatchOpen(true)}>批量分派</Button>
              {batchOpen && <TeamAssignmentBatch labId={actor.member.labId} actorId={actor.member.id} tasks={tasks} members={people}
                onClose={() => setBatchOpen(false)} onDispatched={refreshTree} />}
            </> : undefined}
            renderToolbar={(quickCreate, previewing) => <>{toolbar(quickCreate, previewing)}{projectSwitcher(previewing)}{!previewing && filters}{notices}</>}
            rowsTruncated={Boolean(read.data?.truncated)}
          />
        </section>
      ) : (
        <section className="blue-team-list" aria-label="课题组任务列表">
          {toolbar()}{filters}{notices}
          {visible.length > 0 && (
            <div className="blue-team-columns blue-team-column-labels" aria-hidden>
              <span>任务</span><span>负责人</span><span>状态</span><span>截止日期</span>
            </div>
          )}
          {groups.map((group) => {
            const open = !closed.has(group.id);
            return (
              <section className="blue-team-project" key={group.id} aria-label={group.title}>
                <h2>
                  <button type="button" aria-expanded={open} aria-label={group.title}
                    title={group.title} onClick={() => setClosed((previous) => {
                      const next = new Set(previous);
                      if (open) next.add(group.id);
                      else next.delete(group.id);
                      return next;
                    })}>
                    {open ? <DownOutlined aria-hidden /> : <RightOutlined aria-hidden />}
                    <strong>{group.title}</strong>
                    {group.progressVisible && group.total > 0 && (
                      <span className="blue-team-progress">
                        <span>{read.data?.truncated && "已读取 · "}已完成 {group.accepted}/{group.total}</span>
                        <progress max={group.total} value={group.accepted} aria-label={`${group.title}验收进度`} />
                      </span>
                    )}
                  </button>
                </h2>
                {open && group.matches.map((row) => {
                  const task = row.task;
                  const status = teamTaskStatus(task);
                  const deadline = taskDeadline(task.schedule);
                  const dateNote = teamDeadline(task).label;
                  const assignee = row.acceptedAssignment?.memberId || row.pendingInvitation?.memberId ||
                    (isFullTask(task) ? task.leadId : null);
                  const statusText = teamTaskLabel(status, task.allowedActions.includes("claim"));
                  return (
                    <div className="blue-team-task" key={task.id}>
                      <button type="button" className="blue-team-columns blue-team-task-row" title="打开任务工作页"
                        onClick={() => onSelectTask(task.id, true)}>
                        <span>
                          <RightOutlined aria-hidden />
                          <strong>{task.title}</strong>
                        </span>
                        <span>{name(assignee)}</span>
                        <span data-status={status}>{statusText}</span>
                        <span title={dateNote}>{deadline ? <time dateTime={deadline}>{deadline}</time> : "—"}</span>
                      </button>
                    </div>
                  );
                })}
              </section>
            );
          })}
          {empty}
          {pageCount > 1 && (
            <div className="workspace-pages">
              <span>第 {currentPage}/{pageCount} 页</span>
              <Button size="small" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>上一页</Button>
              <Button size="small" disabled={currentPage >= pageCount} onClick={() => setPage(currentPage + 1)}>下一页</Button>
            </div>
          )}
        </section>
      )}
      </div>
      {treeMode && selectedTask && !fullTaskOpen && <Drawer title="任务详情" open placement="right"
        width="min(720px, 100vw)" onClose={() => onSelectTask()}
        styles={{ body: { padding: 0, display: "flex", flexDirection: "column" } }}
        extra={<Button type="text" icon={<ExpandOutlined />} onClick={() => onSelectTask(selectedTask, true)}>展开工作页</Button>}>
        {detail}
      </Drawer>}
      <Drawer title="成员分工" open={membersOpen} width={420} onClose={() => setMembersOpen(false)}>
        {read.data?.truncated && <Alert type="warning" message="当前仅统计已读取的任务。" />}
        {members.error && <Alert type="warning" message="成员姓名暂不可用，可刷新后查看。" />}
        {Array.from(assignments, ([id, count]) => (
          <section className="workspace-task-member" key={id}>
            <strong>{name(id)}</strong>
            <p>已承接 {count.working} 项 · 待审阅 {count.review} 项 · 邀请待接受 {count.invited} 项</p>
          </section>
        ))}
        {!assignments.size && <p>当前没有已承接、待审阅或待接受的分工。</p>}
      </Drawer>
    </>
  );
}
