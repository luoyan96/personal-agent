# 研究选题与方向比较交付模板

建议路径为 `experiments/topic-decision.md`。

## 选择目标与当前建议

目标、建议问题、实际可用资源、决策标准、关键未知项。

## 方向比较

| 候选问题 | 近邻与定位 | 假定贡献 | 关键反例 | 可行性与证据缺口 | 负结果价值 |
|---|---|---|---|---|---|

## 最小验证及换向条件

| 对照或干预 | 支持方向的观察 | 推翻方向的观察 | 继续、调整或放弃条件 | 资源和批准 |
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

整理自 `deepchat-platform-next/agents/skills/research-topic-selection/SKILL.md`、同项 `decision-note.md` 及 `agents/roles/research-topic` 的 `work.md`、`persona.md`。《科研Skill与提示词索引》提示词 7 与 9 补充了近邻和证据缺口的表达。
