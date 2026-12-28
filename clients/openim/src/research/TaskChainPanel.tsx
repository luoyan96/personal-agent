import { Alert, Button } from "antd";
import { Suspense, useState } from "react";
import type {
  TaskChainScope,
  TaskChainStatusCounts,
} from "@research-agent-platform/contracts";
import { ResearchApiError, researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useTaskChainHistory } from "./task-chain-history";
import { TaskChainPoints } from "./TaskExecutionRecords";
import { AssistantChainSteps, TaskChainConnections, TaskChainTaskLink, taskChainConnections } from "./TaskChainRoute";
import "./personal-memory.scss";

const scopeLabels = { personal: "个人任务", lab: "团队任务" } as const;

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

function TaskChainDetailView({ id, scope }: { id: string; scope: TaskChainScope }) {
  const detail = useTaskChainHistory(id, undefined, scope === "lab", "chain");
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
  const connections = taskChainConnections(chain);
  const teamHistory = Boolean(chain.header.teamSummary);
  return (
    <div className="task-chain-detail" aria-label="任务链详情">
      {chain.header.goal ? <p className="task-chain-goal">{chain.header.goal}</p> : null}
      <p className="habit-row-meta">
        {statusSummary(chain.header.statusCounts)} · 更新 {localTime(chain.header.updatedAt)}
      </p>
      {chain.route.nodesTruncated && <p className="habit-row-meta">此处最多显示 100 项，更多任务可在团队任务页查看。</p>}
      {chain.scope === "personal" && chain.route.nodes.some(node => node.id === chain.unitId && !node.summaryOnly) &&
        <AssistantChainSteps taskId={chain.unitId} steps={chain.assistantSteps} onSaved={detail.refresh} />}
      {(detail.hasOlder || detail.hasNewer) && <div className="task-chain-page-actions">
        {detail.hasOlder && <Button size="small" loading={detail.loading} onClick={detail.loadOlder}>更早记录</Button>}
        {detail.hasNewer && <Button size="small" loading={detail.loading} onClick={detail.loadNewer}>较新记录</Button>}
      </div>}
      {chain.route.nodes.map((node) => (
        <article key={node.id} className="task-chain-node">
          <div className="task-chain-node-heading"><TaskChainTaskLink node={node} scope={chain.scope} /></div>
          {node.summaryOnly ? (
            <p className="habit-row-meta">当前账号仅有摘要权限，节点详情和历史记录不展示。</p>
          ) : (
            <>
              <TaskChainConnections groups={connections.get(node.id)} scope={chain.scope} />
              <details>
                <summary>执行记录</summary>
                <Suspense fallback={<p role="status" className="habit-row-meta">正在显示执行记录…</p>}>
                  <TaskChainPoints points={chain.route.points.filter(point => point.nodeRef === node.id)} teamHistory={teamHistory} />
                </Suspense>
              </details>
            </>
          )}
        </article>
      ))}
    </div>
  );
}

export function TaskChainBrowser({ initialScope }: { initialScope?: TaskChainScope }) {
  const [selected, setSelected] = useState<string>();
  const list = useResearchRead(
    async (signal) => {
      const query = { scope: initialScope, limit: 100 };
      try {
        return (await researchApi("taskChains", { signal, query: { ...query, ...(initialScope !== "personal" && { teamHistory: "v2" }) } })).data;
      } catch (failure) {
        if (initialScope === "personal" || !(failure instanceof ResearchApiError) || failure.status !== 400) throw failure;
        return (await researchApi("taskChains", { signal, query })).data;
      }
    },
    `task-chains${initialScope ? `:${initialScope}` : ""}`,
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
      {list.data?.length === 100 && <p className="habit-row-meta">显示最近更新的 100 条任务链。</p>}
      {(["personal", "lab"] as const).map(scope => {
        const chains = list.data?.filter(chain => chain.scope === scope);
        if (!chains?.length) return null;
        return <section key={scope} aria-label={scopeLabels[scope]} className="task-chain-scope">
          {!initialScope && <h4>{scopeLabels[scope]}</h4>}
          {chains.map(chain => {
            const key = `${chain.scope}:${chain.id}`;
            const open = selected === key;
            return (
              <article key={key} className="assistant-habit-row task-chain-row">
                <strong>{chain.header.title ?? (chain.scope === "lab" ? "团队任务链" : "个人任务链")}</strong>
                <p className="habit-row-meta">{statusSummary(chain.header.statusCounts)}</p>
                <p className="habit-row-meta">最近更新 {localTime(chain.header.updatedAt)}</p>
                <div className="topic-actions">
                  <Button size="small" aria-expanded={open} onClick={() => setSelected(open ? undefined : key)}>
                    {open ? "收起路线" : "查看路线"}
                  </Button>
                </div>
                {open ? <TaskChainDetailView key={key} id={chain.id} scope={chain.scope} /> : null}
              </article>
            );
          })}
        </section>;
      })}
    </div>
  );
}

export function TaskChainPanel() {
  const [open, setOpen] = useState(false);
  return (
    <section className="task-chain-card" aria-label="任务链">
      <div className="task-chain-card-heading">
        <div>
          <h4>任务链</h4>
          <p className="habit-row-meta">浏览个人待办、个人协作和有权查看的团队任务。</p>
        </div>
        <Button size="small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起任务链" : "查看任务链"}
        </Button>
      </div>
      {open ? <TaskChainBrowser /> : null}
    </section>
  );
}
