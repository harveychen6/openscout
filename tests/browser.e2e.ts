import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fixture, json, repository } from './helpers.js';
import { passwordHash } from '../src/auth.js';
import { shanghaiDay, previousDay } from '../src/db.js';
import { createDashboard } from '../src/web.js';

test('Chromium: login, radar, history, editorial workflow, scan, download, mobile and logout', async () => {
  const f = fixture(), today = shanghaiDay();
  const password = 'browser-test-only-password';
  f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run(repository.full_name, repository.description, repository.html_url, repository.language, 130, today, today);
  f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(repository.full_name, previousDay(today), 100);
  f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(repository.full_name, today, 130);
  for (const [name, yesterday, current] of [['test/zero', 0, 40], ['test/new', null, 20]] as const) {
    f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run(name, 'Additional candidate', 'https://github.com/' + name, 'TS', current, today, today);
    if (yesterday !== null) f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, previousDay(today), yesterday);
    f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(name, today, current);
  }
  const app = createDashboard({ db: f.db, dataDir: f.dir, passwordHash: passwordHash(password), scanOptions: { env: {}, fetch: async () => json({ items: [repository] }) } });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.getByLabel('管理密码').fill(password);
    await Promise.all([page.waitForURL(base + '/'), page.getByRole('button', { name: '登录', exact: true }).click()]);
    assert.match(await page.locator('main').innerText(), /\+30/);
    await page.getByLabel('最低 1 日 Star 增量').fill('30');
    await page.getByLabel('最低 1 日增长率（%）').fill('30');
    await Promise.all([page.waitForURL(/min_rate=30/), page.getByRole('button', { name: '查看', exact: true }).click()]);
    assert.match(await page.getByRole('status').innerText(), /符合条件：1.*待观察：2.*未达到条件：0/);
    assert.equal(await page.locator('#radar-matches').getByRole('link', { name: repository.full_name, exact: true }).count(), 1);
    await page.locator('#radar-pending summary').click();
    await page.locator('#radar-pending').getByRole('link', { name: 'test/zero', exact: true }).waitFor();
    await page.getByLabel('增长排序').selectOption('7');
    await Promise.all([page.waitForURL(/window=7/), page.getByRole('button', { name: '查看', exact: true }).click()]);
    assert.equal(await page.getByLabel('最低 1 日 Star 增量').inputValue(), '30');
    assert.match(await page.getByRole('status').innerText(), /符合条件：1/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.OPENSCOUT_BROWSER_SCREENSHOT) await page.screenshot({ path: process.env.OPENSCOUT_BROWSER_SCREENSHOT, fullPage: true });
    await Promise.all([page.waitForURL(url => !url.searchParams.has('min_delta')), page.getByRole('link', { name: '清除筛选', exact: true }).click()]);
    assert.equal(await page.getByLabel('增长排序').inputValue(), '7');
    assert.equal(await page.getByLabel('最低 1 日 Star 增量').inputValue(), '');
    assert.equal(await page.getByLabel('最低 1 日增长率（%）').inputValue(), '');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByLabel('增长排序').selectOption('7');
    await Promise.all([page.waitForURL(/window=7/), page.getByRole('button', { name: '查看', exact: true }).click()]);
    assert.match(await page.locator('main').innerText(), /历史不足/);
    assert.match(await page.locator('main').innerText(), /2\/8/);
    assert.equal(await page.getByLabel('增长排序').inputValue(), '7');
    await Promise.all([page.waitForURL(base + '/projects/' + repository.full_name), page.getByRole('link', { name: repository.full_name, exact: true }).click()]);
    await page.getByRole('heading', { name: 'Star 历史', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Star 历史', exact: true }).count(), 1);
    await page.getByLabel('选题状态').selectOption('selected');
    await page.getByLabel('计划售价').fill('79');
    await page.getByLabel('中文教程供给调研').fill('人工搜索记录，仍需验证');
    await page.getByLabel('部署门槛与验证记录').fill('需要 GPU 和 Docker，待复现');
    await Promise.all([page.waitForURL(base + '/projects/' + repository.full_name + '?saved=1'), page.getByRole('button', { name: '保存选题' }).click()]);
    assert.equal(await page.getByRole('status').innerText(), '选题已保存。');
    await Promise.all([page.waitForURL(base + '/topics'), page.getByRole('link', { name: '付费教程选题', exact: true }).click()]);
    await page.getByRole('heading', { name: '付费教程选题', exact: true }).waitFor();
    assert.match(await page.locator('main').innerText(), /¥79/);
    await Promise.all([page.waitForURL(base + '/runs'), page.getByRole('link', { name: '扫描状态', exact: true }).click()]);
    // POST /scans redirects back to the current /runs URL. waitForURL alone would
    // resolve immediately on the old document, before Chromium attaches the new one.
    await Promise.all([
      page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() && frame.url() === base + '/runs' }),
      page.getByRole('button', { name: '运行一次扫描' }).click(),
    ]);
    await page.waitForLoadState('load');
    for (let i = 0; i < 50; i++) {
      await page.reload();
      if ((await page.locator('main').innerText()).includes('成功')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(await page.locator('main').innerText(), /成功/);
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载 Markdown' }).click();
    assert.match((await downloadPromise).suggestedFilename(), /^report-.*\.md$/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/?window=30');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.goto(base + '/projects/' + repository.full_name);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await Promise.all([page.waitForURL(base + '/login'), page.getByRole('button', { name: '退出登录' }).click()]);
    assert.equal(new URL(page.url()).pathname, '/login');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await app.stop(); f.close(); }
});

