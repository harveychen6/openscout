import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { backupBeforeMigration } from './legacy.js';

export type Db = Database.Database;
export function openDatabase(dataDir = process.env.DATA_DIR || './data'): Db {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dataDir, 'openscout.db'));
  try {
    db.pragma('busy_timeout = 5000');
    const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (hasTable('repositories') && !hasTable('scan_runs')) backupBeforeMigration(db, dataDir);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    // Additive migration: keep all v0.1 tables and records intact.
    db.transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS repositories(full_name TEXT PRIMARY KEY,description TEXT,html_url TEXT,language TEXT,stars INTEGER,updated_at TEXT,last_seen TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(full_name TEXT,day TEXT,stars INTEGER,PRIMARY KEY(full_name,day));
      CREATE TABLE IF NOT EXISTS analyses(full_name TEXT,day TEXT,report_json TEXT,PRIMARY KEY(full_name,day));
      CREATE TABLE IF NOT EXISTS topics(
        full_name TEXT PRIMARY KEY REFERENCES repositories(full_name),
        status TEXT NOT NULL DEFAULT 'backlog' CHECK(status IN ('backlog','researching','selected','writing','published','rejected')),
        price INTEGER NOT NULL DEFAULT 59 CHECK(price BETWEEN 39 AND 99),
        chinese_evidence TEXT NOT NULL DEFAULT '', deployment_evidence TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scan_runs(
        id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL, finished_at TEXT, candidates INTEGER NOT NULL DEFAULT 0,
        analyzed INTEGER NOT NULL DEFAULT 0, query_errors INTEGER NOT NULL DEFAULT 0,
        analysis_errors INTEGER NOT NULL DEFAULT 0, report_path TEXT, message TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_running_scan ON scan_runs(status) WHERE status='running';
      CREATE TABLE IF NOT EXISTS sessions(
        token_hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
    `))();
    recoverStaleScans(db);
    return db;
  } catch (error) { db.close(); throw error; }
}
export function shanghaiDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}
export function recoverStaleScans(db: Db): void {
  db.prepare(`UPDATE scan_runs SET status='interrupted',finished_at=?,message='扫描心跳超时；上次进程可能已退出'
    WHERE status='running' AND heartbeat_at < ?`).run(new Date().toISOString(), new Date(Date.now() - 120000).toISOString());
}
