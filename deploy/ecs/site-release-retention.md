# 广州官网安装包暂存保留

在准备下一次官网发布时，从仓库运行以下命令。路径指向这次新建的私有站点发布工具目录，其中有本次的 `publish.sh` 和 `prepare-rollout.mjs`。

```powershell
node deploy/ecs/site-enable-retention.mjs 'D:/releases/current/site-release-tooling'
```

1. 按原发布流程运行本次 `prepare-rollout.mjs`，再用 `verify-command-payload.mjs` 检查生成的命令和归档。接入工具会检查发布脚本的锁与成功回执结构。模板结构有变化时，它会退出并指出需要复核的位置。
2. 在广州云助手以 root 运行 `cloud-site-retention-setup.sh`。此命令先校验内容摘要，再在 `/opt/research-openim/ops` 安装对应摘要的清理器。同一摘要可重复安装，每次清理器变更后使用新生成的安装命令。清理器单独传输，让官网发布命令继续通过云助手的 18,000 字节 Base64 限制。
3. 继续运行 `cloud-rollout.sh`，或依次运行 `cloud-stage.sh` 和 `cloud-promote.sh`。官网切换验证通过且成功回执落盘后，清理会在同一发布锁内自动运行。重跑已成功的官网发布，在重新验证源站后也会触发清理。

清理先核对当前成功回执、官网首页和公开安装包，再核对上一版首页备份、两处 Nginx 配置备份与上一版公开安装包。只处理 `/opt/research-openim/ops/deepchat-<版本>-site-<提交>/DeepChat_<版本>.exe` 中版本早于上一版的普通文件。历史成功回执须与暂存首页、安装包文件长度和 SHA-256 一致。公网下载、更新清单、配置、回滚备份、未完成发布、链接和其他目录不在清理范围内。

`SITE_RETENTION removed` 列出实际删除的暂存文件，`SITE_RETENTION complete` 给出本次总字节数。`SITE_RETENTION deferred` 表示清理器缺失、摘要异常、证据不足或超时，官网发布状态仍用原有成功回执和源站验收判断。超时前已处理的文件会有逐项日志，后续成功发布会继续检查。

本地夹具验证命令为 `python3 deploy/ecs/site-release-retention.test.py`。
