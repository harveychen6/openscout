import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, resolve, sep } from 'node:path';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { Auth } from './auth.js';
import { type Db, recoverStaleScans } from './db.js';
import type { GrowthWindow } from './growth.js';
import { parseRadarFilters, RadarFilterError } from './radar-filters.js';
import { ScanBusyError, startScan, type ScanOptions } from './scanner.js';
import { layout, loginPage, projectPage, radarPage, runsPage, statusLabels, stylesheet, topicsPage } from './views.js';

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const topicSchema = z.object({
  status: z.enum(['backlog', 'researching', 'selected', 'writing', 'published', 'rejected']),
  price: z.string().regex(/^\d{2}$/).transform(Number).pipe(z.number().int().min(39).max(99)),
  chinese_evidence: z.string().max(5000), deployment_evidence: z.string().max(5000), notes: z.string().max(5000),
});
const validDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
async function form(req: IncomingMessage): Promise<URLSearchParams> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') throw new HttpError(415, '需要表单格式');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) throw new HttpError(413, '表单内容过长');
    chunks.push(chunk);
  }
  const values = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const keys = [...values.keys()];
  if (new Set(keys).size !== keys.length) throw new HttpError(400, '表单字段重复');
  return values;
}
export interface WebOptions {
  db: Db;
  dataDir: string;
  passwordHash: string;
  origin?: string;
  scanOptions?: Omit<ScanOptions, 'dataDir' | 'signal'>;
}
export function createDashboard(options: WebOptions) {
  const { db } = options;
  const configuredOrigin = options.origin ? new URL(options.origin) : null;
  if (configuredOrigin && (configuredOrigin.protocol !== 'https:' || configuredOrigin.username || configuredOrigin.password || configuredOrigin.pathname !== '/' || configuredOrigin.search || configuredOrigin.hash)) {
    throw new Error('DASHBOARD_ORIGIN 必须为不含路径或凭据的 HTTPS origin');
  }
  const auth = new Auth(db, options.passwordHash, !!configuredOrigin);
  const controller = new AbortController();
  const running = new Set<Promise<unknown>>();
  const server = createServer((req, res) => { void handle(req, res); });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 50;
  server.keepAliveTimeout = 5000;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    // Preserve same-origin form Origin headers while withholding referrers externally.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    if (configuredOrigin) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const send = (status: number, content: string, type = 'text/html; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type }); res.end(content);
    };
    const redirect = (path: string) => { res.writeHead(303, { Location: path }); res.end(); };
    try {
      const host = req.headers.host;
      if (!host || !/^[a-zA-Z0-9.:[\]-]+$/.test(host)) throw new HttpError(400, '无效 Host');
      const origin = `${configuredOrigin ? 'https' : 'http'}://${host}`;
      const requestOrigin = new URL(origin);
      if (configuredOrigin ? requestOrigin.origin !== configuredOrigin.origin : !['localhost', '127.0.0.1', '[::1]'].includes(requestOrigin.hostname)) throw new HttpError(403, '此管理后台仅允许配置的访问地址');
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, '无效请求地址');
      const url = new URL(req.url, origin);
      if (!['GET', 'POST'].includes(req.method || '')) throw new HttpError(405, '不支持的请求方法');
      if (req.method === 'POST' && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site')) throw new HttpError(403, '请求来源不匹配');
      if (req.method === 'GET' && url.pathname === '/style.css') return send(200, stylesheet, 'text/css; charset=utf-8');
      const identity = auth.read(req.headers.cookie);
      if (url.pathname === '/login') {
        if (req.method === 'GET') return identity ? redirect('/') : send(200, loginPage());
        const data = await form(req);
        const password = data.get('password') || '';
        const result = auth.login(req.socket.remoteAddress || 'unknown', password);
        if (result === 'limited') { res.setHeader('Retry-After', '900'); return send(429, loginPage('尝试次数过多，请 15 分钟后重试')); }
        if (!result) return send(401, loginPage('密码错误'));
        if (identity) auth.logout(identity.token);
        res.setHeader('Set-Cookie', auth.cookie(result.token));
        return redirect('/');
      }
      if (!identity) return redirect('/login');
      const session = identity.session;
      if (req.method === 'POST') {
        const data = await form(req);
        if (data.get('csrf') !== session.csrf) throw new HttpError(403, '表单验证失败，请刷新页面重试');
        if (url.pathname === '/logout') {
          auth.logout(identity.token);
          res.setHeader('Set-Cookie', auth.cookie('', true));
          return redirect('/login');
        }
        if (url.pathname === '/scans') {
          try {
            const scan = startScan(db, { ...options.scanOptions, dataDir: options.dataDir, signal: controller.signal });
            running.add(scan.completion);
            // Scanner persists failure details; never log credentials or provider response bodies.
            void scan.completion.catch(() => console.error('扫描执行失败，请查看扫描状态')).finally(() => running.delete(scan.completion));
          } catch (error) { if (error instanceof ScanBusyError) throw new HttpError(409, error.message); throw error; }
          return redirect('/runs');
        }
        const match = /^\/projects\/([^/]+)\/([^/]+)\/topic$/.exec(url.pathname);
        if (match) {
          const name = decodeURIComponent(`${match[1]}/${match[2]}`);
          if (!db.prepare('SELECT 1 FROM repositories WHERE full_name=?').get(name)) throw new HttpError(404, '项目不存在');
          const parsed = topicSchema.safeParse(Object.fromEntries(data));
          if (!parsed.success) throw new HttpError(400, '选题状态、售价或调研内容无效；售价需为 39–99 元整数，文本限 5000 字符');
          const t = parsed.data;
          db.prepare(`INSERT INTO topics(full_name,status,price,chinese_evidence,deployment_evidence,notes,updated_at) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(full_name) DO UPDATE SET status=excluded.status,price=excluded.price,chinese_evidence=excluded.chinese_evidence,deployment_evidence=excluded.deployment_evidence,notes=excluded.notes,updated_at=excluded.updated_at`)
            .run(name, t.status, t.price, t.chinese_evidence, t.deployment_evidence, t.notes, new Date().toISOString());
          return redirect(`/projects/${name.split('/').map(encodeURIComponent).join('/')}?saved=1`);
        }
        throw new HttpError(404, '页面不存在');
      }
      if (url.pathname === '/') {
        const day = url.searchParams.get('day') ?? undefined;
        if (day !== undefined && !validDay(day)) throw new HttpError(400, '日期格式无效');
        const window = url.searchParams.get('window') ?? '1';
        if (url.searchParams.getAll('window').length > 1 || !['1', '7', '30'].includes(window)) throw new HttpError(400, '增长窗口仅支持 1、7、30 日');
        return send(200, radarPage(db, session, day, Number(window) as GrowthWindow, parseRadarFilters(url.searchParams)));
      }
      if (url.pathname === '/topics') {
        const filter = url.searchParams.get('status') || '';
        if (filter && !Object.hasOwn(statusLabels, filter)) throw new HttpError(400, '选题状态无效');
        return send(200, topicsPage(db, session, filter));
      }
      if (url.pathname === '/runs') { recoverStaleScans(db); return send(200, runsPage(db, session)); }
      const reportMatch = /^\/runs\/([a-f0-9-]+)\/report$/.exec(url.pathname);
      if (reportMatch) {
        const run = db.prepare('SELECT report_path FROM scan_runs WHERE id=?').get(reportMatch[1]) as { report_path: string | null } | undefined;
        if (!run?.report_path) throw new HttpError(404, '报告不存在');
        const path = resolve(run.report_path);
        if (!path.startsWith(resolve(options.dataDir) + sep) || !/^report-\d{4}-\d{2}-\d{2}\.md$/.test(basename(path))) throw new HttpError(404, '报告不存在');
        let report: string;
        try { report = await readFile(path, 'utf8'); } catch { throw new HttpError(404, '报告不存在'); }
        res.setHeader('Content-Disposition', `attachment; filename="${basename(path)}"`);
        return send(200, report, 'text/markdown; charset=utf-8');
      }
      const projectMatch = /^\/projects\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (projectMatch) {
        const page = projectPage(db, session, decodeURIComponent(`${projectMatch[1]}/${projectMatch[2]}`), url.searchParams.get('saved') === '1');
        if (page) return send(200, page);
      }
      throw new HttpError(404, '页面不存在');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof URIError || error instanceof RadarFilterError ? 400 : 500;
      const message = error instanceof HttpError || error instanceof RadarFilterError ? error.message : status === 400 ? '无效请求地址' : '内部错误，请检查服务配置与数据目录权限';
      if (status === 500) console.error('Dashboard 请求处理失败');
      if (!res.headersSent && !res.destroyed) send(status, layout(String(status), `<p>${message}</p><a href="/">返回雷达</a>`));
    }
  }
  return { server, async stop() {
    controller.abort();
    const closing = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeIdleConnections();
    await Promise.allSettled([...running]);
    await closing;
  } };
}

