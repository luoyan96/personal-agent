import { Alert, Button, Input } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import { TeamTreePreviewCard, type TeamTreePreview, type TeamTreeSaveResult } from "./TeamTreePreviewCard";
import { usePersonalOperation } from "./usePersonalOperation";

export function TeamTreeAssistPanel({ labId, preview, onPreview, onClose, onSaved }: {
  labId: string;
  preview?: TeamTreePreview;
  onPreview: (preview?: TeamTreePreview) => void;
  onClose: () => void;
  onSaved: (result: TeamTreeSaveResult) => void;
}) {
  const actor = useResearchStore(s => s.actor);
  const currentLab = actor?.spaceKind === "laboratory" && actor.member.labId === labId;
  const operation = usePersonalOperation(currentLab, `team-tree-preview:${labId}`);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController>();
  useLayoutEffect(() => {
    setText("");
    onPreview(undefined);
    setBusy(false);
    setError("");
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [operation.scope]);

  const prepare = async () => {
    const { isCurrent } = operation.capture();
    if (pending.current || !text.trim() || !isCurrent()) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      const { data } = await researchApi("previewTeamTaskTree", {
        params: { id: labId }, body: { text: text.trim() }, signal: controller.signal,
      });
      if (!isCurrent() || controller.signal.aborted) return;
      if (data.labId !== labId) throw new Error("整理范围已变化，请重新预览。");
      onPreview(data);
    } catch (failure) {
      if (isCurrent() && !controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "整理预览失败，请重试。");
    } finally {
      if (pending.current === controller) {
        pending.current = undefined;
        if (isCurrent()) setBusy(false);
      }
    }
  };
  return <section className="team-tree-assist-panel" aria-label="让助理整理">
    <h3>让助理整理</h3>
    {preview ? <TeamTreePreviewCard key={preview.token} preview={preview} onSaved={onSaved}
      showBranches={false} onCancel={onClose} onEdit={() => onPreview(undefined)} /> : <>
      <p className="team-tree-preview-note">将组会内容整理到当前课题组的方向、项目和任务树中。</p>
      <label htmlFor="team-tree-meeting-content">组会内容</label>
      <Input.TextArea id="team-tree-meeting-content" autoFocus value={text} rows={3}
        maxLength={4000} placeholder="例如：国自然项目申报下面加两件事，梳理关键科学问题、绘制技术路线图。先不分人。"
        disabled={busy} onChange={event => setText(event.target.value)} />
      {error && <Alert type="error" showIcon message={error} />}
      <div className="team-tree-preview-foot">
        <p className="team-tree-preview-note" role="status">{busy ? "正在由助理生成整理预览，请稍候…" : "助理先核对现有节点，待你确认后保存草稿。"}</p>
        <div className="team-tree-preview-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} disabled={busy || !currentLab || !text.trim()} onClick={() => void prepare()}>预览整理</Button>
        </div>
      </div>
    </>}
  </section>;
}
