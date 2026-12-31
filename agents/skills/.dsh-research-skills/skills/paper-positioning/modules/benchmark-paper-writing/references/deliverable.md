# 基准评测论文写作交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "benchmark-paper-writing"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 最小对照

<固定条件>，只改变<操纵项>。原指标把<两种行为>记为同一结果。新增<可观察记录>区分二者，并由<判分来源>验证。

| 构建层级 | 去重单位 | 冻结数量或关系式 | 与上层关系 | 来源及定位 |
|---|---|---|---|---|
| 工作流、变体、任务、运行 | <键> | <计数> | <复用/剔除/留出> | <版本、记录> |

| 贡献项 | 可核对证据 | 比较与分母 | 竞争解释 | 结论边界 |
|---|---|---|---|---|
| <新增测量或独立发现> | <source/定位> | <对象/条件> | <尚未排除> | <范围> |

## 方法来源

本地 `acl-benchmark-writing` 的 `writing.md`、`review.md` 和 `casebook.md` 提供最小对照、层级数目、独立终态与配对转移核对方法。案例数值、图和项目措辞不进入新稿。
