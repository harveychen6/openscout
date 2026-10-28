import { createHash, randomUUID } from 'node:crypto';
import { chownSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { verifyLegacyBackup } from './legacy.js';

function files(directory: string, prefix = ''): string[] {
  return readdirSync(join(directory, prefix)).sort().flatMap(name => {
    const relative = join(prefix, name), stat = lstatSync(join(directory, relative));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('升级目录仅允许普通文件和目录，不允许符号链接或设备文件');
    return stat.isDirectory() ? files(directory, relative) : [relative];
  });
}
function manifest(directory: string) {
  return files(directory).map(path => {
    const stat = lstatSync(join(directory, path));
    return { path, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(join(directory, path))).digest('hex'), uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777 };
  });
}
export function prepareUpgrade(dataDirectory: string, backupDirectory: string, uid = 1000, gid = 1000) {
  const data = realpathSync(dataDirectory);
  // Reject symlinked roots too, so an operator cannot hand ownership to an unrelated directory.
  if (data !== resolve(dataDirectory)) throw new Error('数据目录不能经过符号链接');
  if (!existsSync(join(data, 'openscout.db'))) throw new Error('旧数据库不存在，拒绝创建空数据库');
  const destination = resolve(backupDirectory);
  if (destination === data || destination.startsWith(data + sep) || data.startsWith(destination + sep)) throw new Error('备份目录必须位于数据目录之外，且不得互相包含');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  if (realpathSync(destination) !== destination) throw new Error('备份目录不能经过符号链接');
  const original = manifest(data); // Inspect all entries before copying or changing any ownership.
  const backup = join(destination, `v0.1-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
  mkdirSync(backup, { mode: 0o700 });
  cpSync(data, join(backup, 'data'), { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
  const copied = manifest(join(backup, 'data'));
  const content = (items: typeof original) => items.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
  if (JSON.stringify(content(original)) !== JSON.stringify(content(copied)) || JSON.stringify(original) !== JSON.stringify(manifest(data))) {
    throw new Error('备份校验失败或源文件仍在变化，拒绝更改所有权；请确认所有写入进程已停止');
  }
  // Validate a disposable copy: opening WAL SQLite can change SHM even in readonly mode.
  const check = join(backup, 'verification');
  cpSync(join(backup, 'data'), check, { recursive: true });
  let legacy;
  try { legacy = verifyLegacyBackup(join(check, 'openscout.db')); }
  finally { rmSync(check, { recursive: true, force: true }); }
  writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ files: original, legacy }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  // No source DB was opened, migrated, chmod'ed or chown'ed before the verified backup.
  function handoff(path: string) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) for (const entry of readdirSync(path)) handoff(join(path, entry));
    chownSync(path, uid, gid);
    chmodSync(path, stat.isDirectory() ? 0o700 : 0o600);
  }
  handoff(data);
  return { backup, legacy };
}
