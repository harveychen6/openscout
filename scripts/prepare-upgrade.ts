import { prepareUpgrade } from '../src/upgrade.js';
if (process.getuid?.() !== 0 || process.argv.slice(2).join(' ') !== '--offline') {
  console.error('先停止全部 Web、CLI 和 cron 写入，再使用 --user 0 运行本工具并传入 --offline。');
  process.exitCode = 1;
} else {
  try {
    const result = prepareUpgrade(process.env.DATA_DIR || '/app/data', process.env.BACKUP_DIR || '/app/backups');
    console.log(JSON.stringify({ message: '旧数据已完整备份并校验；所有权已交给 UID/GID 1000，尚未执行数据库迁移', ...result }));
  } catch {
    console.error('升级准备失败；不要启动新版。请检查数据目录、备份空间与权限；保留已生成的备份，排除问题后重试。');
    process.exitCode = 1;
  }
}
