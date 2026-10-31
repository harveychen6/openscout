"""Real Docker 29/containerd identity validation in isolated CI Docker-in-Docker."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

spec = importlib.util.spec_from_file_location('identity_deploy', Path(__file__).parents[1] / 'scripts' / 'deploy.py')
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def run():
    release = Path(sys.argv[1]).resolve()
    metadata = json.loads((release / 'release.json').read_text())
    name = 'openscout-identity-' + uuid.uuid4().hex[:12]
    def call(args, check=True):
        result = subprocess.run(args, text=True, capture_output=True, timeout=180)
        if check and result.returncode:
            raise RuntimeError('isolated Docker command failed: ' + result.stderr[-2000:])
        return result
    def inner(*args, check=True):
        return call(['docker', 'exec', name, 'docker', *args], check=check)
    try:
        call(['docker', 'run', '--privileged', '--network', 'none', '-d', '--name', name,
              '-e', 'DOCKER_TLS_CERTDIR=', '--mount', 'type=bind,src=' + str(release) + ',dst=/release,readonly',
              'docker:29.9.2-dind', '--tls=false', '--feature=containerd-snapshotter=true'])
        for attempt in range(60):
            if inner('info', check=False).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError('isolated Docker 29 did not start: ' + call(['docker', 'logs', name], check=False).stdout[-2000:])
        inner('load', '--input', '/release/openscout-image.tar.gz')
        store = json.loads(inner('info', '--format', '{{json .DriverStatus}}').stdout)
        assert ['driver-type', 'io.containerd.snapshotter.v1'] in store, store
        image = json.loads(inner('image', 'inspect', metadata['imageRef']).stdout)[0]
        identity = deploy.validate_image_identity(release / 'openscout-image.tar.gz', metadata['imageId'], image)
        assert image['Id'] != identity['configId'], 'fixture must reproduce config/manifest inspect mismatch'
        deploy.validate_image_identity(release / 'openscout-image.tar.gz', identity['configId'], image)
        container = inner('create', '--network', 'none', metadata['imageRef']).stdout.strip()
        running = json.loads(inner('inspect', container).stdout)[0]
        assert running['Image'] in identity['imageIds'], 'container identity must match verified archive'
        version = inner('version', '--format', '{{.Server.Version}}').stdout.strip()
        assert version.startswith('29.'), version
        print(json.dumps({'test': 'Docker 29 containerd image identity', 'version': version,
                          'recordedId': metadata['imageId'], 'loadedId': image['Id'],
                          'containerImage': running['Image'], 'configId': identity['configId'], 'result': 'PASS'}))
    finally:
        call(['docker', 'rm', '-f', '-v', name], check=False)


if __name__ == '__main__':
    run()
