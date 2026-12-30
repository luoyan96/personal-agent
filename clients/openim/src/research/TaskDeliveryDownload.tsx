import { Button, Modal } from "antd";
import { DownloadOutlined, FileOutlined, FileWordOutlined, FileExcelOutlined, FilePdfOutlined, FilePptOutlined } from "@ant-design/icons";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { researchApi } from "./api";
import { readResearchFileBytes } from "./research-library-api";
import { saveTaskArtifact } from "./task-artifact-download";
import { usePersonalOperation } from "./usePersonalOperation";
import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { useResearchRead } from "./useResearchRead";
import { workbenchTaskPath } from "./workbench-links";
import { taskFileContents, taskFilePreviewLimit } from "./task-file-preview";
export function TaskDeliveryDownload({
  target,
  locator,
  label,
  appearance = "file",
}: {
  target: TaskTarget;
  locator: string;
  label: string;
  appearance?: "file" | "link" | "attachment" | "receipt" | "version";
}) {
  const match =
    /^research-library:([A-Za-z0-9_-]+):v([1-9][0-9]*):([a-f0-9]{64})$/.exec(locator);
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState(""),
    [downloadRequested, setDownloadRequested] = useState(false);
  const [preview, setPreview] = useState<{ locator: string; text?: string; image?: string }>();
  const operation = usePersonalOperation(true, locator);
  useEffect(() => {
    setPreview(undefined);
    setFailure("");
    setBusy(false);
  }, [operation.scope]);
  useEffect(() => () => { if (preview?.image) URL.revokeObjectURL(preview.image); }, [preview]);
  const location = useLocation(),
    navigate = useNavigate();
  const native = window.electronAPI?.localDsh?.taskDownloadDelivery;
  const params = new URLSearchParams(location.search);
  const nativeAllowed =
    ["/workbench", "/dsh"].includes(location.pathname) &&
    params.get("task") === target.taskId &&
    (params.get("taskKind") || "personal") === target.kind;
  const metadata = useResearchRead(
    (signal) => researchApi("researchFile", { params: { id: match![1] }, signal }),
    `review-file:${locator}`,
    Boolean(match && appearance === "attachment"),
    { poll: false },
  );
  if (!match)
    return (
      <p className="text-xs">
        {label}：{locator}
      </p>
    );
  const showPreview = async () => {
    if (busy) return;
    const { isCurrent } = operation.capture();
    const params = { id: target.taskId };
    const checkDelivery = async () => {
      const allowed = target.kind === "research"
        ? (await researchApi("task", { params })).data
        : (await researchApi("personalWorkTask", { params })).data;
      const present = "deliverables" in allowed
        ? allowed.deliverables?.some(delivery => delivery.sources.some(source => source.locator === locator))
        : "result" in allowed && !allowed.summaryOnly && allowed.result?.sources.some(source => source.locator === locator);
      if (!present) throw Error("当前任务无法读取这份交付版本。");
    };
    setBusy(true);
    setFailure("");
    try {
      await checkDelivery();
      if (!isCurrent()) return;
      const result = await researchApi("researchFile", { params: { id: match[1] } });
      if (!isCurrent()) return;
      const version = result.data.versions.find(
        item => item.version === Number(match[2]) && item.sha256 === match[3],
      );
      if (!version || version.byteLength > taskFilePreviewLimit(version.filename))
        throw Error("此版本暂不可预览，请下载原件。");
      const blob = await readResearchFileBytes(match[1], version);
      if (!isCurrent()) return;
      const bytes = await blob.arrayBuffer();
      const contents = taskFileContents(version.filename, new Uint8Array(bytes));
      await checkDelivery();
      if (!isCurrent()) return;
      setPreview(contents.kind === "text" ? { locator, text: contents.text } : {
        locator, image: URL.createObjectURL(new Blob([bytes], { type: contents.mediaType })),
      });
    } catch (error) {
      if (isCurrent()) setFailure(error instanceof Error ? error.message : "预览失败，请下载原件。");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const previewButton = appearance !== "receipt" && taskFilePreviewLimit(label) > 0 &&
    <Button size="small" disabled={busy} aria-label={`预览 ${label}`} onClick={() => void showPreview()}>预览</Button>;
  const previewDialog = preview?.locator === locator && <Modal
    open title={preview.locator === locator ? label : undefined} footer={null} onCancel={() => setPreview(undefined)}>
    {preview.image ? <img src={preview.image} alt={label} style={{ maxWidth: "100%" }} />
      : <pre className="task-work-preview">{preview.text}</pre>}
  </Modal>;
  const download = async () => {
    if (busy) return;
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    setBusy(true);
    setFailure("");
    setDownloadRequested(false);
    try {
      if (native && appearance !== "receipt") {
        if (!nativeAllowed) {
          navigate(workbenchTaskPath(target.taskId, target.kind));
          return;
        }
        const saved = await native(target, locator);
        if (saved && isCurrent() && appearance === "version") setDownloadRequested(true);
        return;
      }
      const result = await researchApi("researchFile", { params: { id: match[1] } });
      if (!isCurrent()) return;
      const version = result.data.versions.find(
        (item) => item.version === Number(match[2]) && item.sha256 === match[3],
      );
      if (!version) throw Error("这份交付版本暂不可读取，请联系提交人。");
      // Keep the renderer's bounded download path for receipts and browser-only clients.
      // The desktop bridge streams task originals to disk instead.
      if (version.byteLength > (appearance === "receipt" || appearance === "version" ? 32 : 10) * 1048576) {
        if (appearance === "version") throw Error(`此文件较大，请在桌面客户端的版本验收页下载 v${version.version} 原件。`);
        if (appearance === "receipt" && native) {
          // The native task action can save only a file from the current result.
          const current = await researchApi("personalWorkTask", { params: { id: target.taskId } });
          if (!isCurrent()) return;
          if (current.data.result?.sources.some((source) => source.locator === locator)) {
            navigate(workbenchTaskPath(target.taskId, target.kind));
            return;
          }
          throw Error(`这份历史交付较大，请在资料页选择 v${version.version} 下载。`);
        }
        throw Error("请在桌面客户端中下载这份大文件。");
      }
      const bytes = await readResearchFileBytes(match[1], version);
      if (isCurrent()) {
        saveTaskArtifact(bytes, version.filename);
        if (appearance === "receipt" || appearance === "version") setDownloadRequested(true);
      }
    } catch (error) {
      if (isCurrent())
        setFailure(error instanceof Error ? error.message : "下载未完成，请重试。");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  if (appearance === "receipt") {
    return (
      <div className="chat-project-delivery-file">
        <Button type="primary" icon={<DownloadOutlined aria-hidden />} title={label}
          loading={busy} onClick={() => void download()}>
          {`下载 ${label}`}
        </Button>
        {downloadRequested && <p className="chat-project-delivery-error" role="status">已发起下载，请查看下载目录或保存窗口。</p>}
        {failure && <p className="chat-project-delivery-error" role="alert">{failure}</p>}
      </div>
    );
  }
  if (appearance === "version") return (
    <div className="task-delivery-file">
      <FileOutlined /> <strong>{label}</strong>
      {previewButton}
      <Button size="small" icon={<DownloadOutlined />} loading={busy} onClick={() => void download()}>下载此版</Button>
      {previewDialog}
      {downloadRequested && <p role="status">{native && nativeAllowed ? "已保存此版原件。" : "已发起下载，请查看下载目录或保存窗口。"}</p>}
      {failure && <p role="alert">{failure}</p>}
    </div>
  );
  if (appearance === "attachment") {
    const version = metadata.data?.data.versions.find(
      (version) => version.version === Number(match[2]) && version.sha256 === match[3],
    );
    const size = version?.byteLength;
    const Icon = /\.docx?$/i.test(label) ? FileWordOutlined : /\.xlsx?$/i.test(label) ? FileExcelOutlined :
      /\.pptx?$/i.test(label) ? FilePptOutlined : /\.pdf$/i.test(label) ? FilePdfOutlined : FileOutlined;
    return (
      <div className="blue-task-attachment">
        <span className="blue-task-attachment-icon"><Icon aria-hidden /></span>
        <span className="blue-task-attachment-copy">
          <strong>{label}</strong>
          {size !== undefined && <small>{size < 1024 ? `${size} B` : size < 1048576 ?
            `${Math.round(size / 1024)} KB` : `${(size / 1048576).toFixed(1)} MB`}</small>}
        </span>
        {previewButton}
        <Button type="text" icon={<DownloadOutlined />} aria-label={`下载 ${label}`}
          loading={busy} onClick={() => void download()} />
        {previewDialog}
        {failure && <p className="task-review-error" role="alert">{failure}</p>}
      </div>
    );
  }
  if (appearance === "link")
    return (
      <>
        {previewButton}
        {previewDialog}
        <Button
          type="link"
          className="task-review-download"
          title={native && !nativeAllowed ? "打开任务下载" : "下载交付文件"}
          loading={busy}
          onClick={() => void download()}
        >
          {label}
        </Button>
        {failure && <p className="task-review-error" role="alert">{failure}</p>}
      </>
    );
  return (
    <div className="task-delivery-file">
      <FileOutlined />
      <strong>{label}</strong>
      {previewButton}
      {previewDialog}
      <Button
        icon={<DownloadOutlined />}
        loading={busy}
        onClick={() => void download()}
      >
        {native && !nativeAllowed ? "打开任务下载" : "下载文件"}
      </Button>
      {failure && <p role="alert">{failure}</p>}
    </div>
  );
}
