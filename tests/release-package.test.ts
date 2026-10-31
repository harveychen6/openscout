import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeReleaseMetadata } from '../scripts/release-package.js';

const commit = '1'.repeat(40), sourceHeadCommit = '2'.repeat(40);
const image = { Id: `sha256:${'a'.repeat(64)}`, RepoTags: [`openscout:git-${commit}`], Os: 'linux', Architecture: 'amd64' };
const compose = 'services:\n  openscout:\n    build: .\n    env_file: .env\n    volumes:\n      - ./data:/app/data\n    ports:\n      - "127.0.0.1:3000:3000"\n';
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'openscout-release-'));
  const composePath = join(directory, 'development.yaml');
  writeFileSync(composePath, compose);
  const deployScriptPath = join(directory, 'fixture-deploy.py');
  writeFileSync(deployScriptPath, '# harmless deployment fixture\n');
  writeFileSync(join(directory, 'openscout-image.tar.gz'), 'controlled archive fixture');
  return { directory, composePath, deployScriptPath, commit, sourceHeadCommit, image };
}

test('release metadata pins the tested image and preserves runtime data, env and loopback mappings', async () => {
  const f = fixture();
  try {
    await writeReleaseMetadata(f);
    assert.equal(readFileSync(join(f.directory, 'compose.yaml'), 'utf8'),
      `services:\n  openscout:\n    image: openscout:git-${commit}\n    env_file: .env\n    volumes:\n      - ./data:/app/data\n    ports:\n      - "127.0.0.1:3000:3000"\n`);
    const manifest = JSON.parse(readFileSync(join(f.directory, 'release.json'), 'utf8'));
    assert.equal(manifest.testedCommit, commit);
    assert.equal(manifest.sourceHeadCommit, sourceHeadCommit);
    assert.equal(manifest.imageId, image.Id);
    assert.equal(manifest.platform, 'linux/amd64');
    assert.equal(readFileSync(join(f.directory, 'deploy.py'), 'utf8'), readFileSync(f.deployScriptPath, 'utf8'));
    const entries = readFileSync(join(f.directory, 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert.equal(entries.length, 4);
    assert.deepEqual(entries.map(line => line.slice(66)).sort(), ['compose.yaml', 'deploy.py', 'openscout-image.tar.gz', 'release.json']);
    for (const line of entries) {
      const digest = createHash('sha256').update(readFileSync(join(f.directory, line.slice(66)))).digest('hex');
      assert.equal(line.slice(0, 64), digest);
    }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('a release refuses invalid commits, mismatched tags/platforms and incomplete archive inputs', async () => {
  const f = fixture();
  try {
    for (const override of [
      { commit: 'main' }, { sourceHeadCommit: 'unknown' },
      { image: { ...image, RepoTags: ['openscout:other'] } },
      { image: { ...image, Id: 'not-an-id' } },
      { image: { ...image, Architecture: 'arm64' } },
    ]) await assert.rejects(writeReleaseMetadata({ ...f, ...override }));
    assert.equal(existsSync(join(f.directory, 'release.json')), false);
    writeFileSync(join(f.directory, 'openscout-image.tar.gz'), '');
    await assert.rejects(writeReleaseMetadata(f));
    assert.equal(existsSync(join(f.directory, 'SHA256SUMS')), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('unexpected Compose build layouts fail rather than publishing a server-side build configuration', async () => {
  const f = fixture();
  try {
    for (const text of ['services:\n  openscout:\n    image: old\n', compose + '  another:\n    build: .\n', compose.replace('    build: .', '    build:\n      context: .')]) {
      writeFileSync(f.composePath, text);
      await assert.rejects(writeReleaseMetadata(f));
      assert.equal(existsSync(join(f.directory, 'compose.yaml')), false);
    }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
