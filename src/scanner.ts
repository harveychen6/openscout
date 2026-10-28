import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { type Db, recoverStaleScans, shanghaiDay } from './db.js';

const repoSchema = z.object({
  full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  description: z.string().nullable().default(''), html_url: z.string(),
  language: z.string().nullable().default(''), stargazers_count: z.number().int().nonnegative(),
  updated_at: z.string(), fork: z.boolean(),
});
type Repo = z.infer<typeof repoSchema>;
const analysisSchema = z.object({
  summary: z.string(), users: z.union([z.string(), z.array(z.string())]), opportunities: z.array(z.string()),
  risks: z.array(z.string()), next_step: z.string(), confidence: z.number().min(0).max(1),
});
export class ScanBusyError extends Error {}
export class ScanLeaseLostError extends Error {}
export interface ScanOptions {
  dataDir: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}
const boundedInt = (value: string | undefined, fallback: number, max: number) => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`扫描数量必须为 0–${max} 的整数`);
  return n;
};

export function startScan(db: Db, options: ScanOptions) {
  const env = options.env ?? process.env;
  const maxCandidates = boundedInt(env.MAX_CANDIDATES, 30, 100);
  const maxAnalyses = boundedInt(env.MAX_ANALYSES, 10, 100);
  const id = randomUUID();
  db.transaction(() => {
    recoverStaleScans(db);
    if (db.prepare("SELECT id FROM scan_runs WHERE status='running'").get()) throw new ScanBusyError('已有扫描正在运行');
    const timestamp = new Date().toISOString();
    db.prepare("INSERT INTO scan_runs(id,status,started_at,heartbeat_at) VALUES(?,'running',?,?)").run(id, timestamp, timestamp);
  })();
  return { id, completion: execute() };

  async function execute() {
    const heartbeatController = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, heartbeatController.signal]) : heartbeatController.signal;
    let heartbeatError: unknown;
    const assertLease = () => {
      signal.throwIfAborted();
      if (!db.prepare("SELECT 1 FROM scan_runs WHERE id=? AND status='running' AND heartbeat_at >= ?")
        .get(id, new Date(Date.now() - 120000).toISOString())) throw new ScanLeaseLostError('扫描租约已失效');
    };
    const heartbeat = setInterval(() => {
      if (signal.aborted) return;
      try {
        const result = db.prepare("UPDATE scan_runs SET heartbeat_at=? WHERE id=? AND status='running' AND heartbeat_at >= ?")
          .run(new Date().toISOString(), id, new Date(Date.now() - 120000).toISOString());
        if (result.changes !== 1) throw new ScanLeaseLostError('扫描租约已失效');
      } catch (error) {
        // Timer callbacks must never throw outside completion's error boundary.
        heartbeatError = error;
        heartbeatController.abort(error);
      }
    }, 10000);
    heartbeat.unref();
    let temporaryReport: string | undefined;
    let candidates = 0, analyzed = 0, queryErrors = 0, analysisErrors = 0;
    const request = options.fetch ?? fetch;
    async function fetchJson(url: string, init: RequestInit = {}) {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        const timeout = AbortSignal.timeout(25000);
        const requestSignal = AbortSignal.any([signal, timeout]);
        const response = await request(url, { ...init, signal: requestSignal });
        if (response.ok) return response.json();
        if ((response.status === 429 || response.status >= 500) && attempt < 2) {
          await delay(1500 * (attempt + 1), undefined, { signal });
          continue;
        }
        // Do not persist response bodies: they may contain credentials or provider internals.
        throw new Error(`HTTP ${response.status}`);
      }
      throw new Error('重试次数耗尽');
    }
    try {
      assertLease();
      const now = new Date(), day = shanghaiDay(now);
      const daysAgo = (n: number) => new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);
      const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenScout/0.2', 'X-GitHub-Api-Version': '2022-11-28' };
      if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const queries = [`created:>${daysAgo(30)} stars:>20 archived:false`, `pushed:>${daysAgo(7)} stars:>100 archived:false topic:ai-agent`];
      const repoMap = new Map<string, Repo>();
      for (const q of queries) {
        const url = new URL('https://api.github.com/search/repositories');
        for (const [k, v] of Object.entries({ q, sort: 'stars', order: 'desc', per_page: '50' })) url.searchParams.set(k, v);
        try {
          const result = z.object({ items: z.array(repoSchema) }).parse(await fetchJson(url.toString(), { headers }));
          for (const repo of result.items) repoMap.set(repo.full_name, repo);
        } catch { signal.throwIfAborted(); queryErrors++; }
      }
      const repos = [...repoMap.values()].filter(r => !r.fork).sort((a, b) => b.stargazers_count - a.stargazers_count).slice(0, maxCandidates);
      candidates = repos.length;
      const saveRepo = db.prepare(`INSERT INTO repositories(full_name,description,html_url,language,stars,updated_at,last_seen) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(full_name) DO UPDATE SET description=excluded.description,html_url=excluded.html_url,language=excluded.language,stars=excluded.stars,updated_at=excluded.updated_at,last_seen=excluded.last_seen`);
      const saveSnapshot = db.prepare('INSERT OR REPLACE INTO snapshots(full_name,day,stars) VALUES(?,?,?)');
      db.transaction(() => {
        assertLease();
        for (const r of repos) {
          saveRepo.run(r.full_name, r.description || '', r.html_url, r.language || '', r.stargazers_count, r.updated_at, day);
          saveSnapshot.run(r.full_name, day, r.stargazers_count);
        }
      })();
      const analyses: { repo: Repo; analysis: z.infer<typeof analysisSchema> }[] = [];
      if (env.LLM_API_KEY && env.LLM_MODEL) {
        const base = new URL(env.LLM_BASE_URL || 'https://api.openai.com/v1');
        if (base.protocol !== 'https:' || base.username || base.password) throw new Error('LLM API 必须使用不含凭据的 HTTPS 地址');
        for (const repo of repos.slice(0, maxAnalyses)) {
          signal.throwIfAborted();
          let analysis: z.infer<typeof analysisSchema>;
          try {
            const prompt = `仅依据提供的仓库元数据做初筛。不要声称已验证中文内容稀缺、付费需求或部署成功。返回JSON对象，字段summary,users,opportunities(字符串数组),risks(字符串数组),next_step,confidence(0-1)。仓库：${JSON.stringify({ name: repo.full_name, description: repo.description, language: repo.language, stars: repo.stargazers_count, url: repo.html_url })}`;
            const response = await fetchJson(`${base.toString().replace(/\/$/, '')}/chat/completions`, {
              method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LLM_API_KEY}` },
              body: JSON.stringify({ model: env.LLM_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.2, response_format: { type: 'json_object' } }),
            });
            const raw = response.choices?.[0]?.message?.content;
            analysis = analysisSchema.parse(JSON.parse(raw));
          } catch { signal.throwIfAborted(); analysisErrors++; continue; }
          db.transaction(() => {
            assertLease();
            db.prepare('INSERT OR REPLACE INTO analyses(full_name,day,report_json) VALUES(?,?,?)').run(repo.full_name, day, JSON.stringify(analysis));
          })();
          analyses.push({ repo, analysis });
          analyzed = analyses.length;
        }
      }
      analyzed = analyses.length;
      const status = queryErrors === queries.length ? 'failed' : queryErrors || analysisErrors ? 'partial' : 'succeeded';
      const report = [`# OpenScout 日报 ${day}`, '', '> 注意：这是基于仓库元数据的初筛；中文供给、部署难度、商业需求均未验证。', '',
        `扫描状态：${status}；GitHub 查询失败 ${queryErrors} 次，AI 分析失败 ${analysisErrors} 次。`,
        `采集 ${candidates} 个候选，AI 分析 ${analyzed} 个。`, '', '## 候选仓库',
        ...repos.map((r, i) => `${i + 1}. [${r.full_name}](https://github.com/${r.full_name}) — ⭐ ${r.stargazers_count} — ${String(r.description || '').replace(/\n/g, ' ').slice(0, 180)}`),
        '', '## AI 初筛', ...analyses.flatMap(({ repo, analysis }) => [`### ${repo.full_name}`, '```json', JSON.stringify(analysis, null, 2), '```'])].join('\n');
      const file = join(options.dataDir, `report-${day}.md`);
      assertLease();
      temporaryReport = `${file}.${id}.tmp`;
      writeFileSync(temporaryReport, report, { flag: 'wx', mode: 0o600 });
      db.transaction(() => {
        assertLease();
        const result = db.prepare("UPDATE scan_runs SET status=?,finished_at=?,candidates=?,analyzed=?,query_errors=?,analysis_errors=?,report_path=?,message=? WHERE id=? AND status='running'")
          .run(status, new Date().toISOString(), candidates, analyzed, queryErrors, analysisErrors, file,
            queryErrors || analysisErrors ? '部分请求失败，请检查网络、API 配额与凭据；空报告不代表采集成功' : '', id);
        if (result.changes !== 1) throw new ScanLeaseLostError('扫描租约已失效');
        // A rejected terminal-state write must not replace a previous daily report.
        renameSync(temporaryReport!, file);
      })();
      temporaryReport = undefined;
      return { id, status, day, candidates, analyzed, report: file };
    } catch (error) {
      const primaryError = heartbeatError ?? error;
      const interrupted = primaryError instanceof ScanLeaseLostError || (!heartbeatError && options.signal?.aborted);
      try {
        // Fence stale owners: never overwrite a recovered or completed run.
        db.prepare("UPDATE scan_runs SET status=?,finished_at=?,candidates=?,analyzed=?,query_errors=?,analysis_errors=?,message=? WHERE id=? AND status='running'")
          .run(interrupted ? 'interrupted' : 'failed', new Date().toISOString(), candidates, analyzed, queryErrors, analysisErrors,
            heartbeatError && !interrupted ? '扫描心跳写入失败，已停止扫描；请检查 SQLite 可写性与锁竞争' : interrupted ? '扫描已被终止或租约失效' : '扫描执行失败，请检查 SQLite、数据目录权限、配置与服务日志', id);
      } catch (stateError) {
        // Leave the durable running row for lease-expiry recovery if SQLite is unavailable.
        throw new AggregateError([primaryError, stateError], '扫描失败且无法保存结束状态；数据库恢复后将按过期租约回收');
      }
      throw primaryError;
    } finally {
      clearInterval(heartbeat);
      if (temporaryReport) {
        try { rmSync(temporaryReport, { force: true }); } catch { /* Keep the primary failure. */ }
      }
    }
  }
}
