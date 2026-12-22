import { Alert, Button } from "antd";
import { lazy, Suspense, useState } from "react";
import type { TaskChainScope } from "@research-agent-platform/contracts";
import { useResearchStore } from "./store";
import { useTaskChainHistory } from "./task-chain-history";
import "./task-chain-records.scss";

// Load the IM presentation dependencies only when records are opened.
export const TaskChainPoints = lazy(() => import("./TaskChainPoints").then(module => ({ default: module.TaskChainPoints })));

function RecordContent({ taskId, scope, memberNames }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
}) {
  const read = useTaskChainHistory(taskId, scope);
  if (read.error) return <Alert type="error" message={read.error} action={<Button size="small" onClick={() => void read.refresh()}>重试读取</Button>} />;
  if (read.data === undefined) return <p role="status" className="task-chain-muted">正在读取执行记录…</p>;
  const node = read.data?.route.nodes.find(node => node.id === taskId);
  if (!node) return <p className="task-chain-muted">暂无可查看的执行记录。</p>;
  if (node.summaryOnly) return <p className="task-chain-muted">当前账号仅有摘要权限，执行记录不展示。</p>;
  const route = read.data!.route;
  return (
    <>
      <div className="task-chain-page-actions">
        {route.nextBeforeSeq != null && <Button size="small" loading={read.loading} onClick={read.loadOlder}>更早记录</Button>}
        {read.hasNewer && <Button size="small" loading={read.loading} onClick={read.loadNewer}>较新记录</Button>}
      </div>
      <Suspense fallback={<p role="status" className="task-chain-muted">正在显示执行记录…</p>}>
        <TaskChainPoints points={route.points.filter(point => point.nodeRef === taskId)} memberNames={memberNames} />
      </Suspense>
    </>
  );
}

export function TaskExecutionRecords({ taskId, scope, memberNames, label = "执行记录" }: {
  taskId: string;
  scope: TaskChainScope;
  memberNames?: Map<string, string>;
  label?: string;
}) {
  const generation = useResearchStore(state => state.generation);
  const identity = `${generation}:${scope}:${taskId}`;
  const [openIdentity, setOpenIdentity] = useState<string>();
  const open = openIdentity === identity;
  return (
    <section aria-label="执行记录" className="task-execution-records">
      <button type="button" className="task-execution-records-toggle" aria-expanded={open} onClick={() => setOpenIdentity(open ? undefined : identity)}>
        <strong>{label}</strong><span>{open ? "收起" : "展开"}</span>
      </button>
      {open && <div className="task-execution-records-body"><RecordContent key={identity} taskId={taskId} scope={scope} memberNames={memberNames} /></div>}
    </section>
  );
}
