# 资助机会筛选与资格核对交付模板

建议路径为 `grants/opportunity-screen.md`。

## 候选机会与核验范围

主题、年度、类别、发布来源、取得日期、适用模板、官方和内部节点、AI 规则定位。

## 条件矩阵

| 机会 | 条件及规则定位 | 类型 | 申请人证据 | 匹配状态 | 待确认动作 |
|---|---|---|---|---|---|

## 决策与不足

先投入的机会、前置门槛、关键时点和可能改变排序的条件。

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

源于 `deepchat-platform-next/agents/skills/research-grant-development/references/opportunity-review.md` 的指南核对与未知字段规则，及 `agents/roles/grant-proposal` 工作说明和角色对话中先核当年适用要求的做法。
