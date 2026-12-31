import { Alert, Button, Modal } from "antd";
import { useState } from "react";
import type { ResearchReadReceipt } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { DeliveryReferences } from "./DeliveryReferences";
import { researchDeliveryReferences, type DeliveryReferenceGroup } from "./delivery-references";
import { useResearchRead } from "./useResearchRead";
import "./research-read.scss";

export function ResearchReadSummary({ read, references = [] }: {
  read: ResearchReadReceipt;
  references?: readonly DeliveryReferenceGroup[];
}) {
  const [selected, setSelected] = useState<string>();
  const source = read.sources.find((item) => item.label === selected);
  const citation = source?.citation;
  const excerpt = useResearchRead(
    (signal) => researchApi("researchFileExcerpt", {
      params: { id: citation!.sourceId },
      query: { version: citation!.version, pageNumber: citation!.pageNumber, start: citation!.start, end: citation!.end }, signal,
    }),
    citation ? `research-citation:${citation.sourceId}:${citation.version}:${citation.pageNumber}:${citation.start}:${citation.end}` : "research-citation:none",
    !!citation,
  );
  const groups = [...researchDeliveryReferences(read), ...references];
  return <div className="research-read-summary">
    <DeliveryReferences groups={groups} renderLocation={(location, group) => group.key.startsWith("research-file:")
      ? <Button type="link" size="small" onClick={() => setSelected(location.key)}>{location.label}</Button>
      : location.label}>
      {read.omittedSources > 0 && <p>另有 {read.omittedSources} 段未用于本次回复。</p>}
    </DeliveryReferences>
    {!read.sources.length && <p role="status">{read.status === "no_match" ? "资料库中未找到匹配文字。" : "本次未能加入资料片段。"}可以补充关键词或指定要阅读的资料。</p>}
    <Modal open={!!source} title={source ? `[${source.label}] ${source.filename}` : "资料原文"} onCancel={() => setSelected(undefined)} footer={<Button onClick={() => setSelected(undefined)}>关闭</Button>} width={720} destroyOnClose>
      {citation && <p className="research-read-caption">第 {citation.pageNumber} 页 · 文件 v{citation.version} · 字符 {citation.start + 1}–{citation.end}</p>}
      {excerpt.error && <Alert type="warning" message={excerpt.error} action={<Button onClick={() => void excerpt.refresh()}>重新读取</Button>} />}
      {!excerpt.data && !excerpt.error && <p role="status">正在读取原文…</p>}
      {excerpt.data && <blockquote className="research-read-excerpt">{excerpt.data.data.text}</blockquote>}
      {excerpt.data && <p className="research-read-caption">这里显示的是本次提供给 Agent 的原文片段；回答中的结论仍需结合原文核对。</p>}
    </Modal>
  </div>;
}
