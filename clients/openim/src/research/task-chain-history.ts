import { useState } from "react";
import type { RequestFor, TaskChainScope } from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";

/** Each page is read again against current task authority on refresh. */
export function useTaskChainHistory(id: string, taskScope?: TaskChainScope, teamHistory = false, view?: "chain") {
  const generation = useResearchStore(state => state.generation);
  const identity = `${generation}:${taskScope ?? "chain"}:${id}:${teamHistory ? "v2" : "v1"}:${view ?? "history"}`;
  const [paging, setPaging] = useState<{ identity: string; cursors: Array<number | string> }>();
  const cursors = paging?.identity === identity ? paging.cursors : [];
  const before = cursors.at(-1);
  const beforeSeq = typeof before === "number" ? before : undefined;
  const beforePoint = typeof before === "string" ? before : undefined;
  const read = useResearchRead(async (signal) => {
    try {
      const query = { taskScope, beforeSeq, limit: teamHistory ? 30 : taskScope === "lab" && view ? 1 : 200 };
      type Query = NonNullable<RequestFor<"taskChain">["query"]>;
      const load = (query: Query) => researchApi("taskChain", { params: { id }, query, signal });
      const readCompatible = async (candidate: Query, fallback: () => ReturnType<typeof load>) => {
        try {
          return await load(candidate);
        } catch (failure) {
          // Older services reject unknown query fields. Keep the same task and cursor authority.
          if (beforePoint || !(failure instanceof ResearchApiError) || failure.status !== 400) throw failure;
          return fallback();
        }
      };
      const compatible = () => teamHistory
        ? readCompatible({ ...query, teamHistory: "v2", beforePoint }, () => load(query))
        : load(query);
      const { data: chain } = view
        ? await readCompatible({ ...query, teamHistory: teamHistory ? "v2" : undefined, beforePoint, view }, compatible)
        : await compatible();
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
  }, `task-chain:${taskScope ? `${taskScope}:` : ""}${id}:${teamHistory ? "v2:" : ""}${view ? `${view}:` : ""}${before ?? "latest"}`);
  const next = teamHistory && read.data?.route.nextBeforePoint !== undefined
    ? read.data.route.nextBeforePoint : read.data?.route.nextBeforeSeq;
  return {
    ...read,
    hasOlder: next != null,
    hasNewer: cursors.length > 0,
    loadNewer: () => setPaging({ identity, cursors: cursors.slice(0, -1) }),
    loadOlder: () => {
      if (next != null) setPaging({ identity, cursors: [...cursors, next] });
    },
  };
}
