import type { ChatMessage } from "@research-agent-platform/contracts";
import { Button } from "antd";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { researchApi } from "./api";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { invitationTitle, legacyTaskInvitation, taskStatusLabel } from "./task-notice";
import { usePersonalOperation } from "./usePersonalOperation";
import { workbenchTaskPath } from "./workbench-links";
import { NativeWorkbenchTaskButton } from "./NativeWorkbenchTaskButton";
import { useProjectInsights } from "./AssistantProgressSettings";
import { useResearchStore } from "./store";
import { decideTaskInvitation, readOwnInvitation } from "./task-invitation-decision";
import { useResearchRead } from "./useResearchRead";
import type { WorkbenchMessageSource } from "./native-workbench-handoff";

type ChatResource = ChatMessage["resources"][number];

// A task reference on a message is only an id and a version. The reader may be
// the invitee who has no task access yet, so the card never claims a title it
// could not read. The exact task id is retained when opening an unreadable card.
type OfferRef = ChatResource["ref"];
type TaskFacts =
  | { kind: "research"; title: string; status: string; invitation?: ReturnType<typeof readOwnInvitation>; decision?: "accepted" | "declined" }
  | { kind: "personal"; title: string; status: string }
  | { kind: "unknown" };

async function readTaskFacts(
  resource: ChatResource, signal: AbortSignal, memberId: string,
  notice?: { title: string; offer?: OfferRef },
): Promise<TaskFacts> {
  const { id, version } = resource.ref;
  try {
    const { data } = await researchApi("task", { params: { id }, signal });
    const task = "task" in data ? data.task : data;
    const ownOffer = notice && "task" in data && data.assignments.find(assignment =>
      assignment.memberId === memberId && assignment.id === notice.offer?.id);
    const decision = ownOffer && (ownOffer.status === "accepted" || ownOffer.status === "declined")
      ? ownOffer.status : undefined;
    return { kind: "research", title: task.title, status: "status" in task ? task.status : task.visibleStatus || "",
      invitation: notice && readOwnInvitation(data, memberId, { taskVersion: version, offer: notice.offer }), decision };
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  if (!notice) {
    try {
      const { data } = await researchApi("personalWorkTask", { params: { id }, signal });
      return { kind: "personal", title: data.summaryOnly ? "协作任务" : data.title, status: data.summaryOnly ? "" : data.status };
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
  return { kind: "unknown" };
}

function TaskCardBody({ resource, source, notice }: {
  resource: ChatResource; source?: WorkbenchMessageSource; notice?: { title: string; offer?: OfferRef };
}) {
  const navigate = useNavigate();
  const projectInsights = useProjectInsights();
  const memberId = useResearchStore(state => state.actor?.member.id);
  const identity = `task-card:${resource.ref.id}:${resource.ref.version}:${notice?.offer?.id}:${notice?.offer?.version}`;
  const operation = usePersonalOperation(true, identity);
  const { data: facts, error, refresh, invalidate } = useResearchRead(
    signal => readTaskFacts(resource, signal, memberId!, notice), identity, !!memberId,
    { poll: notice ? value => !value || value.kind === "research" && !!value.invitation : false },
  );
  const currentWrite = useRef<string>();
  const [submission, setSubmission] = useState<{ scope: string; busy?: boolean; decision?: "accepted" | "declined"; error?: string }>();
  const result = submission?.scope === operation.scope ? submission : undefined;
  const research = facts?.kind === "research" ? facts : undefined;
  const decision = result?.decision || research?.decision;
  const invitation = decision ? undefined : research?.invitation;
  const decide = async (value: "accepted" | "declined") => {
    const { isCurrent } = operation.capture();
    const { scope } = operation;
    if (!invitation || !isCurrent() || currentWrite.current === scope) return;
    currentWrite.current = scope;
    setSubmission({ scope, busy: true });
    try {
      await decideTaskInvitation(invitation, value);
      if (isCurrent()) setSubmission({ scope, decision: value });
    } catch (failure) {
      if (isCurrent()) setSubmission({ scope, error: failure instanceof Error ? failure.message : "暂时无法回应邀请" });
    } finally {
      if (isCurrent()) {
        // The previous read can still hold the pending version after a write.
        invalidate(true);
        await refresh();
      }
      if (currentWrite.current === scope) currentWrite.current = undefined;
    }
  };
  const known = facts && facts.kind !== "unknown" ? facts : undefined;
  const title = known?.title || notice?.title || (facts?.kind === "unknown"
    ? "这项任务已结束或当前账号没有访问权限" : error ? "任务暂时无法读取" : "正在读取任务…");
  const status = decision === "accepted" ? "已接受邀请" : decision === "declined" ? "已拒绝邀请" :
    notice ? invitation ? "待你回应" : facts ? "邀请已处理或失效" : error || "正在读取邀请…" :
    known ? taskStatusLabel(known.status) : "";
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-slate-800">{title}</p>
        {status && <p className="text-xs text-slate-500">{status}</p>}
        {invitation?.scope && <p className="whitespace-pre-wrap text-xs">{invitation.scope}</p>}
        {result?.error && <p role="alert" className="text-xs text-amber-700">{result.error}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {invitation && <>
          <Button size="small" type="primary" loading={result?.busy} onClick={() => void decide("accepted")}>接受任务</Button>
          <Button size="small" disabled={result?.busy} onClick={() => void decide("declined")}>拒绝邀请</Button>
        </>}
        {known && <Button size="small" onClick={() => navigate(workbenchTaskPath(resource.ref.id, known.kind))}>打开任务</Button>}
        {!known && (error || !notice) && <Button size="small" onClick={refresh}>重新读取</Button>}
        {!notice && known && (!projectInsights || source) &&
          <NativeWorkbenchTaskButton target={{ taskId: resource.ref.id, kind: known.kind }} source={source} />}
      </div>
    </div>
  );
}

/**
 * Renders a task reference as one clickable card. When the whole service
 * message is the invitation, the sentence and the action stay in a single card
 * instead of repeating the task title twice.
 */
export function ResearchTaskCard({
  resource,
  text,
  source,
  invitationOffer,
}: {
  resource?: ChatResource;
  text?: string;
  source?: WorkbenchMessageSource;
  invitationOffer?: OfferRef;
}) {
  const title = invitationTitle(text);
  const notice = title ? { title, offer: invitationOffer } : undefined;
  if (text)
    return (
      <div className="mt-2 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
        <p className="text-xs font-medium text-slate-500">{notice ? `${text.split("邀请你")[0]}发来的任务` : "任务消息"}</p>
        {!notice && <SafeMessageMarkdown text={text} />}
        <div className="border-t border-slate-200 pt-2">
          {resource ? <TaskCardBody resource={resource} source={source} notice={notice} /> : (
            <><p>{title}</p><p className="text-xs text-slate-500">邀请已处理或失效</p></>
          )}
        </div>
      </div>
    );
  return (
    <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
      {resource && <TaskCardBody resource={resource} source={source} />}
    </div>
  );
}

/**
 * A server that predates task references on notices still sends the invitation
 * as text. Keep it one card with a way into the inbox rather than a dead
 * sentence, and say plainly that the exact task is opened there.
 */
export function LegacyTaskInviteCard({ text }: { text: string }) {
  const navigate = useNavigate();
  const projectInsights = useProjectInsights();
  const operation = usePersonalOperation(true, `legacy-task-card:${text}`);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [matches, setMatches] = useState<
    { id: string; title: string; kind: "research" | "personal"; detail: string }[]
  >([]);
  useEffect(() => {
    setMatches([]);
    setFailure("");
    setBusy(false);
  }, [operation.scope]);
  const open = async () => {
    const { isCurrent } = operation.capture();
    if (!isCurrent()) return;
    setBusy(true);
    setFailure("");
    try {
      const title = legacyTaskInvitation(text);
      const found: typeof matches = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await researchApi("workbench", {
          query: { category: "all", limit: 100, cursor, ...(projectInsights ? { taskHome: "v1" } : {}) },
        });
        if (!isCurrent()) return;
        for (const task of page.data) {
          if (task.taskId && task.title === title && task.source !== "followup")
            found.push({
              id: task.taskId,
              title: task.title,
              kind: task.source === "research_task" ? "research" : "personal",
              detail: `${task.owner.displayName} · ${taskStatusLabel(
                task.status,
              )} · ${new Date(task.updatedAt).toLocaleDateString("zh-CN")}`,
            });
        }
        cursor = page.nextCursor || undefined;
        if (cursor && seen.has(cursor)) throw Error("任务列表读取中断，请重试。");
        if (cursor) seen.add(cursor);
      } while (cursor);
      const unique = [...new Map(found.map((task) => [task.id, task])).values()];
      if (unique.length === 1 && !projectInsights)
        navigate(workbenchTaskPath(unique[0].id, unique[0].kind));
      else if (unique.length) setMatches(unique);
      else setFailure("这条历史邀请的任务已结束或当前账号没有访问权限。");
    } catch (error) {
      if (isCurrent())
        setFailure(
          error instanceof Error ? error.message : "任务暂时无法读取，请重试。",
        );
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  return (
    <div className="mt-2 space-y-3 rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-xs text-slate-500">{text.split("邀请你承接任务")[0]}发来的任务</p>
      <p className="text-base font-medium">{projectInsights ? text : legacyTaskInvitation(text)}</p>
      <Button type="primary" loading={busy} onClick={() => void open()}>
        {projectInsights ? "查找历史任务" : "打开任务"}
      </Button>
      {failure && (
        <p role="alert" className="text-sm text-amber-700">
          {failure}
        </p>
      )}
      {matches.length > 0 && (
        <div>
          <p>{matches.length > 1 ? "有几项同名任务，请选择" : "按标题找到以下任务，请核对"}</p>
          {matches.map((task) => (
            <Button
              key={task.id}
              onClick={() => navigate(workbenchTaskPath(task.id, task.kind))}
            >
              {task.title} · {task.detail}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
