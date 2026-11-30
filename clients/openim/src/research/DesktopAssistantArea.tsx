import { ArrowRightOutlined, SendOutlined } from "@ant-design/icons";
import type { AgentTurn, RequestFor } from "@research-agent-platform/contracts";
import { Button, Input } from "antd";
import {
  type FormEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocation, useMatch } from "react-router-dom";

import { useUserStore } from "@/store";

import { researchApi, ResearchApiError } from "./api";
import { registerAgentProgress } from "./agent-progress";
import { isPendingAgentReply } from "./agent-progress-state";
import {
  AssistantPageContextProvider,
  useAssistantPageContext,
} from "./assistant-page-context";
import {
  assistantTaskPaperRequest,
  selectedTaskPapers,
  type AssistantTaskPaperSelection,
} from "./assistant-task-paper";
import { AssistantTaskPaperAction } from "./AssistantTaskPaperAction";
import { PersonalReceiptCard } from "./PersonalReceiptCard";
import { withRequestDeadline } from "./request-deadline";
import { ResearchTurnStatus } from "./ResearchTurnStatus";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { getServiceVersion, subscribeServiceVersion } from "./service-version";
import { useResearchStore } from "./store";
import {
  captureOwnAssistantConversation,
  useOwnAssistantConversation,
} from "./useOwnAssistantConversation";
import { useResearchRead } from "./useResearchRead";
import { workbenchTaskTarget, type WorkbenchTaskKind } from "./workbench-links";
import { workbenchView } from "./workbench-view";
import "./desktop-assistant-area.scss";

type MessageBody = RequestFor<"agentChatMessage">["body"];
type SendAttempt = {
  id: string;
  conversationId: string;
  body: MessageBody;
};
type SendFlight = { controller: AbortController; page: string; dispatching: boolean };
type AssistantReply = {
  messageId: string;
  conversationId: string;
  imId: string;
  turn: AgentTurn | null;
};
type PaperAction = {
  id: string;
  text: string;
  papers: AssistantTaskPaperSelection[];
  currentTaskId?: string;
  currentTaskKind?: WorkbenchTaskKind;
  completed?: boolean;
};
type ConfirmedPaperRequest = Pick<PaperAction, "id" | "text">;
type PaperHistoryWrite = ConfirmedPaperRequest & { error?: string };

const routeLabels: Record<string, string> = {
  contact: "通讯录",
  dsh: "科研工作台",
  workbench: "任务",
  me: "我的",
  library: "资料",
  square: "广场",
};

function AssistantTurn({ reply }: { reply: AssistantReply }) {
  const generation = useResearchStore((state) => state.generation);
  const manager = useResearchStore((state) => state.actor?.isLabManager ?? false);
  const [lastTurn, setLastTurn] = useState(reply.turn);
  const [collapsed, setCollapsed] = useState(false);
  const replyBodyId = useId();
  const turnId = lastTurn?.id;
  const turnRead = useResearchRead(
    async (signal) => {
      const { data } = await researchApi("chatTurn", {
        params: { id: turnId! },
        signal,
      });
      if (
        data.id !== turnId ||
        data.conversationId !== reply.conversationId ||
        data.agentContactId !== lastTurn?.agentContactId
      )
        throw new Error("回复状态与当前会话不一致，请重新读取。");
      return data;
    },
    turnId ?? "",
    !!turnId && isPendingAgentReply(lastTurn?.status),
    { poll: (turn) => !turn || isPendingAgentReply(turn.status) },
  );
  const turn = turnRead.data ?? lastTurn;
  const messageId = turn?.outputMessageId;
  const messageRead = useResearchRead(
    async (signal) => {
      const { data } = await researchApi("chatMessageDetails", {
        params: { id: reply.conversationId, messageId: messageId! },
        signal,
      });
      const message = data.message;
      if (
        message.id !== messageId ||
        message.conversationId !== reply.conversationId ||
        message.turnId !== turn?.id ||
        message.origin === "human"
      )
        throw new Error("回复与当前会话不一致，请重新读取。");
      return data.withdrawn ? null : message.text;
    },
    `${turn?.id ?? ""}:${messageId ?? ""}`,
    !!messageId,
    { poll: false },
  );
  const retry = (next: AgentTurn) => {
    registerAgentProgress(generation, reply.imId, next);
    setLastTurn(next);
  };
  const readError = turnRead.error || messageRead.error;
  const canCollapse = Boolean(messageRead.data) && !readError;
  const bodyHidden = canCollapse && collapsed;

  return (
    <div className="desktop-assistant-reply" data-collapsed={bodyHidden}>
      {canCollapse && (
        <Button
          type="link"
          size="small"
          aria-expanded={!bodyHidden}
          aria-controls={replyBodyId}
          onClick={() => setCollapsed((current) => !current)}
        >
          {bodyHidden ? "展开回复" : "收起回复"}
        </Button>
      )}
      <div
        className="desktop-assistant-reply-body"
        id={replyBodyId}
        aria-live="polite"
        hidden={bodyHidden}
      >
        {readError ? (
          <div className="desktop-assistant-status" role="alert">
            <span>{readError}</span>
            <Button
              type="link"
              size="small"
              onClick={() => void (turnRead.error ? turnRead : messageRead).refresh()}
            >
              重新读取
            </Button>
          </div>
        ) : messageRead.data ? (
          <SafeMessageMarkdown text={messageRead.data} />
        ) : messageRead.data === null ? (
          <p role="status">这条回复已撤回或正文不可用。</p>
        ) : !turn || messageId || isPendingAgentReply(turn.status) ? (
          <p role="status">
            {!turn ? "消息已保存。" : messageId ? "正在读取助理回复…" : "助理正在回复…"}
          </p>
        ) : null}
        {turn && <PersonalReceiptCard turn={turn} compact />}
        {turn && !messageId && (
          <ResearchTurnStatus
            turn={turn}
            manager={manager}
            compact
            hideLabel={isPendingAgentReply(turn.status)}
            onRetried={retry}
          />
        )}
      </div>
    </div>
  );
}

function DesktopAssistantComposer({ visible }: { visible: boolean }) {
  const pageContext = useAssistantPageContext();
  const location = useLocation();
  const inWorkbench = useMatch("/workbench");
  const inNativeWorkbench = useMatch("/dsh");
  const ownChat = useOwnAssistantConversation();
  const coordinator = useResearchStore((state) => state.session?.coordinator);
  const actorId = useResearchStore((state) => state.actor?.member.id);
  const sessionActorId = useResearchStore((state) => state.sessionActorId);
  const sessionImUserId = useResearchStore((state) =>
    state.session?.status === "available" ? state.session.user?.userID : undefined,
  );
  const imUser = useUserStore((state) => state.selfInfo.userID);
  const loggingIn = useUserStore((state) => state.isLogining);
  const imReady = useUserStore(
    (state) =>
      !state.isLogining &&
      state.connectState === "success" &&
      state.syncState === "success",
  );
  const version = useSyncExternalStore(
    subscribeServiceVersion,
    getServiceVersion,
    getServiceVersion,
  );
  const [major, minor] = version?.split(".").map(Number) ?? [];
  const supportsPageContext = major > 0 || (major === 0 && minor >= 58);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState<SendAttempt>();
  const [reply, setReply] = useState<AssistantReply>();
  const [paperAction, setPaperAction] = useState<PaperAction>();
  const actionPending = !!paperAction && !paperAction.completed;
  const [papers, setPapers] = useState<AssistantTaskPaperSelection[]>([]);
  const [paperHistory, setPaperHistory] = useState<PaperHistoryWrite[]>([]);
  const historyFlights = useRef(new Map<string, AbortController>());
  const flight = useRef<SendFlight>();
  const mounted = useRef(false);
  const label =
    pageContext?.label ?? routeLabels[location.pathname.split("/")[1]] ?? "工作区";
  const selection = pageContext?.selection;
  const page = JSON.stringify([
    location.key,
    label,
    selection,
    pageContext?.selections,
    pageContext?.reference,
  ]);
  const currentPage = useRef(page);
  currentPage.current = page;
  const ready =
    !loggingIn &&
    !!actorId &&
    actorId === sessionActorId &&
    !!imUser &&
    imUser === sessionImUserId &&
    coordinator?.kind === "personal" &&
    !!coordinator.peerUserID;
  const params = new URLSearchParams(location.search);
  const task = workbenchTaskTarget(params);
  const workbenchTab = workbenchView(params).tab;
  const inTasks = !!inWorkbench && workbenchTab !== "history";
  const taskPage = inTasks || (!!inNativeWorkbench && task.valid);
  const savingPaperHistory = paperHistory.some((item) => !item.error);
  useLayoutEffect(() => {
    const request = flight.current;
    if (request && !request.dispatching && request.page !== page)
      request.controller.abort();
  }, [page]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flight.current?.controller.abort();
      for (const controller of historyFlights.current.values()) controller.abort();
    };
  }, []);
  useLayoutEffect(() => {
    if (pageContext?.kind !== "library") return;
    const selected = selectedTaskPapers(pageContext);
    if (pageContext.selections || selected.length) setPapers(selected);
  }, [pageContext]);

  const recordConfirmedRequest = async ({ id, text }: ConfirmedPaperRequest) => {
    if (historyFlights.current.has(id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    historyFlights.current.set(id, controller);
    setPaperHistory((current) => [
      ...current.filter((item) => item.id !== id),
      { id, text },
    ]);
    try {
      const target = captureOwnAssistantConversation();
      const conversation = await target.read(signal);
      if (!target.isCurrent() || signal.aborted) return;
      if (!conversation.allowedActions.includes("send"))
        throw new Error("当前账号暂时无法保存聊天记录。");
      const { data } = await researchApi("sendChatMessage", {
        params: { id: conversation.id },
        body: { text, intent: "chat" },
        idempotencyKey: id,
        signal,
      });
      if (!target.isCurrent() || signal.aborted) return;
      if (
        data.message.conversationId !== conversation.id ||
        data.message.origin !== "human" ||
        data.message.text !== text ||
        data.turn !== null
      )
        throw new Error("保存回执与当前私聊不一致。");
      setPaperHistory((current) => current.filter((item) => item.id !== id));
    } catch (failure) {
      if (mounted.current && !signal.aborted)
        setPaperHistory((current) =>
          current.map((item) =>
            item.id !== id
              ? item
              : {
                  ...item,
                  error: failure instanceof Error ? failure.message : "请稍后重试。",
                },
          ),
        );
    } finally {
      historyFlights.current.delete(id);
    }
  };

  const changeDraft = (value: string) => {
    setDraft(value);
    if (attempt && value.trim() !== attempt.body.text) {
      setAttempt(undefined);
      setError("");
    }
  };
  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (
      !text ||
      !ready ||
      flight.current ||
      opening ||
      actionPending ||
      historyFlights.current.size
    )
      return;
    if (!attempt && assistantTaskPaperRequest(text)) {
      if (!taskPage) {
        setError("请打开任务页，再核对要加入的论文和任务。");
        return;
      }
      setError("");
      const teamView = inTasks && workbenchTab === "team";
      const currentTaskId =
        task.valid && (!teamView || task.kind === "research")
          ? task.id ?? undefined
          : undefined;
      setPaperAction({
        id: crypto.randomUUID(),
        text,
        papers,
        currentTaskId,
        currentTaskKind:
          teamView || (currentTaskId && task.kind === "research")
            ? "research"
            : currentTaskId
            ? "personal"
            : undefined,
      });
      return;
    }
    const request: SendFlight = {
      page,
      controller: new AbortController(),
      dispatching: false,
    };
    flight.current = request;
    setBusy(true);
    setError("");
    let isSameAccount: () => boolean = () => !request.controller.signal.aborted;
    const { signal } = request.controller;
    try {
      const target = captureOwnAssistantConversation();
      isSameAccount = target.isCurrent;
      const conversationId = target.mapping.researchConversationId;
      const retry =
        attempt?.conversationId === conversationId && attempt.body.text === text
          ? attempt
          : undefined;
      const readPage = pageContext?.read;
      const [conversation, evidence] = await Promise.all([
        target.read(signal),
        !retry && supportsPageContext && readPage
          ? withRequestDeadline(
              (readSignal) => readPage(text, readSignal),
              30000,
              signal,
            )
          : undefined,
      ]);
      if (!isSameAccount()) return;
      if (signal.aborted || currentPage.current !== request.page)
        throw new Error("页面已切换，请核对草稿后发送。");
      if (!conversation.allowedActions.includes("send"))
        throw new Error("当前账号暂时无法向个人助理发送消息。");
      const contextLabel = (selection ? `${label} · ${selection.label}` : label).slice(
        0,
        500,
      );
      let contextBudget = 6000;
      const selectedEvidence = (evidence ?? []).slice(0, 8).flatMap((entry) => {
        const cleaned = entry.text.trim().slice(0, Math.min(contextBudget, 1800));
        if (!cleaned || !entry.label.trim()) return [];
        contextBudget -= cleaned.length;
        return [
          {
            label: entry.label.trim().slice(0, 200),
            text: cleaned,
            ...(entry.citation?.trim()
              ? { citation: entry.citation.trim().slice(0, 500) }
              : {}),
          },
        ];
      });
      const next: SendAttempt = retry ?? {
        id: crypto.randomUUID(),
        conversationId,
        body: {
          text,
          continuous: true,
          ...(supportsPageContext
            ? {
                pageContext: {
                  label: contextLabel,
                  evidence: selectedEvidence,
                  ...(pageContext?.reference
                    ? { reference: pageContext.reference }
                    : {}),
                },
              }
            : {}),
        },
      };
      setAttempt(next);
      request.dispatching = true;
      const { data } = await researchApi("agentChatMessage", {
        params: { id: conversationId },
        body: next.body,
        idempotencyKey: next.id,
        signal,
      });
      if (!isSameAccount() || signal.aborted) return;
      if (
        data.message.conversationId !== conversationId ||
        data.message.origin !== "human" ||
        (data.turn && data.turn.conversationId !== conversationId)
      )
        throw new Error("发送回执与个人助理会话不一致，请重试核对。");
      const imId = target.mapping.imConversationID;
      if (data.turn)
        registerAgentProgress(target.generation, imId, data.turn, { inputText: text });
      setReply({ messageId: data.message.id, conversationId, imId, turn: data.turn });
      setDraft("");
      setAttempt(undefined);
    } catch (failure) {
      if (mounted.current && isSameAccount()) {
        if (
          request.dispatching &&
          failure instanceof ResearchApiError &&
          (failure.code === "VALIDATION_ERROR" ||
            (failure.status >= 400 && failure.status < 500))
        )
          setAttempt(undefined);
        const changedPage =
          !request.dispatching && currentPage.current !== request.page;
        setError(
          changedPage
            ? "页面已切换，请核对草稿后发送。"
            : failure instanceof Error
            ? failure.message
            : "消息暂未确认，请重试。",
        );
      }
    } finally {
      if (!request.dispatching) request.controller.abort();
      if (flight.current === request) {
        flight.current = undefined;
        if (mounted.current) setBusy(false);
      }
    }
  };
  const openChat = async () => {
    if (opening || busy) return;
    setOpening(true);
    try {
      const text = attempt ? undefined : draft;
      const selectedLabels = pageContext?.selections?.length
        ? pageContext.selections.map((item) => item.label)
        : selection
        ? [selection.label]
        : [];
      const contextNames = [...new Set([label, ...selectedLabels])].join(" · ");
      const hint =
        selectedLabels.length || pageContext?.reference
          ? `当前查看 · ${contextNames.slice(0, 500)}`
          : undefined;
      if ((await ownChat(text, hint)) && text) {
        setDraft("");
        setAttempt(undefined);
        setError("");
      }
    } finally {
      setOpening(false);
    }
  };

  return (
    <section className="desktop-assistant-area" aria-label="个人助理" hidden={!visible}>
      <div className="desktop-assistant-panel">
        {reply && <AssistantTurn key={reply.messageId} reply={reply} />}
        {paperAction && (
          <div className="desktop-assistant-action">
            <AssistantTaskPaperAction
              key={paperAction.id}
              text={paperAction.text}
              papers={paperAction.papers}
              currentTaskId={paperAction.currentTaskId}
              currentTaskKind={paperAction.currentTaskKind}
              onClose={() => setPaperAction(undefined)}
              onSaved={() => {
                setDraft((current) =>
                  current.trim() === paperAction.text ? "" : current,
                );
                setPaperAction((current) =>
                  current?.id === paperAction.id
                    ? { ...current, completed: true }
                    : current,
                );
                void recordConfirmedRequest(paperAction);
              }}
            />
          </div>
        )}
        {paperHistory.map((item) => (
          <div
            className="desktop-assistant-status"
            key={item.id}
            role={item.error ? "alert" : "status"}
          >
            <span>
              {item.error
                ? `论文已加入任务，聊天记录未确认。 ${item.error}`
                : "正在保存本次请求到私聊…"}
            </span>
            {item.error && (
              <Button
                type="link"
                size="small"
                disabled={!ready || busy}
                onClick={() => void recordConfirmedRequest(item)}
              >
                重试保存聊天记录
              </Button>
            )}
          </div>
        ))}
        <form className="desktop-assistant-form" onSubmit={send}>
          <div className="desktop-assistant-heading">
            <strong>个人助理</strong>
            <span title={selection?.label}>
              {supportsPageContext
                ? `当前页 · ${selection?.label || label}`
                : version
                ? "当前服务暂不支持页面内容"
                : label}
            </span>
            {taskPage && papers.length > 0 && <span>已选 {papers.length} 篇论文</span>}
          </div>
          <Input.TextArea
            aria-label="与个人助理聊天"
            placeholder="发消息给个人助理"
            rows={1}
            maxLength={8000}
            readOnly={busy || opening || actionPending}
            value={draft}
            onChange={(event) => changeDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button
            type="primary"
            htmlType="submit"
            icon={<SendOutlined />}
            loading={busy}
            disabled={
              !draft.trim() || !ready || opening || actionPending || savingPaperHistory
            }
          >
            {attempt && !busy ? "重试原消息" : "发送"}
          </Button>
          <Button
            type="text"
            htmlType="button"
            icon={<ArrowRightOutlined />}
            title="在同一私聊里发送图片或附件"
            loading={opening}
            disabled={!ready || !imReady || busy || actionPending}
            onClick={() => void openChat()}
          >
            去聊天
          </Button>
          {error && (
            <div className="desktop-assistant-error" role="alert">
              {error}
              {attempt ? " 重试会使用原消息和原页面内容。" : ""}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}

/** Keep the same account-scoped composer across desktop route changes. */
export function DesktopAssistantArea({ children }: { children: ReactNode }) {
  const inChat = useMatch("/chat/*");
  const generation = useResearchStore((state) => state.generation);
  const actor = useResearchStore((state) => state.actor?.member.id);
  const coordinator = useResearchStore(
    (state) => state.session?.coordinator?.researchConversationId,
  );
  const imUser = useUserStore((state) => state.selfInfo.userID);
  return (
    <AssistantPageContextProvider
      key={`${generation}:${actor}:${imUser}:${coordinator}`}
    >
      <div className="desktop-assistant-stage">
        <div className="desktop-assistant-page">{children}</div>
        <DesktopAssistantComposer visible={!inChat} />
      </div>
    </AssistantPageContextProvider>
  );
}
