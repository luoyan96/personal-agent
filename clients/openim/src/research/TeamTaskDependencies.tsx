import { Alert, Button } from "antd";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useTaskChainHistory } from "./task-chain-history";
import { projectDependencyLabel, type ProjectTaskRelations } from "./team-project";
import { isFullTask } from "./research-team";
import { workbenchTaskPath } from "./workbench-links";

type RelatedTask = { id: string; title: string; requirement?: string };

function RelationLinks({ title, tasks, onOpen }: { title: string; tasks: RelatedTask[]; onOpen?: (id: string) => void }) {
  if (!tasks.length) return null;
  return <div><strong>{title}</strong><ul>{tasks.map(task => <li key={task.id}>
    {onOpen ? <Button type="link" onClick={() => onOpen(task.id)}>{task.title}</Button> : <Link to={workbenchTaskPath(task.id, "research")}>{task.title}</Link>}
    {task.requirement && <span> · {task.requirement}</span>}
  </li>)}</ul></div>;
}

function ChainDependencies({ id, onOpen }: { id: string; onOpen?: (id: string) => void }) {
  const read = useTaskChainHistory(id, "lab", false, "chain");
  if (read.error) return <Alert type="error" message={read.error} action={<Button onClick={read.refresh}>重试</Button>} />;
  if (read.data === undefined) return <p role="status">正在读取上下游任务…</p>;
  const tasks = new Map(read.data?.route.nodes.map(task => [task.id, task]));
  const upstream: RelatedTask[] = [], downstream: RelatedTask[] = [];
  for (const edge of read.data?.route.edges ?? []) {
    if (edge.kind !== "depends_on") continue;
    const up = edge.to === id && tasks.get(edge.from);
    const down = edge.from === id && tasks.get(edge.to);
    if (up) upstream.push(up);
    if (down) downstream.push(down);
  }
  return <>
    <RelationLinks title="上游" tasks={upstream} onOpen={onOpen} />
    <RelationLinks title="下游" tasks={downstream} onOpen={onOpen} />
    {!upstream.length && !downstream.length && <p>暂无可查看的上下游任务。</p>}
  </>;
}

export function TeamTaskDependencies({ id, relations, names, onOpen }: { id: string; relations?: ProjectTaskRelations; names?: ReadonlyMap<string, string>; onOpen?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const relatedTask = (task: ProjectTaskRelations["upstream"][number]["from"], condition: ProjectTaskRelations["upstream"][number]["condition"]): RelatedTask => {
    const owner = isFullTask(task) && task.leadId ? names?.get(task.leadId) : undefined;
    const deliverable = isFullTask(task) ? undefined : task.deliverable;
    return { id: task.id, title: task.title, requirement: [owner, deliverable, projectDependencyLabel(condition)].filter(Boolean).join(" · ") };
  };
  return <details className="team-task-current" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>上下游</summary>
    {relations ? <>
      <RelationLinks title="上游" tasks={relations.upstream.map(({ from, condition }) => relatedTask(from, condition))} onOpen={onOpen} />
      <RelationLinks title="下游" tasks={relations.downstream.map(({ to, condition }) => relatedTask(to, condition))} onOpen={onOpen} />
    </> : open && <ChainDependencies id={id} onOpen={onOpen} />}
  </details>;
}
