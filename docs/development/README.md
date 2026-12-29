# 开发文档索引

本目录收录模块设计、开发入口与历史报告。接手先读 [AGENTS.md](../../AGENTS.md)、[贡献约定](../../CONTRIBUTING.md)和[当前状态](../current-state.md)。

## 先读

| 文档 | 用途 |
| --- | --- |
| [框架总纲](../framework.md) | 平台方向、权限边界、记忆与协作的长期设计 |
| [未决问题](../open-questions.md) | 需要决定、核对或验证的事项 |
| [当前状态](../current-state.md) | 线上版本、契约、迁移与验证结果 |
| [项目日志](../project-log.md) | 按批次记录已完成、失败与遗留 |
| [路线图](../roadmap.md) | 产品与工程的后续顺序 |
| [产品首页](../../README.md) | 产品介绍、试用和公开下载入口 |
| [使用指南](../first-use.md) | 任务、资料和助理的现行入口 |
| [系统架构](../architecture.md) | 客户端、平台服务、工作台和数据的职责 |

改记忆、话题或助理行为前，先读框架与未决问题，再读对应模块文档；不要只读代码或旧报告。

## 协作与交接

- [新 AI 接手 prompt](project-handoff-prompt.md)：复制后补本轮任务。
- [协作交接历史](collaboration-handoff.md)：旧批次记录，只作历史参考。

## 开发与运维入口

| 工作 | 文档 |
| --- | --- |
| 开发桌面或 OpenIM 网页客户端 | [科研客户端](../../clients/openim/RESEARCH-CLIENT.md) · [贡献约定](../../CONTRIBUTING.md#检查) |
| 启动科研 API 与 worker | [API 开发](../../apps/api/README.md) · [本地 OpenIM 联调](../../deploy/openim/README.md) |
| 维护旧网页及其检查 | [旧科研网页](../../apps/web/README.md) |
| 更新接口或迁移 | [共享契约](../../packages/contracts/README.md) · [迁移与来源](../migration.md) |
| 核对广州生产服务 | [部署索引](../deployment/README.md) · [既有 OpenIM ECS 运维](../deployment/openim-ecs.md) |

## 现行模块说明

- 记忆与话题：[框架总纲](../framework.md)、[未决问题](../open-questions.md)。
- 任务链：[任务链 v1](../task-chain-v1.md) 的记录、读取、权限与当前边界。
- 群助理、个人助理和工作台的装配与权限见[助理规则与实际调用](assistant-rules.md)。
- 个人助理如何选择项目、推迟复查和保持安静，见[主动跟进验收](assistant-progress-acceptance.md)。
- 个人助理接续、权限和兼容数据见[权限核对](owner-permissions.md)与[个人偏好迁移](personal-preference-migration.md)。
- 从任务使用资料或进入工作台，先看[使用指南](../first-use.md)中的入口和[系统架构](../architecture.md)中的边界。

## 发布文档核对

在仓库根目录运行 `pnpm check:current-docs`，执行检查器的测试并离线比对首页、官网源码、版本说明和当前状态里的正式版及 Android 预览版下载信息。它以当前状态中的线上基线为准，允许开发分支先更新客户端包版本。

`pnpm check:content` 和 CI 均包含此项检查。它不连接线上服务，不能确认安装包实际可下载。改公开版本前仍要核对正式 Release 和下载入口。历史稿保留当时的版本号。

## 历史

[历史资料索引](../history/README.md)和[阶段报告](reports/README.md)保留历次开发背景及验收证据。另见[初期契约](contracts.md)与[科研聊天初期联调](research-chat-overall.md)。公开版本、部署源码和当前验证范围回到[当前状态](../current-state.md)。

[群助理治理](group-assistant-governance.md)、[原生文件与工作台首批适配](dsh-native-files-workbench.md)、[早期助理与任务入口](assistant-workbench-tasks.md)、[工作台任务工作区](dsh-task-workspace.md)及[工作台早期规则与记忆](dsh-rules-memory.md)保留各自当时的设计和受测范围。复用旧方案前先核对当前入口与调用方。
