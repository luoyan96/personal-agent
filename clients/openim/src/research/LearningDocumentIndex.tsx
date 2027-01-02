import { Alert, Button, Empty, Input, Select, Space, Tag } from "antd";
import type { LearningDocumentDesignation, LearningDocumentPurpose, LearningSource } from "@research-agent-platform/contracts";
import { useState } from "react";
import type { LearningLocalSource } from "../types/libraryLearning";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";

const purposes: Record<LearningDocumentPurpose, string> = {
  facts: "事实与原始数据", template: "模板与版式", example: "范文与写法",
  requirements: "规范与核查项", method: "方法与经验", unclassified: "用途待识别",
};
const designations: { value: LearningDocumentDesignation; label: string }[] = [
  { value: "unconfirmed", label: "定稿状态待确认" },
  { value: "formal", label: "正式定稿" },
  { value: "reference", label: "参考稿" },
];
const pageSize = 25;

export function LearningDocumentIndex({ source, local, busy, run }: {
  source: LearningSource;
  local?: LearningLocalSource;
  busy: boolean;
  run: (id: string, action: () => Promise<unknown>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors.at(-1);
  const docs = useResearchRead(signal => researchApi("learningDocuments", {
    params: { id: source.id }, query: { after, limit: pageSize, query: query || undefined }, signal,
  }).then(result => result.data), `library-learning:documents:${source.id}:${source.version}:${after}:${query}`, open);
  const documents = docs.data ?? [];
  return <details className="library-learning-index" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>资料索引与版本</summary>
    {open && <>
      <Input.Search aria-label="查找已同步资料" placeholder="查找文件名、主题或资料用途" maxLength={200} allowClear
        onChange={event => {
          if (!event.target.value) { setQuery(""); setCursors([]); }
        }} onSearch={value => { setQuery(value.trim()); setCursors([]); }} />
      {docs.error && <Alert type="error" showIcon message={docs.error} action={
        <Button size="small" onClick={() => void docs.refresh()}>重试</Button>
      } />}
      {docs.loading && !documents.length && <p role="status">正在查找资料…</p>}
      {!docs.error && !docs.loading && docs.data && !documents.length &&
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? "没有匹配的资料" : "暂无索引记录"} />}
      {documents.map(document => <article className="library-learning-document" key={document.id}>
        <Space wrap size={[4, 4]}>
          <Tag>{purposes[document.purpose]}</Tag>
          {document.truncated && <Tag color="gold">仅有部分文字</Tag>}
          {document.liveSourceCount > 1 && <Tag>{document.liveSourceCount} 份同内容来源</Tag>}
        </Space>
        <ul className="library-learning-files">
          {document.references.map(ref => {
            const own = ref.sourceId === source.id;
            const canReveal = own && ref.latest && local?.files.some(file => file.id === ref.fileId && file.revision === ref.revision &&
              (file.status === "synced" || file.status === "excerpt"));
            return <li key={`${ref.sourceId}:${ref.fileId}:${ref.revision}`}>
              <div>
                {canReveal ? <Button className="library-learning-file-link" type="link" size="small" disabled={busy} onClick={() =>
                  void run(ref.fileId, () => window.electronAPI!.libraryLearning!.reveal(ref.sourceId, ref.fileId, ref.revision))
                }>{ref.relativePath}</Button> : <span>{own ? ref.relativePath : `${ref.sourceName} / ${ref.relativePath}`}</span>}
                <p className="library-learning-muted">
                  {ref.latest ? "此路径最新同步" : "历史版本"} · {new Date(ref.uploadedAt).toLocaleString()}
                </p>
              </div>
              {own ? <Select size="small" aria-label={`${ref.relativePath}的定稿状态`} value={ref.designation}
                disabled={busy} options={designations} onChange={designation => void run(source.id, () =>
                  researchApi("setLearningDocumentDesignation", {
                    params: { id: source.id }, body: { expectedVersion: source.version, fileId: ref.fileId, revision: ref.revision, designation },
                  }),
                )} /> : <span>{designations.find(item => item.value === ref.designation)?.label}</span>}
            </li>;
          })}
        </ul>
        {!!document.related.length && <p className="library-learning-muted">
          可能相关的版本 · {document.related.map(item => item.relativePath).join("、")}
        </p>}
      </article>)}
      {(after || documents.length === pageSize) && <Space wrap>
        <Button size="small" disabled={!after || docs.loading} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</Button>
        <Button size="small" disabled={documents.length < pageSize || docs.loading} onClick={() =>
          setCursors([...cursors, documents.at(-1)!.id])
        }>下一页</Button>
      </Space>}
    </>}
  </details>;
}
