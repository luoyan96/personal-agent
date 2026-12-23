import { DeleteOutlined, EditOutlined, PaperClipOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Popconfirm } from "antd";
import { useRef, useState } from "react";
import type { TaskProgressEntry } from "@research-agent-platform/contracts";
import "./task-progress-timeline.scss";

export type ProgressReference = { label: string; url: string };
export type ProgressDraft = { text: string; references: ProgressReference[] };

export function safeProgressUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      && url.href.length <= 2048 ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function ProgressReferenceEditor({ references, onChange, disabled }: {
  references: readonly ProgressReference[];
  onChange: (references: ProgressReference[]) => void;
  disabled?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const valid = safeProgressUrl(url.trim());
  return <div className="task-progress-references">
    {references.map((reference, index) => <div className="task-progress-reference" key={index}>
      <ProgressReferenceLink reference={reference} />
      <Button type="text" size="small" aria-label={`移除引用 ${reference.label}`} disabled={disabled}
        icon={<DeleteOutlined />} onClick={() => onChange(references.filter((_, i) => i !== index))} />
    </div>)}
    {adding ? <div className="task-progress-reference-form">
      <Input aria-label="引用链接名称" placeholder="名称（可留空）" maxLength={200} value={label} disabled={disabled} onChange={(e) => setLabel(e.target.value)} />
      <Input aria-label="引用链接地址" placeholder="https://…" value={url} maxLength={2000} disabled={disabled} onChange={(e) => setUrl(e.target.value)} />
      <Button disabled={!valid || disabled} onClick={() => {
        if (!valid) return;
        onChange([...references, { label: label.trim() || new URL(valid).hostname.slice(0, 200), url: valid }]);
        setUrl(""); setLabel(""); setAdding(false);
      }}>添加</Button>
      <Button type="text" disabled={disabled} onClick={() => setAdding(false)}>取消</Button>
    </div> : <Button type="text" size="small" title="添加参考链接" disabled={disabled || references.length >= 20}
      aria-label="添加参考链接" icon={<PaperClipOutlined />} onClick={() => setAdding(true)} />}
  </div>;
}

export function ProgressReferenceLink({ reference }: { reference: ProgressReference }) {
  const href = safeProgressUrl(reference.url);
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{reference.label || href}</a> : <span>{reference.label}</span>;
}

export function TaskProgressTimeline({ entries, onCreate, onUpdate, onDelete, busy = false, showAuthor = false, heading = "进展记录", compact = false }: {
  entries: readonly TaskProgressEntry[];
  onCreate?: (input: ProgressDraft) => Promise<void>;
  onUpdate?: (entry: TaskProgressEntry, input: ProgressDraft) => Promise<void>;
  onDelete?: (entry: TaskProgressEntry) => Promise<void>;
  busy?: boolean;
  showAuthor?: boolean;
  heading?: string;
  compact?: boolean;
}) {
  const [draft, setDraft] = useState<ProgressDraft>({ text: "", references: [] });
  const [editing, setEditing] = useState<TaskProgressEntry>();
  const [edit, setEdit] = useState<ProgressDraft>({ text: "", references: [] });
  const [failure, setFailure] = useState("");
  const [saving, setSaving] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const inFlight = useRef(false);
  const disabled = busy || saving;
  const write = async (action: () => Promise<void>, done?: () => void) => {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setSaving(true); setFailure("");
    try { await action(); done?.(); }
    catch (error) { setFailure(error instanceof Error ? error.message : "进展保存失败，请重试。"); }
    finally { inFlight.current = false; setSaving(false); }
  };
  const composer = (value: ProgressDraft, change: (value: ProgressDraft) => void, submit: () => void, isEdit = false) =>
    <div className="task-progress-composer">
      <Input.TextArea aria-label={isEdit ? "修改进展" : "记一条进展"} placeholder={compact ? "记下进展或阻塞" : "记一句做到哪里了…"}
        autoSize={{ minRows: 3, maxRows: 6 }} maxLength={8000} value={value.text} disabled={disabled}
        onChange={(e) => change({ ...value, text: e.target.value })} />
      <div className="task-progress-composer-footer">
        <ProgressReferenceEditor references={value.references} disabled={disabled} onChange={(references) => change({ ...value, references })} />
        <div>
          {isEdit && <Button type="text" disabled={disabled} onClick={() => setEditing(undefined)}>取消</Button>}
          <Button loading={saving} disabled={disabled || !value.text.trim()} onClick={submit}>保存进展</Button>
        </div>
      </div>
    </div>;
  const sorted = [...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const displayed = compact && !showAll ? sorted.slice(0, 1) : sorted;
  return <section className={`task-progress-timeline${compact ? " team-task-progress-compact" : ""}`} aria-label={heading}>
    {heading && <h3>{compact && <EditOutlined aria-hidden />}{heading}</h3>}
    {failure && <Alert type="error" showIcon message={failure} />}
    {entries.length === 0 && <p className="task-progress-empty">暂无进展记录</p>}
    <ol className="task-progress-entries">
      {displayed.map((entry) => <li key={entry.id}>
        <div className="task-progress-entry-meta">
          {compact && showAuthor && <strong className="team-task-progress-author">{entry.authorName}</strong>}
          <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
          {showAuthor && !compact && <span>{entry.authorName}</span>}
          {entry.updatedAt !== entry.createdAt && <small>已编辑</small>}
          {entry.canEdit && <div className="task-progress-entry-actions">
            {onUpdate && <Button size="small" type="text" icon={<EditOutlined />} aria-label="编辑进展" disabled={disabled}
              onClick={() => { setEditing(entry); setEdit({ text: entry.text, references: entry.references }); }} />}
            {onDelete && <Popconfirm title="删除这条进展？" okText="删除" cancelText="取消"
              onConfirm={() => write(() => onDelete(entry), () => { if (editing?.id === entry.id) setEditing(undefined); })}>
              <Button size="small" type="text" icon={<DeleteOutlined />} aria-label="删除进展" disabled={disabled} />
            </Popconfirm>}
          </div>}
        </div>
        {editing?.id === entry.id && onUpdate ? composer(edit, setEdit, () => void write(
          () => onUpdate(editing, { text: edit.text.trim(), references: edit.references }), () => setEditing(undefined)), true) :
          <><p>{entry.text}</p>{entry.references.length > 0 && <div className="task-progress-entry-links">
            {entry.references.map((reference, i) => <ProgressReferenceLink key={i} reference={reference} />)}
          </div>}</>}
      </li>)}
    </ol>
    {compact && entries.length > 1 && <Button type="link" size="small" className="team-task-more-progress" aria-expanded={showAll}
      disabled={disabled || !!editing} onClick={() => setShowAll(!showAll)}>{showAll ? "收起早期进展" : `查看全部 ${entries.length} 条进展`}</Button>}
    {onCreate && entries.length >= 200 && <p className="task-progress-empty">已达到 200 条进展记录上限。</p>}
    {onCreate && entries.length < 200 && composer(draft, setDraft, () => void write(
      () => onCreate({ text: draft.text.trim(), references: draft.references }), () => setDraft({ text: "", references: [] })))}
  </section>;
}
