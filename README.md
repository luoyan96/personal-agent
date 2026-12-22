<p align="center">
  <img src="docs/assets/acceptcat-icon.png" width="104" height="104" alt="DeepChat 的大肥鱼头像" />
</p>

<h1 align="center">DeepChat</h1>

<p align="center"><strong>给课题组用的科研协作软件</strong></p>
<p align="center">老师在群里交代的事，学生点开就能接着做。交上来的文件、老师的意见和下一版修改，都留在同一项任务里。</p>

<p align="center">
  <a href="https://deepchat.acceptcat.com/">产品官网</a>
  · <a href="https://deepchat.acceptcat.com/download/DeepChat_1.0.41.exe">下载 Windows 版 · 1.0.41</a>
  · <a href="https://deepchat.acceptcat.com/download/DeepChat-0.4.0-preview-arm64.apk">下载 Android ARM64 预览版 · 0.4.0</a>
  · <a href="#四个模块">四个模块</a>
  · <a href="#第一次使用">第一次使用</a>
  · <a href="https://github.com/luoyan96/personal-agent/releases/tag/v1.0.41">发布说明</a>
</p>

## 我们要解决的问题

组会定下的分工、用到的材料、交上来的文件和老师的意见，往往散在群聊和不同设备上。下一次组会前，大家还要翻记录，找出谁负责、该用哪一版、上次为什么退回。DeepChat 把这些交接留在对应的讨论和任务里。

## 四个模块

以下动效为流程示意。

### 一 · 一件事从派发到验收

老师在群里发邀请，学生接下任务后可以核对目标、分工和交付要求。提交初稿、老师退回并写下意见、学生再交一版，都有记录。组会汇报可以拆成各自有交付要求的小任务，先核对图和数据，再审阅整份汇报。

<p align="center">
  <a href="docs/assets/demo-task.mp4">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/task-review.png" />
      <img src="docs/assets/demo-task.webp" width="100%" alt="组会汇报任务的派发、承接、提交与审阅" />
    </picture>
  </a>
</p>

[查看实际任务审阅示例](docs/assets/task-review.png)

### 二 · 团队到个人，个人到团队

在群里 @群助理，可以请它梳理本群讨论。自己的问题和文件委托可以在个人助理私聊继续。资料和任务按课题组成员身份及具体授权开放。

下面演示的是设计中的交接方式。群助理按成员权限转交带出处的讨论摘录，成员确认后可把自己的进展发回团队。[设计与待验证事项](docs/framework.md#群助理)

<p align="center">
  <a href="docs/assets/demo-team.mp4">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/demo-cover.png" />
      <img src="docs/assets/demo-team.webp" width="100%" alt="设计示意，群助理按权限转交摘录，个人确认后回报进展" />
    </picture>
  </a>
</p>

### 三 · 记忆怎么被用起来

记忆按个人、课题组和项目区分。个人助理可以用本人的工作习惯接续讨论。回看课题组或项目的决定时，系统按成员身份、任务和来源权限查找对应记录。例如，上次汇报约定先讲结论，下次准备提纲时可以沿用这个偏好。

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/demo-memory-still.webp" />
    <img src="docs/assets/demo-memory.webp" width="100%" alt="从对话提取信息、整理记忆并在下一轮接续的示意" />
  </picture>
</p>

### 四 · 跟着你的那个助理

在个人助理私聊里，可以明确委托生成 Word、PPT、Excel、PDF 或 TeX，也可以发来已有的 HTML 请它修订。工作台处理后，原私聊会收到本次交付的文件。点「去工作台查看」可以回到执行会话。个人助理也能参考已获准使用的偏好和相关记忆，接着聊先前的决定。

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/demo-assistant-still.webp" />
    <img src="docs/assets/demo-assistant.webp" width="100%" alt="个人助理参考个人偏好与话题记忆接续对话的示意" />
  </picture>
</p>

## 第一次使用

下载 Windows x64 客户端。登录后，在「我的 → 模型设置」配置自己的模型。试用团队协作时，可以拿一份可分享的组会材料，一人发邀请，另一人接下任务并提交文件，再由发起人留下修改意见。

工作台随 Windows 客户端安装，在本机处理文件。试用个人文件委托时，请保持桌面端在线，并确认工作台的模型可用。如需保留复杂版式、公式或宏，请在本机适用的 Office 应用中处理。Android ARM64 预览版可以用同一账号接续私聊。

Windows 客户端可在「我的 → 版本与帮助」检查更新。[当前状态](docs/current-state.md) · [下载历史版本](https://github.com/luoyan96/personal-agent/releases)

## 开发与参与

欢迎带着具体科研任务来讨论：任务是什么、现在怎样做、哪一步最耗时、希望得到什么交付物。功能建议、问题反馈和可公开的最小复现都可以放到 [Issues](https://github.com/luoyan96/personal-agent/issues)。

<details>
<summary><strong>开发环境与仓库结构</strong></summary>

根工程要求 Node.js ≥ 22.19.0（建议 24）与 pnpm 11.21.0；Windows 桌面客户端在 `clients/openim`，独立使用 pnpm 10.28.0 和自己的锁文件。

```sh
git clone https://github.com/luoyan96/personal-agent.git
cd personal-agent

# main 为当前共同开发基线；每项功能从最新 main 单独开分支。
git switch main
git pull --ff-only
git switch -c feat/your-feature
pnpm install --frozen-lockfile
pnpm run ci
```

以上是基础构建与检查，不会启动完整桌面服务或证明真实模型已连接。桌面构建、服务配置与部署按[贡献指南](CONTRIBUTING.md)、[客户端说明](clients/openim/RESEARCH-CLIENT.md)及对应版本交接进行。

| 路径 | 内容 |
| --- | --- |
| `clients/openim` | React / Electron 桌面客户端与即时通信集成 |
| `apps/api` | 科研任务、身份权限、聊天、资料与后台调度 |
| `packages/contracts` | 前后端共享契约 |
| `packages/research-core` · `packages/research-skills` | 科研对象与 Skill 加载基础 |
| `agents/skills` | 内置科研方法的单一内容源 |
| `integrations/deepseek-harness` | 受限运行适配 |
| `docs` · `evaluations` | 产品、开发、来源与验证记录 |
| `docs/framework.md` · `docs/open-questions.md` | 平台框架总纲与未决问题；改记忆、话题或助理行为前先读 |

代码检查、真实模型效果与线上部署分别记录。私人研究材料、运行数据库和凭证不进入 Git。开发和试用的准确快照见[版本说明](docs/product-status.md)。

</details>

## 来源与致谢

DeepChat（原 AcceptCat）沿用作者既有科研项目探索；即时通信建立在 OpenIM 集成之上，桌面交互参考并改编 OpenMuse 的部分主题与布局，社区方法保留各自来源。感谢这些项目的维护者。

- [OpenIM](https://github.com/openimsdk) · [OpenMuse](https://github.com/CopilotKit/openmuse) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- 各部分的来源、适用许可和改编范围见 [NOTICE](NOTICE.md)，图标和预览来源见[展示素材说明](docs/assets/README.md)。
- 工程演进保留在[项目日志](docs/project-log.md)与[历史 README](docs/history/readme-before-product-intro-20261016.md)，首页专注介绍产品与试用方式。
