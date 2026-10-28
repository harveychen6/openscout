import 'dotenv/config';
import { openDatabase } from './db.js';
import { createDashboard } from './web.js';

const host = process.env.DASHBOARD_HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须为 1–65535 的整数');
if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !process.env.DASHBOARD_ORIGIN && process.env.DASHBOARD_CONTAINER_LOOPBACK !== '1') {
  throw new Error('HTTP 管理后台必须绑定回环地址；容器内监听需显式设置 DASHBOARD_CONTAINER_LOOPBACK=1 并只发布到宿主机 127.0.0.1');
}
const dataDir = process.env.DATA_DIR || './data';
const db = openDatabase(dataDir);
const app = createDashboard({ db, dataDir, passwordHash: process.env.DASHBOARD_PASSWORD_HASH || '', origin: process.env.DASHBOARD_ORIGIN });
app.server.listen(port, host, () => console.log(`OpenScout Dashboard 已启动，监听 ${host}:${port}；默认仅通过 SSH 隧道访问`));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  db.close();
}
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
