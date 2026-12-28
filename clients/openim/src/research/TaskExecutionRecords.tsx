import { Alert, Button } from "antd";
import { ApartmentOutlined, RightOutlined } from "@ant-design/icons";
import { lazy, Suspense, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { TaskChainScope } from "@research-agent-platform/contracts";
import { useResearchStore } from "./store";
import { useTaskChainHistory } from "./task-chain-history";
import { AssistantChainSteps, RelatedChainTasks } from "./TaskChainRoute";
import "./task-chain-records.scss";

// Load the IM presentation dependencies only when records are opened.
export const TaskChainPoints = lazy(() => import("./TaskChainPoints").then(module => ({ default: module.TaskChainPoints })));

function RelatedContent({ taskId }: { taskId: string }) {
  const read = useTaskChainHistory(taskId, "lab", false, "chain");
  if (read.error) return <Alert type="error" message={read.error} action={<Button size="small" onClick={() => void read.refresh()}>重试读取关联任务</Button>} />;
  if (read.data === undefined) return <p role="status" className="task-chain-muted">正在读取关联任务…</p>;
  return read.data ? <RelatedChainTasks chain={read.data} taskId={taskId} />
    : <p className="task-chain-muted">暂无可查看的关联任务。</p>;
}

function RecordContent({ taskId, scope, memberNames, teamHistory, showChain }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
  teamHistory: boolean;
  showChain: boolean;
}) {
  const read = useTaskChainHistory(taskId, scope, teamHistory, showChain && scope === "personal" ? "chain" : undefined);
  if (read.error) return <Alert type="error" message={read.error} action={<Button size="small" onClick={() => void read.refresh()}>重试读取</Button>} />;
  if (read.data === undefined) return <p role="status" className="task-chain-muted">正在读取执行记录…</p>;
  const chain = read.data;
  const node = chain?.route.nodes.find(node => node.id === taskId);
  if (!chain || !node) return <p className="task-chain-muted">暂无可查看的执行记录。</p>;
  if (node.summaryOnly) return <p className="task-chain-muted">当前账号仅有摘要权限，执行记录不展示。</p>;
  const { route, header: { teamSummary: summary } } = chain;
  return (
    <>
      {showChain && scope === "personal" && <AssistantChainSteps taskId={taskId} steps={chain.assistantSteps} onSaved={read.refresh} />}
      {showChain && <h4 className="task-chain-history-heading">执行记录</h4>}
      {teamHistory && (summary ? <div className="team-task-chain-summary" aria-label="任务记录摘要">
        <strong>进展摘要</strong>
        <span>{summary.progressCount} 条可见进展 · {summary.acceptedTaskCount ? "已验收" : "暂无验收通过记录"}</span>
        {summary.latestProgressAt && <span className="task-chain-muted">最近进展 <time dateTime={summary.latestProgressAt}>{new Date(summary.latestProgressAt).toLocaleString("zh-CN")}</time></span>}
      </div> : <p className="task-chain-muted">当前服务提供部分执行记录。</p>)}
      <Suspense fallback={<p role="status" className="task-chain-muted">正在显示执行记录…</p>}>
        <TaskChainPoints points={route.points.filter(point => point.nodeRef === taskId)} memberNames={memberNames} teamHistory={teamHistory} completeTeamHistory={teamHistory && !!summary} />
      </Suspense>
      {(read.hasOlder || read.hasNewer) && <div className="task-chain-page-actions">
        {read.hasOlder && <Button size="small" loading={read.loading} onClick={read.loadOlder}>更早记录</Button>}
        {read.hasNewer && <Button size="small" loading={read.loading} onClick={read.loadNewer}>较新记录</Button>}
      </div>}
    </>
  );
}

export function TaskExecutionRecords({ taskId, scope, memberNames, label = "执行记录", teamHistory = false, showChain = false, refreshKey }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
  label?: string;
  teamHistory?: boolean;
  showChain?: boolean;
  refreshKey?: string;
}) {
  const generation = useResearchStore(state => state.generation);
  const [params] = useSearchParams();
  const identity = `${generation}:${scope}:${taskId}`;
  const [expanded, setExpanded] = useState<{ identity: string; open: boolean }>();
  const open = expanded?.identity === identity ? expanded.open
    : showChain && params.get("chain") === "1" && params.get("task") === taskId;
  return (
    <section aria-label={showChain || teamHistory ? "任务链" : "执行记录"} className={`task-execution-records${showChain || teamHistory ? " team-task-chain" : ""}`}>
      <button type="button" className="task-execution-records-toggle" aria-expanded={open} onClick={() => setExpanded({ identity, open: !open })}>
        <strong>{(showChain || teamHistory) && <ApartmentOutlined aria-hidden />}{label}</strong>{showChain || teamHistory ? <RightOutlined aria-hidden className="team-task-chain-chevron" /> : <span>{open ? "收起" : "展开"}</span>}
      </button>
      {open && <div className="task-execution-records-body">
        {showChain && scope === "lab" && <RelatedContent key={identity} taskId={taskId} />}
        <RecordContent key={`${identity}:${refreshKey ?? ""}`} taskId={taskId} scope={scope} memberNames={memberNames} teamHistory={teamHistory} showChain={showChain} />
      </div>}
    </section>
  );
}
