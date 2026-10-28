import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const image = process.env.OPENSCOUT_TEST_IMAGE || 'openscout:v0.2-review';
function docker(args: string[], succeeds = true) {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 45000 });
  assert.ifError(result.error);
  if (succeeds) assert.equal(result.status, 0, result.stderr + result.stdout);
  else assert.notEqual(result.status, 0);
  return result.stdout.trim();
}
const parse = (output: string) => JSON.parse(output.split('\n').filter(line => line.startsWith('{')).at(-1)!);

test('root v0.1 WAL backup → UID 1000 migration → SIGKILL and graceful-stop recovery', { timeout: 180000 }, async t => {
  const prefix = `openscout-test-${randomUUID()}`, data = `${prefix}-data`, backups = `${prefix}-backups`;
  const containers: string[] = [];
  // Match Compose's dropped capabilities plus the documented one-off maintenance grants.
  const upgradeSecurity = ['--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'FOWNER', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges:true'];
  const mounts = ['-v', `${data}:/app/data`, '-v', `${backups}:/app/backups`, '-v', `${resolve('tests')}:/app/tests:ro`];
  const worker = (mode: string, root = false) => parse(docker(['run', '--rm', ...(root ? ['--user', '0'] : []), ...mounts, '--entrypoint', 'node', image, '--import', 'tsx', '/app/tests/fixtures/container-worker.ts', mode]));
  const start = async (mode: string, root = false) => {
    const name = `${prefix}-${mode}`; containers.push(name);
    docker(['run', '-d', '--name', name, ...(root ? ['--user', '0'] : []), ...mounts, '--entrypoint', 'node', image, '--import', 'tsx', '/app/tests/fixtures/container-worker.ts', mode]);
    for (let attempt = 0; attempt < 100; attempt++) {
      const output = docker(['logs', name]);
      if (output.split('\n').some(line => line.startsWith('{'))) return { name, ...parse(output) };
      if (docker(['inspect', '--format', '{{.State.Running}}', name]) !== 'true') assert.fail(`Worker exited: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Container did not reach its test barrier');
  };
  try {
    docker(['volume', 'create', data]); docker(['volume', 'create', backups]);
    const seed = await start('seed', true);
    docker(['kill', '--signal', 'KILL', seed.name]);
    const original = worker('raw', true);
    await t.test('root-only files contain committed WAL; non-root startup cannot silently create a replacement DB', () => {
      assert.equal(original.uid, 0); assert.equal(original.mode, 0o700);
      assert.ok(original.files.every((file: any) => file.uid === 0));
      assert.ok(original.files.some((file: any) => file.path.endsWith('-wal') && file.bytes > 0));
      docker(['run', '--rm', ...mounts, '--entrypoint', 'node', image, '--import', 'tsx', '/app/tests/fixtures/container-worker.ts', 'migrate'], false);
      assert.deepEqual(worker('raw', true), original);
    });
    await t.test('backup failure leaves source ownership and all raw files untouched', () => {
      docker(['run', '--rm', '--user', '0', ...upgradeSecurity, '-v', `${data}:/app/data`, '-v', `${backups}:/app/backups:ro`, '--entrypoint', 'node', image, '--import', 'tsx', 'scripts/prepare-upgrade.ts', '--offline'], false);
      assert.deepEqual(worker('raw', true), original);
    });
    await t.test('offline root preparation validates the backup before handing ownership to UID 1000', () => {
      const result = parse(docker(['run', '--rm', '--user', '0', ...upgradeSecurity, ...mounts, '--entrypoint', 'node', image, '--import', 'tsx', 'scripts/prepare-upgrade.ts', '--offline']));
      assert.deepEqual(result.legacy, seed.expected);
      assert.deepEqual(worker('backup', true).legacy, seed.expected);
      const prepared = worker('raw', true);
      assert.equal(prepared.uid, 1000); assert.ok(prepared.files.every((file: any) => file.uid === 1000 && file.mode === 0o600));
    });
    await t.test('non-root migration preserves every repository, snapshot, analysis and report', () => {
      const migration = parse(docker(['run', '--rm', ...mounts, '--entrypoint', 'node', image, '--import', 'tsx', 'scripts/migrate.ts']));
      assert.deepEqual(migration.legacy, seed.expected);
      const migrated = worker('migrate');
      assert.equal(migrated.uid, 1000); assert.deepEqual(migrated.legacy, seed.expected);
      assert.deepEqual(worker('backup', true).legacy, seed.expected);
    });
    const killed = await start('scan-kill');
    docker(['kill', '--signal', 'KILL', killed.name]);
    await t.test('restart rolls back uncommitted writes, preserves fresh leases, then recovers expired leases', () => {
      assert.deepEqual(worker('fresh').legacy, seed.expected);
      assert.deepEqual(worker('expired').legacy, seed.expected);
    });
    const graceful = await start('scan-stop');
    docker(['stop', '--time', '10', graceful.name]);
    await t.test('SIGTERM records interruption and leaves the original legacy rows and backup intact', () => {
      assert.deepEqual(worker('final').legacy, seed.expected);
      assert.deepEqual(worker('backup', true).legacy, seed.expected);
    });
  } finally {
    for (const name of containers) docker(['rm', '-f', name]);
    docker(['volume', 'rm', data, backups]);
  }
});
