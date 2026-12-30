import { Alert, Button, Input, Modal } from "antd";
import { useRef, useState } from "react";
import { researchApi } from "./api";
import { usePersonalOperation } from "./usePersonalOperation";
import { supportsTeamCoordination } from "./service-version";
import { useProjectInsights } from "./AssistantProgressSettings";
import { AssistedReviewPanel } from "./ProjectInsights";
import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";

/** Keep the exact result and task versions beside the result being reviewed. */
export function TaskResultReview({
  target,
  taskVersion,
  messageId,
  personalDeliveryId,
  delivery,
  onChanged,
  supportsComment = true,
  criteria,
  reviewSessionId,
}: {
  target: TaskTarget;
  taskVersion: number;
  messageId?: string | null;
  personalDeliveryId?: string | null;
  delivery?: { id: string; version: number; revision: number };
  onChanged: () => Promise<void>;
  supportsComment?: boolean;
  criteria?: string;
  reviewSessionId?: string;
}) {
  const [decision, setDecision] = useState<"accept" | "request_changes">();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const flight = useRef(false);
  const projectInsights = useProjectInsights();
  const operation = usePersonalOperation(
    true,
    `review:${target.kind}:${target.taskId}:${
      personalDeliveryId || messageId || delivery?.id
    }:${taskVersion}`,
  );
  const teamReview = target.kind === "research" && delivery;
  const stagedReview = Boolean(teamReview && supportsTeamCoordination());
  const requiresComment = Boolean(teamReview && !stagedReview);
  const accept = decision === "accept";
  const actionLabel = accept ? "确认验收" : "退回修改";
  const openReview = (next: NonNullable<typeof decision>) => {
    setError("");
    setDecision(next);
  };
  const review = async () => {
    if (!decision || flight.current || (requiresComment && !comment.trim()) ||
      (stagedReview && !reviewSessionId)) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      if (target.kind === "personal" && (personalDeliveryId||messageId))
        await researchApi("reviewPersonalWorkResult", {
          params: { id: target.taskId },
          body: {
            expectedVersion: taskVersion,
            ...(personalDeliveryId?{deliverableId:personalDeliveryId}:{messageId:messageId!}),
            decision,
            ...(supportsComment && comment.trim() ? { comment: comment.trim() } : {}),
          },
        });
      else if (delivery)
        await researchApi("review", {
          params: { id: delivery.id },
          body: {
            expectedVersion: delivery.version,
            expectedTaskVersion: taskVersion,
            revision: delivery.revision,
            ...(reviewSessionId ? { reviewSessionId } : {}),
            decision: accept ? "accepted" : "changes_requested",
            comment: comment.trim(),
          },
        });
      if (isCurrent()) await onChanged();
      if (isCurrent()) {
        setComment("");
        setDecision(undefined);
      }
    } catch (failure) {
      if (isCurrent())
        setError(failure instanceof Error ? failure.message : "审阅未完成，请重试。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const begin = async () => {
    if (!teamReview || flight.current) return;
    const { isCurrent } = operation.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await researchApi("beginTeamReview", {
        params: { id: teamReview.id },
        body: { expectedVersion: teamReview.version, expectedTaskVersion: taskVersion, revision: teamReview.revision },
      });
      if (isCurrent()) await onChanged();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "无法开始审阅，请刷新后核对当前版本。");
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  if (teamReview) return (
    <section className="team-task-review-decision" aria-label="验收决定">
      <h3 className="team-task-module-title">验收决定</h3>
      {criteria && <div className="team-task-criteria" aria-label="验收标准">
        <strong>验收标准</strong>
        <p className="whitespace-pre-wrap">{criteria}</p>
      </div>}
      {stagedReview && !reviewSessionId ? <>
        <Button type="primary" loading={busy} onClick={() => void begin()}>开始审阅 v{teamReview.revision}</Button>
        {error && <Alert type="error" message={error} action={<Button onClick={() => void onChanged()}>读取当前版本</Button>} />}
      </> : <>
      {stagedReview && <p>正在审阅 v{teamReview.revision}</p>}
      {projectInsights && reviewSessionId && <AssistedReviewPanel key={reviewSessionId} id={teamReview.id} binding={{
        taskVersion, deliveryVersion: teamReview.version, revision: teamReview.revision, reviewSessionId,
      }} />}
      <label className="task-review-comment">审阅意见{requiresComment ? "（必填）" : "（选填）"}
        <Input.TextArea value={comment} rows={3} maxLength={8000} disabled={busy} onChange={(event) => setComment(event.target.value)} placeholder="请记录核对结果或需要修改的内容" />
      </label>
      <div className="team-task-review-actions">
        <Button disabled={busy || (requiresComment && !comment.trim())} onClick={() => openReview("request_changes")}>退回修改</Button>
        <Button type="primary" disabled={busy || (requiresComment && !comment.trim())} onClick={() => openReview("accept")}>通过 v{teamReview.revision}</Button>
      </div>
      <Modal title={accept ? `验收 v${teamReview.revision}` : `退回 v${teamReview.revision}`}
        open={Boolean(decision)} okText={actionLabel} cancelText="取消" onOk={review}
        onCancel={() => { if (!flight.current) setDecision(undefined); }} confirmLoading={busy} closable={!busy}
        keyboard={!busy} maskClosable={false} okButtonProps={{ disabled: requiresComment && !comment.trim() }} cancelButtonProps={{ disabled: busy }}>
        {comment && <p>{comment}</p>}
        {error && <p className="task-review-error" role="alert">{error}</p>}
      </Modal>
      </>}
    </section>
  );
  return (
    <section className="task-result-review" aria-label="验收当前结果">
      <Button
        type="primary"
        disabled={busy}
        onClick={() => openReview("accept")}
      >
        验收通过
      </Button>
      <Button
        disabled={busy}
        onClick={() => openReview("request_changes")}
      >
        退回修改
      </Button>
      <Modal
        title={accept ? "验收当前版本" : "退回当前版本"}
        open={Boolean(decision)}
        okText={actionLabel}
        cancelText="取消"
        onOk={review}
        onCancel={() => { if (!flight.current) setDecision(undefined); }}
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        maskClosable={false}
        okButtonProps={{ disabled: requiresComment && !comment.trim() }}
        cancelButtonProps={{ disabled: busy }}
        destroyOnClose
      >
        {supportsComment ? (
          <label className="task-review-comment">
            {accept ? "验收意见" : "修改意见"}
            {!requiresComment && "（选填）"}
            <Input.TextArea
              value={comment}
              placeholder={accept ? "哪些内容达到了验收要求？" : "请说明需要修改的具体问题"}
              onChange={(event) => setComment(event.target.value)}
              disabled={busy}
              required={requiresComment}
              rows={3}
              maxLength={8000}
            />
          </label>
        ) : (
          <p>{accept ? "确认验收当前展示的成果。" : "退回后可以在任务聊天里补充修改意见。"}</p>
        )}
        {error && <p className="task-review-error" role="alert">{error}</p>}
      </Modal>
    </section>
  );
}
