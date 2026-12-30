import type {
  ResearchWorkspaceRow,
  TeamTaskNodeModel,
} from "@research-agent-platform/contracts";
import { Alert, Button, Drawer, Input, Modal, Select } from "antd";
import { useRef, useState } from "react";
import { researchApi } from "./api";
import { supportsTeamCoordination, supportsTeamTaskAdjustments } from "./service-version";
import { currentTimeZone } from "./personal-time";
import { taskDate, taskDateTime } from "./TaskWeekSchedule";
import { teamNodeLabel, teamParentOptions } from "./team-task-tree";
import { usePersonalOperation } from "./usePersonalOperation";

export type TeamNodeCreation = {
  parentId: string | null;
  kind: TeamTaskNodeModel["kind"];
};

type NodeContext = {
  labId: string;
  nodes: TeamTaskNodeModel[];
  onClose: () => void;
  onChanged: (node: TeamTaskNodeModel) => void;
};

function useNodeChange(
  key: string,
  onChanged: NodeContext["onChanged"],
  onFailure?: () => void,
) {
  const operation = usePersonalOperation(true, key);
  const flight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (
    mutate: () => Promise<{ data: TeamTaskNodeModel }>,
    success?: (node: TeamTaskNodeModel) => void,
  ) => {
    const { isCurrent } = operation.capture();
    if (flight.current || !isCurrent()) return;
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const { data } = await mutate();
      if (!isCurrent()) return;
      onChanged(data);
      success?.(data);
    } catch (failure) {
      if (!isCurrent()) return;
      setError(failure instanceof Error ? failure.message : "操作未完成，请重试。");
      onFailure?.();
    } finally {
      flight.current = false;
      if (isCurrent()) setBusy(false);
    }
  };
  return { busy, error, run };
}

export function TeamNodeCreate({
  labId,
  nodes,
  creation,
  onClose,
  onChanged,
}: NodeContext & { creation: TeamNodeCreation }) {
  const parent = nodes.find((node) => node.id === creation.parentId);
  const { kind } = creation;
  const [title, setTitle] = useState("");
  const change = useNodeChange(`team-node-create:${labId}`, onChanged);
  const allowed =
    Boolean(title.trim()) && (creation.parentId === null || Boolean(parent));
  const create = () => {
    if (!allowed) return;
    return change.run(
      () =>
        researchApi("createTeamTaskNode", {
          params: { id: labId },
          body: { kind, title: title.trim(), parentId: creation.parentId },
        }),
      onClose,
    );
  };
  return (
    <Modal
      open
      title={`新建${teamNodeLabel[kind]}`}
      okText="创建"
      cancelText="取消"
      onOk={() => void create()}
      onCancel={() => {
        if (!change.busy) onClose();
      }}
      confirmLoading={change.busy}
      closable={!change.busy}
      maskClosable={!change.busy}
      okButtonProps={{ disabled: !allowed }}
      className="blue-task-create-dialog"
    >
      <div className="team-tree-form">
        {parent && (
          <p className="team-tree-form-context" title={parent.title}>
            所属节点 · {parent.title}
          </p>
        )}
        {creation.parentId && !parent && (
          <Alert type="warning" message="所属节点已不可用，请刷新任务树。" />
        )}
        <label>
          标题
          <Input
            autoFocus
            aria-label="标题"
            placeholder={`输入${teamNodeLabel[kind]}标题`}
            value={title}
            maxLength={200}
            disabled={change.busy}
            onChange={(event) => setTitle(event.target.value)}
            onPressEnter={() => void create()}
          />
        </label>
        {change.error && <Alert type="error" message={change.error} />}
      </div>
    </Modal>
  );
}

export function TeamTaskPlacement({
  labId,
  nodes,
  row,
  onClose,
  onChanged,
}: NodeContext & { row: ResearchWorkspaceRow }) {
  const [parentId, setParentId] = useState("");
  const change = useNodeChange(`team-node-place:${row.task.id}`, onChanged);
  return (
    <Modal
      open
      title="归类任务"
      okText="归类"
      cancelText="取消"
      onOk={() =>
        void change.run(
          () =>
            researchApi("placeTeamTask", {
              params: { id: labId },
              body: { taskId: row.task.id, parentId: parentId || null },
            }),
          onClose,
        )
      }
      onCancel={() => {
        if (!change.busy) onClose();
      }}
      confirmLoading={change.busy}
      closable={!change.busy}
      maskClosable={!change.busy}
      className="blue-task-create-dialog"
    >
      <div className="team-tree-form">
        <p className="team-tree-form-context">{row.task.title}</p>
        <label>
          所属位置
          <Select
            aria-label="所属位置"
            value={parentId}
            disabled={change.busy}
            options={teamParentOptions(nodes)}
            onChange={setParentId}
            showSearch
            optionFilterProp="label"
          />
        </label>
        {change.error && <Alert type="error" message={change.error} />}
      </div>
    </Modal>
  );
}

const draftFields = [
  { name: "goal", label: "目标" },
  { name: "deliverable", label: "交付物" },
  { name: "acceptanceCriteria", label: "验收标准" },
] as const;

function nodeFields(node: TeamTaskNodeModel) {
  const draft = node.draft;
  return {
    title: node.title,
    parentId: node.parentId || "",
    goal: draft?.goal || "",
    deliverable: draft?.deliverable || "",
    acceptanceCriteria: draft?.acceptanceCriteria || "",
    completionMode: draft?.completionMode || "formal",
    memberId: draft?.memberId || "",
    reviewerId: draft?.reviewerId || "",
    date: draft?.deadline
      ? draft.deadline.kind === "date"
        ? draft.deadline.date
        : taskDate(draft.deadline.at)
      : "",
  };
}

export function TeamTaskNodeEditor({
  labId,
  actorId,
  nodes,
  node,
  people,
  onClose,
  onChanged,
  onRefresh,
  onActivate,
}: NodeContext & {
  actorId: string;
  node: TeamTaskNodeModel;
  people: Map<string, string>;
  onRefresh: () => void;
  onActivate: (taskId: string) => void;
}) {
  const [original, setOriginal] = useState(node);
  const [fields, setFields] = useState(() => nodeFields(node));
  const originalFields = nodeFields(original);
  const draft = Boolean(node.draft);
  const supportsCompletionMode = supportsTeamTaskAdjustments();
  const direct = fields.completionMode === "direct";
  const linked = Boolean(node.taskId);
  const latest = node.version <= original.version;
  const editable = node.canEdit;
  const dirty = Object.keys(fields).some(
    (field) =>
      fields[field as keyof typeof fields] !==
      originalFields[field as keyof typeof fields],
  );
  const update = (name: keyof typeof fields, value: string) =>
    setFields((previous) => ({ ...previous, [name]: value }));
  const change = useNodeChange(`team-node-edit:${node.id}`, onChanged, onRefresh);
  const accept = (updated: TeamTaskNodeModel) => {
    setOriginal(updated);
    setFields(nodeFields(updated));
  };
  const params = { id: labId, nodeId: node.id };
  const save = () => {
    if (!editable || !latest || !fields.title.trim() || !dirty) return;
    const trimmed = (text: string) => text.trim() || null;
    const timeZone =
      original.draft?.deadline?.kind === "date"
        ? original.draft.deadline.timezone
        : currentTimeZone();
    return change.run(
      () =>
        researchApi("editTeamTaskNode", {
          params,
          body: {
            expectedVersion: original.version,
            parentId: fields.parentId || null,
            ...(!linked ? { title: fields.title.trim() } : {}),
            ...(draft && {
              draft: {
                goal: trimmed(fields.goal),
                deliverable: trimmed(fields.deliverable),
                acceptanceCriteria: trimmed(fields.acceptanceCriteria),
                ...(supportsCompletionMode && fields.completionMode !== originalFields.completionMode && {
                  completionMode: direct ? "direct" as const : "formal" as const,
                }),
                memberId: fields.memberId || null,
                ...(fields.reviewerId !== originalFields.reviewerId ? { reviewerId: fields.reviewerId || null } : {}),
                ...(fields.date !== originalFields.date && {
                  deadline: fields.date
                    ? { kind: "date", date: fields.date, timezone: timeZone }
                    : null,
                }),
              },
            }),
          },
        }),
      (updated) => {
        if (draft) accept(updated);
        else onClose();
      },
    );
  };
  const canActivate =
    draft &&
    editable &&
    latest &&
    !dirty &&
    (direct || Boolean(original.draft?.deliverable && original.draft?.acceptanceCriteria));
  const activate = () => {
    if (!canActivate) return;
    return change.run(
      () =>
        researchApi("activateTeamTaskNode", {
          params,
          body: {
            expectedVersion: original.version,
            ...(!fields.memberId && { claimable: true }),
          },
        }),
      (updated) => {
        onClose();
        if (updated.taskId) onActivate(updated.taskId);
      },
    );
  };
  const parentOptions = teamParentOptions(nodes, node.id);
  const instantDeadline =
    original.draft?.deadline?.kind === "instant" && fields.date === originalFields.date
      ? taskDateTime(original.draft.deadline.at)
      : undefined;
  const memberOptions = [
    { value: "", label: "未指定成员" },
    ...Array.from(people, ([value, label]) => ({
      value,
      label: value === actorId ? `${label}（我）` : label,
    })),
  ];
  if (fields.memberId && !people.has(fields.memberId))
    memberOptions.push({ value: fields.memberId, label: "成员暂不可用" });
  return (
    <Drawer
      open
      title={
        linked ? "移动任务" : draft ? "任务草稿" : `${teamNodeLabel[node.kind]}详情`
      }
      width="min(480px, 100vw)"
      onClose={() => {
        if (!change.busy) onClose();
      }}
      maskClosable={!change.busy}
      rootClassName="blue-task-create-dialog"
      footer={
        editable ? (
          <div className="team-tree-editor-actions">
            <Button
              loading={change.busy}
              disabled={!dirty || !latest || !fields.title.trim()}
              type={draft && !dirty ? "default" : "primary"}
              onClick={() => void save()}
            >
              {draft ? "保存草稿" : "保存"}
            </Button>
            {draft && (
              <Button
                type="primary"
                disabled={!canActivate || change.busy}
                onClick={() => void activate()}
              >
                {!fields.memberId
                  ? "开放认领"
                  : fields.memberId === actorId
                  ? "转为执行任务"
                  : "发送邀请"}
              </Button>
            )}
          </div>
        ) : undefined
      }
    >
      <div className="team-tree-form">
        {linked ? (
          <p className="team-tree-form-context">{node.title}</p>
        ) : (
          <label>
            标题
            <Input
              aria-label="标题"
              value={fields.title}
              maxLength={200}
              readOnly={!editable || change.busy}
              onChange={(event) => update("title", event.target.value)}
            />
          </label>
        )}
        <label>
          所属位置
          <Select
            aria-label="所属位置"
            value={fields.parentId}
            disabled={!editable || change.busy}
            options={parentOptions}
            onChange={(value) => update("parentId", value)}
            showSearch
            optionFilterProp="label"
          />
        </label>
        {draft && (
          <>
            {supportsCompletionMode && <label>
              完成方式
              <Select aria-label="完成方式" value={fields.completionMode} disabled={!editable || change.busy}
                options={[{ value: "direct", label: "直接办结" }, { value: "formal", label: "提交成果并验收" }]}
                onChange={(value) => update("completionMode", value)} />
            </label>}
            {draftFields.filter(({ name }) => !direct || name === "goal").map(({ name, label }) => (
              <label key={name}>
                {label}
                <Input.TextArea
                  aria-label={label}
                  value={fields[name]}
                  maxLength={8000}
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  readOnly={!editable || change.busy}
                  onChange={(event) => update(name, event.target.value)}
                />
              </label>
            ))}
            <label>
              负责人
              <Select
                aria-label="负责人"
                value={fields.memberId}
                disabled={!editable || change.busy}
                options={memberOptions}
                onChange={(value) => update("memberId", value)}
                showSearch
                optionFilterProp="label"
              />
            </label>
            {!direct && supportsTeamCoordination() && <label>
              审阅人
              <Select aria-label="审阅人" value={fields.reviewerId} disabled={!editable || change.busy}
                options={[{ value:"",label:"由发起人审阅" },...memberOptions.filter(item=>item.value)]}
                showSearch optionFilterProp="label" onChange={(value)=>update("reviewerId",value)} />
            </label>}
            <label>
              截止日期
              <Input
                aria-label="截止日期"
                type="date"
                value={fields.date}
                readOnly={!editable || change.busy}
                onChange={(event) => update("date", event.target.value)}
              />
              {instantDeadline && (
                <span className="team-tree-form-context">{instantDeadline}</span>
              )}
            </label>
            {editable && !direct &&
              (!fields.deliverable.trim() || !fields.acceptanceCriteria.trim()) && (
                <p className="team-tree-form-context">
                  填写并保存交付物和验收标准后，即可安排执行。
                </p>
              )}
          </>
        )}
        {!latest && (
          <Alert
            type="warning"
            message="节点已更新，请核对最新内容。"
            action={
              <Button size="small" disabled={change.busy} onClick={() => accept(node)}>
                载入最新内容
              </Button>
            }
          />
        )}
        {change.error && latest && <Alert type="error" message={change.error} />}
      </div>
    </Drawer>
  );
}
