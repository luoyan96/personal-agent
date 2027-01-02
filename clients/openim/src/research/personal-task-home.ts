import type { ResearchWorkspaceRow, WorkbenchCard } from "@research-agent-platform/contracts";

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
export type PersonalTaskHome = "list" | "matrix";
type Section = "decisions" | "today" | "next" | "progress";
export type TaskHomeEntry = { card: WorkbenchCard; decisions: string[]; waiting?: string; actionable: boolean };

const key = (actorId: string, setting: string) => `deepchat:task-home:v1:${encodeURIComponent(actorId)}:${setting}`;

export function readDefaultTaskHome(actorId?: string, storage?: Storage): PersonalTaskHome {
  if (!actorId) return "list";
  try {
    return (storage ?? window.localStorage).getItem(key(actorId, "default")) === "matrix" ? "matrix" : "list";
  } catch {
    return "list";
  }
}

export function saveDefaultTaskHome(actorId: string, home: PersonalTaskHome, storage?: Storage) {
  if (!actorId) return false;
  try {
    (storage ?? window.localStorage).setItem(key(actorId, "default"), home);
    return true;
  } catch {
    return false;
  }
}

export function readTodayTaskPlans(actorId: string | undefined, day: string, storage?: Storage): string[] {
  if (!actorId) return [];
  try {
    const saved = JSON.parse((storage ?? window.localStorage).getItem(key(actorId, "plan")) ?? "null");
    if (saved?.day !== day || !Array.isArray(saved.tasks)) return [];
    return saved.tasks.filter((task: unknown) => typeof task === "string");
  } catch {
    return [];
  }
}

export function saveTodayTaskPlans(actorId: string, day: string, tasks: string[], storage?: Storage) {
  if (!actorId) return false;
  try {
    (storage ?? window.localStorage).setItem(key(actorId, "plan"), JSON.stringify({ day, tasks }));
    return true;
  } catch {
    return false;
  }
}

export const personalTaskKey = (card: WorkbenchCard) => `${card.source}:${card.taskId ?? card.id}`;
export const taskHasEnded = (card: WorkbenchCard) =>
  card.status === "completed" || card.status === "cancelled" || card.category === "completed";

const decisionsByAction = new Map([
  ["accept", "确认是否承接"], ["decide", "确认是否承接"], ["review", "验收成果"],
  ["activate", "确认并发出任务"], ["claim", "认领任务"], ["invite", "分派承接人"],
]);

export function taskHomeEntries(
  cards: WorkbenchCard[],
  researchRows?: ReadonlyMap<string, ResearchWorkspaceRow>,
  changeDecisions?: ReadonlySet<string>,
  completed = false,
  actorId?: string,
  localApprovals?: ReadonlySet<string>,
  executionStatusAvailable = true,
) {
  const byTask = new Map<string, TaskHomeEntry>();
  for (const card of cards) {
    let waiting: string | undefined;
    const grants = card.allowedActions;
    const canAct = grants.some((action) => action === "complete" || action === "start" || action === "submit");
    const ended = taskHasEnded(card);
    const decisions = ended ? [] : [...new Set(grants.flatMap((action) =>
      action === "invite" && card.source !== "research_task" ? [] : decisionsByAction.get(action) ?? []))];
    if (!ended) {
      if (card.source === "research_task" && card.taskId && changeDecisions?.has(card.taskId)) decisions.push("处理变更申请");
      if (card.homeBlockedByDependency) waiting ??= "等待前置成果验收";
      const task = card.source === "research_task" && card.taskId ? researchRows?.get(card.taskId)?.task : undefined;
      if (task && !("projection" in task)) {
        if (actorId && task.blocker?.requestedMemberId === actorId)
          decisions.push(task.blocker.requestedAction);
        waiting ??= task.blocker?.reason;
        const acceptedDependencies = task.dependencies.filter((dependency) => dependency.kind === "accepted_deliverable");
        if (!waiting && (card.homeBlockedByDependency ?? acceptedDependencies.some((dependency) => {
          const upstream = researchRows?.get(dependency.taskId);
          return upstream && (upstream.latestDeliverable?.review?.decision !== "accepted" ||
            dependency.requiredRevision !== null && upstream.latestDeliverable.revision !== dependency.requiredRevision);
        }))) waiting = "等待前置成果验收";
        if (!waiting && card.homeBlockedByDependency === undefined &&
            acceptedDependencies.some((dependency) => !researchRows?.has(dependency.taskId)))
          waiting = "前置成果状态待核对";
      }
      if (executionStatusAvailable && localApprovals?.has(personalTaskKey(card))) decisions.push("核对工作台工具请求");
      if (card.homeExecution === "running" || !card.homeExecution && card.status === "running")
        waiting ??= executionStatusAvailable ? "AI 正在执行" : "执行状态待联网核对";
      if (card.homeExecution === "queued") waiting ??= "等待执行设备";
      if (card.homeExecution === "pause_requested") waiting ??= "等待设备确认暂停";
      if (card.homeExecution === "stop_requested") waiting ??= "等待设备确认停止";
      if (card.homeExecution === "revoked") waiting ??= "运行授权已撤销";
      if (card.homeExecution === "paused") {
        if (card.homeExecutionMine) decisions.push("恢复已暂停的执行");
        else waiting ??= "AI 执行已暂停";
      }
      if (card.homeExecution === "waiting_input") {
        if (card.homeExecutionMine) decisions.push("补充 AI 执行所需信息");
        else waiting ??= "AI 等待执行人补充信息";
      }
      if (card.status !== "changes_requested") {
        if (card.homeExecution === "uncertain") {
          if (card.homeExecutionMine) decisions.push("核对原设备运行");
          else waiting ??= "等待执行人核对原设备";
        }
        if (card.homeExecution === "failed" || card.homeExecution === "stopped") {
          if (card.homeExecutionMine) decisions.push(card.homeExecution === "failed" ? "处理 AI 执行失败" : "核对已停止的执行");
          else waiting ??= "等待执行人处理";
        }
        if (card.homeExecution === "finished") {
          if (grants.some(action => action === "submit" || action === "complete" || action === "run"))
            decisions.push("核对 AI 本轮结果");
          else waiting ??= "等待承接人核对结果";
        }
      }
      if (!waiting && card.status === "blocked") waiting = /^(缺少|.*受阻)/.test(card.progress.label) ? card.progress.label : "任务受阻";
      if (!waiting && card.progress.label === "等待桌面工作台") waiting = card.progress.label;
      if (!waiting && /^(in_review|awaiting_review)$/.test(card.status)) waiting = "等待验收意见";
      if (!waiting && card.status === "awaiting_acceptance") waiting = "等待承接";
      if (!waiting && card.status === "unassigned") waiting = "等待分派";
      if (!waiting && card.status === "changes_requested" && !grants.includes("submit")) waiting = "等待承接人修改";
      if (!waiting && card.source === "followup") waiting = card.status === "paused" ? "定时安排已暂停" : "等待定时执行";
      if (!waiting && !decisions.length && !canAct)
        waiting = card.source === "research_task" ? "等待负责人推进" : "等待协作成员推进";
    }
    const actionable = !ended && canAct && !waiting && !card.summaryOnly && !decisions.length;
    const identity = personalTaskKey(card);
    const previous = byTask.get(identity);
    if (!previous || card.version > previous.card.version) byTask.set(identity, { card, decisions, waiting, actionable });
    else if (card.version === previous.card.version) {
      previous.decisions = [...new Set([...previous.decisions, ...decisions])];
      previous.waiting ??= waiting;
      previous.actionable = !previous.decisions.length && !previous.waiting && (previous.actionable || actionable);
      if (previous.card.summaryOnly && !card.summaryOnly) previous.card = card;
    }
  }
  return [...byTask.values()].filter(({ card }) => taskHasEnded(card) === completed);
}

export function taskHomeSections(
  entries: TaskHomeEntry[], today: string, planned: ReadonlySet<string>, deadline: (card: WorkbenchCard) => string | undefined,
  hasPendingHandoffs = false,
) {
  const groups: { id: Section; label: string; items: TaskHomeEntry[] }[] = [
    { id: "decisions", label: "待我决定", items: [] },
    { id: "today", label: "今天", items: [] },
    { id: "next", label: "接下来", items: [] },
    { id: "progress", label: "正在进行", items: [] },
  ];
  for (const entry of entries) {
    const group = entry.decisions.length ? 0 : !entry.actionable ? 3 :
      (deadline(entry.card) === today || planned.has(personalTaskKey(entry.card))) ? 1 : 2;
    groups[group].items.push(entry);
  }
  return groups.filter((group) => group.items.length || hasPendingHandoffs && group.id === "decisions");
}
