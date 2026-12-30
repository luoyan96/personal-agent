import type {
  AgentTurn, PersonalFollowup, PersonalWorkStatus, TaskStatus, TeamWorkProjectedStatus, WorkExecutionPhase,
} from "@research-agent-platform/contracts";

// The contract has separate lifecycles. Labels may vary with the presentation
// (e.g. a brief task card vs. a review), so use the appropriate view.

const researchWorkspaceLabels: Record<TaskStatus, string> = {
  unassigned: "待安排成员",
  awaiting_acceptance: "等待成员接受",
  ready: "准备开始",
  in_progress: "进行中",
  blocked: "需要解决阻碍",
  in_review: "等待验收",
  changes_requested: "需要修改",
  completed: "已完成",
  cancelled: "已取消",
};
const personalWorkspaceLabels: Record<PersonalWorkStatus, string> = {
  proposed: "待确认安排",
  ready: "准备开始",
  running: "正在处理",
  blocked: "需要解决阻碍",
  awaiting_review: "等待验收",
  completed: "已完成",
  cancelled: "已取消",
};
const followupLabels: Record<PersonalFollowup["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
};
const turnLabels: Partial<Record<AgentTurn["status"], string>> = {
  queued: "等待处理",
  succeeded: "已回复",
  failed: "未完成",
  unavailable: "模型不可用",
  waiting_input: "需要补充信息",
};

/** Old workbench snapshots may use a progress label or status from another lifecycle. */
export const workspaceStatusLabel: Record<string, string> = {
  ...researchWorkspaceLabels,
  ...personalWorkspaceLabels,
  ...followupLabels,
  ...turnLabels,
};

export const taskStateLabels: Record<TaskStatus, string> = {
  unassigned: "待分工",
  awaiting_acceptance: "等待成员接受",
  ready: "可以开始",
  in_progress: "进行中",
  blocked: "遇到阻碍",
  in_review: "待验收",
  changes_requested: "待修订",
  completed: "已验收",
  cancelled: "已取消",
};

const researchCardLabels: Record<TaskStatus, string> = {
  ...researchWorkspaceLabels,
  ready: "待开始",
  in_review: "待验收",
  changes_requested: "待修改",
};
export function teamTaskLabel(status: TaskStatus, canClaim: boolean) {
  return canClaim ? "待认领" : researchCardLabels[status] || workspaceStatusLabel[status] || status;
}

const noticeLabels: Record<TaskStatus | PersonalWorkStatus, string> = {
  proposed: "待确认安排",
  unassigned: "待安排成员",
  ready: "准备开始",
  awaiting_acceptance: "待承接",
  in_progress: "进行中",
  running: "正在处理",
  blocked: "需要处理问题",
  awaiting_review: "结果待确认",
  in_review: "结果待确认",
  changes_requested: "待修改",
  completed: "已完成",
  cancelled: "已结束",
};

/** Unknown status values from newer servers or historical notices stay silent. */
export function taskStatusLabel(status: string | undefined) {
  return status && Object.hasOwn(noticeLabels, status)
    ? noticeLabels[status as keyof typeof noticeLabels] : "";
}

const teamWorkTaskLabels: Record<Exclude<TeamWorkProjectedStatus, WorkExecutionPhase>, string> = {
  unassigned: "待安排成员",
  awaiting_acceptance: "待负责人承接",
  ready: "已承接，等待开始",
  in_progress: "任务进行中",
  blocked: "需要解决阻碍",
  in_review: "成果已提交，待验收",
  changes_requested: "待修改",
  completed: "已验收",
  cancelled: "已取消",
  unavailable: "群成员或来源权限已变化",
};
export const deviceExecutionLabels: Record<WorkExecutionPhase, string> = {
  claimed: "设备已领取",
  running: "本机正在执行",
  uncertain: "连接中断，结果待核对",
  pause_requested: "等待设备确认暂停",
  paused: "本轮已暂停",
  waiting_input: "等待回答后继续",
  stop_requested: "等待设备确认停止",
  revoked: "运行授权已撤销，等待设备确认停止",
  finished: "本轮结束，待提交成果",
  failed: "本轮失败",
  stopped: "本轮已停止",
};

/** TeamWorkItem.status is the service's projection of task and device state. */
export function teamWorkLabel(status: string) {
  if (Object.hasOwn(teamWorkTaskLabels, status))
    return teamWorkTaskLabels[status as keyof typeof teamWorkTaskLabels];
  if (Object.hasOwn(deviceExecutionLabels, status))
    return deviceExecutionLabels[status as WorkExecutionPhase];
  return status;
}

export const workspaceMemberLabel = {
  invited: "已邀请，待同意",
  accepted: "已接受",
  declined: "已拒绝",
  revoked: "已移除",
};
