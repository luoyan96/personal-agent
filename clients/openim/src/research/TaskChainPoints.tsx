import type { TaskChainContentRef, TaskChainPoint } from "@research-agent-platform/contracts";
import { UserOutlined } from "@ant-design/icons";
import OIMAvatar from "@/components/OIMAvatar";
import { useContactStore, useConversationStore, useUserStore } from "@/store";
import { useResearchStore } from "./store";
import { ProgressReferenceLink } from "./TaskProgressTimeline";
import { Alert, Button, Modal } from "antd";
import { useEffect, useState } from "react";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import "./task-chain-records.scss";

const rawStatusLabel: Record<string, string> = {
  proposed: "待开始", unassigned: "待承接", awaiting_acceptance: "待承接",
  ready: "待开始", in_progress: "进行中", running: "进行中", in_review: "待审阅",
  awaiting_review: "待审阅", changes_requested: "待修改", completed: "已完成",
  cancelled: "已取消", blocked: "阻塞",
};

const contentKindLabel: Record<TaskChainContentRef["kind"], string> = {
  deliverable: "交付", artifact: "附件", review: "评审", task_event: "任务事件",
  change_proposal: "变更", message: "结果",
};

export function TaskChainPoints({ points, memberNames, teamHistory = false, completeTeamHistory = false }: {
  points: TaskChainPoint[];
  memberNames?: Map<string, string>;
  teamHistory?: boolean;
  completeTeamHistory?: boolean;
}) {
  const actor = useResearchStore(state => state.actor);
  const [content,setContent]=useState<{taskId:string;contentId:string;label:string}>();
  useEffect(()=>setContent(undefined),[actor?.member.id]);
  const read=useResearchRead(signal=>researchApi('personalWorkContent',{params:{id:content!.taskId,contentId:content!.contentId},signal}),
    `task-chain-content:${content?.taskId}:${content?.contentId}`,!!content);
  const contacts = useResearchStore(state => state.contacts);
  const selfUserId = useResearchStore(state => state.sessionActorId === state.actor?.member.id ? state.session?.user?.userID : undefined);
  const friends = useContactStore(state => state.friendList);
  const conversations = useConversationStore(state => state.conversationList);
  const self = useUserStore(state => state.selfInfo);
  const names = new Map(memberNames);
  const avatars = new Map<string, string>();
  const byUser = new Map<string, string>();
  for (const { userID, faceURL } of conversations) {
    if (userID && faceURL) byUser.set(userID, faceURL);
  }
  for (const { userID, faceURL } of friends) {
    if (faceURL) byUser.set(userID, faceURL);
  }
  for (const { contact, userID } of contacts) {
    if (contact.identity.kind !== "human") continue;
    const id = contact.identity.memberId;
    if (!names.has(id)) names.set(id, contact.displayName);
    const src = byUser.get(userID);
    if (src) avatars.set(id, src);
  }
  if (actor) {
    names.set(actor.member.id, actor.member.displayName);
    if (selfUserId && self.userID === selfUserId && self.faceURL) avatars.set(actor.member.id, self.faceURL);
  }
  if (!points.length) return <p className="task-chain-muted">暂无可查看的执行记录。</p>;
  return (
    <>
    <ol className={`task-chain-points${teamHistory ? " team-task-chain-points" : ""}`}>
      {(teamHistory ? [...points].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.seq - a.seq) : points).map(point => {
        const progress = teamHistory ? point.progress : undefined;
        const name = (point.actorId ? names.get(point.actorId) : undefined) || progress?.authorName;
        const label = name || (point.actorId ? "成员姓名暂不可读" : "操作者未记录");
        const transition = point.fromStatus !== point.toStatus && (point.fromStatus || point.toStatus)
          ? [point.fromStatus, point.toStatus].filter(Boolean).map(status => rawStatusLabel[status!] ?? status).join(" → ")
          : null;
        const refs = completeTeamHistory ? point.contentRefs?.filter(ref => ref.kind === "artifact" || ref.kind === "message") : point.contentRefs;
        return (
          <li key={point.id} data-progress={progress ? true : undefined}>
            <div className="task-chain-point-actor">
              <span aria-hidden="true">
                <OIMAvatar shape="circle" size={28} src={point.actorId ? avatars.get(point.actorId) : undefined}
                  text={name ? Array.from(name).slice(-2).join("") : undefined} icon={name ? undefined : <UserOutlined />} />
              </span>
              <strong>{label}</strong>
              <time dateTime={point.occurredAt}>{new Date(point.occurredAt).toLocaleString("zh-CN")}</time>
            </div>
            {progress ? <>
              <span className="team-task-chain-progress-label">进展记录{progress.updatedAt !== progress.createdAt && " · 已编辑"}</span>
              <p>{progress.text}</p>
              {!!progress.references.length && <ul className="task-chain-content-refs">
                {progress.references.map((reference, index) => <li key={index}><ProgressReferenceLink reference={reference} /></li>)}
              </ul>}
            </> : <p>{point.detail}</p>}
            {transition && <p className="task-chain-muted">{transition}</p>}
            {refs?.length ? (
              <ul className="task-chain-content-refs">
                {refs.map(ref => (
                  <li key={`${ref.kind}:${ref.id}:${ref.version ?? ""}`}>
                    {point.sourceKind==='personal_task'&&point.sourceId&&(ref.kind==='deliverable'||ref.kind==='review')
                      ? <Button type="link" size="small" onClick={()=>setContent({taskId:point.sourceId!,contentId:ref.id,label:ref.label??contentKindLabel[ref.kind]})}>{ref.label??contentKindLabel[ref.kind]}</Button>
                      : <>{contentKindLabel[ref.kind]}{ref.label ? `：${ref.label}` : ""}</>}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ol>
    <Modal title={content?.label} open={!!content} onCancel={()=>setContent(undefined)} footer={null}>
      {read.error&&<Alert type="error" message={read.error}/>}
      {read.loading&&!read.data&&<p>正在读取任务记录…</p>}
      {read.data&&<p className="whitespace-pre-wrap">{read.data.data.text}</p>}
    </Modal>
    </>
  );
}
