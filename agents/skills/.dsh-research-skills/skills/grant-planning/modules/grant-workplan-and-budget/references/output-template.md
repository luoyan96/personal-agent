# 科研项目进度与预算论证交付模板

建议路径为 `grants/workplan-budget.md`。

## 口径和项目边界

周期、币种、税费、指南与机构要求定位、预留和配套来源、负责人确认状态。

## 工作包与里程碑

| WP ID | 目标 | 前置依赖和负责角色 | 时间 | 成果和验收 | 风险、备选与调整触发 |
|---|---|---|---|---|---|

## 预算台账

| WP ID | 费用类别和用途 | 数量 × 单价及币种 | 小计和年度 | 报价或计算来源 | 官方条款 | 待确认 |
|---|---|---|---|---|---|---|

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

根据 `deepchat-platform-next/agents/skills/research-grant-development/SKILL.md` 的预算与基础核查方式，以及 `agents/roles/grant-proposal`、`agents/roles/research-planning` 的工作说明和角色提示扩展。
