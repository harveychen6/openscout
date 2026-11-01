import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDevelopment } from '../scripts/dev.js';
import { verifyPassword } from '../src/auth.js';

test('development creates separate credentials and ignores inherited production configuration', () => {
  const root = mkdtempSync(join(tmpdir(), 'openscout-dev-'));
  try {
    writeFileSync(join(root, '.env'), 'LLM_API_KEY=production-key\nDATA_DIR=/production\n');
    const env = prepareDevelopment(root, { PATH: 'test-path', LLM_API_KEY: 'inherited-key', DATA_DIR: '/production', DASHBOARD_ORIGIN: 'https://production.example' });
    assert.equal(env.DATA_DIR, join(root, 'data', 'development'));
    assert.equal(env.DASHBOARD_HOST, '127.0.0.1');
    assert.equal(env.PORT, '13000');
    assert.equal(env.LLM_API_KEY, '');
    assert.equal(env.GITHUB_TOKEN, '');
    assert.equal(env.DASHBOARD_ORIGIN, '');
    assert.equal(env.PATH, 'test-path');
    const password = readFileSync(join(root, '.local-runtime', 'development-password.txt'), 'utf8').trim();
    assert.ok(verifyPassword(password, env.DASHBOARD_PASSWORD_HASH!));
    const config = readFileSync(join(root, '.env.development.local'), 'utf8');
    assert.ok(!config.includes(password));
    assert.equal(prepareDevelopment(root, {}).DASHBOARD_PASSWORD_HASH, env.DASHBOARD_PASSWORD_HASH);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('development accepts explicit local API settings but enforces data and listener isolation', () => {
  const root = mkdtempSync(join(tmpdir(), 'openscout-dev-'));
  try {
    prepareDevelopment(root, {});
    const file = join(root, '.env.development.local');
    writeFileSync(file, readFileSync(file, 'utf8') + '\nPORT=13001\nGITHUB_TOKEN=local-token\nDATA_DIR=/production\nDASHBOARD_HOST=0.0.0.0\nDASHBOARD_ORIGIN=https://production.example\n');
    const env = prepareDevelopment(root, {});
    assert.equal(env.PORT, '13001');
    assert.equal(env.GITHUB_TOKEN, 'local-token');
    assert.equal(env.DATA_DIR, join(root, 'data', 'development'));
    assert.equal(env.DASHBOARD_HOST, '127.0.0.1');
    assert.equal(env.DASHBOARD_ORIGIN, '');
    writeFileSync(file, readFileSync(file, 'utf8') + '\nPORT=invalid\n');
    assert.throws(() => prepareDevelopment(root, {}), /PORT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('development resumes initialization when a password file already exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'openscout-dev-'));
  try {
    prepareDevelopment(root, {});
    const passwordFile = join(root, '.local-runtime', 'development-password.txt');
    const password = readFileSync(passwordFile, 'utf8');
    unlinkSync(join(root, '.env.development.local'));
    const env = prepareDevelopment(root, {});
    assert.equal(readFileSync(passwordFile, 'utf8'), password);
    assert.ok(verifyPassword(password.trim(), env.DASHBOARD_PASSWORD_HASH!));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
