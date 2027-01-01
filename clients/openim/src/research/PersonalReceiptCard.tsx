import { Button, Modal } from "antd";
import { useLayoutEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { AgentTurn, PersonalAssistantReceipt } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { usePersonalOperation } from "./usePersonalOperation";
import { PersonalAssistantPanel } from "./PersonalAssistantPanel";
import { personalDueLabel } from "./personal-time";
import { CreatedAgentChatButton } from "./CreatedAgentChatButton";
import { AssistantWorkTaskButton } from "./AssistantWorkTaskButton";
import { workbenchJobLabel } from "./workbench-job-status";
import { workbenchTaskPath } from "./workbench-links";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
import { ChatTeamTreePreview } from "./ChatTeamTreePreview";

function DelegateCard({ receipt }: { receipt: Extract<PersonalAssistantReceipt, { kind: "delegate" }> }) {
  const read = useResearchRead(() => researchApi("chatTurn", { params: { id: receipt.turnId } }), `delegated:${receipt.conversationId}:${receipt.turnId}`);
  const turn = read.data?.data;
  const verified = !!turn && turn.conversationId === receipt.conversationId && turn.inputMessageId === receipt.messageId;
  const status = verified && turn ? ({ queued: "等待 Agent 回复", running: "Agent 正在回复", succeeded: "Agent 已回复", waiting_input: "还需补充信息", unavailable: "回复服务暂不可用", failed: "本次回复失败", interrupted: "本次回复已中断", cancelled: "本次回复已取消" }[turn.status]) : receipt.status === "unavailable" ? "回复服务暂不可用" : "已安排，等待回复";
  return <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
    <p>已将本次需求安排给 <strong>{receipt.displayName}</strong>。</p>
    <p className="text-xs text-slate-600">{status}。可以打开对话继续讨论。</p>
    {read.error && <p className="text-xs text-amber-800">当前回复状态未能核对：{read.error}</p>}
    <CreatedAgentChatButton created={receipt} delegated />
    <AssistantWorkTaskButton conversationId={receipt.conversationId} turnId={receipt.turnId} />
    <details className="text-xs text-slate-500"><summary>安排详情</summary><p>当前需求已保存到该 Agent 的稳定私聊。此安排最多使用剩余 {receipt.budget.maxTokens} Token / {receipt.budget.maxSeconds} 秒，不另增本轮预算。</p></details>
  </div>;
}

export function WorkTaskReceipt({ taskId, poll = true }: { taskId: string; poll?: boolean }) {
  const navigate = useNavigate();
  const { scope } = usePersonalOperation(true, `work-receipt:${taskId}`);
  const read = useResearchRead(() => researchApi("personalWorkTask", { params: { id: taskId } }), `work-receipt:${taskId}`, true, { poll: poll ? undefined : false });
  const task = read.data?.data.id === taskId ? read.data.data : undefined;
  const job = task?.workbenchJob;
  const requestId = job?.requestId, jobStatus = job?.status;
  const authorizationRequired = job?.authorizationRequired, failure = job?.failure;
  const [claimed, setClaimed] = useState<{ scope: string; requestId: string }>();
  const sameClaim = claimed?.scope === scope && claimed.requestId === requestId;
  useLayoutEffect(() => {
    setClaimed(previous => {
      if (authorizationRequired || failure || (jobStatus && jobStatus !== "running" && jobStatus !== "pending_device")) return undefined;
      const same = previous?.scope === scope && (requestId === undefined || previous.requestId === requestId);
      if (requestId && jobStatus === "running") return same ? previous : { scope, requestId };
      return same ? previous : undefined;
    });
  }, [scope, requestId, jobStatus, authorizationRequired, failure]);
  const jobLabel = job && (sameClaim && jobStatus === "pending_device" && !authorizationRequired && !failure
    ? "等待工作台回传进度或文件" : workbenchJobLabel(job));
  const awaitingMember = task?.participants.some(person => person.status === "invited");
  const hasHumanCollaborator = task?.participants.some(person =>
    person.kind === "human" && person.contactId !== task.owner.contactId,
  );
  const automaticDispatch = job?.delegation || job?.format === "html";
  const showWorkActions = !automaticDispatch || authorizationRequired || job?.status === "blocked";
  const status = task && ({ proposed: "待你确认安排", ready: awaitingMember ? "等待成员参与" : task.personalTodo ? "待完成" : "准备开始", running: "正在处理", blocked: "需要处理的问题", awaiting_review: "结果已准备，待你确认", completed: task.result?.accepted ? "已确认成果" : "已完成", cancelled: "已取消" }[task.status]);
  return <div className="space-y-2 rounded-md border border-gray-200 bg-gray-50 p-3 text-sm">
    <strong>{task?.title || "协作任务安排"}</strong>
    <p className="text-xs text-gray-500">{read.error || jobLabel || status || "正在读取任务安排…"}</p>
    {task?.status === "proposed" && hasHumanCollaborator && <p className="text-xs text-gray-500">查看目标和成员，确认后建立协作群。受邀成员自行决定是否参与。</p>}
    {showWorkActions && <Button size="small" onClick={() => navigate(workbenchTaskPath(taskId))}>{authorizationRequired ? "预览并决定" : "查看任务安排"}</Button>}
    {!automaticDispatch && task && !task.summaryOnly && !task.personalTodo && <NativeWorkbenchTaskButton target={{ taskId, kind: "personal" }} />}
  </div>;
}

export function PersonalReceiptCard({ turn, compact = false }: { turn: AgentTurn; compact?: boolean }) {
  const scope = usePersonalOperation(true, `receipt:${turn.id}`);
  const [panel, setPanel] = useState<"memory" | "followups">(), [details, setDetails] = useState(false);
  useLayoutEffect(() => { setPanel(undefined); setDetails(false); }, [scope.scope]);
  const memory = turn.memoryReceipt, followup = turn.followupReceipt, arrangement = turn.assistantReceipt;
  if (!memory && !followup && !arrangement) return null;
  const memoryTitle = memory && ({ saved: "偏好已保存", corrected: "偏好已更新", forgotten: "偏好已移除", candidate: "这条偏好要记住吗？", clarify: "确认一下你想记住的内容" }[memory.operation]);
  const title = arrangement ? arrangement.kind === "delegate" ? `已安排给 ${arrangement.displayName}` : "任务建议已保存" : memoryTitle || (followup?.operation === "created" ? "跟进已安排" : "请补充提醒时间");
  const content = <div className="space-y-3 text-sm">
    {memory && <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <strong>{memoryTitle}</strong>{memory.topic && <p className="break-words">{memory.topic}</p>}
      <p className="text-xs text-slate-600">{memory.operation === "candidate" ? "只有你确认后才会用于后续聊天；确认后替代同主题的旧记忆。" : memory.operation === "forgotten" ? "之后的聊天不再使用这条偏好；来源记录仍保留。" : memory.operation === "clarify" ? memory.question : "已保存，仅用于你自己的站内 Agent 私聊；群聊、他人的 Agent、接入的外部 Agent 不使用。"}</p>
      {memory.memoryId && <Button size="small" onClick={() => setPanel("memory")}>查看我的记忆</Button>}
    </div>}
    {followup && <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <strong>{followup.operation === "created" ? "跟进已安排" : "请补充提醒时间"}</strong>
      {followup.dueAt && followup.timeZone && <p>{personalDueLabel(followup.dueAt, followup.timeZone)}</p>}
      <p className="text-xs text-slate-600">{followup.operation === "clarify" ? followup.question : "到期由服务端处理并写回聊天；当前不表示设备已收到通知。"}</p>
      {followup.followupId && <Button size="small" onClick={() => setPanel("followups")}>查看定时任务</Button>}
    </div>}
    {arrangement?.kind === "delegate" && <DelegateCard receipt={arrangement} />}
    {arrangement?.kind === "work_task" && <WorkTaskReceipt taskId={arrangement.taskId} />}
    {arrangement?.kind === "collaborate" && <p className="rounded-lg border p-3">已保存协作建议。请查看本条消息的协作建议并确认；成员加入、任务承接和执行仍需分别完成。</p>}
  </div>;
  if (arrangement?.kind === "team_tree") return compact
    ? <p className="text-xs text-slate-600">请在助理回复中核对任务树预览。</p>
    : <ChatTeamTreePreview key={arrangement.preview.token} preview={arrangement.preview} />;
  return <>
    {compact ? <div className="flex min-w-0 items-center justify-between gap-2 text-xs"><span className="truncate text-slate-600">{title}</span><Button type="link" size="small" onClick={() => setDetails(true)}>查看</Button></div> : content}
    <Modal title="这次的安排" open={details} footer={null} onCancel={() => setDetails(false)} centered styles={{ body: { maxHeight: "calc(100dvh - 180px)", overflowY: "auto" } }}>{content}</Modal>
    <PersonalAssistantPanel open={!!panel} initialTab={panel} onClose={() => setPanel(undefined)} />
  </>;
}
