# OpenScout v0.2 — GitHub 中文付费教程选题工作台

## v0.3 第一增量（本 PR，尚未发布）

本次按最新开发范围先完成真实历史增长与数据质量，README 下方截至 2026-10-28 的阶段总结保留为历史记录；路线图中的证据包、商业评分仍未交付。实际默认分支为 `main`，不存在 `master`。

- 今日/历史雷达显示 1、7、30 日 Star 净增长、增长率和窗口快照覆盖率，默认沿用昨日净增长排序，可切换 7/30 日；有可计算增长的候选优先，再按净增长、目标日总 Star 降序和仓库名升序排列。每个窗口另列“可比较候选数 / 当日候选总数”，不与单项目快照覆盖率混淆。
- 仅比较目标日与精确 N 日前的真实快照：`delta = stars(day) - stars(day-N)`，`rate = delta / stars(day-N)`。页面把比例显示成百分数。基线为 0 时增长量有效、增长率显示“基线为 0”；缺少任一端点时不可计算，显示历史不足/缺少基线，不填 0、不使用最近日期替代。负增长和真实零增长均保留。
- 覆盖率为闭区间 `[day-N, day]` 的实际快照天数除以 `N+1`，即 1/7/30 日分别需要 2/8/31 个日期。端点齐全但中间缺日仍展示真实净增长，明确标记“中间缺日”；这不表示每天持续增长。历史查询不使用未来数据。
- 同日重复扫描继续覆盖该日快照，不增加覆盖天数，不改旧日数据。不新增依赖或数据库迁移；项目详情也显示最近实际观测日的三个窗口指标，历史曲线与逐日明细继续保留，日报格式不变。
- 当前搜索只保存进入候选池的项目，不保证每个项目每天都有快照。覆盖率只说明观测完整度，不代表 GitHub 接口成功率、项目活跃度、统计置信度或付费价值。

人工验收（自动部署不代替以下检查）：

1. 在隔离的真实数据库副本上选择已知日期，手算 1 日差值与增长率，检查与 v0.2 一致；检查历史日期没有混入最新累计 Star。
2. 初期 7/30 日历史不足是预期结果；检查首次采集、漏采基线和漏采中间日的提示与覆盖分母，切换排序并刷新。
3. 同日重扫核对当天更新、覆盖天数不变、过去快照不变；检查登录、选题保存、扫描状态、日报下载仍正常。
4. 长期连续采集、真实副本恢复、7/30 日自然累积数据和商业机会仍需后续验收。CI fixture 不能代替生产验收。

面向 39–99 元中文部署教程的选题流程：发现近期受关注的 GitHub 工具，记录中文教程供给与部署门槛的人工调研，再决定是否制作教程。提供私有 Web Dashboard，保留 v0.1 的 GitHub REST 采集、可选 AI 初筛、SQLite 和每日 Markdown 报告。

## 阶段总结（截至 2026-10-28）

本节是当日的状态快照：**已验证成果**表示已有实现及验证记录；**待验收事项**表示现有能力仍需在真实使用条件下验证；**计划功能**仅列入后续路线图，不能据此视为已经交付。

### 已验证成果

- **版本状态**：v0.1 提供 GitHub REST 采集、SQLite、可选 AI 初筛和 Markdown 报告；v0.2 私有 Dashboard 及后续容错、升级修复已通过 [PR #1](https://github.com/harveychen6/openscout/pull/1) 合并到 main。合并不等于已发布或已部署生产环境。
- **工作台闭环**：今日 / 历史雷达、项目详情、真实日期的 Star 历史、39–99 元教程选题状态与调研记录、扫描运行状态和报告下载均已有实现。Star 日增量只在相邻日快照齐全时计算。
- **访问与权限**：密码哈希认证、会话、限流、CSRF / Origin / Host 防护和内容转义已有测试；开发环境验证了非 root 容器、回环端口映射与登录访问。默认使用 SSH 隧道，HTTPS 反代配置校验不等于真实 TLS 部署验收。
- **故障与升级**：已覆盖 SQLite 写入异常、真实 `SQLITE_BUSY`、数据库关闭、心跳失败、过期租约隔离和中断恢复；容器测试验证 root 的 0700 / 0600 旧数据先完整备份并校验，再交给 UID/GID 1000 迁移，旧仓库、Star 快照、AI 分析和报告保留。测试包含真实 SIGKILL / SIGTERM；过期恢复通过调旧心跳时间验证，不代表机器断电测试。
- **验证记录**：28 项自动化测试、1 项 Chromium 端到端测试、6 个容器升级 / 中断子场景通过，包含类型检查、Compose 校验与镜像构建的 [main CI](https://github.com/harveychen6/openscout/actions/runs/40633638879) 已通过。开发环境还完成过一次真实 GitHub 扫描，得到 30 个候选、30 条 Star 快照和对应 Markdown 条目，未启用付费 LLM；验证数据未提交到仓库。这是单次采集验证，不代表长期连续运行或商业验证。

### 待验收事项

以下事项不能仅凭 CI 通过判定完成：

- **目标使用环境**：由实际操作者核查 SSH 隧道、端口可达范围、登录 / 退出、选题编辑、手动扫描和报告下载；若选择 HTTPS 反代，还需验证证书、代理隔离与 Secure Cookie。当前没有生产部署验收结论。
- **真实旧数据升级与恢复**：在目标环境的旧库副本上，按下文顺序停止全部写入、备份、校验、交接权限和迁移，比对三张旧表摘要及报告，并完成一次备份恢复演练。自动化 fixture 验证不能代替真实数据验收，不应直接拿唯一生产数据试迁移。
- **连续采集稳定性**：在实际 GitHub 配额和网络条件下连续运行，检查失败 / 部分失败记录、缺失快照和同日重扫行为；尚无 7 天 / 30 天长期运行验收结论，也不能将单日候选称为“暴涨榜”。
- **真实 LLM**：选定服务、模型和预算后，验证真实接口兼容性、输出格式、成本和人工审核质量。现有 LLM 集成使用受控响应测试，未完成付费模型实测。
- **选题与业务效果**：人工核查中文教程供给、部署门槛、许可证和目标用户需求，判断调研记录是否足以支持选题。当前没有已验证的教程稀缺性、付费意愿、销售收入或盈利结论。

### v0.3–v0.6 开发路线图（计划功能）

以下为建议的递进顺序与验收目标，**均未作为这些版本交付，也不是已经承诺的发布日期**。已有的基础选题状态、调研文本和 Star 日快照继续复用，后续版本在其上增强；每阶段以独立 PR 和验收记录推进，发布、收费试点或部署另行决定。

| 版本 | 计划重点 | 建议验收标准 |
| --- | --- | --- |
| **v0.3：选题证据采集** | 建立 README / LICENSE / release / issue 证据包，记录来源、采集时间与仓库版本；将中文搜索关键词、教程链接、内容质量和部署门槛调研结构化，支持人工标记“待核实 / 已核实 / 无结论”。搜索数据源与接口另行选定。 | 至少 10 个候选有可追溯的证据包和人工调研记录；每条结论能回到原始来源，缺失或冲突的证据明确保留为未知，AI 建议不自动成为核实结论。 |
| **v0.4：可解释排序与选题决策** | 在证据基础上增强增长观察、中文内容供给、部署难度等排序依据，显示评分规则、证据与置信边界；增强现有选题状态的变更历史、人工决策理由与选题简报导出。7 天 / 30 天观察窗口仅在所需快照充分时计算。 | 固定样本的排序可按同一规则复算，缺失数据不会制造增长或教程稀缺结论；人工能查看并修正每个候选的选择理由，规则与状态变更可追溯。 |
| **v0.5：中文教程制作与隔离复现** | 建立教程模板、版本 / 环境清单、成本说明、故障排查、升级与回滚步骤；在人工审查许可证和运行步骤后，于有资源限制的隔离环境复现，记录验证结果，保持候选代码与管理后台隔离。 | 至少 1 篇教程能由另一位操作者在两份干净的隔离环境中按文档复现；环境版本、已知限制、清理 / 回滚方法与验证证据齐全。不得因采集了仓库就自动执行其中的代码。 |
| **v0.6：小规模付费试点与运营闭环** | 在已复现教程基础上规划 39–99 元的小规模收费试点，选择支付 / 交付方案，建立订单、交付、售后与退款记录；补齐备份恢复、运行告警和必要的数据保留机制。公开售卖入口与私有管理后台分别设计。 | 先在沙盒跑通购买、交付、退款与对账，再另行决定真实试点；试点前明确样本量、成本和成功标准，依据真实反馈判断是否继续，而不是预设收入。恢复演练与故障处理记录可核查。 |

路线图的业务验证依赖证据质量和真实用户反馈：v0.3 的证据不充分时不将 v0.4 的分数当作商业结论，v0.5 未复现的教程不进入 v0.6 收费试点。公开注册、多用户权限、支付和自动生产部署均不是当前 v0.2 已有功能。

## 四个工作区

- **今日雷达**：按上海日期展示当天实际采集的快照，可选择历史日期。优先按昨日到今日的 Star 差值排序，其次为总 Star；只有连续两天都有快照时才显示增量，缺失数据不会被当成零。每日重扫更新当天快照，不代表实时趋势。
- **项目详情与 Star 历史**：仓库描述、GitHub 链接、按真实日期绘制的 Star 曲线和明细，以及历史 AI 初筛。不会补造缺失日的 Star。
- **付费教程选题**：待调研 → 调研中 → 已选题 → 制作中 → 已发布，也可放弃；允许人工切换状态。保存 39–99 元整数售价、中文教程调研、部署验证记录和备注；选题列表支持状态筛选。这里管理选题，不含支付或内容售卖。
- **扫描运行状态**：手动触发一次扫描，查看最近 50 次 Web / CLI 运行的开始结束时间、候选数、AI 数、失败次数和报告下载。运行中手动刷新。跨进程共享扫描锁，避免 Web 与定时 CLI 同时扫描；心跳超过两分钟的遗留运行标记中断。

中文教程稀缺、部署门槛、许可证和付费需求都需要人工举证。AI 只分析仓库元数据，不会自动证明这些条件；“有记录”只表示填了调研内容，不表示结论已核实。

## 安全访问与登录

默认只经 SSH 隧道访问，不开放无 HTTPS 的公网后台。

- 原生运行监听 `127.0.0.1:3000`；Compose 只发布 `127.0.0.1:3000:3000`。不要改成 `3000:3000` 或 `0.0.0.0:3000:3000`。
- 必须配置 `DASHBOARD_PASSWORD_HASH`，不提供默认密码；缺失或格式错误时拒绝启动。使用 scrypt 哈希，明文密码不写入配置。建议使用密码管理器生成强密码。
- 会话有效期 12 小时，Cookie 为 HttpOnly、SameSite=Strict；数据库只存会话令牌的 SHA-256 摘要。退出会撤销当前会话。
- 写操作验证 Origin 与 CSRF 令牌，拒绝不可信 Host，外部内容转义并使用 CSP；每个来源 IP 在 15 分钟内最多允许 5 次失败登录。SSH 隧道下使用者共享来源 IP；限流为进程内状态，重启会重置。
- 不信任 `X-Forwarded-*`。默认访问地址必须为 `localhost`、`127.0.0.1` 或 `[::1]`，不支持直接用服务器 IP 访问 HTTP。
- 若自行配置 HTTPS 反向代理，设置 `DASHBOARD_ORIGIN=https://scout.example.com`，要求精确 Host / Origin 并启用 Secure Cookie。此设置不会替你配置 TLS；后端端口仍应只在回环或受控私网可达，禁止直接暴露。
- `DASHBOARD_CONTAINER_LOOPBACK=1` 仅允许容器内监听所有接口，安全边界是宿主机的回环端口映射，不是 TLS 替代品。

## 快速启动（Docker Compose）

需要 Docker Compose v2、SSH 和本地 Bash。此步骤用于启动你自己环境中的服务；生产自动部署另见下文。以下复制 `.env` 的命令仅用于首次安装；已有配置请保留，按 `.env.example` 补齐新变量。

```bash
cp .env.example .env
chmod 600 .env
mkdir -p data
# 以下权限设置只用于首次安装的空目录。已有数据库必须先按“从 v0.1 升级”操作，不能提前 chown。
# 容器使用 node 用户（UID/GID 1000）。
sudo chown 1000:1000 data
sudo chmod 700 data

docker compose build

# 密码以隐藏方式输入，仅通过 stdin 传入，不进入命令历史。
read -rs -p '管理密码（至少 12 字符）: ' scout_password; echo
printf '%s' "$scout_password" | docker compose run --rm -T --no-deps openscout npm run --silent password
unset scout_password
# 将输出的 scrypt:... 哈希填入 .env 的 DASHBOARD_PASSWORD_HASH。
# 可选：填写 GITHUB_TOKEN；启用 AI 再填写 LLM_API_KEY 和 LLM_MODEL。

docker compose up -d
docker compose ps
docker compose logs --tail=50 openscout
```

在自己的电脑建立隧道（`user@server` 换成实际 SSH 登录地址）：

```bash
ssh -N -L 127.0.0.1:3000:127.0.0.1:3000 user@server
```

浏览器打开 `http://127.0.0.1:3000`，输入生成哈希时的原密码。若本地 3000 被占用，可将 `-L` 第一个端口改成 13000，并在浏览器访问该本地端口。首次没有数据，在“扫描状态”点击“运行一次扫描”。

健康检查访问登录页，不返回数据库内容。容器以非 root 用户运行，限制 Linux capabilities，并通过 `.dockerignore` 排除密钥、数据库和本地依赖。

## 原生开发与测试

### 本地页面开发（Windows）

在项目目录运行 `npm run dev`，或使用 PowerShell：

```powershell
.\scripts\dev.ps1
```

启动器优先使用项目 `.local-runtime/node.exe`，否则使用系统 Node，要求版本至少为 22.22.2；首次使用需先按下文安装依赖。默认打开地址为 `http://127.0.0.1:13000`，无需 SSH 隧道或服务器部署。首次自动生成随机本地登录密码，保存在 `.local-runtime/development-password.txt`；不要上传或分享该文件。

本地设置在 `.env.development.local`，数据库在 `data/development/openscout.db`，均已被 Git 忽略。开发启动器不使用生产 `.env`，外部 API 设置只从本地配置读取；不会自动扫描，初始页面没有生产数据。需要真实采集时显式配置本地 GitHub token 并手动扫描；AI 默认关闭。修改本地配置后需重新运行启动命令。

保存已加载源码后服务自动重启，刷新浏览器查看效果；此功能不自动刷新浏览器。按 Ctrl+C 停止。页面和逻辑验证通过后再推送开发分支；合并 main 后进入自动部署流程。本地 Windows 不替代 Linux CI 的容器、权限和部署验证。

### 长期分支约定

- `develop`：长期开发分支，日常本地修改、预览和验证后推送，CI 通过后等待发布；不会自动部署生产。
- `main`：长期发布分支，通过 `develop → main` 的 PR 发布，合并后运行 main CI 并按既有开关自动部署。未经用户授权不合并或直接推送 main。
- 大功能或并行任务可从 develop 建临时分支，通过 PR 合回 develop；只清理已合并临时分支，保留 develop/main。
- develop→main 发布使用普通 merge，保留共同历史；发布后将 main 同步回 develop。紧急修复从 main 建分支，发布后也同步回 develop。不强推或重写长期分支历史。

使用 Node **22.22.2 或更新版本**，以及 Python 3、make、g++（SQLite 原生模块没有可用预编译包时使用）。使用锁文件安装：

```bash
npm ci
cp .env.example .env
chmod 600 .env
read -rs -p '管理密码（至少 12 字符）: ' scout_password; echo
printf '%s' "$scout_password" | npm run --silent password
unset scout_password
# 将哈希填入 .env 的 DASHBOARD_PASSWORD_HASH。
npm run typecheck
npm test
# 浏览器端到端测试（首次安装 Chromium）
npx playwright install chromium
npm run test:browser
# 或使用已安装的 Chromium：PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:browser
npm start
```

`npm test` 使用临时数据库和受控 GitHub / LLM 响应，覆盖 v0.1 数据迁移、连续 / 缺失日的 Star 展示、选题校验与持久化、扫描锁与中断、失败与部分失败、登录与退出、过期会话、限流、CSRF / Origin / Host 防护、内容转义、报告访问控制。不会请求真实付费 LLM，也不会修改 `data/`。浏览器测试另外覆盖真实表单登录、页面导航、选题编辑、扫描和报告下载、390px 移动布局及退出登录；GitHub Actions 执行上述检查。

不配置登录哈希也可单独运行批处理：

```bash
npm run scan
# 或在 Compose 环境复用相同 data 卷与 .env；不会启动第二个 Web 服务。
docker compose run --rm --no-deps openscout npm run scan
ls data/report-*.md
```

### 配置项

| 配置 | 默认 / 用途 |
| --- | --- |
| `DASHBOARD_PASSWORD_HASH` | Web 必需，使用 `npm run password` 生成；扫描 CLI 不需要 |
| `DASHBOARD_HOST` | 原生为 `127.0.0.1`；容器中由 Compose 设置 |
| `PORT` | 3000；Compose 内请保持 3000，外部本地端口可改映射 |
| `DASHBOARD_ORIGIN` | 可选，仅在已配置 HTTPS 反向代理时设置为其 origin |
| `DATA_DIR` | 原生 `./data`，容器 `/app/data` |
| `GITHUB_TOKEN` | 可选 GitHub REST token，用于提高搜索配额；Git 的平台代理凭据不等同于 REST token |
| `MAX_CANDIDATES` / `MAX_ANALYSES` | 默认 30 / 10，允许 0–100 整数 |
| `LLM_API_KEY` / `LLM_MODEL` | 两者均有值时才调用 AI；不配置仍正常生成候选与报告 |
| `LLM_BASE_URL` | 默认 `https://api.openai.com/v1`；只支持 HTTPS 的兼容 API |

需要网络访问 `api.github.com:443`；启用 AI 还需要所选 API 域名。依赖安装需要 npm registry，首次构建可能需要 GitHub 的 SQLite 预编译包或本地编译。遇到企业 / 云代理时使用受信任 CA，不要关闭 TLS 校验。Node 22.22.2 支持 `NODE_OPTIONS=--use-env-proxy`；按实际代理配置启用。Docker 构建可传入 `--build-arg HTTPS_PROXY`、`--build-arg HTTP_PROXY` 和可选 BuildKit CA secret `--secret id=npm_ca,src=/path/to/ca.pem`，CA 不会保留到镜像层。运行时仍需单独挂载 CA 并设置 `NODE_EXTRA_CA_CERTS`。

### 扫描状态与失败处理

- `succeeded`：所有 GitHub 查询及已启用的 AI 分析成功。有效的空搜索也可能为零候选。
- `partial`：部分 GitHub 查询或 AI 分析失败，保留已成功采集的数据。
- `failed`：所有 GitHub 查询失败，或报告写入 / 配置等执行错误。
- `interrupted`：主动终止，或检测到遗留运行心跳超时。

失败与部分失败时 CLI 返回非零退出码；报告中也注明失败，不能把“生成文件”当成采集成功。上游响应正文、Token、原始异常不保存到页面或日志；运行状态保留计数和安全提示，排查时检查域名放行、配额、凭据与数据目录权限。同日重扫会更新同日快照和 `report-YYYY-MM-DD.md`；历史运行的报告链接因此指向当天最新版本，而运行计数独立保留。

扫描锁覆盖 SQLite 文件共享的 CLI 与 Web 进程，不覆盖不同数据目录。心跳写入异常会中止在途请求，不会从计时器抛出未捕获异常；数据库故障不会被记为 LLM 请求失败。若结束状态也无法写入，运行会暂留 `running`；数据库恢复且最后一次持久化心跳超过两分钟后，启动、扫描触发或状态页访问会将其回收为 `interrupted`。未过期的租约不会被容器重启立即抢占，过期旧进程也不能复活心跳、覆盖新状态或继续发布结果。不要让多个不同时钟的宿主机共享 SQLite 文件，也不要把 SQLite 放在网络文件系统。手动关停会取消在途请求并记录中断。扫描批量写入仓库和快照使用同一事务；AI 保存失败会使扫描失败并保留此前成功的分析。结束状态写入被拒绝时不会覆盖已有的当日报告；SQLite 事务与文件系统无法在机器断电时提供跨资源原子性，因此硬中断后应以运行记录和数据库完整性检查为准，遗留 `.tmp` 文件不是已完成报告。

## 从 v0.1 升级 / 备份

升级按 **停止全部写入 → 完整备份并验证 → 更改所有权 → 非 root 迁移并验证 → 按需启动** 的顺序执行。v0.1 可能留下 root 所有的 0600 数据库、WAL / SHM 和 0700 目录；不能先 `chown` 再备份，也不能只复制主 `.db` 而漏掉尚未 checkpoint 的 WAL。不要通过删除数据库、重建空目录或 `chmod 777` 解决权限错误。

1. 暂停 cron / systemd 等定时任务，停止全部 Web、一次性 CLI 和手动扫描进程，确认没有任何写入者。`docker compose down` 不能代替检查独立运行的 CLI 容器。`--offline` 是对已停写的显式声明，工具不会替你停止外部任务。
2. 保留原 `.env`，构建新镜像；构建不会访问数据卷。不要此时运行 `up` 或扫描。
3. 运行离线准备工具。它先复制整个目录（包括 WAL、SHM、Markdown 和其他普通文件），验证所有文件 SHA-256、SQLite 完整性及三张旧表的行数 / 内容摘要，然后才把**原数据目录**交给 UID/GID 1000。符号链接、不可读文件、源文件变化或备份失败都会拒绝交接。备份目录在数据目录之外，由 root 保护，工具不会迁移源库。

```bash
docker compose down
# 确认 cron、独立 CLI 等所有写入者也已停止。
docker compose build
mkdir -p backups
docker compose run --rm --no-deps --user 0 \
  --cap-add CHOWN --cap-add FOWNER --cap-add DAC_OVERRIDE \
  -v "$PWD/backups:/app/backups" --entrypoint node openscout \
  --import tsx scripts/prepare-upgrade.ts --offline
# 只有输出“旧数据已完整备份并校验；所有权已交给 UID/GID 1000”才继续。
# 保存输出中的备份路径、三张旧表的行数和 SHA-256 摘要。
```

准备命令显式添加 `CHOWN`、`FOWNER`、`DAC_OVERRIDE`，用于读取旧权限目录及交接所有权；这是一次性维护进程的权限，Web 服务仍保留 `cap_drop: ALL` 和非 root 用户。不能仅加 `--user 0`，因为 Compose 默认已移除这些能力。

备份位于 `backups/v0.1-<时间>-<UUID>/data/`，旁边的 `manifest.json` 保存原文件权限、所有权、大小、SHA-256 与三张旧表摘要。校验 SQLite 时使用一次性副本，避免污染原始备份的 SHM。仅有目录而没有已完成的 `manifest.json` 不算验证成功的备份。工具若在权限交接中失败，应保留备份、排除权限问题后重试，不能直接启动服务。

4. 使用镜像默认的非 root 用户单独迁移，比较输出的三张旧表行数和 SHA-256 与离线准备工具输出，必须一致。命令拒绝以 root 运行或为缺失的旧库创建空数据库。

```bash
docker compose run --rm --no-deps --entrypoint node openscout \
  --import tsx scripts/migrate.ts
# 必须退出码为 0，且旧数据摘要一致。此命令不启动 Web，也不请求 GitHub / LLM。
```

首次检测到 v0.1 schema 时，迁移还会先在 `data/backups/v0.1-<UUID>.db` 创建一份包含已提交 WAL 内容的 SQLite 一致性备份，并验证三张旧表摘要；失败时拒绝执行 DDL。新增表和索引在单个 SQLite 事务中创建，失败整体回滚。后续正常启动不会反复创建迁移备份。

5. 迁移验证通过后，按前文生成并配置管理密码哈希。需要启动自己的开发 / 测试实例时，再执行 `docker compose up -d` 并经 SSH 隧道登录。这里只提供操作说明，不自动部署生产服务器。

新版保留原 `repositories`、`snapshots`、`analyses` 和 Markdown，只新增 `topics`、`scan_runs`、`sessions` 与索引。v0.1 没有运行记录，旧扫描不会被追溯伪造为成功运行。恢复时先停写，保留故障目录，将完整验证备份复制到独立恢复目录并核查摘要；不要覆盖或删除唯一的旧数据与备份。不要把测试生成的 fixture 数据当成真实候选。

### 容器升级与中断测试

```bash
docker build -t openscout:v0.2-review .
npm run test:containers
# 测试其他镜像：OPENSCOUT_TEST_IMAGE=openscout:ci npm run test:containers
```

此测试使用独立 Docker 命名卷，模拟 root 的 0700 目录 / 0600 数据文件、已提交 WAL 与未提交事务，验证备份失败不改权限、非 root 权限交接、迁移前后全部旧行与报告不变。扫描容器实际接收 SIGKILL / SIGTERM；重启检查未提交写入回滚、有效租约不被抢占、过期状态回收以及新扫描可继续。为避免 CI 等待两分钟，**实际杀死容器后**将心跳时间调旧再测试过期恢复。容器和命名卷在结束时清理；测试不挂载真实 `data/`。GitHub Actions 同时执行单元测试、浏览器测试、镜像构建及上述容器测试。

选题笔记、密码哈希和 API key 都应按私有信息保护。不要提交 `.env`、`data/` 或带凭据的日志。此版本为单管理员工作台，不含多用户权限或互联网公开注册。重置密码时先停止后台，更新哈希，并清空 SQLite `sessions` 表以撤销已有会话，然后重启。

## 可选定时扫描

默认不安装 cron。需要时按服务器实际时区设置，例如服务器为 Asia/Shanghai 时每天 07:00：

```cron
0 7 * * * cd /opt/openscout && /usr/bin/docker compose run --rm --no-deps openscout npm run scan >> /opt/openscout/cron.log 2>&1
```

先确认 `date +%Z` 和 `command -v docker`。与 Web 扫描撞车时会拒绝第二个运行，不会重复写入。


## 构建与发布职责

本地进行真实副本与浏览器验收，CI 完成测试并导出私有镜像产物；服务器只加载产物，不构建源码。发布包、安装、回滚与临时资源清单见 [产物部署说明](docs/operations/artifact-deployment.md)。配置并启用 `OPENSCOUT_AUTO_DEPLOY=true` 后，main push 的完整 CI 成功会自动部署；默认关闭。一次性服务器和凭据设置、故障处理与回滚见上述说明。
