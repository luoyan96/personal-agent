import { CalendarOutlined, CheckOutlined, DeleteOutlined, EditOutlined, FileTextOutlined, LockOutlined, RedoOutlined, StarOutlined } from "@ant-design/icons";
import { Alert, Button, Collapse, Input, InputNumber, Modal, Popconfirm, Select, Spin } from "antd";
import { useRef, useState } from "react";
import type { PersonalPriority, PersonalTodoPlanItem, PersonalWorkTask, TaskClassificationMode, TaskProgressEntry } from "@research-agent-platform/contracts";
import { Link } from "react-router-dom";
import { researchApi } from "./api";
import { quadrants, type PriorityPatch, type PriorityQuadrant } from "./PersonalPriorityMatrix";
import { ProgressReferenceEditor, ProgressReferenceLink, TaskProgressTimeline, type ProgressDraft, type ProgressReference } from "./TaskProgressTimeline";
import { usePersonalOperation } from "./usePersonalOperation";
import { useWorkspaceConversation } from "./workspace-api";
import { useResearchRead } from "./useResearchRead";
import { TaskExecutionRecords } from "./TaskExecutionRecords";
import { TaskExecutionStatus } from "./TaskExecutionStatus";
import { TaskWorkbenchExecution } from "./TaskWorkbenchExecution";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
import { PersonalTaskExpansion, type TaskExpansionOptions } from "./PersonalTaskExpansion";
import { workbenchTaskPath } from "./workbench-links";
import { startFirstPersonalExecution } from "./CreatePersonalWorkspace";
import { PersonalTodoDetails } from "./PersonalTodoDetails";
import { DeliveryDetails } from "./DeliverySummary";
import { PersonalTaskDelivery } from "./PersonalTaskDelivery";
import { OutcomeFollowUpSource } from "./OutcomeContinuation";
import "./personal-task-record.scss";

type RecordDetails = {
  version: number; title: string; dueDate: string; timeExpression: string; notes: string; planItems: PersonalTodoPlanItem[]; references: ProgressReference[];
};

export function PersonalTaskRecord({ taskId, task, loading, error, progressAvailable, priority, priorityAvailable, classificationMode, planningAvailable, expansionOptions, startingFirstExecution, onPriorityChanged, onRefresh, onClose, inline = false }: {
  taskId: string;
  task?: PersonalWorkTask;
  loading: boolean;
  error: string;
  progressAvailable: boolean;
  priority?: PersonalPriority;
  priorityAvailable: boolean;
  classificationMode?: TaskClassificationMode;
  planningAvailable?: boolean;
  startingFirstExecution?: boolean;
  expansionOptions?: TaskExpansionOptions;
  onPriorityChanged: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  inline?: boolean;
}) {
  const operation = usePersonalOperation(true, `personal-record:${taskId}`);
  const openConversation = useWorkspaceConversation();
  const [edit, setEdit] = useState<RecordDetails>();
  const [planText, setPlanText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [expanding, setExpanding] = useState(false);
  const inFlight = useRef(false);
  const source = useResearchRead(
    (signal) => researchApi("chatMessageDetails", {
      params: { id: task!.sourceConversationId!, messageId: task!.sourceMessageId! }, signal,
    }),
    `personal-record-source:${task?.sourceConversationId}:${task?.sourceMessageId}`,
    Boolean(task?.sourceConversationId && task.sourceMessageId && !task.summaryOnly),
    { poll: false },
  );
  const canEdit = task?.allowedActions.includes("edit") === true;
  const complete = task?.allowedActions.includes("complete");
  const reopen = task?.allowedActions.includes("reopen");
  const canCancel = task?.allowedActions.includes("cancel");
  const note = task?.notes ?? (task?.goal !== task?.title ? task?.goal ?? "" : "");
  const quadrant = quadrants.find((item) => item.key === priority?.quadrant);
  const target = {kind: "personal" as const, taskId};
  const initialExecution=useResearchRead(signal=>researchApi("workExecution",{params:{id:taskId,kind:"personal"},signal}),
    `personal-first-execution:${taskId}`,Boolean(task?.firstExecution&&task.firstExecution.taskVersion===task.version));
  const recoverFirst=Boolean(task?.firstExecution&&task.firstExecution.taskVersion===task.version&&initialExecution.data&&
    (!initialExecution.data.data.execution||initialExecution.data.data.execution.requestId===task.firstExecution.requestId&&
      ["claimed","uncertain"].includes(initialExecution.data.data.execution.phase)));
  const write = async (action: () => Promise<unknown>, done?: () => void, refresh = onRefresh) => {
    const { isCurrent } = operation.capture();
    if (inFlight.current || !isCurrent()) throw new Error("请等待当前操作完成。");
    inFlight.current = true; setBusy(true); setFailure("");
    try {
      await action();
      if (isCurrent()) {
        await refresh();
        if (isCurrent()) done?.();
      }
    } catch (err) {
      if (isCurrent()) {
        setFailure(err instanceof Error ? err.message : "操作未完成，请重试。");
        await refresh();
      }
      throw err;
    } finally {
      inFlight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  const perform = (action: () => Promise<unknown>, done?: () => void, refresh?: () => Promise<void>) =>
    void write(action, done, refresh).catch(() => {});
  const startEdit = () => {
    if (!task || !canEdit) return;
    setEdit({ version: task.version, title: task.title, dueDate: task.dueDate ?? "", timeExpression: task.timeWindow?.text ?? "", notes: note,
      planItems: task.planItems ?? [], references: task.references ?? [] });
  };
  const updateEdit = (patch: Partial<RecordDetails>) => setEdit((value) => value ? { ...value, ...patch } : value);
  const saveEdit = () => {
    if (!edit?.title.trim() || !task || !canEdit) return;
    perform(() => researchApi("updatePersonalTodo", {
      params: { id: taskId },
      body: { expectedVersion: edit.version, title: edit.title.trim(), notes: edit.notes.trim(), dueDate: edit.dueDate || null,
        ...(progressAvailable ? { planItems: edit.planItems, references: edit.references } : {}),
        ...(planningAvailable && edit.timeExpression.trim() !== (task.timeWindow?.text ?? "") ? {timeExpression: edit.timeExpression.trim() || null} : {}) },
    }), () => { setEdit(undefined); setPlanText(""); });
  };
  const updatePriority = (patch: PriorityPatch) => {
    if (!priority) return;
    perform(() => researchApi("updatePersonalPriority", {
      body: { cardId: priority.cardId, expectedVersion: priority.version, ...patch },
    }), undefined, onPriorityChanged);
  };
  const recordProgress = (input: ProgressDraft) => write(() => researchApi("createPersonalTodoProgress", { params: { id: taskId }, body: input }));
  const editProgress = (entry: TaskProgressEntry, input: ProgressDraft) => write(() => researchApi("updatePersonalTodoProgress", {
    params: { id: taskId, entryId: entry.id }, body: { ...input, expectedVersion: entry.version },
  }));
  const deleteProgress = (entry: TaskProgressEntry) => write(() => researchApi("deletePersonalTodoProgress", {
    params: { id: taskId, entryId: entry.id }, body: { expectedVersion: entry.version },
  }));
  const changeStatus = (route: "completePersonalTodo" | "reopenPersonalTodo" | "cancelPersonalWorkTask") => {
    if (!task) return;
    perform(() => researchApi(route, { params: { id: taskId }, body: { expectedVersion: task.version } }),
      route === "cancelPersonalWorkTask" ? onClose : undefined);
  };
  const planItems = task?.planItems ?? [];
  const references = task?.references ?? [];
  const details = edit ? <div className="personal-record-editor">
    <label>标题<Input aria-label="标题" value={edit.title} maxLength={200} disabled={busy} onChange={(e) => updateEdit({ title: e.target.value })} /></label>
    <label>截止日期<Input aria-label="截止日期" type="date" value={edit.dueDate} disabled={busy} onChange={(e) => updateEdit({ dueDate: e.target.value })} /></label>
    {planningAvailable && <label>时间范围<Input value={edit.timeExpression} placeholder="例如：下周、下个月或有空时" maxLength={120}
      disabled={busy} onChange={event => updateEdit({timeExpression: event.target.value})} /></label>}
    <label>说明<Input.TextArea aria-label="说明" rows={2} value={edit.notes} maxLength={8000} disabled={busy} onChange={(e) => updateEdit({ notes: e.target.value })} /></label>
    {progressAvailable && <>
      <h4>计划与节点</h4>
      {edit.planItems.map((item) => <div className="personal-plan-row" key={item.id}>
        <input type="checkbox" aria-label={`完成计划：${item.text}`} checked={item.completed} disabled={busy}
          onChange={(e) => updateEdit({ planItems: edit.planItems.map((p) => p.id === item.id ? { ...p, completed: e.target.checked } : p) })} />
        <Input aria-label="计划内容" value={item.text} maxLength={8000} disabled={busy}
          onChange={(e) => updateEdit({ planItems: edit.planItems.map((p) => p.id === item.id ? { ...p, text: e.target.value } : p) })} />
        <Input type="date" aria-label={`计划节点日期：${item.text}`} value={item.dueDate ?? ""} disabled={busy}
          onChange={(e) => updateEdit({ planItems: edit.planItems.map((p) => p.id === item.id ? { ...p, dueDate: e.target.value || null } : p) })} />
        <Button icon={<DeleteOutlined />} type="text" aria-label={`删除计划：${item.text}`} disabled={busy}
          onClick={() => updateEdit({ planItems: edit.planItems.filter((p) => p.id !== item.id) })} />
      </div>)}
      <div className="personal-plan-add">
        <Input aria-label="添加计划" placeholder="增加一项计划" maxLength={8000} value={planText} disabled={busy} onChange={(e) => setPlanText(e.target.value)} />
        <Button disabled={busy || !planText.trim() || edit.planItems.length >= 100} onClick={() => {
          updateEdit({ planItems: [...edit.planItems, { id: crypto.randomUUID(), text: planText.trim(), completed: false, dueDate: null }] });
          setPlanText("");
        }}>添加计划</Button>
      </div>
      <h4>参考资料</h4>
      <ProgressReferenceEditor references={edit.references} onChange={(references) => updateEdit({ references })} disabled={busy} />
    </>}
    {edit.version !== task?.version && <Alert type="warning" message="任务已更新，请取消编辑并查看最新内容后再保存。" />}
    <div className="personal-record-edit-actions">
      <Button disabled={busy} onClick={() => { setEdit(undefined); setPlanText(""); }}>取消编辑</Button>
      <Button type="primary" loading={busy} disabled={!edit.title.trim() || edit.planItems.some((item) => !item.text.trim()) || edit.version !== task?.version} onClick={saveEdit}>保存</Button>
    </div>
  </div> : <div className="personal-record-details">
    {note && <p className="personal-record-note">{note}</p>}
    <div>截止日期　{task?.dueDate || "未设置"}</div>
    {task?.timeWindow && <div>时间范围　{task.timeWindow.text}{task.timeWindow.range &&
      `（${task.timeWindow.range.start} 至 ${task.timeWindow.range.end}）`}</div>}
    {progressAvailable && <>
      <h4>计划与节点</h4>
      {planItems.length === 0 && <p>暂无计划</p>}
      {planItems.map((item) => <div className="personal-plan-read" key={item.id}>
        <input type="checkbox" aria-label={`完成计划：${item.text}`} checked={item.completed} disabled={busy || !canEdit}
          onChange={(e) => {
            if (!task) return;
            perform(() => researchApi("updatePersonalTodo", { params: { id: taskId }, body: {
              expectedVersion: task.version, title: task.title, dueDate: task.dueDate ?? null, notes: note,
              planItems: planItems.map((p) => p.id === item.id ? { ...p, completed: e.target.checked } : p),
            } }));
          }} />
        <span>{item.text}</span>{item.dueDate && <time>{item.dueDate}</time>}
      </div>)}
      <h4>参考资料</h4>
      {references.length === 0 ? <p>暂无参考资料</p> : references.map((reference, i) => <div key={i}><ProgressReferenceLink reference={reference} /></div>)}
    </>}
    {(canEdit || canCancel) && <div className="personal-record-detail-actions">
      {canEdit && <Button icon={<EditOutlined />} onClick={startEdit} disabled={busy}>编辑记录</Button>}
      {canCancel && <Popconfirm title="取消这项个人待办？" okText="确认取消" cancelText="返回" onConfirm={() => changeStatus("cancelPersonalWorkTask")}>
        <Button type="text" danger disabled={busy}>取消待办</Button>
      </Popconfirm>}
    </div>}
    {priorityAvailable && priority && <div className="personal-record-priority-details">
      <label>预估用时（分钟）<InputNumber key={priority.version} min={1} max={600000} precision={0} disabled={busy}
        defaultValue={priority.estimatedMinutes ?? undefined} onBlur={(e) => {
          const value = e.target.value ? Number(e.target.value) : null;
          if (value !== priority.estimatedMinutes && (value === null || Number.isInteger(value) && value >= 1 && value <= 600000)) updatePriority({ estimatedMinutes: value });
        }} /></label>
      <label>个人记录进度（%）<InputNumber key={`progress:${priority.version}`} min={0} max={100} precision={0} disabled={busy}
        defaultValue={priority.progressPercent ?? undefined} onBlur={(e) => {
          const value = e.target.value ? Number(e.target.value) : null;
          if (value !== priority.progressPercent && (value === null || Number.isInteger(value) && value >= 0 && value <= 100)) updatePriority({ progressPercent: value });
        }} /></label>
      <p><StarOutlined /> {priority.origin === "manual" ? "由你手动安排" : classificationMode === "off" ? "AI 分类已关闭" : priority.reason || "助理尚未提供分类依据"}</p>
    </div>}
  </div>;
  const privacy = <span className="personal-record-privacy"><LockOutlined /> 仅自己可见</span>;
  const actions = <>
    {complete && <Button type="primary" icon={<CheckOutlined />} disabled={!!edit} loading={busy} onClick={() => changeStatus("completePersonalTodo")}>标记完成</Button>}
    {reopen && <Button type="primary" icon={<RedoOutlined />} loading={busy} onClick={() => changeStatus("reopenPersonalTodo")}>重新打开</Button>}
  </>;
  const simpleInline = inline && task && !task.personalWorkspace && !task.expandedTeamTaskId && !task.result && task.status !== "cancelled";
  const taskInformation = task && <div className="personal-record-meta">
      <span className="personal-record-deadline"><CalendarOutlined /> {task.dueDate ? <time dateTime={task.dueDate}>{task.dueDate}</time> : task.timeWindow?.text ?? "未设置期限"}</span>
      <Select<PriorityQuadrant | "auto"> aria-label="优先级" bordered={false} className="personal-record-quadrant"
        data-tone={quadrant?.tone} disabled={!priorityAvailable || !priority || busy}
        value={priority?.quadrant ?? "auto"}
        options={[{ value: "auto", label: classificationMode && classificationMode !== "automatic" ? "清除手动分类" : "由 AI 自动分类" }, ...quadrants.map(({ key, title }) => ({ value: key, label: title }))]}
        onChange={(value) => updatePriority({ quadrant: value === "auto" ? null : value })} />
      {priority?.suggestedQuadrant && <Button size="small" disabled={busy} onClick={() => updatePriority({quadrant:priority.suggestedQuadrant})}>
        采用建议 · {quadrants.find(({key}) => key === priority.suggestedQuadrant)?.title}
      </Button>}
      {!simpleInline && <span className="personal-record-status" data-completed={task.status === "completed"}>{task.expandedTeamTaskId ? "已扩展为团队任务" : task.status === "completed" ? "已完成" : task.status === "cancelled" ? "已取消" : "进行中"}</span>}
  </div>;
  const expandTask = task && expansionOptions && canEdit && (!task.personalWorkspace || expansionOptions.labId) &&
    <Button onClick={() => {setFailure(""); setExpanding(true);}} disabled={busy || !!edit}>{task.personalWorkspace ? "扩展为团队任务" : "扩展任务"}</Button>;
  const planningDetails = task && <>
    {progressAvailable && <DeliveryDetails label="进展记录"><TaskProgressTimeline entries={task.progressEntries ?? []} busy={busy || !!edit}
      onCreate={canEdit ? recordProgress : undefined} onUpdate={canEdit ? editProgress : undefined} onDelete={canEdit ? deleteProgress : undefined} /></DeliveryDetails>}
    <Collapse expandIconPosition="end" items={[{ key: "details", label: <span className="personal-record-details-label"><FileTextOutlined /> 计划、期限与参考资料</span>, children: details }]} />
  </>;
  const executionRecords = task && <TaskExecutionRecords taskId={taskId} scope="personal" label="查看任务链" showChain
    refreshKey={`${task.version}:${task.progressEntries?.map(entry => `${entry.id}:${entry.version}`).join("|") ?? ""}`} />;
  const content = <>
    {error && <Alert type="error" message="暂时无法读取任务" description={error} action={<Button size="small" onClick={() => void onRefresh()}>重试</Button>} />}
    {failure && <Alert type="error" showIcon message={failure} />}
    {!task && !error && <Spin spinning={loading || !task} />}
    {task && <div className="personal-record-body">
      <header className={simpleInline ? "personal-record-simple-title" : undefined}>
        {simpleInline && <button className="personal-task-check" type="button" data-completed={task.status === "completed"}
          disabled={busy || !!edit || !(complete || reopen)}
          aria-label={`${reopen ? "重新打开" : "完成"}：${task.title}`}
          onClick={() => changeStatus(reopen ? "reopenPersonalTodo" : "completePersonalTodo")}>
          {task.status === "completed" && <CheckOutlined aria-hidden />}
        </button>}
        <h2>{task.title}</h2>
        {!simpleInline && taskInformation}
      </header>
      {task.expandedTeamTaskId && <Link to={workbenchTaskPath(task.expandedTeamTaskId, "research")}>打开团队任务</Link>}
      {task.result && !task.summaryOnly && <PersonalTaskDelivery taskId={taskId} result={task.result} title="交付成果" />}
      {!task.summaryOnly && <OutcomeFollowUpSource taskId={taskId} known={task.outcomeFollowUp} />}
      {!task.summaryOnly && task.sourceConversationId && task.sourceMessageId && <section className="personal-record-source">
        <strong><StarOutlined /> 来源 · 个人助理</strong>
        <Button size="small" disabled={busy} onClick={() => perform(() => openConversation(task.sourceConversationId!, operation.capture().isCurrent, "personal"))}>返回个人助理</Button>
        {source.data?.data.withdrawn || source.error ? <p>{source.data?.data.withdrawn ? "原消息已撤回" : "原消息暂不可用"}</p> :
          <DeliveryDetails label="查看原消息摘录"><p>{source.data?.data.message.text?.slice(0, 500) ||
            (source.data ? "原消息没有文字摘录" : "正在读取原消息…")}</p></DeliveryDetails>}
      </section>}
      {task.personalWorkspace && <section className="personal-record-workspace">
        {!task.expandedTeamTaskId && window.electronAPI?.localDsh && <div className="personal-record-detail-actions">
          <NativeWorkbenchTaskButton target={target} label="进入工作台" />
          {recoverFirst && !startingFirstExecution && <Button type="primary" disabled={busy||!!edit} onClick={()=>perform(
            ()=>startFirstPersonalExecution(task),undefined,async()=>{await Promise.all([onRefresh(),initialExecution.refresh()]);},
          )}>核对并恢复首次执行</Button>}
          {!recoverFirst && !startingFirstExecution && task.allowedActions.includes("run") && <TaskWorkbenchExecution target={target} title={task.title}
            goal={task.goal ?? task.title} version={task.version} disabled={busy || !!edit} onDispatched={onRefresh} />}
        </div>}
        {!task.expandedTeamTaskId && <TaskExecutionStatus target={target} compact showReceipt={Boolean(task.result)} />}
        {task.goal && <DeliveryDetails label="工作目标"><p>{task.goal}</p></DeliveryDetails>}
      </section>}
      {expansionOptions && expanding && <PersonalTaskExpansion task={task} options={expansionOptions} busy={busy} failure={failure}
        onClose={() => setExpanding(false)} onConfirm={body => perform(
          () => researchApi("expandPersonalTodo", {params: {id: taskId}, body}), () => setExpanding(false),
        )} />}
      {!simpleInline && expandTask}
      {task.personalTodo || simpleInline ? <PersonalTodoDetails taskId={taskId} showSettings={!!task.personalTodo && !task.summaryOnly} executionRecords={executionRecords}>
        {simpleInline && <>{taskInformation}{expandTask}</>}
        {planningDetails}
      </PersonalTodoDetails> : <>{planningDetails}{executionRecords}</>}
    </div>}
  </>;
  if (inline) return <section className="personal-record-inline">
    {!simpleInline && privacy}
    {content}
    {!simpleInline && (complete || reopen) && <div className="personal-record-inline-actions">{actions}</div>}
  </section>;
  return <Modal open centered width={740} rootClassName="personal-task-record-overlay" className="personal-task-record-dialog" title={privacy}
    onCancel={onClose} closable={!busy} keyboard={!busy} maskClosable={!busy}
    footer={<><Button disabled={busy} onClick={onClose}>关闭</Button>{actions}</>}>
    {content}
  </Modal>;
}
