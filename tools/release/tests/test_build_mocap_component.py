"""build_mocap_component.py on synthetic inputs: its downloads, pip and the model trial are stood in for."""
import io
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_mocap_component as build

# What stage_python touches of a python-build-standalone install_only archive, with a compiled module of the standard library.
PYTHON_FILES = {
    'python/bin/python3.12': 'binary', 'python/bin/pip3': 'pass',
    'python/lib/python3.12/os.py': 'pass', 'python/lib/python3.12/__pycache__/os.cpython-312.pyc': 'x' * 5000,
    'python/lib/python3.12/test/test_os.py': 'pass', 'python/lib/python3.12/site-packages/pip/__init__.py': 'pass',
    'python/lib/python3.12/site-packages/numpy/__init__.py': 'pass',
}


def python_archive():
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w:gz') as tar:
        for name, text in PYTHON_FILES.items():
            info = tarfile.TarInfo(name)
            info.size = len(text)
            tar.addfile(info, io.BytesIO(text.encode()))
        link = tarfile.TarInfo('python/bin/python3')
        link.type, link.linkname = tarfile.SYMTYPE, 'python3.12'
        tar.addfile(link)
    return data.getvalue()


class Build:
    """build.main() for macos-arm64 with fakes that record what it asks for."""

    def __init__(self, out, returncode=0):
        self.out, self.returncode, self.fetched, self.instant = out, returncode, [], []

    def fetch(self, url, dest, sha256=None):
        self.fetched.append(dest)
        if not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(python_archive())

    def fetch_instant(self, root):
        self.instant.append(root)
        for name in ('InstantHMR/instanthmr/__init__.py', 'InstantHMR/LICENSE', 'InstantHMR/LICENSE-SAM', 'weights/extra.onnx',
                     'weights/coreml-cache/model.mlmodelc', *(f'weights/{name}' for name in build.WEIGHTS)):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(name, encoding='utf-8')

    def trial(self, argv, env):
        return subprocess.CompletedProcess(argv, self.returncode)

    def __call__(self):
        with patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', str(self.out)]), \
             patch.object(sys, 'platform', 'darwin'), patch.object(build, 'machine', return_value='arm64'), \
             patch.object(build, 'fetch', self.fetch), patch.object(build, 'run'), \
             patch.object(build, 'fetch_instant', self.fetch_instant), patch.object(build.subprocess, 'run', self.trial):
            build.main()
        return self


class BuildMocapComponentTest(unittest.TestCase):
    def setUp(self):
        self.out = Path(tempfile.mkdtemp())
        self.addCleanup(build.shutil.rmtree, self.out)

    def test_other_files_in_out_survive_a_failed_and_a_good_build(self):
        mine = [self.out / 'component/thesis.docx', self.out / 'work/trial/notes.txt']
        for path in mine:
            path.parent.mkdir(parents=True)
            path.write_text('keep', encoding='utf-8')
        with self.assertRaises(SystemExit):
            Build(self.out, returncode=1)()
        self.assertTrue(all(path.exists() for path in mine))
        Build(self.out)()
        self.assertTrue(all(path.exists() for path in mine))

    def test_a_new_pin_is_downloaded_again_and_not_taken_from_the_cache(self):
        first = Build(self.out)()
        triple, sha256 = build.PYTHON['macos-arm64']
        with patch.dict(build.PYTHON, {'macos-arm64': (triple, 'f' * 64)}), \
             patch.object(build, 'INSTANTHMR_MODEL', ('momolesang/InstantHMR', 'a' * 40)):
            second = Build(self.out)()
        self.assertNotEqual(first.fetched, second.fetched)
        self.assertNotEqual(first.instant, second.instant)

    def test_an_interrupted_pack_leaves_the_old_archive_whole_and_no_old_entry(self):
        archive, entry = self.out / 'service.mocap-1.0-macos-arm64.tar.gz', self.out / 'service.mocap-macos-arm64.json'
        archive.write_bytes(b'old archive')
        entry.write_text('{"version": "1.0"}', encoding='utf-8')
        with patch.object(tarfile.TarFile, 'add', side_effect=OSError('disk full')), self.assertRaises(OSError):
            Build(self.out)()
        self.assertEqual(archive.read_bytes(), b'old archive')
        self.assertFalse(entry.exists())


if __name__ == '__main__':
    unittest.main()
