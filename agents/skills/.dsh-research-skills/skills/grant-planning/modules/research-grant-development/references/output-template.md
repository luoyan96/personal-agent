# 科研项目申报与论证交付模板

建议路径为 `grants/development-brief.md`。

## 项目定位和指南核对

资助方、年度、项目类别、通知与模板版本、实际日期和原文定位、AI 辅助范围与声明。注明通用阶段或已对照当期指南。

## 论证链

| 科学问题与来源 | 可检验目标 | 技术路线与对照 | 研究基础和定位 | 验收、失败和调整 | 资源和成果 |
|---|---|---|---|---|---|

## 评审意见和补证

| 优先级 | 缺口与证据 | 允许的辅助 | 作者核对事项 | 关闭条件 |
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

整理自 `deepchat-platform-next/agents/skills/research-grant-development/SKILL.md` 与 `opportunity-review.md`，以及 `agents/roles/grant-proposal` 的 `work.md`、`persona.md`。源材料对特定年度规则的摘录用于说明核查方式，正式使用以当期官方文件为依据。
