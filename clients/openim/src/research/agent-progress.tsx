import { createContext, useContext, useEffect, useRef } from "react";
import { create } from "zustand";
import type { AgentTurn, AgentTurnProgress } from "@research-agent-platform/contracts";
import { useConversationStore } from "@/store";
import { researchApi, supportsTranscriptSync } from "./api";
import { useResearchStore } from "./store";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import OIMAvatar from "@/research/ResearchAvatar";
import DesktopWorkCard from "./DesktopWorkCard";
import { useGroupChatRoster, groupContactDescription } from "./GroupChatRoster";
import { useChatOutbox, reconcileAcknowledgedMessages, type ChatSubmission } from "./chat-outbox";
import { isPendingAgentReply, progressNeedsRead } from "./agent-progress-state";
import { useResearchRead } from "./useResearchRead";
import { useChatRecordChanges } from "./useChatRecordChanges";
import { ResearchTurnStatus } from "./ResearchTurnStatus";
import { coordinatorChatText } from "./chat-reply";
import ChatSticker, { getPersonalStickerId } from "./ChatSticker";
import { progressActivityLabel } from "./agent-turn-timeline";
import { readReply } from "./reply-read";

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
  progressRevision?: number;
  error?: string;
  canonicalSeen?: string;
  checkedAt?: number;
  validation?: string;
};
const useProgress = create<{ entries: Entry[] }>(() => ({ entries: [] }));
const progressLimit = 8;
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

export function useStoppedReplyInTimeline(generation: number, imID: string | undefined, turn: AgentTurn | undefined) {
  return useProgress(({ entries }) => Boolean(turn && imID &&
    recentProgress(entries, generation, imID, turn.conversationId).some(entry =>
      entry.turnId === turn.id && entry.progress?.phase === "stopped")));
}

export const AgentProgressHistory = createContext<{
  messageIds: Set<string>;
  latestOwnId?: string;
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
      return { entries: s.entries.map(e => e === entry ? { ...e, agentContactId, displayName, inputText, inputMessageId,
        turnVersion, finalMessageId, ...(changedInput ? { validation: undefined, progress: undefined, progressRevision: undefined, error: undefined } : {}) } : e) };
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
  useProgress.setState((s) => ({
    entries: s.entries.map((e) =>
      e.generation === generation && e.imID === imID && e.turnId === turnId
        ? { ...e, canonicalSeen: messageId }
        : e,
    ),
  }));
}
useResearchStore.subscribe((next, previous) => {
  if (next.generation !== previous.generation) useProgress.setState({ entries: [] });
});

function ReplyTurnControls({ entry, active = false, icons = false }: { entry: Entry; active?: boolean; icons?: boolean }) {
  const manager = useResearchStore(s => s.actor?.isLabManager || false);
  const read = useResearchRead(
    signal => readReply(async requestSignal => {
      const actor = useResearchStore.getState();
      if (actor.generation !== entry.generation ||
          progressMapping(actor, entry.imID)?.researchConversationId !== entry.conversationId ||
          useConversationStore.getState().currentConversation?.conversationID !== entry.imID)
        throw new DOMException("Reply read expired", "AbortError");
      const result = await researchApi("chatTurn", { params: { id: entry.turnId }, signal: requestSignal });
      const turn = result.data;
      if (turn.id !== entry.turnId || turn.conversationId !== entry.conversationId ||
          (entry.agentContactId && turn.agentContactId !== entry.agentContactId))
        throw new Error("回复详情与当前会话不一致。");
      return result;
    }, signal),
    `${entry.generation}:${entry.imID}:${entry.conversationId}:${entry.turnId}:${entry.turnVersion ?? ""}`,
    true,
    { poll: value => active && !supportsTranscriptSync() && (!value || isPendingAgentReply(value.data.status)) },
  );
  useChatRecordChanges(entry.conversationId, "turn", entry.turnId, read.refresh, read.invalidate);
  useEffect(() => { void read.refresh(); }, [entry.progress?.phase, read.refresh]);
  const turn = read.data?.data;
  if (read.error) return <p className="desktop-chat-error" role="alert">回复详情暂时无法读取。<button onClick={() => void read.refresh()}>重新读取</button></p>;
  if (!turn || turn.version < (entry.turnVersion ?? 0) || turn.id !== entry.turnId || turn.conversationId !== entry.conversationId ||
      (entry.agentContactId && turn.agentContactId !== entry.agentContactId))
    return active ? null : <p role="status" className="text-xs text-slate-500">正在核对回复详情…</p>;
  if (active && entry.progress && !isPendingAgentReply(turn.status)) return null;
  if (entry.progress?.phase === "stopped" && isPendingAgentReply(turn.status))
    return <p role="status" className="text-slate-600">本次回复已停止。</p>;
  const pending = active && isPendingAgentReply(turn.status);
  return <ResearchTurnStatus turn={turn} manager={manager} compact hideLabel={pending} iconActions={icons && pending} onRetried={next => {
    registerAgentProgress(entry.generation, entry.imID, next, { displayName: entry.displayName, inputText: entry.inputText });
    if (next.id !== entry.turnId) useProgress.setState(s => ({ entries: s.entries.map(e => e.turnId === entry.turnId && e.imID === entry.imID && e.generation === entry.generation ? { ...e, progress: e.progress ? { ...e.progress, phase: "superseded", supersededByTurnId: next.id } : e.progress } : e) }));
    else void read.refresh();
  }} />;
}

/** Poll once per loaded conversation, independent of the virtualized rows. */
export function useAgentReplyProgress(history: { messageIds: Set<string> }, imID: string, anchored = false) {
  const generation = useResearchStore((s) => s.generation);
  const mapping = useResearchStore((s) => progressMapping(s, imID));
  const entries = useProgress((s) => s.entries);
  const submissions = useChatOutbox(s => s.items);
  const receipts = submissions.filter(item => item.generation === generation && item.conversationID === imID && item.state === "acknowledged" && item.receipt?.message.conversationId === mapping?.researchConversationId);
  useEffect(() => {
    for (const item of receipts) for (const turn of item.receipt!.turns)
      registerAgentProgress(generation, imID, turn, { inputText: item.receipt!.message.text || item.text });
    reconcileAcknowledgedMessages(generation, imID, history.messageIds);
  }, [generation, imID, mapping?.researchConversationId, submissions, history.messageIds]);
  useEffect(() => {
    // An exact SDK pointer replaces provisional display even if its row has
    // not mounted yet. Stop polling that completed turn on history reload.
    for (const entry of entries) {
      const output = entry.progress?.finalMessageId || entry.finalMessageId;
      if (entry.generation === generation && entry.imID === imID &&
        entry.conversationId === mapping?.researchConversationId &&
        !entry.canonicalSeen && output && history.messageIds.has(output))
        acknowledgeAgentReply(generation, imID, entry.turnId, output);
    }
  }, [entries, generation, imID, mapping?.researchConversationId, history.messageIds]);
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
    const read = async () => {
      if (scopeCurrent() && document.visibilityState === "visible") {
        const pending = useProgress
          .getState()
          .entries.filter(
            (e) =>
              e.generation === generation &&
              e.imID === imID &&
              e.conversationId === conversationId &&
              progressNeedsRead(e, token),
          )
          .sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))
          .slice(0, progressLimit);
        await Promise.all(
          pending.map(async (entry) => {
            const sameRead = (e: Entry) => e.turnId === entry.turnId && e.generation === generation &&
              e.imID === imID && e.conversationId === conversationId && !e.canonicalSeen &&
              e.turnVersion === entry.turnVersion && e.inputMessageId === entry.inputMessageId &&
              e.progress === entry.progress && e.error === entry.error &&
              e.checkedAt === entry.checkedAt && e.validation === entry.validation;
            try {
              const { data } = await readReply(signal => {
                if (!scopeCurrent() || !useProgress.getState().entries.some(sameRead))
                  throw new DOMException("Reply read expired", "AbortError");
                return researchApi("chatTurnProgress", { params: { id: entry.turnId }, signal });
              }, abort.signal);
              if (!scopeCurrent()) return;
              if (
                data.turnId !== entry.turnId ||
                data.conversationId !== entry.conversationId
              )
                throw new Error("回复进度与当前会话不一致。");
              let applied = false;
              useProgress.setState((s) => ({
                entries: s.entries.map((e) => {
                  if (!sameRead(e) || (e.inputMessageId && !data.inputMessageIds.includes(e.inputMessageId)) ||
                    data.revision < (e.progressRevision ?? 0)) return e;
                  applied = true;
                  return { ...e, progress: data, progressRevision: data.revision, error: undefined, checkedAt: Date.now(), validation: token };
                }),
              }));
              if (applied && data.phase === "superseded" && data.supersededByTurnId)
                registerAgentProgress(generation, imID, {
                  id: data.supersededByTurnId,
                  conversationId: data.conversationId,
                });
            } catch (error) {
              if (scopeCurrent())
                useProgress.setState((s) => ({
                  entries: s.entries.map((e) =>
                    sameRead(e)
                      ? {
                          ...e,
                          inputMessageId: e.progress?.inputMessageIds[e.progress.inputMessageIds.length - 1] || e.inputMessageId,
                          progress: undefined,
                          error:
                            error instanceof Error ? error.message : "进度暂无法读取",
                          checkedAt: Date.now(),
                          validation: token,
                        }
                      : e,
                  ),
                }));
            }
          }),
        );
      }
      if (!abort.signal.aborted && epoch.current === current)
        timer = setTimeout(read, 500);
    };
    const resume = () => {
      if (document.visibilityState === "visible")
        useProgress.setState((s) => ({
          entries: s.entries.map((e) =>
            e.generation === generation &&
            e.imID === imID &&
            e.conversationId === conversationId &&
            !e.canonicalSeen &&
            e.progress?.phase !== "superseded" &&
            e.progress?.phase !== "stopped"
              ? { ...e, validation: undefined, checkedAt: undefined }
              : e,
          ),
        }));
    };
    document.addEventListener("visibilitychange", resume);
    void read();
    return () => {
      epoch.current++;
      abort.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [scope, generation, imID, token]);
  const scoped = entries.filter(entry => entry.generation === generation && entry.imID === imID &&
    entry.conversationId === mapping?.researchConversationId);
  const visible = recentProgress(scoped, generation, imID, mapping?.researchConversationId).filter(
    (entry) => !history.messageIds.has(entry.progress?.finalMessageId || entry.finalMessageId || "") &&
      entry.validation === token,
  );
  return { entries: scoped, visible: anchored ? visible : visible.slice(-progressLimit), receipts: receipts.filter(item => !history.messageIds.has(item.receipt!.message.id)) };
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
          <span role="status">请求已保存 · 等待聊天记录同步</span>
        </div>;
      })}
      {visible.filter(entry => entry.generation === generation && entry.imID === imID && entry.conversationId === mapping?.researchConversationId).map(entry => {
        const { turnId, progress: p, error, agentContactId, displayName, inputText } = entry;
        const contact = contacts.find(c => c.contact.id === agentContactId);
        const groupContact = roster.data?.data.find(c => c.id === agentContactId);
        const group = mapping?.kind === "group";
        const name = groupContact?.displayName || displayName || contact?.contact.displayName || (group ? "助手" : conversation?.showName) || "助手";
        const text = p?.phase === "final" ? coordinatorChatText(p.text, agentContactId) : p?.text;
        const active = p?.phase === "queued" || p?.phase === "streaming";
        const typing = active && !text?.trim();
        const activity = mapping?.kind === "personal" ? progressActivityLabel(p) : undefined;
        const status = p?.phase === "queued"
          ? `等待${name}回复`
          : p?.phase === "streaming"
            ? `${name}正在回复`
            : "回复已生成，等待消息同步";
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
              回复状态暂时无法读取。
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
              {!group && <ReplyTurnControls entry={entry} active icons />}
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
              {p!.phase !== "stopped" && <div role="status" className={typing && activity ? "desktop-streaming-status" : typing ? "desktop-reply-typing" : !text ? "desktop-streaming-status" : "sr-only"}>
                {typing ? <>{activity || <><span className="sr-only">{status}</span><span className="desktop-reply-dots" aria-hidden="true"><i /><i /><i /></span></>}</> : status}
              </div>}
              {text && <SafeMessageMarkdown className="desktop-streaming-prose" text={text} />}
              {(active || p!.phase === "stopped") && <ReplyTurnControls entry={entry} active={active} icons={active} />}
            </div>
          )}
          </div>
        </div>
      ); })}
      {workCard && window.electronAPI && actorId && mapping && typeof window.electronAPI.listDesktopReports === "function" && <div className="desktop-work-in-chat"><DesktopWorkCard key={`${generation}:${mapping.researchConversationId}`} scope={{ actorId, conversationId: mapping.researchConversationId }} variant="chat" /></div>}
    </div>
  );
}
