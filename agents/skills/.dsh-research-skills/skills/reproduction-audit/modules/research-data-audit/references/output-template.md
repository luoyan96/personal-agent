# 科研数据质量与泄漏审计交付模板

建议路径为 `experiments/data-audit.md`。

## 数据快照与意图

版本与来源、许可和读取范围、目标变量、抽样单位、训练测试时点及切分规则。

## 审计发现

| 检查 ID | 检查规则及范围 | 分子 / 分母 | 证据定位 | 已确认、疑似或未检查 | 影响 | 修复与验收 |
|---|---|---|---|---|---|---|

## 派生修复与回查

修复后的文件或配置、受影响指标、原版本的保留位置、审批需求。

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

扩展自 `deepchat-platform-next/agents/roles/data-reproduction/work.md`、`persona.md` 的版本、泄漏与原始结果要求，以及 `agents/roles/experiment-design/work.md` 的实验单位与划分约定。
