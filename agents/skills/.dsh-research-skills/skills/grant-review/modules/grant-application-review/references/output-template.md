# 科研申请材料评审与申报前核对交付模板

建议路径为 `grants/application-review.md`。

## 审阅版本与范围

原稿版本、正式规则及定位、读到的正文与附件、截止与 AI 条款、未审部分。

## 逐项意见

| ID | 级别 | 原稿或附件位置 | 指南或证据定位 | 严重性说明 | 建议与关闭条件 | 状态 |
|---|---|---|---|---|---|---|

## 修订复核

| ID | 作者处理 | 修订后位置 | 复核证据 | 关闭状态 |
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

使用 `deepchat-platform-next/agents/roles/grant-proposal` 的工作方式、`agents/skills/research-grant-development/references/opportunity-review.md` 的规则核对，以及《科研Skill与提示词索引》提示词 12 的逐条回应和修订位置映射。
