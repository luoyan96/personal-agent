# 科研图候选审阅与迭代交付模板

建议项目路径为 `figures/candidate-review.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 锁定内容版本、候选版本、作者偏好、输出范围。
- 候选/区域 | 重要度 | 问题 | 证据或截图位置 | 保留元素 | 修改动作。
- 候选选择依据、下一版差异、复核状态与待确认项。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 每项偏好指向候选的具体位置或读图行为。
- 局部改图后邻近文字与边义完整，关键内容复查。

## 工作方法来源

本机框架图 Studio Pro v3.2.15f README 的阶段与契约说明；本机 ICLR 绘图技能的检索、图类区分与视觉结构参考；本机 ACL Benchmark 写作技能的配图与版面检查参考；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
