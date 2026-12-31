# 论文修订对照审计交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "manuscript-revision-audit"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 修订对照

| 意见或原问题 | 旧版本定位 | 新版本定位 | 证据或差异 | 一致性检查 | 状态及关闭条件 |
|---|---|---|---|---|---|
| <issue ID> | <v1/节/标识> | <v2/节/标识> | <复查步骤> | <摘要/表/回复等> | <状态/修复条件> |

### 影响结论的改动

<先列实际漂移，说明会改变哪条主张及最小修复位置。>

## 方法来源

deepchat-platform-next `paper-revision` 角色的回复逐处核对与 `research-writing-and-rebuttal/references/manuscript-contract.md` 的图表和数字一致性检查。
