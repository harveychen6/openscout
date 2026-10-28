import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chownSync, chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../../src/db.js';
import { legacySnapshot, verifyLegacyBackup } from '../../src/legacy.js';
import { ScanBusyError, startScan } from '../../src/scanner.js';

const dir = '/app/data', backups = '/app/backups';
const mode = process.argv[2];
if (mode === 'seed') {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'openscout.db'));
  db.pragma('journal_mode=WAL'); db.pragma('wal_autocheckpoint=0');
  db.exec(readFileSync(new URL('./legacy.sql', import.meta.url), 'utf8'));
  writeFileSync(join(dir, 'report-2026-01-02.md'), 'original v0.1 report\n');
  const expected = legacySnapshot(db);
  for (const file of readdirSync(dir)) chmodSync(join(dir, file), 0o600);
  chownSync(dir, 0, 0); chmodSync(dir, 0o700);
  db.exec("BEGIN IMMEDIATE; UPDATE repositories SET description='uncommitted-root-write'");
  console.log(JSON.stringify({ mode, expected }));
  // Keep the connection strongly reachable: GC finalization would checkpoint/close WAL before SIGKILL.
  setInterval(() => assert.ok(db.open), 1000);
} else if (mode === 'raw') {
  console.log(JSON.stringify({ uid: lstatSync(dir).uid, mode: lstatSync(dir).mode & 0o777, files: readdirSync(dir).sort().map(path => {
    const stat = lstatSync(join(dir, path));
    return { path, uid: stat.uid, mode: stat.mode & 0o777, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(join(dir, path))).digest('hex') };
  }) }));
} else if (mode === 'backup') {
  const directories = readdirSync(backups);
  assert.equal(directories.length, 1);
  const backup = join(backups, directories[0]);
  const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8'));
  for (const file of manifest.files) {
    assert.equal(file.uid, 0);
    assert.equal(createHash('sha256').update(readFileSync(join(backup, 'data', file.path))).digest('hex'), file.sha256);
  }
  assert.equal(lstatSync(backup).uid, 0); assert.equal(lstatSync(backup).mode & 0o777, 0o700);
  const check = join(backup, 'test-verification');
  cpSync(join(backup, 'data'), check, { recursive: true });
  try {
    const db = new Database(join(check, 'openscout.db'), { readonly: true });
    assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('topics','scan_runs','sessions')").get() as any).n, 0);
    db.close();
    assert.deepEqual(verifyLegacyBackup(join(check, 'openscout.db')), manifest.legacy);
  } finally { rmSync(check, { recursive: true, force: true }); }
  console.log(JSON.stringify({ legacy: manifest.legacy }));
} else if (mode === 'scan-kill' || mode === 'scan-stop') {
  const db = openDatabase(dir), controller = new AbortController();
  const hold = setInterval(() => {}, 1000);
  process.once('SIGTERM', () => controller.abort());
  const scan = startScan(db, { dataDir: dir, env: {}, signal: controller.signal, fetch: async (_input, init) => new Promise((_resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  if (mode === 'scan-kill') db.exec('BEGIN IMMEDIATE; UPDATE repositories SET stars=999999');
  console.log(JSON.stringify({ mode, id: scan.id }));
  try { await scan.completion; } catch { /* Parent asserts the durable outcome. */ }
  finally { clearInterval(hold); db.close(); }
} else {
  assert.equal(process.getuid!(), 1000);
  const db = openDatabase(dir);
  try {
    const legacy = legacySnapshot(db);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal(readFileSync(join(dir, 'report-2026-01-02.md'), 'utf8'), 'original v0.1 report\n');
    const autoBackups = readdirSync(join(dir, 'backups'));
    assert.equal(autoBackups.length, 1);
    assert.deepEqual(verifyLegacyBackup(join(dir, 'backups', autoBackups[0])), legacy);
    if (mode === 'fresh') {
      assert.equal((db.prepare("SELECT count(*) n FROM scan_runs WHERE status='running'").get() as any).n, 1);
      assert.throws(() => startScan(db, { dataDir: dir, env: {} }), ScanBusyError);
      // Simulate time passing after a real SIGKILL, without sleeping two minutes in CI.
      db.prepare("UPDATE scan_runs SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE status='running'").run();
    } else if (mode === 'expired') {
      assert.equal((db.prepare("SELECT count(*) n FROM scan_runs WHERE status='interrupted'").get() as any).n, 1);
      assert.equal((await startScan(db, { dataDir: dir, env: {}, fetch: async () => new Response('{"items":[]}') }).completion).status, 'succeeded');
    } else if (mode === 'final') {
      assert.deepEqual(db.prepare('SELECT status,count(*) n FROM scan_runs GROUP BY status ORDER BY status').all(), [{ status: 'interrupted', n: 2 }, { status: 'succeeded', n: 1 }]);
    }
    console.log(JSON.stringify({ mode, uid: process.getuid!(), legacy }));
  } finally { db.close(); }
}
