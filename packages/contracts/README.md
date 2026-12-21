# 共享契约

当前 HTTP 契约为 `0.71.0`，服务端配套 SQLite 迁移 `058`。协议版本由 [models.ts](src/models.ts) 的 `contractVersion` 给出。路由和接口类型以 [routes.ts](src/routes.ts) 和各模块 Schema 为准，部署中的版本见[当前状态](../../docs/current-state.md)。

- [HTTP 协议](protocol.md)记录会话、权限、版本、幂等和端点规则，含 0.69.0 的[本人话题整理只读检查](protocol.md#个人助理话题条目)及 0.68.0 的[课题组任务树](protocol.md#课题组任务树)。
- [OpenAPI 3.1](openapi.json)和[请求、响应及合成样例](examples.json)由同一组定义导出。改契约后从根运行 `pnpm build` 和 `pnpm contracts:export`，用 `pnpm run ci` 检查导出与测试。
- workspace 内部使用 `workspace:*`，桌面客户端从固定的 `link:` 路径读取构建包，按[桌面准备顺序](../../CONTRIBUTING.md#检查)操作。Schema 检查数据形状，服务端仍负责资源授权和事务语义。

## 历史变更

下方保留旧版本的协议变更与受测范围。当前接口与兼容入口以路由定义及协议为准。

### 历史契约 0.61.0

个人、课题组和科研项目增加分域 Markdown 记忆读取与版本化写入。详见 [分域记忆](protocol.md#分域-markdown-记忆)。

## 历史契约 0.60.0

个人助理在本人明确委托生成文件后，使用同一项个人任务交接桌面科研工作台。`GET /api/v1/me/workbench-jobs` 返回本人待领取或可恢复的任务与请求 ID。个人任务详情携带 `X-AcceptCat-Workbench-Jobs: jobs-v1` 时返回 `workbenchJob`。桌面沿用工作设备领取和执行回执，将文件归档到该任务范围，并通过原任务成果接口提交。本人通过任务验收确认完成。数据库沿用迁移 052。

## 历史契约 0.59.0

工作台「助理推荐」增加账号作用域内的读取和手动 arXiv 检索接口，配套迁移 052。详见 [工作台论文推荐](protocol.md#工作台论文推荐)。

## 历史契约 0.57.0

Android 个人助理主动消息推送新增设备绑定与解绑接口，使用登录会话及安装级代次保护账号切换。迁移 050 保存设备绑定，051 保存派发队列。设备接口及 Android 收到通知后的处理见 [HTTP 协议](protocol.md#android-个人助理通知)。

## 历史契约 0.53.0

0.53.0 支持个人 Agent 的免费咨询。所有者通过 `GET/PATCH /api/v1/chat/contacts/{id}/consultation` 查看和修改策略，默认关闭。开放后，访客可直接发起文字私聊，由访客自己的默认模型处理。关闭后停止新的咨询和未完成回复，访客可继续查看自己的历史。迁移 043 撤回旧的个人 Agent 好友关系。聊天协议为 1.15.0。

0.52.0 允许 `closed` 话题恢复。`POST /api/v1/me/assistant-topics/{id}/resume` 接受 `paused` 与 `closed`，恢复时暂停该助理当前的 `active` 话题，仍只有一个 `active`。`closed` 的 `allowedActions` 从空改为 `['resume']`；`closed` 仍不可编辑、不进入注入。响应形状与 `allowedActions` 枚举不变，无数据库迁移。

0.51.0 新增个人助理话题记忆的七个路由（`/api/v1/me/assistant-topics` 列表、详情、创建、更新、关闭、恢复与历史），配套迁移 041。话题按 owner 与 personal_agent 归属，不绑会话；正文固定六段，标题 60 字、摘要 300 字、正文 4KB、notes 10 条。偏好仍由 `personal_memories` 权威，助理笔记仍由 `assistant_memories` 权威，本版不改这两处，也不改聊天协议 1.14.0。七个路由均已实现。

0.50.0 新增本人持续项目的结构化模型输出与持久执行（迁移040），以及按确切消息读取宿主写入的项目通知元信息 `GET /api/v1/chat/conversations/{id}/messages/{messageId}/project-notice`。普通消息返回null；只有本人获准的实际服务通知返回项目、个人任务和通知类型。原ChatMessage、ChatMessageDetails和聊天协议1.14.0保持原形状。新桌面端凭该独立读取展开项目问题和结果并打开真实任务；0.49后台不支持该读取时保留普通通知，按当前账号会话缓存一次404，不轮询旧通知。旧客户端仍能读取原服务消息，但新的展开呈现需要配套客户端更新。

## 历史契约 0.25.1

0.25.1 兼容新增本人模型密钥的独立脱敏预览 `GET /api/v1/me/model-configurations/{id}/key-preview`，返回配置ID/版本和首尾片段；中间固定八个遮罩字符。短Key只返回首尾各2位，较长Key各4位；不返回完整密钥或密文，不写业务回执，不调用模型。现有个人模型配置响应保持不变，旧客户端严格Schema继续兼容。无数据库迁移；旧后台不支持新预览时，新客户端保留“已保存”并明确预览不可用，不虚构首尾。

## 历史契约 0.13.1

0.13.1 统一账号输入：导出 `AccountUsername`、`AccountPassword`、`RegistrationCode`。用户名和注册邀请码只去除首尾空白；用户名仍是区分大小写的 1–100 个 ASCII 字母、数字、下划线或短横线，不折叠 Unicode 身份。密码至少 8 个字符、无复杂度或字段长度上限，原样保存用于密码散列；HTTP/维护入口的整体请求上限保留。注册、登录及维护建号/重置密码使用同一规则，错误只返回安全的提示。没有新增路由、权限或数据库迁移；IM 桥协议仍为 1.0.0，迁移仍为 015。

0.13.0 新增真实 OpenIM 身份、会话和群映射、受控手动组群/邀请及授权科研消息指针。普通聊天与媒体不默认派发 AI；科研会话、联系人同意、群加入与任务承接仍由科研 API 授权。见[后端桥接报告](../../docs/development/openim-bridge-backend-report.md)。

0.12.0 新增人/Agent 公开档案、真实添加关系、专属 Agent、AI 私聊和版本化记忆；聊天协议 1.2.0，30 条 CHAT1 路由。接线及范围见[联系人接口](../../docs/development/agent-contacts-contract.md)，服务结果见[后端实施](../../docs/development/agent-contacts-backend.md)。

0.11.0 新增每成员每会话的持久已读游标、当前授权未读计数与置顶偏好，以及 direct 对端标题投影。聊天协议 1.1.0 明确真人群成员与个人 agent 授权的独立浏览器历史边界。字段、操作及兼容影响见[会话状态接口](../../docs/development/research-chat-viewer-state.md)。

新增 CHAT1 联系人、个人/双人/群会话、消息与明确 @、后台模型状态、受控动作、群邀请及撤权类型与 17 条已实现路由；现有业务服务继续使用原权限与状态。AgentTurn 增补原预算、剩余预算与可执行操作；其他成员个人 agent 需 owner 分别授权后在指定群问答。见[聊天契约及修订](../../docs/development/research-chat-contract.md)。

## 契约 0.9.1

新增实验室负责人专用的 `GET/PATCH /api/v1/labs/{id}/ai-settings`。读取只返回启用状态、模型、版本和密钥是否已配置；保存接口接收新 Key 但响应不回显，原请求重试使用独立回执。非负责人无权配置，跨实验室访问返回 404。AI 调用还受平台总开关约束。0.8.0 以下为历史说明。

## 契约 0.8.0

新增实验室管理员会话标记，以及管理员查看、创建、撤销注册码的同源接口。管理员身份由服务端确认，创建接口返回一次性原码；普通成员无权调用。见[注册说明](../../docs/deployment/registration.md)。0.7.0 保留为历史基线。

新增 B5b `POST /api/v1/auth/register`，以有限期、有限名额的邀请码加入既有实验室并设置个人账号；严格 Origin、原请求重试和普通成员权限。注册成功不创建会话，继续走既有登录入口。数据库迁移新增 009，恢复时撤销邀请码。见[注册说明](../../docs/deployment/registration.md)；0.6.2 及以下说明保留为历史。

## 契约 0.6.2

共同修复新增 taskSamples：在当前任务权限下分页找回本人的样例授权记录，返回状态/版本/允许动作，失效或撤回片段不返回正文。见 [联调说明](../../docs/development/b4a-handoff.md)。不扩大维护者权限；以下旧版本保留为历史。

# Shared contract 0.6.1

B4a当前契约、服务动作和来源绑定见 [B4a联调包](../../docs/development/b4a-handoff.md)。B4b仍不可用。B3历史状态见文末。以下 B1—B2b 段落保留升级历史，其中“尚未实现/不可用”描述仅适用于各自历史版本；当前 B3 端点已实现，B4 仍不可用。

B2b 0.4.0 契约先行：变更、依赖影响、退出/撤权和附件；兼容与迁移说明见 [B2b 联调包](../../docs/development/b2b-handoff.md)。服务状态以最终阶段报告为准。

B2a 升级 0.3.0，已实现本人草案分页、真实 overview/actionItems、授权承诺与 availability；新增共享快照语义及兼容字段。完整接口/错误/兼容影响见 [B2a 联调包](../../docs/development/b2a-handoff.md)。尚未实现的 B2b/B3/B4 路由继续 501（规划返回 MODEL_UNAVAILABLE）。下段为 B1 历史变更。

B1 从 0.1.0 升级为 0.2.0。`TaskSummary.pendingInvitation` 是必填可空字段（仅当前受邀者得到 id/version/scope/schedule）；摘要 allowedActions 增加 decide。`Health.checks.authentication` 改为 ok/unavailable/not_checked；增加 409 INVALID_STATE。B1 路由已实现；B2–B4 仍不可用，规划请求只返回 MODEL_UNAVAILABLE。Task、Plan、Assignment、Deliverable 与看板状态形状保持不变。严格使用旧 0.1.0 Schema 的客户端需整体升级包并重新生成样例，不能只复制新字段。

唯一可执行定义：[models.ts](src/models.ts)、[routes.ts](src/routes.ts)。面向前端的静态文件：[OpenAPI 3.1](openapi.json)、[合成请求响应与场景](examples.json)。协议规则：[protocol.md](protocol.md)。每个路由有 method、path、stage、implemented、request、response、status、rule；request/response 是可直接 parse 的 Zod Schema。

```ts
import { routes, taskColumns, contractVersion } from '@research-agent-platform/contracts'
import type { RequestFor, ResponseFor } from '@research-agent-platform/contracts'
import { fixtures } from '@research-agent-platform/contracts/fixtures'

const demo = fixtures.blockedTask.schema.parse(fixtures.blockedTask.value)
const column = taskColumns[demo.data.status]
const request: RequestFor<'claim'> = {
  params: { id: 'task_claim' }, query: {},
  headers: { 'Idempotency-Key': 'synthetic_command_0001' },
  body: { expectedVersion: 1 },
}
routes.claim.request.parse(request)
// B1 client: ResponseFor<'claim'>. Add authenticated Cookie, Origin, X-CSRF-Token at the HTTP layer.
```

`pnpm build && pnpm contracts:export` 更新 JSON；`pnpm check:b0` 校验样例及服务；根 CI 检查生成文件未漂移。前端引入 workspace 包时使用 `workspace:*`，等待契约提交集成后再安装，不复制 Schema。fixture 子入口只用于明确标识的开发演示，不在生产 API 中导入。样例声明 synthetic=true 与 contractVersion；privateCapabilityOwner 与 privateCapabilityOther 是不同读取者的合成投影，并非权限实现证据。

语义 refine 在 Zod 中执行；JSON Schema/OpenAPI 无法表达所有跨对象约束（授权、环、版本、日期来源等），服务仍需事务规则验证。生成结构样例仅演示形状，核心行为场景是 examples.json.scenarios；两者均通过同一 Schema。二进制下载的结构样例是字节 120（文本 x），线上使用 binary body，不是 JSON 包装。

受邀者从 tasks(scope=mine) 或 task 获取 invitationSummary：用 pendingInvitation.id 作 decision 路径参数；pendingInvitation.version 作 expectedVersion；摘要 version 作 expectedTaskVersion。接受后重新读 task 得到完整详情；拒绝后该摘要不再可见。操作者始终来自会话，不能在正文添加 actorId。


## B3 · 0.5.0

Versioned adaptive replies, planning intents, durable public execution and evidence candidates use the same exported Schema/route definitions. See [B3 handoff](../../docs/development/b3-handoff.md). Run success is not task completion. Unknown usage is null. New `execution_attention` action items require exhaustive client handling; regenerate clients from openapi.json. G4 routes remain explicitly unavailable.
