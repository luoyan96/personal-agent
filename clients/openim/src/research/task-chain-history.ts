import { useState } from "react";
import type { TaskChainScope } from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";

/** Each page is read again against current task authority on refresh. */
export function useTaskChainHistory(id: string, taskScope?: TaskChainScope) {
  const generation = useResearchStore(state => state.generation);
  const identity = `${generation}:${taskScope ?? "chain"}:${id}`;
  const [paging, setPaging] = useState<{ identity: string; cursors: number[] }>();
  const cursors = paging?.identity === identity ? paging.cursors : [];
  const beforeSeq = cursors.at(-1);
  const read = useResearchRead(async (signal) => {
    try {
      const result = await researchApi("taskChain", {
        params: { id }, query: { taskScope, beforeSeq, limit: 200 }, signal,
      });
      const chain = result.data;
      if ((!taskScope && chain.id !== id) ||
          (taskScope && (chain.scope !== taskScope || !chain.route.nodes.some(node => node.id === id)))) {
        throw new Error("返回的执行记录与当前任务不符。");
      }
      const cursor = chain.route.nextBeforeSeq;
      if (cursor != null && beforeSeq !== undefined && cursor >= beforeSeq) throw new Error("执行记录分页未能完整读取，请重试。");
      return chain;
    } catch (failure) {
      if (taskScope && failure instanceof ResearchApiError && failure.status === 404) return null;
      throw failure;
    }
  }, `task-chain:${taskScope ? `${taskScope}:` : ""}${id}:${beforeSeq ?? "latest"}`);
  const next = read.data?.route.nextBeforeSeq;
  return {
    ...read,
    hasNewer: cursors.length > 0,
    loadNewer: () => setPaging({ identity, cursors: cursors.slice(0, -1) }),
    loadOlder: () => {
      if (next != null) setPaging({ identity, cursors: [...cursors, next] });
    },
  };
}
