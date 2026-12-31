# 科研 Skills 加载

`./builtin-methods` 是从 `agents/skills` 生成的公开文字目录，包含中文名称、原有导入器校验的方法正文/参考与来源摘要；客户端只在打开“内置方法”时动态加载。用户预览确认后沿既有安装接口取得私人副本，默认设置、绑定与每次调用仍由原服务控制，不执行脚本、安装外部程序或覆盖已有修订。角色meta中的methods仅用于推荐，见[科研同伴团队](../../docs/development/research-colleague-team.md)。新增方法建议填写单行中文displayName，现有根加载器继续按name和description识别。

默认角色正文独立维护在[agents/roles](../../agents/roles/README.md)。`./roles`提供浏览器可用的角色文档编译/严格导入，`./role-catalog`是从canonical Markdown生成的同版目录、共同交流规则与摘要。API和桌面共用，角色原文随包复制到dist/roles；`loadResearchSkills()`仍只返回科研方法。用户私人角色继续存数据库，不进入公共canonical目录。

`loadResearchSkills()` 返回打包的完整方法正文、名称、描述和本地参考目录。它不依赖 Harness，也不执行科研任务。

## 个人助理与工作台的共享目录

`@research-agent-platform/research-skills/research-catalog` 导出 `researchCatalog`。七类科研方法包含 27 个 Skill 和 70 个专项模块。通用组提供独立的任务拆解。目录项只有 ID、标题、说明和参考文件名称，可交给模型从中选择。宿主根据模型返回的精确 ID 读取方法：

```ts
import { loadResearchSelection, researchCatalog } from '@research-agent-platform/research-skills/research-catalog'

// Ask the model to choose a suitable ID from researchCatalog for the current request.
const method = await loadResearchSelection('paper-abstract-writing', { includeReferences: true })
```

`resolveResearchSelection(id)` 提供所属组、Skill 和专项 ID。原有 18 个重合的方法名直接解析为同名模块，`task-decomposition` 解析为独立方法。`loadResearchSelection()` 默认读取选中项的正文，显式设置 `includeReferences` 后再读取该项的参考资料。返回值提供每篇文档的目录内路径和截断状态。单次调用正文与参考合计默认上限为 12,000 UTF-16 字符单元，硬上限为 16,000。模型根据目录判断是否用方法，具体资料和工具仍由宿主核对授权。

`./builtin-methods` 继续供手动安装器使用。各安装包、修订摘要与保存记录沿用原路径。共享目录遇到上游同名专项时保留一个调用入口，上游模板和有差异的 DeepChat 本地正文及参考材料可随该专项按需加载。

### 更新上游快照

固定来源见 [修订记录](../../agents/skills/.dsh-research-skills.json)。快照保存在 [agents/skills/.dsh-research-skills](../../agents/skills/.dsh-research-skills)，包括上游目录、助手说明、工作流、参考文件和公开样例。使用上游完整提交 SHA 更新修订记录后，从本地 Git 对象重新生成快照：

```sh
node scripts/sync-research-skills.mjs ../dsh-research-skills
node scripts/sync-research-skills.mjs ../dsh-research-skills --check
pnpm --filter @research-agent-platform/research-skills build
```

同步脚本统一为 LF 换行。正常构建直接读取检入的快照，生成轻量目录与独立的正文、参考文件模块。上游 Python CLI、词表和独立安装步骤均无运行时依赖。

唯一编辑来源是 [agents/skills](../../agents/skills)。构建将该目录复制到 `dist/skills`；参考文件随包保留，插件可按实际运行环境注册能力。

```ts
import { loadResearchSkills } from '@research-agent-platform/research-skills'

for (const skill of loadResearchSkills()) {
  console.log(skill.name, skill.directory)
}
```

从仓库根目录运行 `pnpm run ci`，验证源文件与打包内容一致、参考文件存在。内容能正确打包不意味着执行工具已提供或科研质量已通过评测。

## 私人包的自报版本

`parseImportedSkill()` 按 `version` → `metadata.version` → 正文既有 `Version:` 标记的顺序读取发行标签；未声明时返回“未标注”。保留有限数字的 YAML 原写法，例如 `2.10` 不转换成 `2.1`。非标量、布尔值、非有限数字、控制字符或超过100字符的标签报错，不截断后当作有效版本。

标签来自包内容，不代表发布者身份、来源真实性或执行能力已核验。服务器的修订号、权限代数、包摘要和固定Git提交是各自独立的标识。只影响新导入/更新：历史数据库包、摘要、本机原件和修订不自动重算；原来“未标注”的包需明确更新为新修订，回退仍显示旧标签。控制说明、参考文字和依赖提示保持原样，安装不运行脚本。

## 导入文字的边界

正文与每份参考文字均按既有 API 的字符串长度限制校验：最多120,000字符。`SKILL.md` 的 YAML 元数据不占正文字符预算，但仍计入全包900KB文字预算；原生导入继续限制单份文字400KB。`references/` 内的普通参考和包内明确链接的模板使用同一校验，超限、空字符或原生UTF-8解码失败时指出原路径，拒绝导入，不截断后保存。代码中的字符计数与API一致，不等于token数量；能安装不保证全部内容同时放入聊天预算。

这项修复需要桌面与API使用同版解析器；本地检查、合成调用和待发布状态见[文字导入边界记录](../../docs/development/skill-import-text-limits.md)。不会重算已安装包、更新历史修订或扩展私有/团队/公共权限。
