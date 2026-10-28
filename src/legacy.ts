import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.js';

export function legacySnapshot(db: Db) {
  const result: Record<string, { rows: number; sha256: string }> = {};
  for (const [table, order] of [['repositories', 'full_name'], ['snapshots', 'full_name,day'], ['analyses', 'full_name,day']]) {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
    result[table] = { rows: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
  }
  return result;
}
export function verifyLegacyBackup(path: string) {
  const backup = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (backup.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('旧数据库完整性检查失败');
    return legacySnapshot(backup);
  } finally { backup.close(); }
}
export function backupBeforeMigration(db: Db, dataDir: string) {
  const directory = join(dataDir, 'backups');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `v0.1-${randomUUID()}.db`);
  // SQLite's consistent snapshot includes committed WAL records, unlike copying only the main DB.
  const before = legacySnapshot(db);
  db.prepare('VACUUM INTO ?').run(path);
  chmodSync(path, 0o600);
  if (JSON.stringify(before) !== JSON.stringify(verifyLegacyBackup(path))) throw new Error('迁移前备份校验失败，拒绝迁移');
  return path;
}
