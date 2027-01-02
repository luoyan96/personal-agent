import { Alert, Button, Modal, Select } from "antd";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { TeamProjectChange } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { supportsResearchCollaboration } from "./service-version";
import { useResearchStore } from "./store";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

const projectPath = (id: string) => `/workbench?view=team&project=${encodeURIComponent(id)}`;
const outcomePath = (id: string) => `/library?panel=outcomes&archive=${encodeURIComponent(id)}`;
type Target = { id: string; title: string; linked: boolean; canChange: boolean; revision?: number };

function ReferenceList({ label, targets, onChange, renderLink, busy }: {
  label: string;
  targets: Target[];
  onChange: (id: string, linked: boolean) => Promise<boolean>;
  renderLink: (target: Target) => ReactNode;
  busy: boolean;
}) {
  const [selected, setSelected] = useState<string>();
  const options = targets.filter(item => !item.linked && item.canChange).map(item => ({
    value: item.id, label: item.revision ? `${item.title} · 验收 v${item.revision}` : item.title,
  }));
  const linked = targets.filter(item => item.linked);
  return <section className="project-insight-notes">
    <h3>{label}</h3>
    {linked.length ? <ul>{linked.map(item => <li key={item.id}>
      {renderLink(item)}
      {item.canChange && <Button danger type="link" size="small" disabled={busy}
        aria-label={`解除关联 ${item.title}`} onClick={() => void onChange(item.id,false)}>解除关联</Button>}
    </li>)}</ul> : <p>暂无可查看的关联。</p>}
    {options.length > 0 && <div className="team-project-reference-picker">
      <Select aria-label={`选择${label}`} placeholder={`选择${label}`} options={options} value={selected}
        showSearch optionFilterProp="label" allowClear disabled={busy} onChange={setSelected} />
      <Button disabled={!options.some(item => item.value === selected) || busy} onClick={async () => {
        if (selected && await onChange(selected,true)) setSelected(undefined);
      }}>添加关联</Button>
    </div>}
  </section>;
}

function useReferenceWrite(identity: string, enabled: boolean, onChanged: () => void) {
  const { capture } = usePersonalOperation(enabled,identity);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (write: () => Promise<unknown>) => {
    if (inFlight.current) return false;
    const { isCurrent } = capture();
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await write();
      if (isCurrent()) onChanged();
      return isCurrent();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "关联暂时无法更新。");
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { busy,error,save };
}

export function TaskProjectReferences({ taskId, onChanged }: { taskId: string; onChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  const enabled = supportsResearchCollaboration();
  const identity = `task-project-references:${taskId}`;
  const read = useResearchRead(signal => researchApi("taskResearchReferences", { params:{ id:taskId },signal }),
    identity,enabled && open);
  const write = useReferenceWrite(identity,enabled && open,() => {
    read.invalidate();
    void read.refresh();
    onChanged?.();
  });
  if (!enabled) return null;
  const change = (kind: "project" | "outcome", targetId: string, linked: boolean) =>
    write.save(() => researchApi("changeTaskResearchReference", { params:{ id:taskId },body:{ kind,targetId,linked } }));
  const data = read.data?.data;
  return <>
    <Button onClick={() => setOpen(true)}>项目与成果引用</Button>
    <Modal open={open} title="项目与成果引用" onCancel={() => setOpen(false)} footer={null} destroyOnClose>
      {read.loading && !data && <p role="status">正在读取引用…</p>}
      {(write.error || read.error) && <Alert type="error" message={write.error || read.error}
        action={<Button onClick={read.refresh}>刷新</Button>} />}
      {data && <>
        <p>主要归属　{data.primaryProject
          ? <Link to={projectPath(data.primaryProject.id)} onClick={() => setOpen(false)}>{data.primaryProject.title}</Link>
          : "未归类"}</p>
        <ReferenceList label="其他项目" targets={data.projects} busy={write.busy}
          renderLink={item => <Link to={projectPath(item.id)} onClick={() => setOpen(false)}>{item.title}</Link>}
          onChange={(id,linked) => change("project",id,linked)} />
        <ReferenceList label="档案成果" targets={data.outcomes} busy={write.busy}
          renderLink={item => <Link to={outcomePath(item.id)}>{item.title} · 验收 v{item.revision}</Link>}
          onChange={(id,linked) => change("outcome",id,linked)} />
      </>}
    </Modal>
  </>;
}

export function ProjectGroupReferences({ labId,projectId }: { labId: string; projectId: string }) {
  const [open, setOpen] = useState(false);
  const mappings = useResearchStore(s => s.mappings);
  const identity = `project-groups:${labId}:${projectId}`;
  const params = { id:labId,projectId };
  const read = useResearchRead(signal => researchApi("projectGroupReferences", { params,signal }),identity,open);
  const write = useReferenceWrite(identity,open,() => {
    read.invalidate();
    void read.refresh();
  });
  return <>
    <Button onClick={() => setOpen(true)}>关联群聊</Button>
    <Modal open={open} title="关联群聊" onCancel={() => setOpen(false)} footer={null} destroyOnClose>
      {read.loading && !read.data && <p role="status">正在核对群聊权限…</p>}
      {(write.error || read.error) && <Alert type="error" message={write.error || read.error}
        action={<Button onClick={read.refresh}>刷新</Button>} />}
      {read.data && <ReferenceList label="群聊" targets={read.data.data} busy={write.busy}
        renderLink={item => {
          const mapping = mappings.find(candidate => candidate.researchConversationId === item.id && candidate.transportStatus === "ready");
          return mapping ? <Link to={`/chat/${encodeURIComponent(mapping.imConversationID)}`}>{item.title}</Link> : item.title;
        }}
        onChange={(targetId,linked) => write.save(() => researchApi("changeProjectGroupReference", {
          params,body:{ targetId,linked },
        }))} />}
    </Modal>
  </>;
}

export function GroupProjectReferences({ groupId }: { groupId: string }) {
  const inLab = useResearchStore(s => s.actor?.spaceKind === "laboratory");
  const read = useResearchRead(signal => researchApi("groupProjectReferences", { params:{ id:groupId },signal }),
    `group-projects:${groupId}`,Boolean(inLab && supportsResearchCollaboration()));
  if (!read.data?.data.length) return null;
  return <section className="project-insight-notes" aria-label="关联项目">
    <h3>关联项目</h3>
    <ul>{read.data.data.map(project => <li key={project.id}><Link to={projectPath(project.id)}>{project.title}</Link></li>)}</ul>
  </section>;
}

const changeLabels: Record<TeamProjectChange["kind"],string> = {
  accepted_outcome:"确认成果",dependency:"依赖与阻碍",deadline:"临近节点",decision:"待决定",progress:"进展记录",
};
const sourceLabels: Record<TeamProjectChange["source"]["kind"],string> = {
  delivery:"交付版本",task:"任务记录",change_proposal:"变更提议",progress_entry:"进展记录",task_event:"任务动态",
  research_record:"研究记录",
};

export function TeamProjectChanges({ labId,projectId,onOpenTask }: {
  labId: string; projectId?: string; onOpenTask: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [markFailed, setMarkFailed] = useState(false);
  const markedSnapshot = useRef<string>();
  const params = { id:labId }, query = { projectId };
  const identity = `project-changes:${labId}:${projectId ?? ""}`;
  const read = useResearchRead(signal => researchApi("teamProjectChanges", { params,query,signal }),
    identity,open,{ poll:false });
  const { capture } = usePersonalOperation(open,identity);
  const result = read.data?.data;
  useEffect(() => {
    if (!open || !result || result.truncated || result.snapshot === markedSnapshot.current) return;
    const { isCurrent } = capture();
    markedSnapshot.current = result.snapshot;
    void researchApi("markTeamProjectChangesViewed", { params:{ id:labId },query:{ projectId },body:{ snapshot:result.snapshot } })
      .then(() => { if (isCurrent()) setMarkFailed(false); })
      .catch(() => { if (isCurrent()) setMarkFailed(true); });
  },[capture,labId,open,projectId,result]);
  const titles = new Map(result?.projects.map(project => [project.id,project.title]));
  const unknown = result?.projects.filter(project => project.progress === "unknown") ?? [];
  const openTask = (id: string) => { setOpen(false); onOpenTask(id); };
  return <>
    <Button onClick={() => { setMarkFailed(false); setOpen(true); }}>查看项目变化</Button>
    <Modal open={open} title="项目变化" onCancel={() => setOpen(false)} footer={null} width={700} destroyOnClose>
      {read.loading && <p role="status">正在核对项目记录…</p>}
      {read.error && <Alert type="error" message={read.error} action={<Button onClick={read.refresh}>重试</Button>} />}
      {result && <>
        <p>{result.since ? `上次查看 ${new Date(result.since).toLocaleString()}` : "首次查看 · 当前可核对的记录"}</p>
        {result.since && <p>已发生的变化按上次查看时间汇总。仍需处理的依赖、日期和待决定事项会继续显示。</p>}
        {result.truncated && <Alert type="warning" message="本次记录较多。可切换至单个项目查看。" />}
        {markFailed && <Alert type="warning" message="本次查看时间暂未保存。" />}
        {!result.changes.length && <p>当前没有可列出的变化或待处理事项。</p>}
        {Object.entries(changeLabels).map(([kind,label]) => {
          const changes = result.changes.filter(change => change.kind === kind);
          return changes.length > 0 && <section className="project-insight-notes" key={kind}>
            <h3>{label}</h3>
            <ul>{changes.map((change,index) => <li key={`${change.taskId}:${change.source.id}:${index}`}>
              <strong>{change.taskTitle}</strong>
              <p>{change.detail}{change.deadline && ` · ${change.deadline.kind === "date"
                ? `${change.deadline.date} (${change.deadline.timezone})` : new Date(change.deadline.at).toLocaleString()}`}</p>
              {!projectId && <small>{change.projectIds.map(id => titles.get(id)).filter(Boolean).join("、")}</small>}
              <Button type="link" size="small" onClick={() => openTask(change.taskId)}>
                {sourceLabels[change.source.kind]}{change.source.revision && ` v${change.source.revision}`}
              </Button>
              {change.source.relatedTaskId && <Button type="link" size="small" onClick={() => openTask(change.source.relatedTaskId!)}>
                查看上游任务
              </Button>}
              {change.at && <small>{new Date(change.at).toLocaleString()}</small>}
            </li>)}</ul>
          </section>;
        })}
        {unknown.length > 0 && <section className="project-insight-notes">
          <h3>近期进展未知</h3>
          <p>近 30 天无可核对的更新记录。</p>
          <ul>{unknown.map(project => <li key={project.id}>{project.title}</li>)}</ul>
        </section>}
      </>}
    </Modal>
  </>;
}
