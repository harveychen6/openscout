import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('identity_deploy', Path(__file__).parents[1] / 'scripts' / 'deploy.py')
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.archive = Path(self.temp.name) / 'image.tar.gz'
        self.config = json.dumps({'architecture': 'amd64', 'os': 'linux', 'config': {'Cmd': ['node']}}).encode()
        self.config_id = 'sha256:' + hashlib.sha256(self.config).hexdigest()
        self.manifest = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json',
            'config': {'digest': self.config_id, 'size': len(self.config)}, 'layers': []}).encode()
        self.manifest_id = 'sha256:' + hashlib.sha256(self.manifest).hexdigest()
        self.index = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.index.v1+json',
            'manifests': [{'digest': self.manifest_id}]}).encode()
        self.index_id = 'sha256:' + hashlib.sha256(self.index).hexdigest()
        self.write_archive()

    def write_archive(self, corrupt_manifest=False, extra_image=False):
        def add(tar, name, data):
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
        config_name = 'blobs/sha256/' + self.config_id[7:]
        image = {'Config': config_name, 'RepoTags': ['openscout:test'], 'Layers': []}
        with tarfile.open(self.archive, 'w:gz') as tar:
            add(tar, config_name, self.config)
            add(tar, 'blobs/sha256/' + self.manifest_id[7:], self.manifest + (b' ' if corrupt_manifest else b''))
            add(tar, 'blobs/sha256/' + self.index_id[7:], self.index)
            add(tar, 'manifest.json', json.dumps([image, image] if extra_image else [image]).encode())

    def test_config_manifest_and_index_are_recognized_only_when_linked_to_same_config(self):
        for source in (self.config_id, self.manifest_id, self.index_id):
            for loaded in (self.config_id, self.manifest_id, self.index_id):
                with self.subTest(source=source, loaded=loaded):
                    identity = deploy.validate_image_identity(self.archive, source,
                        {'Id': loaded, 'Os': 'linux', 'Architecture': 'amd64'})
                    self.assertEqual(identity['configId'], self.config_id)
                    self.assertIn(loaded, identity['imageIds'])

    def test_unrelated_loaded_digest_or_release_digest_is_rejected(self):
        foreign = 'sha256:' + '0' * 64
        for source, loaded in ((foreign, self.config_id), (self.config_id, foreign)):
            with self.assertRaises(deploy.DeployError):
                deploy.validate_image_identity(self.archive, source, {'Id': loaded, 'Os': 'linux', 'Architecture': 'amd64'})

    def test_corrupted_manifest_cannot_authorize_a_matching_name(self):
        self.write_archive(corrupt_manifest=True)
        with self.assertRaises(deploy.DeployError):
            deploy.validate_image_identity(self.archive, self.config_id,
                {'Id': self.manifest_id, 'Os': 'linux', 'Architecture': 'amd64'})

    def test_wrong_platform_or_ambiguous_archive_is_rejected(self):
        with self.assertRaises(deploy.DeployError):
            deploy.validate_image_identity(self.archive, self.config_id,
                {'Id': self.config_id, 'Os': 'linux', 'Architecture': 'arm64'})
        self.write_archive(extra_image=True)
        with self.assertRaises(deploy.DeployError):
            deploy.validate_image_identity(self.archive, self.config_id,
                {'Id': self.config_id, 'Os': 'linux', 'Architecture': 'amd64'})

    def test_mixed_index_cannot_authorize_a_foreign_image_selection(self):
        for foreign in ('sha256:' + '0' * 64, self.config_id):
            self.index = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.index.v1+json',
                'manifests': [{'digest': self.manifest_id}, {'digest': foreign}]}).encode()
            self.index_id = 'sha256:' + hashlib.sha256(self.index).hexdigest()
            self.write_archive()
            with self.subTest(foreign=foreign), self.assertRaises(deploy.DeployError):
                deploy.validate_image_identity(self.archive, self.config_id,
                    {'Id': self.index_id, 'Os': 'linux', 'Architecture': 'amd64'})


if __name__ == '__main__':
    unittest.main()
