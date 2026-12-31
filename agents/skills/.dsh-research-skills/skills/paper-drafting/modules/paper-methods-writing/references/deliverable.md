# 论文方法与可复现说明交付模板

保存为项目 Artifact 时使用下方元数据。将占位值替换为真实信息，缺失证据在正文标为待确认。

```yaml
---
artifact_id: "<稳定 ID>"
project_id: "<项目 ID>"
type: "paper-methods-writing"
created_at: "<ISO-8601 时间>"
sources: []
status: "draft|complete|blocked|needs_more_research"
schema_version: "1.0"
---
```

## 方法稿

### 输入、符号与输出

| 符号或数据项 | 含义、类型、单位与维度 | 来源定位 |
|---|---|---|
| <x> | <定义> | <版本、文件、行或键> |

### 执行、实验设置与测量

<写清顺序、前置条件、分支、输出及适合移入附录的细节。>

| 步骤或参数 | 文稿 | 实现默认 | 实跑值与位置 | 对复现影响与待确认 |
|---|---|---|---|---|
| <项目> | <位置> | <版本和定位> | <配置/运行定位> | <风险> |

## 方法来源

原有 `research-writing-and-rebuttal` 的逐项证据映射与缺证标记，以及 deepchat-platform-next `scientific-writing` 角色的单段单论点原则。 方法细节采用本地 `acl-benchmark-writing/references/writing.md`中的构建顺序与有效可比性设置，并吸收《科研 Skill 与提示词索引》的实现和文稿冲突核对。
