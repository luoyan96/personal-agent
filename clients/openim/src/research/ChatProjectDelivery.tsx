import { RollbackOutlined } from "@ant-design/icons";
import type {
  ChatMessageDetails,
  LearnedSourceFile,
  ProjectMessageNotice,
  ResearchReadReceipt,
  WorkbenchResultReceipt,
} from "@research-agent-platform/contracts";
import { Button, message } from "antd";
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
  onRevise,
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
  onRevise?: () => void;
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
  const draftKind = kind === "receipt" || isWorkbenchFailure ? kind : undefined;
  const draftRequest = draftKind && !task?.summaryOnly && job?.format === "docx" && job.delegation &&
    job.status === "blocked" && job.failure !== "authority_changed" ? job.requestId : undefined;
  const draftBridge = window.electronAPI?.localDsh?.taskFailedWordDraft;
  const readDraft = (action: "describe" | "reveal" | "recover", version?: number) =>
    draftRequest && draftKind && draftBridge
      ? draftBridge({ taskId, kind: "personal" }, draftRequest, messageId, draftKind, action, ...(version === undefined ? [] : [version]))
      : Promise.resolve(undefined);
  const draftRead = useResearchRead(
    () => readDraft("describe"),
    `project-word-draft:${taskId}:${messageId}:${draftRequest ?? ""}`,
    Boolean(draftRequest && draftBridge),
    { poll: false },
  );
  const draft = draftRead.data;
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
    !draft &&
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
  const canRevise =
    onRevise && isWorkbenchResult && files.length === 1 && !unavailableFiles &&
    /\.(?:docx|pptx|xlsx|pdf|tex|html?)$/iu.test(files[0]!.label) &&
    task?.status !== "cancelled";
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
  const actions = (files.length > 0 || openDeliverySession || showTaskLink || draft) && (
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
      {canRevise && <Button onClick={onRevise}>继续修改</Button>}
      {draft && (
        <Button
          onClick={async () => {
            const located = await readDraft("reveal").catch(() => undefined);
            if (!located) {
              void message.error("这份草稿当前无法定位。");
              void draftRead.refresh();
            }
          }}
        >
          定位本机草稿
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
            ? "预览并决定"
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
          (summary || status || draft || showJobStatus || unavailableFiles || read.error) && (
            <>
              {summary && <p>{summary}</p>}
              {status && <p>{status}</p>}
              {draft && (draft.recommendedVersion
                ? <p role="status">本次委托未完成。建议取回本机第 {draft.recommendedVersion} 版 Word 草稿。</p>
                : <p role="status">本机已保存 Word 草稿「{draft.filename}」。本次委托未完成。</p>)}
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
        {!fileDelivery && !draft && text.trim() && <SafeMessageMarkdown text={text} />}
        {draft?.stopMessage && <p>{draft.stopMessage}</p>}
        {draft?.versions && (
          <details className="chat-project-draft-versions">
            <summary>查看草稿版本和审稿意见</summary>
            <ol>
              {draft.versions.map(({ version, filename, changedParts, issueDifference, issueCounts, review, issues }) => (
                <li key={version}>
                  <strong>第 {version} 版</strong> {filename}
                  <p>{review === "complete" ? `完整审稿记录，${issues.length} 项未解决意见。`
                    : review === "partial" ? `审稿未完成，已核实 ${issues.length} 项意见。` : "尚无可核实的审稿意见。"}</p>
                  {issueCounts && issues.length > 0 && <p>事实与数据 {issueCounts.factual} 项，委托与模板要求 {issueCounts.required} 项，文字与标点 {issueCounts.editorial} 项。</p>}
                  {changedParts && <p>{changedParts.length ? `较上一版修改了第 ${changedParts.join("、")} 段。` : "各段与上一版相同。"}</p>}
                  {issueDifference && <p>本版新增 {issueDifference.added} 项意见，上一版的 {issueDifference.cleared} 项意见未再报告。</p>}
                  {issues.length > 0 && <ul>{issues.map(({ part, correction }, index) => (
                    <li key={index}>第 {part} 段 · {correction}</li>
                  ))}</ul>}
                  <Button onClick={async () => {
                    const saved = await readDraft("recover", version).catch(() => undefined);
                    if (!saved) {
                      void message.error("无法取回这版草稿，请检查原文件和保存位置。");
                      void draftRead.refresh();
                    } else if (!saved.canceled) void message.success("草稿副本已保存。");
                  }} aria-label={`取回第 ${version} 版草稿`}>取回副本</Button>
                </li>
              ))}
            </ol>
          </details>
        )}
        {showDeliveryDetails && (
          <DeliveryDetails label="交付说明">
            <SafeMessageMarkdown text={text} />
          </DeliveryDetails>
        )}
        {result?.reviewComment && (
          <DeliveryDetails label="验收意见">
            <SafeMessageMarkdown text={result.reviewComment} />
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
