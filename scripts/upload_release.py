#!/usr/bin/env python3
"""Bounded, resumable release upload. Does not install or touch application data."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
import hashlib
import inspect
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import tempfile
import threading
import time

FILES = ('openscout-image.tar.gz', 'deploy.py', 'compose.yaml', 'release.json')


class TransferError(Exception):
    pass


def digest(path, deadline=None):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            if deadline is not None and time.monotonic() >= deadline:
                raise TransferError('total upload deadline exceeded during checksum')
            value.update(block)
    return value.hexdigest()


def safe_child(root, name):
    if not re.fullmatch(r'[a-zA-Z0-9_.-]+', name) or name in ('.', '..'):
        raise TransferError('unsafe transfer filename')
    path = root / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise TransferError('transfer file is not a regular file')
    return path


def validate_remote_directory(value):
    if not re.fullmatch(r'/tmp/openscout-release-[a-f0-9]{40}-[0-9]+', value):
        raise TransferError('remote stage must bind a full commit and artifact ID')


def receive(root, request):
    """Receiver runs as the SSH user, never sudo; stdout is structured status only."""
    if root.is_symlink() or (root.exists() and not root.is_dir()):
        raise TransferError('unsafe staging directory')
    root.mkdir(mode=0o700, exist_ok=True)
    if os.name == 'posix' and root.stat().st_uid != os.getuid():
        raise TransferError('stage belongs to another user')
    root.chmod(0o700)
    chunks_dir = root / 'chunks'
    if chunks_dir.is_symlink() or (chunks_dir.exists() and not chunks_dir.is_dir()):
        raise TransferError('unsafe chunk directory')
    chunks_dir.mkdir(mode=0o700, exist_ok=True)
    chunks = request['chunks']
    if not chunks or len(chunks) > 10000:
        raise TransferError('invalid chunk count')
    for c in chunks:
        if (not re.fullmatch(r'[0-9]{6}-[a-f0-9]{64}', c['name'])
                or not re.fullmatch(r'[a-f0-9]{64}', c['sha']) or c['size'] <= 0
                or not c['name'].endswith(c['sha'])):
            raise TransferError('invalid chunk metadata')
    if (not re.fullmatch(r'[a-f0-9]{64}', request['sha'])
            or request['size'] != sum(c['size'] for c in chunks)):
        raise TransferError('invalid archive metadata')
    archive = safe_child(root, 'openscout-image.tar.gz')
    op = request['op']
    if op == 'status':
        transferred = 0
        for c in chunks:
            complete = safe_child(chunks_dir, c['name'] + '.ok')
            partial = safe_child(chunks_dir, c['name'] + '.part')
            current = complete if complete.exists() else partial
            if current.exists():
                transferred += min(current.stat().st_size, c['size'])
        return {'bytes': transferred}
    if op == 'prepare':
        verified = []
        for c in chunks:
            complete = safe_child(chunks_dir, c['name'] + '.ok')
            safe_child(chunks_dir, c['name'] + '.part')
            if complete.exists() and complete.stat().st_size == c['size'] and digest(complete) == c['sha']:
                verified.append(c['name'])
        ready = archive.exists() and archive.stat().st_size == request['size'] and digest(archive) == request['sha']
        return {'verified': verified, 'archive': ready}
    if op == 'verify':
        c = next(c for c in chunks if c['name'] == request['name'])
        partial = safe_child(chunks_dir, c['name'] + '.part')
        if not partial.exists() or partial.stat().st_size != c['size'] or digest(partial) != c['sha']:
            raise TransferError('uploaded chunk failed checksum')
        os.replace(partial, safe_child(chunks_dir, c['name'] + '.ok'))
        return {'verified': c['name']}
    if op != 'finish':
        raise TransferError('unknown receiver operation')
    # Validate all small files before publishing any new release configuration.
    metadata = request['metadata']
    if set(metadata) != set(FILES) - {'openscout-image.tar.gz'} | {'SHA256SUMS'}:
        raise TransferError('unexpected release files')
    decoded = {n: base64.b64decode(v, validate=True) for n, v in metadata.items()}
    expected = request['hashes']
    if set(expected) != set(FILES) or expected['openscout-image.tar.gz'] != request['sha']:
        raise TransferError('unexpected release checksums')
    for name in FILES[1:]:
        if hashlib.sha256(decoded[name]).hexdigest() != expected[name]:
            raise TransferError('small release file failed checksum')
    if not (archive.exists() and archive.stat().st_size == request['size'] and digest(archive) == request['sha']):
        assembling = safe_child(root, 'archive.assembling')
        value = hashlib.sha256()
        with assembling.open('wb') as target:
            for c in chunks:
                source = safe_child(chunks_dir, c['name'] + '.ok')
                if not source.exists() or source.stat().st_size != c['size'] or digest(source) != c['sha']:
                    raise TransferError('missing or corrupt verified chunk')
                with source.open('rb') as stream:
                    for block in iter(lambda: stream.read(1024 * 1024), b''):
                        target.write(block)
                        value.update(block)
            target.flush()
            os.fsync(target.fileno())
        if value.hexdigest() != request['sha']:
            raise TransferError('assembled archive failed checksum')
        os.replace(assembling, archive)
    for name, content in decoded.items():
        destination = safe_child(root, name)
        temporary = safe_child(root, name + '.uploading')
        with temporary.open('wb') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, destination)
    return {'verified': True}


def remote_source():
    definitions = '\n\n'.join(inspect.getsource(f) for f in (TransferError, digest, safe_child, validate_remote_directory, receive))
    return ('import base64, hashlib, json, os, re, signal, sys, time\nfrom pathlib import Path\n'
            + 'FILES = ' + repr(FILES) + '\n' + definitions
            + '\ndef expired(signum, frame):\n    raise TransferError("remote operation deadline exceeded")\n'
            + 'r=json.load(sys.stdin); signal.signal(signal.SIGALRM, expired); '
            + 'signal.setitimer(signal.ITIMER_REAL, max(0.001, float(r["timeout"]))); '
            + 'validate_remote_directory(r["directory"]); '
            + 'print(json.dumps(receive(Path(r["directory"]),r)))\n')


class SSHTransport:
    def __init__(self, host, user, port, identity, known_hosts, directory):
        validate_remote_directory(directory)
        if (not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]*', host)
                or not re.fullmatch(r'[a-z_][a-z0-9_-]*[$]?', user) or not 1 <= port <= 65535):
            raise TransferError('invalid SSH destination')
        self.directory, self.target, self.port = directory, user + '@' + host, port
        self.options = ['-i', str(identity), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
                        '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + str(known_hosts),
                        '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=15',
                        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4']

    def rpc(self, request, *, deadline, cancel):
        if cancel.is_set() or time.monotonic() >= deadline:
            raise TransferError('total upload deadline exceeded')
        request = dict(request, directory=self.directory, timeout=deadline - time.monotonic())
        process = subprocess.Popen(['ssh', *self.options, '-p', str(self.port), self.target,
                                    'python3 -c ' + shlex.quote(remote_source())],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   start_new_session=(os.name == 'posix'))
        payload = json.dumps(request).encode('utf-8')
        try:
            while True:
                if cancel.is_set() or time.monotonic() >= deadline:
                    raise TransferError('remote operation cancelled or total deadline exceeded')
                try:
                    stdout, stderr = process.communicate(payload, timeout=min(.2, deadline - time.monotonic()))
                    break
                except subprocess.TimeoutExpired:
                    payload = None
        finally:
            stop_process(process)
        if process.returncode:
            # This boundary contains receiver code and public SSH diagnostics, never secret values.
            raise TransferError('receiver failed (exit {}): {}'.format(process.returncode, stderr.decode('utf-8', 'replace').strip()[-1200:]))
        return json.loads(stdout)

    def put(self, local, remote_name, cancel, deadline, timeout):
        if not re.fullmatch(r'chunks/[0-9]{6}-[a-f0-9]{64}\.part', remote_name):
            raise TransferError('invalid chunk destination')
        with tempfile.TemporaryFile() as errors:
            process = subprocess.Popen(['scp', '-q', '-B', *self.options, '-P', str(self.port),
                                        str(local), self.target + ':' + self.directory + '/' + remote_name],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=errors,
                                       start_new_session=(os.name == 'posix'))
            end = min(deadline, time.monotonic() + timeout)
            try:
                while process.poll() is None:
                    if cancel.wait(.2) or time.monotonic() >= end:
                        raise TransferError('chunk cancelled or timed out')
                if process.returncode:
                    raise TransferError('SFTP chunk upload failed')
            finally:
                stop_process(process)


def stop_process(process):
    if process.poll() is None:
        if os.name == 'posix':
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            process.kill()
        process.wait()


def release_hashes(directory, deadline):
    sums = safe_child(directory, 'SHA256SUMS').read_text(encoding='utf-8')
    hashes = {}
    for line in sums.splitlines():
        match = re.fullmatch(r'([a-f0-9]{64})  ([a-zA-Z0-9_.-]+)', line)
        if not match or match[2] in hashes:
            raise TransferError('invalid release checksum list')
        hashes[match[2]] = match[1]
    if set(hashes) != set(FILES):
        raise TransferError('release checksum list must contain exactly four expected files')
    for name, expected in hashes.items():
        path = safe_child(directory, name)
        if not path.is_file() or digest(path, deadline) != expected:
            raise TransferError('local release checksum failed: ' + name)
    return hashes


def transfer(directory, transport, *, chunk_size=4 * 1024 * 1024, workers=4, attempts=3,
             total_timeout=3600, chunk_timeout=600, progress_interval=15, retry_delay=2,
             report=lambda event: print(json.dumps(event), flush=True)):
    if (not 1 <= workers <= 8 or chunk_size <= 0 or attempts < 1 or total_timeout <= 0
            or chunk_timeout <= 0 or progress_interval <= 0 or retry_delay < 0):
        raise TransferError('invalid transfer settings')
    start = time.monotonic()
    deadline = start + total_timeout
    cancel = threading.Event()
    hashes = release_hashes(directory, deadline)

    def rpc(request, operation_deadline=None):
        limit = deadline if operation_deadline is None else min(deadline, operation_deadline)
        return transport.rpc(request, deadline=limit, cancel=cancel)
    with tempfile.TemporaryDirectory(prefix='openscout-upload-') as temporary:
        chunks = []
        with (directory / 'openscout-image.tar.gz').open('rb') as source:
            for i, block in enumerate(iter(lambda: source.read(chunk_size), b'')):
                if time.monotonic() >= deadline:
                    raise TransferError('total upload deadline exceeded during splitting')
                sha = hashlib.sha256(block).hexdigest()
                name = '{:06d}-{}'.format(i, sha)
                (Path(temporary) / name).write_bytes(block)
                chunks.append({'name': name, 'sha': sha, 'size': len(block)})
        common = {'chunks': chunks, 'sha': hashes['openscout-image.tar.gz'], 'size': sum(c['size'] for c in chunks)}
        if time.monotonic() >= deadline:
            raise TransferError('total upload deadline exceeded')
        prepared = rpc(dict(common, op='prepare'))
        completed = set(prepared['verified'])
        resumed = common['size'] if prepared['archive'] else sum(c['size'] for c in chunks if c['name'] in completed)
        report({'phase': 'uploading', 'bytes': resumed, 'total': common['size'], 'resumed_bytes': resumed, 'workers': workers})

        def send(c):
            for attempt in range(attempts):
                if cancel.is_set() or time.monotonic() >= deadline:
                    raise TransferError('total upload deadline exceeded')
                try:
                    attempt_deadline = min(deadline, time.monotonic() + chunk_timeout)
                    transport.put(Path(temporary) / c['name'], 'chunks/' + c['name'] + '.part', cancel, attempt_deadline, chunk_timeout)
                    rpc(dict(common, op='verify', name=c['name']), attempt_deadline)
                    return c['name']
                except (TransferError, subprocess.SubprocessError, OSError):
                    if attempt + 1 == attempts or cancel.wait(min(retry_delay * 2 ** attempt, max(0, deadline - time.monotonic()))):
                        raise TransferError('chunk failed after bounded retries') from None
                    report({'phase': 'retry', 'chunk': c['name'].split('-')[0], 'attempt': attempt + 2})

        pool = ThreadPoolExecutor(max_workers=workers)
        pending = set()
        last_progress = start
        last_bytes = resumed
        try:
            if not prepared['archive']:
                pending = {pool.submit(send, c) for c in chunks if c['name'] not in completed}
            while pending:
                if time.monotonic() >= deadline:
                    raise TransferError('total upload deadline exceeded; verified chunks retained')
                done, pending = wait(pending, timeout=min(.5, progress_interval), return_when=FIRST_COMPLETED)
                for future in done:
                    completed.add(future.result())
                now = time.monotonic()
                if now - last_progress >= progress_interval:
                    try:
                        current = rpc(dict(common, op='status'), time.monotonic() + 5)['bytes']
                        rate = max(0, current - last_bytes) / max(.001, now - last_progress)
                        eta = round((common['size'] - current) / rate) if rate > 0 else None
                        report({'phase': 'uploading', 'bytes': current, 'total': common['size'],
                                'bytes_per_second': round(rate), 'eta_seconds': eta})
                        last_bytes = current
                    except (TransferError, subprocess.SubprocessError, OSError):
                        report({'phase': 'progress_unavailable', 'verified_chunks': len(completed)})
                    last_progress = time.monotonic()
            if time.monotonic() >= deadline:
                raise TransferError('total upload deadline exceeded')
            metadata = {n: base64.b64encode((directory / n).read_bytes()).decode('ascii') for n in (*FILES[1:], 'SHA256SUMS')}
            rpc(dict(common, op='finish', metadata=metadata, hashes=hashes))
            report({'phase': 'verified', 'bytes': common['size'], 'total': common['size']})
        finally:
            cancel.set()
            for future in pending:
                future.cancel()
            pool.shutdown(wait=True)


def main():
    def interrupted(signum, frame):
        raise TransferError('upload interrupted; verified chunks retained')
    signal.signal(signal.SIGTERM, interrupted)
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('host', 'user', 'identity', 'known-hosts', 'remote-dir', 'release-dir'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--port', type=int, default=22)
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--total-timeout', type=float, default=3600)
    args = parser.parse_args()
    transport = SSHTransport(args.host, args.user, args.port, args.identity, args.known_hosts, args.remote_dir)
    try:
        transfer(Path(args.release_dir), transport, workers=args.workers, total_timeout=args.total_timeout)
    except (TransferError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print('Release upload failed: ' + str(error), flush=True)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
