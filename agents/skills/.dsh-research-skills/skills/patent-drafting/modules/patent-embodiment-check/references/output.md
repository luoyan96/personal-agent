# 专利实施例核查交付模板

建议项目路径为 `patents/embodiment-check.md`。Markdown 前置字段采用 `artifact_id、project_id、type、created_at、sources、status、schema_version`，版本用 `1.0`。记录实际项目和产物 ID，工具未分配 ID 时标注待分配。状态从 `draft`、`complete`、`blocked`、`needs_more_research` 中按实填报。

## 正文

- 实施例、代码与配置版本，已核路径类型。
- 变量 | 定义 | 单位/范围 | 来源 | 适用步骤。
- 步骤 | 前置 | 输入 | 变换 | 输出 | 异常转移 | 证据 | 断点影响。
- 复核方式和优先补证材料。

每条可核实结论标明 source/artifact ID 与定位，例如页码、图号、代码路径及行号、数据行键或版本。材料没记载的字段标 `not stated`，材料冲突或无法判断的字段标 `uncertain`，并记录待补来源。

## 检查

- 公式的单位可沿链路核对，调用顺序与应用条件有出处。
- 缺失值、边界冲突和下游影响可按步骤定位。

## 工作方法来源

个人助手既有专利技术交底技能、交底结构参考与专利撰写角色工作说明；科研Skill与提示词索引 · 本机资料与任务提示词。这些资料用于归纳流程，实际任务以本项目材料为依据。
