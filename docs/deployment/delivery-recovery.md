# 增量迁移与发布回退演练

## 本地合成演练

从干净的升级前源码构建旧版。在本轮 069 → 070 演练中，旧版为 `593592e9359439fc9e4980ca871c80ea8d6d47ae`。两个版本分别构建，演练期间保持编译产物固定。以下从候选版本的仓库根目录运行，`$BaselineRoot` 指向新建的隔离工作树，`$CandidateSha` 为候选构建对应的完整提交 SHA。

```powershell
$BaselineSha = '593592e9359439fc9e4980ca871c80ea8d6d47ae'
git worktree add --detach $BaselineRoot $BaselineSha
pnpm --dir $BaselineRoot --config.verify-deps-before-run=false install --frozen-lockfile
pnpm --dir $BaselineRoot --config.verify-deps-before-run=false --filter '@research-agent-platform/api...' build
pnpm --config.verify-deps-before-run=false --filter '@research-agent-platform/api...' build
node scripts/check-delivery-recovery.mjs $BaselineRoot $BaselineSha $CandidateSha
```

脚本在候选仓库的 `.runtime/delivery-recovery-*` 新目录中生成合成数据，API 只监听本机随机端口，模型和外部通信关闭。它执行两个构建各自的 `manage.js`、`recover.js` 和 API 入口。成功时在该目录保留 `result.json`、恢复回执及合成备份。失败时从报错处排查，重跑会创建另一目录。

演练未提交的候选构建时，填候选工作树的基线 SHA 并在命令末尾加 `--working-tree`，回执会标明该构建来自工作树并记录最后一条迁移的校验值。发版复核使用对应的固定提交和构建。

1. 用旧版 API 建立两个独立账号，写入私聊原件、工作台记录、两个工作文件版本、已确认的交付与固定版本引用，以及已撤回材料。验证原件可取得、附件权限正确，运行中的 API 会阻止维护备份。停止旧版 API 后生成数据库和附件的一致备份。
2. 检查候选 API 拒绝旧结构。执行迁移两次，逐项核对旧库表、索引、视图和触发器，比较所有旧表的行摘要、旧迁移时间与校验值及附件大小和 SHA-256；验证完整性及外键。候选 API 再读取同一会话、工作台原件信息、已确认交付、冻结引用和旧工作文件版本。
3. 候选 API 写入一条新合成私聊消息，归档旧任务的已确认交付及其固定版本引用，并添加人工提炼的条目。停写后使用候选工具备份和隔离恢复。验证旧会话失效，重新登录后历史、工作稿、附件、新消息与归档仍可读取。无权限账号继续收到拒绝，撤回文件仍不可取用。用单独副本破坏一个附件，验证恢复失败且未创建目标。
4. 旧版 API 在迁移后的目录返回未就绪，候选恢复工具拒绝旧契约的备份。用匹配的旧版工具将旧备份恢复到全新目录并启动旧版 API，复核历史、权限和附件。切换前快照只包含切换前写入，原候选库及升级后消息保留。

实验覆盖科研 API 使用的持久会话、工作台来源、任务、备份和附件。桌面本机文件、OpenIM 存储或消息投递、真实模型、生产主机权限与异机灾备须在各自环境验收。

## 获准发布时的停写与回退

1. 固定 API、worker、前端及相关 OpenIM 镜像的版本，保留上一版与实际配置。停止本平台全部写入进程后，使用与现行版本匹配的工具备份 SQLite、blob 及受支持的记忆文件。独立保管密钥和 OpenIM 恢复所需组件。确认 manifest、恢复回执及隔离复核结果后再切换。生产配置及 OpenIM 数据见[广州运维说明](openim-ecs.md)和[生产配置](../../deploy/openim/PRODUCTION.md)。
2. 在恢复副本先试候选迁移和第二次运行。核对迁移历史、旧消息、文件版本和来源权限。070 只创建归档表与索引，保留 001–069 的数据库对象和数据。上线时先迁移和复核服务端，再开放客户端访问。
3. 若候选服务尚未启动、正式环境持续停写且核对无新增业务记录，用匹配的旧构建和切换前备份恢复到新的受控路径，复核旧版就绪、原权限与历史后再调整 API 和 worker 的路径。保持访问隔离，按原恢复流程撤销旧会话并通知用户重新登录。归档迁移不提供直接删表的降级操作。
4. 若候选已接收写入，保留升级后的库、附件与写入记录。先验证兼容的恢复或前滚方案，避免切换前的快照丢失新增工作。已经取得的恢复回执记录恢复点和适用版本。用[既有备份工具说明](../development/b5a-handoff.md#一致备份与新路径恢复)核对维护锁、不可覆盖的恢复目录和密钥处理。
