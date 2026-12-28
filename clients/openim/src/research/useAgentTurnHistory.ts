import { useEffect, useMemo, useRef, useState } from "react";
import type { MessageItem } from "@openim/wasm-client-sdk";
import { useResearchStore } from "./store";
import { researchPointer } from "./chat-timeline";
import { readChatMessage, readChatTurn } from "./chat-message-read";
import { registerAgentProgress } from "./agent-progress";
import { isPendingAgentReply, recentUnseenReply } from "./agent-progress-state";
import type { TurnPlacement } from "./agent-turn-timeline";

/**
 * Use the same authorized transcript records as MessageItem. Inspect loaded
 * pointers even when their virtualized rows have not been mounted yet, so a
 * reply's anchor can be reconstructed on history reload.
 */
export function useAgentTurnHistory(
  messages: MessageItem[],
  conversationId: string | undefined,
  imID: string,
  generation: number,
  selfUserID: string,
  peerUserID: string | undefined,
  connectionState: string,
) {
  const scope = JSON.stringify([generation, imID, conversationId, selfUserID, peerUserID]);
  const indexed = useRef<{ scope: string; ids: Set<string>; resolved: Set<string>; placements: Map<string, TurnPlacement & { version: number }> }>({
    scope, ids: new Set(), resolved: new Set(), placements: new Map(),
  });
  if (indexed.current.scope !== scope)
    indexed.current = { scope, ids: new Set(), resolved: new Set(), placements: new Map() };
  const [, setUpdate] = useState(0);
  useEffect(() => {
    if (!conversationId || !peerUserID || !selfUserID) return;
    const index = indexed.current;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && indexed.current === index &&
      generation === useResearchStore.getState().generation;
    const pointers = messages.flatMap(message => {
      const pointer = researchPointer(message);
      return pointer?.conversationId === conversationId &&
        (message.sendID === selfUserID || message.sendID === peerUserID) ? [pointer] : [];
    });
    const canonicalIds = new Set(pointers.map(pointer => pointer.messageId));
    const pending = [...pointers].reverse().filter(pointer => !index.ids.has(pointer.messageId));
    // Bound parallel reads; each pointer reuses the existing transcript cache.
    void (async () => {
      for (let offset = 0; offset < pending.length && current(); offset += 8) {
        await Promise.all(pending.slice(offset, offset + 8).map(async pointer => {
          try {
            const snapshot = await readChatMessage(conversationId, pointer.messageId,
              pointer.sequence, controller.signal);
            if (!current()) return;
            index.resolved.add(pointer.messageId);
            if (snapshot.fact.turnId && !snapshot.details?.withdrawn) {
              const turn = snapshot.turns?.find(turn => turn.id === snapshot.fact.turnId) ||
                (await readChatTurn(conversationId, snapshot.fact.turnId)).data;
              if (!current() || turn.conversationId !== conversationId) return;
              if (turn.outputMessageId && (snapshot.fact.id === turn.outputMessageId ||
                snapshot.fact.origin === "human") &&
                turn.version >= (index.placements.get(turn.id)?.version ?? 0)) {
                index.placements.set(turn.id, {
                  turnId: turn.id, inputMessageId: turn.inputMessageId, finalMessageId: turn.outputMessageId,
                  version: turn.version,
                });
              }
              if (snapshot.fact.origin === "human" &&
                (isPendingAgentReply(turn.status) ||
                  (snapshot.fact.id === turn.inputMessageId && recentUnseenReply(turn, canonicalIds)))) {
                registerAgentProgress(generation, imID, turn, { inputText: snapshot.fact.text || undefined });
              }
            }
            index.ids.add(pointer.messageId);
          } catch {
            // MessageItem owns the read error UI. A later history/connection
            // update can retry indexing without replacing SDK rows.
          }
        }));
        if (current()) {
          index.resolved = new Set(index.resolved);
          setUpdate(value => value + 1);
        }
      }
    })();
    return () => controller.abort();
  }, [scope, messages, conversationId, peerUserID, selfUserID, generation, imID, connectionState]);
  const { placements, resolved } = indexed.current;
  // Each completed indexing batch publishes a fresh set of resolved pointers.
  return useMemo(() => ({
    placements: [...placements.values()],
    resolvedMessageIds: resolved,
  }), [placements, resolved]);
}
