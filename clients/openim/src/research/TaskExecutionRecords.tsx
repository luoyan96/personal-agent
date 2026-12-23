import { Alert, Button } from "antd";
import { ApartmentOutlined, RightOutlined } from "@ant-design/icons";
import { lazy, Suspense, useState } from "react";
import type { TaskChainScope } from "@research-agent-platform/contracts";
import { useResearchStore } from "./store";
import { useTaskChainHistory } from "./task-chain-history";
import "./task-chain-records.scss";

// Load the IM presentation dependencies only when records are opened.
export const TaskChainPoints = lazy(() => import("./TaskChainPoints").then(module => ({ default: module.TaskChainPoints })));

function RecordContent({ taskId, scope, memberNames, teamHistory }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
  teamHistory: boolean;
}) {
  const read = useTaskChainHistory(taskId, scope, teamHistory);
  if (read.error) return <Alert type="error" message={read.error} action={<Button size="small" onClick={() => void read.refresh()}>重试读取</Button>} />;
  if (read.data === undefined) return <p role="status" className="task-chain-muted">正在读取执行记录…</p>;
  const node = read.data?.route.nodes.find(node => node.id === taskId);
  if (!node) return <p className="task-chain-muted">暂无可查看的执行记录。</p>;
  if (node.summaryOnly) return <p className="task-chain-muted">当前账号仅有摘要权限，执行记录不展示。</p>;
  const route = read.data!.route;
  const summary = read.data!.header.teamSummary;
  const hasOlder = teamHistory && route.nextBeforePoint !== undefined ? route.nextBeforePoint != null : route.nextBeforeSeq != null;
  return (
    <>
      {teamHistory && (summary ? <div className="team-task-chain-summary" aria-label="任务记录摘要">
        <strong>进展摘要</strong>
        <span>{summary.progressCount} 条可见进展 · {summary.acceptedTaskCount ? "已验收" : "暂无验收通过记录"}</span>
        {summary.latestProgressAt && <span className="task-chain-muted">最近进展 <time dateTime={summary.latestProgressAt}>{new Date(summary.latestProgressAt).toLocaleString("zh-CN")}</time></span>}
      </div> : <p className="task-chain-muted">当前服务提供部分执行记录。</p>)}
      <Suspense fallback={<p role="status" className="task-chain-muted">正在显示执行记录…</p>}>
        <TaskChainPoints points={route.points.filter(point => point.nodeRef === taskId)} memberNames={memberNames} teamHistory={teamHistory} completeTeamHistory={teamHistory && !!summary} />
      </Suspense>
      {(hasOlder || read.hasNewer) && <div className="task-chain-page-actions">
        {hasOlder && <Button size="small" loading={read.loading} onClick={read.loadOlder}>更早记录</Button>}
        {read.hasNewer && <Button size="small" loading={read.loading} onClick={read.loadNewer}>较新记录</Button>}
      </div>}
    </>
  );
}

export function TaskExecutionRecords({ taskId, scope, memberNames, label = "执行记录", teamHistory = false, refreshKey }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
  label?: string;
  teamHistory?: boolean;
  refreshKey?: string;
}) {
  const generation = useResearchStore(state => state.generation);
  const identity = `${generation}:${scope}:${taskId}`;
  const [openIdentity, setOpenIdentity] = useState<string>();
  const open = openIdentity === identity;
  return (
    <section aria-label={teamHistory ? "任务链" : "执行记录"} className={`task-execution-records${teamHistory ? " team-task-chain" : ""}`}>
      <button type="button" className="task-execution-records-toggle" aria-expanded={open} onClick={() => setOpenIdentity(open ? undefined : identity)}>
        <strong>{teamHistory && <ApartmentOutlined aria-hidden />}{label}</strong>{teamHistory ? <RightOutlined aria-hidden className="team-task-chain-chevron" /> : <span>{open ? "收起" : "展开"}</span>}
      </button>
      {open && <div className="task-execution-records-body"><RecordContent key={`${identity}:${refreshKey ?? ""}`} taskId={taskId} scope={scope} memberNames={memberNames} teamHistory={teamHistory} /></div>}
    </section>
  );
}
