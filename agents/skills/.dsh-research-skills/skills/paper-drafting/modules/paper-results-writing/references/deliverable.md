# 论文结果撰写与核数交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "paper-results-writing"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 可核对结果正文

<研究问题及样本 → 对照和结果 → 区间或描述性范围 → 竞争解释与限制。>

| 结果句或图表 | 数据版本与位置 | 分子与分母 | 单位/比较方向 | 独立单位/区间与出处 | 解释范围 |
|---|---|---|---|---|---|
| <句子> | <表、行、列> | <原数> | <基线→新方法> | <估计值来源> | <适用条件> |

按需附需统计复核的条目，标出希望估计的量与配对键。

## 方法来源

本地 `acl-benchmark-writing/references/writing.md`的结果段原则及 `acl-benchmark-writing/references/review.md` 的独立性、分母与配对转移核对。
