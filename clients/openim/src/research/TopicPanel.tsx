import { Alert, Button } from "antd";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type {
  AssistantTopicEntry,
  AssistantTopicIndex,
  TopicCuratorJob,
} from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { subscribeServiceVersion, supportsClosedTopicResume } from "./service-version";
import { useResearchRead } from "./useResearchRead";
import { usePersonalOperation } from "./usePersonalOperation";
import { AssistantProgressScope } from "./AssistantProgressSettings";
import { TopicCorrections, type TopicMemoryDraft } from "./TopicCorrections";
import "./personal-memory.scss";

const stateLabel = (state: AssistantTopicIndex["state"]) =>
  state === "active" ? "活动中" : state === "paused" ? "已暂停" : "已关闭";
const sections = [
  ["decision", "结论"],
  ["open_question", "未决"],
  ["next", "下一步"],
  ["constraint", "约束"],
] as const;
const resolutionLabel: Record<
  NonNullable<AssistantTopicEntry["resolution"]>,
  string
> = {
  superseded: "已被替代",
  done: "已完成",
  obsolete: "已失效",
};
const entryStatus = (entry: AssistantTopicEntry) =>
  entry.decisionOption === "rejected" ? "已否决"
  : entry.decisionOption === "considering" && entry.status === "active" ? "讨论中"
  : entry.status === "active"
    ? "生效"
    : entry.resolution
    ? resolutionLabel[entry.resolution]
    : "已退役";
const localTime = (value: string) => new Date(value).toLocaleString("zh-CN");

function TopicEntries({
  context,
  entries,
}: {
  context: string;
  entries: AssistantTopicEntry[];
}) {
  const visible = entries.filter(({ status }) => status !== "revoked");
  return (
    <>
      {context && <p className="topic-context">{context}</p>}
      {sections.map(([section, label]) => {
        const group = visible
          .filter((entry) => entry.section === section)
          .sort((left, right) => left.position - right.position);
        if (!group.length) return null;
        return (
          <section key={section} className="topic-entry-section">
            <h4>{label}</h4>
            <ul>
              {group.map((entry) => (
                <li key={entry.id}>
                  <span>{entry.text}</span>
                  <span className={`topic-entry-status ${entry.status}`}>
                    {entryStatus(entry)}
                  </span>
                  {entry.resolutionEvidence && <p>{entry.resolutionEvidence.reason}</p>}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {!context && !visible.length && (
        <p className="habit-row-meta">没有可显示的背景或条目。</p>
      )}
    </>
  );
}

function TopicDetail({ topic, onSaved, onRemember }: {
  topic: AssistantTopicIndex;
  onSaved: () => Promise<unknown>;
  onRemember?: (draft: TopicMemoryDraft) => void;
}) {
  const detail = useResearchRead(async (signal) => {
    const params = { id: topic.id };
    const { data } = await researchApi("assistantTopic", { signal, params, query: { view: "decisions" } }).catch(error => {
      if (!(error instanceof ResearchApiError) || error.code !== "VALIDATION_ERROR") throw error;
      return researchApi("assistantTopic", { signal, params, query: { view: "entries" } });
    });
    if (!("entries" in data)) throw new Error("当前服务未返回话题条目。");
    if (data.id !== topic.id || data.assistantId !== topic.assistantId)
      throw new Error("返回的条目与当前话题不符。");
    if (data.version < topic.version) throw new Error("话题条目已更新，请重新读取。");
    return data;
  }, `assistant-topic-detail:${topic.id}:${topic.version}`);
  return (
    <div className="topic-detail">
      <AssistantProgressScope key={topic.id} kind="topic" id={topic.id} />
      {detail.error ? (
        <Alert
          type="error"
          showIcon
          message={detail.error}
          action={
            <Button
              size="small"
              loading={detail.loading}
              onClick={() => void detail.refresh()}
            >
              重试读取
            </Button>
          }
        />
      ) : detail.data ? (
        onRemember ? <TopicCorrections topic={detail.data} onSaved={onSaved} onRemember={onRemember} />
          : <TopicEntries context={detail.data.context} entries={detail.data.entries} />
      ) : (
        <p role="status" className="habit-row-meta">
          正在读取条目…
        </p>
      )}
    </div>
  );
}

const curatorStatus: Record<TopicCuratorJob["status"], string> = {
  queued: "排队中",
  running: "处理中",
  succeeded: "成功",
  failed: "失败",
};
const curatorAction: Record<NonNullable<TopicCuratorJob["action"]>, string> = {
  new_topic: "新建话题",
  update_topic: "更新话题",
  no_change: "无变化",
  stale: "已跳过",
  relationship_only: "仅整理关系记忆",
  over_limit: "内容超限",
};
const curatorFailure: Record<NonNullable<TopicCuratorJob["failure"]>, string> = {
  MODEL_UNAVAILABLE: "模型不可用",
  INVALID_MODEL_OUTPUT: "整理结果格式无效",
  CURATOR_APPLY_FAILED: "整理结果应用失败",
  PAYLOAD_TOO_LARGE: "话题内容超限",
  LEASE_EXPIRED: "整理任务处理超时",
  UNKNOWN: "原因未记录",
};

function TopicInspection({ assistantId }: { assistantId: string }) {
  const { data, error, loading, refresh } = useResearchRead(
    async (signal) => {
      try {
        const result = await researchApi("assistantTopicInspection", {
          signal,
          query: { assistantId },
        });
        if (result.data.assistantId !== assistantId)
          throw new Error("返回的整理记录与当前助理不符。");
        return result.data;
      } catch (error) {
        if (error instanceof ResearchApiError && [404, 501].includes(error.status))
          throw new Error("当前服务无法提供这位助理的整理记录。");
        throw error;
      }
    },
    `assistant-topic-inspection:${assistantId}`,
    true,
    { poll: false },
  );
  return (
    <section aria-label="话题整理记录（只读）" className="space-y-3">
      <Button size="small" loading={loading} onClick={() => void refresh()}>
        {error ? "重试读取" : "刷新整理记录"}
      </Button>
      {error && <Alert type="error" showIcon message={error} />}
      {!data && !error && <p role="status">正在读取整理记录…</p>}
      {data && (
        <>
          <div className="topic-detail space-y-1" aria-label="整理队列状态">
            <p>待处理 {data.health.pendingCount} 项（含处理中）</p>
            <p>
              最近成功{" "}
              {data.health.lastSucceededAt
                ? localTime(data.health.lastSucceededAt)
                : "暂无"}
            </p>
            <p>
              最近失败{" "}
              {data.health.lastFailedAt ? localTime(data.health.lastFailedAt) : "暂无"}
            </p>
          </div>
          <h4>话题（最多 20 个）</h4>
          {data.topics.length === 0 && <p>这位助理还没有话题。</p>}
          {data.topics.map((topic) => (
            <details key={topic.id} className="assistant-habit-row">
              <summary className="cursor-pointer break-words">
                {topic.title} · {stateLabel(topic.state)}
              </summary>
              <p className="habit-row-meta">
                {topic.origin === "curator" ? "整理器" : "本人"} · 版本 {topic.version}{" "}
                · 最近活动 {localTime(topic.lastActiveAt)}
              </p>
              <p className="habit-row-meta break-words">话题 ID {topic.id}</p>
              <TopicEntries context={topic.context} entries={topic.entries} />
            </details>
          ))}
          <h4>整理任务（最近 30 条）</h4>
          {data.jobs.length === 0 && <p>这位助理还没有整理任务。</p>}
          {data.jobs.map((job) => (
            <article key={job.id} className="assistant-habit-row space-y-1">
              <strong>
                {curatorStatus[job.status]} ·{" "}
                {job.action ? curatorAction[job.action] : "动作未记录"}
              </strong>
              <p className="habit-row-meta break-words">
                话题 ID {job.topicId ?? "未记录或不可用"}
              </p>
              <p className="habit-row-meta">
                模型来源 {job.modelSource === "personal" ? "个人模型" : "未记录"}
              </p>
              {job.failure && (
                <p className="habit-row-meta">失败原因 {curatorFailure[job.failure]}</p>
              )}
              <p className="habit-row-meta">
                排队 {localTime(job.createdAt)} · 更新 {localTime(job.updatedAt)}
              </p>
            </article>
          ))}
        </>
      )}
    </section>
  );
}

export function TopicPanel({
  assistantId,
  canViewEntries,
  canInspect,
  onRemember,
}: {
  assistantId: string;
  canViewEntries: boolean;
  canInspect: boolean;
  onRemember?: (draft: TopicMemoryDraft) => void;
}) {
  const operation = usePersonalOperation(true, `assistant-topics:${assistantId}`);
  const canResumeClosed = useSyncExternalStore(
    subscribeServiceVersion,
    supportsClosedTopicResume,
    supportsClosedTopicResume,
  );
  const [saving, setSaving] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const [inspectionScope, setInspectionScope] = useState<string>();
  const inspecting = canInspect && inspectionScope === operation.scope;
  useLayoutEffect(() => {
    setSaving(undefined);
    setSelected(undefined);
    setNotice(undefined);
  }, [operation.scope]);
  const { data, error, refresh, invalidate } = useResearchRead(
    (signal) =>
      researchApi("assistantTopics", {
        signal,
        query: { assistantId, state: "all", limit: 50 },
      }),
    operation.scope,
    Boolean(operation.actorId) && !inspecting,
  );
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
      }
    } catch (failure) {
      if (captured.isCurrent()) {
        setNotice({
          text: failure instanceof Error ? failure.message : "无法恢复话题。",
          error: true,
        });
      }
    } finally {
      if (captured.isCurrent()) {
        invalidate(true);
        await refresh();
      }
      if (captured.isCurrent()) setSaving(undefined);
    }
  };
  if (!operation.actorId) return null;
  return (
    <section aria-label="助理话题" className="scoped-memory-panel space-y-3">
      <header className="scoped-memory-heading">
        <h3>话题</h3>
        {canInspect && (
          <Button
            size="small"
            disabled={Boolean(saving)}
            aria-expanded={inspecting}
            onClick={() => setInspectionScope(inspecting ? undefined : operation.scope)}
          >
            {inspecting ? "返回话题列表" : "查看整理记录（只读）"}
          </Button>
        )}
      </header>
      {inspecting ? (
        <TopicInspection key={operation.scope} assistantId={assistantId} />
      ) : (
        <>
          <p className="text-xs text-slate-600">
            助理会在聊天里接着当前话题。点击「继续这个话题」可以切换。
          </p>
          {error && <Alert type="error" showIcon message={error} />}
          {notice && (
            <Alert type={notice.error ? "error" : "success"} message={notice.text} />
          )}
          {!data && !error && (
            <p role="status" className="habit-row-meta">
              正在读取话题…
            </p>
          )}
          {data?.data.map((topic) => {
            const open = canViewEntries && selected === topic.id;
            return (
              <article key={topic.id} className="assistant-habit-row">
                <strong>{topic.title}</strong>
                <span className="text-xs text-slate-500">
                  {" "}
                  · {stateLabel(topic.state)}
                </span>
                <p className="whitespace-pre-wrap">{topic.summary}</p>
                <p className="text-xs text-slate-500">
                  最近活动 {new Date(topic.lastActiveAt).toLocaleString("zh-CN")} · 版本{" "}
                  {topic.version}
                </p>
                <div className="topic-actions">
                  {canViewEntries && (
                    <Button
                      size="small"
                      aria-expanded={open}
                      onClick={() => setSelected(open ? undefined : topic.id)}
                    >
                      {open ? "收起条目" : "查看条目"}
                    </Button>
                  )}
                  {(topic.state === "paused" ||
                    (topic.state === "closed" && canResumeClosed)) && (
                    <Button
                      size="small"
                      disabled={Boolean(saving)}
                      loading={saving === topic.id}
                      onClick={() => void resume(topic)}
                    >
                      继续这个话题
                    </Button>
                  )}
                </div>
                {open && (
                  <TopicDetail
                    key={`${operation.scope}:${topic.version}`}
                    topic={topic}
                    onSaved={async () => { invalidate(true); await refresh(); }}
                    onRemember={onRemember}
                  />
                )}
              </article>
            );
          })}
          {data && !data.data.length && (
            <p className="text-slate-500">这位助理还没有话题。</p>
          )}
        </>
      )}
    </section>
  );
}
