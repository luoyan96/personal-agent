import {
  CheckOutlined,
  CodeOutlined,
  CloseOutlined,
  DownOutlined,
  EditOutlined,
  ExportOutlined,
  EyeOutlined,
  FileExcelOutlined,
  FileOutlined,
  FilePdfOutlined,
  FileWordOutlined,
  FolderOpenOutlined,
  MessageOutlined,
  OrderedListOutlined,
  PlusOutlined,
  SaveOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import { Alert, Button, Modal, Popconfirm, Spin } from "antd";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useBlocker } from "react-router-dom";
import type {
  DshTaskState,
  TaskDocument,
  TaskTarget,
} from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import type { LocalDshBridge } from "@/types/localDsh";
import { deliveryFilename, deliveryReceiptLabel } from "./task-delivery-command";
import { workbenchOutputs } from "./local-dsh-context";
import { buildTaskHtmlPreview } from "./task-html-preview";
import { taskStatusFailure } from "./task-status-read";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import "./task-revision-workbench.scss";

export type WorkbenchRevision = {
  comment: string;
  reviewer?: string;
  at?: string;
  version?: number;
  sources: { locator: string; label: string }[];
};

const isText = /\.(md|markdown|txt|csv|tsv|json|html?)$/i;
const isMarkdown = /\.(md|markdown)$/i;
const isHtml = /\.html?$/i;
const isNativeDocument =
  /\.(md|markdown|txt|csv|tsv|json|docx|xlsx|pptx|pdf|png|jpe?g|webp|gif)$/i;
const isStaged = /^delivery-([a-f0-9]{64})[\\/]/i;
const summaryLimit = 8000;
const taskLockedStatuses = new Set(["in_review", "awaiting_review", "completed"]);

function DocumentIcon({ name }: { name: string }) {
  if (/\.(xlsx?|csv|tsv)$/i.test(name))
    return <FileExcelOutlined aria-hidden className="document-excel" />;
  if (/\.pdf$/i.test(name))
    return <FilePdfOutlined aria-hidden className="document-pdf" />;
  if (/\.(md|markdown|docx?)$/i.test(name))
    return <FileWordOutlined aria-hidden className="document-word" />;
  return <FileOutlined aria-hidden />;
}

function submittedSnapshots(
  workspace: DshTaskState,
  deliverySources: readonly { locator: string }[],
) {
  const archive = workspace.binding.archive;
  if (archive?.status !== "archived" || archive.scope !== "task_scoped") return new Map();
  const locators = new Set(deliverySources.map((source) => source.locator));
  return new Map(archive.files
    .filter((file) =>
      isStaged.exec(file.name)?.[1] === file.sha256 &&
      locators.has(`research-library:${file.id}:v${file.version}:${file.sha256}`),
    )
    .map((file) => [file.name.replace(/\\/g, "/"), file] as const));
}

function DocumentCaption({ filename, copy }: { filename: string; copy?: string }) {
  return (
    <span className="task-revision-file-caption">
      <span>{filename}</span>
      {copy && <small>{copy}</small>}
    </span>
  );
}

export function TaskRevisionWorkbench({
  bridge,
  target,
  title,
  revision,
  deliverySources = [],
  workspace,
  version,
  status,
  canSubmit,
  filesSupported,
  verified,
  refresh,
  onTasks,
  onTaskDetail,
  onAssistant,
  onResult,
}: {
  bridge: LocalDshBridge;
  target: TaskTarget;
  title: string;
  revision?: WorkbenchRevision;
  deliverySources?: readonly { locator: string }[];
  workspace: DshTaskState;
  version: number;
  status: string;
  canSubmit: boolean;
  filesSupported: boolean;
  verified: () => Promise<boolean>;
  refresh: () => Promise<void>;
  onTasks: () => void;
  onTaskDetail: () => void;
  onAssistant?: () => void;
  onResult: () => Promise<void>;
}) {
  const files = workspace.files;
  const outputs = workbenchOutputs(workspace);
  const inputs = [
    ...workspace.binding.sources,
    ...(workspace.binding.localMaterials || []),
  ];
  const label = (name: string) =>
    inputs.find((file) => file.localName === name)?.filename || deliveryFilename(name);
  const snapshots = submittedSnapshots(workspace, deliverySources);
  const snapshot = (name: string) => snapshots.get(name.replace(/\\/g, "/"));
  const [tabs, setTabs] = useState<string[]>(() => {
    const initial =
      (taskLockedStatuses.has(status)
        ? files.find((file) => snapshot(file.name))?.name
        : undefined) ||
      outputs.find((file) => isText.test(file.name) && !isStaged.test(file.name))
        ?.name ||
      outputs.find((file) => !isStaged.test(file.name))?.name ||
      files[0]?.name;
    return initial ? [initial] : [];
  });
  const [active, setActive] = useState<string>(() => tabs[0] || "");
  const [loaded, setLoaded] = useState<TaskDocument & { name: string }>();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const contextId = useId();
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(() => isText.test(active));
  const [message, setMessage] = useState("");
  const [fileError, setFileError] = useState("");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<number>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const flight = useRef(false);
  const alive = useRef(false);
  const readScope = useRef(verified);
  readScope.current = verified;
  const document = loaded?.name === active ? loaded : undefined;
  const activeSnapshot = snapshot(active);
  const snapshotChanged = Boolean(activeSnapshot && document && document.digest !== activeSnapshot.sha256);
  const fileRole = (name: string) => {
    if (inputs.some((file) => file.localName === name)) return "原件";
    const submitted = snapshot(name);
    if (submitted && !(name === active && snapshotChanged)) return `已提交 · 文件 v${submitted.version}`;
    if (isStaged.test(name)) return "暂存副本";
    return "工作稿";
  };
  const fileHint = (name: string) =>
    `${label(name)} · ${fileRole(name)}\n工作文件夹 / ${name.replace(/\\/g, "/")}`;
  const copies = new Map<string, string[]>();
  for (const name of new Set([...files.map((file) => file.name), ...tabs])) {
    const key = `${label(name)}\0${fileRole(name)}`;
    const group = copies.get(key);
    if (group) group.push(name);
    else copies.set(key, [name]);
  }
  const copyCaption = (name: string) => {
    const role = fileRole(name);
    const group = copies.get(`${label(name)}\0${role}`);
    return group && group.length > 1 ? `${role} · 副本 ${group.indexOf(name) + 1}` : role;
  };
  const html = isHtml.test(active);
  const htmlPreview = Boolean(document && html && !showSource);
  const preview = useMemo(() => {
    if (!htmlPreview) return undefined;
    try {
      return buildTaskHtmlPreview(draft);
    } catch {
      return undefined;
    }
  }, [draft, htmlPreview]);
  const dirty = Boolean(document && draft !== document.text);
  const blocker = useBlocker(dirty);
  const pending =
    workspace.binding.delivery?.status === "pending"
      ? workspace.binding.delivery
      : undefined;
  const sent =
    taskLockedStatuses.has(status) ||
    (receipt !== undefined && version <= receipt);
  const canEdit = canSubmit && workspace.phase !== "running" && !pending && !sent;
  const selectedOutput = outputs.find((file) => file.name === active);
  const canSend =
    canEdit &&
    filesSupported &&
    !loading &&
    !isStaged.test(active) &&
    Boolean(selectedOutput && (selectedOutput.size > 0 || (dirty && draft)));
  const body = document?.editable ? draft.trim() : "";
  const fullBody = body.length <= summaryLimit;
  const hasContext = Boolean(revision || inputs.length);
  const showContext = Boolean(revision || (hasContext && contextOpen));

  useEffect(() => {
    if (!dirty) return;
    const confirmLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", confirmLeave);
    return () => window.removeEventListener("beforeunload", confirmLeave);
  }, [dirty]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    setLoaded(undefined);
    setDraft("");
    setEditing(false);
    setShowSource(false);
    setFileError("");
    setLoading(Boolean(active && isText.test(active)));
    if (!active || !isText.test(active)) return;
    void (async () => {
      try {
        if (!(await readScope.current()) || cancelled) return;
        const result = await bridge.taskReadDocument!(target, active);
        if (cancelled) return;
        setLoaded({ ...result, name: active });
        setDraft(result.text);
      } catch (failure) {
        if (!cancelled)
          setFileError(taskStatusFailure(failure, "暂时无法读取，稍后再试。"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, reload, bridge, target.taskId, target.kind]);

  const run = async (action: () => Promise<unknown>) => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (await verified()) await action();
    } catch (failure) {
      if (alive.current)
        setMessage(taskStatusFailure(failure, "操作暂未完成，请重试。"));
    } finally {
      flight.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const save = async () => {
    if (!document || !dirty) return document;
    const result = await bridge.taskSaveDocument(
      target,
      active,
      draft,
      document.digest,
    );
    if (alive.current) {
      setLoaded({ ...result, name: active });
      setDraft(result.text);
    }
    return result;
  };
  const activate = (name: string) => {
    setTabs((current) => (current.includes(name) ? current : [...current, name]));
    setActive(name);
  };
  const open = (name: string) =>
    void run(async () => {
      if (active === name) return;
      await save();
      if (alive.current) activate(name);
    });
  const close = (name: string) =>
    void run(async () => {
      if (name === active) await save();
      if (!alive.current) return;
      const remaining = tabs.filter((item) => item !== name);
      setTabs(remaining);
      if (name === active)
        setActive(remaining[Math.max(0, tabs.indexOf(name) - 1)] || "");
    });
  const pick = () =>
    void run(async () => {
      await save();
      const added = await bridge.taskCopyWorkingDocument(target);
      if (!added || !alive.current) return;
      await refresh();
      if (alive.current) activate(added);
    });
  const restore = (locator: string) =>
    void run(async () => {
      await save();
      const name = await bridge.taskRestoreRevision(target, locator);
      if (!alive.current) return;
      await refresh();
      if (alive.current) activate(name);
    });
  const openNative = () =>
    void run(async () => {
      await save();
      if (canOpenNative) await bridge.taskOpenDocument(target, active);
      else await bridge.taskReveal(target, active);
    });
  const submit = (retry = false) =>
    void run(async () => {
      if (retry ? !pending : !canSend) return;
      const saved = await save();
      const summary = retry
        ? pending!.summary
        : body.slice(0, summaryLimit).replace(/[\uD800-\uDBFF]$/, "") ||
          `提交 1 个文件：${deliveryFilename(active)}`;
      try {
        await bridge.taskSubmit(
          target,
          summary,
          retry ? pending!.names : [active],
          retry ? undefined : saved?.digest,
        );
        if (alive.current) {
          setReceipt(version);
          setEditing(false);
        }
      } finally {
        if (alive.current) {
          try {
            await onResult();
          } catch {
            /* A separate read can be retried. */
          }
        }
      }
    });

  const format = (marker: string, lines = false) => {
    const input = editor.current;
    if (!input || busy) return;
    let start = input.selectionStart;
    let end = input.selectionEnd;
    if (lines) {
      start = start ? draft.lastIndexOf("\n", start - 1) + 1 : 0;
      const newline = draft.indexOf("\n", end);
      if (newline !== -1) end = newline;
      else end = draft.length;
    }
    const selected = draft.slice(start, end);
    const replacement = lines
      ? selected
          .split("\n")
          .map(
            (line, i) =>
              (marker === "1. " ? `${i + 1}. ` : marker) +
              line.replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d+[.)])\s+/, ""),
          )
          .join("\n")
      : marker + selected + marker;
    setDraft(draft.slice(0, start) + replacement + draft.slice(end));
    window.requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(
        lines ? start : start + marker.length,
        lines ? start + replacement.length : start + marker.length + selected.length,
      );
    });
  };
  const saveAndLeave = (action: () => void) =>
    void run(async () => {
      await save();
      if (alive.current) action();
    });
  const canOpenNative =
    isNativeDocument.test(active) &&
    !inputs.some((file) => file.localName === active) &&
    !isStaged.test(active);
  const nativeLabel = canOpenNative ? "在本机应用中打开" : "在文件夹中查看";
  const leaveDisabled = busy || Boolean(dirty && !canEdit);

  return (
    <div className="task-revision-workbench">
      <aside className="task-revision-files" aria-label="任务文件">
        <h1>工作台</h1>
        <button
          className="task-revision-task"
          type="button"
          title={title}
          disabled={leaveDisabled}
          onClick={() => saveAndLeave(onTasks)}
        >
          <span>{title}</span>
          <DownOutlined aria-hidden />
        </button>
        <div className="task-revision-files-heading">
          <h2>任务文件</h2>
          {canEdit && (
            <Button
              type="text"
              icon={<PlusOutlined />}
              aria-label="添加本机工作副本"
              disabled={busy}
              onClick={pick}
            />
          )}
          <Button
            type="text"
            icon={<FolderOpenOutlined />}
            aria-label="打开工作文件夹"
            disabled={busy}
            onClick={() => void run(() => bridge.taskReveal(target))}
          />
        </div>
        <div className="task-revision-file-list">
          {files.map((file) => (
            <button
              key={file.name}
              type="button"
              aria-current={active === file.name ? "true" : undefined}
              title={fileHint(file.name)}
              disabled={busy}
              onClick={() => open(file.name)}
            >
              <DocumentIcon name={file.name} />
              <DocumentCaption
                filename={label(file.name)}
                copy={copyCaption(file.name)}
              />
            </button>
          ))}
          {!files.length && <p>暂无本机文件</p>}
        </div>
        {onAssistant && (
          <div className="task-revision-sidebar-actions">
            <Button
              type="text"
              icon={<MessageOutlined />}
              disabled={leaveDisabled}
              onClick={() => saveAndLeave(onAssistant)}
            >
              打开工作助手
            </Button>
          </div>
        )}
      </aside>
      <div className="task-revision-main">
        <header className="task-revision-top">
          <nav aria-label="已打开文件" className="task-revision-tabs">
            {tabs.map((name) => (
              <div
                className="task-revision-tab"
                data-active={active === name}
                key={name}
              >
                <button
                  type="button"
                  title={fileHint(name)}
                  aria-current={active === name ? "true" : undefined}
                  disabled={busy}
                  onClick={() => open(name)}
                >
                  <DocumentIcon name={name} />
                  <DocumentCaption filename={label(name)} copy={copyCaption(name)} />
                </button>
                <Button
                  type="text"
                  size="small"
                  icon={<CloseOutlined />}
                  aria-label={`关闭 ${label(name)} · ${copyCaption(name)}`}
                  disabled={busy}
                  onClick={() => close(name)}
                />
              </div>
            ))}
          </nav>
          <div className="task-revision-task-actions">
            {sent && (
              <span className="task-revision-receipt" role="status">
                <CheckOutlined aria-hidden />{" "}
                {taskLockedStatuses.has(status) ? deliveryReceiptLabel(status) : "已提交，等待验收"}
              </span>
            )}
            <Button
              size="small"
              disabled={busy}
              onClick={onTaskDetail}
            >
              {pending?.versionConflict ? "返回任务核对" : "返回任务"}
            </Button>
            {pending && !pending.versionConflict ? (
              <Button size="small" loading={busy} onClick={() => submit(true)}>
                核对并重试
              </Button>
            ) : !pending && canSubmit && !sent && filesSupported && (
              <Popconfirm
                title={revision ? "提交修订稿供验收？" : "提交当前文件供验收？"}
                description={
                  active && (
                    <>
                      <div>{label(active)}</div>
                      {!fullBody && <div>验收页将显示前 8000 字，全文可从附件查看。</div>}
                    </>
                  )
                }
                okText="确认提交"
                cancelText="取消"
                disabled={!canSend || busy}
                onConfirm={() => submit()}
              >
                <Button size="small" type="primary" disabled={!canSend || busy} loading={busy}>
                  {revision ? "提交修订稿" : "提交成果"}
                </Button>
              </Popconfirm>
            )}
          </div>
        </header>
        {(message || pending) && (
          <Alert
            showIcon
            type={message ? "error" : "warning"}
            message={
              message ||
              (pending?.versionConflict
                ? "提交时任务已被更新，请返回任务核对版本。"
                : "上次提交回执待核对")
            }
          />
        )}
        <div className="task-revision-columns" data-context-open={showContext}>
          <article className="task-revision-editor" aria-label="文件查看与编辑">
            <div className="task-revision-toolbar" aria-label="文件操作">
              {document && html && (
                <div className="task-revision-view" role="group" aria-label="HTML 查看方式">
                  <Button
                    type="text"
                    icon={<EyeOutlined aria-hidden />}
                    aria-pressed={!showSource}
                    disabled={busy}
                    onClick={() => {
                      setShowSource(false);
                      setEditing(false);
                    }}
                  >
                    网页预览
                  </Button>
                  <Button
                    type="text"
                    icon={<CodeOutlined aria-hidden />}
                    aria-pressed={showSource}
                    disabled={busy}
                    onClick={() => setShowSource(true)}
                  >
                    源码
                  </Button>
                </div>
              )}
              {document?.editable && canEdit && (!html || showSource) && (
                <>
                  <Button
                    type="text"
                    icon={
                      editing ? (
                        <EyeOutlined aria-hidden />
                      ) : (
                        <EditOutlined aria-hidden />
                      )
                    }
                    disabled={busy}
                    onClick={() => setEditing(!editing)}
                  >
                    {editing ? (html ? "查看源码" : "预览") : (html ? "编辑源码" : "编辑")}
                  </Button>
                  <Button
                    type="text"
                    icon={<SaveOutlined aria-hidden />}
                    disabled={!dirty || busy}
                    onClick={() => void run(save)}
                  >
                    保存
                  </Button>
                </>
              )}
              {editing && isMarkdown.test(active) && canEdit && (
                <>
                  <Button
                    type="text"
                    disabled={busy}
                    onClick={() => format("# ", true)}
                  >
                    标题
                  </Button>
                  <Button
                    type="text"
                    disabled={busy}
                    aria-label="粗体"
                    onClick={() => format("**")}
                  >
                    <strong>B</strong>
                  </Button>
                  <Button
                    type="text"
                    disabled={busy}
                    aria-label="斜体"
                    onClick={() => format("*")}
                  >
                    <i>I</i>
                  </Button>
                  <Button
                    type="text"
                    disabled={busy}
                    icon={<UnorderedListOutlined />}
                    aria-label="项目列表"
                    onClick={() => format("- ", true)}
                  />
                  <Button
                    type="text"
                    disabled={busy}
                    icon={<OrderedListOutlined />}
                    aria-label="编号列表"
                    onClick={() => format("1. ", true)}
                  />
                </>
              )}
              {active && (
                <Button
                  type="text"
                  icon={<ExportOutlined aria-hidden />}
                  disabled={busy}
                  onClick={openNative}
                >
                  {nativeLabel}
                </Button>
              )}
              {document && (
                <Popconfirm
                  title="重新从本机读取文件？"
                  description="未保存的修改会被舍弃。"
                  disabled={!dirty}
                  onConfirm={() => setReload((value) => value + 1)}
                  okText="重新读取"
                  cancelText="取消"
                >
                  <Button
                    type="text"
                    disabled={busy}
                    onClick={dirty ? undefined : () => setReload((value) => value + 1)}
                  >
                    重新读取
                  </Button>
                </Popconfirm>
              )}
              {hasContext && !revision && (
                <Button
                  type="text"
                  className="task-revision-context-toggle"
                  aria-expanded={showContext}
                  aria-controls={contextId}
                  icon={<DownOutlined aria-hidden />}
                  onClick={() => setContextOpen(!contextOpen)}
                >
                  任务来源
                </Button>
              )}
            </div>
            <div
              className="task-revision-paper"
              data-preview={htmlPreview}
              data-plain={Boolean(document && !isMarkdown.test(active))}
            >
              {loading ? (
                <Spin />
              ) : preview !== undefined ? (
                <iframe
                  className="task-revision-html-preview"
                  title={`网页预览 · ${label(active)}`}
                  sandbox=""
                  referrerPolicy="no-referrer"
                  srcDoc={preview}
                />
              ) : htmlPreview ? (
                <div className="task-revision-native">
                  <p>无法预览此网页，可查看源码。</p>
                  <Button onClick={() => setShowSource(true)}>查看源码</Button>
                </div>
              ) : document && editing && canEdit ? (
                <textarea
                  aria-label={`编辑 ${label(active)}`}
                  ref={editor}
                  value={draft}
                  disabled={busy}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      (event.ctrlKey || event.metaKey) &&
                      event.key.toLowerCase() === "s"
                    ) {
                      event.preventDefault();
                      void run(save);
                    }
                  }}
                />
              ) : document && isMarkdown.test(active) ? (
                <SafeMessageMarkdown text={draft} />
              ) : document ? (
                <pre>{draft}</pre>
              ) : active ? (
                <div className="task-revision-native">
                  <DocumentIcon name={active} />
                  {fileError && <p>{fileError}</p>}
                  {fileError && (
                    <Button
                      disabled={busy}
                      onClick={() => setReload((value) => value + 1)}
                    >
                      重新读取
                    </Button>
                  )}
                  <Button
                    icon={<ExportOutlined aria-hidden />}
                    disabled={busy}
                    onClick={openNative}
                  >
                    {nativeLabel}
                  </Button>
                </div>
              ) : (
                <div className="task-revision-native">
                  <p>{files.length ? "选择文件查看" : "暂无文件可查看"}</p>
                  {canEdit && (
                    <Button icon={<PlusOutlined />} disabled={busy} onClick={pick}>
                      添加本机工作副本
                    </Button>
                  )}
                </div>
              )}
            </div>
            <div className="task-revision-status" role="status">
              {snapshotChanged
                ? "本机副本已变化，可返回任务查看已提交的原版本。"
                : document && (dirty
                  ? "有未保存修改"
                  : htmlPreview
                    ? preview === undefined ? "" : "离线预览 · 只读"
                    : document.editable && canEdit ? "已保存" : "只读")}
            </div>
          </article>
          <aside
            className="task-revision-feedback"
            id={contextId}
            hidden={!showContext}
            aria-label={revision ? "本轮修改" : "任务来源"}
          >
            <h2>{revision ? "本轮修改" : "任务来源"}</h2>
            {revision && (
              <div className="task-revision-feedback-note">
                {(revision.reviewer || revision.at || revision.version) && (
                  <div>
                    {revision.reviewer && (
                      <>
                        <span aria-hidden className="task-revision-reviewer">
                          {Array.from(revision.reviewer).slice(0, 2).join("")}
                        </span>
                        <strong>{revision.reviewer}</strong>
                      </>
                    )}
                    {revision.at && (
                      <time dateTime={revision.at}>
                        {new Date(revision.at).toLocaleString()}
                      </time>
                    )}
                    {revision.version && <span>第 {revision.version} 版</span>}
                  </div>
                )}
                {revision.comment ? (
                  <SafeMessageMarkdown text={revision.comment} />
                ) : (
                  <p>本轮未附修改意见。</p>
                )}
              </div>
            )}
            {revision && revision.sources.length > 0 && (
              <div className="task-revision-sources">
                <h3>上一版交付</h3>
                {revision.sources.map((source) => (
                  <button
                    key={source.locator}
                    type="button"
                    title="取回到本机工作区"
                    disabled={busy || !canEdit}
                    onClick={() => restore(source.locator)}
                  >
                    <DocumentIcon name={source.label} />
                    <span>{source.label}</span>
                    <ExportOutlined aria-hidden />
                  </button>
                ))}
              </div>
            )}
            {inputs.length > 0 && (
              <div className="task-revision-sources">
                <h3>相关来源</h3>
                {inputs.map((file, index) => (
                  <button
                    key={`${file.localName}:${index}`}
                    type="button"
                    disabled={busy}
                    onClick={() => open(file.localName)}
                  >
                    <DocumentIcon name={file.filename} />
                    <span>{file.filename}</span>
                    <ExportOutlined aria-hidden />
                  </button>
                ))}
              </div>
            )}
          </aside>
        </div>
      </div>
      <Modal
        open={blocker.state === "blocked"}
        title="文稿有未保存的修改"
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        onCancel={() => {
          if (!busy) blocker.reset?.();
        }}
        footer={[
          <Button key="stay" disabled={busy} onClick={() => blocker.reset?.()}>
            继续修改
          </Button>,
          <Button
            key="discard"
            danger
            disabled={busy}
            onClick={() => blocker.proceed?.()}
          >
            放弃修改
          </Button>,
          <Button
            key="save"
            type="primary"
            loading={busy}
            disabled={!canEdit}
            onClick={() =>
              void run(async () => {
                await save();
                blocker.proceed?.();
              })
            }
          >
            保存并离开
          </Button>,
        ]}
      >
        {message || "离开前可以把文稿保存到任务工作文件夹。"}
      </Modal>
    </div>
  );
}
