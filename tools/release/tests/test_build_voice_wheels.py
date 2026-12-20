import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_voice_wheels
from harness_runtime import sha

sha_of = lambda data: hashlib.sha256(data).hexdigest()


def sdist(path, top):
    """A tar.gz holding top/setup.py."""
    with tarfile.open(path, 'w:gz') as tar:
        data = b'from setuptools import setup\nsetup()\n'
        info = tarfile.TarInfo(top + '/setup.py'); info.size = len(data)
        tar.addfile(info, io.BytesIO(data))


class BuildVoiceWheelsTests(unittest.TestCase):

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / 'checkout'; self.output = Path(temporary.name).resolve() / 'wheels'
        (self.output / '.sdist').mkdir(parents=True)
        self.sdist = self.output / '.sdist/pkg-1.0.tar.gz'; sdist(self.sdist, 'pkg-1.0')

    def lock(self, platform, pinned):
        path = self.root / 'app/packaging/voice-frontend-wheels.lock.json'; path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({'schema': 'endfield-built-wheels/v1', 'wheels': [
            {'name': 'pkg', 'version': '1.0', 'sdist': {'url': 'https://files.pythonhosted.org/x/pkg-1.0.tar.gz', 'sha256': sha(self.sdist)},
             'platforms': {platform: pinned}}]}), encoding='utf-8')

    def build(self, platform):
        calls = []

        def run(argv, **kwargs):
            calls.append((argv, kwargs))
            if 'wheel' in argv:
                folder = Path(argv[argv.index('--wheel-dir') + 1]); folder.mkdir(parents=True)
                (folder / 'pkg-1.0-py3-none-any.whl').write_bytes(b'built')
        with patch('build_voice_wheels.subprocess.run', side_effect=run), \
             patch('build_voice_wheels.toolchain', return_value={'python': '3.12.15'}), \
             patch('build_voice_wheels.urllib.request.urlopen', side_effect=AssertionError('the sdist is there')):
            return build_voice_wheels.build(self.output, python='/base/python', root=self.root, platform=platform), calls

    def test_a_build_that_differs_from_its_pin_is_refused_and_reported(self):
        self.lock('darwin-arm64', {'file': 'pkg-1.0-py3-none-any.whl', 'sha256': '0' * 64, 'toolchain': {}})
        with self.assertRaisesRegex(ValueError, 'voice_wheel_differs_from_pin: pkg-1.0-py3-none-any.whl\n.*' + sha_of(b'built')):
            self.build('darwin-arm64')

    def test_a_sdist_that_differs_from_its_pin_is_refused(self):
        self.lock('darwin-arm64', {'file': '', 'sha256': '', 'toolchain': {}})
        self.sdist.write_bytes(b'tampered')

        class Response(io.BytesIO):
            def __enter__(self): return self
            def __exit__(self, *_): return False
        with patch('build_voice_wheels.subprocess.run'), \
             patch('build_voice_wheels.urllib.request.urlopen', return_value=Response(b'still tampered')):
            with self.assertRaisesRegex(ValueError, 'voice_sdist_hash_mismatch: pkg-1.0.tar.gz'):
                build_voice_wheels.build(self.output, python='/base/python', root=self.root, platform='darwin-arm64')

if __name__ == '__main__': unittest.main()
