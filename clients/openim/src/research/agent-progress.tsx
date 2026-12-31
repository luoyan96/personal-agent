import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import type { AgentTurn, AgentTurnProgress } from "@research-agent-platform/contracts";
import { useConversationStore } from "@/store";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import OIMAvatar from "@/research/ResearchAvatar";
import DesktopWorkCard from "./DesktopWorkCard";
import { useGroupChatRoster, groupContactDescription } from "./GroupChatRoster";
import { useChatOutbox, reconcileAcknowledgedMessages, type ChatSubmission } from "./chat-outbox";
import { isPendingAgentReply, progressNeedsRead } from "./agent-progress-state";
import { onChatRecordChange } from "./chat-record-cache";
import { ResearchTurnStatus } from "./ResearchTurnStatus";
import { coordinatorChatText } from "./chat-reply";
import ChatSticker, { getPersonalStickerId } from "./ChatSticker";
import { progressActivityLabel } from "./agent-turn-timeline";
import { readReply } from "./reply-read";
import { transientReadFailure } from "./read-errors";

export type Entry = {
  generation: number;
  imID: string;
  conversationId: string;
  turnId: string;
  inputMessageId?: string;
  turnVersion?: number;
  finalMessageId?: string | null;
  agentContactId?: string;
  displayName?: string;
  inputText?: string;
  progress?: AgentTurnProgress;
  turn?: AgentTurn;
  cursor?: string;
  progressRevision?: number;
  error?: string;
  errorKind?: "connection" | "unavailable" | "invalid";
  canonicalSeen?: string;
  checkedAt?: number;
  validation?: string;
};
const useProgress = create<{ entries: Entry[]; activeScope?: string }>(() => ({ entries: [] }));
const progressLimit = 8;
const concurrentReads = 3;
function progressMapping(actor: ReturnType<typeof useResearchStore.getState>, imID: string) {
  const mapping = actor.mappings.find(m => m.imConversationID === imID);
  const coordinator = actor.session?.coordinator;
  if (mapping) return mapping;
  if (actor.actor?.member.id && actor.actor.member.id === actor.sessionActorId &&
    actor.session?.status === "available" && coordinator?.kind === "personal" &&
    coordinator.imConversationID === imID) return coordinator;
}

function recentProgress(entries: Entry[], generation: number, imID: string, conversationId?: string) {
  return entries.filter(entry => entry.generation === generation && entry.imID === imID &&
    entry.conversationId === conversationId && !entry.canonicalSeen &&
    (entry.error || (entry.progress && entry.progress.phase !== "superseded")));
}

// The current conversation's live reader owns provisional status and controls.
// History rows may discover turns, then share the live snapshot until the SDK
// delivers the canonical output.
export function useTrackedReply(generation: number, imID: string | undefined, turnId: string | null | undefined) {
  const conversationId = useResearchStore(s => imID ? progressMapping(s, imID)?.researchConversationId : undefined);
  return useProgress(({ entries, activeScope }) => entries.find(entry =>
    entry.generation === generation && entry.imID === imID && entry.turnId === turnId &&
    entry.conversationId === conversationId && activeScope === `${generation}:${imID}:${entry.conversationId}` && !entry.canonicalSeen));
}

type MessageHandoff = {
  generation: number;
  imID: string;
  conversationId: string;
  inputs: Map<string, ChatSubmission>;
  replies: Map<string, Entry>;
};
export const AgentProgressHistory = createContext<{
  messageIds: Set<string>;
  latestOwnId?: string;
  handoff?: MessageHandoff;
}>({ messageIds: new Set() });
export const AgentProgressFooterContext = createContext<{ visible: Entry[]; receipts: ChatSubmission[]; onResize?: () => void }>({
  visible: [], receipts: [],
});
export function AgentProgressFooter() {
  return <AgentReplyProgress workCard {...useContext(AgentProgressFooterContext)} />;
}
export function registerAgentProgress(
  generation: number,
  imID: string,
  turn: Pick<AgentTurn, "id" | "conversationId"> & Partial<Pick<AgentTurn, "agentContactId" | "inputMessageId" | "version" | "outputMessageId">>,
  presentation?: { displayName?: string; inputText?: string },
) {
  const actor = useResearchStore.getState();
  if (
    generation !== actor.generation ||
    progressMapping(actor, imID)?.researchConversationId !==
      turn.conversationId
  )
    return;
  useProgress.setState((s) => {
    const entry = s.entries.find(e => e.generation === generation && e.imID === imID && e.turnId === turn.id);
    const agentContactId = turn.agentContactId || entry?.agentContactId;
    const displayName = presentation?.displayName || entry?.displayName;
    const inputText = presentation?.inputText?.slice(0, 180) || entry?.inputText;
    const newerTurn = turn.version !== undefined && turn.version >= (entry?.turnVersion ?? 0);
    const inputMessageId = newerTurn ? turn.inputMessageId || entry?.inputMessageId : entry?.inputMessageId;
    const finalMessageId = newerTurn ? turn.outputMessageId : entry?.finalMessageId;
    const turnVersion = newerTurn ? turn.version : entry?.turnVersion;
    if (entry) {
      if (entry.agentContactId === agentContactId && entry.displayName === displayName && entry.inputText === inputText &&
        entry.inputMessageId === inputMessageId && entry.finalMessageId === finalMessageId && entry.turnVersion === turnVersion) return s;
      const changedInput = entry.inputMessageId && inputMessageId !== entry.inputMessageId;
      const changedTurn = newerTurn && turnVersion !== entry.turnVersion;
      return { entries: s.entries.map(e => e === entry ? { ...e, agentContactId, displayName, inputText, inputMessageId,
        turnVersion, finalMessageId, ...(changedInput || changedTurn ? { validation: undefined, progress: undefined, progressRevision: undefined, turn: undefined, cursor: undefined, error: undefined, errorKind: undefined, checkedAt: undefined } : {}) } : e) };
    }
    return { entries: [...s.entries, { generation, imID, conversationId: turn.conversationId, turnId: turn.id, agentContactId, displayName, inputText, inputMessageId, turnVersion, finalMessageId }].slice(-100) };
  });
}
export function acknowledgeAgentReply(
  generation: number,
  imID: string,
  turnId: string,
  messageId: string,
) {
  useProgress.setState(s => {
    const entry = s.entries.find(e => e.generation === generation && e.imID === imID && e.turnId === turnId);
    // A mounted canonical row can acknowledge again during another turn's
    // handoff. Publishing an unchanged acknowledgement restarts that render.
    if (!entry || entry.canonicalSeen === messageId) return s;
    return {
      entries: s.entries.map(e => e === entry
        ? { ...e, canonicalSeen: messageId, inputMessageId: e.progress?.inputMessageIds.at(-1) || e.inputMessageId,
          finalMessageId: messageId, progress: undefined, turn: undefined, cursor: undefined, error: undefined }
        : e),
    };
  });
}
export function completeAgentMessageHandoff(generation: number, imID: string, conversationId: string, messageId: string) {
  const actor = useResearchStore.getState();
  if (actor.generation !== generation || progressMapping(actor, imID)?.researchConversationId !== conversationId) return;
  reconcileAcknowledgedMessages(generation, imID, new Set([messageId]));
  const reply = useProgress.getState().entries.find(entry => entry.generation === generation &&
    entry.imID === imID && entry.conversationId === conversationId && !entry.canonicalSeen &&
    (entry.progress?.finalMessageId || entry.finalMessageId) === messageId);
  if (reply) acknowledgeAgentReply(generation, imID, reply.turnId, messageId);
}
useResearchStore.subscribe((next, previous) => {
  if (next.generation !== previous.generation) useProgress.setState({ entries: [], activeScope: undefined });
});

function ReplyTurnControls({ entry, active = false, icons = false, activity, showNextStep = false }: {
  entry: Entry;
  active?: boolean;
  icons?: boolean;
  activity?: string;
  showNextStep?: boolean;
}) {
  const manager = useResearchStore(s => s.actor?.isLabManager || false);
  const turn = entry.turn;
  if (!turn || turn.version < (entry.turnVersion ?? 0) || turn.id !== entry.turnId || turn.conversationId !== entry.conversationId ||
      (entry.agentContactId && turn.agentContactId !== entry.agentContactId))
    return active ? null : <p role="status" className="text-xs text-slate-500">正在核对回复详情…</p>;
  if (active && entry.progress && !isPendingAgentReply(turn.status)) return null;
  if (entry.progress?.phase === "stopped" && (isPendingAgentReply(turn.status) || turn.status === "succeeded"))
    return <p role="status" className="text-slate-600">本次回复已停止。</p>;
  const pending = active && isPendingAgentReply(turn.status);
  return <ResearchTurnStatus turn={turn} manager={manager} compact hideLabel={pending} iconActions={icons && pending}
    activity={activity} showNextStep={showNextStep} onRetried={next => {
    registerAgentProgress(entry.generation, entry.imID, next, { displayName: entry.displayName, inputText: entry.inputText });
    if (next.id !== entry.turnId) useProgress.setState(s => ({ entries: s.entries.map(e => e.turnId === entry.turnId && e.imID === entry.imID && e.generation === entry.generation ? { ...e, progress: e.progress ? { ...e.progress, phase: "superseded", supersededByTurnId: next.id } : e.progress } : e) }));
  }} />;
}

/** Poll once per loaded conversation, independent of the virtualized rows. */
export function useAgentReplyProgress(history: { messageIds: Set<string>; resolvedMessageIds?: Set<string> }, imID: string, anchored = false) {
  const generation = useResearchStore((s) => s.generation);
  const mapping = useResearchStore((s) => progressMapping(s, imID));
  const entries = useProgress((s) => s.entries);
  const submissions = useChatOutbox(s => s.items);
  const conversationId = mapping?.researchConversationId;
  const receipts = useMemo(() => submissions.filter(item => item.generation === generation &&
    item.conversationID === imID && item.state === "acknowledged" &&
    item.receipt?.message.conversationId === conversationId), [submissions, generation, imID, conversationId]);
  const settledIds = anchored ? history.resolvedMessageIds : history.messageIds;
  useEffect(() => {
    for (const item of receipts) for (const turn of item.receipt!.turns)
      registerAgentProgress(generation, imID, turn, { inputText: item.receipt!.message.text || item.text });
    if (settledIds) reconcileAcknowledgedMessages(generation, imID, settledIds);
  }, [generation, imID, mapping?.researchConversationId, submissions, settledIds]);
  useEffect(() => {
    if (!settledIds) return;
    // In own-assistant chat, wait for the authorized history read even when
    // the SDK pointer's row is outside the virtualized viewport.
    for (const entry of entries) {
      const output = entry.progress?.finalMessageId || entry.finalMessageId;
      if (entry.generation === generation && entry.imID === imID &&
        entry.conversationId === mapping?.researchConversationId &&
        !entry.canonicalSeen && output && settledIds.has(output))
        acknowledgeAgentReply(generation, imID, entry.turnId, output);
    }
  }, [entries, generation, imID, mapping?.researchConversationId, settledIds]);
  const scope = `${generation}:${imID}:${mapping?.researchConversationId || ""}`;
  const validation = useRef({ scope, token: crypto.randomUUID() });
  if (validation.current.scope !== scope)
    validation.current = { scope, token: crypto.randomUUID() };
  const token = validation.current.token;
  const epoch = useRef(0);
  useEffect(() => {
    const current = ++epoch.current;
    const abort = new AbortController();
    const conversationId = mapping?.researchConversationId;
    const scopeCurrent = () => {
      const actor = useResearchStore.getState();
      return !abort.signal.aborted && epoch.current === current && actor.generation === generation &&
        Boolean(conversationId) && progressMapping(actor, imID)?.researchConversationId === conversationId &&
        useConversationStore.getState().currentConversation?.conversationID === imID;
    };
    let timer: ReturnType<typeof setTimeout>;
    const flights = new Map<string, { controller: AbortController; current: (e: Entry) => boolean }>();
    const lastRead = new Map<string, number>();
    const nextRead = new Map<string, number>();
    const legacy = new Set<string>();
    const live = new Set<string>();
    const belongs = (e: Entry) => e.generation === generation && e.imID === imID && e.conversationId === conversationId;
    useProgress.setState({ activeScope: scope });
    const read = async (entry: Entry, signal: AbortSignal, sameRead: (e: Entry) => boolean) => {
      const params = { id: entry.turnId };
      const startedAt = Date.now();
      let cursor = entry.validation === token ? entry.cursor : undefined;
      try {
        const snapshot = await readReply(async requestSignal => {
          if (!scopeCurrent() || !useProgress.getState().entries.some(sameRead))
            throw new DOMException("Reply read expired", "AbortError");
          if (!legacy.has(entry.turnId)) {
            try {
              const requestedCursor = cursor;
              cursor = undefined; // On transient failure, retry an immediate snapshot.
              const result = await researchApi("chatTurnLive", { params, query: { cursor: requestedCursor }, signal: requestSignal });
              live.add(entry.turnId);
              return result.data;
            } catch (failure) {
              const status = (failure as { status?: number })?.status;
              if (live.has(entry.turnId) || entry.cursor || (status !== 404 && status !== 501)) throw failure;
              // Older desktop-compatible API installations expose the two legacy reads.
              legacy.add(entry.turnId);
            }
          }
          const { data: progress } = await researchApi("chatTurnProgress", { params, signal: requestSignal });
          const { data: turn } = await researchApi("chatTurn", { params, signal: requestSignal });
          return { progress, turn, cursor: undefined };
        }, signal);
        if (!scopeCurrent() || signal.aborted) return;
        const { progress, turn } = snapshot;
        if (progress.turnId !== entry.turnId || progress.conversationId !== entry.conversationId ||
          turn.id !== entry.turnId || turn.conversationId !== entry.conversationId ||
          (entry.agentContactId && turn.agentContactId !== entry.agentContactId) ||
          !progress.inputMessageIds.includes(turn.inputMessageId) ||
          (progress.finalMessageId && progress.finalMessageId !== turn.outputMessageId))
          throw new Error("回复状态与当前会话不一致。");
        let applied = false, accepted = false;
        useProgress.setState(s => ({
          entries: s.entries.map(e => {
            if (!sameRead(e) || (e.inputMessageId && !progress.inputMessageIds.includes(e.inputMessageId)) ||
              turn.version < (e.turnVersion ?? 0) ||
              (turn.version === e.turnVersion && progress.revision < (e.progressRevision ?? 0))) return e;
            accepted = true;
            if (snapshot.cursor && snapshot.cursor === e.cursor && e.validation === token && !e.error)
              return { ...e, checkedAt: Date.now() };
            applied = true;
            return { ...e, progress, turn, cursor: snapshot.cursor, progressRevision: progress.revision,
              turnVersion: turn.version, inputMessageId: turn.inputMessageId, agentContactId: turn.agentContactId,
              finalMessageId: turn.outputMessageId, error: undefined, errorKind: undefined, checkedAt: Date.now(), validation: token };
          }),
        }));
        if (applied && progress.phase === "superseded" && progress.supersededByTurnId)
          registerAgentProgress(generation, imID, {
            id: progress.supersededByTurnId,
            conversationId: progress.conversationId,
          });
        // Renew a changing or held cursor as soon as the previous response is
        // accepted. Pace legacy reads and fast, unchanged snapshots (some older
        // deployments return these immediately) using the normal polling interval.
        return accepted && !!snapshot.cursor && (snapshot.cursor !== entry.cursor || Date.now() - startedAt >= 500);
      } catch (error) {
        if (scopeCurrent() && !signal.aborted)
          useProgress.setState(s => ({
            entries: s.entries.map(e => sameRead(e) ? {
              ...e, inputMessageId: e.progress?.inputMessageIds.at(-1) || e.inputMessageId,
              progress: undefined, turn: undefined, cursor: undefined,
              error: error instanceof Error ? error.message : "进度暂无法读取",
              errorKind: transientReadFailure(error) ? "connection" :
                [401, 403, 404].includes((error as { status?: number })?.status || 0) ? "unavailable" : "invalid",
              checkedAt: Date.now(), validation: token,
            } : e),
          }));
      }
    };
    const schedule = () => {
      if (!scopeCurrent()) return;
      clearTimeout(timer);
      const entries = useProgress.getState().entries;
      for (const flight of flights.values()) {
        if (document.visibilityState !== "visible" || !entries.some(flight.current)) {
          flight.controller.abort();
        }
      }
      if (document.visibilityState === "visible") {
        const now = Date.now();
        const pending = entries.filter(e => belongs(e) && !flights.has(e.turnId) &&
          (nextRead.get(e.turnId) || 0) <= now && progressNeedsRead(e, token, now))
          .sort((a, b) => (lastRead.get(a.turnId) || 0) - (lastRead.get(b.turnId) || 0))
          .slice(0, Math.max(0, concurrentReads - flights.size));
        for (const entry of pending) {
          const sameRead = (e: Entry) => belongs(e) && e.turnId === entry.turnId && !e.canonicalSeen &&
            e.turnVersion === entry.turnVersion && e.inputMessageId === entry.inputMessageId &&
            e.progress === entry.progress && e.error === entry.error && e.cursor === entry.cursor &&
            e.checkedAt === entry.checkedAt && e.validation === entry.validation;
          const flight = { controller: new AbortController(), current: sameRead };
          lastRead.set(entry.turnId, Date.now());
          flights.set(entry.turnId, flight);
          let renew = false;
          void read(entry, flight.controller.signal, sameRead).then(result => { renew = !!result; }).finally(() => {
            if (flights.get(entry.turnId) !== flight) return;
            flights.delete(entry.turnId);
            if (renew || flight.controller.signal.aborted) {
              nextRead.delete(entry.turnId);
              schedule();
            } else {
              nextRead.set(entry.turnId, (lastRead.get(entry.turnId) || 0) + 500);
            }
          });
        }
      }
      timer = setTimeout(schedule, 500);
    };
    const reset = (id?: string, clear = false) => {
      if (id) nextRead.delete(id);
      else nextRead.clear();
      useProgress.setState(s => ({
        entries: s.entries.map(e => belongs(e) && !e.canonicalSeen && (!id || id === e.turnId)
          ? { ...e, cursor: undefined, checkedAt: undefined,
            validation: clear || e.progress?.phase === "stopped" || e.progress?.phase === "superseded" ? undefined : e.validation,
            ...(clear ? { progress: undefined, turn: undefined, error: undefined } : {}) } : e),
      }));
      clearTimeout(timer);
      schedule();
    };
    const resume = () => reset(undefined, true);
    const online = () => reset();
    const unsubscribe = onChatRecordChange(change => {
      if (!scopeCurrent() || change.generation !== generation || change.conversation !== conversationId) return;
      if (change.kind === "turn" && useProgress.getState().entries.some(e => belongs(e) && e.turnId === change.id))
        reset(change.id, change.unavailable);
      if (anchored && change.kind === "message" && change.unavailable)
        completeAgentMessageHandoff(generation, imID, conversationId!, change.id);
    });
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", online);
    schedule();
    return () => {
      epoch.current++;
      abort.abort();
      for (const flight of flights.values()) flight.controller.abort();
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", online);
      if (useProgress.getState().activeScope === scope)
        useProgress.setState(s => ({
          activeScope: undefined,
          entries: s.entries.map(e => belongs(e) ? {
            ...e, progress: undefined, turn: undefined, cursor: undefined, validation: undefined, error: undefined,
          } : e),
        }));
    };
  }, [scope, generation, imID, token, anchored]);
  const messageIds = history.messageIds;
  return useMemo(() => {
    const scoped = entries.filter(entry => entry.generation === generation && entry.imID === imID &&
      entry.conversationId === conversationId);
    const visible = recentProgress(scoped, generation, imID, conversationId).filter(
      (entry) => !messageIds.has(entry.progress?.finalMessageId || entry.finalMessageId || "") &&
        entry.validation === token,
    );
    let handoff: MessageHandoff | undefined;
    if (anchored && conversationId) {
      const inputs = new Map(receipts.flatMap(item => {
        const id = item.receipt!.message.id;
        return messageIds.has(id) ? [[id, item] as const] : [];
      }));
      const replies = new Map(scoped.flatMap(entry => {
        const progress = entry.progress;
        return !entry.canonicalSeen && !entry.error && entry.validation === token &&
          progress?.phase === "final" && progress.finalMessageId && messageIds.has(progress.finalMessageId)
          ? [[progress.finalMessageId, entry] as const] : [];
      }));
      if (inputs.size || replies.size)
        handoff = { generation, imID, conversationId, inputs, replies };
    }
    return { entries: scoped, visible: anchored ? visible : visible.slice(-progressLimit), receipts: receipts.filter(item => !messageIds.has(item.receipt!.message.id)), handoff };
  }, [entries, generation, imID, conversationId, messageIds, token, anchored, receipts]);
}

/** Render ephemeral content only; history and copying use the actual SDK rows. */
export function AgentReplyProgress({ visible, receipts, workCard = false, onResize }: {
  visible: Entry[];
  receipts: ChatSubmission[];
  workCard?: boolean;
  onResize?: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!container.current || !onResize) return;
    const observer = new ResizeObserver(onResize);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [onResize]);
  const generation = useResearchStore((s) => s.generation);
  const imID = useConversationStore((s) => s.currentConversation?.conversationID || "");
  const conversation = useConversationStore((s) => s.currentConversation);
  const actorId = useResearchStore((s) => s.actor?.member.id);
  const mapping = useResearchStore((s) => progressMapping(s, imID));
  const contacts = useResearchStore(s => s.contacts);
  const roster = useGroupChatRoster();
  return (
    <div ref={container} data-agent-progress className="desktop-agent-progress space-y-2 px-5 pb-4">
      {receipts.filter(item => item.generation === generation && item.conversationID === imID).map(item => {
        const text = item.receipt!.message.text || item.text;
        const stickerId = mapping?.kind === "personal" ? getPersonalStickerId(text) : undefined;
        return <div key={item.id} className="chat-acknowledged-input" data-acknowledged-message={item.receipt!.message.id}>
          <div>{stickerId ? <ChatSticker stickerId={stickerId} /> : text}</div>
          <span role="status">{mapping?.kind === "personal" ? "已收到" : "请求已保存 · 等待聊天记录同步"}</span>
        </div>;
      })}
      {visible.filter(entry => entry.generation === generation && entry.imID === imID && entry.conversationId === mapping?.researchConversationId).map(entry => {
        const { turnId, progress: p, error, agentContactId, displayName, inputText } = entry;
        const contact = contacts.find(c => c.contact.id === agentContactId);
        const groupContact = roster.data?.data.find(c => c.id === agentContactId);
        const group = mapping?.kind === "group";
        const name = groupContact?.displayName || displayName || contact?.contact.displayName || (group ? "助手" : conversation?.showName) || "助手";
        const text = p?.phase === "final" ? coordinatorChatText(p.text, agentContactId)
          : p?.phase === "streaming" ? p.text : undefined;
        const active = p?.phase === "queued" || p?.phase === "streaming";
        const typing = active && !text?.trim();
        const activity = mapping?.kind === "personal" ?
          (p?.phase === "streaming" && entry.turn?.status === "running" && entry.turn.fileRead?.ranges.length &&
            (!p.activity || p.activity === "composing") ? "正在处理附件文字" : progressActivityLabel(p)) : undefined;
        const status = p?.phase === "queued" ? "等待回复"
          : p?.phase === "streaming" ? "正在回复" : "回复已生成";
        return (
        <div
          key={turnId}
          data-progress-turn={turnId}
          className={`desktop-streaming-row text-sm${group ? "" : " desktop-streaming-row-direct"}`}
        >
          <OIMAvatar contact={groupContact || contact?.contact} userID={group ? contact?.userID : conversation?.userID} size={36} src={group ? undefined : conversation?.faceURL} text={name} />
          <div className="desktop-streaming-content">
          {group && <div className="chat-agent-identity"><strong>{name}</strong>{groupContact && <span>{groupContactDescription(groupContact, roster.data?.data || [], actorId)}</span>}</div>}
          {group && inputText && <p className="chat-agent-question" title={inputText}>回复：{inputText}</p>}
          {error ? (
            <div className="text-slate-600" role="status">
              {entry.errorKind === "connection" ? "正在重新连接，消息无需重发。" : entry.errorKind === "unavailable" ? "当前无法访问这条回复。" : "回复状态暂时无法读取。"}
              <button
                className="ml-2 text-blue-600"
                onClick={() =>
                  useProgress.setState((s) => ({
                    entries: s.entries.map((e) =>
                      e.turnId === turnId &&
                      e.imID === imID &&
                      e.generation === generation
                        ? { ...e, checkedAt: undefined }
                        : e,
                    ),
                  }))
                }
              >
                重新读取
              </button>
            </div>
          ) : (
            group ? <>
              <p className="desktop-streaming-status mb-1 text-xs text-slate-500" role="status">
                {p!.phase === "queued"
                  ? "等待回复"
                  : p!.phase === "streaming"
                  ? "正在回复"
                  : p!.phase === "final"
                  ? "回复已生成 · 等待消息同步"
                  : "本次回复已停止"}
              </p>
              {text && <SafeMessageMarkdown text={text} />}
              {p!.phase === "stopped" && <ReplyTurnControls entry={entry} />}
            </> : <div className={typing ? "desktop-reply-waiting" : undefined}>
              {p!.phase !== "stopped" && <div role="status" className={typing ? "desktop-streaming-status desktop-reply-brief" : "sr-only"}>
                {status}{typing && <span className="desktop-reply-dots" aria-hidden="true"><i /><i /><i /></span>}
              </div>}
              {text && <SafeMessageMarkdown className="desktop-streaming-prose" text={text} streaming={active} />}
              {(active || p!.phase === "stopped" || entry.turn?.status === "waiting_input") && (
                <ReplyTurnControls entry={entry} active={active} icons={active} activity={activity} showNextStep />
              )}
            </div>
          )}
          </div>
        </div>
      ); })}
      {workCard && window.electronAPI && actorId && mapping && typeof window.electronAPI.listDesktopReports === "function" && <div className="desktop-work-in-chat"><DesktopWorkCard key={`${generation}:${mapping.researchConversationId}`} scope={{ actorId, conversationId: mapping.researchConversationId }} variant="chat" /></div>}
    </div>
  );
}
