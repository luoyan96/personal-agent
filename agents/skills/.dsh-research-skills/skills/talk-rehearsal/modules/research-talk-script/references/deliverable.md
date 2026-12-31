# 科研演讲稿与时长压缩交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-talk-script"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 逐页讲稿

总预算 <分钟>，讲述 <分钟>，过渡/停顿 <分钟>，问答 <分钟>。时间依据 <试讲/语速估算>。

| 页号 | 主句及证据定位 | 口播稿与过渡 | 单页秒数 | 累计秒数 | 可移备份细节 |
|---|---|---|---:|---:|---|
| <页码> | <限定的观点> | <可口述稿> | <预算> | <累计> | <去处> |

附试讲偏差、保留的关键反例和局限位置。

## 方法来源

deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明的按真实口述节奏调整方法及《科研 Skill 与提示词索引》的逐页计时、过渡和备份规则。
