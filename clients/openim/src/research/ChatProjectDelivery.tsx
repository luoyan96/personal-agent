import { RollbackOutlined } from "@ant-design/icons";
import type {
  ChatMessageDetails,
  LearnedSourceFile,
  ProjectMessageNotice,
  ResearchReadReceipt,
  WorkbenchResultReceipt,
} from "@research-agent-platform/contracts";
import { Button } from "antd";
import { useNavigate } from "react-router-dom";

import { researchApi } from "./api";
import { DeliveryReferences } from "./DeliveryReferences";
import { DeliveryDetails, DeliverySummary } from "./DeliverySummary";
import { learnedDeliveryReferences } from "./delivery-references";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
import { ResearchReadSummary } from "./ResearchReadSummary";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { TaskDeliveryDownload } from "./TaskDeliveryDownload";
import { useResearchRead } from "./useResearchRead";
import { workbenchJobLabel } from "./workbench-job-status";
import { nativeWorkbenchDeliveryPath, workbenchTaskPath } from "./workbench-links";
import "./chat-project-delivery.scss";

export function ChatProjectDelivery({
  taskId,
  messageId,
  kind,
  receipt,
  text,
  source,
  learnedSources,
  libraryRead,
  onLocateSource,
}: {
  taskId: string;
  messageId: string;
  kind: ProjectMessageNotice["kind"] | "receipt";
  receipt?: WorkbenchResultReceipt;
  text: string;
  source?: NonNullable<ChatMessageDetails["replyTo"]>;
  learnedSources?: LearnedSourceFile[];
  libraryRead?: ResearchReadReceipt;
  onLocateSource: (source: { messageId: string; sequence: number }) => void;
}) {
  const navigate = useNavigate();
  const read = useResearchRead(
    (signal) => researchApi("personalWorkTask", { params: { id: taskId }, signal }),
    `project-delivery:${taskId}`,
    true,
    {
      poll: (value) =>
        kind === "receipt" &&
        (!value ||
          ["pending_device", "running"].includes(
            value.data.workbenchJob?.status ?? "",
          )),
    },
  );
  const task = read.data?.data.id === taskId ? read.data.data : undefined;
  const job = task?.workbenchJob;
  const result = task?.result?.messageId === messageId ? task.result : undefined;
  const isWorkbenchResult = kind === "workbench_result";
  const isWorkbenchFailure = kind === "workbench_failure";
  // An exact receipt with an empty list can mean its original was revoked.
  // Older servers lack exact receipts. A current grant is safe when its message matches.
  const files =
    !task?.summaryOnly && !isWorkbenchFailure
      ? receipt?.sources ?? result?.sources ?? []
      : [];
  const fileDelivery = isWorkbenchResult || files.length > 0;
  const automaticDispatch =
    kind === "receipt" && (job?.delegation || job?.format === "html");
  const showJobStatus =
    kind === "receipt" &&
    job &&
    !result &&
    (!automaticDispatch ||
      job.authorizationRequired ||
      ["pending_device", "running", "blocked", "cancelled"].includes(job.status));
  const openDeliverySession =
    files.length > 0 &&
    job?.format &&
    (isWorkbenchResult || (kind === "result" && job.format !== "html")) &&
    Boolean(window.electronAPI?.localDsh?.taskOpenDeliverySession);
  const canReview =
    (kind === "result" || kind === "receipt" || kind === "workbench_result") &&
    task &&
    !task.summaryOnly &&
    result &&
    !result.accepted &&
    !result.changesRequested &&
    task.allowedActions.includes("review");
  const showTaskLink =
    canReview ||
    kind === "decision" ||
    kind === "update" ||
    kind === "result" ||
    (task &&
      !task.summaryOnly &&
      (fileDelivery ||
        isWorkbenchFailure ||
        (kind === "receipt" &&
          (!automaticDispatch ||
            job?.status === "blocked" ||
            job?.authorizationRequired))));
  const showWorkbenchDetails =
    task &&
    !task.summaryOnly &&
    !task.personalTodo &&
    !openDeliverySession &&
    !automaticDispatch &&
    !isWorkbenchFailure;
  const sourceText =
    source && !source.withdrawn ? source.text.trim().replace(/\s+/g, " ") : "";
  const knownStatus = result?.accepted
    ? "已验收。"
    : result?.changesRequested
    ? "已提出修改意见。"
    : canReview
    ? "待你验收。"
    : undefined;
  const recordedSummary = receipt?.summary;
  const filenameOnlySummary = files.some(
    ({ label }) =>
      recordedSummary === `「${label.slice(0, 125)}」已交回，可以下载查看。`,
  );
  const unavailableFiles = receipt?.filesUnavailable === true;
  const summary =
    fileDelivery && !unavailableFiles && !filenameOnlySummary
      ? recordedSummary
      : undefined;
  const status =
    knownStatus ??
    (fileDelivery && !summary && !unavailableFiles
      ? files.length
        ? "文件已交付。"
        : "交付已记录。"
      : undefined);
  const showDeliveryDetails =
    fileDelivery &&
    !unavailableFiles &&
    text.trim() &&
    text !== summary &&
    (text !== recordedSummary || !filenameOnlySummary);
  const label =
    kind === "update"
      ? "任务进展"
      : isWorkbenchResult
      ? "工作台交付"
      : isWorkbenchFailure
      ? "文件委托未完成"
      : kind === "result" || fileDelivery || (kind === "receipt" && result)
      ? "任务交付"
      : kind === "receipt" && !showTaskLink
      ? "助理回复"
      : "任务安排";
  const references = learnedDeliveryReferences(
    learnedSources ?? result?.learnedSources,
  );
  const actions = (files.length > 0 || openDeliverySession || showTaskLink) && (
    <>
      {files.map(({ locator, label }) => (
        <TaskDeliveryDownload
          key={locator}
          appearance="receipt"
          target={{ taskId, kind: "personal" }}
          locator={locator}
          label={label}
        />
      ))}
      {openDeliverySession && (
        <Button
          onClick={() => navigate(nativeWorkbenchDeliveryPath(taskId, messageId))}
        >
          去工作台查看
        </Button>
      )}
      {showTaskLink && (
        <Button
          type={canReview && !files.length ? "primary" : "default"}
          onClick={() => navigate(workbenchTaskPath(taskId))}
        >
          {canReview
            ? "查看并验收"
            : job?.authorizationRequired && kind === "receipt"
            ? "确认授权"
            : "查看任务"}
        </Button>
      )}
    </>
  );

  return (
    <article className="chat-project-delivery" aria-label={label}>
      <DeliverySummary
        title={
          !fileDelivery &&
          !isWorkbenchFailure &&
          showTaskLink && <h3>{task?.title || label}</h3>
        }
        actions={actions}
        status={
          (summary || status || showJobStatus || unavailableFiles || read.error) && (
            <>
              {summary && <p>{summary}</p>}
              {status && <p>{status}</p>}
              {showJobStatus && (
                <p role="status">
                  {job.status === "running" && !job.authorizationRequired
                    ? "工作台正在处理。"
                    : workbenchJobLabel(job)}
                </p>
              )}
              {unavailableFiles && <p role="status">这次提交中有文件暂不可读取。</p>}
              {read.error && <p role="status">任务状态暂时无法读取。</p>}
            </>
          )
        }
      >
        {!fileDelivery && text.trim() && <SafeMessageMarkdown text={text} />}
        {showDeliveryDetails && (
          <DeliveryDetails label="交付说明">
            <SafeMessageMarkdown text={text} />
          </DeliveryDetails>
        )}
        {libraryRead ? (
          <ResearchReadSummary read={libraryRead} references={references} />
        ) : (
          <DeliveryReferences groups={references} />
        )}
        {source && !source.withdrawn && (
          <DeliveryDetails label="原消息">
            <button
              type="button"
              className="chat-project-delivery-source"
              aria-label={sourceText ? `定位原消息：${sourceText}` : "定位原消息"}
              title={sourceText || undefined}
              onClick={() =>
                onLocateSource({
                  messageId: source.messageId,
                  sequence: source.sequence,
                })
              }
            >
              <RollbackOutlined aria-hidden />
              <span>{sourceText || "查看原消息"}</span>
            </button>
          </DeliveryDetails>
        )}
        {showWorkbenchDetails && (
          <DeliveryDetails label="处理过程">
            <NativeWorkbenchTaskButton
              target={{ taskId, kind: "personal" }}
              label="打开工作台"
            />
          </DeliveryDetails>
        )}
      </DeliverySummary>
    </article>
  );
}
