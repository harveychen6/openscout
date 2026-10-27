# OpenScout v0.2 — GitHub 中文付费教程选题工作台

面向 39–99 元中文部署教程的选题流程：发现近期受关注的 GitHub 工具，记录中文教程供给与部署门槛的人工调研，再决定是否制作教程。提供私有 Web Dashboard，保留 v0.1 的 GitHub REST 采集、可选 AI 初筛、SQLite 和每日 Markdown 报告。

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

需要 Docker Compose v2、SSH 和本地 Bash。此步骤只启动你自己环境中的服务；仓库不含生产部署或自动发布操作。以下复制 `.env` 的命令仅用于首次安装；已有配置请保留，按 `.env.example` 补齐新变量。

```bash
cp .env.example .env
chmod 600 .env
mkdir -p data
# 容器使用 node 用户（UID/GID 1000）；确保 data 及已有数据库归该用户可读写。
# 按宿主机权限执行；已有数据请先按下文备份。
sudo chown -R 1000:1000 data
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

扫描锁覆盖 SQLite 文件共享的 CLI 与 Web 进程，不覆盖不同数据目录。异常退出的锁最长两分钟后可回收。不要让多个不同时钟的宿主机共享 SQLite 文件，也不要把 SQLite 放在网络文件系统。手动关停会取消在途请求并记录中断。

## 从 v0.1 升级 / 备份

先停止旧定时任务和所有写数据库的进程，备份整个 `data/`（包括存在时的 `openscout.db-wal`、`openscout.db-shm` 和报告），再构建和启动新版。不要在复制过程中继续扫描。

```bash
# 在旧服务目录执行；旧任务若由 cron 管理，还需先暂停对应 cron。
docker compose down
cp -a data "data.backup-$(date +%Y%m%d-%H%M%S)"
```

新版复用 `data/openscout.db`，只新增 `topics`、`scan_runs`、`sessions` 表与扫描锁索引，保留原有 `repositories`、`snapshots`、`analyses` 和 Markdown。v0.1 没有运行记录，旧扫描不会被追溯伪造为成功运行。不要把测试生成的 fixture 数据当成真实候选。

选题笔记、密码哈希和 API key 都应按私有信息保护。不要提交 `.env`、`data/` 或带凭据的日志。此版本为单管理员工作台，不含多用户权限或互联网公开注册。重置密码时先停止后台，更新哈希，并清空 SQLite `sessions` 表以撤销已有会话，然后重启。

## 可选定时扫描

默认不安装 cron。需要时按服务器实际时区设置，例如服务器为 Asia/Shanghai 时每天 07:00：

```cron
0 7 * * * cd /opt/openscout && /usr/bin/docker compose run --rm --no-deps openscout npm run scan >> /opt/openscout/cron.log 2>&1
```

先确认 `date +%Z` 和 `command -v docker`。与 Web 扫描撞车时会拒绝第二个运行，不会重复写入。
