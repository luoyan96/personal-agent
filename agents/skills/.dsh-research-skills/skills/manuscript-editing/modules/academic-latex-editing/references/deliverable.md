# 学术 LaTeX 源稿编辑交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "academic-latex-editing"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 版本和构建

| 项目 | 值 |
|---|---|
| 当前稿件来源、主入口 | <版本、路径> |
| 现有构建方式 | <项目指定命令，或未取得> |
| 本轮修改范围 | <章节、图表和标签> |
| 产物实际状态 | <补丁/源稿/已编译 PDF/已查渲染> |

| 文件/位置 | 原值与改动 | 证据或请求 | 结果与日志定位 |
|---|---|---|---|
| <位置> | <改动> | <定位> | <构建与视觉查验> |

## 方法来源

本地 `acl-benchmark-writing/references/review.md` 的 PDF 验收流程和仓库 `research-writing-and-rebuttal` 的公式、术语及引用键守恒规则。
