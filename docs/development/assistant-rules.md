# 助理角色、方法与规则

这里记录仓库中的调用入口，已发布和已部署的版本见[当前状态](../current-state.md)，长期边界见[框架总纲](../framework.md)。

## 提示词从哪里来，什么时候更新

对话时服务端按场景选择规则和角色，再加入本轮允许读取的内容。某次聊天改变的通常是偏好或话题记录。聊天不会改写仓库中的提示词源文件，也不重新训练模型。

| 内容 | 谁维护 | 何时发生变化 |
|---|---|---|
| 平台规则、普通私聊契约、模型输出格式、预算与工具边界 | 开发者维护源文件，服务按实际权限校验 | 代码或内置提示词变更后，需重新构建并更新使用它的 API、worker 或客户端。适用规则和可用操作按本轮身份与场景计算。 |
| 角色的默认交流方式与工作方法 | [内置角色](../../agents/roles/README.md)提供初值，[角色解析器](../../apps/api/src/agent-roles.ts)读取已保存档案 | 修改并保存档案后，后续请求读取新值。升级内置模板时按匹配规则处理空档案和旧模板，保留用户修改。 |
| 用户偏好与固定要求 | 本人可在“我的 → 个人助理设置 → 习惯与固定要求”管理 | 私聊中明确说“以后叫我罗老师”，可在保存回执或设置里核对。“称呼”通用偏好用于后续适用请求。推断的候选要经确认，固定要求仍受适用范围和权限限制。 |
| 历史消息、记忆、话题、任务和交付 | 由有权限的记录和当前提问决定 | 每轮按相关性和预算取用。话题由[整理器](../../apps/api/src/topic-curator-worker.ts)异步处理。查询时按已可用版本和授权复核，不保证刚说的话已写入话题。 |
| 问候、主动跟进和记忆提取 | [问候](../../apps/api/src/assistant-greetings.ts)、[跟进](../../apps/api/src/assistant-outreach.ts)和[提取规则](../../apps/api/src/assistant-relationship-memory.ts)由后台维护 | 模板随服务升级。触发时按用途读取有限输入，整理记录无需模仿人格。 |
| 工作台和 Skill | 工作台工具协议与内置方法随相应组件发布，已安装方法有自己的修订 | 委托时带入目标、授权资料和交付要求。已选方法按实际修订取用，不能用一次对话替换安装内容。 |

平台描述账号时用“用户”。涉及两个账号时，用“所属用户”和“当前用户”区分权限。本人私聊使用已确认、来源仍有效的称呼偏好，其次参考[个人助理人格](../../agents/roles/personal-assistant/persona.md)。当前内置个人助理人格默认用“老大~”，用户自己编辑的角色可能不同。两者都未设定，或本人普通对话已知有设置但预算不足以完整传递时，采用中性表达。无需称呼时可直接回答。首次欢迎语是固定文案。晨间问候、研究延续使用生效的通用称呼偏好，并在发送前复核。主动跟进仍保持不加称谓。本人私聊的称呼偏好不转交给其他用户或群聊。历史偏好中的旧系统前缀仅在构造模型输入时兼容，原始记录和用户填写的文字保留。

## 内容源与调用入口

| 内容 | 当前入口与用途 |
|---|---|
| 默认角色与共同交流规则 | [角色目录](../../agents/roles/README.md)使用 `meta.json`、`persona.md`、`work.md`、`SKILL.md` 与注册清单。[角色构建](../../scripts/build-agent-roles.mjs)生成共同目录，由 [API 档案](../../apps/api/src/agent-roles.ts)与[桌面档案编译和导入](../../clients/openim/src/research/agent-role-documents.ts)共同消费。普通本人私聊将适合预算的档案作为 JSON，访客咨询、群聊及其它本地模型路径由[会话策略](../../apps/api/src/conversation-policy.ts)装配相应交流说明。默认档案升级须保留用户编辑和历史模板的精确匹配。 |
| 科研方法与已安装 Skill | [科研方法源](../../agents/skills)由 [research-skills 构建](../../scripts/copy-skills.mjs)复制，生成[桌面内置方法选择器](../../clients/openim/src/research/BuiltinMethodPicker.tsx)动态加载的目录。[聊天 Skill 入口](../../apps/api/src/skills.ts)核对已明确选用的 Skill、修订、绑定和参考文件，其正文供模型参考。[Harness 适配](../../integrations/deepseek-harness/src/index.ts)另用 `loadResearchSkills()` 注册内置方法。角色推荐方法不会自动安装或选择。 |
| 任务拆解 | [任务拆解 SKILL.md](../../agents/skills/task-decomposition/SKILL.md)仍可从[桌面内置方法选择器](../../clients/openim/src/research/BuiltinMethodPicker.tsx)预览和安装，聊天按已明确选用的 Skill 取用。方法按可独立交付的最少项数建议计划，缺信息时给粗骨架，创建及分工由用户核对。现行[工作台](../../clients/openim/src/research/DesktopWorkbench.tsx)提供单项任务创建和[计划记录](../../clients/openim/src/research/PlanningHistory.tsx)，旧计划编辑器的 `?raw` 注入入口已退出。 |
| 本人普通私聊提示词 | [提示词源](../../prompts/personal-assistant/manifest.json)登记契约和本人模式，由 [build-assistant-prompts.mjs](../../scripts/build-assistant-prompts.mjs)生成 TypeScript 常量，`pnpm check:prompts` 核对。运行时 [ownerAssistantSystem](../../apps/api/src/personal-assistant-prompt.ts)按规则、普通文本契约、本人模式拼装。 |
| 个人偏好、话题与来源 | [个人偏好服务](../../apps/api/src/personal-preferences.ts)统一新旧记录的版本及裁决，[话题选择](../../apps/api/src/topic-context.ts)按关系、新鲜度、延续和回顾条件提供上下文。偏好、话题、历史和工具回执随请求作参考，服务端执行权限以当前身份、请求及来源为准。 |

[任务拆解随包 README](../../agents/skills/task-decomposition/README.md)记录了旧编辑器、依赖图和当时的后端迁移设想。现行方法正文以 `SKILL.md` 为准。[规划 worker](../../apps/api/src/execution-worker.ts)继续消费规划请求中的提示词并装配业务规则。README 随 Skill 复制到 `dist/skills`，参与内置方法摘要计算，并作为导入时可预览的参考文字。本批保留该随包内容，修订时需核对构建与导入路径。

## 业务规则和权限

- `PLATFORM_WORK_RULE` 在[共享契约](../../packages/contracts/src/work-context.ts)维护。[规则装配](../../apps/api/src/constitution-context.ts)按会话或任务范围读取活动条款，按规则段的预算合成。启用规则的本人私聊使用平台和本人规则，群聊使用平台及所选课题组规则，规划 worker 可加入项目和发起人的个人规则。群聊独立装配，访客与外部 Agent 的上下文另外判断。
- 本人普通私聊的规则段来自 `conversationRules.text`，已含平台规则，契约和人格无需再维护这一份文本。该段与全轮模型预算分开校验。团队与个人规则可分别写入，规划同时合成两者时还要过规则总额。[写入与校验](../../apps/api/src/work-context.ts) · [规划 worker](../../apps/api/src/execution-worker.ts)。
- 资料、规则、角色、偏好和 Skill 可以指导模型取舍。明确委托、工具与材料权限、任务状态转换和验收均由服务核对。领取工作台任务、取用原件和提交结果各有权限校验。团队或项目记忆的授权读取由任务范围、来源和成员权限决定。实际入口和撤回边界见[权限核对](owner-permissions.md)。

## 普通对话与兼容入口

| 入口 | 当前用途及应保留的行为 |
|---|---|
| 普通私聊 `owner_v1` | [聊天 worker](../../apps/api/src/chat-worker.ts)提供角色、本轮消息、本人确认偏好、有效话题及最多四条符合条件的近期普通消息。回答走文本校验。在预算内提供当前话题背景或相关切片，并记录实际使用的可见条目供重复使用时核对。 |
| `owner_legacy` 与 `coordinate` | 私聊规则关闭、队列预算紧、旧委托判定及已有依赖上下文的入口继续保留。紧预算降回旧系统文本时，仍使用普通聊天隔离输入及回答校验。工作台或附件、显式检索、待办、团队和专业委派、选用 Skill、显式恢复话题、外接 Agent 及定时执行按自身入口与协议处理。用 `CHAT_PROMPT` 的实际模式和原因、`CHAT_RULES` 及业务回执判断当轮行为。 |
| 新旧偏好、话题与聊天收据 | 旧偏好在原表更新并保留历史，类型化表承接新偏好。旧话题接口继续读写六段正文，0.66 条目视图和 0.69 整理核对页按服务契约开放。没有逐条话题依赖的旧回执仍按原来源校验。移除前要盘点旧记录、服务响应与升级路径。[偏好兼容](personal-preference-migration.md) · [条目接口](../../packages/contracts/protocol.md#个人助理话题条目)。 |
| 历史计划和待确认动作 | 「计划记录 → 历史对话」按服务、账号和课题组读取旧聊天与草稿，打开历史对话不会写回缓存或重新提交旧操作。共享读取逻辑移除旧 `taskShape` 并丢弃旧 `single` 审阅形态的待创建意图。计划记录仍可核对并确认符合条件的服务端草稿，也可从计划详情转到本人私聊讨论。历史 `claim` 步骤仍显示认领方式，消息动作卡继续检查计划与会话版本。工作台单项创建仍调用 `emptySchedule()`。[两态兼容](planner-two-state-compatibility.md) · [未决清理项](../open-questions.md#按不为沿用而沿用处理的旧实现)。 |

## 个人助理的回归检查

- 先验证资料加入后的正常路径。引用有效回复生成文件，交回原对话后再据此续改。切换话题时，仍可使用有来源的内容。分阶段失效的处理见[权限核对](owner-permissions.md#待定边界与复测)。
- 普通讨论不应附带操作协议。明确的个人待办只写入本人的清单，咨询、转述和取消均不得授权写入。团队委派仍需校验人员、目标和本次指令。默认规则和开启规则的断言见[个人助理测试](../../apps/api/tests/personal-assistant.spec.ts)。
- 保留[历史断言对照](../history/project-log-through-1.0.30.md#2026-12-14--本人私聊-p0p1-验证未部署)。合成检查不覆盖真实模型误判率、安装版交付和多账号负载，见[实机复测场景](../personal-assistant-v1.md#真实使用复测)。

## 本人私聊按需查询（1.0.35）

普通本人私聊中，用户询问已有记录时，[对话执行器](../../apps/api/src/chat-worker.ts)先检查原有的待办、文件委托、资料等入口。符合条件且预算足够才进入[只读循环](../../apps/api/src/owner-chat-loop.ts)。例如询问某项目上次交付的评审意见，助理可以先查任务，再按任务读取交付和评审。服务端最多执行三次读取、四次模型调用，共用这一轮的时间和 token 预算。查询入口没有写操作，不能据此确认验收或启动工作台。

[读取服务](../../apps/api/src/owner-chat-reads.ts)按当前身份和可见范围提供有限结果，记录查询请求、来源和校验摘要。历史搜索只查当前本人私聊内可读的早先本人消息。查询结果不自动写入长期记忆。来源失效时需重新查询，未命中不能推断记录从未存在。

桌面端通过 `x-acceptcat-agent-progress: activity-v1` 声明支持临时查询状态。状态由服务端实际读取步骤产生，仅随本轮进度返回。OpenIM 正式消息到达后替换对应临时显示。旧客户端沿用原进度格式。
