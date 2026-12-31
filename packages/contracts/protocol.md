# HTTP 协议

## 科研方法与资料库指导

契约 0.83.0 配套 SQLite 072。个人助理在现有语义分类中按需选择随包科研方法及本人资料库学习指导。选择的内置方法可附带专项工作流和预算内的参考。学习来源仍按当前归属、修订和授权复核。

- `POST /api/v1/work/tasks/{id}/workbench-learned-guidance` 可在现有 `requestId` 和 `deviceId` 旁传 `researchSkills: "catalog-v1"`。服务按同一次委托选择两种指导，并以请求编号保存选择。`data` 继续是资料库指导的 JSON 字符串或 `null`。新版响应另含 `researchGuidance`，每项有 `selection`、`documents` 和 `truncated`，空数组表示没有可返回的内置指导。省略请求字段时沿用旧响应形状。
- `POST /api/v1/me/workbench-learned-guidance` 接收由独立工作台按需发起的 `{request}`。需通过当前账号的登录与 CSRF 校验。`request` 最多 4,000 字符。仅返回匹配且仍有效的本账号学习指导，`data: null` 表示无可用指导。内置目录由本地工作台加载。

## 个人助理委托工作台读取 PDF

契约 0.82.0，SQLite 保持 071。支持本机按授权读取原件的客户端使用 `X-AcceptCat-Workbench-Source-Read: local-v1`。个人委托返回的 `sourcePdfPages` 为空数组时表示本次授权读取整份指定 PDF，非空时只允许读取数组中的页码，页码从 1 开始。未返回该字段时不得推断已取得全文权限。旧客户端继续使用原有摘录。此能力不改变任务、设备、请求和原件版本的权限要求。

## 个人资料目录与自动学习

契约 0.81.0 配套 SQLite 071。新接口位于 `/api/v1/library-learning`，细节见 [library-learning.ts](src/library-learning.ts)。目录授权仅限当前账号，不改变原资料库、成果档案和团队共享范围。

- 桌面端经用户授权选择文件夹。同步内容包含来源名称、相对路径、文件标识、修订摘要和正文摘录。原文件及本地根路径不作为同步字段。一次请求最多新增或替换 20 份摘录、移除 200 个文件，每份摘录最多 24,000 个 UTF-16 代码单元。截断时带 `truncated`。客户端按请求体大小拆批。
- `POST /sources/{id}/sync` 首次使用新 UUID 和 `expectedVersion=0`，之后使用服务器返回的版本。写操作要求登录会话、同源及 CSRF 校验和 `Idempotency-Key`。重试不得用过期写入覆盖新版本。通过 `GET /sources` 和 `GET /sources/{id}` 区分同步完成、等待学习、模型不可用和处理失败。
- 本人模型异步归纳适用场景、方法、示例和参考材料。生成的 Skill 为有来源的文本，不安装插件，不授予工具权限。`GET /skills` 包括已停用项，`GET /skills/{id}` 可查看当前来源版本及摘录位置。两种列表以 `after` 翻页。
- `POST /skills/{id}/enabled` 控制自动使用，停用不等于停止同步。`POST /sources/{id}/revoke` 撤销来源，旧标识不能重新启用。来源变化后过期版本不可再选，在途学习结果不得恢复已撤销的内容。重新授权使用新标识。日常修改或停用保留已交付成果的来源快照。撤销授权或移除对应文件后，不再返回依赖这些来源的历史回复或下载。用户已经保存的本地副本不受影响。

- `POST /sources/{id}/retry` 重试处理失败的摘录。撤销时版本 0 可用于尚未确认的首次授权，阻止迟到的写入。
- 本人助理私聊按需选择最多两项有效学习技能。`POST /api/v1/work/tasks/{id}/workbench-learned-guidance` 仅供与任务、请求和设备绑定的个人执行读取参考。群聊不会读取私人学习资料。

## 成果档案与原件读取

契约 0.80.0 配套 SQLite 070。已有资料库的授权、连接和文件版本继续有效。旧集合链接可按集合编号读取，仍要求当前账号有权访问。

- 任务验收不触发入藏。本人可将个人任务的已验收成果存为私有档案。团队任务由实际验收人选择已通过的交付版本，范围可选仅自己或仍有权查看任务的成员。入藏同时核对任务版本、交付版本与来源权限。
- 档案引用交付版本，不复制原件。检索、打开、提炼以及重复请求均复核当前权限。查看、下载附件及原件仍需满足来源的授权。撤回档案后，原交付继续按原权限提供。再次入藏生成新档案，先前撤回的提炼不再显示。
- 有权读取档案的成员可主动填写方法或模板的标题与正文，确认后沿用该档案的可见范围。支持按类型和关键词查找，作者可以撤回。执行日志、聊天内容与未确认的建议不会自动进入档案。

## 话题、共享记录与辅助分析

契约 0.79.0 配套 SQLite 067–069。群共享开始使用新的入群可见边界。发布时应同步更新 OpenIM 派生镜像和桌面端，并分别验证新成员、原成员、重新入群和离线设备。保留既有成员的历史授权。保护范围包括服务返回内容、模型引用和新版客户端展示，已另行导出或保存的副本无法远程收回。

- 主对话按用户和个人助理区分。查阅话题只读，明确恢复才更换当前话题。纠正、删除时核对版本，关联任务仍由任务模块管理。长期记忆的偏好和知识须先确认才能供模型使用，合并、替换、退役保留版本。引用时重新检查来源和当前状态。
- 新个人任务激活和邀请不创建群聊。任务交付与评审正文由任务保存，`personalWorkContent` 按当前参与资格读取。`reviewPersonalWorkResult` 按交付编号 `deliverableId` 或原消息编号 `messageId` 二选一核对。历史聊天仍受原会话权限约束。
- 任务沟通将已有群与任务关联，保留任务内的备注和决定。群成员资格、任务访问和引用来源各自检查。群助理需要明确提及，整理讨论与起草任务按请求执行。任务草案须另行确认，整理过程不发邀请。
- 群共享条目按版本发布。新成员默认看不到此前的群历史，可由授权者重新发布结论。引用到个人助理和回传群聊分别确认。纠错建议由原管理者审核。版本变化后提醒重新核对，撤回后停止引用。
- 主动跟进偏好按本人保存，支持安静时段、项目或话题暂停、任务减少追问。模型生成和投递时核对当前权限。公开成员目录按当前课题组分页，仅返回成员标识、姓名和已公开专长。
- 项目分析与辅助验收是即时只读请求。模型输出仅能引用已提供的证据编号。来源失效或交付版本改变时拒绝使用过时结果。未读取的附件和外部链接列入人工核对范围。验收动作仍由审阅人执行。
- 探索任务允许单独记录研究问题、范围、下一步与结论。保存记录校验当前版本，任务结束或取消后保留已有记录。

## 任务协作、执行授权与工作文件

HTTP 契约 0.78.0 对应 SQLite 063–066。客户端发送 `X-AcceptCat-Task-Execution: v1` 请求新版任务投影，并继续单独协商任务首页。客户端只对支持相应契约的服务启用新版操作。版本协商不授予资源权限。

- 任务保留一名主责。协作者按各自邀请确认。转交在必要同意和接替人接受前不替换主责。父任务在子项完成后仍需人工核对。依赖分别限制开始、限制提交或仅作参考，已使用的版本随交付保留。
- 预览不创建审阅会话。开始审阅时核对待审版本，新版客户端做审阅决定时带回该会话。补交和开始审阅在同一待审版本上互斥，过时请求应刷新后再操作。
- 个人助理创建的待授权工作在 `POST /work/tasks/{id}/workbench-authorization` 确认请求和版本。直接创建时可选择仅建任务或同时确认首次执行。个人转协作只把已选快照提供给有权成员，读取使用 `GET /work/team-tasks/{id}/shared-plan`。
- 执行范围绑定目标、任务版本、所选材料版本、工具、配置和任务工作区。执行标识关联整次运行，轮次与修订号用于拒绝过期回执。临时失败最多重试两次。回答、继续或重试前重验权限。只有原设备已确认暂停或进入等待回答、且检查点可迁移时才允许换设备继续。租约失联需要核对原运行。
- `/work/tasks/{kind}/{id}/files` 提供任务工作副本清单和保存入口。工作副本与私人原件、已提交版本各自独立。保存时校验版本和内容摘要，冲突保留副本。读取和写入分别检查当前任务权限。单个文件上限 10 MiB。

## 任务首页与工作台交接

契约 0.77.0 配套迁移 062。新版首页以 `taskHome=v1` 请求本人可见的卡片。`/me/task-home` 按登录成员保存默认视图和分日安排，日期采用当地日历日，不改团队期限。旧服务继续使用本机设置。

本人可按版本调用 `POST /work/tasks/{id}/expand` 增加个人工作区，或显式提供团队目标与分工。转为团队任务时沿用任务 ID，私有记录仍按个人权限读取。调用方必须同时依据任务类型和 ID 区分原记录与团队工作。项目中的调整沿用变更提议和确认流程。需要改派时，由新负责人接受邀请后交接。

`POST /tasks/{id}/complete` 仅供直接办结模式的负责人使用，校验版本与上游依赖。正式交付仍需提交成果并按当前版本审阅。工作台授权预览后的领取请求携带 `expectedVersion`，服务端在领取事务中核对。领取与执行成功、提交与验收分别记录。

## 个人模型配置与探测

契约 0.75.0 和迁移 060 增加 OpenAI 兼容自定义配置。使用模型设置接口时，支持自定义服务和能力证据的客户端发送 `X-AcceptCat-Personal-Models: custom-v1`。服务器响应携带同名版本头。旧客户端仍读取原服务商配置，所选自定义配置对其不可见。

自定义配置使用 `provider: "custom"` 和公开 HTTPS 基础地址 `baseUrl`。服务端规范化地址，移除末尾斜杠和可选的 `/chat/completions`。变更服务商或规范化地址时，必须提交新密钥，或停用并明确移除原密钥。服务端拒绝私有网络和重定向，密钥只发往与该配置绑定的服务。

`POST /api/v1/me/model-configurations/probe` 需要登录、Origin、CSRF 和幂等键。提交 `check` 为 `connection`、`models` 或 `capabilities`，附同一服务商、地址、模型和草稿密钥，或附本人配置的 `configurationId` 和 `expectedVersion` 使用已保存的密钥。模型列表最多返回 100 个符合标识格式的模型。连接和能力检查使用固定的合成提示，能力检查分别核对流式协议、结构化输出和工具调用的实际返回。无法判断时返回 `unknown`。有结果的已保存配置在模型、地址、密钥和版本匹配时可保留能力证据，编辑配置后需要重新检测。

## 助理回复实时读取

支持细分预算提示的客户端在 `chatTurn`、`chatTurnLive` 和 `chatTranscriptSync` 请求中带上 `X-AcceptCat-Chat-Budget: reason-v1`。服务端只有在模型明确报告达到单次输出上限时才为失败的 `BUDGET_EXCEEDED` 轮次返回 `budgetReason: "output_limit"`。未协商时省略这个字段。原因缺失时，客户端按已知用量和耗时核对总预算，无法确认时保留一般提示。

支持模型额度提示的客户端在上述三个读取请求中带上 `X-AcceptCat-Chat-Model: reason-v1`。当供应商明确返回额度错误时，请求者的失败轮次可包含 `modelFailureReason: "quota"`，原失败码仍是 `MODEL_FAILED`。未协商时省略该字段。额度提示不改变本轮用量和重试条件。

聊天协议 1.16.0 支持长回复。客户端在聊天请求中发送 `X-AcceptCat-Chat-Text: long-v1`。模型消息和实时草稿的文本上限为 32,000 个 UTF-16 代码单元，用户输入和服务消息仍为 8,000。未声明支持时，过长回复只返回带升级提示的缩略文本，服务器保留完整正文。实际生成长度仍受模型和本轮预算约束。

登录后请求 `GET /api/v1/chat/turns/{id}/live`。首次不带游标，服务立即返回同一个只读快照内的轮次详情 `turn`、可见进度 `progress` 和不透明的 `cursor`。下一次可带上该轮次的 `?cursor=…`。内容变化时返回最新快照，无变化时约五秒返回一次。连接中断后重新读取即可，不要重新提交原消息。每次检查都重新验证会话和可见范围，等待期间不持有事务。原有详情和进度端点继续可用。

普通聊天的增量正文可能被下一份快照替换。工具查询只显示经授权的活动和可公开结果。收到 `progress.phase=final` 时，按 `finalMessageId` 将正文与 OpenIM 正式消息合并展示，不能据此认定任务已验收。切换账号、失去权限或撤回后不得继续展示失效快照。

## 课题组任务树

契约 0.68.0 和迁移 055 增加 `/api/v1/labs/{id}/team-task-tree`。选定课题组的成员可分页读取方向、项目和草稿。读取使用 `snapshot` 与 `cursor`，每页最多 100 项。已关联的执行任务先按原任务权限过滤。

同一路径的 POST 接受 `kind`、`title` 与可为空的 `parentId`，保存时只需要填写标题。方向和项目可相互嵌套，任务是叶节点。对 `/{nodeId}` 的 POST 使用 `expectedVersion` 修改标题、上级或草稿字段。各字段可分次补齐。系统拒绝跨课题组和循环关系。节点创建者或课题组管理员可编辑草稿。现有任务由有完整权限的发起人通过 `/place` 归类及移动。

对 `/{nodeId}/activate` 的 POST 使用对应版本建立已有协作流程中的执行任务。须先填交付物和验收条件，并选择本人承接、邀请一位成员或显式开放认领。成功后节点与任务关联，交接与验收仍使用原任务接口。写请求沿用 Origin、CSRF 和幂等键，完全相同的重试返回原结果。

契约 0.76.0 支持从个人助理聊天分工预览读取建议的前置步骤。`POST /api/v1/labs/{id}/team-task-tree/handoff-options` 接受 `X-AcceptCat-Team-Handoff: dependencies-v1`。验证预览签名、来源和当前权限后，响应可包含 `options.suggestedDependencies`。数组按步骤排列，每项列出前置步骤的零起始索引，项目根节点不计入。客户端可预填并允许用户修改，确认时以 `assignments[].dependsOn` 为准。前置步骤继续作为执行提示。旧客户端、历史预览、仅查回执以及无建议的预览沿用原响应。数据库继续使用迁移 060。

## 个人待办完成

契约 0.73.0 使用迁移 059。团队任务链详情可传入 `taskScope=lab&teamHistory=v2`，按当前任务读取经权限过滤的操作、进展、交付与审阅记录。使用响应中的 `nextBeforePoint` 作为下一次读取的 `beforePoint`。日常进展展示现存内容，修改或删除不会保留旧正文。未声明该能力时仍使用原有序号分页。

契约 0.72.0 与迁移 059 增加独立进展记录。携带 `X-AcceptCat-Task-Progress: progress-v1` 的详情读取可见个人待办的 `progressEntries`、`planItems`、`references`，以及有完整权限的团队参与者可见的 `progressEntries` 和 `canRecordProgress`。更新个人待办时可在原请求追加计划与参考链接，省略则保留已有内容。计划项的勾选、进展文本、增改删都不会改变任务状态、交付版本或验收结果。

个人待办在原路径 `/work/tasks/{id}/todo/progress`，团队任务在 `/tasks/{id}/progress`，分别以实例的 `/{entryId}` 编辑、`/{entryId}/delete` 删除，均使用 POST。记录包括作者、文本、可选 HTTP(S) 参考链接、独立版本与创建和更新时间。编辑和删除校验记录的 `expectedVersion`，只允许当前拥有任务访问权限的原作者操作。已完成或取消的任务保留记录供授权成员查看。每项任务最多 200 条记录，每条最多 20 个链接，单条文本最多 8000 字符。团队共享进展以任务当前 ACL 和参与关系过滤，旧客户端继续读取原详情结构。重试只保留最小幂等回执，返回当前授权记录，无权时拒绝；不会恢复已删除内容。

契约 0.70.0 新增本人待办的快速创建、编辑与重新打开。在原有 `X-AcceptCat-Personal-Todo: todo-v1` 上追加 `X-AcceptCat-Personal-Todo-Editing: todo-v2`，列表与详情才提供来源、截止日和编辑或重开动作。备注只随本人详情返回。旧客户端沿用原投影。手动创建只需标题，不派发工作台作业，也不触发提醒。日期是日历日期，编辑与重开都检查当前所有者、状态和版本。原有助理创建的待办保留对话来源。

契约 0.71.0 增加个人优先级矩阵。`GET /api/v1/me/priorities` 以现有工作台卡片 ID 分页返回当前账号的优先级、预计剩余分钟、个人进度、来源、过期状态及独立版本。团队任务沿用 `scope=mine` 的当前权限。已有任务尚无优先级记录时版本为 0。`POST /api/v1/me/priorities` 按卡片 ID 和独立版本更新字段，省略保留现有手动值，`null` 清除该手动覆盖。手动创建待办可以同时提供 `quadrant`。`POST /api/v1/me/priorities/refresh` 每次有界刷新一批待分类或过期事项，返回实际状态与剩余数量。只使用当前账号获授权的模型和任务信息，模型缺失时返回 `unavailable`。人工调整作为后续建议的个人例子。迁移 057 存储独立覆盖和建议缓存，原任务状态、分工、验收及版本不随优先级修改。

契约 0.67.0 支持在个人助理私聊创建个人待办并标记完成。待办沿用 `/api/v1/work/tasks/{id}` 和「我的待办」列表。客户端在读取任务时发送 `X-AcceptCat-Personal-Todo: todo-v1`，可取到 `personalTodo: true` 和实际允许的 `complete` 动作。

拥有 `complete` 权限的本人可调用 `POST /api/v1/work/tasks/{id}/complete`，提交 `expectedVersion`。请求沿用会话、同源校验、CSRF 与 `Idempotency-Key`。服务端更新同一项任务的状态和版本，保留原私聊来源。完成待办不产生交付物或验收。

## 个人助理话题条目

契约 0.69.0 提供 `GET /api/v1/me/assistant-topic-inspection?assistantId=…`。仅该个人助理的所有者可读取。结果包含最多 20 个话题（活动话题优先）及可见条目、最近更新的 30 条整理任务，以及同一助理全部任务的待处理数量和最近成功、失败时间。待处理数量包含排队和处理中。未保存模型来源的任务返回 `null`。失败原因和动作使用固定枚举，任务上的话题 ID 仅显示当前范围内来源仍可用的话题。本接口不新增数据库迁移。

契约 0.66.0 与迁移 054 提供条目视图。话题列表保持索引字段。详情、创建、更新、关闭、恢复和历史默认返回含 `notes` 的原六段 `body`。创建与更新继续接受原 `body`。旧正文上限为 4,000 UTF-8 字节、20 条决定和 10 条笔记。默认响应优先保留当前决定，并在剩余空间内显示已替代的决定。提交旧正文时，视图之外的历史条目仍可在条目视图中读取。

`GET /api/v1/me/assistant-topics/{id}?view=entries` 返回 `context`、`entries` 与当前 `version`。创建、更新、关闭、恢复和历史也接受 `view=entries`。更新时提交 `expectedVersion`，用当前条目视图里活动条目的 `id` 作 `replace[].id` 或 `retire[].id`。替换保留条目 ID；退役后的条目可在条目视图和修订记录中回看。整理器自己使用的段内短 ID 只在对应版本的模型输入中有效。

创建和更新可以选择提交旧 `body` 或条目字段。条目更新接受 `context`、`add`、`replace` 和 `retire`。每次更新最多新增三条，替换与退役合计最多三条。已退役决定保留在历史中，活动决定上限为 20 条，活动正文预算为 4,000 UTF-8 字节。

## 分域 Markdown 记忆

提供分域记忆的服务在响应中携带 `X-AcceptCat-Scoped-Memory: files-v1`。契约 0.61.0 为个人、课题组、科研项目分别提供 `GET` 和 `PUT`。数据库沿用迁移 052。

| 范围 | 路径 |
| --- | --- |
| 个人 | `/api/v1/me/scoped-memory` |
| 课题组 | `/api/v1/labs/{labId}/scoped-memory` |
| 项目 | `/api/v1/tasks/{taskId}/scoped-memory` |

- 服务端按当前登录和实时权限读取。项目入口从获准的科研任务解析所属项目。成功返回 `{data:{current,log,canWrite,entries}}`，其中 `current` 对应 `memory_current.md`，`log` 对应 `memory_log.md`，均为 UTF-8 Markdown。每条可见记录含 `id,title,text,kind,status,version,editable`。已有偏好可显示为 `preference`，以相应旧设置为编辑入口。
- 写入要求同源 `Origin`、`X-CSRF-Token`、`Idempotency-Key`。新增提交 `{title,text,kind,status:"active"}`。修改时提交 `id` 和条目的 `expectedVersion`。`kind` 为 `decision`、`progress`、`thread` 或 `note`。`title` 最长 120 字符，`text` 最长 1600 字符。结束条目提交 `status:"resolved"`，撤回提交 `status:"revoked"`。
- 过时版本返回 `409 VERSION_CONFLICT`。先重读可见条目再核对。未获准的课题组或任务不返回记录和文件。路由接收业务标识，禁止传入文件路径或账号标识。

## 工作台论文推荐

- `GET /api/v1/me/literature/recommendations/workbench` 读取当前账号和方向下已保存的结果。`POST` 同一路径以 `{}` 发起检索，要求会话、同源 `Origin`、CSRF 和 `Idempotency-Key`。成功操作用同一键重放时读取当前有权查看的结果。并发刷新或在十秒内重复发起检索可能返回 `429 RATE_LIMITED`。
- 个人研究方向优先，个人方向为空时使用当前所选且仍有访问权限的课题组方向。英文方向直接检索 arXiv，需翻译的方向由当前账号可用的模型转换为检索词。返回论文使用 arXiv ID。可以用 `https://arxiv.org/abs/{id}` 打开论文条目。
- `source` 为 `personal` 或 `team` 时，空列表没有 `updatedAt` 表示尚无结果，空列表带 `updatedAt` 表示已检索且没有匹配。没有可用方向时返回 `none`。服务不可用且没有已保存结果时返回 `unavailable`。有已保存结果时保留原结果和时间，加 `stale: true`。`reason` 可为 `model_unavailable` 或 `search_unavailable`。
- 工作台记录的 `batchId` 独立于聊天。合并列表按 arXiv 论文去重，聊天来源的条目保留原 `batchId` 与 `messageId`。手动检索无匹配仅清空工作台批次。旧的 `GET /api/v1/me/literature/recommendations` 继续读取聊天批次。

## Android 个人助理通知

契约 0.57.0 提供 `POST /api/v1/notifications/android/bind` 与 `POST /api/v1/notifications/android/unbind`。两条接口需要 `rap_session`、精确 `Origin` 和 `X-CSRF-Token`。账号由会话决定。`installationId` 是安装时生成并保密的随机 UUIDv4。`generation` 是安装级正安全整数，跨账号持久保存。每次启动新的绑定、换令牌或解绑操作前增加代次，网络重试沿用同一个请求及代次。

- 绑定正文 `{installationId,generation,registrationToken,provider?}`，返回 `{data:{bindingId}}`。`provider` 可用 `fcm` 或 `jpush`，默认 `fcm`。`registrationToken` 为对应 SDK 返回的 Android 注册令牌或极光 Registration ID，长度 1–4096，只接受可见 ASCII。绑定成功后保存新的 `bindingId`。同一安装、关联会话、代次、渠道和令牌的准确重试保留原 `bindingId`。
- 解绑正文 `{installationId,generation}`，返回 `{data:{unbound:true}}`。服务端保留代次来拦截延迟到达的旧请求。账号只可解绑自己的安装绑定。旧代次、同一代次的冲突操作或其他安装已持有同渠道令牌时返回 `409 VERSION_CONFLICT`。
- 正常到期保留绑定。主动登出清除与该会话关联的绑定。提交原 Cookie 重新登录时，同账号把绑定移至新会话，切换账号则清除旧会话绑定。Android 按当前登录状态串行发起设备操作，并忽略启动时会话已切换的令牌回调和响应。换账号和关通知时清除手机上保存的绑定标识与已显示通知。更换账号后，用同一个安装 UUID 和更高代次显式绑定。
- 推送元数据由 `type: "deepchat.assistant.push.v1"`、`bindingId`、`conversationId`、`messageId` 组成。Android 先核对当前账号的有效绑定标识，再展示通用通知。用 `messageId` 去重，点按后通过现有会话读取授权的原始消息。安装 UUID、注册令牌、研究材料及消息正文不进入推送。

## 既有 HTTP 协议

contract0.34新增群内公开状态与会话成员档案，以及一条消息向多个已加入本地助手发送的agentContactIds/可选turns。旧单助手响应保持，批量预算为总额且最多5位；完整请求详情仍仅发起人可读。字段、事务及权限边界见[群聊助手接口](../../docs/development/group-agent-mentions-and-visibility.md)。本次无数据库结构迁移。

聊天协议 1.2.0 的联系人关系、持续档案与显式保存记忆见[联系人接口](../../docs/development/agent-contacts-contract.md)。

聊天协议 1.1.0 的 per-member 会话状态、幂等单调已读与浏览器权限变更见[会话状态接口](../../docs/development/research-chat-viewer-state.md)。

CHAT1 新增聊天接口已实现；精确类型、分页、版本、动作确认及异步状态见[聊天接口契约](../../docs/development/research-chat-contract.md)。下方既有协议继续适用。

完整精确接口见 [OpenAPI](openapi.json)，所有接口的合成请求响应见 [examples](examples.json)。已实现 routes 中 stage=B0/B1/B2a/B2b/B3/B4a 的端点；B4 仍为501。B3 模型功能需显式服务端配置，关闭时 draft/auto 返回503 MODEL_UNAVAILABLE；授权 progress/find_work 使用服务事实。固定 Harness 与真实验证见 B3 联调包，不返回 fixture 成功。

## 身份、认证与跨域

账号由受限维护入口开通，或通过 POST /api/v1/auth/register 使用实验室邀请码自助注册。POST /api/v1/auth/login 使用 username/password，服务端 Node scrypt（每个密码独立随机 salt；N=32768,r=8,p=1、maxmem≥64MiB；限速后执行）与 timingSafeEqual 验证；没有无邀请码开户或默认生产密码。成员与实验室由数据库认证上下文决定，正文不允许 actorId。登录失败统一 401，不区分账号是否存在；每账号与来源地址限速，审计不记明文密码。

注册请求（B5b）必须有同源 Origin 与 Idempotency-Key，只接收 inviteCode、username、displayName、password。密码 16–256 字符；邀请码先验证再检查重名，不公开实验室列表。无效/过期/撤销/满额统一 INVITE_UNAVAILABLE，有效邀请下重名为 USERNAME_TAKEN。数据库只存邀请码 SHA-256、scrypt 密码及签名密钥 HMAC 的重试摘要；账号、成员、名额和成功回执在一次事务提交。密码派生后再次检查邀请码，避免撤销或并发最后名额绕过。成功不签发会话，用户随后正常登录；重复请求不会重置密码或启用已停用账号。

注册按实际连接 IP 持久计数，每 15 分钟至多 20 次；反向代理场景按代理 IP 合并，不信任客户端转发头。最多两个跨进程密码派生工作位，工作位 60 秒失效以便崩溃后恢复。注册正文上限 8192 字节。恢复备份时撤销全部邀请码并清空工作位，防止旧备份重新开放入口。详见[邀请码维护](../../docs/deployment/registration.md)。

管理员开通码由维护者仅对空实验室指定，且必须是未使用的单次邀请码。该码注册者在同一事务中成为 `lab_managers` 记录中的管理员。GET /auth/session 返回 `isLabManager`，但管理 API 始终重新检查会话与服务端管理员记录。管理员可用 GET/POST /labs/{id}/registration-invites 查看最近 50 枚邀请码的元数据或创建新码，并用 POST /labs/{id}/registration-invites/{inviteId}/revoke 撤销；普通成员无权调用。创建码由服务端签名密钥和幂等键导出高熵原码，仅原请求重试可重现，数据库只保存哈希；列表从不返回原码。创建与撤销要求精确 Origin、会话、CSRF 和同实验室管理员身份。

成功签发随机 32 字节不透明 session token，DB 仅存 SHA-256 hash，Cookie 名 rap_session；HttpOnly、Secure（生产强制 HTTPS）、SameSite=Lax、Path=/、无 Domain；绝对 12 小时到期，无无限滑动延期，登录撤销当前 cookie 的旧会话并轮换，登出数据库撤销并 Max-Age=0。会话失效和禁用账号返回 UNAUTHENTICATED。GET /auth/session 返回 member、expiresAt、CSRF token（用持久随机签名密钥 HMAC 派生，数据库只存其 hash）；客户端不能用 Member 或 labId 作为身份断言。每账号 10 次/15分钟、每来源 IP 40 次/15分钟的登录尝试在 SQLite 中累计，跨进程和重启仍生效，失败与成功都计数；429 带 Retry-After:900。

同源部署；本地前端代理 /api 到 127.0.0.1:3100。不配置通配 CORS、不信任未经限定的反向代理头。所有有副作用请求校验精确 Origin；除登录和邀请码注册外要求 X-CSRF-Token 与会话 hash 匹配；这两个公开认证入口也检查 Origin 和 JSON Content-Type。认证/CSRF 是公共传输约束：routes.request.headers 定义业务头 Idempotency-Key，Cookie 和 X-CSRF-Token 在 HTTP 层处理，OpenAPI 安全/参数另有定义。跨域需求必须新增明确允许源列表，不能为方便联调关闭校验。

APP_ORIGIN 必须是浏览器所见的精确 origin（本地例如 http://127.0.0.1:4173）；生产显式 HTTPS origin，部署 TLS 终止需由实际入口完成，B1 不部署。登录错误和未知账号不区分；日志不含请求正文、cookie 或密码。测试账号凭据由单独本地命令生成，不存在固定默认密码。

## 请求响应与错误

JSON 严格拒绝未知字段；不透明 ID 为 1–96 位 ASCII 字母数字下划线连字符，不表示授权。版本从 1 开始。字符串、数组和大小限制在 Schema 中；文本按 Unicode 字符串处理，输出由前端转义，不能当 HTML。GET 无正文，route.request.body=null；query 的 limit 从 URL 字符串解码为整数后校验。修改命令均有版本（创建资源除外），非登录/登出命令必须 Idempotency-Key 16–128 位 URL-safe 字符。幂等和版本检查语义见 [架构记录](../../docs/development/b0-architecture.md)。

成功 `{data: ...}`；列表 `{data: [], nextCursor: null}`；错误 `{error:{code,message,requestId}}`。服务器生成 requestId，不回显不受信任请求 ID。X-Contract-Version: 0.2.0；Cache-Control: no-store。唯一例外为后续 B2 的附件 content 路由直接返回字节。readiness 失败 503 仍是 Health 数据结构，便于自动探针解析。

| HTTP | error.code | 客户端行为 |
| --- | --- | --- |
| 400 | VALIDATION_ERROR | 修正请求，不原样重试 |
| 401 | UNAUTHENTICATED | 登录后重新读取资源 |
| 403 | FORBIDDEN | 已知资源存在但操作不允许；不自动重试 |
| 404 | NOT_FOUND | 无资源或不允许知道其存在，同样公开信息 |
| 409 | VERSION_CONFLICT / IDEMPOTENCY_CONFLICT / ALREADY_CLAIMED / DEPENDENCY_BLOCKED / INVALID_STATE | 重新读取并由人决定；不自动改版本或换 key |
| 410 | CURSOR_EXPIRED | 清空旧分页快照，全量重新读取 |
| 413 | PAYLOAD_TOO_LARGE | 减小内容 |
| 429 | RATE_LIMITED | 遵守 Retry-After 秒数后重试 |
| 501 | NOT_IMPLEMENTED | 本阶段未交付，禁用动作，不伪装成功 |
| 503 | MODEL_UNAVAILABLE / CAPABILITY_UNAVAILABLE / SERVICE_UNAVAILABLE | 保留未完成状态；依赖恢复后同 key 重试 |
| 500 | INTERNAL_ERROR | 可能结果未知；同 key 有限退避，不能新 key 重放外部操作 |

未收到响应/网络错误：GET 可退避重试；修改只用原 key、原负载重试。禁止在错误 message 包含私人能力名称、隐藏资源 ID、SQL、内部路径或工具日志。已确认方案不可 PATCH，防止绕过承诺规则；新的 key 确认旧版本返回 VERSION_CONFLICT，原 key 返回原结果。不同 key 不允许重复确认已确认方案。

## 日期、状态、访问投影和分页

日期 DateValue 区分 date + IANA timezone 与含 offset 的 instant。schedule.suggested / hardDeadline / committed 分别保存来源、confirmed；缺失 null。确认硬截止需要 user/authorized_material 来源和明示确认；成员承诺只在本人接受后写入；服务端不能直接采信客户端 committed 或 confirmed。availability 缺失/过期显示未知/待更新，不用任务数推断负荷。

任务/分配/执行分别用 TaskStatus、Assignment.status、ExecutionStatus；taskColumns 是唯一看板映射，取消不进四列。block 保存服务端原状态，resume 重查依赖；任务验收和运行结束分开。公共能力缺失 capability=null，missingReason 说明公开缺口，不编造 ID。共同方案禁止 private ref；公共引用仍须数据库验证其真实 visibility 和版本，不能相信客户端写 lab_public。

列表、搜索、计数、上下文先 ACL 裁剪再聚合。scope=mine 包括发起、牵头、参与、验收、待接受邀请；待接受邀请和认领前只有 TaskSummary，绝不返回受限输入、依赖详情、私人方法。B0 summary.projection='claim_summary' 同时用于预承接安全摘要；前端不得把它当 Task 完整详情。其他成员的私有能力在 public/mine 两种目录中均不可见；维护公共能力不自动取得任务材料。

0.2.0 TaskSummary 新增 pendingInvitation（可空）；仅当前受邀者可取得该邀请 id/version/scope/schedule，并有 decide 动作。认领摘要该字段为 null。摘要只含发起人明确提供的 title、deliverable、acceptanceCriteria、schedule 和认领 summary；goal、planId、依赖和完整任务内容在接受前不返回。scope=mine 的未接受邀请是“待处理邀请”，不是承诺。B1 无参与者新增接口，不擅自添加 participantIds。

分页默认 30，1–100。资源列表固定 createdAt DESC + id DESC；members 按 id ASC；capabilities 按 id ASC；任务事件按持久 sequence ASC。游标由服务端签名，绑定主体、lab、过滤器、排序、ACL revision、首屏 snapshot 上界和最后键，15 分钟过期；客户端不得解析。后续页沿同一快照排序，新增数据下次刷新出现；修改/撤权改变 ACL revision 使旧 cursor 410，始终重新授权。没有搜索 q 参数，不能暗示已实现搜索。服务端时间和读取版本定义快照，不能依赖浏览器时间。overview 返回最多 100 个完整授权阻塞项并带截断标记，成员使用独立分页接口；计数基于完整可见集合。

B1 实际分页采用更保守的全局数据 revision：任一成功业务写入使旧游标 410，避免返回漂移快照；静止数据集使用签名最后键进行 keyset 分页，始终在 SQL 中先限定 ACL。签名密钥持久化，重启不丢失；B2a 004 迁移以触发器同步业务表变化（包括运维修改 ACL），使旧快照失效。overview 已实现，事件查询仍 501。成员可见承诺最多返回100条并以 visibleCommitmentsTruncated 明示截断，B1 单任务最多100个历史分配及100版文本交付；超过返回 VALIDATION_ERROR，不静默截断任务历史。

B1 只接受 inputArtifactIds=[]、交付 artifactRefs=[]、sources.kind=note/url；附件引用返回 NOT_IMPLEMENTED。草案可记录公共智能体缺口，但任何 public_agent 项确认返回 CAPABILITY_UNAVAILABLE，整个确认事务不产生任务。依赖支持草案内 accepted_deliverable 边，拒绝自环/环，开始前要求前置任务已验收；B2 才扩展依赖变更和失效传播。taskType 当前由人工草案生成 other；原契约未提供编辑 taskType 入口，不根据文本猜科研类别。

尚未实现的事件接口计划采用 GET /tasks/{id}/events 轮询，前台 5 秒、错误指数退避至 60 秒；返回 nextCursor 用于恢复，无新事件返回空数组并维持 cursor。首次无 cursor 返回当前可见保留事件起点，事件保留至少 30 天；历史或 ACL 变化使游标失效返回 410。断线/410 后重新读取任务快照与事件，不以遗漏事件推测任务已完成。B3 流式输出仅传建议，失败保留 failed/draft，不用断流当成功。

多人变更：冻结受影响的已接受成员、发起人、验收人及拟新牵头者集合；全部接受才原子应用，任一拒绝整项拒绝。等待期间旧承诺继续；任务版本有其他变化则提案 superseded，必须重提。退出和转交保存原 assignment；新牵头者另收邀请，不直接继承承诺。共享反馈独立于验收；B4 只允许明确选择文本，撤回阻止未来复用，不保证抹去已有副本。

版本变化必须同步 Schema、JSON、样例、测试、客户端和阶段报告。0.x 破坏性变更提升 minor；兼容新增提升 patch，并在集成关登记采用提交；`/api/v1` 不替代契约版本。


## B2a 0.3.0 查询快照

以 [B2a 联调包](../../docs/development/b2a-handoff.md#同一快照与错误处理) 为本批精确定义。GET plans/overview/actionItems/tasks/task/getPlan/members/me 支持 snapshot；真实服务总返回该元数据。游标签名携带原快照，任何业务/ACL 变动或 15 分钟到期均返回 CURSOR_EXPIRED。确认后方案移出默认 draft 列表，历史查询显式 status=confirmed/all。命令授权、幂等和状态前置条件保持 B1 规则。


## B2b 0.4.0

当前变化、依赖、转交、取消/撤权、附件和 events 以 [B2b 联调包](../../docs/development/b2b-handoff.md) 为准，覆盖上面的 B1/B2a 历史限制。旧成功缓存也检查当前访问；退出/撤权优先于重放。附件在同任务交付中按不可变 ID 与提交时版本引用，事件为 full 权限分页历史。源材料跨任务复用、真实 worker 与 B3/B4 未开放。


## B3 · 0.5.0

Versioned adaptive replies, planning intents, durable public execution and evidence candidates use the same exported Schema/route definitions. See [B3 handoff](../../docs/development/b3-handoff.md). Run success is not task completion. Unknown usage is null. New `execution_attention` action items require exhaustive client handling; regenerate clients from openapi.json. G4 routes remain explicitly unavailable.


B4a精确来源撤回、历史修订、样例授权、配置代次及原key重放见 [B4a权限与联调](../../docs/development/b4a-handoff.md)。规划上下文改为显式taskIds/conclusionRefs；不自动装入历史结论。


## PEER1 · 0.30.0

Same-group local material requests use device/session-bound metadata and bounded WebRTC signaling only. No file bytes or local paths are stored by these endpoints. Live membership and captured membership versions precede idempotent replay; renewals/signaling are immediate session operations. Optional agentChatMessage.peerFileRequest is owner-coordinator-only. Schema026 adds three coordination tables without rewriting existing data; see [implementation and limits](../../docs/development/peer-local-library.md).
