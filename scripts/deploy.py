#!/usr/bin/env python3
"""Noninteractive deployment of a verified OpenScout CI artifact. Python stdlib only."""
import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import urllib.request
import uuid


class DeployError(Exception):
    pass


def command(args, timeout=60):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise DeployError('external command unavailable or timed out: ' + args[0]) from error
    if result.returncode:
        # Provider output and resolved Compose may contain secrets. Never log them.
        raise DeployError('external command failed: ' + ' '.join(args[:2]))
    return result.stdout.strip()


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def validate_image_identity(archive, recorded_id, loaded):
    """Bind Docker config, manifest and index IDs through the verified save archive."""
    objects = {}
    budget = metadata_bytes = 0
    with tarfile.open(archive, 'r|gz') as stream:
        for entry in stream:
            budget += entry.size
            if budget > 4 * 1024 ** 3:
                raise DeployError('image archive exceeds supported expanded size')
            name = entry.name.removeprefix('./')
            if (entry.isfile() and entry.size <= 2 * 1024 ** 2 and
                    (name == 'manifest.json' or re.fullmatch(r'(?:blobs/sha256/)?[a-f0-9]{64}(?:\.json)?', name))):
                if name in objects:
                    raise DeployError('duplicate image identity object')
                metadata_bytes += entry.size
                if metadata_bytes > 16 * 1024 ** 2:
                    raise DeployError('too much image identity metadata')
                content = stream.extractfile(entry).read()
                try:
                    value = json.loads(content)
                except (ValueError, UnicodeError):
                    continue
                if name != 'manifest.json':
                    named = name.rsplit('/', 1)[-1].removesuffix('.json')
                    if hashlib.sha256(content).hexdigest() != named:
                        raise DeployError('image identity object digest mismatch')
                objects[name] = (value, content)
    manifests = objects.get('manifest.json', (None, None))[0]
    if not isinstance(manifests, list) or len(manifests) != 1:
        raise DeployError('image archive must contain exactly one image')
    config_name = manifests[0].get('Config')
    if config_name not in objects:
        raise DeployError('image config is absent from archive')
    config, config_bytes = objects[config_name]
    if (config.get('os') != 'linux' or config.get('architecture') != 'amd64'
            or loaded.get('Os') != 'linux' or loaded.get('Architecture') != 'amd64'):
        raise DeployError('loaded image platform differs from release')
    config_id = 'sha256:' + hashlib.sha256(config_bytes).hexdigest()
    eligible = {config_id}
    selected = set()
    manifests = {'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'}
    indexes = {'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'}
    candidates = {('sha256:' + hashlib.sha256(raw).hexdigest()): value for name, (value, raw) in objects.items()
                  if name != 'manifest.json' and isinstance(value, dict)}
    for identity, value in candidates.items():
        if value.get('mediaType') in manifests and value.get('config', {}).get('digest') == config_id:
            eligible.add(identity)
            selected.add(identity)
    for _ in range(len(candidates)):
        before = len(eligible)
        for identity, value in candidates.items():
            members = value.get('manifests', [])
            if value.get('mediaType') in indexes and members and all(item.get('digest') in selected for item in members):
                eligible.add(identity)
                selected.add(identity)
        if len(eligible) == before:
            break
    if recorded_id not in eligible or loaded.get('Id') not in eligible:
        raise DeployError('loaded image does not match verified archive identity')
    return {'configId': config_id, 'imageIds': sorted(eligible)}


def atomic_write(path, content, mode=0o600):
    path = Path(path)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with temporary.open('x', encoding='utf-8', newline='\n') as stream:
            os.chmod(temporary, mode)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        if os.name == 'posix':
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        if temporary.exists():
            temporary.unlink()


@contextmanager
def deployment_lock(path):
    with Path(path).open('a+b') as lock:
        os.chmod(path, 0o600)
        try:
            if os.name == 'posix':
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                import msvcrt
                lock.seek(0)
                lock.write(b'0')
                lock.flush()
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except (OSError, BlockingIOError) as error:
            raise DeployError('another deployment holds the lock') from error
        try:
            yield
        finally:
            if os.name == 'posix':
                fcntl.flock(lock, fcntl.LOCK_UN)
            else:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def file_manifest(directory):
    directory = Path(directory)
    result = {}
    for item in sorted(directory.rglob('*')):
        if item.is_symlink():
            raise DeployError('data contains a symlink; backup requires review')
        if item.is_file():
            result[item.relative_to(directory).as_posix()] = digest(item)
        elif not item.is_dir():
            raise DeployError('data contains unsupported special files')
    return result


def database_schema(path, integrity=False):
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=5)) as db:
        if integrity and db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise DeployError('SQLite integrity check failed')
        rows = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").fetchall()
        return hashlib.sha256(json.dumps(rows, ensure_ascii=True).encode()).hexdigest()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def loopback_probe():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open('http://127.0.0.1:3000/login', timeout=5) as response:
            return response.status == 200 and '登录管理后台'.encode() in response.read(1024 * 1024)
    except (OSError, ValueError):
        return False


class Deployer:
    TERMINAL = {'succeeded', 'rolled_back', 'failed_unchanged'}

    def __init__(self, app, release, expected_commit, project='openscout', timer='openscout-scan.timer',
                 runner=command, probe=loopback_probe, health_timeout=120, drain_timeout=120):
        self.app = Path(app).resolve()
        self.release = Path(release).resolve()
        self.expected = expected_commit
        self.project, self.timer = project, timer
        self.runner, self.probe = runner, probe
        self.health_timeout, self.drain_timeout = health_timeout, drain_timeout
        self.state_dir = self.app / '.deployment'
        self.state_file = self.state_dir / 'active.json'
        self.state = {}

    def log(self, event, **fields):
        try:
            print(json.dumps({'event': event, 'commit': self.expected, **fields}, ensure_ascii=True), flush=True)
        except BrokenPipeError:
            # The durable journal must remain usable after an SSH output disconnect.
            pass

    def phase(self, phase, **fields):
        self.state.update(fields)
        self.state['phase'] = phase
        atomic_write(self.state_file, json.dumps(self.state, indent=2) + '\n')
        self.log(phase)

    def compose(self, *args, config=None, timeout=60):
        return self.runner(['docker', 'compose', '--project-directory', str(self.app),
            '--project-name', self.project, '-f', str(config or self.app / 'compose.yaml'), *args], timeout=timeout)

    def inspect_container(self):
        identities = self.compose('ps', '-q', 'openscout').split()
        if len(identities) != 1:
            raise DeployError('exactly one running OpenScout container is required')
        result = json.loads(self.runner(['docker', 'inspect', identities[0]]))
        if len(result) != 1 or not result[0]['State']['Running']:
            raise DeployError('OpenScout container is not running')
        return result[0]

    def timer_state(self, unit=None):
        return self.runner(['systemctl', 'show', '--property=ActiveState', '--value', unit or self.timer])

    def validate_release(self):
        if not re.fullmatch(r'[a-f0-9]{40}', self.expected):
            raise DeployError('expected commit must be a full SHA')
        if not re.fullmatch(r'[a-zA-Z0-9_-]+', self.project) or not re.fullmatch(r'[a-zA-Z0-9_.-]+\.timer', self.timer):
            raise DeployError('invalid deployment project or timer')
        if self.release == self.app or self.release.is_relative_to(self.app / 'data'):
            raise DeployError('release may not overwrite the application or data directory')
        names = {'openscout-image.tar.gz', 'compose.yaml', 'release.json', 'deploy.py'}
        sums = {}
        for line in (self.release / 'SHA256SUMS').read_text().splitlines():
            match = re.fullmatch(r'([a-f0-9]{64})  ([a-zA-Z0-9.-]+)', line)
            if not match or match[2] in sums:
                raise DeployError('invalid checksum manifest')
            sums[match[2]] = match[1]
        if set(sums) != names:
            raise DeployError('checksum manifest does not cover the deployment payload')
        for name in names:
            path = self.release / name
            if path.is_symlink() or not path.is_file() or path.stat().st_size == 0 or digest(path) != sums[name]:
                raise DeployError('release checksum mismatch')
        manifest = json.loads((self.release / 'release.json').read_text())
        ref = 'openscout:git-' + self.expected
        if (manifest.get('schemaVersion') != 1 or manifest.get('testedCommit') != self.expected
            or manifest.get('sourceHeadCommit') != self.expected or manifest.get('platform') != 'linux/amd64'
            or manifest.get('imageRef') != ref or manifest.get('archive') != 'openscout-image.tar.gz'
            or manifest.get('compose') != 'compose.yaml'
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', manifest.get('imageId', ''))):
            raise DeployError('release manifest does not identify an eligible main build')
        self.runner(['docker', 'load', '--input', str(self.release / 'openscout-image.tar.gz')], timeout=300)
        image = json.loads(self.runner(['docker', 'image', 'inspect', ref]))[0]
        identity = validate_image_identity(self.release / 'openscout-image.tar.gz', manifest['imageId'], image)
        # Keep successful markers stable across image stores, regardless of inspect.Id semantics.
        manifest['imageId'] = identity['configId']
        manifest['imageIds'] = identity['imageIds']
        config = json.loads(self.compose('config', '--format', 'json', config=self.release / 'compose.yaml'))
        services = config.get('services', {})
        if set(services) != {'openscout'}:
            raise DeployError('unexpected Compose services')
        service = services['openscout']
        if service.get('image') != ref or 'build' in service or service.get('privileged') or service.get('cap_add') or service.get('network_mode') == 'host':
            raise DeployError('unsafe runtime service configuration')
        volumes, ports = service.get('volumes', []), service.get('ports', [])
        if (len(volumes) != 1 or volumes[0].get('type') != 'bind'
            or Path(volumes[0].get('source', '')).resolve() != self.app / 'data'
            or volumes[0].get('target') != '/app/data'):
            raise DeployError('runtime data mount differs from production data')
        if (len(ports) != 1 or ports[0].get('host_ip') != '127.0.0.1'
            or str(ports[0].get('published')) != '3000' or ports[0].get('target') != 3000
            or ports[0].get('protocol', 'tcp') != 'tcp'):
            raise DeployError('runtime port must remain loopback-only on 3000')
        if service.get('environment', {}).get('DATA_DIR') != '/app/data':
            raise DeployError('unexpected runtime data directory')
        if self.runner(['systemctl', 'show', '--property=LoadState', '--value', self.timer]) != 'loaded':
            raise DeployError('configured scan timer is not installed')
        return manifest

    def wait_healthy(self, image_id):
        expected_ids = {image_id} if isinstance(image_id, str) else set(image_id)
        deadline = time.monotonic() + self.health_timeout
        while True:
            container = self.inspect_container()
            if container['Image'] not in expected_ids:
                raise DeployError('running image differs from expected image')
            health = container['State'].get('Health', {}).get('Status')
            if health == 'unhealthy':
                raise DeployError('container reported unhealthy')
            if health == 'healthy' and self.probe():
                return
            if time.monotonic() >= deadline:
                raise DeployError('container health check timed out')
            time.sleep(min(2, max(0, deadline - time.monotonic())))

    def active_scans(self):
        uri = (self.app / 'data' / 'openscout.db').as_uri() + '?mode=ro'
        cutoff = (datetime.now(timezone.utc) - timedelta(seconds=120)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as db:
            has_runs = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scan_runs'").fetchone()
            busy = has_runs and db.execute("SELECT 1 FROM scan_runs WHERE status='running' AND heartbeat_at>=? LIMIT 1", (cutoff,)).fetchone()
        oneoffs = self.runner(['docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + self.project,
            '--filter', 'label=com.docker.compose.service=openscout', '--filter', 'label=com.docker.compose.oneoff=True'])
        service_active = self.timer_state(self.timer.removesuffix('.timer') + '.service') in {'active', 'activating', 'deactivating'}
        return bool(busy or oneoffs or service_active)

    def drain(self):
        deadline = time.monotonic() + self.drain_timeout
        while self.active_scans():
            if time.monotonic() >= deadline:
                raise DeployError('existing scan did not finish before the deployment deadline')
            time.sleep(min(2, max(0, deadline - time.monotonic())))

    def prepare_backup(self, current):
        old_config = json.loads(self.compose('config', '--format', 'json'))
        if set(old_config.get('services', {})) != {'openscout'}:
            raise DeployError('unexpected current Compose services')
        backup_root = self.app / 'backups'
        backup_root.mkdir(mode=0o700, exist_ok=True)
        backup = backup_root / ('deploy-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex)
        backup.mkdir(mode=0o700)
        for name in ('compose.yaml', '.env'):
            if (self.app / name).is_symlink():
                raise DeployError('application configuration symlink is unsupported')
            shutil.copy2(self.app / name, backup / name)
        rollback_tag = 'openscout:rollback-' + backup.name
        old_ids = {current['Image']}
        descriptor_id = current.get('ImageManifestDescriptor', {}).get('digest', '')
        if re.fullmatch(r'sha256:[a-f0-9]{64}', descriptor_id):
            old_ids.add(descriptor_id)
        try:
            self.runner(['docker', 'image', 'inspect', current['Image']])
            old_reference = current['Image']
        except DeployError:
            if descriptor_id not in old_ids or descriptor_id == current['Image']:
                raise
            self.runner(['docker', 'image', 'inspect', descriptor_id])
            old_reference = descriptor_id
        self.runner(['docker', 'tag', old_reference, rollback_tag])
        old_config['services']['openscout'].pop('build', None)
        old_config['services']['openscout']['image'] = rollback_tag
        atomic_write(backup / 'rollback.compose.json', json.dumps(old_config))
        self.state = {'backup': str(backup), 'oldImage': current['Image'], 'oldImageIds': sorted(old_ids), 'project': self.project,
            'timer': self.timer, 'timerWasActive': self.timer_state() == 'active',
            'stopped': False, 'switching': False, 'schema': None}
        self.phase('prepared')
        return backup

    def backup_data(self, backup):
        source = self.app / 'data'
        before = file_manifest(source)
        if 'openscout.db' not in before:
            raise DeployError('production database is missing')
        if shutil.disk_usage(backup).free < sum(p.stat().st_size for p in source.rglob('*') if p.is_file()) + 16 * 1024 * 1024:
            raise DeployError('insufficient space for a verified data backup')
        shutil.copytree(source, backup / 'data', copy_function=shutil.copy2)
        if file_manifest(backup / 'data') != before or file_manifest(source) != before:
            raise DeployError('data changed or backup verification failed')
        with tempfile.TemporaryDirectory(prefix='openscout-backup-check-') as directory:
            shutil.copytree(backup / 'data', Path(directory) / 'data')
            schema = database_schema(Path(directory) / 'data' / 'openscout.db', integrity=True)
        atomic_write(backup / 'manifest.json', json.dumps({'files': before, 'sqliteIntegrity': 'ok', 'schema': schema}, indent=2))
        self.phase('backed_up', schema=schema)

    def install_config(self, source):
        destination = self.app / 'compose.yaml'
        metadata = destination.stat()
        atomic_write(destination, Path(source).read_text(), metadata.st_mode & 0o777)
        if os.name == 'posix':
            os.chown(destination, metadata.st_uid, metadata.st_gid)

    def restore_timer(self):
        self.runner(['systemctl', 'start' if self.state['timerWasActive'] else 'stop', self.timer])

    def rollback(self):
        backup = Path(self.state['backup']).resolve()
        if backup.parent != (self.app / 'backups').resolve() or backup.is_symlink():
            raise DeployError('invalid recovery backup location')
        self.phase('rolling_back')
        self.runner(['systemctl', 'stop', self.timer])
        if self.state.get('stopped') or self.state.get('switching'):
            # A Persistent timer may have launched a scan just before interruption.
            # Do not replace code underneath that writer during recovery.
            self.drain()
            self.compose('stop', 'openscout')
            if self.runner(['docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + self.project,
                '--filter', 'label=com.docker.compose.service=openscout']) or self.active_scans():
                raise DeployError('a writer is still active; rollback must not replace the application')
            if self.state.get('schema') and database_schema(self.app / 'data' / 'openscout.db') != self.state['schema']:
                raise DeployError('database schema changed; automatic application rollback is unsafe')
            self.install_config(backup / 'compose.yaml')
            self.compose('up', '-d', '--no-build', '--pull', 'never', 'openscout', config=backup / 'rollback.compose.json', timeout=120)
            self.wait_healthy(self.state.get('oldImageIds', [self.state['oldImage']]))
        self.restore_timer()
        self.phase('rolled_back')

    def run(self):
        self.state_dir.mkdir(mode=0o700, exist_ok=True)
        with deployment_lock(self.state_dir / 'lock'):
            if self.state_file.exists():
                prior = json.loads(self.state_file.read_text())
                if prior.get('phase') not in self.TERMINAL:
                    self.state = prior
                    if prior.get('project') != self.project or prior.get('timer') != self.timer:
                        self.log('recovery_configuration_mismatch')
                        return 2
                    try:
                        self.rollback()
                    except Exception:
                        self.phase('rollback_failed')
                        return 2
            self.state = {}
            try:
                manifest = self.validate_release()
                current = self.inspect_container()
                if current['State'].get('Health', {}).get('Status') != 'healthy':
                    raise DeployError('existing application is not healthy before deployment')
                marker = self.state_dir / 'current.json'
                if marker.exists() and json.loads(marker.read_text()).get('commit') == self.expected and current['Image'] in manifest['imageIds'] and (self.app / 'compose.yaml').read_text() == (self.release / 'compose.yaml').read_text():
                    self.wait_healthy(manifest['imageIds'])
                    self.log('already_current')
                    return 0
                backup = self.prepare_backup(current)
                self.phase('pausing_timer')
                self.runner(['systemctl', 'stop', self.timer])
                self.phase('draining')
                self.drain()
                self.phase('stopping', stopped=True)
                self.compose('stop', 'openscout', timeout=90)
                if self.runner(['docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + self.project,
                    '--filter', 'label=com.docker.compose.service=openscout']):
                    raise DeployError('another OpenScout container is still running')
                if self.active_scans():
                    raise DeployError('a writer became active during shutdown')
                self.backup_data(backup)
                self.phase('switching', switching=True)
                self.install_config(self.release / 'compose.yaml')
                self.compose('config', '--quiet')
                self.compose('up', '-d', '--no-build', '--pull', 'never', 'openscout', timeout=120)
                self.phase('healthcheck')
                self.wait_healthy(manifest['imageIds'])
                if database_schema(self.app / 'data' / 'openscout.db') != self.state['schema']:
                    raise DeployError('deployment changed SQLite schema and requires a migration-specific release')
                self.phase('restoring_timer')
                self.restore_timer()
                atomic_write(marker, json.dumps({'commit': self.expected, 'imageId': manifest['imageId'], 'backup': str(backup)}))
                self.phase('succeeded')
                self.log('deployment_succeeded', backup=str(backup))
                return 0
            except Exception as error:
                self.log('deployment_failed', errorType=type(error).__name__, reason=str(error) if isinstance(error, DeployError) else type(error).__name__)
                if self.state.get('backup'):
                    try:
                        self.rollback()
                        return 1
                    except Exception as recovery_error:
                        self.phase('rollback_failed')
                        self.log('recovery_required', errorType=type(recovery_error).__name__)
                        return 2
                self.phase('failed_unchanged')
                return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app-dir', default='/opt/openscout')
    parser.add_argument('--release-dir', required=True)
    parser.add_argument('--expected-commit', required=True)
    parser.add_argument('--project', default='openscout')
    parser.add_argument('--timer', default='openscout-scan.timer')
    parser.add_argument('--health-timeout', type=float, default=120)
    parser.add_argument('--drain-timeout', type=float, default=120)
    args = parser.parse_args()
    if platform.system() != 'Linux' or platform.machine() not in {'x86_64', 'amd64'} or os.geteuid() != 0:
        parser.error('deployment requires Linux/amd64 and noninteractive root privileges')
    if args.health_timeout <= 0 or args.drain_timeout <= 0:
        parser.error('timeouts must be positive')
    os.umask(0o077)
    def terminate(signum, frame):
        raise DeployError('deployment interrupted by signal')
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    signal.signal(signal.SIGHUP, terminate)
    instance = Deployer(args.app_dir, args.release_dir, args.expected_commit, args.project, args.timer,
        health_timeout=args.health_timeout, drain_timeout=args.drain_timeout)
    try:
        return instance.run()
    except Exception as error:
        instance.log('deployment_unavailable', errorType=type(error).__name__)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
