import base64
import hashlib
import importlib.util
import json
import os
import sys
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('upload_release', Path(__file__).resolve().parents[1] / 'scripts' / 'upload_release.py')
upload = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = upload
SPEC.loader.exec_module(upload)


class LocalTransport:
    """Replace network boundary only: real files, receiver, hashes and concurrency."""
    def __init__(self, root, failures=0):
        self.root = root
        self.failures = failures
        self.calls = []
        self.active = self.maximum = 0
        self.lock = threading.Lock()

    def rpc(self, request, *, deadline, cancel):
        return upload.receive(self.root, request)

    def put(self, local, remote_name, cancel, deadline, timeout):
        with self.lock:
            self.active += 1
            self.maximum = max(self.active, self.maximum)
            self.calls.append(remote_name)
        try:
            time.sleep(.01)
            if self.failures:
                with self.lock:
                    self.failures -= 1
                raise upload.TransferError('controlled network failure')
            target = self.root / remote_name
            target.write_bytes(local.read_bytes())
        finally:
            with self.lock:
                self.active -= 1


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.local = Path(self.temp.name) / 'release'
        self.remote = Path(self.temp.name) / 'stage'
        self.local.mkdir()
        self.payload = bytes(range(256)) * 100 + b'tail'
        fixtures = {'openscout-image.tar.gz': self.payload, 'deploy.py': b'# installer\n',
                    'compose.yaml': b'services: {}\n', 'release.json': b'{"schemaVersion":1}\n'}
        for name, value in fixtures.items():
            (self.local / name).write_bytes(value)
        (self.local / 'SHA256SUMS').write_text(''.join(hashlib.sha256(value).hexdigest() + '  ' + name + '\n' for name, value in fixtures.items()))
        self.transport = LocalTransport(self.remote)
        self.events = []

    def transfer(self, **kwargs):
        upload.transfer(self.local, self.transport, chunk_size=4096, workers=3,
                        report=self.events.append, retry_delay=0, **kwargs)

    def test_parallel_upload_assembles_original_bytes_and_limits_workers(self):
        self.transfer()
        self.assertEqual((self.remote / 'openscout-image.tar.gz').read_bytes(), self.payload)
        self.assertEqual((self.remote / 'deploy.py').read_bytes(), b'# installer\n')
        self.assertGreater(self.transport.maximum, 1)
        self.assertLessEqual(self.transport.maximum, 3)
        self.assertEqual(self.events[-1]['phase'], 'verified')

    def test_repeat_upload_skips_verified_archive_and_chunks(self):
        self.transfer()
        self.transport.calls.clear()
        self.transfer()
        self.assertEqual(self.transport.calls, [])

    def test_partial_failure_preserves_good_chunks_for_next_attempt(self):
        self.transport.failures = 100
        with self.assertRaises(upload.TransferError):
            self.transfer(attempts=2)
        self.assertFalse((self.remote / 'openscout-image.tar.gz').exists())
        self.assertFalse((self.remote / 'deploy.py').exists())
        self.transport.failures = 0
        self.transfer()
        archive = self.remote / 'openscout-image.tar.gz'
        archive.unlink()
        self.transport.calls.clear()
        self.transfer()
        self.assertEqual(self.transport.calls, [])
        self.assertEqual(archive.read_bytes(), self.payload)

    def test_corrupt_chunk_is_replaced_instead_of_trusted_on_resume(self):
        self.transfer()
        (self.remote / 'openscout-image.tar.gz').unlink()
        chunk = next((self.remote / 'chunks').glob('*.ok'))
        chunk.write_bytes(b'corrupt')
        self.transport.calls.clear()
        self.transfer()
        self.assertEqual(len(self.transport.calls), 1)
        self.assertEqual((self.remote / 'openscout-image.tar.gz').read_bytes(), self.payload)

    def test_transient_error_retries_but_permanent_error_is_bounded(self):
        self.transport.failures = 1
        self.transfer(attempts=3)
        self.assertEqual((self.remote / 'openscout-image.tar.gz').read_bytes(), self.payload)

    def test_local_corruption_is_rejected_before_creating_remote_stage(self):
        (self.local / 'deploy.py').write_bytes(b'changed')
        with self.assertRaises(upload.TransferError):
            self.transfer()
        self.assertFalse(self.remote.exists())

    def test_checksum_path_traversal_rejected(self):
        with (self.local / 'SHA256SUMS').open('a') as stream:
            stream.write('0' * 64 + '  ../outside\n')
        with self.assertRaises(upload.TransferError):
            self.transfer()
        self.assertFalse(self.remote.exists())

    def test_total_deadline_stops_transfer_before_publishing_archive(self):
        with self.assertRaises(upload.TransferError):
            self.transfer(total_timeout=.001)
        self.assertFalse((self.remote / 'openscout-image.tar.gz').exists())

    def test_invalid_settings_fail_before_network_calls(self):
        for kwargs in ({'workers': 0}, {'chunk_size': 0}, {'attempts': 0}, {'total_timeout': 0}):
            with self.subTest(kwargs=kwargs), self.assertRaises(upload.TransferError):
                upload.transfer(self.local, self.transport, **kwargs)
        self.assertFalse(self.remote.exists())

    def test_symlink_stage_is_rejected_without_writing_target(self):
        target = Path(self.temp.name) / 'outside'
        target.mkdir()
        try:
            self.remote.symlink_to(target, target_is_directory=True)
        except OSError:
            self.skipTest('symlink privilege unavailable')
        with self.assertRaises(upload.TransferError):
            self.transfer()
        self.assertEqual(list(target.iterdir()), [])

    def test_remote_directory_rejects_shell_syntax_and_arbitrary_paths(self):
        for value in ('/opt/openscout', '/tmp/openscout-release-a;touch /x', '/tmp/../opt', '/tmp/openscout-release-a/../b'):
            with self.subTest(value=value), self.assertRaises(upload.TransferError):
                upload.validate_remote_directory(value)

    def test_receiver_rejects_corrupt_chunk_before_final_archive_is_published(self):
        block = b'good'
        sha = hashlib.sha256(block).hexdigest()
        name = '000000-' + sha
        common = {'chunks': [{'name': name, 'sha': sha, 'size': 4}], 'sha': sha, 'size': 4}
        upload.receive(self.remote, dict(common, op='prepare'))
        (self.remote / 'chunks' / (name + '.part')).write_bytes(b'evil')
        with self.assertRaises(upload.TransferError):
            upload.receive(self.remote, dict(common, op='verify', name=name))
        self.assertFalse((self.remote / 'chunks' / (name + '.ok')).exists())
        self.assertFalse((self.remote / 'openscout-image.tar.gz').exists())

    def test_progress_reports_partial_bytes_before_chunk_finishes(self):
        original = self.transport.put
        def slow(local, remote_name, cancel, deadline, timeout):
            target = self.remote / remote_name
            content = local.read_bytes()
            target.write_bytes(content[:100])
            time.sleep(.1)
            original(local, remote_name, cancel, deadline, timeout)
        self.transport.put = slow
        self.transfer(progress_interval=.02)
        progress = [e for e in self.events if 'bytes_per_second' in e]
        self.assertTrue(any(0 < e['bytes'] < len(self.payload) for e in progress))
        self.assertTrue(any(e['eta_seconds'] is not None for e in progress))

    def test_remote_operations_cannot_exceed_the_total_deadline(self):
        original = self.transport.rpc
        deadlines = []
        def record(request, **kwargs):
            deadlines.append(kwargs['deadline'])
            return original(request, **kwargs)
        self.transport.rpc = record
        self.transfer()
        self.assertGreater(len(deadlines), 2)
        self.assertTrue(all(value <= deadlines[0] for value in deadlines))

    def test_block_verification_is_bounded_by_chunk_attempt_timeout(self):
        original = self.transport.rpc
        def hung_verify(request, **kwargs):
            if request['op'] == 'verify':
                while time.monotonic() < kwargs['deadline']:
                    time.sleep(.01)
                raise upload.TransferError('controlled slow chunk verification')
            return original(request, **kwargs)
        self.transport.rpc = hung_verify
        before = time.monotonic()
        with self.assertRaises(upload.TransferError):
            self.transfer(total_timeout=3, chunk_timeout=.1, attempts=1)
        self.assertLess(time.monotonic() - before, 1)
        self.assertFalse((self.remote / 'openscout-image.tar.gz').exists())

    def test_local_checksum_work_counts_toward_total_deadline(self):
        original = upload.digest
        def slow(path, *args, **kwargs):
            time.sleep(.2)
            return original(path, *args, **kwargs)
        with patch.object(upload, 'digest', side_effect=slow):
            with self.assertRaises(upload.TransferError):
                self.transfer(total_timeout=.1)
        self.assertFalse(self.remote.exists())

    @unittest.skipUnless(os.name == 'posix', 'process-group timeout is exercised in Linux CI')
    def test_hung_sftp_process_is_killed_at_chunk_timeout(self):
        fake_bin = Path(self.temp.name) / 'bin'
        fake_bin.mkdir()
        fake_scp = fake_bin / 'scp'
        fake_scp.write_text('#!/bin/sh\nsleep 60\n')
        fake_scp.chmod(0o700)
        transport = upload.SSHTransport('localhost', 'runner', 22, 'key', 'hosts', '/tmp/openscout-release-' + 'a' * 40 + '-1')
        before = time.monotonic()
        with patch.dict(os.environ, {'PATH': str(fake_bin) + os.pathsep + os.environ['PATH']}):
            with self.assertRaises(upload.TransferError):
                transport.put(self.local / 'deploy.py', 'chunks/000000-' + 'b' * 64 + '.part',
                              threading.Event(), time.monotonic() + 10, .1)
        self.assertLess(time.monotonic() - before, 3)

    @unittest.skipUnless(os.name == 'posix', 'process-group timeout is exercised in Linux CI')
    def test_hung_receiver_process_obeys_total_deadline(self):
        fake_bin = Path(self.temp.name) / 'bin'
        fake_bin.mkdir()
        fake_ssh = fake_bin / 'ssh'
        fake_ssh.write_text('#!/bin/sh\nsleep 60\n')
        fake_ssh.chmod(0o700)
        transport = upload.SSHTransport('localhost', 'runner', 22, 'key', 'hosts', '/tmp/openscout-release-' + 'a' * 40 + '-1')
        before = time.monotonic()
        with patch.dict(os.environ, {'PATH': str(fake_bin) + os.pathsep + os.environ['PATH']}):
            with self.assertRaises(upload.TransferError):
                transport.rpc({'op': 'prepare'}, deadline=time.monotonic() + .1, cancel=threading.Event())
        self.assertLess(time.monotonic() - before, 3)


if __name__ == '__main__':
    unittest.main()
