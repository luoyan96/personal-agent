import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPassword, AccountUsername } from "@research-agent-platform/contracts";
import { normalizeAuthBody, serviceErrorMessage, validationMessage } from "../src/research/api-errors.ts";
import { inviteCodePaste, normalizeInviteCode } from "../src/research/invite-code.ts";

test("auth normalization trims account and invitation only, preserving exact password and invisible invalid characters", () => {
  const body = { username: " luoyan ", inviteCode: " RAP-synthetic ", password: " abcdef " };
  assert.deepEqual(normalizeAuthBody(body), { username: "luoyan", inviteCode: "RAP-synthetic", password: " abcdef " });
  assert.equal(body.username, " luoyan ");
  assert.equal(AccountUsername.safeParse("luo\u200byan").success, false);
});
test("the installed shared contract accepts simple eight-character and long passwords without changing spaces", () => {
  assert.equal(AccountPassword.safeParse("abcdefgh").success, true);
  assert.equal(AccountPassword.safeParse("abcdefg").success, false);
  assert.equal(AccountPassword.parse(" abcdef "), " abcdef ");
  assert.equal(AccountPassword.safeParse("a".repeat(300)).success, true);
});
test("field and service guidance is Chinese and does not expose internal codes or issue JSON", () => {
  assert.match(validationMessage([{ path: ["username"], code: "invalid_format" }]), /字母、数字、下划线和连字符/);
  assert.equal(validationMessage([{ path: ["password"] }]), "密码至少 8 个字符。");
  assert.match(serviceErrorMessage("UNAUTHENTICATED", 401, "login"), /DeepChat 号或密码不正确/);
  assert.doesNotMatch(serviceErrorMessage("SECRET_INTERNAL_CODE", 500), /SECRET|\[|\{/);
  assert.match(serviceErrorMessage("SERVICE_UNAVAILABLE", 502), /连接中断.*系统代理/);
  assert.match(serviceErrorMessage("HTTP_ERROR", 504), /连接中断/);
  assert.equal(serviceErrorMessage("SERVICE_UNAVAILABLE", 503), "服务暂不可用，请稍后重试。");
  assert.match(serviceErrorMessage("EXTERNAL_AUTH_FAILED", 401), /Agent 所属用户.*API Key/);
  assert.match(serviceErrorMessage("EXTERNAL_RESPONSE_INVALID", 502), /Agent 所属用户.*文字接口与模型/);
  assert.match(serviceErrorMessage("FEISHU_SHARED_SOURCE_UNAVAILABLE", 503), /资料库所属用户.*无需重新连接你自己的飞书/);
});

test("team code paste removes labels, wrapping and invisible formatting without changing token characters", () => {
  const synthetic = `RAP-${"_Mixed-123".repeat(5)}`;
  const split = 24;
  const pasted = ` \uFEFF课题组邀请码：\r\n${synthetic.slice(0, split)}\u200b\r\n  ${synthetic.slice(split)}\u2060 `;
  assert.equal(inviteCodePaste(pasted), synthetic);
  assert.equal(normalizeInviteCode(pasted), synthetic);
  assert.equal(inviteCodePaste(`Invite code: ${synthetic}`), synthetic);
  for (const length of [32, 41, 43, 64]) {
    const exact = `RAP-aA_-${"1".repeat(length - 4)}`;
    assert.equal(inviteCodePaste(exact), exact);
  }
  const legacy = "Legacy_AbCdEfGhIjKlMnOpQrSt";
  assert.equal(inviteCodePaste(legacy), legacy);
  assert.equal(normalizeAuthBody({ inviteCode: pasted }).inviteCode, pasted.trim());
});

test("ambiguous pasted invites and unrelated text stay invalid", () => {
  const synthetic = `RAP-${"_Mixed-123".repeat(4)}`;
  assert.equal(inviteCodePaste(`${synthetic}\n${synthetic}`), `${synthetic} ${synthetic}`);
  assert.equal(inviteCodePaste(`请使用 ${synthetic}`), `请使用 ${synthetic}`);
  assert.equal(inviteCodePaste("团队邀请码："), "团队邀请码：");
  assert.equal(inviteCodePaste("邀请码：ＲＡＰ-abcdefghijklmnopqrstuvwxyz"), "邀请码：ＲＡＰ-abcdefghijklmnopqrstuvwxyz");
});

test("unavailable invite guidance distinguishes team codes from account creation", () => {
  for (const route of ["previewLabCode", "joinLab"])
    assert.match(serviceErrorMessage("INVITE_UNAVAILABLE", 400, route), /已有邀请码.*有效期.*剩余名额.*DeepChat 号直接邀请/);
  assert.match(serviceErrorMessage("INVITE_UNAVAILABLE", 400, "register"), /清空邀请码完成注册.*DeepChat 号直接邀请.*已有账号可直接登录/);
  assert.match(serviceErrorMessage("LAB_ACCOUNT_NOT_FOUND", 404, "inviteLabMember"), /先注册.*提供 DeepChat 号/);
  assert.match(serviceErrorMessage("INVITE_UNAVAILABLE", 400, "decideLabInvitation"), /核对当前的邀请状态/);
  for (const message of [
    validationMessage([{ path: ["inviteCode"] }]),
    serviceErrorMessage("INVITE_UNAVAILABLE", 400, "joinLab"),
    serviceErrorMessage("INVITE_UNAVAILABLE", 400, "register"),
    serviceErrorMessage("LAB_ACCOUNT_NOT_FOUND", 404, "inviteLabMember"),
  ]) assert.doesNotMatch(message, /生成邀请码|复制邀请码/);
});
