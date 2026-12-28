import { Alert, Button } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { ResearchApiError, researchApi } from "./api";
import { useResearchStore } from "./store";
import { TeamTreePreviewCard, type TeamTreePreview } from "./TeamTreePreviewCard";
import { usePersonalOperation } from "./usePersonalOperation";

export function TaskChainTeamDraft({ taskId, onSaved }: { taskId: string; onSaved: () => Promise<void> }) {
  const labId = useResearchStore(state => state.actor?.spaceKind === "laboratory" ? state.actor.member.labId : undefined);
  const operation = usePersonalOperation(Boolean(labId), `task-chain-team-draft:${taskId}:${labId}`);
  const [preview, setPreview] = useState<TeamTreePreview>();
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController>();
  useLayoutEffect(() => {
    setPreview(undefined);
    setNotice(undefined);
    setBusy(false);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [operation.scope]);

  if (!labId) return null;
  const prepare = async () => {
    const { isCurrent } = operation.capture();
    if (pending.current || !isCurrent()) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setNotice(undefined);
    try {
      const { data } = await researchApi("taskChain", {
        params: { id: taskId }, query: { taskScope: "personal", view: "chain", prepareTeamDraft: "1" }, signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.scope !== "personal" || !data.route.nodes.some(node => node.id === taskId && !node.summaryOnly)) {
        throw new Error("返回的预览与当前任务不符。");
      }
      if (!data.teamDraft) {
        setNotice({ error: false, text: "当前没有可预览的团队草稿。" });
        return;
      }
      if (data.teamDraft.labId !== labId) throw new Error("课题组已切换，请重新预览。");
      setPreview(data.teamDraft);
    } catch (failure) {
      if (!isCurrent()) return;
      const unavailable = failure instanceof ResearchApiError && failure.status === 400;
      setNotice({ error: !unavailable, text: unavailable ? "当前服务无法生成团队草稿预览。" :
        failure instanceof Error ? failure.message : "暂时无法读取团队草稿预览。" });
    } finally {
      if (pending.current === controller) {
        pending.current = undefined;
        if (isCurrent()) setBusy(false);
      }
    }
  };
  return <div className="task-chain-team-draft">
    <p className="task-chain-muted">确认后，仅把预览中的标题保存为团队任务树草稿。分工需另行安排。</p>
    {preview ? <TeamTreePreviewCard key={preview.token} preview={preview}
      onCancel={() => setPreview(undefined)} onSaved={() => void onSaved()} /> :
      <Button size="small" loading={busy} onClick={() => void prepare()}>预览为团队任务树</Button>}
    {notice && <Alert type={notice.error ? "error" : "info"} showIcon message={notice.text} />}
  </div>;
}
