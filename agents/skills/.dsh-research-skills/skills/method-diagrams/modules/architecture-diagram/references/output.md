# 模型与系统架构图交付模板

建议项目路径为 `figures/architecture.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 版本、架构边界、图例、训练/推理阶段和尺寸。
- 节点/端口 | 职责 | 输入输出 | 状态 | 证据。
- 边 | 起点→终点 | 对象 | 方向 | 阶段/触发 | 证据。
- 面板源稿或结构图、渲染状态和未知接口。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 主路径端点闭合，允许分支与回环有证据。
- 训练数据、标注和更新信号没有进入只部署推理的路径。

## 工作方法来源

个人助手既有科研绘图技能、出图核对参考与绘图角色工作说明；本机 ICLR 绘图技能的检索、图类区分与视觉结构参考；本机框架图 Studio Pro v3.2.15f README 的阶段与契约说明；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
