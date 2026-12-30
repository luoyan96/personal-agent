import { useEffect, useRef, useState } from "react";
import type { PersonalPriority, TaskClassificationMode } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";
import { transientReadFailure } from "./read-errors";

const AUTO_RETRY_MS = 60_000;

export function usePersonalPriorities(enabled: boolean, cardRevision: string, mode: TaskClassificationMode = "automatic") {
  const operation = usePersonalOperation(enabled, "personal-priorities");
  const read = useResearchRead(async (signal) => {
    const entries = new Map<string, PersonalPriority>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await researchApi("personalPriorities", { query: { cursor, limit: 100 }, signal });
      signal.throwIfAborted();
      for (const entry of response.data) entries.set(entry.cardId, entry);
      cursor = response.nextCursor || undefined;
      if (!cursor) return { entries, truncated: false };
      if (seen.has(cursor)) throw new Error("优先级分页重复，请重新读取。");
      seen.add(cursor);
    }
    return { entries, truncated: true };
  }, "personal-priorities", enabled, { keepDataOnError: transientReadFailure, poll: false });
  const [status, setStatus] = useState<{ scope: string; generation: number; label: string; running: boolean }>();
  const flight = useRef<{ scope: string; controller: AbortController }>();
  const lastAttempt = useRef({ generation: operation.generation, at: 0, staleKey: "", blocked: false });
  const lastRevision = useRef(cardRevision);
  const staleKey = read.data ? [...read.data.entries.values()].filter((entry) => entry.stale)
    .map((entry) => `${entry.cardId}:${entry.version}`).sort().join("|") : "";
  const needsRefresh = mode !== "off" && Boolean(staleKey);

  const reload = async () => {
    read.invalidate();
    await read.refresh();
  };
  useEffect(() => {
    if (lastRevision.current !== cardRevision && enabled) void reload();
    lastRevision.current = cardRevision;
  }, [enabled, cardRevision]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void read.refresh();
    };
    const timer = setInterval(refresh, 30000);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", refresh);
    };
  }, [enabled, operation.generation, read.refresh]);
  const classify = async () => {
    const { isCurrent } = operation.capture();
    if (!enabled || !isCurrent() || flight.current || !needsRefresh) return;
    const current = { scope: operation.scope, controller: new AbortController() };
    flight.current = current;
    const attempt = { generation: operation.generation, at: Date.now(), staleKey, blocked: false };
    lastAttempt.current = attempt;
    setStatus({ scope: operation.scope, generation: operation.generation, label: "个人助理正在整理优先级", running: true });
    try {
      const { data } = await researchApi("refreshPersonalPriorities", { body: {}, signal: current.controller.signal });
      if (!isCurrent()) return;
      attempt.blocked = data.status === "unavailable";
      const label = data.status === "unavailable" ? "AI 分类暂不可用，可手动安排任务" :
        data.status === "busy" ? "个人助理正在整理，稍后自动重试" :
        data.remaining ? "尚有任务待分类，将继续整理" : "优先级已更新";
      await reload();
      if (isCurrent()) setStatus({ scope: operation.scope, generation: operation.generation, label, running: false });
    } catch (error) {
      if (isCurrent()) {
        attempt.blocked = true;
        setStatus({ scope: operation.scope, generation: operation.generation,
          label: error instanceof Error ? `AI 分类暂未完成 · ${error.message}` : "AI 分类暂未完成，请重试", running: false });
      }
    } finally {
      if (flight.current === current) flight.current = undefined;
    }
  };

  useEffect(() => () => {
    if (flight.current?.scope === operation.scope) {
      flight.current.controller.abort();
      flight.current = undefined;
    }
  }, [operation.scope]);

  useEffect(() => {
    if (!enabled || !needsRefresh || read.error || !read.data) return;
    const tryRefresh = () => {
      const previous = lastAttempt.current;
      const changed = previous.generation !== operation.generation || previous.staleKey !== staleKey;
      if (document.visibilityState === "visible" && (changed || !previous.blocked && Date.now() - previous.at >= AUTO_RETRY_MS))
        void classify();
    };
    tryRefresh();
    const timer = setInterval(tryRefresh, 5000);
    return () => clearInterval(timer);
  }, [enabled, needsRefresh, staleKey, read.error, operation.scope]);

  return {
    ...read,
    reload,
    classify,
    needsRefresh,
    status: mode !== "off" && status?.generation === operation.generation && (!status.running || status.scope === operation.scope) ? status : undefined,
  };
}
