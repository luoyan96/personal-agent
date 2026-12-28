import "./team-tree-preview.scss";
import { Alert, Button } from "antd";
import type { ResponseFor } from "@research-agent-platform/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import { teamNodeLabel } from "./team-task-tree";
import { usePersonalOperation } from "./usePersonalOperation";

export type TeamTreePreview = ResponseFor<"previewTeamTaskTree">["data"];
export type TeamTreeSaveResult = ResponseFor<"confirmTeamTaskTree">["data"];

// A chat bubble can remount when scrolling or returning to its original session.
// Remember explicit decisions for this renderer login without persisting tokens.
const decisions = new Map<string, TeamTreeSaveResult | "cancelled">();
function rememberDecision(key: string, decision: TeamTreeSaveResult | "cancelled") {
  decisions.delete(key);
  decisions.set(key, decision);
  if (decisions.size > 128) decisions.delete(decisions.keys().next().value!);
}

/** The same signed preview must retain its command key even after remounting a chat message. */
export async function teamTreeConfirmationKey(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return `team_tree_${Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("")}`;
}

export function TeamTreePreviewBranches({ preview }: { preview: TeamTreePreview }) {
  const renderBranch = (index: number) => {
    const node = preview.nodes[index];
    const children = preview.nodes.flatMap((child, childIndex) => child.parent === index ? [childIndex] : []);
    return (
      <li key={index}>
        <div className="team-tree-preview-node" data-new={node.existingId === null}>
          <span className="team-tree-preview-kind">{teamNodeLabel[node.kind]}</span>
          <strong>{node.title}</strong>
          <span className="team-tree-preview-marker">{node.existingId === null ? "＋ 新增" : "已有"}</span>
        </div>
        {children.length > 0 && <ul>{children.map(renderBranch)}</ul>}
      </li>
    );
  };
  return <ul className="team-tree-preview-branches" aria-label="整理预览任务树">
    {preview.nodes.flatMap((node, index) => node.parent === null ? [renderBranch(index)] : [])}
  </ul>;
}

export function teamTreeSavedLabel(result: TeamTreeSaveResult) {
  return `已创建 ${result.created} 个草稿节点，复用 ${result.reused} 个已有节点。`;
}

export function TeamTreePreviewCard({
  preview,
  onSaved,
  onCancel,
  onEdit,
  onArrange,
  arranging = false,
  checking = false,
  showBranches = true,
}: {
  preview: TeamTreePreview;
  onSaved?: (result: TeamTreeSaveResult) => void;
  onCancel?: () => void;
  onEdit?: () => void;
  onArrange?: () => void;
  arranging?: boolean;
  checking?: boolean;
  showBranches?: boolean;
}) {
  const actor = useResearchStore(s => s.actor);
  const currentLab = actor?.spaceKind === "laboratory" && actor.member.labId === preview.labId;
  const operation = usePersonalOperation(currentLab, `team-tree-confirm:${preview.labId}:${preview.token}`);
  const cacheKey = JSON.stringify([operation.generation, actor?.member.id, preview.labId, preview.token]);
  const rememberInChat = !onCancel;
  const remembered = currentLab && rememberInChat ? decisions.get(cacheKey) : undefined;
  const [result, setResult] = useState<TeamTreeSaveResult>();
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ticket = useRef<symbol>();
  useLayoutEffect(() => {
    ticket.current = undefined;
    setResult(remembered === "cancelled" ? undefined : remembered);
    setCancelled(remembered === "cancelled");
    setBusy(false);
    setError("");
  }, [operation.scope, cacheKey]);

  const confirm = async () => {
    const { isCurrent } = operation.capture();
    const inLab = () => {
      const current = useResearchStore.getState().actor;
      return current?.spaceKind === "laboratory" && current.member.labId === preview.labId;
    };
    if (ticket.current || result || cancelled || arranging || checking || !isCurrent() || !inLab()) return;
    const flight = Symbol();
    ticket.current = flight;
    setBusy(true);
    setError("");
    try {
      const key = await teamTreeConfirmationKey(preview.token);
      if (!isCurrent() || !inLab()) return;
      const { data } = await researchApi("confirmTeamTaskTree", {
        params: { id: preview.labId },
        body: { preview },
        idempotencyKey: key,
      });
      if (!isCurrent() || !inLab()) return;
      if (rememberInChat) rememberDecision(cacheKey, data);
      setResult(data);
      onSaved?.(data);
    } catch (failure) {
      if (isCurrent() && inLab())
        setError(failure instanceof Error ? failure.message : "保存结果暂未确认，请重试同一预览。");
    } finally {
      if (ticket.current === flight) {
        ticket.current = undefined;
        if (isCurrent() && inLab()) setBusy(false);
      }
    }
  };

  const existing = preview.nodes.filter(node => node.existingId !== null).length;
  if (!currentLab) return <Alert type="warning" showIcon message="此整理预览属于其他课题组。请切换到对应课题组后核对。" />;
  if (cancelled) return <p className="team-tree-preview-note" role="status">已取消本次整理预览。</p>;
  return <section className="team-tree-preview-card" aria-label="助理整理预览">
    <div className="team-tree-preview-heading">
      <strong>{preview.labName} · 任务树预览</strong>
      <span className="team-tree-preview-note">复用 {existing} 个已有节点 · 新增 {preview.nodes.length - existing} 个草稿节点</span>
    </div>
    {showBranches && <TeamTreePreviewBranches preview={preview} />}
    {result ? <Alert type="success" showIcon message={teamTreeSavedLabel(result)} /> : <>
      <p className="team-tree-preview-note">{onArrange ? "请先核对项目和步骤，再选择保存草稿或安排团队任务。" : "请核对新增节点与归属，确认后保存为草稿，分工及验收另行安排。"}</p>
      {error && <Alert type="error" showIcon message={error} />}
      <div className="team-tree-preview-actions">
        {onEdit && <Button disabled={busy} onClick={onEdit}>重新整理</Button>}
        <Button disabled={busy} onClick={() => {
          const { isCurrent } = operation.capture();
          if (!ticket.current && isCurrent()) {
            if (rememberInChat) rememberDecision(cacheKey, "cancelled");
            setCancelled(true);
            onCancel?.();
          }
        }}>取消</Button>
        <Button type={onArrange ? "default" : "primary"} loading={busy} disabled={busy || arranging || checking} onClick={() => void confirm()}>确认添加草稿</Button>
        {onArrange && <Button type="primary" disabled={busy || arranging || checking} loading={arranging} onClick={onArrange}>安排团队任务</Button>}
      </div>
    </>}
  </section>;
}
