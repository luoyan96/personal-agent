import { Alert, Button, Input, Modal } from "antd";
import { useEffect, useRef, useState } from "react";
import type { TaskBinding, TaskExecutionPreview, TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { taskStatusFailure, taskStatusRouteMatches } from "./task-status-read";
import { usePersonalOperation } from "./usePersonalOperation";

type Authorization = TaskExecutionPreview & { requestId: string };

export function TaskWorkbenchExecution({
  target, title, goal, version, pending, disabled, onDispatched,
}: {
  target: TaskTarget;
  title: string;
  goal: string;
  version: number;
  pending?: TaskBinding["pending"];
  disabled: boolean;
  onDispatched: () => Promise<void>;
}) {
  const bridge = window.electronAPI?.localDsh;
  const previewExecution = bridge?.taskExecutionPreview;
  const execute = bridge?.taskExecute;
  const operation = usePersonalOperation(true, `task-execution:${target.kind}:${target.taskId}`);
  const [authorization, setAuthorization] = useState<Authorization>();
  const [draft, setDraft] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [awaitingReceipt, setAwaitingReceipt] = useState(false);
  const flight = useRef<symbol>();
  useEffect(() => {
    setAuthorization(undefined);
    setDraft("");
    setAttempted(false);
    setBusy(false);
    setError("");
    setAwaitingReceipt(false);
    return () => { flight.current = undefined; };
  }, [operation.scope]);
  if (!previewExecution || !execute) return null;

  const openPreview = async () => {
    if (disabled || flight.current) return;
    const { isCurrent } = operation.capture();
    const ticket = Symbol();
    flight.current = ticket;
    setBusy(true);
    setError("");
    try {
      const preview = await previewExecution(target);
      if (isCurrent()) {
        if (preview.version !== version || (pending?.approval &&
            (pending.approval.version !== preview.version || pending.approval.fingerprint !== preview.fingerprint)))
          throw Error("任务或原授权已变化，请先在原工作区核对本轮。");
        setAuthorization({ ...preview, requestId: pending?.requestId ?? crypto.randomUUID() });
        setDraft(pending?.userText ?? (goal || title));
        setAttempted(Boolean(pending));
      }
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法读取工作台连接。"));
    } finally {
      if (flight.current === ticket) flight.current = undefined;
      if (isCurrent()) setBusy(false);
    }
  };

  const start = async () => {
    if (!authorization || disabled || flight.current || !draft.trim()) return;
    const { isCurrent } = operation.capture();
    const current = () => isCurrent() && taskStatusRouteMatches(window.location.hash, target);
    const ticket = Symbol();
    flight.current = ticket;
    setBusy(true);
    setError("");
    try {
      if (!current()) return;
      if (version !== authorization.version) throw Error("任务版本已变化，请重新预览授权。");
      setAttempted(true);
      setAwaitingReceipt(true);
      const receipt = await execute(target, draft.trim(), authorization.requestId, {
        version: authorization.version, fingerprint: authorization.fingerprint,
      });
      if (!current()) return;
      if (receipt?.requestId !== authorization.requestId)
        throw Error("工作台未返回本轮接收回执，请核对原请求。");
      setAuthorization(undefined);
      await onDispatched();
    } catch (failure) {
      if (current()) {
        setError(taskStatusFailure(failure, "工作台未返回接收回执，请核对本轮状态。"));
        await onDispatched().catch(() => {});
      }
    } finally {
      if (flight.current === ticket) flight.current = undefined;
      if (isCurrent()) {
        setAwaitingReceipt(false);
        setBusy(false);
      }
    }
  };

  return <>
    <Button type="primary" loading={busy && !authorization} disabled={disabled} onClick={() => void openPreview()}>
      {pending ? "核对并重试原请求" : "交给 AI"}
    </Button>
    {!authorization && error && <Alert type="warning" message={error} />}
    <Modal open={Boolean(authorization)} title="预览 AI 执行授权" confirmLoading={busy}
      okText={attempted ? "核对并重试原请求" : "确认并开始执行"}
      okButtonProps={{ disabled: disabled || !draft.trim() }}
      cancelText={attempted ? "返回任务核对" : "取消"}
      onCancel={() => { if (!busy) { setAuthorization(undefined); setError(""); } }}
      onOk={() => void start()}>
      <p><strong>{title}</strong>{authorization ? ` · 任务版本 ${authorization.version}` : ""}</p>
      {authorization && <>
        <p>{authorization.goal || goal || title}</p>
        <p>执行设备 · {authorization.device}</p>
        <p>读取已授权输入，使用工作目录写入模式在 <strong>{authorization.directory}</strong> 执行。工具操作在工作台确认。</p>
        {authorization.inputs.length > 0 && <details>
          <summary>查看输入版本（{authorization.inputs.length}）</summary>
          <ul>{authorization.inputs.map(({ title, version }, index) => <li key={index}>{title} · {version}</li>)}</ul>
        </details>}
      </>}
      <Input.TextArea aria-label="本轮执行要求" value={draft} maxLength={16000} rows={4}
        disabled={busy || attempted} onChange={(event) => setDraft(event.target.value)} />
      {awaitingReceipt && <p role="status">请求已发出，正在等待设备回执。</p>}
      {error && <Alert type="warning" message={error} />}
    </Modal>
  </>;
}
