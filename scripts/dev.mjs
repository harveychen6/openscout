import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundled = join(root, '.local-runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const node = existsSync(bundled) ? bundled : process.execPath;
const version = spawnSync(node, ['--version'], { encoding: 'utf8' });
const [major, minor, patch] = (version.stdout || '').trim().replace(/^v/, '').split('.').map(Number);
if (version.status !== 0 || !(major > 22 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 2))))) {
  console.error('本地开发需要 Node >=22.22.2；请安装合适版本或放入 .local-runtime。');
  process.exit(1);
}
const child = spawn(node, ['--import', 'tsx', 'scripts/dev.ts'], { cwd: root, stdio: 'inherit' });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
process.on('SIGINT', () => child.kill('SIGINT'));
process.on('SIGTERM', () => child.kill('SIGTERM'));
