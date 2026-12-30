import { Alert, Button, Input, Modal, Popconfirm, Segmented, Select, Space, Tag } from "antd";
import { useState } from "react";
import type { LongMemoryEntry, LongMemorySource, RequestFor } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { TopicPanel } from "./TopicPanel";
import type { TopicMemoryDraft } from "./TopicCorrections";
import { usePersonalOperation } from "./usePersonalOperation";
import { useResearchRead } from "./useResearchRead";

type Editor = {
  entry?: LongMemoryEntry;
  merge?: boolean;
  mergedId?: string;
  title: string;
  text: string;
  kind: LongMemoryEntry["kind"];
  sources: LongMemorySource[];
};
const draft = (topic?: TopicMemoryDraft): Editor => ({
  title: topic?.title ?? "", text: topic?.text ?? "", kind: "knowledge", sources: topic ? [topic.source] : [],
});
const editEntry = (entry: LongMemoryEntry, merge?: boolean): Editor => ({
  entry, merge, title: entry.title, text: entry.text, kind: entry.kind, sources: entry.sources,
});
const stateLabel = { candidate: "待确认", active: "已确认", retired: "已退役" };

export function AssistantMemoryControls({ assistantId }: { assistantId: string }) {
  const [tab, setTab] = useState<"topics" | "long">("topics");
  const [editor, setEditor] = useState<Editor>();
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [source, setSource] = useState<LongMemorySource>();
  const operation = usePersonalOperation(true, `assistant-memory-controls:${assistantId}`);
  const memory = useResearchRead(async (signal) => (await researchApi("listAssistantLongMemory", {
    signal, query: { assistantId, ...(search.trim() ? { search: search.trim() } : {}), ...(offset ? { offset } : {}) },
  })).data, `${operation.scope}:${search}:${offset}`, tab === "long");
  const sourceText = useResearchRead(async (signal) => {
    if (!source) throw new Error("未选择来源。");
    if (source.kind === "message") {
      const { data } = await researchApi("chatMessageDetails", { signal, params: { id: source.conversationId, messageId: source.messageId } });
      return data.withdrawn ? "这条消息已撤回。" : data.message.text || "这条消息不含文字。";
    }
    const [{ data }, { data: refs }] = await Promise.all([
      researchApi("assistantTopic", { signal, params: { id: source.topicId }, query: { view: "entries" } }),
      researchApi("assistantTopicSources", { signal, params: { id: source.topicId } }),
    ]);
    if (!("entries" in data) || data.version !== refs.version || !refs.entries.some(entry => entry.entryId === source.entryId && entry.version === source.version))
      throw new Error("来源条目已变化。");
    const entry = data.entries.find(entry => entry.id === source.entryId && entry.status === "active");
    if (!entry) throw new Error("来源条目当前不可用。");
    return `${data.title}\n${entry.text}`;
  }, `${operation.scope}:${JSON.stringify(source)}`, !!source, { poll: false });

  const perform = async (command: () => Promise<unknown>) => {
    const ticket = operation.capture();
    if (!ticket.isCurrent() || saving) return;
    setError(undefined);
    setSaving(true);
    try {
      await command();
      if (ticket.isCurrent()) { setEditor(undefined); memory.invalidate(true); await memory.refresh(); }
    } catch (failure) {
      if (ticket.isCurrent()) setError(failure instanceof Error ? failure.message : "无法更新长期记忆。");
    } finally {
      if (ticket.isCurrent()) setSaving(false);
    }
  };
  const change = (entry: LongMemoryEntry, body: RequestFor<"changeAssistantLongMemory">["body"]) => perform(
    () => researchApi("changeAssistantLongMemory", { params: { id: entry.id }, body }),
  );
  const mergeOptions = memory.data?.filter(entry => entry.state === "active" && entry.sourceStatus === "current" &&
    entry.id !== editor?.entry?.id && entry.kind === editor?.kind) ?? [];
  const submit = () => {
    if (!editor) return;
    const { entry, kind, title, text, sources } = editor;
    if (!entry) return perform(() => researchApi("proposeAssistantLongMemory", { body: { assistantId, kind, title, text, sources } }));
    if (editor.merge) {
      const other = mergeOptions.find(candidate => candidate.id === editor.mergedId);
      if (other) return change(entry, { action: "merge", expectedVersion: entry.version, mergedId: other.id, mergedVersion: other.version, title, text });
      return;
    }
    return change(entry, { action: "replace", expectedVersion: entry.version, title, text });
  };
  return (
    <div className="space-y-3">
      <Segmented value={tab} onChange={value => setTab(value === "long" ? "long" : "topics")}
        options={[{ value: "topics", label: "话题" }, { value: "long", label: "长期记忆" }]} />
      {tab === "topics" ? <TopicPanel assistantId={assistantId} canViewEntries canInspect={false}
        onRemember={topic => { setSearch(""); setOffset(0); setTab("long"); setEditor(draft(topic)); }} /> : (
        <section aria-label="长期记忆" className="space-y-3">
          <Space wrap>
            <Input allowClear aria-label="查找长期记忆" placeholder="查找长期记忆" maxLength={160} value={search}
              onChange={event => { setSearch(event.target.value); setOffset(0); }} />
            <Button onClick={() => setEditor(draft())}>新增候选</Button>
          </Space>
          {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => void memory.refresh()}>重新读取</Button>} />}
          {memory.error && <Alert type="error" showIcon message={memory.error} action={<Button onClick={() => void memory.refresh()}>重试</Button>} />}
          {!memory.data && !memory.error && <p role="status">正在读取长期记忆…</p>}
          {memory.data?.length === 0 && <p>{search ? "没有匹配的记忆。" : "暂无长期记忆。"}</p>}
          {memory.data?.map(entry => <article key={entry.id} className="space-y-2 rounded border p-3">
            <div><strong>{entry.title}</strong> <Tag>{stateLabel[entry.state]}</Tag> <span>版本 {entry.version}</span></div>
            <p>{entry.kind === "knowledge" ? "知识" : "偏好"}</p>
            <p className="whitespace-pre-wrap">{entry.text}</p>
            <Space wrap>
              {entry.sourceStatus === "current" && entry.sources.map((ref, index) => <Button key={JSON.stringify(ref)} size="small" onClick={() => setSource(ref)}>查看来源 {index + 1}</Button>)}
              {entry.sourceStatus === "current" && !entry.sources.length && <span>本人填写</span>}
              {entry.sourceStatus === "current" && entry.state === "candidate" && <Button size="small" type="primary" disabled={saving}
                onClick={() => void change(entry, { action: "confirm", expectedVersion: entry.version })}>确认记忆</Button>}
              {entry.sourceStatus === "current" && entry.state !== "retired" && <Button size="small" disabled={saving} onClick={() => setEditor(editEntry(entry))}>替换内容</Button>}
              {entry.sourceStatus === "current" && entry.state === "active" && memory.data?.some(other => other.id !== entry.id && other.kind === entry.kind && other.state === "active" && other.sourceStatus === "current") &&
                <Button size="small" disabled={saving} onClick={() => setEditor(editEntry(entry, true))}>合并</Button>}
              {entry.state !== "retired" && <Popconfirm title="退役这条记忆？" description="退役后，助理将停止引用它。" okText="退役" cancelText="取消"
                onConfirm={() => change(entry, { action: "retire", expectedVersion: entry.version })}>
                <Button size="small" danger disabled={saving}>退役</Button>
              </Popconfirm>}
            </Space>
          </article>)}
          {(offset > 0 || memory.data?.length === 100) && <Space>
            <Button disabled={offset === 0 || memory.loading} onClick={() => setOffset(value => value - 100)}>上一页</Button>
            <Button disabled={memory.data?.length !== 100 || memory.loading} onClick={() => setOffset(value => value + 100)}>下一页</Button>
          </Space>}
        </section>
      )}
      <Modal title={editor?.merge ? "合并长期记忆" : editor?.entry ? "替换记忆内容" : "新增长期记忆候选"} open={!!editor}
        okText={editor?.entry ? "保存" : "提交候选"} cancelText="取消" onCancel={() => setEditor(undefined)} onOk={() => void submit()}
        confirmLoading={saving} okButtonProps={{ disabled: !editor?.title.trim() || !editor.text.trim() || editor.merge && !editor.mergedId }}>
        {editor && <div className="space-y-3">
          {!editor.entry && <Select className="w-full" aria-label="记忆类型" value={editor.kind}
            options={[{ value: "knowledge", label: "长期知识" }, { value: "preference", label: "长期偏好" }]}
            onChange={kind => setEditor({ ...editor, kind })} />}
          {editor.merge && <Select className="w-full" aria-label="待合并记忆" placeholder="选择要并入的记忆" value={editor.mergedId}
            options={mergeOptions.map(entry => ({ value: entry.id, label: `${entry.title}（版本 ${entry.version}）` }))}
            onChange={mergedId => setEditor({ ...editor, mergedId })} />}
          <Input aria-label="记忆标题" placeholder="标题" maxLength={120} value={editor.title} onChange={event => setEditor({ ...editor, title: event.target.value })} />
          <Input.TextArea aria-label="记忆内容" placeholder="内容" maxLength={1600} rows={4} value={editor.text} onChange={event => setEditor({ ...editor, text: event.target.value })} />
          {error && <Alert type="error" showIcon message={error} />}
        </div>}
      </Modal>
      <Modal title="记忆来源" open={!!source} onCancel={() => setSource(undefined)} footer={null}>
        {sourceText.error ? <Alert type="error" showIcon message={sourceText.error} /> : sourceText.data
          ? <p className="whitespace-pre-wrap">{sourceText.data}</p> : <p role="status">正在读取来源…</p>}
      </Modal>
    </div>
  );
}
