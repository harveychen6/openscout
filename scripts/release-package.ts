import { createHash } from 'node:crypto';
import { copyFileSync, constants, createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface ImageInfo { Id: string; RepoTags: string[]; Os: string; Architecture: string }
interface ReleaseOptions {
  directory: string; composePath: string; deployScriptPath?: string; commit: string; sourceHeadCommit: string; image: ImageInfo;
}
async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Package the exact tested image; never copy deployment credentials or runtime data. */
export async function writeReleaseMetadata(options: ReleaseOptions): Promise<void> {
  const { directory, composePath, commit, sourceHeadCommit, image } = options;
  if (![commit, sourceHeadCommit].every(v => /^[a-f0-9]{40}$/.test(v))) throw new Error('完整提交 SHA 无效');
  const imageRef = `openscout:git-${commit}`;
  if (!/^sha256:[a-f0-9]{64}$/.test(image.Id) || !image.RepoTags.includes(imageRef)) throw new Error('镜像 ID 或标签不匹配');
  if (image.Os !== 'linux' || image.Architecture !== 'amd64') throw new Error('发布包仅支持 linux/amd64');
  const archive = 'openscout-image.tar.gz';
  const archivePath = join(directory, archive);
  if (!statSync(archivePath).isFile() || statSync(archivePath).size === 0) throw new Error('镜像归档缺失或为空');
  const development = readFileSync(composePath, 'utf8');
  if ((development.match(/^\s+build:/gm) || []).length !== 1 || !/^    build: \.\r?$/m.test(development)) {
    throw new Error('Compose 构建配置不符合预期，拒绝生成部署配置');
  }
  const runtime = development.replace(/^    build: \.\r?$/m, `    image: ${imageRef}`);
  const manifest = {
    schemaVersion: 1, testedCommit: commit, sourceHeadCommit, imageRef, imageId: image.Id,
    platform: 'linux/amd64', archive, compose: 'compose.yaml',
  };
  writeFileSync(join(directory, 'compose.yaml'), runtime, { flag: 'wx' });
  writeFileSync(join(directory, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  copyFileSync(options.deployScriptPath ?? 'scripts/deploy.py', join(directory, 'deploy.py'), constants.COPYFILE_EXCL);
  const sums = await Promise.all([archive, 'deploy.py', 'compose.yaml', 'release.json'].map(async file => `${await sha256(join(directory, file))}  ${file}`));
  writeFileSync(join(directory, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, commit, sourceHeadCommit] = process.argv.slice(2);
  if (!directory || !commit || !sourceHeadCommit) throw new Error('需要发布目录、已测试提交和源提交');
  const images = JSON.parse(readFileSync(join(directory, 'image-inspect.json'), 'utf8')) as ImageInfo[];
  if (!Array.isArray(images) || images.length !== 1) throw new Error('镜像检查结果必须仅包含一个镜像');
  await writeReleaseMetadata({ directory, commit, sourceHeadCommit, image: images[0], composePath: 'compose.yaml' });
}
