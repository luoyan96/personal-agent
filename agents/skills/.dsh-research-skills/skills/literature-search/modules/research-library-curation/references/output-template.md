# 科研资料整理与溯源交付模板

建议路径为 `literature/library-source-register.md`。

## 当前问题与范围

研究问题、已授权集合、检索时间、检索或筛选条件、材料可访问层级。

## 来源索引

| 记录 ID | 来源和原始入口 | 版本或读取时间 | 实读层级 | 证据定位 | 支持判断 | 待核实 |
|---|---|---|---|---|---|---|

## 版本与未读取记录

| 来源 ID | 关系或访问状态 | 判定依据 | 原始记录 | 后续动作 |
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

整理自 `deepchat-platform-next/agents/skills/research-library-curation/SKILL.md`、同项 `source-note.md` 及 `agents/roles/research-library` 的 `work.md`、`persona.md`。《科研Skill与提示词索引》列出了这些本地入口。
