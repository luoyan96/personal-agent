# 软著跨材料一致性核查交付模板

建议项目路径为 `software-copyright/consistency.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 材料类型、版本、来源、获取时间、可核范围。
- 字段 | 表单值 | 手册/设计文档值 | 源码/UI 值 | 原始依据 | 状态与处理。
- 功能入口到实现索引、第三方来源缺口、需要负责人确认的差异。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 表内冲突可定位，原值保留。
- 摘要性说明没有将三份材料中的不兼容字段悄悄合并。

## 工作方法来源

个人助手既有软著准备技能、材料一致性参考与软著角色工作说明；本机软著材料模板中的三类材料对照；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
