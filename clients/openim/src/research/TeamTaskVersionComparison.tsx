import type { ArtifactModel, DeliverableModel } from "@research-agent-platform/contracts";
import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { FileTextOutlined, LockOutlined, ApartmentOutlined } from "@ant-design/icons";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { TaskDeliveryDownload } from "./TaskDeliveryDownload";
import { deliveryDisplaySummary } from "./task-delivery-command";

function memberName(id: string, names?: Map<string, string>) {
  return names?.get(id) || "成员姓名暂不可读";
}

function decisionLabel(delivery: DeliverableModel) {
  return delivery.review?.decision === "accepted" ? "已验收" :
    delivery.review?.decision === "changes_requested" ? "已退回" : "本次提交";
}

/** Compare only the returned receipts and their exact file references. */
export function TeamTaskVersionComparison({ target, delivery, deliveries, memberNames, artifacts = [] }: {
  target: TaskTarget;
  delivery: DeliverableModel;
  deliveries: DeliverableModel[];
  memberNames?: Map<string, string>;
  artifacts?: ArtifactModel[];
}) {
  const previous = deliveries.filter(item => item.revision < delivery.revision)
    .sort((a, b) => b.revision - a.revision)[0];
  return (
    <section className="team-task-version-comparison" aria-label="版本对照">
      <h3 className="team-task-module-title">版本对照</h3>
      <div className="team-task-version-card">
        <header><FileTextOutlined /><strong>v{delivery.revision} 交付</strong><span><LockOutlined /> 已提交</span></header>
        <p>{memberName(delivery.submittedBy, memberNames)} · <time dateTime={delivery.submittedAt}>{new Date(delivery.submittedAt).toLocaleString("zh-CN")}</time></p>
        <div className="team-task-comparison-columns" data-previous={Boolean(previous)}>
          {[previous, delivery].filter((item): item is DeliverableModel => Boolean(item)).map(item => (
            <article key={item.id} className={item.id === delivery.id ? "is-current" : undefined}>
              <h4>v{item.revision} · {decisionLabel(item)}</h4>
              <div className="team-task-version-copy">
                <h5>交付说明</h5>
                <SafeMessageMarkdown text={deliveryDisplaySummary(item.summary)} />
                <h5>交付文件</h5>
                {item.sources.length ? item.sources.map((source, index) => (
                  <TaskDeliveryDownload key={`${source.locator}:${index}`} target={target}
                    locator={source.locator} label={source.label} appearance="version" />
                )) : !item.artifactRefs.length && <p>此版未附交付文件。</p>}
                {item.artifactRefs.length > 0 && (
                  <div className="team-task-version-artifacts">
                    <h5>关联材料引用</h5>
                    <ul>{item.artifactRefs.map(id => {
                      const artifact = artifacts.find(candidate => candidate.id === id && candidate.accessStatus !== "revoked");
                      return <li key={id}>{artifact ? `${artifact.filename} · ` : "材料引用 · "}{id}<p className="task-work-muted">此回执未提供可验证的材料版本。</p></li>;
                    })}</ul>
                  </div>
                )}
              </div>
            </article>
          ))}
        </div>
        {!previous && <p className="task-work-muted">暂无更早的可见交付版本。</p>}
        {previous?.review?.decision === "changes_requested" && (
          <div className="team-task-feedback">
            <strong>上次退回意见 · {memberName(previous.review.reviewerId, memberNames)}</strong>
            <SafeMessageMarkdown text={previous.review.comment} />
          </div>
        )}
        <p className="task-work-muted">可对照已保存的交付说明与对应版本文件。文件内容需打开原件核对。</p>
      </div>
    </section>
  );
}

export function TeamTaskHandoffs({ deliveries, memberNames }: { deliveries: DeliverableModel[]; memberNames?: Map<string, string> }) {
  const handoffs = deliveries.flatMap(item => [{ id: `${item.id}:submit`, actorId: item.submittedBy,
    at: item.submittedAt, label: `提交 v${item.revision}` }, ...(item.review ? [{ id: `${item.id}:review`,
    actorId: item.review.reviewerId, at: item.review.at,
    label: `${item.review.decision === "accepted" ? "验收" : "退回"} v${item.revision}` }] : [])]);
  handoffs.sort((a, b) => b.at.localeCompare(a.at));
  return (
    <section className="team-task-handoffs" aria-label="移交记录">
      <h3 className="team-task-module-title"><ApartmentOutlined /> 移交记录</h3>
      <ol>{handoffs.map(item => <li key={item.id}><strong>{memberName(item.actorId, memberNames)}</strong>
        <span>{item.label}</span><time dateTime={item.at}>{new Date(item.at).toLocaleString("zh-CN")}</time></li>)}</ol>
      {!handoffs.length && <p className="task-work-muted">暂无可见移交记录。</p>}
    </section>
  );
}
