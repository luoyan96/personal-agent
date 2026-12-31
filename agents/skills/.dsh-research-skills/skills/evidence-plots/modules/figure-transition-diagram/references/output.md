# 状态转移图交付模板

建议项目路径为 `figures/state-transition.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 配对键、条件方向、状态分类与有效样本口径。
- 各起点×终点计数、行列和、过滤及缺失数量。
- 图型、流宽单位、比例分母、出入计数核验和图注。
- 原始数据、可复现构图及实际渲染状态。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 样本重复、缺配和状态不变均按已声明口径处理。
- 每条流有整数计数或可核验比例，边际守恒。

## 工作方法来源

本机 ACL Benchmark 写作技能的配图与版面检查参考；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
