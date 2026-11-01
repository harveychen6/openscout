import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { parse } from 'dotenv';
import { passwordHash, validatePasswordHash } from '../src/auth.js';

export function prepareDevelopment(root: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const config = join(root, '.env.development.local');
  const runtime = join(root, '.local-runtime');
  if (!existsSync(config)) {
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const passwordFile = join(runtime, 'development-password.txt');
    // Reuse the password if a previous first launch stopped before writing config.
    const password = existsSync(passwordFile)
      ? readFileSync(passwordFile, 'utf8').trim()
      : randomBytes(24).toString('base64url');
    const hash = passwordHash(password);
    if (!existsSync(passwordFile)) writeFileSync(passwordFile, password + '\n', { mode: 0o600, flag: 'wx' });
    writeFileSync(config, [
      '# Local development only. Never copy production settings here.',
      `DASHBOARD_PASSWORD_HASH=${hash}`,
      'PORT=13000', 'GITHUB_TOKEN=', 'LLM_API_KEY=', 'LLM_MODEL=',
      'LLM_BASE_URL=https://api.openai.com/v1', 'MAX_CANDIDATES=30', 'MAX_ANALYSES=0', '',
    ].join('\n'), { mode: 0o600, flag: 'wx' });
  }
  const local = parse(readFileSync(config));
  validatePasswordHash(local.DASHBOARD_PASSWORD_HASH || '');
  const port = Number(local.PORT || '13000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本地 PORT 必须为 1–65535 的整数');
  return {
    ...inherited,
    GITHUB_TOKEN: local.GITHUB_TOKEN || '',
    LLM_API_KEY: local.LLM_API_KEY || '',
    LLM_MODEL: local.LLM_MODEL || '',
    LLM_BASE_URL: local.LLM_BASE_URL || 'https://api.openai.com/v1',
    MAX_CANDIDATES: local.MAX_CANDIDATES || '30',
    MAX_ANALYSES: local.MAX_ANALYSES || '0',
    DASHBOARD_PASSWORD_HASH: local.DASHBOARD_PASSWORD_HASH,
    DASHBOARD_HOST: '127.0.0.1',
    DASHBOARD_ORIGIN: '',
    DASHBOARD_CONTAINER_LOOPBACK: '',
    DATA_DIR: join(root, 'data', 'development'),
    DOTENV_CONFIG_PATH: config,
    PORT: String(port),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = process.cwd();
  const env = prepareDevelopment(root);
  console.log(`本地开发：http://127.0.0.1:${env.PORT}`);
  console.log(`本地密码文件：${join(root, '.local-runtime', 'development-password.txt')}`);
  console.log(`本地数据库：${join(env.DATA_DIR!, 'openscout.db')}`);
  console.log('保存源码后自动重启；浏览器刷新查看。Ctrl+C 停止。不会自动扫描。');
  const child = spawn(process.execPath, ['--watch', '--import', 'tsx', 'src/server.ts'], { cwd: root, env, stdio: 'inherit' });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
}
