import type { WorkbenchJob } from "@research-agent-platform/contracts";

export function workbenchJobLabel(job: WorkbenchJob): string {
  if (job.authorizationRequired) return "等你确认工作台授权";
  if (job.status === "blocked") {
    switch (job.failure) {
      case "missing_input":
        return "等你补充这次要用的资料";
      case "unsupported_input":
        return job.format === "html" ? "当前网页无法自动修改" : "工作台无法读取这次要用的原件";
      case "missing_output":
        return "这次没有生成要求的文件";
      case "invalid_output":
        return "生成的文件未通过检查";
      case "execution_stopped":
        return "工作台执行中断，可以打开任务查看";
      case "authority_changed":
        return "任务或资料权限已变化";
      default:
        return "工作台这次没能完成，可以打开任务查看";
    }
  }
  return {
    pending_device: "在等桌面工作台接手",
    running: "桌面工作台已领取",
    awaiting_review: "文件已交付，等你查看",
    completed: "文件已验收",
    cancelled: "任务已取消",
  }[job.status];
}
