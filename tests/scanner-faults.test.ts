import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startScan, ScanBusyError, ScanLeaseLostError } from '../src/scanner.js';
import { openDatabase, recoverStaleScans, shanghaiDay } from '../src/db.js';
import { fixture, json, repository } from './helpers.js';

const pendingFetch: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
  const signal = init!.signal!;
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const row = (f: ReturnType<typeof fixture>, id: string) => f.db.prepare('SELECT * FROM scan_runs WHERE id=?').get(id) as any;

test('snapshot write failure rolls back the entire repository/snapshot batch and frees the lock', async () => {
  const f = fixture();
  try {
    f.db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?,?,?)').run(repository.full_name, 'original', repository.html_url, 'TS', 10, '2026-01-01', '2026-01-01');
    f.db.exec("INSERT INTO snapshots VALUES('test/scout','2026-01-01',10); CREATE TRIGGER deny_snapshot BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT,'snapshot write failure'); END");
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [repository, { ...repository, full_name: 'test/second' }] }) });
    await assert.rejects(scan.completion, /snapshot write failure/);
    assert.equal(row(f, scan.id).status, 'failed');
    assert.equal(row(f, scan.id).query_errors, 0);
    assert.deepEqual(f.db.prepare('SELECT full_name,description,stars FROM repositories').all(), [{ full_name: 'test/scout', description: 'original', stars: 10 }]);
    assert.deepEqual(f.db.prepare('SELECT day,stars FROM snapshots').all(), [{ day: '2026-01-01', stars: 10 }]);
    f.db.exec('DROP TRIGGER deny_snapshot');
    assert.equal((await startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [repository] }) }).completion).status, 'succeeded');
  } finally { f.close(); }
});

test('analysis database write errors fail the scan instead of being counted as LLM errors', async () => {
  const f = fixture();
  try {
    f.db.exec("CREATE TRIGGER deny_analysis BEFORE INSERT ON analyses WHEN NEW.full_name='test/second' BEGIN SELECT RAISE(ABORT,'analysis write failure'); END");
    const analysis = { summary: 'test', users: 'developers', opportunities: [], risks: [], next_step: 'verify', confidence: 0.3 };
    const scan = startScan(f.db, { dataDir: f.dir, env: { LLM_API_KEY: 'fixture', LLM_MODEL: 'fixture' }, fetch: async input => String(input).startsWith('https://api.github.com/')
      ? json({ items: [repository, { ...repository, full_name: 'test/second', stargazers_count: 100 }] })
      : json({ choices: [{ message: { content: JSON.stringify(analysis) } }] }) });
    await assert.rejects(scan.completion, /analysis write failure/);
    assert.equal(row(f, scan.id).status, 'failed');
    assert.equal(row(f, scan.id).analysis_errors, 0);
    assert.equal(row(f, scan.id).analyzed, 1);
    assert.equal((f.db.prepare('SELECT count(*) n FROM analyses').get() as any).n, 1);
  } finally { f.close(); }
});

test('terminal SQLite failure preserves the prior daily report and cleans up staged output', async () => {
  const f = fixture();
  try {
    const path = join(f.dir, `report-${shanghaiDay()}.md`);
    writeFileSync(path, 'previous report');
    f.db.exec("CREATE TRIGGER deny_success BEFORE UPDATE OF status ON scan_runs WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'terminal write failure'); END");
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [repository] }) });
    await assert.rejects(scan.completion, /terminal write failure/);
    assert.equal(row(f, scan.id).status, 'failed');
    assert.equal(row(f, scan.id).report_path, null);
    assert.equal(readFileSync(path, 'utf8'), 'previous report');
    assert.ok(!readdirSync(f.dir).some(name => name.endsWith('.tmp')));
  } finally { f.close(); }
});

test('a heartbeat SQLite error aborts in-flight work without an uncaught timer exception', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    f.db.exec("CREATE TRIGGER deny_heartbeat BEFORE UPDATE OF heartbeat_at ON scan_runs BEGIN SELECT RAISE(ABORT,'heartbeat write failure'); END");
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: pendingFetch });
    const rejection = assert.rejects(scan.completion, /heartbeat write failure/);
    t.mock.timers.tick(10000);
    await rejection;
    assert.equal(row(f, scan.id).status, 'failed');
    assert.match(row(f, scan.id).message, /心跳/);
    assert.equal((f.db.prepare('SELECT count(*) n FROM repositories').get() as any).n, 0);
    assert.ok(!existsSync(join(f.dir, `report-${shanghaiDay()}.md`)));
  } finally { t.mock.timers.reset(); f.close(); }
});

test('real SQLite writer contention on heartbeat preserves both errors and recovers only after expiry', async t => {
  const f = fixture(), other = openDatabase(f.dir);
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    f.db.pragma('busy_timeout = 1');
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: pendingFetch });
    const rejection = assert.rejects(scan.completion, (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      for (const cause of error.errors) assert.equal(cause.code, 'SQLITE_BUSY');
      return true;
    });
    other.exec('BEGIN IMMEDIATE');
    t.mock.timers.tick(10000);
    await rejection;
    other.exec('ROLLBACK');
    assert.equal(row(f, scan.id).status, 'running');
    assert.throws(() => startScan(other, { dataDir: f.dir, env: {} }), ScanBusyError);
    other.prepare("UPDATE scan_runs SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(scan.id);
    recoverStaleScans(other);
    assert.equal(row(f, scan.id).status, 'interrupted');
    assert.equal((await startScan(other, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [] }) }).completion).status, 'succeeded');
  } finally { if (other.inTransaction) other.exec('ROLLBACK'); t.mock.timers.reset(); other.close(); f.close(); }
});

test('a resumed expired worker cannot resurrect its heartbeat, overwrite recovered status, or publish data', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: pendingFetch });
    const rejection = assert.rejects(scan.completion, ScanLeaseLostError);
    f.db.prepare("UPDATE scan_runs SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(scan.id);
    recoverStaleScans(f.db);
    const recovered = row(f, scan.id);
    const next = await startScan(f.db, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [] }) }).completion;
    t.mock.timers.tick(10000);
    await rejection;
    assert.deepEqual(row(f, scan.id), recovered);
    assert.equal(row(f, next.id).status, 'succeeded');
    assert.equal((f.db.prepare('SELECT count(*) n FROM repositories').get() as any).n, 0);
  } finally { t.mock.timers.reset(); f.close(); }
});

test('late fetch resolution after cancellation cannot write a repository batch', async () => {
  const f = fixture();
  const controller = new AbortController();
  let release!: (response: Response) => void;
  let calls = 0;
  try {
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, signal: controller.signal, fetch: async () => ++calls === 2 ? new Promise(resolve => { release = resolve; }) : json({ items: [repository] }) });
    while (!release) await new Promise(resolve => setImmediate(resolve));
    controller.abort(); release(json({ items: [repository] }));
    await assert.rejects(scan.completion);
    assert.equal(row(f, scan.id).status, 'interrupted');
    assert.equal((f.db.prepare('SELECT count(*) n FROM repositories').get() as any).n, 0);
  } finally { f.close(); }
});

test('closed SQLite during heartbeat preserves the error pair and restart recovers the abandoned lease', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: pendingFetch });
    const rejection = assert.rejects(scan.completion, (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.match(error.errors[0].message, /not open/);
      assert.match(error.errors[1].message, /not open/);
      return true;
    });
    f.db.close(); t.mock.timers.tick(10000); await rejection;
    const fresh = openDatabase(f.dir);
    assert.equal((fresh.prepare('SELECT status FROM scan_runs WHERE id=?').get(scan.id) as any).status, 'running');
    fresh.prepare("UPDATE scan_runs SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(scan.id); fresh.close();
    const restarted = openDatabase(f.dir);
    assert.equal((restarted.prepare('SELECT status FROM scan_runs WHERE id=?').get(scan.id) as any).status, 'interrupted');
    assert.equal((await startScan(restarted, { dataDir: f.dir, env: {}, fetch: async () => json({ items: [] }) }).completion).status, 'succeeded');
    restarted.close();
  } finally { t.mock.timers.reset(); f.close(); }
});

test('expired heartbeat cannot extend its own lease even before another worker recovers it', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const scan = startScan(f.db, { dataDir: f.dir, env: {}, fetch: pendingFetch });
    const rejection = assert.rejects(scan.completion, ScanLeaseLostError);
    f.db.prepare("UPDATE scan_runs SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(scan.id);
    t.mock.timers.tick(10000); await rejection;
    assert.equal(row(f, scan.id).status, 'interrupted');
    assert.equal(row(f, scan.id).heartbeat_at, '2000-01-01T00:00:00.000Z');
  } finally { t.mock.timers.reset(); f.close(); }
});
