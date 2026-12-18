import { Alert, Button } from "antd";
import { Suspense, useState } from "react";
import type {
  TaskChainDisplayStatus,
  TaskChainIndex,
  TaskChainStatusCounts,
} from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useTaskChainHistory } from "./task-chain-history";
import { TaskChainPoints } from "./TaskExecutionRecords";
import "./personal-memory.scss";

const statusLabel: Record<TaskChainDisplayStatus, string> = {
  pending: "待开始",
  active: "进行中",
  blocked: "阻塞",
  in_review: "待审阅",
  changes_requested: "待修改",
  completed: "已完成",
  cancelled: "已取消",
};

const countKeys: [keyof TaskChainStatusCounts, string][] = [
  ["pending", "待开始"],
  ["active", "进行中"],
  ["blocked", "阻塞"],
  ["inReview", "待审阅"],
  ["changesRequested", "待修改"],
  ["completed", "已完成"],
  ["cancelled", "已取消"],
];

const localTime = (value: string) => new Date(value).toLocaleString("zh-CN");

function statusSummary(counts: TaskChainStatusCounts) {
  const parts = countKeys
    .filter(([key]) => counts[key] > 0)
    .map(([key, label]) => `${label} ${counts[key]}`);
  return parts.length ? parts.join(" · ") : "暂无节点";
}

function TaskChainDetailView({ id }: { id: string }) {
  const detail = useTaskChainHistory(id);
  if (detail.error) {
    return (
      <Alert
        type="error"
        showIcon
        message={detail.error}
        action={
          <Button size="small" onClick={() => void detail.refresh()}>
            重试读取
          </Button>
        }
      />
    );
  }
  if (!detail.data) {
    return (
      <p role="status" className="habit-row-meta">
        正在读取任务链…
      </p>
    );
  }
  const chain = detail.data;
  const nodeTitle = new Map(chain.route.nodes.map((node) => [node.id, node.title]));
  const edgeText = chain.route.edges
    .map((edge) => `${nodeTitle.get(edge.from) ?? "任务名称暂不可读"} → ${nodeTitle.get(edge.to) ?? "任务名称暂不可读"}`)
    .join("；");
  return (
    <div className="task-chain-detail" aria-label="任务链详情">
      {chain.header.goal ? <p className="task-chain-goal">{chain.header.goal}</p> : null}
      <p className="habit-row-meta">
        {statusSummary(chain.header.statusCounts)} · 更新 {localTime(chain.header.updatedAt)}
      </p>
      {edgeText ? <p className="habit-row-meta">依赖：{edgeText}</p> : null}
      <div className="task-chain-page-actions">
        {chain.route.nextBeforeSeq != null && <Button size="small" loading={detail.loading} onClick={detail.loadOlder}>更早记录</Button>}
        {detail.hasNewer && <Button size="small" loading={detail.loading} onClick={detail.loadNewer}>较新记录</Button>}
      </div>
      {chain.route.nodes.map((node) => (
        <details key={node.id} className="task-chain-node">
          <summary>
            <strong>{node.title}</strong> · {statusLabel[node.displayStatus]}
            {node.summaryOnly ? " · 摘要" : ""}
          </summary>
          {node.summaryOnly ? (
            <p className="habit-row-meta">当前账号仅有摘要权限，节点详情和历史记录不展示。</p>
          ) : (
            <>
              {node.dependsOn.length ? (
                <p className="habit-row-meta">
                  依赖任务：{node.dependsOn.map((taskId) => nodeTitle.get(taskId) ?? "任务名称暂不可读").join("、")}
                </p>
              ) : null}
              <Suspense fallback={<p role="status" className="habit-row-meta">正在显示执行记录…</p>}>
                <TaskChainPoints points={chain.route.points.filter(point => point.nodeRef === node.id)} />
              </Suspense>
            </>
          )}
        </details>
      ))}
    </div>
  );
}

function TaskChainBrowser() {
  const [selected, setSelected] = useState<string>();
  const list = useResearchRead(
    async (signal) => (await researchApi("taskChains", { signal, query: { limit: 100 } })).data,
    "task-chains",
  );
  return (
    <div className="task-chain-browser">
      {list.error ? (
        <Alert
          type="error"
          showIcon
          message={list.error}
          action={
            <Button size="small" onClick={() => void list.refresh()}>
              重试读取
            </Button>
          }
        />
      ) : null}
      {!list.data && !list.error ? (
        <p role="status" className="habit-row-meta">
          正在读取任务链…
        </p>
      ) : null}
      {list.data && !list.data.length ? (
        <p className="habit-row-meta">当前账号还没有可查看的任务链。</p>
      ) : null}
      {list.data?.map((chain: TaskChainIndex) => {
        const open = selected === chain.id;
        return (
          <article key={chain.id} className="assistant-habit-row task-chain-row">
            <strong>{chain.header.title ?? (chain.scope === "lab" ? "科研计划任务链" : "个人任务链")}</strong>
            <span className="text-xs text-slate-500"> · {chain.scope === "lab" ? "团队计划" : "个人任务"}</span>
            <p className="habit-row-meta">{statusSummary(chain.header.statusCounts)}</p>
            <p className="habit-row-meta">最近更新 {localTime(chain.header.updatedAt)}</p>
            <div className="topic-actions">
              <Button
                size="small"
                aria-expanded={open}
                onClick={() => setSelected(open ? undefined : chain.id)}
              >
                {open ? "收起路线" : "查看路线"}
              </Button>
            </div>
            {open ? <TaskChainDetailView key={chain.id} id={chain.id} /> : null}
          </article>
        );
      })}
    </div>
  );
}

export function TaskChainPanel() {
  const [open, setOpen] = useState(false);
  return (
    <section className="task-chain-card" aria-label="任务链（只读）">
      <div className="task-chain-card-heading">
        <div>
          <h4>任务链（只读）</h4>
          <p className="habit-row-meta">查看当前账号有权读取的科研计划与个人工作任务记录。</p>
        </div>
        <Button size="small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起任务链" : "查看任务链"}
        </Button>
      </div>
      {open ? <TaskChainBrowser /> : null}
    </section>
  );
}
