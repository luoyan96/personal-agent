import { RollbackOutlined } from "@ant-design/icons";
import type { ChatMessageDetails, ProjectMessageNotice, WorkbenchResultReceipt } from "@research-agent-platform/contracts";
import { Button } from "antd";
import { useNavigate } from "react-router-dom";

import { researchApi } from "./api";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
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
  onLocateSource,
}: {
  taskId: string;
  messageId: string;
  kind: ProjectMessageNotice["kind"] | "receipt";
  receipt?: WorkbenchResultReceipt;
  text: string;
  source?: NonNullable<ChatMessageDetails["replyTo"]>;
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
        (!value || ["pending_device", "running"].includes(value.data.workbenchJob?.status ?? "")),
    },
  );
  const task = read.data?.data.id === taskId ? read.data.data : undefined;
  const job = task?.workbenchJob;
  const result = task?.result?.messageId === messageId ? task.result : undefined;
  const isWorkbenchResult = kind === "workbench_result";
  const isWorkbenchFailure = kind === "workbench_failure";
  const delegatedFile = job?.delegation === true || job?.format === "html";
  const legacyFileResult = kind === "result" && !!job && !!result?.sources?.length;
  const automaticDispatch = kind === "receipt" && delegatedFile;
  // The server supplies a summary for the exact automatic submission. Older
  // workbench receipts also use the corresponding task's file grant.
  const simpleResult = legacyFileResult || (isWorkbenchResult && (delegatedFile || !!receipt?.summary));
  const simpleDelivery = isWorkbenchFailure || automaticDispatch || simpleResult;
  // Until the task loads, a dispatch or old workbench receipt can belong to an
  // automatic edit. Delay its task controls so they never flash in that chat.
  const unresolvedDelivery = !task && (kind === "receipt" || isWorkbenchResult);
  const showTaskActions = !simpleDelivery && !unresolvedDelivery;
  const showJobStatus = kind === "receipt" && job && (!automaticDispatch ||
    ["pending_device", "blocked", "cancelled"].includes(job.status));
  const sources = (isWorkbenchResult || legacyFileResult) && !task?.summaryOnly
    ? receipt?.sources ?? result?.sources ?? [] : [];
  const openDeliverySession = simpleResult && !task?.summaryOnly &&
    Boolean(window.electronAPI?.localDsh?.taskOpenDeliverySession);
  const canReview =
    (kind === "result" || kind === "receipt" || kind === "workbench_result") &&
    task &&
    !task.summaryOnly &&
    result &&
    !result.accepted &&
    !result.changesRequested &&
    task.allowedActions.includes("review");
  const showTaskLink = showTaskActions ||
    (task && !task.summaryOnly && (isWorkbenchFailure || (automaticDispatch && job?.status === "blocked")));
  const sourceText =
    source && !source.withdrawn ? source.text.trim().replace(/\s+/g, " ") : "";
  // The project worker prefixes its canonical result with this fixed introduction.
  const body = kind === "result"
    ? text.replace(/^整理好了，你看一下。\r?\n\r?\n/, "")
    : text;
  const workbenchSummary = sources.length ? (job?.format === "html" || !simpleResult
    ? "这份修订稿已经交回来了。" : "文件已交回。")
    : (showTaskActions ? "这次交付已记录，可以打开任务查看。" : "这次交付已记录。");
  const plainSummary = legacyFileResult ? result?.summary || workbenchSummary
    : isWorkbenchResult ? receipt?.summary || workbenchSummary
    : isWorkbenchFailure ? body.replace(/可以打开任务(?:继续处理|查看原因)。$/u, "")
    : kind === "receipt" && !showTaskActions ? body : null;
  const label = kind === "update" ? "任务进展"
    : isWorkbenchResult || legacyFileResult ? "工作台交付"
    : isWorkbenchFailure ? "文件委托未完成"
    : kind === "receipt" && !showTaskActions ? "助理回复"
    : kind === "result" || (kind === "receipt" && result) ? "任务交付"
    : "任务安排";

  return (
    <article className="chat-project-delivery" aria-label={label}>
      {!isWorkbenchResult && showTaskActions && <h3>{task?.title || label}</h3>}
      {plainSummary !== null ? <p className="chat-project-delivery-summary">{plainSummary}</p>
        : body.trim() && <SafeMessageMarkdown text={body} />}
      {showJobStatus && job && <p role="status">
        {automaticDispatch && job.status === "pending_device"
          ? "桌面端在线后会开始处理。" : workbenchJobLabel(job)}
      </p>}
      {receipt?.filesUnavailable && <p role="status">这次提交中有文件暂不可读取。</p>}
      {(sources.length > 0 || openDeliverySession) && <div className="chat-project-delivery-actions">
        {sources.map(({ locator, label }) => (
          <TaskDeliveryDownload key={locator} appearance="receipt" target={{ taskId, kind: "personal" }}
            locator={locator} label={label} />
        ))}
        {openDeliverySession && (
          <Button onClick={() => navigate(nativeWorkbenchDeliveryPath(taskId, messageId))}>
            去工作台查看
          </Button>
        )}
      </div>}
      {source && !source.withdrawn && (
        <button
          type="button"
          className="chat-project-delivery-source"
          aria-label={sourceText ? `定位原消息：${sourceText}` : "定位原消息"}
          title={sourceText || undefined}
          onClick={() =>
            onLocateSource({ messageId: source.messageId, sequence: source.sequence })
          }
        >
          <RollbackOutlined aria-hidden />
          <span>{sourceText || "查看原消息"}</span>
        </button>
      )}
      {read.error && (showTaskActions || kind === "receipt") &&
        <p className="chat-project-delivery-error" role="status">
          {showTaskActions ? "任务状态暂时无法读取" : "暂时无法确认处理进度。"}
        </p>}
      {showTaskLink && <div className="chat-project-delivery-actions">
        <Button
          type={canReview && !sources.length ? "primary" : "default"}
          onClick={() => navigate(workbenchTaskPath(taskId))}
        >
          {canReview ? "查看并验收" : "查看任务"}
        </Button>
        {showTaskActions && task && !task.summaryOnly && !task.personalTodo && (
          <NativeWorkbenchTaskButton target={{ taskId, kind: "personal" }}
            label={isWorkbenchResult ? "查看执行过程" : undefined} />
        )}
      </div>}
    </article>
  );
}
