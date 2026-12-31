# 论文语言润色交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-language-polishing"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 修改稿

<可直接粘贴的文本。保留给定数字、符号和引用键。>

## 实质性说明（按需）

| 原文定位 | 原含义与改后含义 | 保留的关键限定或待作者定夺 |
|---|---|---|
| <原词或句号位置> | <主语、条件、范围、否定或强度> | <无法判断时提供两条写法及各自含义> |

中英对照时可增加术语列。统计量、百分号、引用键和公式用可以逐字比较的形式保留。

## 方法来源

移植自 deepchat-platform-next `research-language-polishing` 的 `meaning-check.md`，并保留其 `language-polishing` 角色先交正文、轻改优先和不夸大语义的方法。
