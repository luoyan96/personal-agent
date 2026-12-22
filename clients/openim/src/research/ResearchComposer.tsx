import { Alert, Button, Checkbox, InputNumber, Modal, Select, Space } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { AgentTurn, RequestFor } from "@research-agent-platform/contracts";
type ChatResource = NonNullable<
  RequestFor<"sendChatMessage">["body"]["context"]
>[number];
import { useConversationStore, useUserStore } from "@/store";
import { emit } from "@/utils/events";
import { researchApi, researchMode, ResearchApiError } from "./api";
import { useResearchStore } from "./store";
import { useResearchRead } from "./useResearchRead";
import { ResearchTurnStatus } from "./ResearchTurnStatus";
import { DownOutlined, UpOutlined } from "@ant-design/icons";
import {
  useAgentChatOperation,
  type AgentChatOperation,
} from "./useAgentChatOperation";
import { useResearchContactChat } from "./useResearchContactChat";
import { CreatedAgentChatButton } from "./CreatedAgentChatButton";
import { PersonalReceiptCard } from "./PersonalReceiptCard";
import { peerChatRequest } from "./peer-library-runtime";
import { registerAgentProgress, useTrackedReply } from "./agent-progress";
import { isPendingAgentReply } from "./agent-progress-state";
import { groupMessageBody, type SelectedMention } from "./group-mentions";
import { useGroupChatRoster, groupContactDescription } from "./GroupChatRoster";
import { isVisitingPersonalAgent } from "./agent-consultation";

import { useSkillChatSelection } from "./SkillLibrary";
export type PreparedResearchSend =
  | {
      route: "agentChatMessage";
      conversationId: string;
      body: RequestFor<"agentChatMessage">["body"];
    }
  | {
      route: "sendChatMessage";
      conversationId: string;
      body: RequestFor<"sendChatMessage">["body"];
    }
  | {
      route: "agentFileMessage";
      conversationId: string;
      body: RequestFor<"agentFileMessage">["body"];
      idempotencyKey?: string;
    };

export function useResearchComposer() {
  const captureOperation = useAgentChatOperation();
  const openAgentChat = useResearchContactChat();
  const freshCreation = useRef<{
    turnId?: string;
    operation: AgentChatOperation;
    attempted: boolean;
  }>();
  const sendIntent = useRef(0);
  const [creationFailure, setCreationFailure] = useState<{
    turnId: string;
    message: string;
  }>();
  const conversation = useConversationStore((s) => s.currentConversation);
  const imID = conversation?.conversationID;
  const mapping = useResearchStore((s) =>
    s.mappings.find((m) => m.imConversationID === imID),
  );
  const contacts = useResearchStore((s) => s.contacts);
  const actorGeneration = useResearchStore((s) => s.generation);
  const actorId = useResearchStore((s) => s.actor?.member.id);
  const peer = contacts.find((c) => c.userID === conversation?.userID)?.contact;
  const manager = useResearchStore((s) => s.actor?.isLabManager || false);
  const canonical = useResearchRead(
    () =>
      researchApi("chatConversation", {
        params: { id: mapping?.researchConversationId || "" },
      }),
    `${mapping?.researchConversationId || ""}:${peer?.profile.version ?? 0}:${
      peer?.allowedActions.join(",") ?? ""
    }`,
    researchMode && !!mapping,
  );
  const [advanced, setAdvanced] = useState(false);
  const groupRoster = useGroupChatRoster();
  const [externalConsent, setExternalConsent] = useState(false);
  const [mode, setMode] = useState<"chat" | "ask_agent">("chat"),
    [agentId, setAgentId] = useState(""),
    [maxTokens, setTokens] = useState(4000),
    [maxSeconds, setSeconds] = useState(90),
    [turnSnapshot, setTurn] = useState<{
      generation: number;
      imID?: string;
      turn: AgentTurn;
    }>(),
    [context, setContext] = useState<ChatResource[]>([]),
    [open, setOpen] = useState(false);
  const agents =
    canonical.data?.data.members
      .filter((m) => m.status === "joined")
      .flatMap((m) => {
        const contact =
          mapping?.kind === "group"
            ? groupRoster.data?.data.find((c) => c.id === m.contactId)
            : contacts.find((c) => c.contact.id === m.contactId)?.contact;
        return contact && contact.identity.kind !== "human" ? [contact] : [];
      }) || [];
  const isDirectAgent =
    !!mapping && mapping.kind !== "group" && !!peer && peer.identity.kind !== "human";
  const consultation =
    researchMode && !!peer && !conversation?.groupID && isVisitingPersonalAgent(peer, actorId);
  const consultationClosed =
    consultation && !!canonical.data && !canonical.data.data.allowedActions.includes("send");
  const consultationNeedsModel =
    consultation && (peer?.availability.reason === "missing_credentials" || peer?.availability.status === "disabled");
  const consultationUnavailable = consultation && peer?.availability.reason === "platform_disabled";
  const external = isDirectAgent ? peer?.agentRuntime : undefined;
  const externalReady = !!external && peer?.availability.status === "available";
  const skillChat = useSkillChatSelection(
    peer?.id,
    `${actorGeneration}:${imID}`,
    researchMode && isDirectAgent && !external && !advanced && !consultation,
  );
  const externalScope = `${imID}:${actorGeneration}:${external?.serviceOrigin}:${external?.callerAllowed}`;
  const consentAvailable = useRef(externalConsent);
  consentAvailable.current = externalConsent;
  useEffect(() => {
    setExternalConsent(false);
    setAdvanced(false);
  }, [externalScope]);
  const turn =
    turnSnapshot?.generation === actorGeneration && turnSnapshot.imID === imID
      ? turnSnapshot.turn
      : undefined;
  const trackedReply = useTrackedReply(actorGeneration, imID, turn?.id);
  const turnRead = useResearchRead(
    () => researchApi("chatTurn", { params: { id: turn?.id || "" } }),
    `${imID}:${turn?.id || ""}`,
    !trackedReply && !!turn && turn.conversationId === mapping?.researchConversationId,
  );
  const currentTurn = trackedReply ? trackedReply.turn : turnRead.data?.data || turn;
  useEffect(() => {
    const fresh = freshCreation.current;
    if (
      !fresh ||
      fresh.attempted ||
      !currentTurn ||
      fresh.turnId !== currentTurn.id ||
      currentTurn.conversationId !== mapping?.researchConversationId ||
      !fresh.operation.isCurrent()
    )
      return;
    if (
      ["failed", "unavailable", "cancelled", "interrupted", "waiting_input"].includes(
        currentTurn.status,
      )
    ) {
      fresh.operation.dispose();
      freshCreation.current = undefined;
      return;
    }
    if (currentTurn.status !== "succeeded") return;
    const delegated =
      currentTurn.assistantReceipt?.kind === "delegate"
        ? currentTurn.assistantReceipt
        : undefined;
    const created =
      currentTurn.purpose === "create_agent" ? currentTurn.createdAgent : delegated;
    if (!created) {
      fresh.operation.dispose();
      freshCreation.current = undefined;
      return;
    }
    fresh.attempted = true;
    void openAgentChat(created.contactId, fresh.operation.isCurrent, {
      expectedConversationId: created.conversationId,
      onTarget: fresh.operation.allowTarget,
      requireOwnLocal: !!delegated,
    })
      .catch((error) => {
        if (fresh.operation.isCurrent())
          setCreationFailure({
            turnId: currentTurn.id,
            message:
              error instanceof Error ? error.message : "聊天暂未打开，请稍后重试。",
          });
      })
      .finally(() => fresh.operation.dispose());
  }, [currentTurn, mapping?.researchConversationId, openAgentChat]);
  useEffect(() => {
    setContext([]);
    setOpen(false);
    setTurn(undefined);
    setAdvanced(false);
    const peer = contacts.find((c) => c.userID === conversation?.userID)?.contact;
    setAgentId(peer && peer.identity.kind !== "human" ? peer.id : "");
    setMode("chat");
    setCreationFailure(undefined);
  }, [imID, actorGeneration]);
  const mentionContacts = useMemo(
    () =>
      canonical.data?.data.members
        .filter((member) => member.status === "joined")
        .flatMap((member) => {
          const contact = groupRoster.data?.data.find(
            (item) => item.id === member.contactId,
          );
          return contact
            ? [
                {
                  id: contact.id,
                  displayName: contact.displayName,
                  agent: contact.identity.kind !== "human",
                  external: !!contact.agentRuntime,
                  unavailable:
                    contact.identity.kind !== "human" &&
                    contact.availability.status !== "available",
                  unavailableReason: contact.availability.reason
                    ? {
                        platform_disabled: "平台暂未启用，请联系管理员",
                        lab_disabled: "课题组暂未启用，请联系负责人",
                        missing_credentials: "服务尚未配置，请联系管理员",
                        capability_unavailable: "服务暂不可用，请稍后重试",
                        owner_authorization_required: "需要助手所属用户开放使用权限",
                        not_connected: "助手尚未连接，请联系所属用户",
                      }[contact.availability.reason]
                    : "暂不可用，请联系助手所属用户",
                  ownerLabel: groupContactDescription(
                    contact,
                    groupRoster.data?.data || [],
                    actorId,
                  ),
                },
              ]
            : [];
        }) || [],
    [canonical.data?.data.members, groupRoster.data, actorId],
  );

  const prepareResearch = (
    text: string,
    mentions?: SelectedMention[],
  ): Exclude<PreparedResearchSend, { route: "agentFileMessage" }> | undefined => {
    const advancedRequest = !consultation && advanced && mode === "ask_agent";
    const useMentions = !advanced || !!mentions?.length;
    if (
      researchMode &&
      mapping?.kind === "group" &&
      useMentions &&
      (mentions?.length || text.trimStart().startsWith("@")) &&
      !groupRoster.data
    )
      throw new Error("群成员名单尚未读取，请稍后重试；若持续失败，请确认后台已升级。");
    const addressed =
      researchMode && mapping?.kind === "group" && useMentions
        ? groupMessageBody(text, mentionContacts, mentions)
        : undefined;
    if (addressed) {
      if (!mapping || !canonical.data?.data.allowedActions.includes("send"))
        throw new Error("当前群聊尚未允许发送，请等待同步完成。");
      return {
        route: "sendChatMessage",
        conversationId: mapping.researchConversationId,
        body: {
          ...addressed,
          ...(advancedRequest && addressed.intent === "ask_agent"
            ? { budget: { maxTokens, maxSeconds }, context: [...context] }
            : {}),
        },
      };
    }
    if (external && (!external.callerAllowed || !consentAvailable.current))
      throw new Error(
        external.callerAllowed
          ? "请先明确授权将本条文字发送到外部服务。"
          : "Agent 所属用户未授权当前账号调用该外部服务。",
      );
    if (external && !externalReady)
      throw new Error(
        "此 Agent 的外部连接当前不可用，请所属用户核对连接配置；不会改用个人模型。",
      );
    if (external && advancedRequest)
      throw new Error("本站外部接入只转发本条文字，不转发本站的协作、记忆或附件。");
    if (consultationClosed) throw new Error("这位助理暂不开放咨询。");
    if (consultation && !isDirectAgent) throw new Error("正在同步咨询会话，请稍后再试。");
    if (consultationNeedsModel) throw new Error("请先在模型设置中配置你的模型 API。");
    if (consultationUnavailable) throw new Error("服务暂未开启模型调用。");
    if (!researchMode || (!isDirectAgent && !advancedRequest)) return undefined;
    if (
      !mapping ||
      !canonical.data?.data.allowedActions.includes("send") ||
      (advancedRequest ? !agents.some((a) => a.id === agentId) : agents.length !== 1)
    )
      throw new Error("请确认当前会话权限，并选择实际已加入的 AI");
    // Consume the external permission at the click, never for the next queued text.
    if (external) {
      consentAvailable.current = false;
      setExternalConsent(false);
    }
    return advancedRequest
      ? {
          route: "sendChatMessage",
          conversationId: mapping.researchConversationId,
          body: {
            text,
            intent: "ask_agent",
            agentContactId: agentId,
            budget: { maxTokens, maxSeconds },
            mentions: [],
            context: [...context],
          },
        }
      : {
          route: "agentChatMessage",
          conversationId: mapping.researchConversationId,
          body: {
            text,
            ...(external ? { externalConsent: true } : { continuous: true }),
            ...(skillChat.selection
              ? { skill: skillChat.selection }
              : !external && !consultation &&
                peer?.profile.role === "coordinator" &&
                peerChatRequest(text)
              ? { peerFileRequest: peerChatRequest(text) }
              : {}),
          },
        };
  };
  const acceptSendIntent = () => {
    freshCreation.current?.operation.dispose();
    freshCreation.current = undefined;
    setCreationFailure(undefined);
    return ++sendIntent.current;
  };
  const sendPrepared = async (
    prepared: PreparedResearchSend,
    idempotencyKey: string,
    isCurrent: () => boolean,
    intent: number,
    signal: AbortSignal,
  ) => {
    if (!isCurrent())
      throw new Error("会话已切换，这条消息尚未发送，请返回原会话核对。");
    if (mapping?.researchConversationId !== prepared.conversationId)
      throw new Error("原会话映射已变化，请先核对原发送记录；不会转发到其他会话。");
    const generation = useResearchStore.getState().generation;
    const memberId = useResearchStore.getState().actor?.member.id;
    const selfUserID = useUserStore.getState().selfInfo.userID;
    const operation = captureOperation();
    const fresh = {
      operation,
      attempted: false,
      turnId: undefined as string | undefined,
    };
    if (intent === sendIntent.current) freshCreation.current = fresh;
    let result;
    try {
      result =
        prepared.route === "sendChatMessage"
          ? await researchApi("sendChatMessage", {
              params: { id: prepared.conversationId },
              body: prepared.body,
              idempotencyKey,
              signal,
            })
          : prepared.route === "agentFileMessage"
          ? await researchApi("agentFileMessage", {
              params: { id: prepared.conversationId },
              body: prepared.body,
              idempotencyKey: prepared.idempotencyKey || idempotencyKey,
              signal,
            })
          : await researchApi("agentChatMessage", {
              params: { id: prepared.conversationId },
              body: prepared.body,
              idempotencyKey,
              signal,
            });
    } catch (error) {
      operation.dispose();
      if (freshCreation.current === fresh) freshCreation.current = undefined;
      if (
        external &&
        error instanceof ResearchApiError &&
        error.code === "MODEL_UNAVAILABLE"
      )
        throw new Error(
          "此 Agent 的外部连接当前不可用，请所属用户核对连接配置；不会改用个人模型。",
        );
      throw error;
    }
    if (
      isCurrent() &&
      operation.isCurrent() &&
      useResearchStore.getState().generation === generation &&
      useResearchStore.getState().actor?.member.id === memberId &&
      useConversationStore.getState().currentConversation?.conversationID === imID &&
      useUserStore.getState().selfInfo.userID === selfUserID
    ) {
      const acknowledged: { turn: AgentTurn | null; turns?: AgentTurn[] } = result.data;
      const sentTurns =
        acknowledged.turns ?? (acknowledged.turn ? [acknowledged.turn] : []);
      for (const sentTurn of sentTurns)
        registerAgentProgress(generation, imID || "", sentTurn, {
          displayName:
            mentionContacts.find((c) => c.id === sentTurn.agentContactId)
              ?.displayName || peer?.displayName,
          inputText: result.data.message.text || prepared.body.text,
        });
      if (intent === sendIntent.current)
        setTurn(
          result.data.turn
            ? {
                generation,
                imID,
                turn: result.data.turn,
              }
            : undefined,
        );
      if (
        intent === sendIntent.current &&
        result.data.turn &&
        (result.data.turn.purpose === "create_agent" ||
          (mapping?.kind === "personal" && !external))
      )
        fresh.turnId = result.data.turn.id;
      else {
        operation.dispose();
        if (freshCreation.current === fresh) freshCreation.current = undefined;
      }
      // The pointer still arrives through the canonical outbox and real SDK.
      // Only successful persistence authorizes the UI to follow this request.
      if (imID)
        emit("CHAT_LIST_SCROLL_TO_BOTTOM", {
          conversationID: imID,
          actorGeneration: generation,
          selfUserID,
        });
    } else operation.dispose();
    // Only the canonical backend outbox publishes the research pointer.
    return result.data;
  };
  const controls =
    researchMode && mapping ? (
      <>
        {consultation && (
          <p className="px-3 py-2 text-xs leading-5 text-slate-600" role="status">
            {consultationClosed
              ? "这位助理暂不开放咨询。"
              : consultationUnavailable
              ? "服务暂未开启模型调用。"
              : "文字咨询 · 使用你的模型 API，调用费用由你承担。"}
            {!consultationClosed && consultationNeedsModel && <> <Link to="/me?view=models">打开模型设置</Link></>}
          </p>
        )}
        {external && (
          <div className="px-3 py-2 text-xs leading-5 text-slate-600">
            <p className="truncate" title={external.serviceOrigin}>
              外部服务：{external.serviceOrigin} · 费用由 Agent 所属用户连接的外部账号承担
            </p>
            {external.callerAllowed ? (
              externalReady ? (
                <Checkbox
                  checked={externalConsent}
                  onChange={(e) => setExternalConsent(e.target.checked)}
                >
                  授权发送本条文字（不含历史、记忆与附件）
                </Checkbox>
              ) : (
                <p className="text-amber-700">
                  {peer?.availability.status === "disabled"
                    ? "外部连接已停用，请所属用户启用。"
                    : "外部连接当前不可用，请所属用户核对连接配置。"}
                </p>
              )
            ) : (
              <p className="text-amber-700">Agent 所属用户尚未允许当前账号调用，请先联系所属用户。</p>
            )}
          </div>
        )}
        {currentTurn && (
          <div className="mx-3">
            <PersonalReceiptCard turn={currentTurn} compact />
          </div>
        )}
        {skillChat.controls}
        {advanced && !consultation && (
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
            <strong>需求与协作</strong>
            <Select
              size="small"
              aria-label="发送方式"
              value={mode}
              onChange={setMode}
              options={[
                { value: "chat", label: "普通聊天" },
                { value: "ask_agent", label: "提出协作需求" },
              ]}
            />
            {mode === "ask_agent" && (
              <>
                <Select
                  size="small"
                  aria-label="请求的 AI"
                  value={agentId || undefined}
                  placeholder="选择已加入 AI"
                  onChange={setAgentId}
                  options={agents.map((agent) => ({
                    value: agent.id,
                    label: `${agent.displayName} · ${groupContactDescription(
                      agent,
                      groupRoster.data?.data || [],
                      actorId,
                    )}`,
                  }))}
                />
                <Button size="small" onClick={() => setOpen(true)}>
                  材料与预算 ({context.length})
                </Button>
              </>
            )}
            <span className="text-slate-500">
              正文中选中的 @成员优先；材料与预算用于本次协作请求。
            </span>
          </div>
        )}
        {canonical.error && <Alert type="error" message={canonical.error} />}
        {currentTurn?.assistantReceipt?.kind === "delegate" &&
          creationFailure?.turnId === currentTurn.id && (
            <div className="mx-3 mt-1">
              <CreatedAgentChatButton
                created={currentTurn.assistantReceipt}
                delegated
                initialFailure={creationFailure.message}
              />
            </div>
          )}
        {currentTurn?.purpose === "create_agent" &&
          currentTurn.status === "succeeded" &&
          currentTurn.createdAgent &&
          currentTurn.conversationId === mapping.researchConversationId && (
            <div className="mx-3 mt-1 flex min-w-0 items-start gap-2">
              <span
                className="min-w-0 flex-1 truncate text-xs text-slate-600"
                title={currentTurn.createdAgent.displayName}
              >
                {currentTurn.createdAgent.reused ? "已找到" : "已添加"}{" "}
                {currentTurn.createdAgent.displayName}
              </span>
              <CreatedAgentChatButton
                created={currentTurn.createdAgent}
                initialFailure={
                  creationFailure?.turnId === currentTurn.id
                    ? creationFailure.message
                    : ""
                }
              />
            </div>
          )}
        {mapping.kind !== "group" &&
          currentTurn &&
          (advanced || currentTurn.status !== "succeeded") &&
          (!trackedReply || (advanced && currentTurn.status === "succeeded")) &&
          !isPendingAgentReply(currentTurn.status) &&
          turn?.conversationId === mapping.researchConversationId && (
            <div className="mx-3 mt-1">
              {turnRead.error && (
                <p className="text-red-700">
                  当前状态无法确认，以下为上次记录。{turnRead.error}
                </p>
              )}
              <ResearchTurnStatus
                turn={currentTurn}
                manager={manager}
                compact
                onRetried={
                  turnRead.data && !turnRead.error
                    ? (next) => {
                        setTurn({ generation: actorGeneration, imID, turn: next });
                        if (imID) registerAgentProgress(actorGeneration, imID, next);
                      }
                    : undefined
                }
              />
            </div>
          )}
        <Modal
          title="本次 AI 请求的范围"
          open={open}
          onCancel={() => setOpen(false)}
          footer={<Button onClick={() => setOpen(false)}>保存选择</Button>}
        >
          <div className="space-y-3">
            <p>
              仅把明确选择且当前可读取的任务和材料用于本次请求；普通 IM
              附件不会自动导入科研材料。
            </p>
            <Space wrap>
              tokens 上限
              <InputNumber
                min={1}
                max={1000000}
                value={maxTokens}
                onChange={(v) => setTokens(v || 4000)}
              />
              秒数上限
              <InputNumber
                min={1}
                max={86400}
                value={maxSeconds}
                onChange={(v) => setSeconds(v || 90)}
              />
            </Space>
            {canonical.data?.data.taskIds.map((id) => (
              <ContextTask
                key={id}
                taskId={id}
                selected={context}
                onChange={setContext}
              />
            ))}
            {!canonical.data?.data.taskIds.length && (
              <p>暂无可读取的关联任务或材料；本次请求只提交输入文字和当前获准记忆。</p>
            )}
          </div>
        </Modal>
      </>
    ) : null;
  return {
    prepareResearch,
    sendPrepared,
    acceptSendIntent,
    controls,
    mentionContacts,
    consultation,
    isGroup: mapping?.kind === "group",
    isCoordinator: mapping?.kind === "personal",
    advanced,
    advancedToggle:
      researchMode && mapping && agents.length && !external && !consultation ? (
        <Button
          type="text"
          aria-expanded={advanced}
          onClick={() => setAdvanced(!advanced)}
          icon={
            advanced ? <UpOutlined rev={undefined} /> : <DownOutlined rev={undefined} />
          }
        >
          协作设置
        </Button>
      ) : null,
    invalid:
      skillChat.invalid ||
      consultationClosed ||
      consultationNeedsModel ||
      consultationUnavailable ||
      (consultation && !isDirectAgent) ||
      (researchMode &&
        ((advanced && mode === "ask_agent") || isDirectAgent) &&
        ((!!external &&
          (!external.callerAllowed || !externalReady || !externalConsent)) ||
          !canonical.data?.data.allowedActions.includes("send") ||
          (!advanced && agents.length !== 1))),
  };
}
function ContextTask({
  taskId,
  selected,
  onChange,
}: {
  taskId: string;
  selected: ChatResource[];
  onChange: (refs: ChatResource[]) => void;
}) {
  const { data, error } = useResearchRead(
    () => researchApi("task", { params: { id: taskId } }),
    taskId,
  );
  if (!data) return <p>{error || "读取任务材料…"}</p>;
  if (!("task" in data.data))
    return <p>{data.data.title}：接受任务后可选择获准材料。</p>;
  const { task, artifacts } = data.data;
  const refs: { label: string; value: ChatResource }[] = [
    {
      label: `任务：${task.title} / 版本 ${task.version}`,
      value: { kind: "task", ref: { id: task.id, version: task.version } },
    },
    ...(artifacts || [])
      .filter((a) => a.accessStatus !== "revoked")
      .map((a) => ({
        label: `材料：${a.filename} / 版本 ${a.version}`,
        value: { kind: "artifact" as const, ref: { id: a.id, version: a.version } },
      })),
  ];
  return (
    <div>
      {refs.map(({ label, value }) => {
        const checked = selected.some(
          (ref) =>
            ref.kind === value.kind &&
            ref.ref.id === value.ref.id &&
            ref.ref.version === value.ref.version,
        );
        return (
          <label key={value.ref.id} className="my-2 block">
            <input
              type="checkbox"
              checked={checked}
              disabled={!checked && selected.length >= 20}
              onChange={() =>
                onChange(
                  checked
                    ? selected.filter(
                        (ref) =>
                          !(ref.kind === value.kind && ref.ref.id === value.ref.id),
                      )
                    : [
                        ...selected.filter(
                          (ref) =>
                            !(ref.kind === value.kind && ref.ref.id === value.ref.id),
                        ),
                        value,
                      ],
                )
              }
            />{" "}
            {label}
          </label>
        );
      })}
    </div>
  );
}
