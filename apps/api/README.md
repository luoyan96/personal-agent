# 科研协作 API

`apps/api` 负责账号、会话、权限、任务、资料、记忆及科研协作记录。HTTP API 和 worker 是独立进程，分别使用 `api:start` 与 `worker:start`。当前接口为 `0.71.0`，最新 SQLite 迁移为 `057`。可执行定义和导出见[共享契约](../../packages/contracts/README.md)，线上运行版本见[当前状态](../../docs/current-state.md)。

## 本地启动与检查

从仓库根目录按[贡献约定](../../CONTRIBUTING.md#检查)冻结安装。以下顺序适用于隔离的本地库。先在各终端设置相同的 `DATABASE_PATH` 与 `BLOB_ROOT`，指向自己的 Git 忽略目录。`PORT` 默认 3100。需要客户端同源代理时设置精确的 `APP_ORIGIN`，例如旧网页开发的 `http://127.0.0.1:4174`，或 OpenIM 开发的 `http://127.0.0.1:4317`，并把客户端代理指向实际 API 端口。

```sh
corepack pnpm@11.21.0 install --frozen-lockfile
corepack pnpm@11.21.0 run build
corepack pnpm@11.21.0 run db:migrate
# 可选，仅在开发或测试库初始化合成账号
corepack pnpm@11.21.0 run db:seed
corepack pnpm@11.21.0 run db:credentials
# 各自使用配置一致的终端启动
corepack pnpm@11.21.0 run api:start
corepack pnpm@11.21.0 run worker:start
```

服务使用真实的密码、会话和权限检查。`db:credentials` 只将合成登录凭据写入私有本地文件，默认 `.runtime/test-credentials.json`，可用 `TEST_CREDENTIALS_FILE` 指定。浏览器通过同源 `/api` 访问服务。`GET /api/v1/health/ready` 核对 API 依赖状态。需要真实 OpenIM 回调及媒体互通时，使用[本地 OpenIM 容器联调](../../deploy/openim/README.md)。维护既有广州生产服务时使用[生产运维入口](../../docs/deployment/openim-ecs.md)。

共享代码按仓库要求跑 `pnpm run ci`，受影响的用例在 `apps/api/tests`。合成模型测试、Harness 构建和缺凭据边界属于默认检查。真实模型与实际 OpenIM 服务分别验收。检查授权来源或旧偏好兼容时，从[本人私聊权限](../../docs/development/owner-permissions.md)和[偏好迁移](../../docs/development/personal-preference-migration.md)开始。

## 历史变更

### 社区科研目录与后台每日同步

契约 0.25.0 引入登录后的社区目录和单项读取。配置、CLI 审阅、发布及已知限制见[社区目录同步](../../docs/development/community-catalog-sync.md)，实际启用状态由部署配置决定。

### 联系人与持续记忆（0.12.0 历史批次）

2026-10-04，本地共享契约 **0.12.0**、聊天协议 **1.2.0**、迁移 **014**。统一公开档案、创建专属 Agent、真人/私人 Agent 添加与同意、独立私聊及版本化私有/会话记忆已实现。ChatWorker 按当前授权实际读取档案和记忆，版本改变或撤权后取消过期输出；任务、材料、群成员资格与承接保持各自权限。接线及验证见[联系人接口](../../docs/development/agent-contacts-contract.md)、[后端实施](../../docs/development/agent-contacts-backend.md)和[总控整合](../../docs/development/agent-contacts-brief.md)。

该批次使用合成 ModelCall 验证新功能，真实网络调用未计入。[旧运行联调包](../../docs/development/b5a-handoff.md)与[旧 ECS 部署](../../docs/deployment/ecs.md)保留当时的环境记录。

### B1 collaboration API（历史）

从仓库根运行 `pnpm build`、`pnpm db:migrate`、`pnpm db:seed`、`pnpm db:credentials`、`pnpm api:start`。APP_ORIGIN 设置为前端精确来源；完整步骤、合成任务 seed、凭据准备和 API 示例见 [B1 联调包](../../docs/development/b1-handoff.md)。共享契约见 [contracts 0.2.0](../../packages/contracts/README.md)，[B0 架构](../../docs/development/b0-architecture.md)保留设计背景。

已实现健康、身份/会话、手工方案、任务/邀请/认领、开始、文本交付和验收。种子账号必须通过真实密码认证；readiness 503 表示依赖不可用，不回退演示数据。B2–B4 端点仍501，规划请求明确503 MODEL_UNAVAILABLE。

`pnpm check:b1` 使用两个独立服务进程、真实 HTTP 与同一文件 SQLite 验证 A1–A5；`pnpm check:b0` 保留基础检查；根 `pnpm run ci` 同时覆盖前端生产隔离和后端真实进程检查。未接入模型或 Harness，未部署。
