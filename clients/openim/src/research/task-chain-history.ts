import { useState } from "react";
import type { TaskChainScope } from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";

/** Each page is read again against current task authority on refresh. */
export function useTaskChainHistory(id: string, taskScope?: TaskChainScope, teamHistory = false) {
  const generation = useResearchStore(state => state.generation);
  const identity = `${generation}:${taskScope ?? "chain"}:${id}:${teamHistory ? "v2" : "v1"}`;
  const [paging, setPaging] = useState<{ identity: string; cursors: Array<number | string> }>();
  const cursors = paging?.identity === identity ? paging.cursors : [];
  const before = cursors.at(-1);
  const beforeSeq = typeof before === "number" ? before : undefined;
  const beforePoint = typeof before === "string" ? before : undefined;
  const read = useResearchRead(async (signal) => {
    try {
      const query = { taskScope, beforeSeq, limit: teamHistory ? 30 : 200 };
      let chain;
      try {
        const result = await researchApi("taskChain", {
          params: { id }, query: teamHistory ? { ...query, teamHistory: "v2", beforePoint } : query, signal,
        });
        chain = result.data;
      } catch (failure) {
        // Older services reject the capability query. Their original records remain readable.
        if (!teamHistory || beforePoint || !(failure instanceof ResearchApiError) || failure.status !== 400) throw failure;
        chain = (await researchApi("taskChain", { params: { id }, query, signal })).data;
      }
      if ((!taskScope && chain.id !== id) ||
          (taskScope && (chain.scope !== taskScope || !chain.route.nodes.some(node => node.id === id)))) {
        throw new Error("返回的执行记录与当前任务不符。");
      }
      const cursor = chain.route.nextBeforeSeq;
      if (cursor != null && beforeSeq !== undefined && cursor >= beforeSeq) throw new Error("执行记录分页未能完整读取，请重试。");
      if (beforePoint && chain.route.nextBeforePoint === beforePoint) throw new Error("执行记录分页未能完整读取，请重试。");
      return chain;
    } catch (failure) {
      if (taskScope && failure instanceof ResearchApiError && failure.status === 404) return null;
      throw failure;
    }
  }, `task-chain:${taskScope ? `${taskScope}:` : ""}${id}:${teamHistory ? "v2:" : ""}${before ?? "latest"}`);
  const next = teamHistory && read.data?.route.nextBeforePoint !== undefined
    ? read.data.route.nextBeforePoint : read.data?.route.nextBeforeSeq;
  return {
    ...read,
    hasNewer: cursors.length > 0,
    loadNewer: () => setPaging({ identity, cursors: cursors.slice(0, -1) }),
    loadOlder: () => {
      if (next != null) setPaging({ identity, cursors: [...cursors, next] });
    },
  };
}
