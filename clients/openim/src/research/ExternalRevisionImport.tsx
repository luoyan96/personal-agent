import { Alert, Button, Modal, Radio, Space } from "antd";
import { useRef, useState } from "react";
import type { LocalDshBridge } from "@/types/localDsh";
import type { ExternalRevisionPreview, TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { taskStatusFailure } from "./task-status-read";
import { usePersonalOperation } from "./usePersonalOperation";

const origins = {
  working: "任务工作文件", source: "任务原件", revision: "取回的上一版", delivery: "交付快照", shared: "同步的工作版本",
};
const matches = {
  bytes: "文件内容完全一致", content: "提取的正文一致", partial: "仅已读取的正文一致",
  similar: "提取的正文相近", name: "文件名相关", manual: "供手动选择",
};

export function ExternalRevisionImport({ bridge, target, disabled, beforePick, onSaved }: {
  bridge: LocalDshBridge;
  target: TaskTarget;
  disabled: boolean;
  beforePick: () => Promise<void>;
  onSaved: (name: string) => Promise<void>;
}) {
  const [preview, setPreview] = useState<ExternalRevisionPreview>();
  const [selected, setSelected] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flight = useRef(false);
  const op = usePersonalOperation(true, `external-revision:${target.kind}:${target.taskId}`);
  const prepare = bridge.taskPreviewExternalRevision;
  const accept = bridge.taskAcceptExternalRevision;
  const candidate = preview?.candidates.find(file => file.name === selected);
  if (!prepare || !accept) return null;
  const pick = async () => {
    if (disabled || flight.current) return;
    const { isCurrent } = op.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      await beforePick();
      if (!isCurrent()) return;
      const result = await prepare(target);
      if (!result || !isCurrent()) return;
      setPreview(result);
      setSelected(result.suggested);
      setConfirmed(false);
      setSaved(false);
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法核对外部稿。"));
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const confirm = async () => {
    if (!preview || selected === undefined || disabled || flight.current || saved) return;
    const { isCurrent } = op.capture();
    flight.current = true;
    setBusy(true);
    setConfirmed(true);
    setError("");
    try {
      const name = await accept(target, preview.token, selected || null);
      if (!isCurrent()) return;
      setSaved(true);
      await onSaved(name);
      if (isCurrent()) setPreview(undefined);
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法另存外部稿。"));
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const close = () => {
    if (flight.current) return;
    setPreview(undefined);
    setError("");
  };
  return <>
    <Button size="small" disabled={disabled} loading={busy && !preview} onClick={() => void pick()}>接回外部稿</Button>
    {!preview && error && <Alert type="warning" message={error} />}
    <Modal title={saved ? "已在本机另存工作稿" : "接回外部稿"} open={!!preview} onCancel={close}
      okText={saved ? "完成" : confirmed ? "重试另存" : "另存新稿"} cancelText="取消"
      confirmLoading={busy} okButtonProps={{ disabled: !saved && (selected === undefined || disabled) }}
      onOk={() => saved ? close() : void confirm()}>
      <p>外部稿 · {preview?.filename}</p>
      {!saved && <>
        <p>{preview?.suggested ? "已找到最接近的任务文件，请核对所选基线。" :
          preview?.candidates.length ? "请选择这次修改依据的原稿，或作为新稿接回。" : "本机没有可供比对的同类任务文件。"}</p>
        {preview?.comparisonLimited && <p>只比对了部分本机文件，请核对原稿版本。</p>}
        <Radio.Group aria-label="外部稿基线" value={selected} disabled={busy || confirmed}
          onChange={event => setSelected(event.target.value)}>
          <Space direction="vertical">
            {preview?.candidates.map(candidate => <Radio key={candidate.name} value={candidate.name}>
              {candidate.filename} · {origins[candidate.origin]} · 版本 {candidate.sha256.slice(0, 12)} · {matches[candidate.match]}
            </Radio>)}
            <Radio value="">作为新稿接回</Radio>
          </Space>
        </Radio.Group>
        {candidate && <section className="task-revision-difference" aria-label="所选基线与外部稿的差异">
          {candidate.difference ? <>
            <p>{candidate.difference.partial ? "以下显示首处文字差异附近的片段。" : "提取的文字差异"}</p>
            <dl>
              <dt>基线原稿</dt><dd>{candidate.difference.before || "此处无文字"}</dd>
              <dt>接回的外部稿</dt><dd>{candidate.difference.after || "此处无文字"}</dd>
            </dl>
          </> : <p>{candidate.match === "manual" || candidate.match === "name" ? "暂无可显示的正文差异，请核对文件来源和版本。" : matches[candidate.match]}</p>}
        </section>}
        <p>外部稿将另存为本机工作副本。同步和提交在任务文件中单独操作。</p>
      </>}
      {error && <Alert type="warning" message={saved ? "工作副本已保存，请刷新任务文件。" : error} />}
    </Modal>
  </>;
}
