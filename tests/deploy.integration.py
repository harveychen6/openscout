"""Disposable Linux Docker/Compose deployment integration. Never mounts production data."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
BASE = os.environ.get('OPENSCOUT_TEST_IMAGE', 'openscout:ci')
PROJECT = 'openscout-deploy-test-' + uuid.uuid4().hex[:12]


def run(args, **kwargs):
    result = subprocess.run(args, text=True, capture_output=True, timeout=180, **kwargs)
    if result.returncode:
        raise AssertionError('controlled integration command failed: ' + ' '.join(args[:3]) + '\n' + result.stdout + result.stderr)
    return result.stdout.strip()


def main():
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('integration must run as root on a disposable Linux CI runner')
    with tempfile.TemporaryDirectory(prefix='openscout-deploy-integration-') as directory:
        root = Path(directory)
        app, fakebin, images = root / 'app', root / 'bin', root / 'images'
        for p in (app, fakebin, images):
            p.mkdir()
        data = app / 'data'
        data.mkdir(mode=0o700)
        db = sqlite3.connect(data / 'openscout.db')
        try:
            db.executescript((ROOT / 'tests/fixtures/legacy.sql').read_text())
            db.commit()
            expected_rows = db.execute('SELECT * FROM snapshots ORDER BY full_name,day').fetchall()
        finally:
            db.close()
        os.chown(data, 1000, 1000)
        os.chown(data / 'openscout.db', 1000, 1000)
        salt = bytes.fromhex('a' * 32)
        password_hash = 'scrypt:' + salt.hex() + ':' + hashlib.scrypt(b'integration-only-password', salt=salt, n=16384, r=8, p=1, dklen=64).hex()
        (app / '.env').write_text('DASHBOARD_PASSWORD_HASH=' + password_hash + '\n')
        os.chmod(app / '.env', 0o600)
        template = (ROOT / 'compose.yaml').read_text().replace('interval: 30s', 'interval: 1s').replace('start_period: 15s', 'start_period: 1s')
        assert template.count('    build: .') == 1
        (app / 'compose.yaml').write_text(template.replace('    build: .', '    image: ' + BASE))
        timer_state = root / 'timer-state'
        timer_state.write_text('active')
        systemctl = fakebin / 'systemctl'
        systemctl.write_text('''#!/usr/bin/env python3
import os, sys
from pathlib import Path
p=Path(os.environ['OPENSCOUT_TIMER_STATE'])
a=sys.argv[1:]
if a[0]=='show':
    print('loaded' if '--property=LoadState' in a else 'inactive' if a[-1].endswith('.service') else p.read_text())
elif a[0]=='start': p.write_text('active')
elif a[0]=='stop': p.write_text('inactive')
else: raise SystemExit(1)
''')
        systemctl.chmod(0o755)
        env = {**os.environ, 'PATH': str(fakebin) + ':' + os.environ['PATH'], 'OPENSCOUT_TIMER_STATE': str(timer_state)}
        image_refs = []

        def compose(*args):
            return run(['docker', 'compose', '--project-directory', str(app), '-p', PROJECT, '-f', str(app / 'compose.yaml'), *args])

        def healthy():
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                ids = compose('ps', '-q', 'openscout').split()
                if ids:
                    state = json.loads(run(['docker', 'inspect', ids[0]]))[0]
                    if state['State'].get('Health', {}).get('Status') == 'healthy':
                        return state['Image']
                time.sleep(0.5)
            raise AssertionError('fixture application did not become healthy')

        def package(character, bad=False):
            commit = character * 40
            ref = 'openscout:git-' + commit
            image_refs.append(ref)
            dockerfile = images / ('Dockerfile-' + character)
            dockerfile.write_text('FROM ' + BASE + '\nLABEL openscout.deploy.fixture="' + character + '"\n' + ('CMD ["node","-e","process.exit(7)"]\n' if bad else ''))
            run(['docker', 'build', '--pull=false', '-q', '-t', ref, '-f', str(dockerfile), str(images)])
            identity = json.loads(run(['docker', 'image', 'inspect', ref]))[0]['Id']
            release = root / ('release-' + character)
            release.mkdir()
            archive = release / 'openscout-image.tar.gz'
            with gzip.open(archive, 'wb', compresslevel=1) as target:
                process = subprocess.Popen(['docker', 'save', ref], stdout=subprocess.PIPE)
                try:
                    shutil.copyfileobj(process.stdout, target)
                finally:
                    process.stdout.close()
                assert process.wait(timeout=90) == 0
            (release / 'compose.yaml').write_text(template.replace('    build: .', '    image: ' + ref))
            shutil.copy2(ROOT / 'scripts/deploy.py', release / 'deploy.py')
            (release / 'release.json').write_text(json.dumps({'schemaVersion': 1, 'testedCommit': commit,
                'sourceHeadCommit': commit, 'imageRef': ref, 'imageId': identity, 'platform': 'linux/amd64',
                'archive': 'openscout-image.tar.gz', 'compose': 'compose.yaml'}))
            (release / 'SHA256SUMS').write_text(''.join(hashlib.sha256((release / n).read_bytes()).hexdigest() + '  ' + n + '\n'
                for n in ['openscout-image.tar.gz', 'compose.yaml', 'release.json', 'deploy.py']))
            return release, commit, identity

        def deploy_command(release, commit):
            return [sys.executable, str(release / 'deploy.py'), '--release-dir', str(release), '--expected-commit', commit,
                '--app-dir', str(app), '--project', PROJECT, '--timer', 'openscout-test.timer', '--health-timeout', '30', '--drain-timeout', '10']

        try:
            compose('up', '-d', '--no-build', '--pull', 'never', 'openscout')
            healthy()
            good, commit, good_id = package('1')
            output = run(deploy_command(good, commit), env=env)
            assert 'deployment_succeeded' in output
            assert healthy() == good_id
            assert timer_state.read_text() == 'active'
            backup_count = len(list((app / 'backups').glob('deploy-*')))
            assert 'already_current' in run(deploy_command(good, commit), env=env)
            assert len(list((app / 'backups').glob('deploy-*'))) == backup_count

            bad, bad_commit, _ = package('2', bad=True)
            failure = subprocess.run(deploy_command(bad, bad_commit), env=env, text=True, capture_output=True, timeout=120)
            assert failure.returncode == 1, failure.stdout + failure.stderr
            assert 'rolled_back' in failure.stdout
            assert healthy() == good_id
            assert timer_state.read_text() == 'active'

            interrupted, interrupted_commit, _ = package('3')
            process = subprocess.Popen(deploy_command(interrupted, interrupted_commit), env=env, text=True,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=1)
            try:
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    line = process.stdout.readline()
                    if not line:
                        raise AssertionError('deployment exited before interruption barrier')
                    if json.loads(line).get('event') == 'healthcheck':
                        process.kill()  # Real SIGKILL: next invocation must recover the journal.
                        break
                else:
                    raise AssertionError('interruption barrier timed out')
                process.wait(timeout=10)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)
                process.stdout.close()
                process.stderr.close()
            assert timer_state.read_text() == 'inactive'
            recovered = subprocess.run(deploy_command(bad, bad_commit), env=env, text=True, capture_output=True, timeout=120)
            assert recovered.returncode == 1, recovered.stdout + recovered.stderr
            assert recovered.stdout.count('rolled_back') >= 2
            assert healthy() == good_id
            assert timer_state.read_text() == 'active'
            with contextlib.closing(sqlite3.connect(data / 'openscout.db')) as check:
                assert check.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
                assert check.execute('SELECT * FROM snapshots ORDER BY full_name,day').fetchall() == expected_rows
            print(json.dumps({'result': 'passed', 'checks': ['healthy_deploy', 'same_version_noop',
                'unhealthy_release_rollback', 'sigkill_journal_recovery', 'timer_restoration', 'sqlite_rows_preserved']}))
        finally:
            ids = run(['docker', 'ps', '-aq', '--filter', 'label=com.docker.compose.project=' + PROJECT]).split()
            if ids:
                run(['docker', 'rm', '-f', *ids])
            for ref in image_refs:
                subprocess.run(['docker', 'image', 'rm', ref], capture_output=True)


if __name__ == '__main__':
    import contextlib
    main()
