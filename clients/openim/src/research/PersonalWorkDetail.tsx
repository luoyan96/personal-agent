import { Alert, App, Button, Input, Select } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import type { PersonalWorkTask } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";
import { usePersonalOperation } from "./usePersonalOperation";
import { useWorkspaceConversation, workspaceApi } from "./workspace-api";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { TaskExecutionRecords } from "./TaskExecutionRecords";
import { TaskResultReview } from "./TaskResultReview";

import { workspaceStatusLabel, workspaceMemberLabel } from "./workspace-labels";
export { workspaceStatusLabel, workspaceMemberLabel } from "./workspace-labels";

export function PersonalWorkDetail({
  taskId,
  onChanged,
  embedded,
}: {
  taskId: string;
  onChanged: () => Promise<void>;
  /** Inside the task work page the title and status already sit above. */
  embedded?: boolean;
}) {
  const actor = useResearchStore((s) => s.actor);
  const read = useResearchRead(
    () => workspaceApi.task(taskId),
    `personal-work:${taskId}`,
    !!actor,
  );
  const operation = usePersonalOperation(true, `personal-work:${taskId}`),
    openConversation = useWorkspaceConversation();
  const contacts = useResearchStore((s) => s.contacts),
    { modal } = App.useApp();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [result, setResult] = useState(""),
    [agentId, setAgentId] = useState(""),
    [inviteId, setInviteId] = useState("");
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    inFlight.current = false;
    setBusy(false);
    setError("");
    setNotice("");
    setResult("");
    setAgentId("");
    setInviteId("");
  }, [operation.scope]);
  const task = read.data?.data;
  const command = async (call: () => Promise<unknown>, success: string) => {
    if (inFlight.current || !task) return;
    const { isCurrent } = operation.capture();
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await call();
      if (!isCurrent()) return;
      await read.refresh();
      if (!isCurrent()) return;
      await onChanged();
      if (isCurrent()) setNotice(success);
    } catch (failure) {
      if (isCurrent())
        setError(
          failure instanceof Error ? failure.message : "操作未完成，请稍后重试。",
        );
    } finally {
      if (isCurrent()) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  };
  const confirm = (
    title: string,
    content: string,
    action: () => Promise<unknown>,
    success: string,
  ) => {
    const { isCurrent } = operation.capture();
    modal.confirm({
      title,
      content,
      onOk: () => (isCurrent() ? command(action, success) : undefined),
    });
  };
  if (!task)
    return (
      <section className="workspace-task-detail">
        {read.error ? (
          <Alert
            type="error"
            message={read.error}
            action={<Button onClick={read.refresh}>重试</Button>}
          />
        ) : (
          <p role="status">正在读取任务…</p>
        )}
      </section>
    );
  const allowed = (name: PersonalWorkTask["allowedActions"][number]) =>
    task.allowedActions.includes(name);
  const eligible = contacts
    .map((c) => c.contact)
    .filter((c) => c.allowedActions.includes("chat") && (c.identity.kind==='human'||
      c.identity.kind==='personal_agent'&&c.identity.ownerMemberId===actor?.member.id&&!c.agentRuntime));
  const agents = contacts.map(item=>item.contact).filter(
    (c) =>
      c.identity.kind === "personal_agent" && c.allowedActions.includes('chat') &&
      (task.conversationId||c.identity.ownerMemberId===actor?.member.id) &&
      !c.agentRuntime &&
      task.participants.some((p) => p.contactId === c.id && p.status === "accepted"),
  );
  return (
    <section className="workspace-task-detail" aria-label="任务详情">
      {!embedded && (
        <header>
          <span className="workspace-eyebrow">个人协作任务</span>
          <h2>{task.title}</h2>
          <span className="workspace-status">
            {task.result?.changesRequested
              ? "待修改"
              : workspaceStatusLabel[task.status] || "查看当前状态"}
          </span>
        </header>
      )}
      {!embedded &&
        (task.summaryOnly ? (
          <p className="workspace-task-goal">
            接受任务后可查看获准目标与结果。
          </p>
        ) : (
          <div className="workspace-task-goal">
            <SafeMessageMarkdown text={task.goal || "尚未填写目标"} />
          </div>
        ))}
      {!embedded && <TaskExecutionRecords taskId={taskId} scope="personal" label="查看任务链" showChain refreshKey={String(task.version)} />}
      <h3>负责人和成员</h3>
      <div className="workspace-member-list">
        <p>
          <strong>{task.owner.displayName}</strong>
          <span className="workspace-kind">负责人</span>
        </p>
        {task.participants
          .filter((p) => p.contactId !== task.owner.contactId)
          .map((p) => (
            <p key={p.contactId}>
              <span>{p.displayName}</span>
              <span
                className={`workspace-kind ${p.kind === "agent" ? "agent" : "human"}`}
              >
                {p.kind === "agent" ? "Agent" : "个人"}
              </span>
              <small>{workspaceMemberLabel[p.status]}</small>
            </p>
          ))}
      </div>
      {task.result && !embedded && (
        <section className="workspace-result">
          <h3>
            {task.result.changesRequested
              ? "已退回，待修改"
              : task.result.accepted
              ? "已验收结果"
              : "待核对结果"}
          </h3>
          <SafeMessageMarkdown text={task.result.summary} />
        </section>
      )}
      {(error || notice) && (
        <Alert type={error ? "error" : "info"} message={error || notice} />
      )}
      <div className="workspace-card-actions">
        {task.sourceConversationId &&
          !task.summaryOnly &&
          task.sourceConversationId !== task.conversationId && (
            <Button
              disabled={busy}
              onClick={async () => {
                const { isCurrent } = operation.capture();
                try {
                  await openConversation(task.sourceConversationId!, isCurrent);
                } catch (error) {
                  if (isCurrent())
                    setError(
                      error instanceof Error
                        ? error.message
                        : "来源对话暂不可用，请重试。",
                    );
                }
              }}
            >
              返回需求对话
            </Button>
          )}
        {allowed("activate") && (
          <Button
            type="primary"
            disabled={busy}
            onClick={() =>
              confirm(
                "确认这项协作安排？",
                "协作者可以在任务列表查看邀请，承接后阅读获准的目标与结果。",
                () =>
                  researchApi("activatePersonalWorkTask", {
                    params: { id: task.id },
                    body: { expectedVersion: task.version },
                  }),
                "安排已确认，请按实际任务状态继续处理。",
              )
            }
          >
            确认安排
          </Button>
        )}
        {(["accept", "decline"] as const).map(
          (decision) =>
            allowed(decision) && (
              <Button
                key={decision}
                type={decision === "accept" ? "primary" : "default"}
                loading={busy}
                onClick={() =>
                  void command(
                    () =>
                      researchApi("decidePersonalWorkTask", {
                        params: { id: task.id },
                        body: { expectedVersion: task.version, decision },
                      }),
                    decision === "accept"
                      ? "已接受任务。"
                      : "已拒绝任务。",
                  )
                }
              >
                {decision === "accept" ? "接受任务" : "拒绝"}
              </Button>
            ),
        )}
        {task.conversationId && !task.summaryOnly && (
          <Button
            disabled={busy}
            onClick={async () => {
              const { isCurrent } = operation.capture();
              try {
                await openConversation(task.conversationId!, isCurrent);
              } catch (e) {
                if (isCurrent())
                  setError(e instanceof Error ? e.message : "暂不能打开聊天。");
              }
            }}
          >
            返回任务聊天
          </Button>
        )}
      </div>
      {(allowed("run") ||
        allowed("submit") ||
        allowed("invite") ||
        (!embedded && allowed("review"))) && (
        <details className="workspace-task-more">
          <summary>任务操作</summary>
          <div className="workspace-task-form">
            {allowed("run") && (
              <section>
                <h3>请 Agent 处理</h3>
                <p className="workspace-muted">
                  将当前完整目标交给你选定的站内 Agent，使用你的模型。协作成果可在任务中单独提交。
                </p>
                <Select
                  aria-label="执行任务的 Agent"
                  value={agentId || undefined}
                  placeholder="选择已加入的 Agent"
                  options={agents.map((c) => ({ value: c.id, label: c.displayName }))}
                  onChange={setAgentId}
                />
                <Button
                  disabled={busy || !agentId}
                  onClick={() =>
                    confirm(
                      "提交任务给这个 Agent？",
                      "模型将使用本次任务目标；不会自动转发到外部 Agent 或执行工具。",
                      () =>
                        researchApi("runPersonalWorkTask", {
                          params: { id: task.id },
                          body: {
                            expectedVersion: task.version,
                            agentContactId: agentId,
                          },
                        }),
                      "已提交，等待 Agent 的真实回复。",
                    )
                  }
                >
                  提交处理
                </Button>
              </section>
            )}
            {allowed("submit") &&
              (!embedded || !window.electronAPI?.localDsh?.taskStageDelivery) && (
                <section>
                  <h3>分享这一版成果</h3>
                  <Input.TextArea
                    aria-label="任务结果"
                    placeholder="说说做了什么、得到什么结果，还有哪里需要讨论。"
                    rows={3}
                    maxLength={8000}
                    value={result}
                    disabled={busy}
                    onChange={(e) => setResult(e.target.value)}
                  />
                  <Button
                    disabled={busy || !result.trim()}
                    onClick={() =>
                      void command(
                        () =>
                          researchApi("submitPersonalWorkResult", {
                            params: { id: task.id },
                            body: { expectedVersion: task.version, text: result },
                          }),
                        "结果已提交，等待验收。",
                      )
                    }
                  >
                    提交结果
                  </Button>
                </section>
              )}
            {!embedded &&
              allowed("review") &&
              !task.result?.changesRequested &&
              (task.result?.messageId||task.result?.deliverableId) && (
                <TaskResultReview target={{kind:'personal',taskId:task.id}} taskVersion={task.version}
                  messageId={task.result?.messageId} personalDeliveryId={task.result?.deliverableId}
                  supportsComment={task.fileDeliverySupported} onChanged={async()=>{await read.refresh();await onChanged();}} />
              )}
            {allowed("invite") && (
              <section>
                <h3>邀请其他联系人</h3>
                <Select
                  aria-label="任务邀请联系人"
                  value={inviteId || undefined}
                  options={eligible
                    .filter(
                      (c) =>
                        !task.participants.some(
                          (p) =>
                            p.contactId === c.id &&
                            ["accepted", "invited"].includes(p.status),
                        ),
                    )
                    .map((c) => ({ value: c.id, label: c.displayName }))}
                  placeholder="选择已添加的联系人"
                  onChange={setInviteId}
                />
                <Button
                  disabled={busy || !inviteId}
                  onClick={() =>
                    void command(
                      () =>
                        researchApi("invitePersonalWorkContact", {
                          params: { id: task.id },
                          body: { expectedVersion: task.version, contactId: inviteId },
                        }),
                      "邀请已提交，对方仍需同意。",
                    )
                  }
                >
                  邀请
                </Button>
              </section>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
