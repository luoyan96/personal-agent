# 论文投稿准备核查交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "paper-submission-check"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 投稿对象与状态

会议/期刊、年份、稿型/轨道、PDF 及源码版本、已检查或未取得的材料、就绪判定。

| 检查项 | 官方规则版本及章节 | 稿件/附件定位 | 状态 | 可验证修复或作者确认 |
|---|---|---|---|---|
| 页数、匿名、披露、源包、关键证据 | <官方链接/日期> | <位置> | <通过/需修/未核验> | <行动> |

按阻塞和一般问题列实际后果。单列人工披露确认人、提交材料清单和编译状态。

## 方法来源

本地 `acl-benchmark-writing/references/review.md` 的匿名源包检查、原有 `iclr-red-team/references/review-gate.md` 的当轮官方规则与严重度，以及 `research-writing-and-rebuttal` 的声明核对。
