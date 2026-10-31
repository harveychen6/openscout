"""CI-only real OpenSSH/SFTP transfer on localhost. No production credentials."""
import getpass
import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid

spec = importlib.util.spec_from_file_location('upload_release', Path(__file__).resolve().parents[1] / 'scripts' / 'upload_release.py')
upload = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = upload
spec.loader.exec_module(upload)


def run():
    if os.name != 'posix':
        raise RuntimeError('integration requires Linux and local sshd')
    with tempfile.TemporaryDirectory(prefix='openscout-upload-integration-') as directory:
        root = Path(directory)
        user_key, host_key = root / 'user', root / 'host'
        for key in (user_key, host_key):
            subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)], check=True)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        (root / 'authorized_keys').write_text((root / 'user.pub').read_text())
        (root / 'known_hosts').write_text('[127.0.0.1]:{} {}'.format(port, (root / 'host.pub').read_text()))
        config = root / 'sshd_config'
        config.write_text('\n'.join([
            'Port ' + str(port), 'ListenAddress 127.0.0.1', 'HostKey ' + str(host_key),
            'PidFile ' + str(root / 'sshd.pid'), 'AuthorizedKeysFile ' + str(root / 'authorized_keys'),
            'StrictModes no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
            # Hosted runners lock password login; PAM preserves public-key account access.
            'UsePAM yes', 'AllowUsers ' + getpass.getuser(), 'Subsystem sftp internal-sftp',
        ]) + '\n')
        subprocess.run(['sudo', '-n', 'mkdir', '-p', '/run/sshd'], check=True)
        log = (root / 'sshd.log').open('w')
        daemon = subprocess.Popen(['sudo', '-n', '/usr/sbin/sshd', '-D', '-e', '-f', str(config)], stdout=log, stderr=log)
        stage = Path('/tmp/openscout-release-' + uuid.uuid4().hex + '12345678-' + str(os.getpid()))
        try:
            for attempt in range(100):
                if daemon.poll() is not None:
                    raise RuntimeError('local sshd exited: ' + (root / 'sshd.log').read_text())
                try:
                    with socket.create_connection(('127.0.0.1', port), timeout=.1):
                        break
                except OSError:
                    time.sleep(.05)
            release = root / 'release'
            release.mkdir()
            payload = os.urandom(2 * 1024 * 1024 + 71)
            files = {'openscout-image.tar.gz': payload, 'deploy.py': b'# never executed by transfer\n',
                     'compose.yaml': b'services: {}\n', 'release.json': b'{}\n'}
            for name, value in files.items():
                (release / name).write_bytes(value)
            (release / 'SHA256SUMS').write_text(''.join(hashlib.sha256(value).hexdigest() + '  ' + name + '\n' for name, value in files.items()))
            transport = upload.SSHTransport('127.0.0.1', getpass.getuser(), port, user_key, root / 'known_hosts', str(stage))
            events = []
            upload.transfer(release, transport, chunk_size=128 * 1024, report=events.append, progress_interval=.1)
            assert (stage / 'openscout-image.tar.gz').read_bytes() == payload
            assert events[-1]['phase'] == 'verified'
            assert any('bytes_per_second' in event for event in events)
            # Resume complete chunks after an interrupted/missing final assembly.
            (stage / 'openscout-image.tar.gz').unlink()
            events.clear()
            upload.transfer(release, transport, chunk_size=128 * 1024, report=events.append)
            assert events[0]['resumed_bytes'] == len(payload)
            assert (stage / 'openscout-image.tar.gz').read_bytes() == payload
            # Reject a wrong trusted host key rather than bypass verification.
            (root / 'wrong_hosts').write_text('[127.0.0.1]:{} {}'.format(port, (root / 'user.pub').read_text()))
            wrong = upload.SSHTransport('127.0.0.1', getpass.getuser(), port, user_key, root / 'wrong_hosts', str(stage))
            try:
                upload.transfer(release, wrong, chunk_size=128 * 1024, attempts=1)
            except upload.TransferError:
                pass
            else:
                raise AssertionError('host identity mismatch was accepted')
            print('Real SSH/SFTP upload, progress, checksum, resume and host verification: PASS')
        except Exception:
            print('Temporary localhost sshd diagnostics:')
            print((root / 'sshd.log').read_text()[-4000:])
            raise
        finally:
            if daemon.poll() is None:
                pid_file = root / 'sshd.pid'
                if pid_file.exists():
                    subprocess.run(['sudo', '-n', 'kill', '--', str(int(pid_file.read_text().strip()))], check=False)
                else:
                    daemon.terminate()
                daemon.wait(timeout=10)
            log.close()
            if stage.parent == Path('/tmp') and stage.name.startswith('openscout-release-') and not stage.is_symlink():
                shutil.rmtree(stage, ignore_errors=True)


if __name__ == '__main__':
    run()
