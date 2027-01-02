import { Alert, Button, Checkbox, Input, Modal, Radio, Select, Space } from "antd";
import { useRef, useState } from "react";
import type { LocalDshBridge } from "@/types/localDsh";
import { taskWorkingFileLimit } from "@research-agent-platform/contracts";
import type {
  FreeWorkspaceSelection,
  FreeWorkspaceTransferChoice,
  FreeWorkspaceTransferReceipt,
} from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { researchApi } from "./api";
import { taskStatusFailure } from "./task-status-read";
import { useResearchRead } from "./useResearchRead";
import { usePersonalOperation } from "./usePersonalOperation";

const taskVisibility = "有该任务工作文件权限的成员";
const deviceVisibility = "仅当前账号在此电脑可见";

export function FreeWorkspaceTransfer({ bridge, onOpenTask }: {
  bridge: LocalDshBridge;
  onOpenTask: (receipt: FreeWorkspaceTransferReceipt) => void;
}) {
  const [selection, setSelection] = useState<FreeWorkspaceSelection>();
  const [fileIndexes, setFileIndexes] = useState<number[]>([]);
  const [mode, setMode] = useState<"existing" | "personal">("existing");
  const [task, setTask] = useState("");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [text, setText] = useState("");
  const [sync, setSync] = useState(false);
  const [busy, setBusy] = useState(false);
  const [intent, setIntent] = useState<FreeWorkspaceTransferChoice>();
  const [receipt, setReceipt] = useState<FreeWorkspaceTransferReceipt>();
  const [error, setError] = useState("");
  const flight = useRef(false);
  const op = usePersonalOperation(true, "free-workspace-transfer");
  const tasks = useResearchRead(signal => researchApi("workbench", {
    query: { category: "ongoing", limit: 100, taskHome: "v1" }, signal,
  }), `free-transfer:${op.scope}`, !!selection && mode === "existing" && !receipt, { poll: false });
  const choices = tasks.data?.data.filter(item => item.taskId && !item.summaryOnly && (
    item.source === "personal_task" && item.allowedActions.some(action => ["run", "submit"].includes(action)) ||
    item.source === "research_task" && item.allowedActions.some(action => ["workbench", "submit", "complete"].includes(action))
  )) ?? [];
  const selected = choices.find(item => item.id === task);
  const canSync = !!selection && !fileIndexes.some(index => selection.files[index].size > taskWorkingFileLimit);
  const pickFreeFiles = bridge.taskPickFreeFiles;
  const transferFreeFiles = bridge.taskTransferFreeFiles;
  if (!pickFreeFiles || !transferFreeFiles) return null;

  const pick = async (files: boolean) => {
    if (flight.current) return;
    const { isCurrent } = op.capture();
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await pickFreeFiles(files);
      if (!result || !isCurrent()) return;
      setSelection(result);
      setFileIndexes(result.files.map((_file, index) => index));
      setSync(false);
      if (!files) {
        setIntent(undefined);
        setReceipt(undefined);
        setTask("");
        setTitle("");
        setGoal("");
        setText("");
      }
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法选择工作文件。"));
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const confirm = async () => {
    if (!selection || flight.current || receipt) return;
    const visible = { fileIndexes, sync: sync && canSync, text };
    const choice: FreeWorkspaceTransferChoice | undefined = intent ?? (mode === "personal" ? {
      kind: "personal", title: title.trim(), goal: goal.trim() || title.trim(), ...visible,
    } : selected?.taskId ? {
      kind: "existing", target: { taskId: selected.taskId, kind: selected.source === "research_task" ? "research" : "personal" },
      version: selected.version, ...visible,
    } : undefined);
    if (!choice || !(choice.fileIndexes.length || choice.text.trim()) || choice.kind === "personal" && !choice.title) return;
    const { isCurrent } = op.capture();
    flight.current = true;
    setBusy(true);
    setIntent(choice);
    setError("");
    try {
      const done = await transferFreeFiles(selection.token, choice);
      if (isCurrent()) setReceipt(done);
    } catch (failure) {
      if (isCurrent()) setError(taskStatusFailure(failure, "暂时无法确认复制，请检查连接后重试。"));
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const locked = busy || !!intent;
  const close = () => {
    if (flight.current) return;
    setSelection(undefined);
    setError("");
  };
  return <>
    <Button loading={busy && !selection} onClick={() => void pick(false)}>转入任务</Button>
    {!selection && error && <Alert type="warning" message="暂时无法转入任务" description={<>{error}<br />未启动任务执行。</>} />}
    <Modal title={receipt ? "已复制到任务" : "确认复制到任务"} open={!!selection} confirmLoading={busy}
      okText={receipt ? "打开任务文件" : intent ? "重试原复制" : "确认复制"}
      cancelText={receipt ? "关闭" : "取消"}
      okButtonProps={{ disabled: !receipt && !intent && (!(fileIndexes.length || text.trim()) || (mode === "personal" ? !title.trim() : !selected)) }}
      onCancel={close} onOk={() => receipt ? onOpenTask(receipt) : void confirm()}>
      {receipt ? <>
        <p role="status">已复制 {receipt.copies.length} 项。可见范围 · {receipt.visibility === "task" ? taskVisibility : deviceVisibility}</p>
        <ul>{receipt.copies.map(copy => <li key={copy.name}>
          {copy.sourceName} · {copy.origin === "excerpt" ? "粘贴的工作摘录" : "独立工作台所选文件"}
        </li>)}</ul>
        <p>打开后可编辑工作副本。需要助理处理时，在任务里发起执行。</p>
      </> : <Space direction="vertical" size="middle" style={{ width: "100%" }}>
        <Radio.Group value={mode} disabled={locked} onChange={event => { setMode(event.target.value); setSync(false); }}
          options={[{ label: "已有任务", value: "existing" }, { label: "新建个人任务", value: "personal" }]} />
        {mode === "existing" ? <>
          <Select aria-label="目标任务" value={task || undefined} disabled={locked} showSearch style={{ width: "100%" }}
            optionFilterProp="label" placeholder="选择已有工作台任务" options={choices.map(item => ({ value: item.id, label: item.title }))}
            onChange={value => { setTask(value); setSync(false); }} />
          {selected?.goal && <p>{selected.goal}</p>}
          {tasks.error && <Alert type="warning" message={tasks.error} action={<Button onClick={tasks.refresh}>重试读取任务</Button>} />}
        </> : <>
          <Input aria-label="新任务标题" placeholder="新任务标题" maxLength={200} value={title} disabled={locked}
            onChange={event => setTitle(event.target.value)} />
          <Input.TextArea aria-label="新任务目标" placeholder="任务目标（可选）" maxLength={8000} value={goal} disabled={locked}
            onChange={event => setGoal(event.target.value)} />
        </>}
        <div>
          <Button disabled={locked} onClick={() => void pick(true)}>选择文件</Button>
          {!!selection?.files.length && <>
            <p>来源 · 独立工作台所选文件 · 已选 {fileIndexes.length} 项</p>
            <Checkbox.Group aria-label="要复制的文件" value={fileIndexes} disabled={locked}
              onChange={values => setFileIndexes(values.filter((value): value is number => typeof value === "number"))}>
              <Space direction="vertical">
                {selection.files.map((file, index) => <Checkbox key={index} value={index}>
                  {file.filename} · 版本 {file.version.slice(0, 12)} · {file.size} 字节
                </Checkbox>)}
              </Space>
            </Checkbox.Group>
          </>}
        </div>
        <Input.TextArea aria-label="要转入任务的文字" placeholder="粘贴要转入的工作摘录（可选）" maxLength={8000}
          value={text} disabled={locked} onChange={event => setText(event.target.value)} />
        <div>
          <p>可见范围 · {sync && canSync ? taskVisibility : deviceVisibility}</p>
          <Checkbox checked={sync && canSync} disabled={locked || !canSync} onChange={event => setSync(event.target.checked)}>
            允许向有任务文件权限的成员同步
          </Checkbox>
          {!canSync && <p>同步单份文件最大 10 MiB。</p>}
        </div>
        <p>勾选的文件和粘贴的摘录会成为独立工作副本。原会话留在独立工作台。</p>
        {error && <Alert type="warning" message="复制未确认" description={<>{error}<br />未启动任务执行。{intent?.sync && "同步结果尚未全部确认。"}</>} />}
      </Space>}
    </Modal>
  </>;
}
