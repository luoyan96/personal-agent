import type { ArtifactModel, DeliverableModel } from "@research-agent-platform/contracts";
import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import { FileExcelOutlined, FilePdfOutlined, FileTextOutlined, FileWordOutlined, LockOutlined, ApartmentOutlined, UserOutlined } from "@ant-design/icons";
import SafeMessageMarkdown from "./SafeMessageMarkdown";
import { TaskDeliveryDownload } from "./TaskDeliveryDownload";
import { deliveryDisplaySummary } from "./task-delivery-command";
import "./team-task-version-comparison.scss";

function memberName(id: string, names?: Map<string, string>) {
  return names?.get(id) || "成员姓名暂不可读";
}

function decisionLabel(delivery: DeliverableModel, current: boolean) {
  return delivery.review?.decision === "accepted" ? "已验收" :
    delivery.review?.decision === "changes_requested" ? "已退回" : current ? "本次提交" : "已提交";
}

function MemberInitial({ name }: { name?: string }) {
  return <span className="team-task-member-initial" aria-hidden="true">
    {name ? Array.from(name).slice(0, 1).join("") : <UserOutlined />}
  </span>;
}

function DeliveryIcon({ filename }: { filename?: string }) {
  if (/\.(xlsx?|csv|tsv)$/i.test(filename || "")) return <FileExcelOutlined className="delivery-icon-excel" />;
  if (/\.pdf$/i.test(filename || "")) return <FilePdfOutlined className="delivery-icon-pdf" />;
  if (/\.docx?$/i.test(filename || "")) return <FileWordOutlined className="delivery-icon-word" />;
  return <FileTextOutlined className="delivery-icon-default" />;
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
  const versions = previous ? [previous, delivery] : [delivery];
  const filename = delivery.sources.length === 1 ? delivery.sources[0].label : undefined;
  const submittedName = memberName(delivery.submittedBy, memberNames);
  const fileCell = (item: DeliverableModel) => <>
    {item.sources.map((source, index) => (
      <TaskDeliveryDownload key={`${source.locator}:${index}`} target={target}
        locator={source.locator} label={source.label} appearance="version" />
    ))}
    {!item.sources.length && !item.artifactRefs.length && <p>此版未附交付文件。</p>}
    {!item.sources.length && !!item.artifactRefs.length && <p>请查看下方材料引用。</p>}
  </>;
  const artifactCell = (item: DeliverableModel) => item.artifactRefs.length > 0 ? (
    <ul className="team-task-version-artifacts">{item.artifactRefs.map(id => {
      const artifact = artifacts.find(candidate => candidate.id === id && candidate.accessStatus !== "revoked");
      return <li key={id}>{artifact ? `${artifact.filename} · ` : "材料引用 · "}{id}<p className="task-work-muted">此回执未提供可验证的材料版本。</p></li>;
    })}</ul>
  ) : <p>此版无关联材料引用。</p>;
  const tone = (item: DeliverableModel) => item.id === delivery.id ? "current" :
    item.review?.decision === "changes_requested" ? "returned" : "previous";
  return (
    <section className="team-task-version-comparison" aria-label="版本对照">
      <h3 className="team-task-module-title">版本对照</h3>
      <div className="team-task-version-card">
        <header className="team-task-version-header">
          <span className="team-task-version-document"><DeliveryIcon filename={filename} />
            <strong>{filename || `v${delivery.revision} 交付`}</strong></span>
          <span className="team-task-version-lock"><LockOutlined /> 已提交</span>
          <span className="team-task-version-byline"><MemberInitial name={memberNames?.get(delivery.submittedBy)} />
            <span>{submittedName}提交 · <time dateTime={delivery.submittedAt}>{new Date(delivery.submittedAt).toLocaleString("zh-CN")}</time></span>
          </span>
        </header>
        <div className="team-task-comparison-scroll">
          <table className="team-task-comparison-table">
            <thead><tr><th scope="col">核对内容</th>{versions.map(item =>
              <th key={item.id} scope="col">v{item.revision} {decisionLabel(item, item.id === delivery.id)}</th>)}</tr></thead>
            <tbody>
              <tr><th scope="row">交付说明</th>{versions.map(item => <td key={item.id} data-tone={tone(item)}>
                <div><SafeMessageMarkdown text={deliveryDisplaySummary(item.summary)} /></div>
              </td>)}</tr>
              <tr><th scope="row">交付文件</th>{versions.map(item => <td key={item.id} data-tone={tone(item)}>
                <div>{fileCell(item)}</div>
              </td>)}</tr>
              {versions.some(item => item.artifactRefs.length > 0) && <tr><th scope="row">关联材料引用</th>
                {versions.map(item => <td key={item.id} data-tone={tone(item)}><div>{artifactCell(item)}</div></td>)}
              </tr>}
            </tbody>
          </table>
        </div>
        {!previous && <p className="task-work-muted">暂无更早的可见交付版本。</p>}
        {previous?.review?.decision === "changes_requested" && (
          <div className="team-task-version-feedback">
            <strong>上次退回意见 · {memberName(previous.review.reviewerId, memberNames)} · v{previous.revision}</strong>
            <SafeMessageMarkdown text={previous.review.comment} />
          </div>
        )}
        {versions.some(item => item.sources.length > 0) &&
          <p className="task-work-muted">请按对应版本的文件入口或来源核对原件。</p>}
      </div>
    </section>
  );
}

export function TeamTaskHandoffs({ deliveries, memberNames }: { deliveries: DeliverableModel[]; memberNames?: Map<string, string> }) {
  const handoffs = deliveries.flatMap(item => [{ id: `${item.id}:submit`, actorId: item.submittedBy,
    revision: item.revision, review: false, at: item.submittedAt, label: `提交 v${item.revision}` }, ...(item.review ? [{ id: `${item.id}:review`,
    actorId: item.review.reviewerId, revision: item.revision, review: true, at: item.review.at,
    label: `${item.review.decision === "accepted" ? "验收" : "退回"} v${item.revision}` }] : [])]);
  handoffs.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) ||
    b.revision - a.revision || Number(b.review) - Number(a.review));
  return (
    <section className="team-task-handoffs" aria-label="移交记录">
      <h3 className="team-task-module-title"><ApartmentOutlined /> 移交记录</h3>
      <ol>{handoffs.map(item => <li key={item.id}>
        <div className="team-task-handoff-row">
          <MemberInitial name={memberNames?.get(item.actorId)} />
          <strong>{memberName(item.actorId, memberNames)}</strong>
          <span>{item.label}</span><time dateTime={item.at}>{new Date(item.at).toLocaleString("zh-CN")}</time>
        </div>
      </li>)}</ol>
      {!handoffs.length && <p className="task-work-muted">暂无可见移交记录。</p>}
    </section>
  );
}
