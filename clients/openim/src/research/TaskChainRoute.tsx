import type {
  TaskChainDetail,
  TaskChainDisplayStatus,
  TaskChainEdge,
  TaskChainNode,
  TaskChainScope,
} from "@research-agent-platform/contracts";
import { Link } from "react-router-dom";
import { workbenchChainTaskPath } from "./workbench-links";
import { TaskChainTeamDraft } from "./TaskChainTeamDraft";

const taskChainStatusLabel: Record<TaskChainDisplayStatus, string> = {
  pending: "待开始",
  active: "进行中",
  blocked: "阻塞",
  in_review: "待审阅",
  changes_requested: "待修改",
  completed: "已完成",
  cancelled: "已取消",
};

const edgeLabels: Record<TaskChainEdge["kind"], { incoming: string; outgoing: string }> = {
  depends_on: { incoming: "前置任务", outgoing: "后续任务" },
  decomposes: { incoming: "上级任务", outgoing: "拆分任务" },
  produces: { incoming: "来源任务", outgoing: "产出任务" },
  supersedes: { incoming: "替代任务", outgoing: "被替代任务" },
};

const stepStatus: Record<string, string> = {
  pending: "待开始",
  running: "进行中",
  waiting: "等待输入",
  ready: "已就绪",
  blocked: "阻塞",
  cancelled: "已取消",
};

export function TaskChainTaskLink({ node, scope }: { node: TaskChainNode; scope: TaskChainScope }) {
  return <><Link className="task-chain-link" to={workbenchChainTaskPath(node.id, scope)}>{node.title}</Link>
    <span className="task-chain-muted">{taskChainStatusLabel[node.displayStatus]}{node.summaryOnly && " · 摘要"}</span></>;
}

export function taskChainConnections(chain: TaskChainDetail) {
  const nodes = new Map(chain.route.nodes.map(node => [node.id, node]));
  const byTask = new Map<string, Map<string, Set<TaskChainNode>>>();
  const add = (source: string, label: string, target: TaskChainNode) => {
    const groups = byTask.get(source) ?? new Map<string, Set<TaskChainNode>>();
    const group = groups.get(label) ?? new Set<TaskChainNode>();
    group.add(target);
    groups.set(label, group);
    byTask.set(source, groups);
  };
  for (const edge of chain.route.edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to || from.id === to.id) continue;
    const label = edgeLabels[edge.kind];
    add(to.id, label.incoming, from);
    add(from.id, label.outgoing, to);
  }
  return byTask;
}

export function TaskChainConnections({ groups, scope }: {
  groups?: Map<string, Set<TaskChainNode>>;
  scope: TaskChainScope;
}) {
  return groups && <dl className="task-chain-connections">
    {[...groups].map(([label, nodes]) => <div key={label}>
      <dt>{label}</dt>
      <dd><ul>{[...nodes].map(node => <li key={node.id}><TaskChainTaskLink node={node} scope={scope} /></li>)}</ul></dd>
    </div>)}
  </dl>;
}

export function RelatedChainTasks({ chain, taskId }: { chain: TaskChainDetail; taskId: string }) {
  const groups = taskChainConnections(chain).get(taskId);
  const connected = new Set([...(groups?.values() ?? [])].flatMap(nodes => [...nodes].map(node => node.id)));
  const otherTasks = chain.route.nodes.filter(node => node.id !== taskId && !connected.has(node.id));
  return <section className="task-chain-related" aria-label="关联任务">
    <h4>关联任务</h4>
    {groups || otherTasks.length ? <>
      <TaskChainConnections groups={groups} scope={chain.scope} />
      {otherTasks.length > 0 && <div className="task-chain-other">
        {groups && <strong>其他关联任务</strong>}
        <ul>{otherTasks.map(node => <li key={node.id}><TaskChainTaskLink node={node} scope={chain.scope} /></li>)}</ul>
      </div>}
    </> : <p className="task-chain-muted">暂无可查看的关联任务。</p>}
    {chain.route.nodesTruncated && <p className="task-chain-muted">此处最多显示 100 项，更多任务可在团队任务页查看。</p>}
  </section>;
}

export function AssistantChainSteps({ taskId, steps, onSaved }: {
  taskId: string;
  steps: TaskChainDetail["assistantSteps"];
  onSaved: () => Promise<void>;
}) {
  if (!steps?.length) return null;
  return <section className="task-chain-steps" aria-label="助理拆分步骤">
    <h4>助理拆分步骤</h4>
    <ol>{steps.map(step => <li key={step.id}>
      <div><strong>{step.title}</strong><span className="task-chain-muted">{stepStatus[step.status] ?? "状态暂不可读"}</span></div>
      {step.linkedTask && <Link className="task-chain-link" to={workbenchChainTaskPath(step.linkedTask.id, step.linkedTask.scope)}
        aria-label={`打开关联任务：${step.title}`}>打开关联任务</Link>}
    </li>)}</ol>
    <TaskChainTeamDraft taskId={taskId} onSaved={onSaved} />
  </section>;
}
