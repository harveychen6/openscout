import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';

test('additive migration preserves a v0.1 database and is repeatable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openscout-v1-'));
  const old = new Database(join(dir, 'openscout.db'));
  old.exec(`CREATE TABLE repositories(full_name TEXT PRIMARY KEY,description TEXT,html_url TEXT,language TEXT,stars INTEGER,updated_at TEXT,last_seen TEXT);
    CREATE TABLE snapshots(full_name TEXT,day TEXT,stars INTEGER,PRIMARY KEY(full_name,day));
    CREATE TABLE analyses(full_name TEXT,day TEXT,report_json TEXT,PRIMARY KEY(full_name,day));
    INSERT INTO repositories VALUES('old/tool','original','https://github.com/old/tool','Go',100,'2026-01-01','2026-01-01');
    INSERT INTO snapshots VALUES('old/tool','2026-01-01',100);
    INSERT INTO analyses VALUES('old/tool','2026-01-01','{"summary":"original"}');`);
  old.close();
  try {
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(dir);
      assert.equal((db.prepare('SELECT description FROM repositories').get() as any).description, 'original');
      assert.equal((db.prepare('SELECT stars FROM snapshots').get() as any).stars, 100);
      assert.equal((db.prepare('SELECT report_json FROM analyses').get() as any).report_json, '{"summary":"original"}');
      assert.equal((db.prepare('SELECT count(*) n FROM scan_runs').get() as any).n, 0);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
