# 论文主张与证据定位交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "manuscript-claim-evidence"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 一句话定位

<研究对象>在<可观察条件>下出现<可核对结果>，因此<限定范围内对实践的影响>。

| 主张 ID | 类型 | 稿件句与位置 | 直接依据与定位 | 最强反例或近邻 | 判定及可用句 | 最小补证 |
|---|---|---|---|---|---|---|
| C1 | 实证发现 | <摘要 §1> | <source ID、表、行列、条件、分母> | <可削弱主张的解释> | <支持程度和限缩句> | <待核对项> |

附一条证据可支持的最强比较，以及一条稿件目前无法支持的表述。

## 方法来源

原有 `research-writing-and-rebuttal` 的逐项证据映射与缺证标记，以及 deepchat-platform-next `scientific-writing` 角色的单段单论点原则。 并吸收本地 `acl-benchmark-writing/references/writing.md`中的最小受控比较与近邻反证方法。
