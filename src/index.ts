import 'dotenv/config';
import { openDatabase } from './db.js';
import { startScan } from './scanner.js';

const dataDir = process.env.DATA_DIR || './data';
const db = openDatabase(dataDir);
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  const result = await startScan(db, { dataDir, signal: controller.signal }).completion;
  console.log(JSON.stringify(result));
  if (result.status !== 'succeeded') process.exitCode = 1;
} catch {
  console.error('扫描未完成：请检查扫描运行状态、网络、凭据或数据目录权限。');
  process.exitCode = 1;
} finally {
  db.close();
  process.removeListener('SIGTERM', stop);
  process.removeListener('SIGINT', stop);
}
