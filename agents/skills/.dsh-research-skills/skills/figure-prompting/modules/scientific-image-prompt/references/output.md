# 科研生图提示词设计交付模板

建议项目路径为 `figures/image-prompt.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 用途、图面比例、画面分区、焦点、阅读路径。
- 面板内节点和端口、边及携带变量，精确标签白名单。
- 参考图用法与许可、图内外信息分工、禁止元素。
- 逐项审核结果、可复制提示词和当前执行/渲染状态。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 每条可见标签的拼写、大小写和标点在生成前可核对。
- 约束不冲突，未经验证的节点和新数值没有进入提示词。

## 工作方法来源

本机 ICLR 绘图技能的检索、图类区分与视觉结构参考；本机框架图 Studio Pro v3.2.15f README 的阶段与契约说明；本机 ACL Benchmark 写作技能的配图与版面检查参考；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
