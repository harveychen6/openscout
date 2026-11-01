import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db.js';
import { legacySnapshot, verifyLegacyBackup } from '../src/legacy.js';
import { prepareUpgrade } from '../src/upgrade.js';

const sql = readFileSync(new URL('./fixtures/legacy.sql', import.meta.url), 'utf8');
function oldDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'openscout-upgrade-'));
  const db = new Database(join(dir, 'openscout.db')); db.exec(sql);
  const expected = legacySnapshot(db); db.close();
  return { dir, expected, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

test('migration creates a verified legacy backup first, preserves all three tables, and is idempotent', () => {
  const f = oldDatabase();
  try {
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(f.dir);
      assert.deepEqual(legacySnapshot(db), f.expected); db.close();
      const backups = readdirSync(join(f.dir, 'backups'));
      assert.equal(backups.length, 1);
      assert.deepEqual(verifyLegacyBackup(join(f.dir, 'backups', backups[0])), f.expected);
    }
  } finally { f.cleanup(); }
});

test('unavailable backup destination prevents any schema migration', () => {
  const f = oldDatabase();
  try {
    writeFileSync(join(f.dir, 'backups'), 'blocked');
    assert.throws(() => openDatabase(f.dir));
    const db = new Database(join(f.dir, 'openscout.db'));
    assert.deepEqual(legacySnapshot(db), f.expected);
    assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('topics','scan_runs','sessions')").get() as any).n, 0);
    db.close();
  } finally { f.cleanup(); }
});

test('DDL failure rolls back all new tables/indexes; a verified backup remains available', () => {
  const f = oldDatabase();
  try {
    let db = new Database(join(f.dir, 'openscout.db'));
    db.exec('CREATE VIEW scan_runs AS SELECT full_name FROM repositories'); db.close();
    assert.throws(() => openDatabase(f.dir), /view/);
    db = new Database(join(f.dir, 'openscout.db'));
    assert.deepEqual(legacySnapshot(db), f.expected);
    assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE type IN ('table','index') AND name IN ('topics','scan_runs','one_running_scan')").get() as any).n, 0);
    const backup = readdirSync(join(f.dir, 'backups'));
    assert.equal(backup.length, 1);
    assert.deepEqual(verifyLegacyBackup(join(f.dir, 'backups', backup[0])), f.expected);
    db.exec('DROP VIEW scan_runs'); db.close();
    const upgraded = openDatabase(f.dir);
    assert.deepEqual(legacySnapshot(upgraded), f.expected); upgraded.close();
  } finally { f.cleanup(); }
});

test('offline preparation backs up reports and manifests before changing modes; backups stay unchanged after migration', {
  skip: process.platform === 'win32' ? 'POSIX UID/GID and mode handoff is verified on Linux CI' : false,
}, () => {
  const f = oldDatabase(), backups = mkdtempSync(join(tmpdir(), 'openscout-archive-'));
  try {
    writeFileSync(join(f.dir, 'report-old.md'), 'original report');
    chmodSync(join(f.dir, 'openscout.db'), 0o644);
    const result = prepareUpgrade(f.dir, backups, process.getuid!(), process.getgid!());
    assert.deepEqual(result.legacy, f.expected);
    const manifestBefore = readFileSync(join(result.backup, 'manifest.json'), 'utf8');
    const rawBefore = readFileSync(join(result.backup, 'data/openscout.db'));
    assert.equal(JSON.parse(manifestBefore).files.find((file: any) => file.path === 'openscout.db').mode, 0o644);
    assert.equal(statSync(join(f.dir, 'openscout.db')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(result.backup, 'data/report-old.md'), 'utf8'), 'original report');
    const db = openDatabase(f.dir); assert.deepEqual(legacySnapshot(db), f.expected); db.close();
    assert.deepEqual(readFileSync(join(result.backup, 'data/openscout.db')), rawBefore);
    assert.equal(readFileSync(join(result.backup, 'manifest.json'), 'utf8'), manifestBefore);
  } finally { f.cleanup(); rmSync(backups, { recursive: true, force: true }); }
});

test('corrupt source and nested backups fail without changing source data or permissions', () => {
  const f = oldDatabase(), backups = mkdtempSync(join(tmpdir(), 'openscout-archive-'));
  try {
    assert.throws(() => prepareUpgrade(f.dir, join(f.dir, 'backups')), /备份目录/);
    writeFileSync(join(f.dir, 'openscout.db'), 'not a database'); chmodSync(join(f.dir, 'openscout.db'), 0o644);
    const originalMode = statSync(join(f.dir, 'openscout.db')).mode & 0o777;
    assert.throws(() => prepareUpgrade(f.dir, backups));
    assert.equal(statSync(join(f.dir, 'openscout.db')).mode & 0o777, originalMode);
    assert.equal(readFileSync(join(f.dir, 'openscout.db'), 'utf8'), 'not a database');
    const incomplete = readdirSync(backups);
    assert.equal(incomplete.length, 1);
    assert.ok(!existsSync(join(backups, incomplete[0], 'manifest.json')));
  } finally { f.cleanup(); rmSync(backups, { recursive: true, force: true }); }
});

test('offline preparation rejects directory links before creating a backup or changing source data', () => {
  const f = oldDatabase(), backups = mkdtempSync(join(tmpdir(), 'openscout-archive-'));
  try {
    const original = readFileSync(join(f.dir, 'openscout.db'));
    symlinkSync(backups, join(f.dir, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => prepareUpgrade(f.dir, backups), /符号链接/);
    assert.deepEqual(readFileSync(join(f.dir, 'openscout.db')), original);
    assert.deepEqual(readdirSync(backups), []);
  } finally { f.cleanup(); rmSync(backups, { recursive: true, force: true }); }
});
