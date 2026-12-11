import { Alert, Button } from "antd";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { AssistantTopicEntry, AssistantTopicIndex } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { subscribeServiceVersion, supportsClosedTopicResume } from "./service-version";
import { useResearchRead } from "./useResearchRead";
import { usePersonalOperation } from "./usePersonalOperation";
import "./personal-memory.scss";

const stateLabel = (state: AssistantTopicIndex["state"]) =>
  state === "active" ? "活动中" : state === "paused" ? "已暂停" : "已关闭";
const sections = [
  ["decision", "结论"],
  ["open_question", "未决"],
  ["next", "下一步"],
  ["constraint", "约束"],
] as const;
const resolutionLabel: Record<NonNullable<AssistantTopicEntry["resolution"]>, string> = {
  superseded: "已被替代",
  done: "已完成",
  obsolete: "已失效",
};
const entryStatus = (entry: AssistantTopicEntry) =>
  entry.status === "active"
    ? "生效"
    : entry.resolution
      ? resolutionLabel[entry.resolution]
      : "已退役";

export function TopicPanel({ assistantId }: { assistantId: string }) {
  const operation = usePersonalOperation(true, `assistant-topics:${assistantId}`);
  const canResumeClosed = useSyncExternalStore(
    subscribeServiceVersion,
    supportsClosedTopicResume,
    supportsClosedTopicResume,
  );
  const [saving, setSaving] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  useLayoutEffect(() => {
    setSaving(undefined);
    setSelected(undefined);
    setNotice(undefined);
  }, [operation.scope]);
  const { data, error, refresh } = useResearchRead(
    (signal) =>
      researchApi("assistantTopics", {
        signal,
        query: { assistantId, state: "all", limit: 50 },
      }),
    `assistant-topics:${assistantId}`,
  );
  const detail = useResearchRead(
    (signal) =>
      selected
        ? researchApi("assistantTopic", {
            signal,
            params: { id: selected },
            query: { view: "entries" },
          })
        : Promise.resolve(undefined),
    `assistant-topic-detail:${assistantId}:${selected ?? ""}`,
    Boolean(selected),
  );
  const detailTopic =
    detail.data?.data && "entries" in detail.data.data ? detail.data.data : undefined;
  const resume = async (topic: AssistantTopicIndex) => {
    const captured = operation.capture();
    if (!captured.isCurrent() || saving) return;
    setSaving(topic.id);
    setNotice(undefined);
    try {
      await researchApi("resumeAssistantTopic", {
        params: { id: topic.id },
        body: { expectedVersion: topic.version },
      });
      if (captured.isCurrent()) {
        setNotice({ text: "已恢复这个话题。回到聊天就可以接着聊。", error: false });
        await refresh();
      }
    } catch (failure) {
      if (captured.isCurrent()) {
        setNotice({ text: failure instanceof Error ? failure.message : "无法恢复话题。", error: true });
        await refresh();
      }
    } finally {
      if (captured.isCurrent()) setSaving(undefined);
    }
  };
  return (
    <section aria-label="助理话题" className="scoped-memory-panel space-y-3">
      <header className="scoped-memory-heading">
        <h3>话题</h3>
      </header>
      <p className="text-xs text-slate-600">
        助理会在聊天里接着当前话题。点击「继续这个话题」可以切换。
      </p>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type={notice.error ? "error" : "success"} message={notice.text} />}
      {!data && !error && (
        <p role="status" className="habit-row-meta">
          正在读取话题…
        </p>
      )}
      {data?.data.map((topic) => {
        const open = selected === topic.id;
        return (
          <article key={topic.id} className="assistant-habit-row">
            <strong>{topic.title}</strong>
            <span className="text-xs text-slate-500"> · {stateLabel(topic.state)}</span>
            <p className="whitespace-pre-wrap">{topic.summary}</p>
            <p className="text-xs text-slate-500">
              最近活动 {new Date(topic.lastActiveAt).toLocaleString("zh-CN")} · 版本{" "}
              {topic.version}
            </p>
            <div className="topic-actions">
              <Button size="small" onClick={() => setSelected(open ? undefined : topic.id)}>
                {open ? "收起条目" : "查看条目"}
              </Button>
              {(topic.state === "paused" || (topic.state === "closed" && canResumeClosed)) && (
                <Button size="small" disabled={Boolean(saving)} loading={saving === topic.id} onClick={() => void resume(topic)}>
                  继续这个话题
                </Button>
              )}
            </div>
            {open && (
              <div className="topic-detail">
                {detail.loading && <p className="habit-row-meta">正在读取条目…</p>}
                {detail.error && <Alert type="error" showIcon message={detail.error} />}
                {detailTopic && detailTopic.id === topic.id && (
                  <>
                    {detailTopic.context && <p className="topic-context">{detailTopic.context}</p>}
                    {sections.map(([section, label]) => {
                      const entries = detailTopic.entries
                        .filter((entry) => entry.section === section)
                        .sort((left, right) => left.position - right.position);
                      if (!entries.length) return null;
                      return (
                        <section key={section} className="topic-entry-section">
                          <h4>{label}</h4>
                          <ul>
                            {entries.map((entry) => (
                              <li key={entry.id}>
                                <span>{entry.text}</span>
                                <span className={`topic-entry-status ${entry.status}`}>{entryStatus(entry)}</span>
                              </li>
                            ))}
                          </ul>
                        </section>
                      );
                    })}
                    {!detailTopic.context && !detailTopic.entries.length && (
                      <p className="habit-row-meta">这个话题还没有条目。</p>
                    )}
                  </>
                )}
              </div>
            )}
          </article>
        );
      })}
      {data && !data.data.length && (
        <p className="text-slate-500">这位助理还没有话题。</p>
      )}
    </section>
  );
}
