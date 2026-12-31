# 研究复现与差距诊断交付模板

建议路径为 `experiments/reproduction-report.md`。

## 待复现项

来源表/图和版本、目标值、评价定义、预期容差和现有执行条件。

## 差异与最小排查

| 对齐字段 | 原报告与定位 | 本地证据 | 差异假设 | 最小验证 |
|---|---|---|---|---|

## 运行与判断

| 运行 ID、实际命令 | 环境与数据版本 | 日志位置、退出码 | 实际产物与指标 | 判定和剩余差距 |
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

源于 `deepchat-platform-next/agents/roles/data-reproduction/work.md`、`persona.md` 的版本核对、单变量排查与运行证据约定，并采用《科研Skill与提示词索引》提示词 10、11 的实现和结果对读方法。
