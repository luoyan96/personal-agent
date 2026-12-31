# 科研 PPT 质量检查交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-deck-quality-check"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 检查范围

文件、版本、页数、输出设备假设、渲染方式、检查过的页面和当前不可验证项目。

| 严重度 | 页/对象 | 实际问题与证据定位 | 展示后果 | 最小修复 | 复检查验与状态 |
|---|---|---|---|---|---|
| <阻塞/主要/细节> | <页与对象> | <截图或来源ID> | <影响> | <修复动作> | <判据> |

| 维度 | 已验证的范围 | 待验证 |
|---|---|---|
| 图表数据、渲染、原生对象、备注和链接 | <核查结果> | <缺口> |

## 方法来源

deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明的实际渲染与区别源文件/成品原则。模板样例结构检查提供原生对象与嵌入图片混排的复查场景。
