import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
import tarfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('openscout_deploy', Path(__file__).parents[1] / 'scripts' / 'deploy.py')
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)
COMMIT = '1' * 40
OLD = 'sha256:' + 'a' * 64
CONFIG_BYTES = b'{"architecture":"amd64","os":"linux"}'
NEW = 'sha256:' + hashlib.sha256(CONFIG_BYTES).hexdigest()


class Runtime:
    """Docker/systemd boundary double; deployment filesystem and SQLite remain real."""
    def __init__(self, app):
        self.app = app
        self.image = OLD
        self.running = True
        self.timer = True
        self.bad_new = False
        self.bad_old = False
        self.fail_load = False
        self.fail_restore_timer = False
        self.active_scan = False

    def config(self, image):
        return {'name': 'openscout', 'services': {'openscout': {
            'image': image, 'environment': {'DATA_DIR': '/app/data'},
            'volumes': [{'type': 'bind', 'source': str(self.app / 'data'), 'target': '/app/data'}],
            'ports': [{'target': 3000, 'published': '3000', 'host_ip': '127.0.0.1', 'protocol': 'tcp'}],
        }}}

    def __call__(self, args, timeout=60):
        if args[0] == 'systemctl':
            if args[1] == 'show':
                if '--property=LoadState' in args:
                    return 'loaded'
                if args[-1].endswith('.service'):
                    return 'active' if self.active_scan else 'inactive'
                return 'active' if self.timer else 'inactive'
            if args[1] == 'stop':
                self.timer = False
            elif args[1] == 'start':
                if self.fail_restore_timer:
                    raise deploy.DeployError('controlled timer failure')
                self.timer = True
            return ''
        if args[:2] == ['docker', 'load']:
            if self.fail_load:
                raise deploy.DeployError('controlled load failure')
            return ''
        if args[:3] == ['docker', 'image', 'inspect']:
            ref = args[-1]
            identity = NEW if ref.startswith('openscout:git-') else OLD
            return json.dumps([{'Id': identity, 'Os': 'linux', 'Architecture': 'amd64'}])
        if args[:2] == ['docker', 'tag']:
            return ''
        if args[:2] == ['docker', 'inspect']:
            unhealthy = self.bad_new if self.image == NEW else self.bad_old
            return json.dumps([{'Image': self.image, 'State': {'Running': self.running,
                'Status': 'running' if self.running else 'exited',
                'Health': {'Status': 'unhealthy' if unhealthy else 'healthy'}}}])
        if args[:2] == ['docker', 'ps']:
            if any('oneoff' in a for a in args):
                return ''
            return 'container' if self.running else ''
        if args[:2] == ['docker', 'compose']:
            config_path = Path(args[args.index('-f') + 1])
            if 'config' in args:
                if config_path.parent == self.app:
                    return json.dumps(self.config('openscout:old'))
                return json.dumps(self.config('openscout:git-' + COMMIT))
            if 'ps' in args:
                return 'container' if self.running else ''
            if 'stop' in args:
                self.running = False
                return ''
            if 'up' in args:
                self.image = OLD if config_path.name == 'rollback.compose.json' else NEW
                self.running = True
                return ''
        raise AssertionError('unhandled external boundary: ' + repr(args))


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='openscout-deploy-test-'))
        self.app = self.root / 'app'
        self.release = self.root / 'release'
        self.app.mkdir()
        self.release.mkdir()
        (self.app / 'data').mkdir()
        self.old_config = 'services:\n  openscout:\n    image: openscout:old\n'
        (self.app / 'compose.yaml').write_text(self.old_config)
        (self.app / '.env').write_text('SECRET=must-not-log-this\n')
        with sqlite3.connect(self.app / 'data' / 'openscout.db') as db:
            db.executescript('CREATE TABLE snapshots(full_name TEXT,day TEXT,stars INTEGER);'
                'CREATE TABLE scan_runs(id TEXT,status TEXT,heartbeat_at TEXT);'
                "INSERT INTO snapshots VALUES('test/repo','2026-10-30',123);")
        db.close()
        (self.app / 'data' / 'report.md').write_text('real report fixture')
        with tarfile.open(self.release / 'openscout-image.tar.gz', 'w:gz') as archive:
            config_name = NEW[7:] + '.json'
            for name, content in ((config_name, CONFIG_BYTES),
                    ('manifest.json', json.dumps([{'Config': config_name, 'Layers': []}]).encode())):
                entry = tarfile.TarInfo(name)
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        (self.release / 'compose.yaml').write_text('services:\n  openscout:\n    image: openscout:git-' + COMMIT + '\n')
        (self.release / 'deploy.py').write_text('# controlled deployment payload\n')
        (self.release / 'release.json').write_text(json.dumps({'schemaVersion': 1,
            'testedCommit': COMMIT, 'sourceHeadCommit': COMMIT, 'imageRef': 'openscout:git-' + COMMIT,
            'imageId': NEW, 'platform': 'linux/amd64', 'archive': 'openscout-image.tar.gz', 'compose': 'compose.yaml'}))
        self.sums()
        self.runtime = Runtime(self.app)

    def tearDown(self):
        shutil.rmtree(self.root)

    def sums(self):
        names = ['openscout-image.tar.gz', 'compose.yaml', 'release.json', 'deploy.py']
        (self.release / 'SHA256SUMS').write_text(''.join(
            hashlib.sha256((self.release / n).read_bytes()).hexdigest() + '  ' + n + '\n' for n in names))

    def make(self):
        return deploy.Deployer(self.app, self.release, COMMIT, runner=self.runtime,
            probe=lambda: True, health_timeout=0.1, drain_timeout=0.1)

    def run_deployment(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            result = self.make().run()
        self.assertNotIn('must-not-log-this', output.getvalue())
        return result

    def test_success_keeps_verified_backup_and_changes_only_runtime_config(self):
        original = (self.app / 'data' / 'openscout.db').read_bytes()
        self.assertEqual(self.run_deployment(), 0)
        self.assertTrue(self.runtime.timer)
        self.assertEqual(self.runtime.image, NEW)
        self.assertEqual((self.app / 'data' / 'openscout.db').read_bytes(), original)
        backups = list((self.app / 'backups').glob('deploy-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / 'data' / 'openscout.db').read_bytes(), original)
        self.assertEqual((backups[0] / 'data' / 'report.md').read_text(), 'real report fixture')
        self.assertEqual((self.app / '.env').read_text(), 'SECRET=must-not-log-this\n')

    def test_bad_new_image_automatically_restores_old_service_and_timer(self):
        self.runtime.bad_new = True
        self.assertEqual(self.run_deployment(), 1)
        self.assertEqual(self.runtime.image, OLD)
        self.assertTrue(self.runtime.running)
        self.assertTrue(self.runtime.timer)
        self.assertEqual((self.app / 'compose.yaml').read_text(), self.old_config)

    def test_manifest_id_store_deploys_and_same_version_is_a_healthy_noop(self):
        document = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json',
            'config': {'digest': NEW}, 'layers': []}).encode()
        manifest_id = 'sha256:' + hashlib.sha256(document).hexdigest()
        with tarfile.open(self.release / 'openscout-image.tar.gz', 'w:gz') as archive:
            for name, content in ((NEW[7:] + '.json', CONFIG_BYTES),
                    ('blobs/sha256/' + manifest_id[7:], document),
                    ('manifest.json', json.dumps([{'Config': NEW[7:] + '.json', 'Layers': []}]).encode())):
                entry = tarfile.TarInfo(name)
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        self.sums()
        original = self.runtime.__call__
        def manifest_store(args, timeout=60):
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1].startswith('openscout:git-'):
                return json.dumps([{'Id': manifest_id, 'Os': 'linux', 'Architecture': 'amd64'}])
            result = original(args, timeout)
            if args[:2] == ['docker', 'compose'] and 'up' in args and self.runtime.image == NEW:
                self.runtime.image = manifest_id
            return result
        def invoke():
            with contextlib.redirect_stdout(io.StringIO()):
                return deploy.Deployer(self.app, self.release, COMMIT, runner=manifest_store,
                    probe=lambda: True, health_timeout=.1, drain_timeout=.1).run()
        self.assertEqual(invoke(), 0)
        self.assertEqual(self.runtime.image, manifest_id)
        self.assertEqual(json.loads((self.app / '.deployment' / 'current.json').read_text())['imageId'], NEW)
        self.assertEqual(invoke(), 0)
        self.assertEqual(len(list((self.app / 'backups').glob('deploy-*'))), 1)

    def test_rollback_accepts_runtime_descriptor_and_uses_resolvable_old_reference(self):
        old_manifest = 'sha256:' + 'c' * 64
        original = self.runtime.__call__
        self.runtime.bad_new = True
        def descriptor_store(args, timeout=60):
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == OLD:
                raise deploy.DeployError('config reference is unavailable in this store')
            result = original(args, timeout)
            if args[:2] == ['docker', 'inspect']:
                values = json.loads(result)
                values[0]['ImageManifestDescriptor'] = {'digest': old_manifest}
                return json.dumps(values)
            if args[:2] == ['docker', 'compose'] and 'up' in args and 'rollback.compose.json' in ' '.join(args):
                self.runtime.image = old_manifest
            return result
        with contextlib.redirect_stdout(io.StringIO()):
            result = deploy.Deployer(self.app, self.release, COMMIT, runner=descriptor_store,
                probe=lambda: True, health_timeout=.1, drain_timeout=.1).run()
        self.assertEqual(result, 1)
        self.assertEqual(self.runtime.image, old_manifest)
        self.assertTrue(self.runtime.timer)
        self.assertTrue(self.runtime.running)

    def test_bad_rollback_keeps_timer_paused_and_records_recovery_required(self):
        self.runtime.bad_new = self.runtime.bad_old = True
        # Old service starts healthy for preflight; fail it only when rollback is attempted.
        original = self.runtime.__call__
        self.runtime.bad_old = False
        def failing(args, timeout=60):
            if args[:2] == ['docker', 'compose'] and 'up' in args and 'rollback.compose.json' in ' '.join(args):
                self.runtime.bad_old = True
            return original(args, timeout)
        self.make_runner = failing
        with contextlib.redirect_stdout(io.StringIO()):
            result = deploy.Deployer(self.app, self.release, COMMIT, runner=failing,
                probe=lambda: True, health_timeout=0.1, drain_timeout=0.1).run()
        self.assertEqual(result, 2)
        self.assertFalse(self.runtime.timer)
        state = json.loads((self.app / '.deployment' / 'active.json').read_text())
        self.assertEqual(state['phase'], 'rollback_failed')

    def test_invalid_archive_or_image_leaves_running_service_and_timer_unchanged(self):
        (self.release / 'openscout-image.tar.gz').write_bytes(b'tampered')
        self.assertEqual(self.run_deployment(), 1)
        self.assertEqual(self.runtime.image, OLD)
        self.assertTrue(self.runtime.timer)
        self.assertFalse((self.app / 'backups').exists())

    def test_active_scan_times_out_without_stopping_old_service(self):
        self.runtime.active_scan = True
        self.assertEqual(self.run_deployment(), 1)
        self.assertTrue(self.runtime.running)
        self.assertEqual(self.runtime.image, OLD)
        self.assertTrue(self.runtime.timer)

    def test_originally_inactive_timer_stays_inactive(self):
        self.runtime.timer = False
        self.assertEqual(self.run_deployment(), 0)
        self.assertFalse(self.runtime.timer)

    def test_healthy_same_version_does_not_create_another_backup(self):
        self.assertEqual(self.run_deployment(), 0)
        backups = list((self.app / 'backups').iterdir())
        self.assertEqual(self.run_deployment(), 0)
        self.assertEqual(list((self.app / 'backups').iterdir()), backups)

    def test_failed_timer_restore_is_not_reported_as_a_success(self):
        self.runtime.fail_restore_timer = True
        self.assertEqual(self.run_deployment(), 2)
        self.assertEqual(self.runtime.image, OLD)
        self.assertFalse(self.runtime.timer)

    def test_unsafe_runtime_mapping_is_rejected_before_timer_pause(self):
        original = self.runtime.config
        def unsafe(image):
            c = original(image)
            if image.startswith('openscout:git-'):
                c['services']['openscout']['ports'][0]['host_ip'] = '0.0.0.0'
            return c
        self.runtime.config = unsafe
        self.assertEqual(self.run_deployment(), 1)
        self.assertTrue(self.runtime.timer)
        self.assertEqual((self.app / 'compose.yaml').read_text(), self.old_config)

    def test_backup_failure_restores_service_without_installing_new_config(self):
        copytree = shutil.copytree
        def refuse_data(source, destination, *args, **kwargs):
            if Path(source) == self.app / 'data':
                raise OSError('controlled backup storage failure')
            return copytree(source, destination, *args, **kwargs)
        with patch.object(deploy.shutil, 'copytree', side_effect=refuse_data):
            self.assertEqual(self.run_deployment(), 1)
        self.assertTrue(self.runtime.running)
        self.assertTrue(self.runtime.timer)
        self.assertEqual(self.runtime.image, OLD)
        self.assertEqual((self.app / 'compose.yaml').read_text(), self.old_config)

    def test_interrupted_phase_recovers_before_attempting_a_new_release(self):
        instance = self.make()
        instance.state_dir.mkdir()
        with contextlib.redirect_stdout(io.StringIO()):
            instance.prepare_backup(instance.inspect_container())
            instance.phase('switching', stopped=True, switching=True)
        self.runtime.running = False
        self.runtime.timer = False
        (self.app / 'compose.yaml').write_text('partially switched configuration')
        self.assertEqual(self.run_deployment(), 0)
        self.assertTrue(self.runtime.running)
        self.assertTrue(self.runtime.timer)
        self.assertEqual(self.runtime.image, NEW)
        self.assertEqual(len(list((self.app / 'backups').glob('deploy-*'))), 2)

    def test_schema_change_blocks_unsafe_application_rollback_without_restoring_database(self):
        original = self.runtime.__call__
        def migrate(args, timeout=60):
            result = original(args, timeout)
            if args[:2] == ['docker', 'compose'] and 'up' in args and self.runtime.image == NEW:
                db = sqlite3.connect(self.app / 'data' / 'openscout.db')
                try:
                    db.execute('CREATE TABLE incompatible_migration(value TEXT)')
                    db.commit()
                finally:
                    db.close()
            return result
        with contextlib.redirect_stdout(io.StringIO()):
            result = deploy.Deployer(self.app, self.release, COMMIT, runner=migrate,
                probe=lambda: True, health_timeout=0.1, drain_timeout=0.1).run()
        self.assertEqual(result, 2)
        self.assertFalse(self.runtime.timer)
        self.assertFalse(self.runtime.running)
        db = sqlite3.connect(self.app / 'data' / 'openscout.db')
        try:
            self.assertIsNotNone(db.execute("SELECT name FROM sqlite_master WHERE name='incompatible_migration'").fetchone())
        finally:
            db.close()

    def test_a_second_deployment_cannot_enter_while_lock_is_held(self):
        self.make().state_dir.mkdir()
        path = self.make().state_dir / 'lock'
        with deploy.deployment_lock(path):
            with self.assertRaises(deploy.DeployError):
                with deploy.deployment_lock(path):
                    self.fail('entered a second deployment lock')

    def test_rollback_does_not_replace_new_code_while_a_resumed_scan_is_still_active(self):
        write = deploy.atomic_write
        def fail_marker(path, *args, **kwargs):
            if Path(path).name == 'current.json':
                self.runtime.active_scan = True
                raise OSError('controlled failure after persistent timer resumed a scan')
            return write(path, *args, **kwargs)
        with patch.object(deploy, 'atomic_write', side_effect=fail_marker):
            self.assertEqual(self.run_deployment(), 2)
        self.assertEqual(self.runtime.image, NEW)
        self.assertTrue(self.runtime.running)
        self.assertFalse(self.runtime.timer)

    def test_closed_ssh_output_does_not_prevent_durable_deployment_or_recovery(self):
        with patch('builtins.print', side_effect=BrokenPipeError):
            self.assertEqual(self.make().run(), 0)
        self.assertEqual(self.runtime.image, NEW)
        self.assertTrue(self.runtime.timer)
        state = json.loads((self.app / '.deployment' / 'active.json').read_text())
        self.assertEqual(state['phase'], 'succeeded')


if __name__ == '__main__':
    unittest.main()
