import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture } from './helpers.js';

test('CLI preserves report output and returns nonzero when all GitHub requests fail', () => {
  const f = fixture();
  try {
    const mock = join(f.dir, 'fetch.mjs');
    writeFileSync(mock, `globalThis.fetch = async () => new Response(JSON.stringify({items: []}), {status: process.env.MOCK_API_FAILURE ? 403 : 200});`);
    for (const failed of [false, true]) {
      const child = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', pathToFileURL(mock).href, resolve('src/index.ts')], {
        cwd: f.dir,
        env: { ...process.env, DATA_DIR: f.dir, GITHUB_TOKEN: '', LLM_API_KEY: '', LLM_MODEL: '', MAX_CANDIDATES: '30', MAX_ANALYSES: '10', MOCK_API_FAILURE: failed ? '1' : '' },
        encoding: 'utf8', timeout: 10000,
      });
      assert.equal(child.error, undefined);
      assert.equal(child.status, failed ? 1 : 0, child.stderr);
      const result = JSON.parse(child.stdout.trim());
      assert.equal(result.status, failed ? 'failed' : 'succeeded');
      assert.match(result.report, /report-.*\.md$/);
    }
  } finally { f.close(); }
});
