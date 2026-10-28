import 'dotenv/config';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { legacySnapshot } from '../src/legacy.js';
const dataDir = process.env.DATA_DIR || './data';
if (process.getuid?.() === 0 || !existsSync(join(dataDir, 'openscout.db'))) {
  console.error('请先备份并完成权限交接，再以非 root 用户迁移已有数据库；拒绝创建空库。');
  process.exitCode = 1;
} else {
  try {
    const db = openDatabase(dataDir);
    try {
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('数据库完整性检查失败');
      console.log(JSON.stringify({ message: '迁移与完整性检查通过', legacy: legacySnapshot(db) }));
    } finally { db.close(); }
  } catch {
    console.error('迁移失败，请勿启动服务；保留原数据和已验证的备份，检查空间、SQLite 锁、权限及备份目录。');
    process.exitCode = 1;
  }
}
