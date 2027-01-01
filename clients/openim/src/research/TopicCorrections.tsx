import { Alert, Button, Input, Modal, Popconfirm, Select, Space } from "antd";
import { useState } from "react";
import type { AssistantTopicCorrection, AssistantTopicWithEntries, LongMemorySource } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { ResearchTaskPanel } from "./ResearchTaskPanel";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";

export type TopicMemoryDraft = { title: string; text: string; source: LongMemorySource };
const sectionLabel = { decision: "结论", open_question: "未决", next: "下一步", constraint: "约束" };

export function TopicCorrections({ topic, onSaved, onRemember }: {
  topic: AssistantTopicWithEntries;
  onSaved: () => Promise<unknown>;
  onRemember: (draft: TopicMemoryDraft) => void;
}) {
  const operation = usePersonalOperation(true, `topic-corrections:${topic.id}:${topic.version}`);
  const sources = useResearchRead(
    async (signal) => (await researchApi("assistantTopicSources", { signal, params: { id: topic.id } })).data,
    operation.scope, true, { poll: false },
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [edit, setEdit] = useState<{ title?: true; id?: string; text: string; section?: keyof typeof sectionLabel }>();
  const [message, setMessage] = useState<{ id: string; conversationId: string }>();
  const [task, setTask] = useState<string>();
  const messageDetails = useResearchRead(async (signal) => {
    if (!message) throw new Error("未选择消息。");
    return (await researchApi("chatMessageDetails", { signal, params: { id: message.conversationId, messageId: message.id } })).data;
  }, `${operation.scope}:${message?.id}`, !!message, { poll: false });

  const save = async (body: AssistantTopicCorrection) => {
    const ticket = operation.capture();
    if (!ticket.isCurrent() || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await researchApi("correctAssistantTopic", { params: { id: topic.id }, body });
      if (ticket.isCurrent()) { setEdit(undefined); await onSaved(); }
    } catch (failure) {
      if (ticket.isCurrent()) setError(failure instanceof Error ? failure.message : "无法更新话题。");
    } finally {
      if (ticket.isCurrent()) setSaving(false);
    }
  };
  const currentSources = sources.data;
  const sourceByEntry = new Map(currentSources && currentSources.version === topic.version ? currentSources.entries.map(entry => [entry.entryId, entry]) : []);

  return (
    <section aria-label="话题纠错" className="space-y-3">
      {topic.context && <p className="whitespace-pre-wrap">{topic.context}</p>}
      {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => void onSaved()}>重新读取</Button>} />}
      {sources.error && <Alert type="error" showIcon message={sources.error} action={<Button onClick={() => void sources.refresh()}>重新读取来源</Button>} />}
      <Space wrap>
        <Button size="small" disabled={saving} onClick={() => setEdit({ title: true, text: topic.title })}>修改话题名称</Button>
        <Popconfirm title="删除这个话题？" description="删除后，助理将停止引用这个话题。" okText="删除" cancelText="取消"
          onConfirm={() => save({ action: "delete_topic", expectedVersion: topic.version })}>
          <Button danger size="small" disabled={saving}>删除话题</Button>
        </Popconfirm>
      </Space>
      {topic.entries.filter(entry => entry.status !== "revoked").map(entry => {
        const evidence = sourceByEntry.get(entry.id);
        return (
          <article key={entry.id} className="space-y-1 border-t pt-2">
            <p className="text-xs text-slate-500">{entry.decisionOption === "considering" ? "备选方案" : entry.decisionOption === "rejected" ? "已否决的方案" : sectionLabel[entry.section]}{entry.status === "resolved" && entry.decisionOption !== "rejected" && " · 已退役"}</p>
            <p className="whitespace-pre-wrap">{entry.text}</p>
            {entry.resolutionEvidence && <p className="whitespace-pre-wrap">{entry.resolutionEvidence.reason}</p>}
            <Space wrap>
              {evidence?.source?.kind === "message" && (
                <Button size="small" onClick={() => evidence.source?.kind === "message" && setMessage(evidence.source)}>
                  查看来源消息
                </Button>
              )}
              {evidence?.source?.kind === "manual" && <span>本人更正</span>}
              {entry.resolutionEvidence && <Button size="small" onClick={() => {
                const source = entry.resolutionEvidence;
                if (source) setMessage({ id: source.messageId, conversationId: source.conversationId });
              }}>查看决定依据</Button>}
              {evidence?.source?.kind === "material" && <span>资料 {evidence.source.id}</span>}
              {!evidence?.source && sources.data && <span>暂无可定位来源</span>}
            </Space>
            {Boolean(evidence?.tasks.length) && <section aria-label="引用任务" className="space-y-1">
              <p>引用任务</p>
              {evidence?.tasks.map(ref => <div key={ref.id}>
                <Button size="small" onClick={() => setTask(ref.id)}>{ref.title}</Button> <span>版本 {ref.version}</span>
              </div>)}
            </section>}
            <Space wrap>
              <Button size="small" disabled={saving} onClick={() => setEdit({ id: entry.id, text: entry.text, section: entry.section })}>纠正条目</Button>
              <Popconfirm title="删除这个条目？" description="删除后，助理将停止引用这个条目。" okText="删除" cancelText="取消"
                onConfirm={() => save({ action: "delete_entry", expectedVersion: topic.version, entryId: entry.id })}>
                <Button danger size="small" disabled={saving}>删除条目</Button>
              </Popconfirm>
              {evidence && entry.status === "active" && !entry.decisionOption && <Button size="small" onClick={() => onRemember({
                title: topic.title, text: entry.text,
                source: { kind: "topic_entry", topicId: topic.id, entryId: entry.id, version: evidence.version },
              })}>设为长期记忆候选</Button>}
            </Space>
          </article>
        );
      })}
      <Modal title={edit?.title ? "修改话题名称" : "纠正话题条目"} open={!!edit} onCancel={() => setEdit(undefined)}
        confirmLoading={saving} okText="保存" cancelText="取消" okButtonProps={{ disabled: !edit?.text.trim() }} onOk={() => {
          if (!edit) return;
          const expectedVersion = topic.version;
          if (edit.title) void save({ action: "rename", title: edit.text, expectedVersion });
          else if (edit.id) void save({ action: "replace_entry", entryId: edit.id, text: edit.text, expectedVersion,
            ...(edit.section !== topic.entries.find(entry => entry.id === edit.id)?.section ? { section: edit.section } : {}),
          });
        }}>
        {edit?.section && <Select className="mb-2 w-full" aria-label="条目分类" value={edit.section}
          options={Object.entries(sectionLabel).map(([value, label]) => ({ value, label }))}
          onChange={(section: keyof typeof sectionLabel) => setEdit({ ...edit, section })} />}
        {edit && <Input.TextArea aria-label={edit.title ? "话题名称" : "条目内容"} maxLength={edit.title ? 60 : 300} value={edit.text}
          onChange={event => setEdit({ ...edit, text: event.target.value })} />}
        {error && <Alert type="error" showIcon message={error} />}
      </Modal>
      <Modal title="来源消息" open={!!message} footer={null} onCancel={() => setMessage(undefined)}>
        {messageDetails.error ? <Alert type="error" showIcon message={messageDetails.error} />
          : messageDetails.data ? <p className="whitespace-pre-wrap">{messageDetails.data.withdrawn ? "这条消息已撤回。" : messageDetails.data.message.text || "这条消息不含文字。"}</p>
          : <p role="status">正在读取来源消息…</p>}
      </Modal>
      <Modal title="引用任务" open={!!task} footer={null} onCancel={() => setTask(undefined)} destroyOnClose>
        {task && <ResearchTaskPanel key={task} taskId={task} />}
      </Modal>
    </section>
  );
}
