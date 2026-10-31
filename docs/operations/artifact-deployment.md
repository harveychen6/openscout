# OpenScout：CI 产物自动部署

生产服务器只安装 CI 产物，不拉取源码、不运行 npm 安装或构建镜像。完成一次性配置并启用开关后，每次 main push 的完整测试成功会自动部署，无需逐次操作。PR 和普通分支不会部署；默认未启用。

## 发布流程与产物

CI 完成类型、单元、浏览器、容器和部署集成测试后，将测试过的 linux/amd64 镜像与运行配置上传为私有 Actions artifact，保留 14 天。main push 的部署任务下载同一次测试任务返回的准确 artifact ID，通过 SSH 上传到独立暂存目录，运行包内 `deploy.py`，并传入完整提交 SHA。部署任务按生产环境串行，不取消运行中的部署。获得部署并发名额后会查询当前 main 提交；若该运行的提交已经落后则跳过，避免旧 CI 完成较晚时覆盖新版本。检查与安装之间 main 仍可能发生新提交，后续成功运行会继续部署。GitHub Actions 并发组不能保证所有排队发布都逐一执行；以实际运行记录为准。

产物包括 `openscout-image.tar.gz`、固定镜像标签且无 build 的 `compose.yaml`、记录测试提交和镜像 ID 的 `release.json`、`deploy.py`，以及覆盖这四个文件的 `SHA256SUMS`。PR 的测试提交可能是合并候选，和 PR 源提交不同；仅 main push 产物用于自动部署。产物不含生产 `.env` 或数据。

## 一次性设置

1. 准备 linux/amd64 服务器，安装 Docker、Compose v2、Python 3.9 或更新版本和 systemd；准备 `/opt/openscout`、已有 `.env`、数据目录以及 `openscout-scan.timer`。配置 systemd 扫描定时器，确保没有该定时器之外的独立扫描进程或其他未受管理的数据写入者，并核查数据备份恢复方案。服务器不需要 Git、Node 或 npm 来执行部署；应用容器内仍使用其自身运行环境。
2. 为 GitHub Actions 配置专用 SSH 账号和无密码短语的专用密钥；通过可信渠道核实服务器 SSH 主机指纹，将对应的 known_hosts 条目提供给 Actions。不要关闭主机密钥校验。部署使用 `sudo -n python3` 运行上传的部署脚本，需要预先配置适用的免密码 sudo。**这使该账号具备以 root 执行其上传 Python 脚本的能力，应视为 root 级权限**；限制密钥和账号访问并保护仓库写入权限。根据服务器实际 Python 路径和 sudo 策略配置并验证，不要将宽泛的 sudo 权限误认为受限权限。
3. 在仓库 Actions 变量中设置 `DEPLOY_HOST`、`DEPLOY_USER`，可选设置 `DEPLOY_PORT`（默认 22）；在 Actions secrets 中设置 `DEPLOY_SSH_KEY` 和 `DEPLOY_KNOWN_HOSTS`。主机名仅接受字母、数字、点和连字符；用户名仅接受小写字母、数字、下划线和连字符（允许末尾 `$`），端口为 1–65535。非默认端口的 known_hosts 条目需匹配 SSH 的 `[主机]:端口` 格式。不要把私钥放进仓库或日志。
4. 检查分支保护、Actions 权限、上述凭据和服务器状态后，将仓库变量 `OPENSCOUT_AUTO_DEPLOY` 设置为精确的 `true`。未设置或其他值均不部署。工作流本身不要求 GitHub Environment 人工审批；外部配置的保护规则仍可能影响运行。

关闭自动部署：将 `OPENSCOUT_AUTO_DEPLOY` 改成其他值或删除。已经运行的任务不会因此自动中止；需要时到 Actions 检查和处理。密钥泄露时应立即撤销服务器公钥并轮换凭据。

## 运行、故障与回滚

### 慢速线路上的产物上传

上传使用 `scripts/upload_release.py`：默认将镜像拆为 4 MiB 块，用 4 个 SFTP 连接并行传输（最多允许 8 个），每块校验后保留。约每 15 秒输出 JSON 进度，包括 bytes、total、bytes_per_second 与 eta_seconds；未知速率时 ETA 为 null。进度查询最多等待 5 秒，查询失败输出 progress_unavailable，不阻塞至总期限。单块每次上传与校验合计最多 600 秒、最多 3 次尝试，总传输期限 3600 秒（包括本地校验、拆分及远端准备和重组），部署 job 上限 90 分钟，为后续安装和恢复留出时间。不是无限重试。

新暂存路径为 `/tmp/openscout-release-<完整提交>-<artifact ID>`。重试同一 artifact ID 会复用已校验块；重新运行全部测试会生成新 artifact ID，不会复用另一份发布内容。旧工作流随机目录中的未完成单文件上传不会自动迁移。上传结束前不调用安装脚本；重组后核对完整归档和配置校验和，再进入原有备份与切换流程。主机校验、部署文件锁与应用回滚机制保持有效。

并行不保证突破线路总带宽限制。若仍长期低速，应依据进度数据评估服务器可达的产物存储或镜像仓库，不能把延长超时当作线路问题已经解决。块、组合归档会额外占用约一份镜像的暂存空间，当前不自动清理。关闭或取消上传任务不会主动停止生产 Web；一旦进入原安装阶段则按部署日志判断状态，不能混为一谈。

查看对应 main push 的 Actions 测试与 deploy 日志，以任务实际状态判断是否成功；CI 成功并不代表用户侧功能或长期扫描已验收。新上传器的服务器暂存目录为 `/tmp/openscout-release-<完整提交>-<artifact ID>`；旧工作流使用运行 ID、尝试次数和随机后缀。两者不会自动删除，故障时保留供排查；确认无运行使用后按需单独清理。Actions artifact 会过期，应另行安全保留需要的发布包和回滚资料。

部署期间应保留 `.env`、数据及备份，核查部署日志和服务器健康状态，定期演练备份恢复。失败时先检查日志、调度器及运行容器状态，避免与仍在执行的任务冲突。回滚需停写并核对备份，恢复可用的旧 Compose 配置和旧镜像，再用 `docker compose up -d --no-build --pull never openscout` 启动；数据库恢复必须另行核对兼容性与完整性，未来出现 schema 迁移时不能假定仅回滚镜像即可。实际部署脚本对失败的处理及备份位置以其日志为准，不应将自动恢复当作替代恢复演练。

自动部署依赖 Actions、SSH、服务器磁盘空间及 Docker 可用；主机密钥变更需先通过可信渠道核实并更新 secret。上传的校验和可检测传输损坏，但不能抵御有权同时修改工作流、脚本及校验和的仓库攻击者。生产 SSH 隧道、登录、历史数据和下一次定时扫描仍需在真实环境验证。
## 此前服务器临时资源

本次仅整理清单，未经确认不删除：

| 位置 | 内容 | 处理条件 |
| --- | --- | --- |
| `/opt/openscout-v03-acceptance-auqMLVpp` | 验收数据库副本、脚本和 JSON 结果 | 本地下载并核对哈希、保留验收证据后，可单独清理 |
| `/tmp/openscout-v03-source-pGXApXED` | 独立源码克隆 | 确认无人工改动后，可单独清理 |
| `openscout:v03-acceptance-b474134` | 临时验收镜像 | 确认无容器使用后，可仅移除该标签 |
| `/opt/openscout/backups/v03-acceptance-80hg3cUZ` | 已校验的一致性备份 | 继续保留；不与临时资源一起删除 |

生产 `/opt/openscout/data`、原升级备份及运行镜像不在此清理清单中。不得使用全局 Docker prune 清理本次资源。

## 自动部署的具体行为

### 跨 Docker 镜像存储后端的标识

镜像 config digest、平台 manifest digest 和 index digest 不是同一个值。实际生产 Docker 29.9.2/containerd 的 `image inspect.Id` 可返回 manifest digest，而 CI 记录的是 config digest；不能将两者直接比较，也不能关闭检查或手工修改发布包。

部署器从已经通过 SHA256SUMS 的 Docker-save 归档解析单一 linux/amd64 config，并校验元数据对象的 SHA-256，再解析指向该 config 的 manifest/index 摘要关系。index 的全部成员都必须可证明指向同一个目标 config；混合或无法解析的 index 不作为等价标识。CI 记录的 ID 和服务器加载后的 ID 必须都属于这一条可验证身份链；错误内容、错误平台、无关联摘要、多镜像归档均拒绝。健康检查和同版本判断接受这条身份链中对应的运行标识；成功记录 imageId 统一为 config digest。回滚记录兼容旧状态文件，并优先保留可解析的旧镜像引用。当前小型单应用产物支持最多 4 GiB 展开归档和 16 MiB 身份元数据；本次实测层累计约 394 MB，远低于该防御性上限。

CI 除原有 Docker 部署恢复测试外，使用隔离的 Docker 29.9.2/containerd daemon 加载同一个已打包镜像，核对 image inspect 和 container inspect 的实际标识。该测试只在 CI 运行，不在生产服务器构建或启动验收容器。

部署入口仅使用 Python 标准库，退出码 `0` 表示成功或相同健康版本无需变更，`1` 表示本次部署失败但原服务未受影响或已成功回滚，`2` 表示恢复失败/需要检查持久化状态。不能将退出码1当作发布成功。

每次运行校验产物与镜像、检查现有服务，暂停 timer 并等待已启动的扫描完成；停止 Web 后再核对无残留扫描容器，完整备份 data（含 WAL/SHM 和报告），比对所有文件哈希，并在备份的临时副本上检查 SQLite 完整性。原 `.env` 不变，旧镜像和已解析的回滚配置保留在受保护备份中。配置以原子替换方式安装，检查镜像 ID、容器 healthy 和回环登录页面后，才恢复原先的定时器状态。原本停用的 timer 不会被擅自启动。

失败时先暂停调度、等待扫描退出，再恢复旧应用配置和镜像；不会自动覆盖业务数据库。回滚后的旧应用健康才恢复原 timer 状态。扫描无法退出、旧服务也无法恢复或 SQLite schema 已变化时，记录失败并保留停调度；不能盲目把旧应用连接到不兼容的新 schema。

持久化状态在 `/opt/openscout/.deployment/active.json`，最近成功版本在同目录 `current.json`，备份在 `/opt/openscout/backups/deploy-<时间>-<UUID>`。备份目录受0700保护，状态及解析后的回滚配置受0600保护；后者包含已解析的环境变量，应与 `.env` 一样保护。日志只输出阶段和经过约束的错误，不输出配置内容。

捕获到 SIGTERM/SIGINT/SIGHUP 时尝试恢复；SIGKILL/断电无法在当时执行任何清理，下一次运行会先读取持久化阶段并恢复，再考虑新发布。部署文件锁覆盖整个过程，Actions 并发组也不会取消正在进行的部署。SSH 输出断开不应阻断持久化阶段和恢复。

脚本不清理旧镜像、数据库备份或上传暂存目录。空间不足时停止而非删除旧资料；保留与清理策略应另行设置。
