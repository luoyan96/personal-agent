# 部署文档

| 场景 | 入口 |
| --- | --- |
| 查线上服务、客户端与数据库的版本 | [当前状态](../current-state.md) · [发布回执](../project-log.md) |
| 维护广州已有 API、worker 与 OpenIM 环境 | [广州运维说明](openim-ecs.md) |
| 演练 SQLite 增量迁移、备份恢复与回退 | [合成演练与切换说明](delivery-recovery.md) |
| 在独立新环境搭建服务 | [OpenIM 部署](../../deploy/openim/README.md) · [生产配置](../../deploy/openim/PRODUCTION.md) |
| 查询旧的试用环境 | [早期 ECS 说明](ecs.md) |

本目录其余文件保留发布时的命令、版本和核验结果。包括 AcceptCat 各版本、带日期的切换记录、早期个人助理部署和[邀请码注册](registration.md)。历史恢复命令、初始化步骤和旧迁移目标不能直接用于既有数据库。需要核对某次切换时，请同时查看[原始日志](../history/project-log-through-1.0.30.md)中该版本之后的修复。
