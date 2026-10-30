import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startScan, ScanBusyError } from '../src/scanner.js';
import { shanghaiDay } from '../src/db.js';
import { loadGrowth } from '../src/growth.js';
import { fixture, json, repository } from './helpers.js';

test('scanner keeps v0.1 data/report workflow, deduplicates, filters forks and repeats same-day safely', async () => {
  const f = fixture();
  try {
    let requests = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api.github.com');
      assert.equal(url.searchParams.get('per_page'), '50');
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-github-key');
      requests++;
      return json({ items: [repository, { ...repository, full_name: 'test/fork', fork: true }] });
    };
    for (let i = 0; i < 2; i++) {
      const result = await startScan(f.db, { dataDir: f.dir, fetch: fetcher, env: { GITHUB_TOKEN: 'test-github-key' } }).completion;
      assert.equal(result.status, 'succeeded'); assert.equal(result.candidates, 1); assert.equal(result.analyzed, 0);
      assert.match(readFileSync(result.report, 'utf8'), /test\/scout/);
    }
    assert.equal(requests, 4);
    assert.equal((f.db.prepare('SELECT count(*) n FROM repositories').get() as any).n, 1);
    assert.equal((f.db.prepare('SELECT count(*) n FROM snapshots').get() as any).n, 1);
    assert.equal((f.db.prepare('SELECT count(*) n FROM scan_runs').get() as any).n, 2);
    assert.equal(f.db.pragma('integrity_check', { simple: true }), 'ok');
  } finally { f.close(); }
});

test('same-day rescans update growth and coverage without adding dates or altering past snapshots', async () => {
  const f = fixture();
  try {
    const day = shanghaiDay();
    const baseline = new Date(Date.parse(day + 'T00:00:00Z') - 7 * 86400000).toISOString().slice(0, 10);
    f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(repository.full_name, baseline, 100);
    for (const stars of [130, 160]) {
      await startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [{ ...repository, stargazers_count: stars }] }) }).completion;
      const metrics = loadGrowth(f.db, day).get(repository.full_name)!;
      assert.equal(metrics[7].delta, stars - 100);
      assert.equal(metrics[7].rate, (stars - 100) / 100);
      assert.equal(metrics[7].observedDays, 2); assert.equal(metrics[7].coverage, 0.25);
      assert.equal(metrics[7].status, 'incomplete'); assert.equal(metrics[1].delta, null);
    }
    assert.equal((f.db.prepare('SELECT stars FROM snapshots WHERE day=?').get(baseline) as any).stars, 100);
    assert.equal((f.db.prepare('SELECT count(*) n FROM snapshots').get() as any).n, 2);
  } finally { f.close(); }
});

test('all-query failure is failed, one-query failure is partial; upstream secrets never enter reports/status', async () => {
  const f = fixture();
  try {
    let n = 0;
    const allFailed = await startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ secret: 'do-not-persist' }, 403) }).completion;
    assert.equal(allFailed.status, 'failed'); assert.equal(allFailed.candidates, 0);
    assert.match(readFileSync(allFailed.report, 'utf8'), /扫描状态：failed/);
    const partial = await startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => ++n === 1 ? json({}, 401) : json({ items: [repository] }) }).completion;
    assert.equal(partial.status, 'partial'); assert.equal(partial.candidates, 1);
    assert.equal((f.db.prepare('SELECT query_errors FROM scan_runs WHERE id=?').get(allFailed.id) as any).query_errors, 2);
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM scan_runs').all()).includes('do-not-persist'));
  } finally { f.close(); }
});

test('optional LLM analysis persists validated JSON; bad model output marks partial', async () => {
  const f = fixture();
  try {
    const analysis = { summary: '初筛', users: '开发者', opportunities: ['教程'], risks: ['尚未验证'], next_step: '调研', confidence: 0.4 };
    let invalid = false;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).startsWith('https://api.github.com/')) return json({ items: [repository] });
      assert.equal(String(input), 'https://llm.example/v1/chat/completions');
      assert.equal((init?.headers as any).Authorization, 'Bearer llm-key');
      assert.match(String(init?.body), /不要声称已验证/);
      return json({ choices: [{ message: { content: invalid ? 'not json' : JSON.stringify(analysis) } }] });
    };
    const opts = { dataDir: f.dir, fetch: fetcher, env: { LLM_API_KEY: 'llm-key', LLM_MODEL: 'test', LLM_BASE_URL: 'https://llm.example/v1' } };
    const result = await startScan(f.db, opts).completion;
    assert.equal(result.analyzed, 1); assert.equal(result.status, 'succeeded');
    assert.deepEqual(JSON.parse((f.db.prepare('SELECT report_json FROM analyses').get() as any).report_json), analysis);
    invalid = true;
    const partial = await startScan(f.db, opts).completion;
    assert.equal(partial.status, 'partial'); assert.equal(partial.analyzed, 0);
  } finally { f.close(); }
});

test('scan lock spans connections; stale runs recover and cancellation is recorded', async () => {
  const f = fixture();
  try {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => { await gate; return json({ items: [] }); } });
    const { openDatabase } = await import('../src/db.js');
    const other = openDatabase(f.dir);
    try { assert.throws(() => startScan(other, { dataDir: f.dir, env: {} }), ScanBusyError); } finally { other.close(); }
    release(); await scan.completion;
    const ancient = '2000-01-01T00:00:00.000Z';
    f.db.prepare("INSERT INTO scan_runs(id,status,started_at,heartbeat_at) VALUES('stale','running',?,?)").run(ancient, ancient);
    const controller = new AbortController(); controller.abort();
    const interrupted = startScan(f.db, { dataDir: f.dir, env: {}, signal: controller.signal });
    await assert.rejects(interrupted.completion);
    assert.equal((f.db.prepare("SELECT status FROM scan_runs WHERE id='stale'").get() as any).status, 'interrupted');
    assert.equal((f.db.prepare('SELECT status FROM scan_runs WHERE id=?').get(interrupted.id) as any).status, 'interrupted');
  } finally { f.close(); }
});

test('invalid scan limits fail before claiming the lock', () => {
  const f = fixture();
  try {
    for (const value of ['-1', 'NaN', '101', '1.5']) assert.throws(() => startScan(f.db, { dataDir: f.dir, env: { MAX_CANDIDATES: value } }));
    assert.equal((f.db.prepare('SELECT count(*) n FROM scan_runs').get() as any).n, 0);
    assert.equal(shanghaiDay(new Date('2026-10-27T17:00:00Z')), '2026-10-28');
  } finally { f.close(); }
});

