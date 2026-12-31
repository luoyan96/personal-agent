# 基准与数据集地图交付模板

建议路径为 `literature/benchmark-landscape.md`。

## 任务与可比性门槛

研究问题、比较单位、预算与范围、实读文档。

## 基准地图

| 任务与版本 | 发布说明定位 | 数据单位与切分 | 指标定义与脚本版本 | 访问与许可 | 重叠线索 | 可承载主张 |
|---|---|---|---|---|---|---|

## 对比与建议

| 比较项 | 一致口径 | 差异或未知 | 可比性判定 | 使用和核验动作 |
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

基于 `deepchat-platform-next/agents/skills/experiment-matrix/SKILL.md` 的基线与评价口径约定、`agents/roles/experiment-design` 工作说明及角色判断方式，结合《科研Skill与提示词索引》提示词 7、11 的定位和比较要求。
