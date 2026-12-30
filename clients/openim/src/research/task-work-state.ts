import type { DeliverableModel, PersonalWorkTask, TaskModel, TaskStatus } from "@research-agent-platform/contracts";
import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { taskStateLabels, workspaceStatusLabel } from "./workspace-labels";

/** Derive review and completion state from actual service receipts. */
export function taskWorkState(
  kind: TaskTarget["kind"],
  serviceStatus: TaskStatus | PersonalWorkTask["status"] | "",
  deliveries: DeliverableModel[],
  personalResult: PersonalWorkTask["result"] | undefined,
  actions: string[],
  completionMode?: TaskModel["completionMode"],
) {
  const hasServerDelivery = deliveries.length > 0 || Boolean(personalResult);
  const latestDelivery = deliveries.reduce<(typeof deliveries)[number] | undefined>(
    (latest, item) => (!latest || item.revision > latest.revision ? item : latest),
    undefined,
  );
  const latestAccepted = deliveries
    .filter((item) => item.review?.decision === "accepted")
    .reduce<(typeof deliveries)[number] | undefined>(
      (latest, item) => (!latest || item.revision > latest.revision ? item : latest),
      undefined,
    );
  const completed = serviceStatus === "completed" || serviceStatus === "cancelled";
  const awaitingReview = ["in_review", "awaiting_review"].includes(serviceStatus);
  const statusLabel =
    serviceStatus === "completed" && kind === "research"
      ? completionMode === "direct" ? "已完成"
        : latestDelivery?.review?.decision === "accepted" ? "已验收" : "已结束 · 验收记录待核对"
      : kind === "personal"
      ? serviceStatus === "cancelled"
        ? workspaceStatusLabel.cancelled
        : personalResult?.changesRequested
        ? "待修改"
        : personalResult?.accepted
        ? "已验收"
        : workspaceStatusLabel[serviceStatus] || serviceStatus
      : (taskStateLabels as Partial<Record<string, string>>)[serviceStatus] || serviceStatus;
  const reviewMessageId =
    actions.includes("review") && !personalResult?.changesRequested
      ? personalResult?.messageId
      : undefined;
  const reviewPersonalDeliveryId=actions.includes('review')&&!personalResult?.changesRequested?personalResult?.deliverableId:undefined;
  const reviewDelivery =
    awaitingReview && actions.includes("review") && !latestDelivery?.review
      ? latestDelivery
      : undefined;
  const currentResult = reviewDelivery || (reviewMessageId||reviewPersonalDeliveryId ? personalResult : undefined);
  const returnedDelivery = serviceStatus === "changes_requested" &&
    latestDelivery?.review?.decision === "changes_requested" ? latestDelivery : undefined;
  const returnedResult = returnedDelivery || (personalResult?.changesRequested ? personalResult : undefined);
  return {
    hasServerDelivery, latestDelivery, latestAccepted, completed, awaitingReview,
    statusLabel, reviewMessageId, reviewPersonalDeliveryId, reviewDelivery, currentResult, returnedDelivery, returnedResult,
  };
}
