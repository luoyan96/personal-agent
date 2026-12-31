# 实验方案与预分析设计交付模板

建议路径为 `experiments/protocol.md`。

## 协议版本与研究目的

假设、基线、实验单位、测量单位、分析单位、预计效应及来源。

## 操作与分析预案

| 步骤 | 输入与版本 | 分配、对照、重复 | 记录字段 | 通过与停止规则 |
|---|---|---|---|---|

| 终点 | 度量、数据窗口和聚合 | 纳入排除 | 分析办法 | 验证性或探索性 |
|---|---|---|---|---|

## 试跑决策和偏离日志

| 协议版本 | 事件和时间 | 影响的数据和分析 | 审批 | 处理和复核 |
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

提炼自 `deepchat-platform-next/agents/roles/experiment-design/work.md`、`persona.md` 与 `agents/skills/experiment-matrix/SKILL.md`。具体区分实验单位与预分析选择，便于将矩阵中的比较交给执行人。
