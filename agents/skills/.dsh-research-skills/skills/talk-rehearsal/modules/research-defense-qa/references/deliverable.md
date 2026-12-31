# 科研答辩预演与问答卡交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-defense-qa"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 预演问答卡

| ID | 可能问题与追问 | 触发页 | 简短答复 | 证据或未知状态 | 备份页 |
|---|---|---|---|---|---|
| Q1 | <一个主问题与一个辨别式追问> | <页与限定> | <一句回答、证据、边界> | <原图/正文/待验证> | <现有/待做/缺材料> |

标出最危险的主张及可由作者在正片补充的说明。

## 方法来源

《科研 Skill 与提示词索引》的答辩预演提示，结合 deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明关于证据定位和备份页的工作方法。
