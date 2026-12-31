# 论文组会汇报交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "paper-lab-meeting-slides"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 一句话导读

<论文试图回答什么、关键设计和最强可支持的作者结论。>

| 页号 | 讲述任务 | 原文图号/节号与版本 | 屏幕内容 | 口播提示 | 秒数 |
|---|---|---|---|---|---:|
| <页码> | <动机/设计/证据/局限/讨论> | <真实定位> | <主要观点> | <读图顺序与过渡> | <预算> |

| 讨论问题 | 动摇的结论或假设 | 可查原文位置 | 可寻求的反证 |
|---|---|---|---|

## 方法来源

deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明及 deepchat-platform-next `lab-meeting` 角色对问题、变化与讨论的组织。《科研 Skill 与提示词索引》提供原图号与时间契约。
