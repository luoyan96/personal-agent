import type { AgentTurnProgress, ChatMessage } from "@research-agent-platform/contracts";

export type TurnPlacement = {
  turnId: string;
  inputMessageId?: string;
  finalMessageId?: string | null;
  progress?: AgentTurnProgress;
};

type MessagePointer = { messageId: string; sequence: number };
export type TimelineRow<M, A, P> =
  | { key: string; message: M; receipt?: undefined; progress?: undefined }
  | { key: string; receipt: A; message?: undefined; progress?: undefined }
  | { key: string; progress: P; message?: undefined; receipt?: undefined };

/** Use the latest input of a merged turn, never a guessed adjacent message. */
export function turnAnchor(turn: TurnPlacement) {
  return turn.progress?.inputMessageIds[turn.progress.inputMessageIds.length - 1] || turn.inputMessageId;
}

/**
 * Project a single private research conversation. SDK messages remain the
 * canonical rows. Receipts and progress are temporary rows with independent
 * identities; an authorized output replaces its turn's progress at the anchor.
 */
export function projectTurnTimeline<M, A, P extends TurnPlacement>(
  messages: M[],
  pointer: (message: M) => MessagePointer | undefined,
  clientId: (message: M) => string,
  receipts: A[],
  receiptMessage: (receipt: A) => ChatMessage,
  turns: TurnPlacement[],
  visibleProgress: P[],
  canonicalIds: Set<string>,
): TimelineRow<M, A, P>[] {
  type Row = TimelineRow<M, A, P>;
  const byOutput = new Map<string, TurnPlacement>();
  const deliveredTurns = new Set<string>();
  for (const turn of turns) {
    const output = turn.progress?.finalMessageId || turn.finalMessageId;
    if (!output) continue;
    byOutput.set(output, turn);
    if (canonicalIds.has(output)) deliveredTurns.add(turn.turnId);
  }
  const pointers = new Map<string, MessagePointer>();
  const base: Row[] = [];
  const researchRows: Row[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const p = pointer(message);
    if (!p) {
      base.push({ key: clientId(message), message });
      continue;
    }
    if (seen.has(p.messageId)) continue;
    seen.add(p.messageId);
    const turn = byOutput.get(p.messageId);
    const row = { key: turn ? `turn:${turn.turnId}` : `message:${p.messageId}`, message };
    base.push(row);
    researchRows.push(row);
    pointers.set(row.key, p);
  }
  // Outbox synchronization can deliver research inputs out of sequence.
  researchRows.sort((a, b) => pointers.get(a.key)!.sequence - pointers.get(b.key)!.sequence);
  let researchIndex = 0;
  const ordered = base.map(row => pointers.has(row.key) ? researchRows[researchIndex++] : row);
  for (const receipt of receipts) {
    const fact = receiptMessage(receipt);
    if (canonicalIds.has(fact.id) || seen.has(fact.id)) continue;
    seen.add(fact.id);
    const row = { key: `message:${fact.id}`, receipt };
    pointers.set(row.key, { messageId: fact.id, sequence: fact.sequence });
    const next = ordered.findIndex(item => (pointers.get(item.key)?.sequence ?? -1) > fact.sequence);
    ordered.splice(next < 0 ? ordered.length : next, 0, row);
  }
  const after = new Map<string, Row[]>();
  const moved = new Set<string>();
  for (const row of ordered) {
    const p = pointers.get(row.key);
    const turn = p && byOutput.get(p.messageId);
    const anchor = turn && turnAnchor(turn);
    if (!anchor || anchor === p!.messageId || !seen.has(anchor)) continue;
    const group = after.get(anchor) || [];
    group.push(row);
    after.set(anchor, group);
    moved.add(row.key);
  }
  for (const progress of visibleProgress) {
    const anchor = turnAnchor(progress);
    const output = progress.progress?.finalMessageId || progress.finalMessageId;
    if (!anchor || !seen.has(anchor) || deliveredTurns.has(progress.turnId) ||
      (output && canonicalIds.has(output)) ||
      progress.progress?.phase === "superseded") continue;
    const group = after.get(anchor) || [];
    group.push({ key: `turn:${progress.turnId}`, progress });
    after.set(anchor, group);
  }
  return ordered.flatMap(row => moved.has(row.key) ? [] :
    [row, ...(after.get(pointers.get(row.key)?.messageId || "") || [])]);
}

const activities = {
  memory: "正在查找相关记忆",
  topics: "正在查找相关话题",
  tasks: "正在调取任务信息",
  history: "正在查找聊天记录",
  delivery: "正在调取交付信息",
  composing: "正在整理回复",
} as const;
export function progressActivityLabel(progress?: AgentTurnProgress) {
  return progress?.phase === "streaming" && progress.activity
    ? activities[progress.activity] : undefined;
}
