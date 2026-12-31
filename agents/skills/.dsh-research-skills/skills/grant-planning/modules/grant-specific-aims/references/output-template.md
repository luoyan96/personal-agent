# 科研申报目标与验证设计交付模板

建议路径为 `grants/aims-and-tests.md`。

## 中心科学问题

研究对象和范围、已知证据、竞争机制、立项意义与适用辅助范围。

## 目标验证表

| 目标 ID | 科学问题与竞争假设 | 设计和对照 | 可观察判据 | 资源及证据 | 风险与替代 | 依赖 |
|---|---|---|---|---|---|---|

## 作者需要确认

目标之间的独立价值、有影响的未知条件、待核实撰写规则。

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

扩展自 `deepchat-platform-next/agents/skills/research-grant-development/SKILL.md` 的问题—目标—路线—验证要求、`agents/roles/grant-proposal/work.md` 和 `persona.md`，以及《科研Skill与提示词索引》提示词 20 的已有与拟开展研究标记。
