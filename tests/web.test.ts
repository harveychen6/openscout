import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { passwordHash } from '../src/auth.js';
import { createDashboard } from '../src/web.js';
import { shanghaiDay, previousDay } from '../src/db.js';
import { fixture, json, repository } from './helpers.js';

const password = 'test-only-long-password';
const hash = passwordHash(password);

test('radar combines daily thresholds, separates pending history and validates query parameters', async () => {
  const f = await setup();
  try {
    const day = shanghaiDay();
    for (const [name, baseline, current] of [
      ['small/tool', 10, 30], ['large/tool', 10000, 10030], ['equal/tool', 100, 120],
      ['zero/tool', 0, 30], ['new/tool', null, 50], ['down/tool', 100, 90],
    ] as const) {
      f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run(name, 'candidate', 'https://github.com/' + name, 'TS', current, day, day);
      if (baseline !== null) f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, previousDay(day), baseline);
      f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, day, current);
    }
    await f.login();
    const response = await f.get('/?window=7&min_delta=20&min_rate=20');
    assert.equal(response.status, 200);
    const html = await response.text();
    const matched = html.match(/<section id="radar-matches">([\s\S]*?)<\/section>/)![1];
    const pending = html.match(/<details id="radar-pending">([\s\S]*?)<\/details>/)![1];
    for (const name of ['small/tool', 'equal/tool']) assert.ok(matched.includes('/projects/' + name));
    for (const name of ['large/tool', 'zero/tool', 'new/tool', 'down/tool']) assert.ok(!matched.includes('/projects/' + name));
    for (const name of ['zero/tool', 'new/tool']) assert.ok(pending.includes('/projects/' + name));
    assert.match(html, /符合条件：2.*待观察：2.*未达到条件：2/);
    assert.match(html, /name="min_delta"[^>]*value="20"/);
    assert.match(html, /name="min_rate"[^>]*value="20"/);
    assert.match(html, /window=7">清除筛选/);
    const empty = await (await f.get('/?min_delta=99999')).text();
    assert.match(empty, /暂无符合筛选条件的候选/);
    assert.doesNotMatch(empty, /此日期暂无候选/);
    const all = await (await f.get('/?window=7')).text();
    for (const name of ['small/tool', 'large/tool', 'equal/tool', 'zero/tool', 'new/tool', 'down/tool']) assert.ok(all.includes('/projects/' + name));
    for (const query of ['min_delta=-1', 'min_rate=NaN', 'min_delta=1&min_delta=2']) {
      assert.equal((await f.get('/?' + query)).status, 400);
    }
  } finally { await f.cleanup(); }
});
function rawRequest(url: string, options: { headers: Record<string, string>; method?: string; body?: string }) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
    const req = request(url, { method: options.method || 'GET', headers: options.headers }, res => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
    });
    req.on('error', reject); req.end(options.body);
  });
}
async function setup() {
  const f = fixture();
  const app = createDashboard({ db: f.db, dataDir: f.dir, passwordHash: hash, scanOptions: { env: {}, fetch: async () => json({ items: [repository] }) } });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  let cookie = '', csrf = '';
  const get = (path: string, headers = {}) => fetch(base + path, { redirect: 'manual', headers: { Cookie: cookie, ...headers } });
  const post = (path: string, fields: Record<string, string>, headers = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields) });
  async function login() {
    const result = await post('/login', { password });
    assert.equal(result.status, 303);
    cookie = result.headers.get('set-cookie')!.split(';')[0];
    csrf = (await (await get('/')).text()).match(/name="csrf" value="([a-f0-9]+)"/)![1];
    return result;
  }
  return { ...f, app, get, post, login, get csrf() { return csrf; }, get cookie() { return cookie; }, base, async cleanup() { await app.stop(); f.close(); } };
}

test('authentication protects all data and mutations; login cookie, expiration, logout and CSRF work', async () => {
  const f = await setup();
  try {
    for (const path of ['/', '/topics', '/runs', '/projects/test/scout', '/runs/a/report']) {
      const response = await f.get(path); assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/login');
    }
    assert.equal((await f.post('/scans', {})).status, 303);
    assert.equal((await f.post('/login', { password: 'incorrect' })).status, 401);
    assert.equal((await f.post('/login', { password }, { Origin: 'https://evil.example' })).status, 403);
    const login = await f.login();
    assert.match(login.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
    const data = await f.get('/');
    assert.equal(data.status, 200); assert.equal(data.headers.get('cache-control'), 'no-store');
    assert.equal(data.headers.get('referrer-policy'), 'same-origin');
    assert.match(data.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.equal((await f.post('/scans', { csrf: 'wrong' })).status, 403);
    assert.equal((await f.post('/scans', { csrf: f.csrf }, { Origin: 'https://evil.example' })).status, 403);
    const stored = f.db.prepare('SELECT token_hash FROM sessions').get() as any;
    assert.ok(!f.cookie.includes(stored.token_hash));
    const logout = await f.post('/logout', { csrf: f.csrf }); assert.equal(logout.status, 303);
    assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal((await f.get('/')).status, 303);
    await f.login();
    f.db.prepare('UPDATE sessions SET expires_at=0').run();
    assert.equal((await f.get('/')).status, 303);
  } finally { await f.cleanup(); }
});

test('login rate limiting, untrusted Host and malformed configuration fail closed', async () => {
  const f = await setup();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await f.post('/login', { password: 'bad' })).status, 401);
    assert.equal((await f.post('/login', { password })).status, 429);
    assert.equal((await rawRequest(f.base + '/', { headers: { Host: 'evil.example' } })).status, 403);
    assert.throws(() => createDashboard({ db: f.db, dataDir: f.dir, passwordHash: '' }));
    assert.throws(() => createDashboard({ db: f.db, dataDir: f.dir, passwordHash: hash, origin: 'http://public.example' }));
    assert.throws(() => createDashboard({ db: f.db, dataDir: f.dir, passwordHash: hash, origin: 'https://public.example/path' }));
  } finally { await f.cleanup(); }
});

test('radar uses selected-day snapshots; details escape untrusted content and do not fabricate growth across gaps', async () => {
  const f = await setup();
  try {
    const today = shanghaiDay(), yesterday = previousDay(today), beforeGap = previousDay(previousDay(yesterday));
    f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run('test/scout', '<script>alert(1)</script>', 'javascript:alert(1)', 'TS', 9999, today, today);
    for (const [day, stars] of [[beforeGap, 90], [yesterday, 100], [today, 130]]) f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('test/scout', day, stars);
    f.db.prepare('INSERT INTO analyses VALUES(?,?,?)').run('test/scout', today, '{"summary":"</pre><script>bad()</script>"}');
    await f.login();
    const radar = await (await f.get('/')).text();
    assert.match(radar, /\+30/); assert.ok(!radar.includes('9999')); assert.match(radar, /&lt;script&gt;/);
    const detail = await (await f.get('/projects/test/scout')).text();
    assert.match(detail, /Star 历史/); assert.match(detail, /无相邻日数据/); assert.match(detail, /\+30/);
    assert.ok(!detail.includes('<script>')); assert.ok(!detail.includes('href="javascript:'));
    assert.match(detail, /https:\/\/github.com\/test\/scout/); assert.match(detail, /&lt;\/pre&gt;&lt;script&gt;/);
    const historical = await (await f.get('/?day=' + yesterday)).text();
    assert.match(historical, /暂无昨日快照/); assert.ok(!historical.includes('+10'));
    assert.equal((await f.get('/?day=2026-02-30')).status, 400);
    assert.match(await (await f.get('/?day=2001-01-01')).text(), /此日期暂无候选/);
    assert.equal((await f.get('/projects/missing/repo')).status, 404);
    assert.equal((await f.get('/projects/%E0%A4/bad')).status, 400);
  } finally { await f.cleanup(); }
});

test('radar switches exact growth windows, keeps default ordering and validates window input', async () => {
  const f = await setup();
  try {
    const day = '2026-10-30';
    for (const [name, stars, previous, baseline] of [
      ['a/daily', 150, 100, 140], ['b/weekly', 300, 290, 100],
      ['c/unknown', 10000, null, null], ['d/zero', 20, 20, 20],
      ['e/falling', 80, 90, 100], ['f/tie', 300, 290, 100],
    ] as const) {
      f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run(name, '', '', '', stars, day, day);
      f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, day, stars);
      if (previous !== null) f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, '2026-10-29', previous);
      if (baseline !== null) f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, '2026-10-23', baseline);
    }
    await f.login();
    const daily = await (await f.get('/?day=' + day)).text();
    assert.ok(daily.indexOf('/projects/a/daily') < daily.indexOf('/projects/b/weekly'));
    const weekly = await (await f.get('/?day=' + day + '&window=7')).text();
    assert.ok(weekly.indexOf('/projects/b/weekly') < weekly.indexOf('/projects/a/daily'));
    assert.ok(weekly.indexOf('/projects/b/weekly') < weekly.indexOf('/projects/f/tie'));
    assert.ok(weekly.indexOf('/projects/d/zero') < weekly.indexOf('/projects/e/falling'));
    assert.ok(weekly.indexOf('/projects/e/falling') < weekly.indexOf('/projects/c/unknown'));
    assert.match(weekly, /200\.00%/); assert.match(weekly, /3\/8/); assert.match(weekly, /37\.5%/);
    assert.match(weekly, /历史不足/); assert.match(weekly, /中间缺日/);
    assert.match(weekly, /value="7" selected/); assert.match(weekly, /value="2026-10-30"/);
    const detail = await (await f.get('/projects/b/weekly')).text();
    assert.match(detail, /7 日/); assert.match(detail, /200\.00%/); assert.match(detail, /30 日/);
    for (const invalid of ['0', '2', '07', '-1', 'NaN', '', '7&window=30']) {
      assert.equal((await f.get('/?window=' + invalid)).status, 400);
    }
    const empty = await (await f.get('/?day=2000-01-01&window=30')).text();
    assert.match(empty, /此日期暂无候选/);
  } finally { await f.cleanup(); }
});

test('editorial changes persist, filter, and reject invalid prices, statuses, oversized fields or CSRF', async () => {
  const f = await setup();
  try {
    f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run('test/scout', 'test', repository.html_url, 'TS', 130, shanghaiDay(), shanghaiDay());
    await f.login();
    const fields = { csrf: f.csrf, status: 'selected', price: '59', chinese_evidence: '搜索记录 https://example.com', deployment_evidence: '需要 GPU，待复现', notes: '<img src=x onerror=alert(1)>' };
    assert.equal((await f.post('/projects/test/scout/topic', { ...fields, csrf: '' })).status, 403);
    for (const price of ['38', '100', '39.5', '-1', 'NaN', '']) assert.equal((await f.post('/projects/test/scout/topic', { ...fields, price })).status, 400);
    assert.equal((await f.post('/projects/test/scout/topic', { ...fields, status: 'fake' })).status, 400);
    assert.equal((await f.post('/projects/test/scout/topic', { ...fields, notes: 'x'.repeat(5001) })).status, 400);
    const response = await f.post('/projects/test/scout/topic', fields);
    assert.equal(response.status, 303);
    assert.equal((f.db.prepare('SELECT status FROM topics').get() as any).status, 'selected');
    assert.match(await (await f.get('/topics?status=selected')).text(), /test\/scout/);
    assert.match(await (await f.get('/topics?status=writing')).text(), /暂无符合条件/);
    assert.equal((await f.get('/topics?status=bogus')).status, 400);
    const detail = await (await f.get('/projects/test/scout')).text();
    assert.match(detail, /&lt;img/); assert.ok(!detail.includes('<img'));
    assert.equal((await f.post('/projects/missing/repo/topic', fields)).status, 404);
  } finally { await f.cleanup(); }
});

test('Web triggers the real scanner workflow and serves authenticated Markdown downloads', async () => {
  const f = await setup();
  try {
    await f.login();
    assert.equal((await f.post('/scans', { csrf: f.csrf })).status, 303);
    // In-process fixture fetch resolves quickly; wait until the persisted terminal state is visible.
    for (let i = 0; i < 100; i++) {
      const run = f.db.prepare('SELECT * FROM scan_runs').get() as any;
      if (run && run.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const run = f.db.prepare('SELECT * FROM scan_runs').get() as any;
    assert.equal(run.status, 'succeeded'); assert.equal(run.candidates, 1);
    const page = await (await f.get('/runs')).text(); assert.match(page, /成功/); assert.match(page, /下载 Markdown/);
    const report = await f.get(`/runs/${run.id}/report`);
    assert.equal(report.status, 200); assert.match(report.headers.get('content-disposition')!, /attachment/);
    assert.match(await report.text(), /test\/scout/);
    f.db.prepare('UPDATE scan_runs SET report_path=? WHERE id=?').run('/etc/passwd', run.id);
    assert.equal((await f.get(`/runs/${run.id}/report`)).status, 404);
  } finally { await f.cleanup(); }
});

test('HTTPS reverse-proxy configuration issues Secure cookies and enforces its exact origin', async () => {
  const f = fixture();
  const app = createDashboard({ db: f.db, dataDir: f.dir, passwordHash: hash, origin: 'https://scout.example' });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (app.server.address() as { port: number }).port;
    const response = await rawRequest(`http://127.0.0.1:${port}/login`, { method: 'POST', headers: { Host: 'scout.example', Origin: 'https://scout.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password }).toString() });
    assert.equal(response.status, 303); assert.match(response.headers['set-cookie']![0], /; Secure/);
  } finally { await app.stop(); f.close(); }
});


test('Web refuses a second running scan and restricts HTTP-only origin and content type', async () => {
  const f = await setup();
  try {
    await f.login();
    const timestamp = new Date().toISOString();
    f.db.prepare("INSERT INTO scan_runs(id,status,started_at,heartbeat_at) VALUES('active','running',?,?)").run(timestamp, timestamp);
    assert.equal((await f.post('/scans', { csrf: f.csrf })).status, 409);
    assert.equal((await f.post('/scans', { csrf: f.csrf }, { Origin: 'null' })).status, 403);
    assert.equal((await f.post('/scans', { csrf: f.csrf }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await f.get('/runs')).status, 200);
    assert.match(await (await f.get('/runs')).text(), /运行中/);
  } finally { await f.cleanup(); }
});

