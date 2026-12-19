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
VERSIONS = json.dumps({'python': '3.12.15', 'setuptools': '84.2.1', 'cython': '3.3.2'})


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

    def test_builds_without_isolation_or_index_from_the_hash_checked_sdist_at_a_fixed_time(self):
        self.lock('darwin-arm64', {'file': 'pkg-1.0-py3-none-any.whl', 'sha256': sha_of(b'built'), 'toolchain': {}})
        built, calls = self.build('darwin-arm64')
        self.assertEqual([(wheel['file'], wheel['sha256']) for wheel in built], [('pkg-1.0-py3-none-any.whl', sha_of(b'built'))])
        self.assertEqual((self.output / 'pkg-1.0-py3-none-any.whl').read_bytes(), b'built')
        self.assertFalse((self.output / '.build').exists())
        venv, install, wheel = calls
        self.assertEqual(venv[0][:4], ['/base/python', '-I', '-m', 'venv'])
        self.assertIn('--require-hashes', install[0]); self.assertIn('--only-binary=:all:', install[0])
        self.assertEqual(install[0][-1], str(self.root / build_voice_wheels.BUILD_LOCK))
        argv, env = wheel[0], wheel[1]['env']
        for flag in ('--no-build-isolation', '--no-deps', '--no-index', '--no-cache-dir'): self.assertIn(flag, argv)
        self.assertEqual(argv[-1], str(self.output / '.build/src/pkg/pkg-1.0'))
        self.assertEqual(env['SOURCE_DATE_EPOCH'], '315532800')
        self.assertEqual(env['LDFLAGS'], '-Wl,-S')
        self.assertTrue(env['PATH'].startswith(str(self.output / '.build/venv/bin')))

    def test_windows_builds_with_brepro_in_its_own_venv_layout(self):
        self.lock('win32-x64', {'file': 'pkg-1.0-py3-none-any.whl', 'sha256': sha_of(b'built'), 'toolchain': {}})
        _, calls = self.build('win32-x64')
        argv, env = calls[2][0], calls[2][1]['env']
        self.assertEqual(argv[0], str(self.output / '.build/venv/Scripts/python.exe'))
        self.assertEqual((env['CL'], env['_LINK_']), ('/Brepro', '/Brepro'))
        self.assertNotEqual(env.get('LDFLAGS'), '-Wl,-S')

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

    def test_toolchain_names_cmake_and_its_c_compiler_where_cmake_ran(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            with patch('build_voice_wheels.subprocess.check_output', return_value=VERSIONS):
                self.assertEqual(build_voice_wheels.toolchain('/venv/python', source, 'win32-x64'),
                                 {'python': '3.12.15', 'setuptools': '84.2.1'})
            record = source / 'lib/open_jtalk/src/build/CMakeFiles/4.5.1/CMakeCCompiler.cmake'; record.parent.mkdir(parents=True)
            record.write_text('set(CMAKE_C_COMPILER "/usr/bin/cc")\nset(CMAKE_C_COMPILER_ID "AppleClang")\n'
                              'set(CMAKE_C_COMPILER_VERSION "21.0.0.21000401")\n', encoding='utf-8')
            with patch('build_voice_wheels.subprocess.check_output', side_effect=[VERSIONS, '27.2\n']):
                self.assertEqual(build_voice_wheels.toolchain('/venv/python', source, 'darwin-arm64'),
                                 {'python': '3.12.15', 'setuptools': '84.2.1', 'cython': '3.3.2', 'cmake': '4.5.1',
                                  'compiler': 'AppleClang 21.0.0.21000401', 'sdk': '27.2'})


if __name__ == '__main__': unittest.main()
