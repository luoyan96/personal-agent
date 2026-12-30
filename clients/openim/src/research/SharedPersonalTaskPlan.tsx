import { Alert, Button } from "antd";
import { researchApi } from "./api";
import { ProgressReferenceLink } from "./TaskProgressTimeline";
import { useResearchRead } from "./useResearchRead";
import { useWorkspaceAvailability } from "./useWorkspaceAvailability";

export function SharedPersonalTaskPlan({taskId}: {taskId: string}) {
  const availability=useWorkspaceAvailability(true);
  const enabled=availability.supports(78);
  const read=useResearchRead(signal=>researchApi("personalCollaborationPlan",{params:{id:taskId},signal}),
    `personal-collaboration-plan:${taskId}`,enabled,{poll:false});
  if (!enabled) return null;
  if (read.error) return <Alert type="warning" message="暂时无法核对共享计划" action={<Button size="small" onClick={read.refresh}>重试</Button>} />;
  const plan=read.data?.data;
  if (!plan || !plan.steps.length && !plan.progress.length && !plan.references.length && !plan.timeWindow) return null;
  return <details className="team-task-work-card">
    <summary>转协作时共享的计划与记录</summary>
    {plan.timeWindow && <p>时间范围　{plan.timeWindow.text}{plan.timeWindow.range && `（${plan.timeWindow.range.start} 至 ${plan.timeWindow.range.end}）`}</p>}
    {!!plan.steps.length && <ul aria-label="共享步骤">{plan.steps.map(step=><li key={step.id}>{step.text}{step.dueDate && ` · ${step.dueDate}`}{step.completed && " · 已完成"}</li>)}</ul>}
    {!!plan.references.length && <ul aria-label="共享材料链接">{plan.references.map((reference,index)=><li key={index}><ProgressReferenceLink reference={reference} /></li>)}</ul>}
    {!!plan.progress.length && <ul aria-label="共享历史进展">{plan.progress.map((entry,index)=><li key={index}><time dateTime={entry.updatedAt}>{entry.updatedAt.slice(0,10)}</time> {entry.text}</li>)}</ul>}
  </details>;
}
