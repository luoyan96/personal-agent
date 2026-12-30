import { Alert, Button, Input, Modal } from "antd";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useTaskChainHistory } from "./task-chain-history";
import { projectDependencyLabel, type ProjectTaskRelations } from "./team-project";
import { isFullTask } from "./research-team";
import { workbenchTaskPath } from "./workbench-links";
import { researchApi } from "./api";
import type { ResponseFor, TaskModel } from "@research-agent-platform/contracts";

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

type TaskDetail = Extract<ResponseFor<"task">["data"],{task:TaskModel}>;

export function TeamTaskDependencies({ id, relations, names, onOpen, versions, task, actorId, command }: {
  id: string; relations?: ProjectTaskRelations; names?: ReadonlyMap<string, string>; onOpen?: (id: string) => void;
  versions?: TaskDetail["dependencyVersions"]; task?: TaskModel; actorId?: string;
  command?: (action:()=>Promise<unknown>,propagate?:boolean)=>Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [choice,setChoice]=useState<{upstreamTaskId:string;revision:number;label:string}>();
  const [reason,setReason]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const choose=(upstreamTaskId:string,revision:number,label:string)=>{
    setChoice({upstreamTaskId,revision,label});setReason("");setError("");
  };
  const save=async ()=>{
    if (!task || !choice || !reason.trim() || !command || busy) return;
    setBusy(true);
    try {
      await command(()=>researchApi("selectTeamDependencyVersion",{params:{id},body:{expectedVersion:task.version,
        upstreamTaskId:choice.upstreamTaskId,revision:choice.revision,reason:reason.trim()}}),true);
      setChoice(undefined);
    } catch(failure) { setError(failure instanceof Error?failure.message:"未能保存依赖版本。"); }
    finally {setBusy(false);}
  };
  const relatedTask = (task: ProjectTaskRelations["upstream"][number]["from"], condition: ProjectTaskRelations["upstream"][number]["condition"]): RelatedTask => {
    const owner = isFullTask(task) && task.leadId ? names?.get(task.leadId) : undefined;
    const deliverable = isFullTask(task) ? undefined : task.deliverable;
    return { id: task.id, title: task.title, requirement: [owner, deliverable, projectDependencyLabel(condition)].filter(Boolean).join(" · ") };
  };
  const versionChanges=versions?.some(version=>version.currentRevision!==null && version.latestRevision!==version.currentRevision);
  const upstreamName=(upstreamId:string)=>relations?.upstream.find(edge=>edge.from.id===upstreamId)?.from.title;
  const isLead=Boolean(actorId && task?.leadId===actorId && task.status!=="cancelled");
  return <details className="team-task-current" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>上下游{versionChanges?" · 有上游版本变化":""}</summary>
    {relations ? <>
      <RelationLinks title="上游" tasks={relations.upstream.map(({ from, condition }) => relatedTask(from, condition))} onOpen={onOpen} />
      <RelationLinks title="下游" tasks={relations.downstream.map(({ to, condition }) => relatedTask(to, condition))} onOpen={onOpen} />
    </> : open && <ChainDependencies id={id} onOpen={onOpen} />}
    {versions?.filter(version=>version.latestRevision!==null || version.currentRevision!==null).map(version=>{
      const edge=task?.dependencies.find(item=>item.taskId===version.taskId);
      const latest=version.latestAcceptedRevision;
      const current=version.currentRevision;
      const different=latest!==null && latest!==current;
      const pending=version.latestRevision!==null && (latest===null || version.latestRevision>latest);
      return <section key={version.taskId} className="space-y-2">
        <strong>{upstreamName(version.taskId)??"上游成果"}</strong>
        {current!==null && <p>当前使用 v{current}{!version.currentUsable?"（当前不可用）":""}</p>}
        {pending && <p>上游 v{version.latestRevision} 尚未通过有效验收。</p>}
        {different && <p>可用已验收版本 v{latest}</p>}
        {version.usedByRevisions.map(used=><p key={used.revision}>本任务交付 v{used.revision} 使用上游 v{used.upstreamRevision}</p>)}
        {isLead && edge?.requiredRevision===null && different &&
          <Button onClick={()=>choose(version.taskId,latest,`采用上游 v${latest}`)}>采用 v{latest}</Button>}
        {isLead && version.currentUsable && current!==null && (different || pending) &&
          <Button onClick={()=>choose(version.taskId,current,`继续使用上游 v${current}`)}>继续使用 v{current}</Button>}
      </section>;
    })}
    {choice && <Modal title={choice.label} open okText="确认" cancelText="取消"
      onOk={()=>void save()} onCancel={()=>{if(!busy)setChoice(undefined);}} confirmLoading={busy} okButtonProps={{disabled:!reason.trim()}}>
      <Input.TextArea aria-label="版本选择依据" placeholder="说明选择这个版本的原因" value={reason} maxLength={8000} onChange={event=>setReason(event.target.value)} />
      {error && <Alert type="error" message={error} />}
    </Modal>}
  </details>;
}
