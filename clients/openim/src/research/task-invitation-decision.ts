import type { ResponseFor } from "@research-agent-platform/contracts";

import { researchApi } from "./api";

type TaskDetail = ResponseFor<"task">["data"];
type VersionedRef = { id: string; version: number };

export function readOwnInvitation(
  detail: TaskDetail,
  memberId: string,
  notice?: { taskVersion: number; offer?: VersionedRef },
) {
  const task = "task" in detail ? detail.task : detail;
  const taskVersion = task.version;
  const status = "status" in task ? task.status : task.visibleStatus;
  if (status === "completed" || status === "cancelled") return;

  const matchesOffer = (offer: VersionedRef) => notice?.offer
    ? offer.id === notice.offer.id && offer.version === notice.offer.version
    : !notice || taskVersion === notice.taskVersion;
  if ("task" in detail) {
    const pending = detail.assignments.filter(assignment => assignment.memberId === memberId && assignment.status === "pending");
    const offer = pending.find(assignment => assignment.role !== "collaborator") || pending[0];
    if (offer && matchesOffer(offer)) return { offer, taskVersion, scope: undefined };
  } else if (detail.allowedActions.includes("decide") && detail.pendingInvitation && matchesOffer(detail.pendingInvitation)) {
    return { offer: detail.pendingInvitation, taskVersion, scope: detail.pendingInvitation.scope };
  }
}

export function decideTaskInvitation(
  invitation: { offer: VersionedRef; taskVersion: number },
  decision: "accepted" | "declined",
) {
  return researchApi("invitationDecision", {
    params: { id: invitation.offer.id },
    body: {
      expectedVersion: invitation.offer.version,
      expectedTaskVersion: invitation.taskVersion,
      decision,
      comment: null,
    },
  });
}
