# 科研进展与项目汇报交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-progress-slides"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 进展与决策

| 页号 | 当前判断 | 上期/本期基线 | 证据位置 | 阻塞及影响 | 口播与时间 |
|---|---|---|---|---|---|
| <页码> | <实际进展、排除或卡点> | <可比较口径> | <记录ID/时间段> | <条件> | <讲述> |

| 待决事项 | 可选行动与权衡 | 建议 | 决策状态 | 责任人及日期状态 |
|---|---|---|---|---|
| <需要听众作出的选择> | <各项影响> | <行动> | <提议/已决/待确认> | <真实状态> |

## 方法来源

deepchat-platform-next `lab-meeting` 角色对失败证据、决定与提议的处理，结合 deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明。
