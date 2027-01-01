# 初始迁移记录

## 1.3.0 第六批后续工作（开发分支）

接口 0.88.0。在 083 后执行 [084](../apps/api/migrations/084-outcome-continuation.sql)，分别存储本人确认的投稿记录和关联后续任务。记录绑定归档、本人、稿件版本与指纹。已选实验依据按版本引用，原件权限仍需复核。迁移不会从验收、上传或归档推断投稿，也不会创建后续任务。

升级前备份数据库和文件存储。升级后检查迁移历史和外键、既有账号与归档读取、两类新记录初始为空。回退时恢复对应版本的数据库和应用程序。

## 1.3.0 第五批资料、方法与成果（开发分支）

接口 0.87.0。按序应用 [081](../apps/api/migrations/081-learning-document-index.sql)、[082](../apps/api/migrations/082-learned-skill-versions.sql)、[083](../apps/api/migrations/083-outcome-evidence.sql)。分别建立资料与来源索引、方法版本与选用记录、成果关联与修订证据。旧资料只有摘录摘要时保留独立来源，兼容客户端重新扫描后才按完整摘要去重。原件不会随迁移上传。旧归档不因升级自动共享或获得学习权限。

升级前备份数据库和文件存储。验证迁移后外键、原有成员、未完成的学习任务及历史归档读取。回退需匹配原版本和备份，避免对已写入新数据的库直接删除列。

## 1.3.0 第四批协作数据（开发分支）

接口 0.86.0。按顺序执行 [078](../apps/api/migrations/078-group-discussion-organization.sql)、[079](../apps/api/migrations/079-team-project-collaboration.sql)、[080](../apps/api/migrations/080-research-handoffs.sql)。新增讨论授权、草案和邀请批次，项目与任务、群、成果的引用和个人查看位置，以及研究记录与项目交接快照。原有群默认不自动整理，不回填历史邀请或重新分派已有任务。新增功能要求服务端支持相应接口。旧服务端不能直接使用新迁移的数据库。

## 科研方法目录

2026-12-31 对照 [dsh-research-skills 的 8a06028](https://github.com/luoyan96/dsh-research-skills/tree/8a06028354601baca7546ded2c6e0ba4fadb38bb) 与本体 `21328720`。上游 7 类、27 个科研入口下有 70 个专项，其中 18 个沿用本体的方法名。原名直接指向相应专项，保留旧版安装和手选所需的包。剩下的 `task-decomposition` 单列为通用任务拆解。上游助手分类仅用于组织方法，不新增角色，也不迁入其关键词路由脚本。

随版本分发的科研方法提供一般工作步骤。资料库中的模板、范文和学习结果仍受原有访问范围约束，不能凭方法名获得原件、工作区或工具权限。

## SurfCore 交流设计参考

2026-11-28 参考 SurfCore 在 `0ce8580048d3dddb21860114edb8b115d5d79d1e` 的分层人格、对话收尾与贴图适配设计。DeepChat 在现有角色包中保留稳定的科研同伴身份，按本人私聊、访客咨询、群聊切换交流提示；贴图沿用大肥鱼现有素材和校验链路。交流规则独立编写，沿用 DeepChat 的权限、上下文和消息协议。[角色设计](https://github.com/Mieksido/surfcore/blob/0ce8580048d3dddb21860114edb8b115d5d79d1e/docs/guides/CHARACTER_PERSONA.md) · [对话收尾](https://github.com/Mieksido/surfcore/blob/0ce8580048d3dddb21860114edb8b115d5d79d1e/docs/guides/PURPOSE_OUTREACH.md) · [贴图适配](https://github.com/Mieksido/surfcore/blob/0ce8580048d3dddb21860114edb8b115d5d79d1e/docs/guides/MODULE-CORE-B.md)

2026-11-29 的科研同伴调整进一步参考了同一版本的主动交流设计。在 DeepChat 中，交流目的来自本人私聊提供的线索，由现有话题整理流程提出，站内问候服务负责判断何时投递。人格与科研示例由本项目编写。账号记忆由后端管理，手机和桌面端使用同一套状态。

2026-11-18 产品显示名由 AcceptCat 更名为 DeepChat。账号及本地数据继续使用原 Electron 数据路径，NSIS appId、GUID、更新源及缓存目录沿用原身份。更名兼容处理和验证范围见[交接记录](development/deepchat-branding.md)。

2026-10-28 新增 Windows 本地 DSH 试用页面。安装包不迁入 DSH 本体，运行时通过用户安装的 0.2.1-rc.3 官方命令入口调用。适配代码位于 integrations/deepseek-harness/desktop，客户端只负责沙箱容器、主窗口权限、菜单与状态。复用已锁定 core-js 3.49.0 并保留许可，用于兼容 AcceptCat Electron 22；原 OpenIM ABI、后台接口、共享包和 Skill 均未变更。DSH_HOME 独立保存在本机 AcceptCat userData，不迁移用户已有 DSH 数据。详见[试用说明](development/local-dsh-page.md)。

日期：2026-09-20。方式：从干净的本地源仓库按文件选择性迁入，建立新的单仓库初始提交；未导入完整 Git 历史。原始提交可通过下面的链接追溯，旧仓库未改动或删除。

| 来源 | 原始提交 | 新位置 |
|---|---|---|
| [dsh-research-plugins](https://github.com/luoyan96/dsh-research-plugins) | [42bbeffd85ff76893d59d30080efebd7d7dbd92c](https://github.com/luoyan96/dsh-research-plugins/commit/42bbeffd85ff76893d59d30080efebd7d7dbd92c) | `packages/research-core`、`integrations/deepseek-harness` |
| [dsh-research-skills](https://github.com/luoyan96/dsh-research-skills) | [5cd8a6a4940648bc3679a526da04fa722964c171](https://github.com/luoyan96/dsh-research-skills/commit/5cd8a6a4940648bc3679a526da04fa722964c171) | `agents/skills`、`agents/templates`、`evaluations` |
| 本次产品讨论 | 2026-09-20 产品规划 v0.1 | `docs/product-plan.md`，链接和工程状态说明已适配本仓库 |

## 本次调整

- 从 Harness 插件中提取平台可独立使用的对象与存储逻辑。
- 完整十项 Skills 作为唯一内容来源，移除新代码对旧六项精简正文的依赖。
- 新增 Skill 打包与加载，随包保留相对引用文件。
- 修正成果 ID 重复时先覆盖正文再报错的问题，补充原内容不变的回归验证。
- 同一存储实例的项目创建进入写入队列，避免与创建后保存成果相互覆盖索引；复用项目时统一进行 schema 检查。
- 补充跨盘绝对路径检查。当前文件存储仍不声明跨进程事务或针对恶意本地文件系统的隔离。
- 添加可独立运行的基础检查、演示和协作说明。

## 有意保留为后续参考的内容

科研桌面原型中的固定连接状态、占位成果、未接通的创建项目页面没有迁入。外链门户、主题、桌面壳和第三方任务面板也没有直接合并进平台，以免引入未验证界面和额外依赖。之后按真实任务与交互需要单独选择复用。

未迁入上游 Harness 源码、node_modules、已有构建产物、私有科研文件、运行数据库、API key 或发布凭据。旧 npm 自动发布流程也没有迁入；本仓库两个包及适配包都标记为 private。

## 已观察到的依赖问题

原插件依赖本机相邻 Harness 目录。尝试替换为公开依赖时，原 `0.1.0-rc.5` 工具包不可取得，公开 `0.0.1-rc.1` 的安装又因缺少 `@deepseek-ai/dsh-type-meta` 返回 404。当前以基础包独立开发、适配源码待验证处理，详见[适配说明](../integrations/deepseek-harness/README.md)。

新平台已迁入模块的后续维护以本仓库为主。旧仓库可保持既有用途，后续是否归档或改变发布来源单独决定。

## 2026-09-21 F0 前端

在独立 worktree 中从共享文档提交 ed36ac6 新建 apps/web，不迁入旧探索前端或 Harness 源码。按现有 01/08/09 设计图实现 TypeScript + Vite 三页预览；品牌小图裁自 01-entry.png，图标通过官方 Phosphor 依赖消费。未采用包含发布配置的通用演示模板，遵守本仓库 pnpm workspace 和只做 F0 的范围。展示投影与最终服务契约分离，生产不能启动 fixture 模式。

## B3 持久执行（2026-09-30）

共同基线 98bef3bbab897b7d27b1507cb0c557299dab56b6，新增 006-execution.sql，不修改 001—005。规划/运行/尝试队列与通知 outbox 分离；官方 Harness 0.2.0-rc.1 的受限 LlmRuntime 组合纳入默认 workspace，旧六工具插件不接团队权限。安装成功，真实模型目前因凭据缺失未验证。升级与配置见 [B3 联调包](development/b3-handoff.md)。


## B4a · 007授权结论与方法维护

共同G3基线后只追加007，不改001—006。保留既有capability.version配置代次，导入不可变legacy_b3方法v1，不伪造发布；为旧运行追加methodVersion/configurationGeneration等元数据。结论修订、递归派生依赖、公开片段授权及方法事件另表保存。真实B3旧库重复升级和原表逐行保留已验证。细节、校验和与启动见 [B4a联调包](development/b4a-handoff.md)。不覆盖别人数据库、不重置旧数据。

## 008：小组维护与恢复

新增account_controls及maintenance_audit，不修改001—007或业务承诺；既有账号维护版本初始化为1。API契约保持0.6.2。升级前停写备份；本版备份工具支持已知G4a迁移前缀，恢复仅到新目录并使旧会话/未结束运行失效。命令、审计、密钥保管与恢复验证见[B5a联调包](development/b5a-handoff.md)。

## 2026-10-04：OpenIM UI 采用与会话状态

用户选定 OpenIM 聊天客户端并授权采用可用源码。上游完整参考仓库保持独立；实际适用的 UI 模块从 `openimsdk/openim-electron-demo` 提交 `62d7ca7b12e91144b315f36c8ebd1d9e0457a352` 移植到当前 Vite/TypeScript 应用，逐文件源路径、使用位置和修改说明见 [来源清单](../apps/web/third-party/openim/ORIGIN.md)。保留原 LICENSE 和 README 许可声明；未把依赖整套 React/Electron/IM SDK 的模块伪装成当前服务的已接通能力。用户后续沟通商业授权，当前来源记录不声称取得商业许可。

科研账号、实验室、任务、材料、worker 与 DeepSeek Harness 继续由现有权威服务管理。契约升级 0.11.0、聊天协议 1.1.0，迁移 013 只新增每真人成员的已读游标与置顶偏好，不改 001—012。会话标题及未读数由当前成员投影，不写入共享历史。旧会话已读游标从 0 开始，不推测旧消息已读。本人 agent 的群授权与真人阅读群历史分别确认，详见 [会话状态接口](development/research-chat-viewer-state.md)。

## 2026-10-04：014 联系人档案、添加关系与持续记忆

在上述 OpenIM UI 基线上追加 `014-agent-contacts.sql`，不修改 001—013。契约 0.12.0、聊天协议 1.2.0。新增版本化公开档案、私人 Agent 添加请求与授权关系、私有/会话记忆及不可变修订记录；新增 Agent 使用稳定联系人 ID，本人唯一协调 Agent 仍由服务约束。已有 013 真人私聊双方补为已同意关系，新真人或他人私人 Agent 则通过明确申请和同意建立关系。联系人授权、群成员资格和任务承诺分别管理。

模型上下文按当前身份和会话权限读取档案与有效记忆，使用上下文指纹阻止版本过时或撤权后的输出落库。创建 Agent 仅设定现有实验室模型上的身份、性格和记忆，不导入任意私人工具或整套 OpenIM Server/SDK。接口、权限和后端证据见[联系人接口](development/agent-contacts-contract.md)及[后端交付](development/agent-contacts-backend.md)。

总控以旧合成预览库创建独立 SQLite 快照后重复迁移两次，原有 59 张表逐表行数和内容散列均保持一致，旧真人私聊关系兼容保留；另用真实 HTTP 和文件 SQLite 核对进程重启后的身份、关系、会话和记忆持久性。数据库、账号与运行日志留在 `.runtime`，不提交到 Git。该升级目前仅在本地整合和预览执行；生产仍为迁移 012，未自动升级。

## 2026-10-04：完整 OpenIM 客户端与 015 身份桥

根据用户新的重建要求，同一固定上游提交的完整 React/Electron 源码进入 `clients/openim`，保留原许可、资源及构建结构，[来源](../clients/openim/ORIGIN.md)和 [科研修改说明](../clients/openim/RESEARCH-CLIENT.md)独立记录。客户端使用 pnpm 10.28.0，科研平台保持 pnpm 11 workspace；依赖、安装包、运行数据和验收账号不迁入版本库。

追加 `015-openim-bridge.sql`，不改 001—014。契约 0.13.0、IM 桥 1.0.0。新增稳定 IM 身份、会话映射、Token lease、回调去重与持久消息 outbox；既有科研成员、同意、材料、任务、运行、交付和验收仍是权威事实。科研消息只同步可重新授权的定位指针，旧私人消息不回填 outbox。升级和撤销细节见 [后端交接](development/openim-bridge-backend-report.md)。

服务配置改编自固定 `openim-docker`；固定 OpenIM Server 源码提交增加发送身份与可信回调上下文补丁，源码来源和原许可见 [服务构建说明](../deploy/openim/server/README.md)。本地实际 HTTP/SQLite 验收包含重启持久化与独立入群授权；真实 IM Server/SDK 消息和媒体须在实际服务环境另外验收。生产当前未迁移到 015。


## 2026-10-06：聊天附件阅读

契约0.16 / chat1.5新增文件元数据与读取范围，SQLite仍迁移016。固定pdf-parse2.4.5 Apache-2.0及其锁定依赖用于隔离正文提取，来源见NOTICE.md；不复制上游Harness源。OpenIM仍负责文件消息，科研私有request_json保存提取正文，旧严格持久消息/turn格式保持兼容。默认4000/90不变，DS普通文件聊天通过固定官方provider公开off配置生成正文，max-tokens截断保留用量并失败，不自动重试。具体源码、部署、证据与回退见统一状态及文件聊天交接。

契约 0.64.0 增加 UTF-8 HTML 附件解析，SQLite 沿用迁移 053。HTML 原件沿用既有的私聊原件存储和摘要校验，聊天仍以 `text/plain` 投影提取的正文元数据，保留原始文件名和摘要。桌面通过 `originals=chat-v2` 接收 HTML 原件，旧桌面仍可领取既有格式。解析器来源见 NOTICE.md。

## 2026-10-08：个人桌面协作工作区

019定时记录与020社交工作区依次显式升级，不改001–019既有checksum。020新增四表/三索引，旧019所有表行hash保持；独立social_groups标记限定跨个人空间关系，不扩大旧科研group/plan/task/材料ACL。API/worker同步契约0.21/chat1.10，持久turn仍沿request_json扩展，不改变旧严格消息格式。回退不能只换旧镜像或恢复旧库覆盖新写入，应保持schema20兼容并停新流程。功能与部署顺序见[桌面协作交接](development/desktop-social-workspace.md)。

## AcceptCat 名称与工程延续（2026-10-08）

用户确定当前产品继续使用AcceptCat名称，近期聚焦中国科研工作者，本人及学生先持续使用约半年。当前OpenIM桌面、研究核心、任务后台与Skill模块继续沿用；没有新建替代工程或删除旧探索目录。

本机已查看的来源包括：根目录《科研智能体平台产品规划-v0.1.md》、dsh-research-desktop、dsh-research-skills、research-agent-portal，以及designs/research-agent-platform-v1.1。早期规划中的课题组先用、持续背景、成员独立接手与当前科研方向衔接；既有研究核心和技能迁移来源仍按本文固定提交记录。旧桌面和门户只作为对应需求的实现参考，没有整包合并，也未发现并认定某一旧目录是完整AcceptCat成品。

0.6.1本地桌面品牌候选统一AcceptCat显示名、Windows安装文件和快捷方式。保留appId `com.acceptcat.researchwechat`、package.name `research-wechat-openim`、默认用户数据身份及GitHub `luoyan96/personal-agent`更新源。更新资格同时识别旧ResearchWeChat和新AcceptCat卸载程序；历史版本名、来源声明和许可不改写。范围与验证见[品牌调整](development/acceptcat-branding.md)。

## 2026-10-09：OpenMuse风格的Windows界面

0.8.4 根据用户指定的 `E:/acceptcat/frontend/public`，将两张既有白猫书桌/书房场景原样用于登录、注册、服务连接和启动页，保留 0.8.3 橘猫应用图标。旧项目 README、素材 registry、productScope 及论文/绘图/任务工作区模块作为科研方向参考；本批没有合并旧本地认证或尚未接通的功能。实际素材来源与散列见 [ORIGIN](../clients/openim/public/assets/acceptcat/ORIGIN.md)，认证协议、SDK 和服务身份继续沿用。

另行的0.8.3桌面图标调整仅沿用用户明确指定的Catnap蜷睡橘猫：从本机旧安装程序图标组1提取完整ICO，保留透明像素和七档尺寸。没有合并或启动旧Catnap工程。AcceptCat的appId、数据目录、更新源、账号和服务沿用，具体来源和验证见[图标交接](development/acceptcat-cat-icon.md)。

0.8.0基于0.7.0科研规划，研究OpenMuse固定提交 `1ac68f3909f2478ab6280883f1ab5ea65eb5719d` 的React Native/Expo界面，将主题和布局模式适配到当前React DOM/Electron。原生OpenIM SDK、科研API、账号关系、计划/任务存储、更新源和Windows数据身份保持；没有引入第二套账号/IM/数据库，也没有安装CopilotKit Intelligence、AG-UI或A2A运行时。上游MIT保留在客户端public静态资源，已有客户端许可仍独立适用。

聊天变为浅色导航、可收起列表、居中正文与浮动输入区；工作台和其他桌面页采用同一token。差异、概念到实际截图的检查和验证边界见[桌面UI交接](development/openmuse-desktop-ui.md)。本地安装候选与公开发布/云端分别记录，不因生成安装包而部署服务器。

## 2026-10-10 科研能力中心第一阶段

沿用现有 OpenIM / 科研账号 / API / worker，在 Windows 0.10.0 加入科研场景能力分类、六份私人文字 Agent 配置、资料集合、不可变来源版本与原件、当前权限检索、Agent 资料绑定和聊天来源片段回执。migration 022 仅新增资料库对象；旧 migration checksum 保留。本机 Skill 导入扩展为完整原件与素材保存，文字授权仍沿用旧合同，原件不会自动上传或共享。

paper-framework-figure-studio-pro 固定修订仅在 Git 外测试完整包往返，没有复制整库到项目或执行其脚本。后续专业知识包、视觉检索、真实科研工具执行与评估尚未实现。受测范围与精确部署见 development/research-capability-center.md 和 current-state.md。

## 2026-10-12 社区科研工具目录

仅增加公开来源的中文审阅元数据，固定K-Dense-AI/claude-scientific-writer的529b9f73与54yyyu/zotero-mcp的0faf1b25；上游正文、依赖和素材没有迁入Git。用户确认后通过现有私人Skill安装，原目录/祖先许可及完整ZIP仅存本机，原账号/API/范围沿用。Zotero为待适配来源，未安装MCP/CLI或连接私有库。内置内容仍只在agents/skills。独立客户端改进，无共享契约/数据库迁移/部署/安装包变化；详见development/community-research-catalog.md。

2026-10-13续接Zotero条目，仅新建本机只读元数据适配，确认选中的TXT经现有importResearchFile保存到本人私人集合。沿用版本、原件、权限和幂等契约，schema022无需新迁移；不迁入上游MCP/插件、私人库或凭据，不修改agents/skills，不写Zotero。受测原生传输/响应为合成，无安装包/部署变化，详见development/zotero-local-library.md。

同日Skill导入解析识别metadata.version并保留数字原写法。只作用于新的解析/更新，未迁移数据库或重算旧修订/原件/摘要；格式及API契约保持，未新增依赖或第三方源码。内置单一来源保持，完整CI649项通过，详见development/skill-release-metadata.md。

2026-10-14沿用社区来源目录增收固定Writer peer-review与PaperQA2；仅客户端中文元数据/测试/交接。Peer-review走既有固定子目录私人安装，25原件及根MIT许可仅保存在本机；PaperQA为待适配，不安装/执行上游运行时或预建索引。API/worker/数据库/版本/权限保持，agents/skills不变，无部署或安装包。14离线样例、6客户端检查、7实际合成UI流程通过，限制和后续脚本/文献索引接入见development/research-review-catalog.md。

同日普通资料导入提取独立ResearchFileImport组件，沿用现有importResearchFile幂等/权限/版本服务，共用客户端读取Hook新增可选失败传递；未知请求固定快照，范围改变不继续上传，实际保存后列表读取失败只重读。没有迁移数据、修改API/worker/契约/依赖或引入第三方代码/素材，既有许可与agents/skills单一来源保持；七组合成UI/HTTP/SQLite和649项完整检查通过，未打包/部署。见development/research-file-import-recovery.md。

同日科研Skill连续调用仅补齐现有API分流与持久输入守卫，旧混合Skill/助理状态取消并需新消息，不改写历史记录或撤销历史动作。canonical SLR原件与引用直接来自现有单一来源，仅用于合成验证；没有引入上游代码、改变Skill正文、契约/数据库/依赖或工具权限，无部署/安装包。见development/skill-continuous-routing.md。

2026-10-20按用户要求将受限Harness组合从官方dsh-llm / dsh-llm-deepseek-api-key 0.2.0-rc.1及Cordis4.0.4升级为精确0.2.1-rc.2及4.0.5。来源为官方npm包，GitHub候选发布dsh-v0.2.1-rc.2；完整性随根锁文件固定，保留minimumReleaseAge/strictDepBuilds，不迁入上游源码或改变agents/skills单一来源。沿公开LlmRuntime/LlmAdapter接口，工具列表保持空，默认模型、权限、契约和schema023不变；任务运行元数据在实际派发时使用新版，已完成历史不重写。后台实际部署与验证按当前状态/项目日志分别记录，桌面0.10.24安装包保持。

2026-10-24科研同伴调整沿原personality档案和private_agent记忆/修订/撤回接口：明确本人指令才在本人的本地Agent私人会话保存相处偏好，不改变角色归属、公开档案、共享或工具权限。contract0.30/schema026与依赖锁保持，无迁移、旧数据重写或上游Distilly源码迁入；本机与后台状态分开记。来源与边界见development/research-colleague.md和NOTICE。

2026-10-25角色重组：agents/roles成为默认角色单一来源，旧TypeScript默认档案保留为27份精确匹配JSON供复用/只读投影。用户自改档案、联系人ID和记忆不重写；继续使用既有四字段及导入接口，contract0.32/schema026和依赖锁不变。新增生成的浏览器/API目录及原文随包保留。参见[设计与来源](development/agent-role-skills.md)；API/worker与客户端需分别交付，不将代码合并当部署。

2026-10-26科研同伴团队扩至18角色/19方法。上一版10份完整默认档案追加到历史表共37份，仅精确匹配时只读投影，保留用户改动、名字、联系人、记忆和既有任务/私人Skill版本。category/teams/methods只是源码发现与建议字段，仍使用原四字段角色和copy来源的Skill安装接口，不改contract0.32/schema026、依赖锁、权限或数据库。内置方法正文按LF规范化、原解析器校验并动态加载，预览后才确认私人安装，不自动绑定或调用。[设计与实际能力边界](development/research-colleague-team.md)。

同日私人助理头像采用YunYueSama/codex-deepseek-pet固定7661c8b的独立PNG，完整许可、素材边界及来源随客户端保留；不迁入桌宠代码、人设或用户数据。仅客户端按coordinator身份和本人IM映射显示，旧SDK头像不写回数据库，不按昵称替换真人或自建助手头像。无API、数据库、依赖锁或角色正文变化；[来源](../clients/openim/public/third-party/dafeiyu/ORIGIN.md)。

同日0.10.48仅在客户端内存分别记录实时选择和最后会话，登出/删除对应会话时清理；新增同源主窗口限定的未读计数IPC，使用既有Electron22通知接口，不发送正文，不引入系统通知依赖或改SDK/后台。聊天次要功能迁入更多菜单，原文件与协作权限保持；无接口契约、数据库、角色、锁或持久数据迁移。[实际交付](deployment/acceptcat-0.10.48.md)。

同日0.10.49按负责人要求将私人助理同款大肥鱼扩展为应用图标，取原固定来源PNG及四档ICO原样替换品牌资源，NSIS安装/卸载/页头明确指定同图；完整许可、关于页署名和旧猫图标历史来源保留。应用名称、appId、数据目录、更新源及账号不变，不删除系统缓存或修改现有安装，无新运行依赖/数据迁移/后台部署。[交付](deployment/acceptcat-0.10.49.md)。

2026-10-28，PR130 后续 0.10.64 用固定校验的官方 DSH Windows 发行树替代用户外部安装路径；只在被忽略的构建目录与安装包分发，不迁入上游源码到 Git。新增主进程账号连接与后台模型网关，沿用既有 Cookie/CSRF 和私人模型权限；DSH_HOME 按服务/账号隔离，不自动迁移首批公共试用 home 或独立 DSH 的私人配置。无本批数据库迁移、无部署/合并/发布。详见 [内置 DSH 接入](development/local-dsh-integration.md)。

同日第一步任务整合在独立分支复用该固定运行树及公开 session/workspace RPC，自行编写任务绑定、UI 和授权适配。旧“工作台”入口改名“任务”，旧链接/任务/验收及独立 DSH 保留，不删除或重写历史。新增本机按服务/账号/任务保存的会话关联与提交回执；没有新增服务端数据库表、API、角色/Skill 正文或运行依赖。上游接口说明只在 Git 外核对，没有迁入上游源文件。[实现与边界](development/dsh-task-workspace.md)。


2026-10-28：DSH第二步增加contract0.36.0及029-work-context.sql，课题组/项目规则与项目记忆单独保存，沿用现有成员/任务权限。原任务和个人记忆不迁移复制；本地任务绑定新增可选字段兼容第一步文件。生产上次记录schema027，须重新核对028+029及配对API/worker并备份演练，当前未部署。新schema不能直接交给严格检查旧schema的程序使用。详见[第二步说明](development/dsh-rules-memory.md)。

2026-10-28：第三步新增 contract0.37.0/schema030，群任务关联、唯一活跃设备执行和心跳表为追加迁移；原计划/任务/邀请/交付/验收不复制成第二事实源。设备标识由本机持久 UUID 替代目录摘要，原绑定/资料/会话保留。无后台部署或公开发布；参见[第三步说明](development/dsh-team-coordination.md)。

2026-10-29：原生文件/PDF恢复固定升级客户端Electron43.8.4，独立preload接DSH官方文件路径/目录选择约定，保留固定DSH发行树。既有聊天文件上传改用webUtils取得原生File路径，浏览器生成文件保持落盘回退。未迁入DSH/Mimir源码，无业务API/数据库迁移；既有账号隔离DSH_HOME与任务绑定保持，真实已用账号升级仍待负责人验收。见[适配记录](development/dsh-native-files-workbench.md)。

同日0.10.73整合PR129/139/140/141，审核任务转交时新增contract0.39.0/schema031：保留历史blocked读取，当前blocked增加版本恢复原状态，追加系统事件；task_handoffs明确关联本次邀请和原承接快照，不删除历史。新后台保留旧桌面读取投影，新客户端对0.38后台隐藏尚不支持的转交入口。本批仅合并与打包，无后台迁移；后续部署须配对API/worker/网页并先验证静止备份副本，031数据库不能直接回切030旧镜像。详见[整合与升级边界](deployment/acceptcat-0.10.73.md)。


## 2026-11-09 团队资料 Git 治理参考

参考Tencent/teamai-cli在固定提交a03ca33d8a02304cc22be8425cc1854d4686716c的目录/团队文档/Git审核实践。AcceptCat独立实现资料manifest、权限核对、原件引用与本机Git store，没有复制其源码、hooks或配置，也没有将其namespace当作ACL。DSH只接收经当前账号授权的任务素材副本；生效规则仍由已有工作上下文服务管理。迁移选择、保留旧资料入口及交付边界见development/team-library-git.md。

### PR #210 助理笔记

沿用 FANLI-w 的主题、摘要、详情、冲突标记和压缩任务设计。已部署的 036 校验和保持不变，新增 037（助理记忆与修订）、038（主题索引）、039（压缩队列）。原提案中删除个人记忆表和清空私人助理记录的迁移已移除。既有反馈继续写回原记录，压缩只在指定主人的指定助理笔记范围内运行。备份恢复后，中断的压缩任务需要重新发起。

> 这是历史设计。目标口径已由[框架总纲](framework.md)取代：记忆条目与话题条目以结构化存储为权威，Markdown 是投影；本条只解释 037–039 的由来。

## 2026-11-16 · 个人助理项目跟进

个人项目委派与跟进机制参考了 [DeepSeek dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) 的持久任务、事件送达和执行者分工设计。AcceptCat 使用自己的个人任务、聊天权限和 SQLite worker 实现。 迁移 040 新增项目、分工与事件表，已有任务继续使用原 ID 和验收入口。

## 2026-11-28 · 工作台资料选择

DeepChat 的账号和共享权限仍由宿主校验。文件选定后读取对应版本，在本机科研插件的文档或论文项目下建立工作副本。上游插件的文献缓存与已保存项目继续使用各自的存放位置。参见[工作台改动](https://github.com/luoyan96/dsh-research-workbench/pull/4)。

## 2026-11-30 · 按权限保存 Markdown 记忆

设计参考用户提供的《2027 下个 AI 爆发点：Agent 平台》中的按权限目录、追加日志和当前摘要。DeepChat 按个人、课题组和已有研究计划分目录，复用账号与任务授权，并保留来源版本核对。文件写在已有持久化附件卷中，随科研数据库一起维护备份。恢复会核对记忆文件路径、配对和摘要。

原个人偏好、助理笔记、对话提炼和确认过的项目记忆以条目 ID 和版本同步至对应 Markdown。保留旧版接口及来源记录，无 SQLite 结构迁移。新 Markdown 条目通过范围接口更新，SQLite 仅保留权限、业务来源和请求幂等回执。恢复历史备份时应核对备份时点，旧备份可能仍包含后来撤回的内容。

> 目标口径已调整为结构化存储为权威、Markdown 为投影；本节只记录 2026-11-30 的迁移取舍，不作为当前实现依据。

## DeepChat 1.3.0 · 分域记忆迁移 073

| 记录 | 写入入口与权威记录 |
| --- | --- |
| 本人、课题组、项目直接记录的分域记忆 | 分域记忆接口核对权限和版本，写入 `scoped_memory_revisions`。 |
| 本人偏好、候选与旧版兼容记录 | 共用偏好生命周期更新 `assistant_memories` 或该条目的原 `personal_memories`。标题关联冲突由同一选择规则裁决。 |
| 个人助理笔记、对话提炼、话题与长期记忆 | 各自的确认、编辑或整理流程写入 `assistant_memories`、`assistant_relationship_memories`、`assistant_topics` / `assistant_topic_entries` 或 `assistant_long_memory_revisions`。分域读取复核原记录的版本及访问权限。 |
| 从任务发布的项目记忆与实际任务状态 | 项目记录由项目授权流程维护到 `work_context_records`。任务、交付及原始资料的状态和访问权限继续由其各自业务记录维护。 |
| 原生规范与 Skill | 各自的文档保留原件及版本，消费方引用获准的版本。 |

升级前停止 API 和 worker 写入，按旧版本保存可恢复的数据库与存储快照。运行新版本 `db:migrate` 时，服务独占锁覆盖 SQLite 迁移和导入。导入遍历三个分域，校验旧日志的完整帧、修订版本与提交标识。遗忘标记继续压住旧正文，未完成尾帧跳过。损坏的完整帧会使迁移回滚，原文件可供核对。数据库提交后，从新记录重建 `memory_current.md` 和 `memory_log.md`。已有导入标识的范围不会重复读取旧日志。升级后的新写入由 SQLite 保管，降级应使用先前已演练的隔离恢复副本。

Markdown 供阅读与交接。在线问答、检索和历史回查均按当前 SQLite 状态与来源权限生成。记忆改动后旧文件失效，后台重建视图。暂停只关闭对应的主动跟进，事项仍可接续。解决保留有来源的历史。遗忘清除对应记忆正文并保留防止重提取的私人来源标识。原聊天仍可按原会话权限查看，团队任务与资料继续按各自版本和权限读取。

## DeepChat 1.3.0 · 话题与未决问题迁移 074

话题条目增加可选的方案状态、决定理由及其来源。旧条目没有理由时保留原来的决定，不补写推断。迁移重建问题表，保留原标识、暂停状态、版本、来源索引和撤回触发器。仍有效的未决问题及解决记录取消自动到期，已到期的记录不重新激活。经验类记忆仍有时限。核验时分别检查暂停、解决、来源撤回及过期记录，并执行 SQLite 外键检查。回退需要同时恢复对应版本的数据库和存储快照。

## 070 · 已验收成果归档

迁移新增归档成果、人工提炼条目和索引，沿用原任务、会话和文件的标识与固定版本引用。已验收成果须由有权人明确归档，历史成果没有自动入库。旧发布不能读取迁移后的库，切换前须准备与其匹配的数据库和附件备份。操作及复核见[增量迁移与发布回退演练](deployment/delivery-recovery.md)。

## DeepChat 1.3.0 · 主动跟进迁移 075–077

升级前停写并备份同一时点的数据库及文件，按顺序运行迁移。恢复旧版时使用配套的旧快照。不要让新旧 worker 同时处理同一消息队列。

| 迁移 | 需要保留及核验的状态 |
| --- | --- |
| 075 | 原有时区、免打扰时段、设置版本、项目暂停和旧有停用意愿。旧账户因问候或学习设置停用跟进时，保留停用状态。用户可单独打开项目跟进。 |
| 076 | 记录变化、等待条件及留待相关对话的事项。仅根据当前授权重新读取内容，早期没有这些计划的账户不生成虚构历史。 |
| 077 | 用现有消息标识和发送队列状态初始化跟进回执。已确认的发送、明确放弃和结果未知必须分开处理。已有发送标识但没有可靠结果时，先等待回执，不能直接重发。 |

迁移后复查 SQLite 完整性、外键及历史版本。重复迁移不得产生新消息。可用测试账户分别检查关闭聊天学习、暂停后恢复、回执延迟和发送前撤权。模型安排的复查和用户指定的提醒各自保留，前者可以不发送。
