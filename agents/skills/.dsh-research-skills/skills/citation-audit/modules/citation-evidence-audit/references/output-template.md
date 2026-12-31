# 引文与证据核验交付模板

建议路径为 `literature/citation-audit.md`。

## 范围与摘要

稿件版本、实际核对的论断区间、访问边界、影响最大的问题。

## 逐条核对

| 稿件定位 / 命题 | 引文编号 | 书目核验状态 | 原始来源与定位 | 证据等级 | 限制与冲突 | 修订或核验动作 |
|---|---|---|---|---|---|---|

## 修订顺序

优先处理的命题、可直接修订的限定语、等待原件的条目和复查条件。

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

依据 `deepchat-platform-next/agents/roles/public-evidence-reviewer/work.md`、`persona.md` 的原始证据追溯约定，以及《科研Skill与提示词索引》提示词 7、9、12 的定位核对方法。
