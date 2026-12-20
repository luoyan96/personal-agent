import { ResearchDirections } from "./ResearchDirections";
import { EllipsisOutlined } from "@ant-design/icons";
import { Alert, App, AutoComplete, Button, Dropdown, Input, Select, Space } from "antd";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  ResponseFor,
  RequestFor,
  RouteName,
} from "@research-agent-platform/contracts";
import { RegistrationCode } from "@research-agent-platform/contracts";
import { researchApi, ResearchApiError } from "./api";
import { validationMessage } from "./api-errors";
import { InviteCodeInput } from "./InviteCodeInput";
import { normalizeInviteCode } from "./invite-code";
import { describeLabInvitation, inviteDateTime, isPendingLabInvitation } from "./lab-invitations";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";
import { usePersonalOperation } from "./usePersonalOperation";
import "./lab-workspace.scss";

type LabCode = ResponseFor<"managerInvites">["data"]["invites"][number];
const inviteRemaining = (invite: LabCode) => Math.max(0, invite.maxUses - invite.usedCount);
const inviteStatus = (invite: LabCode) => {
  if (invite.revokedAt) return "已撤销";
  if (Date.parse(invite.expiresAt) <= Date.now()) return "已过期";
  if (!inviteRemaining(invite)) return "名额已满";
  return "可用";
};

export function LabWorkspace() {
  const actor = useResearchStore((s) => s.actor),
    operation = usePersonalOperation(true, "lab-membership");
  const { modal, message: toast } = App.useApp();
  const [name, setName] = useState(""),
    [username, setUsername] = useState(""),
    [code, setCode] = useState("");
  const [feedback, setFeedback] = useState(""),
    [failure, setFailure] = useState(""),
    [inviteFailure, setInviteFailure] = useState(""),
    [busy, setBusy] = useState(false);
  const lock = useRef(false),
    keys = useRef(new Map<string, string>());
  const confirmation = useRef<ReturnType<typeof modal.confirm>>();
  useEffect(() => () => confirmation.current?.destroy(), []);
  const labs = useResearchRead(async (signal) => {
    try {
      return await researchApi("myLabs", { signal });
    } catch (error) {
      if (error instanceof ResearchApiError && [404, 501].includes(error.status))
        throw new Error("服务尚未开放课题组管理，请联系维护者更新服务后重试。");
      throw error;
    }
  }, "my-labs");
  const current = labs.data?.data.groups.find((g) => g.id === actor?.member.labId);
  const detail = useResearchRead(
    (signal) => researchApi("labMembership", { params: { id: current!.id }, signal }),
    "lab-members:" + current?.id,
    !!current,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(username.trim()), 180);
    return () => clearTimeout(timer);
  }, [username]);
  useEffect(() => {
    setUsername("");
    setPickerOpen(false);
  }, [current?.id, actor?.member.id]);
  const friends = useResearchRead(
    (signal) =>
      researchApi("chatContacts", {
        query: { view: "mine", scope: "local", search, limit: 50 },
        signal,
      }),
    JSON.stringify(["invite-friends", current?.id, search]),
    pickerOpen && current?.role === "manager",
    { poll: false },
  );
  const candidates = (friends.data?.data ?? []).flatMap((c) => {
    if (
      c.identity.kind !== "human" ||
      !c.username ||
      c.relationship.status !== "accepted"
    )
      return [];
    const memberId = c.identity.memberId;
    const joined = detail.data?.data.members.some((m) => m.id === memberId);
    const pending = detail.data?.data.invitations.some(
      (i) => i.memberId === memberId && isPendingLabInvitation(i),
    );
    return [
      {
        value: c.username,
        disabled: joined || pending,
        label: [c.displayName, c.username, joined ? "已加入" : pending ? "已邀请" : ""]
          .filter(Boolean)
          .join(" · "),
      },
    ];
  });
  const invites = useResearchRead(
    (signal) => researchApi("managerInvites", { params: { id: current!.id }, signal }),
    "lab-codes:" + current?.id,
    current?.role === "manager",
  );
  async function run<K extends RouteName>(
    command: K,
    options: { body?: RequestFor<K>["body"]; params?: RequestFor<K>["params"] },
    message: string,
    context = false,
  ): Promise<ResponseFor<K> | undefined> {
    if (lock.current) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    lock.current = true;
    setBusy(true);
    setFailure("");
    setFeedback("");
    const codeRequest = command === "previewLabCode" || command === "joinLab";
    if (codeRequest) setInviteFailure("");
    const signature = JSON.stringify([command, options]);
    let key = keys.current.get(signature);
    if (!key) {
      key = crypto.randomUUID();
      keys.current.set(signature, key);
    }
    let acknowledged = false;
    try {
      const result = await researchApi(command, { ...options, idempotencyKey: key });
      acknowledged = true;
      keys.current.delete(signature);
      if (!isCurrent()) return;
      if (context) {
        if (command === "joinLab") setCode("");
        // The new space remounts this panel. Keep the write acknowledgment visible.
        void toast.success(message);
        await useResearchStore.getState().refreshActor();
        return result;
      }
      if (command === "previewLabCode") return result;
      setFeedback(message);
      await Promise.all([labs.refresh(), detail.refresh(), invites.refresh()]);
      return isCurrent() ? result : undefined;
    } catch (error) {
      if (error instanceof ResearchApiError && error.status > 0 && error.status < 500)
        keys.current.delete(signature);
      if (isCurrent()) {
        if (acknowledged) {
          setFailure("操作已保存。请点击「刷新课题组」重新读取当前空间。");
        } else {
          const reason = error instanceof Error ? error.message : "操作未完成，请重试。";
          if (codeRequest) setInviteFailure(reason);
          else setFailure(reason);
        }
      }
    } finally {
      lock.current = false;
      if (isCurrent()) setBusy(false);
    }
  }
  const confirm = (
    title: string,
    content: ReactNode,
    action: () => Promise<unknown>,
    okText = "确认",
  ) => {
    const { isCurrent } = operation.capture();
    confirmation.current = modal.confirm({
      title,
      content,
      okText,
      cancelText: "取消",
      onOk: async () => {
        if (isCurrent()) await action();
      },
    });
  };
  const preview = async () => {
    const parsed = RegistrationCode.safeParse(normalizeInviteCode(code));
    if (!parsed.success) {
      setInviteFailure(validationMessage([{ path: ["inviteCode"] }]));
      return;
    }
    const inviteCode = parsed.data;
    const result = await run("previewLabCode", { body: { inviteCode } }, "");
    if (result) {
      const { labId, name, expiresAt } = result.data;
      const alreadyJoined = labs.data?.data.groups.some((group) => group.id === labId);
      const acknowledgment = alreadyJoined ? `已切换到「${name}」。` : `已加入「${name}」。`;
      confirm(
        alreadyJoined ? `切换到「${name}」？` : `加入「${name}」？`,
        <div>
          <p>邀请码有效至 {inviteDateTime.format(new Date(expiresAt))}</p>
          <p>
            {alreadyJoined
              ? "你已是该课题组成员。"
              : "确认后将进入该课题组空间，可访问该组共享的资料和任务。"}
          </p>
        </div>,
        () => run("joinLab", { body: { inviteCode } }, acknowledgment, true),
        alreadyJoined ? "确认切换" : "确认加入",
      );
    }
  };
  const pending = (invite: ResponseFor<"inviteLabMember">["data"]) =>
    isPendingLabInvitation(invite);
  if (labs.error)
    return (
      <Alert
        type="warning"
        message={labs.error}
        action={<Button onClick={labs.refresh}>重试</Button>}
      />
    );
  if (!labs.data) return <p role="status">正在读取课题组…</p>;
  const incoming = labs.data.data.invitations.filter(pending);
  return (
    <div className="lab-workspace">
      <header className="my-section-heading">
        <h2>课题组</h2>

        <Button
          disabled={busy}
          onClick={async () => {
            const { isCurrent } = operation.capture();
            try {
              await useResearchStore.getState().refreshActor();
            } catch (error) {
              if (isCurrent())
                setFailure(
                  error instanceof Error ? error.message : "刷新未完成，请重试。",
                );
            }
          }}
        >
          刷新课题组
        </Button>
      </header>
      {failure && <Alert type="error" message={failure} showIcon />}
      {feedback && <Alert type="success" message={feedback} showIcon />}
      {(!current || incoming.length > 0) && (
        <section aria-label="收到的课题组邀请">
          <h3>收到的邀请</h3>
          {incoming.length === 0 && (
            <p className="workspace-muted">
              暂无待接受的邀请。可把你的 DeepChat 号发给课题组负责人，收到邀请后在这里接受。
            </p>
          )}
          {incoming.map((i) => (
            <div className="lab-member-row" key={i.id}>
              <div>
                <strong>{i.labName}</strong>
                <p>
                  {i.inviterName} 邀请你加入 ·{" "}
                  {describeLabInvitation(i)}
                </p>
              </div>
              <Space wrap>
                <Button
                  type="primary"
                  disabled={busy}
                  onClick={() =>
                    confirm(
                      `加入「${i.labName}」？`,
                      "加入后可访问该组共享的资料和任务。",
                      () =>
                        run(
                          "decideLabInvitation",
                          {
                            params: { id: i.id },
                            body: { expectedVersion: i.version, decision: "accepted" },
                          },
                          "已接受邀请。",
                          true,
                        ),
                    )
                  }
                >
                  接受邀请
                </Button>
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(
                      "decideLabInvitation",
                      {
                        params: { id: i.id },
                        body: { expectedVersion: i.version, decision: "declined" },
                      },
                      "已谢绝邀请。",
                    )
                  }
                >
                  谢绝
                </Button>
              </Space>
            </div>
          ))}
        </section>
      )}
      <section className="lab-space-switcher">
        <h3>当前空间</h3>
        <Select
          aria-label="切换课题组"
          value={actor?.member.labId}
          disabled={busy}
          style={{ minWidth: 240, maxWidth: "100%" }}
          options={[
            ...(labs.data.data.personalLabId
              ? [{ label: "个人空间", value: labs.data.data.personalLabId }]
              : []),
            ...labs.data.data.groups.map((g) => ({
              label: g.name + (g.role === "manager" ? "（负责人）" : "（成员）"),
              value: g.id,
            })),
          ]}
          onChange={(labId) =>
            run("selectLab", { body: { labId } }, "已切换空间。", true)
          }
        />
      </section>
      {current && <ResearchDirections labId={current.id} />}
      {current && (
        <section aria-label="课题组成员">
          <h3>成员管理</h3>
          {current.role === "manager" && (
            <Button
              className="lab-rename-action"
              disabled={busy}
              onClick={() => {
                let edited = current.name;
                confirm(
                  "修改课题组名称",
                  <Input
                    aria-label="新的课题组名称"
                    defaultValue={current.name}
                    maxLength={100}
                    onChange={(e) => {
                      edited = e.target.value;
                    }}
                  />,
                  () =>
                    run(
                      "renameLab",
                      { params: { id: current.id }, body: { name: edited.trim() } },
                      "课题组名称已更新。",
                    ),
                );
              }}
            >
              修改名称
            </Button>
          )}
          {current.role === "manager" ? (
            <>
              <Space.Compact style={{ width: "100%" }}>
                <AutoComplete
                  aria-label="选择联系人或输入 DeepChat 号"
                  placeholder="搜索联系人姓名或输入 DeepChat 号"
                  value={username}
                  style={{ flex: 1 }}
                  options={candidates}
                  onChange={setUsername}
                  onFocus={() => setPickerOpen(true)}
                  onBlur={() => setPickerOpen(false)}
                  onDropdownVisibleChange={setPickerOpen}
                  notFoundContent={
                    friends.loading
                      ? "正在查找联系人…"
                      : "可以直接输入完整 DeepChat 号邀请"
                  }
                  disabled={busy}
                />
                <Button
                  type="primary"
                  disabled={
                    busy ||
                    !/^[A-Za-z0-9_-]{1,100}$/.test(username.trim()) ||
                    candidates.some((c) => c.disabled && c.value === username.trim())
                  }
                  onClick={async () => {
                    const result = await run(
                      "inviteLabMember",
                      {
                        params: { id: current.id },
                        body: { username: username.trim() },
                      },
                      "已发出课题组邀请。",
                    );
                    if (result) setUsername("");
                  }}
                >
                  发送邀请
                </Button>
              </Space.Compact>
              <p className="workspace-muted">
                对方需先注册 DeepChat，收到邀请并接受后才加入课题组。
              </p>
              {friends.error && (
                <p className="workspace-muted">
                  联系人暂时无法读取，可以输入完整 DeepChat 号邀请。
                </p>
              )}
            </>
          ) : (
            <Button
              disabled={busy}
              danger
              onClick={() =>
                confirm(
                  "退出课题组？",
                  "你将失去该组的资料与任务访问权限；你共享给该组的资料将改回私人。已有任务保留给课题组，重新加入不会恢复旧的任务授权。",
                  () =>
                    run(
                      "leaveLab",
                      { params: { id: current.id } },
                      "已退出课题组。",
                      true,
                    ),
                )
              }
            >
              退出课题组
            </Button>
          )}
          {detail.error && (
            <Alert
              type="warning"
              message={detail.error}
              action={<Button onClick={detail.refresh}>重试</Button>}
            />
          )}
          {!detail.data && !detail.error && <p role="status">正在读取成员…</p>}
          {detail.data?.data.members.map((m) => (
            <div className="lab-member-row" key={m.id}>
              <div>
                <strong>{m.displayName}</strong>
                <p>
                  DeepChat 号：{m.username} {m.role === "manager" ? "· 负责人" : ""}
                  {m.id === actor?.member.id ? " · 我" : ""}
                </p>
              </div>
              {current.role === "manager" && m.role !== "manager" && (
                <Dropdown
                  disabled={busy}
                  trigger={["click"]}
                  menu={{
                    items: [
                      {
                        key: "remove",
                        label: "移除成员",
                        danger: true,
                        onClick: () =>
                          confirm(
                            `移除 ${m.displayName}？`,
                            "移除后立即停止该成员的课题组资料与任务访问。其私人资料和账号保留，共享资料改回私人；重新邀请不会恢复旧的任务授权。",
                            () =>
                              run(
                                "removeLabMember",
                                {
                                  params: { id: current.id, memberId: m.id },
                                  body: { expectedVersion: m.version },
                                },
                                "已移除成员。",
                              ),
                          ),
                      },
                    ],
                  }}
                >
                  <Button
                    type="text"
                    icon={<EllipsisOutlined />}
                    aria-label={`${m.displayName}的成员操作`}
                  />
                </Dropdown>
              )}
            </div>
          ))}
          {detail.data?.data.invitations.filter(pending).map((i) => (
            <div className="lab-member-row" key={i.id}>
              <div>
                {i.memberName}
                <p>{describeLabInvitation(i)}</p>
              </div>
              <Button
                disabled={busy}
                onClick={() =>
                  run(
                    "revokeLabInvitation",
                    { params: { id: i.id }, body: { expectedVersion: i.version } },
                    "已撤销邀请。",
                  )
                }
              >
                撤销邀请
              </Button>
            </div>
          ))}
          {detail.data?.data.invitations.some((i) => !pending(i)) && (
            <SettingsDisclosure
              key={`history:${current.id}`}
              className="lab-secondary"
              label="查看历史成员邀请"
            >
              {detail.data.data.invitations
                .filter((i) => !pending(i))
                .map((i) => (
                  <div className="lab-member-row" key={i.id}>
                    <span>{i.memberName}</span>
                    <span>{describeLabInvitation(i)}</span>
                  </div>
                ))}
            </SettingsDisclosure>
          )}
          {current.role === "manager" && (
            <SettingsDisclosure
              key={`codes:${current.id}`}
              className="lab-secondary"
              label="查看旧邀请码记录"
            >
              {invites.error && (
                <Alert
                  type="warning"
                  message={invites.error}
                  action={<Button onClick={invites.refresh}>重试</Button>}
                />
              )}
              {!invites.data && !invites.error && <p role="status">正在读取旧邀请码…</p>}
              {invites.data?.data.invites.length === 0 && <p>没有旧邀请码记录。</p>}
              {invites.data?.data.invites.map((i) => (
                <div className="lab-member-row" key={i.id}>
                  <span>
                    {new Date(i.createdAt).toLocaleDateString()}创建 · {inviteStatus(i)} · 剩余名额{" "}
                    {inviteRemaining(i)}/{i.maxUses} · 有效至 {inviteDateTime.format(new Date(i.expiresAt))}
                  </span>
                  {!i.revokedAt && new Date(i.expiresAt).getTime() > Date.now() && (
                    <Button
                      disabled={busy}
                      onClick={() =>
                        run(
                          "revokeManagerInvite",
                          { params: { id: current.id, inviteId: i.id } },
                          "邀请码已撤销。",
                        )
                      }
                    >
                      撤销
                    </Button>
                  )}
                </div>
              ))}
              {invites.data?.data.truncated && <p>仅展示最近50个邀请码。</p>}
            </SettingsDisclosure>
          )}
        </section>
      )}
      <SettingsDisclosure className="lab-secondary" label="使用已有邀请码加入课题组">
        <form
          className="lab-entry-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && code.trim()) void preview();
          }}
        >
          <InviteCodeInput
            aria-label="课题组邀请码"
            aria-invalid={Boolean(inviteFailure)}
            aria-describedby={inviteFailure ? "lab-invite-error" : undefined}
            status={inviteFailure ? "error" : undefined}
            placeholder="粘贴负责人发来的邀请码"
            value={code}
            disabled={busy}
            onChange={(value) => {
              setCode(value);
              setInviteFailure("");
            }}
          />
          <Button htmlType="submit" disabled={busy || !code.trim()}>
            查看并加入
          </Button>
        </form>
        {inviteFailure && (
          <div id="lab-invite-error" className="lab-invite-error">
            <Alert type="error" message={inviteFailure} showIcon />
          </div>
        )}
      </SettingsDisclosure>
      {!labs.data.data.groups.some((g) => g.role === "manager") && (
        <section aria-label="创建课题组">
          <h3>创建课题组</h3>
          <form
            className="lab-entry-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && name.trim())
                void run(
                  "createLab",
                  { body: { name: name.trim() } },
                  "课题组已创建。",
                  true,
                );
            }}
          >
            <Input
              aria-label="课题组名称"
              maxLength={100}
              placeholder="课题组名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="primary" htmlType="submit" disabled={busy || !name.trim()}>
              创建课题组
            </Button>
          </form>
        </section>
      )}
      {labs.data.data.invitations.some((i) => !pending(i)) && (
        <SettingsDisclosure className="lab-secondary" label="查看收到的历史邀请">
          {labs.data.data.invitations
            .filter((i) => !pending(i))
            .map((i) => (
              <div className="lab-member-row" key={i.id}>
                <span>
                  {i.labName} · {i.inviterName} 邀请
                </span>
                <span>{describeLabInvitation(i)}</span>
              </div>
            ))}
        </SettingsDisclosure>
      )}
    </div>
  );
}
