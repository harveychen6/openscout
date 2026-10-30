# OpenScout：本地验收、CI 构建、服务器部署

生产服务器只安装已通过 CI 的镜像产物。源码调试、浏览器验收、测试与镜像构建在本地或 GitHub Actions 完成。任何生产切换均须用户确认。

## 产物是什么

现有全部检查成功后，PR CI 与 main push CI 会上传私有 Actions artifact，保留14天。普通开发分支 push 不重复上传。包内仅含：

- `openscout-image.tar.gz`：由容器测试通过的同一个镜像导出，平台 linux/amd64。
- `compose.yaml`：镜像标签固定为完整已测试提交，没有 build；服务名、`.env`、`./data`、回环端口和扫描命令与开发配置保持一致。
- `release.json`：镜像 ID、平台、已测试提交 `testedCommit` 与源分支提交 `sourceHeadCommit`。
- `SHA256SUMS`：上述三个文件的 SHA-256。

PR checkout 默认测试 GitHub 合并候选，因此 testedCommit 可能不同于 PR 分支头；这两个值分别记录，不能冒充相同代码。PR 产物供验收，正式发布选择合并后 main CI 的成功产物，并核对提交。合并不等于已发布。

包内没有生产 `.env`、数据库、会话、密钥或真实验收截图。14天后 Actions artifact 可能过期，获准发布时应另行保留发布包和回滚包。

## 本地验收

工作目录为 `D:\ai\openscout`。真实备份先下载到本地并核对服务器给出的 SHA-256，再复制到独立的临时目录。SQLite 的 WAL 模式可能需要创建辅助文件，因此原备份只用于复制，不直接在不可写挂载中运行 Dashboard。

使用 Node 22.22.2 和独立临时密码，在仅回环地址、独立端口上验收。复核日期、1/7/30日窗口、缺失提示、详情和选题保存。只修改临时副本，扫描入口使用拒绝外部请求的测试边界；原备份验收前后哈希必须一致。真实备份不提交 GitHub。

已有的2026-10-30服务器副本验收记录保留为历史证据，不再要求在生产服务器搭建验收环境。

## 获准后的服务器安装顺序

以下是发布步骤清单，不是自动执行授权。服务器应为 linux/amd64；安装前核实体系结构、Docker/Compose 可用性及目标目录。

1. 在 GitHub 选择已经通过完整 CI 的 main 发布包，下载并解压到独立的发布暂存目录；查看 release.json，核对 main 提交及平台。
2. 在暂存目录运行 `sha256sum --check SHA256SUMS`，必须全部通过。之后运行 `docker load --input openscout-image.tar.gz`；用 `docker image inspect` 核对标签对应的镜像 ID 与 release.json 一致。
3. 在停写前保留当前运行镜像的 ID/可恢复标签、当前 compose.yaml 和配置。暂停 systemd/cron 及全部独立扫描写入者，停止 Web 后，按现有文档做完整备份与校验。不得只停止 Compose 就假定 CLI 已停。
4. 生产根目录保持 `/opt/openscout`，保留既有 `.env` 和 `data/`。经确认后，把发布包的 compose.yaml 安装到这个根目录。不要直接从暂存目录启动，否则 `./data` 可能指向空目录。
5. 在 `/opt/openscout` 先运行 `docker compose config --quiet`，然后 `docker compose up -d --no-build --pull never openscout`。此时只使用已经 docker load 的镜像，不执行 git pull、npm install 或 docker build。
6. 仅做发布后的必要健康检查：容器 healthy、SSH 隧道登录、已有数据可见、运行版本/镜像 ID 正确。确认后恢复每日调度，观察下一次实际运行。

扫描任务原有的 `/opt/openscout` 下 `docker compose run --rm --no-deps openscout npm run scan` 继续读取同一固定镜像配置，不另行编译或换用其他版本。

## 回滚边界

保留旧镜像及旧 Compose。应用失败时先停写，再恢复旧 Compose 并使用 `--no-build --pull never` 启动已保留镜像。本次增长功能没有新 schema；如果未来版本有数据库迁移，不得照搬纯镜像回滚。数据库恢复必须单独核对备份、停写与兼容性，不能覆盖唯一副本。

## 此前服务器临时资源

本次仅整理清单，未经确认不删除：

| 位置 | 内容 | 处理条件 |
| --- | --- | --- |
| `/opt/openscout-v03-acceptance-auqMLVpp` | 验收数据库副本、脚本和 JSON 结果 | 本地下载并核对哈希、保留验收证据后，可单独清理 |
| `/tmp/openscout-v03-source-pGXApXED` | 独立源码克隆 | 确认无人工改动后，可单独清理 |
| `openscout:v03-acceptance-b474134` | 临时验收镜像 | 确认无容器使用后，可仅移除该标签 |
| `/opt/openscout/backups/v03-acceptance-80hg3cUZ` | 已校验的一致性备份 | 继续保留；不与临时资源一起删除 |

生产 `/opt/openscout/data`、原升级备份及运行镜像不在此清理清单中。不得使用全局 Docker prune 清理本次资源。
