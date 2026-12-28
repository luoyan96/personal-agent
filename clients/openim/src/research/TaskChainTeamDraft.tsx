import type { TaskChainDetail } from "@research-agent-platform/contracts";
import { Alert, Button } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ResearchApiError, researchApi } from "./api";
import { useResearchStore } from "./store";
import { TeamTreePreviewCard, type TeamTreePreview } from "./TeamTreePreviewCard";
import { TaskChainHandoff } from "./TaskChainHandoff";
import { usePersonalOperation } from "./usePersonalOperation";

export function TaskChainTeamDraft({ taskId, onSaved }: { taskId: string; onSaved: () => Promise<void> }) {
  const labId = useResearchStore(state => state.actor?.spaceKind === "laboratory" ? state.actor.member.labId : undefined);
  const operation = usePersonalOperation(Boolean(labId), `task-chain-team-draft:${taskId}:${labId}`);
  const [preview, setPreview] = useState<TeamTreePreview>();
  const [handoff, setHandoff] = useState<TaskChainDetail["teamHandoff"]>();
  const [notice, setNotice] = useState<{ error: boolean; text: string; showTeamLink?: boolean }>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController>();
  useLayoutEffect(() => {
    setPreview(undefined);
    setHandoff(undefined);
    setNotice(undefined);
    setSaved(false);
    setBusy(false);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [operation.scope]);

  if (!labId) return null;
  const prepare = async (arrange = false) => {
    const { isCurrent } = operation.capture();
    if (pending.current || !isCurrent()) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setNotice(undefined);
    try {
      const { data } = await researchApi("taskChain", {
        params: { id: taskId },
        query: { taskScope: "personal", view: "chain", prepareTeamDraft: "1", ...(arrange && { teamDraftMode: "handoff" }) },
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.scope !== "personal" || !data.route.nodes.some(node => node.id === taskId && !node.summaryOnly)) {
        throw new Error("返回的预览与当前任务不符。");
      }
      if (!data.teamDraft) {
        setNotice({ error: false, text: "当前没有可预览的团队草稿。", showTeamLink: true });
        return;
      }
      if (data.teamDraft.labId !== labId) throw new Error("课题组已切换，请重新预览。");
      if (arrange && !data.teamHandoff) throw new Error("当前服务暂不支持在此安排团队任务。可先保存标题草稿。");
      setPreview(data.teamDraft);
      setHandoff(data.teamHandoff);
    } catch (failure) {
      if (!isCurrent()) return;
      const unavailable = failure instanceof ResearchApiError && failure.status === 400;
      setNotice({ error: !unavailable, text: unavailable ? (arrange ? "当前服务暂不支持在此安排团队任务。可先保存标题草稿。" : "当前服务无法生成团队草稿预览。") :
        failure instanceof Error ? failure.message : "暂时无法读取团队草稿预览。" });
    } finally {
      if (pending.current === controller) {
        pending.current = undefined;
        if (isCurrent()) setBusy(false);
      }
    }
  };
  const close = () => { setPreview(undefined); setHandoff(undefined); };
  const recordSaved = () => { setSaved(true); void onSaved(); };
  return <div className="task-chain-team-draft">
    {!saved && <p className="task-chain-muted">可选择将标题保存为团队任务树草稿，或填写分工与验收要求后一并确认。</p>}
    {preview && handoff ? <TaskChainHandoff key={preview.token} preview={preview} handoff={handoff}
      onClose={close} onSaved={recordSaved} /> : preview ? <TeamTreePreviewCard key={preview.token} preview={preview}
      onCancel={close} onSaved={recordSaved} /> : !saved && <div className="task-chain-page-actions">
      <Button size="small" loading={busy} onClick={() => void prepare()}>预览为团队任务树</Button>
      <Button size="small" type="primary" disabled={busy} onClick={() => void prepare(true)}>安排团队任务</Button>
    </div>}
    {(saved || notice?.showTeamLink) &&
      <Link className="task-chain-link" to="/workbench?view=team">打开团队任务</Link>}
    {notice && <Alert type={notice.error ? "error" : "info"} showIcon message={notice.text} />}
  </div>;
}
