import type { ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { AssistantProgressScope } from "./AssistantProgressSettings";
import { DeliveryDetails } from "./DeliverySummary";
import { TaskExploration } from "./TaskExploration";

export function PersonalTodoDetails({ taskId, showSettings, executionRecords, children }: {
  taskId: string;
  showSettings: boolean;
  executionRecords: ReactNode;
  children?: ReactNode;
}) {
  const [params] = useSearchParams();
  const open = params.get("chain") === "1" && params.get("task") === taskId;
  return <DeliveryDetails key={taskId} label="待办详情" open={open}>
    {children}
    {showSettings && <>
      <TaskExploration taskId={taskId} />
      <DeliveryDetails label="助理通知设置"><AssistantProgressScope kind="personal_task" id={taskId} /></DeliveryDetails>
    </>}
    {executionRecords}
  </DeliveryDetails>;
}
