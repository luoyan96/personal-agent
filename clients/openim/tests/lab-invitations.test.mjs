import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  describeLabInvitation, inviteDateTime, isPendingLabInvitation,
} from "../src/research/lab-invitations.ts";

const now = Date.parse("2026-12-19T00:00:00.000Z");
const noFixedExpiry = "9999-12-31T00:00:00.000Z";

test("new direct invitations stay actionable until accepted, declined, or revoked", () => {
  const invite = { status: "pending", expiresAt: noFixedExpiry };
  assert.equal(isPendingLabInvitation(invite, now + 365 * 86400000), true);
  assert.equal(describeLabInvitation(invite, now), "待接受 · 无固定有效期");
  for (const [status, label] of [["accepted", "已接受"], ["declined", "已谢绝"], ["revoked", "已撤销"]]) {
    const decided = { ...invite, status };
    assert.equal(isPendingLabInvitation(decided, now), false);
    assert.equal(describeLabInvitation(decided, now), label);
  }
});

test("legacy direct invitations keep their full finite timestamp and expire at the deadline", () => {
  const expiresAt = "2026-12-20T02:30:00.000Z";
  const expiryLabel = `有效至 ${inviteDateTime.format(new Date(expiresAt))}`;
  const invite = { status: "pending", expiresAt };
  assert.equal(isPendingLabInvitation(invite, now), true);
  assert.equal(describeLabInvitation(invite, now), `待接受 · ${expiryLabel}`);
  assert.equal(isPendingLabInvitation(invite, Date.parse(expiresAt)), false);
  assert.equal(describeLabInvitation(invite, Date.parse(expiresAt)), `已过期 · ${expiryLabel}`);
  assert.equal(describeLabInvitation({ ...invite, status: "declined" }, now), `已谢绝 · ${expiryLabel}`);
});

test("member management sends direct invitations and retains legacy join and revoke entry points", async () => {
  const page = await readFile(new URL("../src/research/LabWorkspace.tsx", import.meta.url), "utf8");
  assert.match(page, /选择联系人或输入 DeepChat 号/);
  assert.match(page, /收到邀请并接受后才加入课题组/);
  assert.match(page, /run\(\s*"inviteLabMember"/);
  assert.match(page, /run\(\s*"decideLabInvitation"/);
  assert.match(page, /run\(\s*"revokeLabInvitation"/);
  assert.doesNotMatch(page, /createManagerInvite|生成邀请码/);
  assert.match(page, /<SettingsDisclosure[^>]*label="查看旧邀请码记录"/s);
  assert.match(page, /<SettingsDisclosure[^>]*label="使用已有邀请码加入课题组"/s);
  assert.match(page, /run\(\s*"previewLabCode"/);
  assert.match(page, /run\(\s*"joinLab"/);
  assert.match(page, /run\(\s*"revokeManagerInvite"/);
});
