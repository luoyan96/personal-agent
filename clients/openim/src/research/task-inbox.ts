import type { ResponseFor, WorkbenchCard } from "@research-agent-platform/contracts";
import { taskDeliveryAction } from "./task-delivery-mode";

type Cards = ResponseFor<"workbench">;
type Mine = Pick<ResponseFor<"researchWorkspace">, "data"> & { truncated: boolean };

/** Identity comes from scope=mine, never a name, title, inferred contact ID or claim permission. */
export async function collectTaskInbox(
  readCards: (cursor: string | undefined, signal: AbortSignal) => Promise<Cards>,
  readMine: ((signal: AbortSignal) => Promise<Mine>) | undefined,
  signal: AbortSignal,
) {
  const cards = async () => {
    const data: Cards["data"] = [],
      ids = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      signal.throwIfAborted();
      const next = await readCards(cursor, signal);
      signal.throwIfAborted();
      for (const card of next.data) {
        if (ids.has(card.id)) throw new Error("任务在读取期间发生变化，请重新读取。");
        ids.add(card.id);
        data.push(card);
      }
      if (!next.nextCursor) return { data, truncated: false };
      if (cursors.has(next.nextCursor)) throw new Error("任务分页重复，请重新读取。");
      cursors.add(next.nextCursor);
      cursor = next.nextCursor;
    }
    return { data, truncated: true };
  };
  const [all, mine] = await Promise.all([cards(), readMine?.(signal)]);
  signal.throwIfAborted();
  const own = new Map(mine?.data.map((row) => [row.task.id, row.planGoal]));
  return {
    data: all.data.filter(
      (card) =>
        card.source !== "research_task" ||
        !readMine ||
        (!!card.taskId && own.has(card.taskId)),
    ),
    planGoals: own,
    researchRows: new Map(mine?.data.map((row) => [row.task.id, row])),
    truncated: all.truncated || !!mine?.truncated,
  };
}

/** Next action follows the server's current grants, including summary-only invitations. */
export function workbenchNextAction(card: WorkbenchCard): string {
  const actions = card.allowedActions;
  if (card.personalTodo && actions.includes("complete")) return "标为完成";
  if (card.personalTodo && actions.includes("reopen")) return "重新打开";
  if (card.personalTodo && card.status === "completed") return "已完成";
  if (card.completionMode === "direct" && card.status === "completed") return "已办结";
  if (actions.includes("complete")) return "标为完成";
  if (card.status === "completed") return "查看已验收成果";
  if (card.status === "cancelled") return "查看历史记录";
  if (actions.includes("accept") || actions.includes("decide")) return "确认是否承接";
  if (["in_review", "awaiting_review"].includes(card.status))
    return actions.includes("review") ? "查看成果并验收" : "等待验收意见";
  if (card.status === "changes_requested" || card.result?.changesRequested)
    return actions.includes("submit") ? "修改后重新提交" : "等待承接人修改";
  if (actions.includes("activate")) return "确认并发出任务";
  if (actions.includes("claim")) return "认领任务";
  if (actions.includes("start")) return "开始任务";
  if (actions.includes("submit")) return taskDeliveryAction(card.source === "research_task" ? "research" : "personal");
  if (card.source === "research_task" && !card.summaryOnly) return "查看进展，等待成员交付";
  return card.progress.label || "查看任务";
}

export function todoDateGroups(
  cards: WorkbenchCard[],
  today: string,
  completed: boolean,
  deadline: (card: WorkbenchCard) => string | undefined,
) {
  if (completed) return [{ label: "已完成", items: cards }];
  const groups = [
    { label: "已逾期", items: [] as WorkbenchCard[] },
    { label: "今天", items: [] as WorkbenchCard[] },
    { label: "即将到期", items: [] as WorkbenchCard[] },
    { label: "无截止日期", items: [] as WorkbenchCard[] },
  ];
  for (const card of cards) {
    const date = deadline(card);
    const group = !date ? 3 : date < today ? 0 : date === today ? 1 : 2;
    groups[group].items.push(card);
  }
  groups[2].items.sort((a, b) => deadline(a)!.localeCompare(deadline(b)!));
  return groups;
}
