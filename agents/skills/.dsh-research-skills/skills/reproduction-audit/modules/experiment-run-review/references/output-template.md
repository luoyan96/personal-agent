# 实验运行复盘与阶段决策交付模板

建议路径为 `experiments/run-review.md`。

## 决策依据

协议与版本、主要判据、批准边界、当前阶段与实际支出。

## 运行核对

| run ID / 父 ID | 协议项 | 配置与产物位置 | 状态与实际读数 | 偏离、排除理由或失败 | 成本 |
|---|---|---|---|---|---|

## 观察和后续决策

| 已观察结果与来源 | 可能解释 | 替代解释 | 继续或调整条件 | 新计划成本与审批 |
|---|---|---|---|---|

## Markdown 产物头

每个 Markdown 文件使用以下字段。无项目 ID 时注明 `unknown`，来源保留已核实记录的稳定 ID 与定位。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "<产物类型>"
created_at: "<ISO 8601>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 复用来源

沿用 `deepchat-platform-next/agents/roles/experiment-design` 及 `data-reproduction` 的工作说明与角色规则，采用《科研Skill与提示词索引》提示词 11 的观察、解释和替代解释。
