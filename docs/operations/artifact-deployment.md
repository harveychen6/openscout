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

查看对应 main push 的 Actions 测试与 deploy 日志，以任务实际状态判断是否成功；CI 成功并不代表用户侧功能或长期扫描已验收。服务器暂存目录为 `/tmp/openscout-release-<完整提交>-<运行ID>-<尝试次数>-<随机后缀>`，不会自动删除，故障时保留供排查；确认无运行使用后按需单独清理。Actions artifact 会过期，应另行安全保留需要的发布包和回滚资料。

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
