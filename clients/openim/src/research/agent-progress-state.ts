import type { AgentTurn, AgentTurnProgress } from "@research-agent-platform/contracts";

export function isPendingAgentReply(status: AgentTurn["status"] | undefined) {
  return status === "queued" || status === "running";
}

/** Only a recently finalized reply may still be in transit during reload. */
export function recentUnseenReply(turn: AgentTurn, canonicalIds: Set<string>, now = Date.now()) {
  const age = now - Date.parse(turn.updatedAt);
  return Boolean(turn.outputMessageId && !canonicalIds.has(turn.outputMessageId) &&
    age >= 0 && age < 10 * 60 * 1000);
}

export type ProgressReadState = {
  canonicalSeen?: string;
  progress?: AgentTurnProgress;
  error?: string;
  errorKind?: "connection" | "unavailable" | "invalid";
  turn?: AgentTurn;
  cursor?: string;
  validation?: string;
  checkedAt?: number;
};

/** Terminal progress still needs one authorized read after remount/navigation. */
export function progressNeedsRead(entry: ProgressReadState, token: string, now = Date.now()) {
  if (entry.canonicalSeen) return false;
  if (entry.validation !== token) return true;
  if (entry.errorKind === "unavailable" && entry.checkedAt !== undefined) return false;
  if (!entry.error && (entry.progress?.phase === "superseded" ||
    (entry.progress?.phase === "stopped" && !isPendingAgentReply(entry.turn?.status)))) return false;
  return !((entry.error || (entry.progress?.phase === "final" && !entry.cursor) || entry.progress?.phase === "stopped") && now - (entry.checkedAt || 0) < 5000);
}
