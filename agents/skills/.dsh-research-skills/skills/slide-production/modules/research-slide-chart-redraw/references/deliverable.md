# 科研汇报图表重绘交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "research-slide-chart-redraw"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 重绘规格

重点比较、受众、画幅、图类型、轴名称与单位、刻度、原始数据版本、编辑方式、渲染状态。

| 系列与类别 | 原始列/单元格 | 原始值与单位 | 转换和显示精度 | 区间与含义 | 缺失状态 |
|---|---|---|---|---|---|
| <系列> | <source/行列> | <值> | <单位和倍率> | <CI/SD/未给> | <缺失/不适用/非零> |

记录图注与旁白提示。附内容稿、可编辑源对象或预览的实际可用路径。

## 方法来源

deepchat-platform-next `research-presentation` 的 `slide-brief.md` 与同名角色工作说明的可编辑图表与来源原则。重绘保留数值、单位及无法还原的值，沿用《科研 Skill 与提示词索引》的图表重绘提示。
