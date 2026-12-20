import type { ResponseFor } from "@research-agent-platform/contracts";

type Invitation = Pick<ResponseFor<"inviteLabMember">["data"], "status" | "expiresAt">;

// The API retains a timestamp for compatibility with older clients.
const noFixedExpiry = "9999-12-31T00:00:00.000Z";

export const inviteDateTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function isPendingLabInvitation(invite: Invitation, now = Date.now()) {
  return invite.status === "pending" &&
    (invite.expiresAt === noFixedExpiry || Date.parse(invite.expiresAt) > now);
}

export function describeLabInvitation(invite: Invitation, now = Date.now()) {
  const status = invite.status === "pending"
    ? (isPendingLabInvitation(invite, now) ? "待接受" : "已过期")
    : { accepted: "已接受", declined: "已谢绝", revoked: "已撤销" }[invite.status];
  if (invite.expiresAt === noFixedExpiry)
    return invite.status === "pending" ? `${status} · 无固定有效期` : status;
  return `${status} · 有效至 ${inviteDateTime.format(new Date(invite.expiresAt))}`;
}
