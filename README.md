# OpenScout v0.1 — GitHub 商业机会雷达

**状态**：可运行的采集 + SQLite + 可选 LLM 初筛 + Markdown 报告；不包含 Web UI、中文供给验证、真实 Star 增长排名或商业评分。每日 Star 快照用于未来计算真实增量。

## 快速启动（Docker）

```bash
cp .env.example .env
# 编辑 .env，填写 GITHUB_TOKEN（建议）；需要 AI 分析时填写 LLM_API_KEY 和 LLM_MODEL
mkdir -p data
docker compose build
docker compose run --rm openscout
ls data/report-*.md
```

不配置 LLM 时仍可生成候选报告；GitHub API 未认证额度较低。不要提交 .env、data 或日志中的敏感信息。

## 定时运行

在服务器上使用 `crontab -e`，按服务器时区调整，例如服务器采用 Asia/Shanghai 时：

```cron
0 7 * * * cd /opt/openscout && /usr/bin/docker compose run --rm openscout >> /opt/openscout/cron.log 2>&1
```

先通过 `date +%Z` 确认时区。Docker Compose 命令路径通过 `command -v docker` 确认。

## 数据边界

- 使用 GitHub 官方 REST 搜索接口，不抓取 Trending 网页。
- Star 快照只有连续采集后才能计算真实增长，当前列表不能称为 Star 暴涨排行。
- AI 只根据仓库元数据初筛；不把中文内容供给、安装难度、许可证或付费意愿标为已核实。
- 部署前审查开源许可证、仓库安全性与第三方服务条款。
- 若全部 API 请求失败，报告可能为空；应检查日志和凭据。

## 下一步

1. 采集 README / LICENSE / issue 证据并建立可解释评分。
2. 引入中文搜索证据及人工核验状态。
3. Web Dashboard、认证、人工审批与安全隔离的部署验证。
