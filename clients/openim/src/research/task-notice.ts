import type { ChatMessage } from "@research-agent-platform/contracts";

type ChatResource = ChatMessage["resources"][number];

/**
 * An invitation combines the task reference and its bound offer in one card.
 * A historical task-only notice remains readable, as does an invitation whose
 * task reference was removed when the recipient lost task access.
 */
export function isTaskNotice(
  fact: (Pick<ChatMessage, "origin" | "turnId" | "resources"> & Partial<Pick<ChatMessage, "text">>) | undefined,
) {
  if (!fact || fact.origin !== "service" || fact.turnId) return false;
  if (fact.resources.length === 1 && fact.resources[0]?.kind === "task") return true;
  return !!invitationTitle(fact.text) && fact.resources.length <= 2 &&
    fact.resources.filter(resource => resource.kind === "assignment").length === 1 &&
    fact.resources.every(resource => resource.kind === "task" || resource.kind === "assignment");
}

export function invitationTitle(text?: string | null) {
  return text?.match(/邀请你(?:承接|协作处理)任务「([^」]+)」/u)?.[1];
}

/** Task references become cards; everything else stays in the material list. */
export function splitTaskResources(resources: ChatResource[]) {
  return {
    tasks: resources.filter((resource) => resource.kind === "task"),
    others: resources.filter((resource) => resource.kind !== "task"),
  };
}

export { taskStatusLabel } from "./workspace-labels";

const legacyInvitation = /邀请你承接任务「([^」]+)」/;

/**
 * Older servers sent the invitation as plain text with no task reference. That
 * template is fixed, so the reader still gets one card with a way into the task
 * inbox instead of a sentence that cannot be clicked.
 */
export function legacyTaskInvitation(text: string | null | undefined) {
  if (!text) return undefined;
  const match = legacyInvitation.exec(text);
  return match?.[1] || undefined;
}

/** Keep the actual subject visible when several notices share a sender header. */
export function serviceNoticePreview(text: string) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const taskTitle = /(?:任务|事项)\s*[「“]([^」”]+)[」”]/.exec(text)?.[1];
  if (taskTitle) return taskTitle;
  const first = lines[0] || "系统通知";
  // Legacy help notices put the sender on its own line and the request below.
  // Only skip a header when there is actual content after it.
  if (lines.length > 1 && /[：:]$/.test(first)) return lines[1];
  return first;
}
