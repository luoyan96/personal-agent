# 审稿意见逐条回复交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "paper-rebuttal-response"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 意见矩阵

| 编号及原文位置 | 子问题 | 状态 | 行动和优先级 | 正文旧/新定位 | 证据或缺口 |
|---|---|---|---|---|---|
| R1.1a | <可单独回答的问题> | <已改/拟改/验证/保留> | <动作> | <节和行> | <结果来源> |

## 回复稿

**R1.1a** <简述理解>

<给结论、真实支持和已实施的改动位置；待验证内容保留状态。>

## 方法来源

原有 `research-writing-and-rebuttal` 的 response matrix 和 deepchat-platform-next `paper-revision` 角色的分歧、状态判断与正文核对。
