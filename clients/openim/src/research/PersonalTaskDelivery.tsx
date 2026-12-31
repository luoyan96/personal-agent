import type { PersonalWorkTask } from "@research-agent-platform/contracts";
import type { ReactNode } from "react";
import { Alert } from "antd";
import { DeliveryReferences } from "./DeliveryReferences";
import { learnedDeliveryReferences } from "./delivery-references";
import { DeliveryDetails, DeliverySummary } from "./DeliverySummary";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { deliveryDisplaySummary } from "./task-delivery-command";
import { TaskDeliveryDownload } from "./TaskDeliveryDownload";
import "./personal-task-delivery.scss";

export function PersonalTaskDelivery({ taskId, result, title, actions, reviewActions }: {
  taskId: string;
  result: NonNullable<PersonalWorkTask["result"]>;
  title?: string;
  actions?: ReactNode;
  reviewActions?: ReactNode;
}) {
  const files = result.sources ?? [];
  const summary = deliveryDisplaySummary(result.summary).trim();
  const summaryBody = summary && <SafeMessageMarkdown className="task-review-prose" text={summary} />;
  const reviewComment = result.reviewComment && <SafeMessageMarkdown text={result.reviewComment} />;
  const groups = learnedDeliveryReferences(result.learnedSources);
  return <div className="personal-task-delivery">
    <DeliverySummary title={title}
      actions={files.length > 0 || actions || reviewActions ? <>
        {files.length > 0 && <div className="personal-task-delivery-files">
          {files.map((file, index) => (
            <TaskDeliveryDownload key={`${file.locator}:${index}`} target={{ kind: "personal", taskId }}
              appearance="attachment" label={file.label} locator={file.locator} />
          ))}
        </div>}
        {actions}
        {reviewActions}
      </> : undefined}
      status={result.changesRequested && reviewComment &&
        <Alert type="warning" message="修改意见" description={reviewComment} />}
    >
      {files.length && summaryBody ? <DeliveryDetails label="交付说明">{summaryBody}</DeliveryDetails> : summaryBody}
      {!result.changesRequested && reviewComment && <DeliveryDetails label="审阅意见">{reviewComment}</DeliveryDetails>}
      <DeliveryReferences groups={groups} />
    </DeliverySummary>
  </div>;
}
