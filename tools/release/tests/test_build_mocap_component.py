"""build_mocap_component.py on synthetic inputs: its downloads, pip and the model trial are stood in for."""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_mocap_component as build

SCRIPT = '#!/private/tmp/scratch/comp/component/payload/python/bin/python3.12\nprint()\n'
# What stage_python touches of a python-build-standalone install_only archive, with a compiled module of the standard library.
PYTHON_FILES = {
    'python/bin/python3.12': 'binary', 'python/bin/pip3': SCRIPT, 'python/bin/f2py': SCRIPT,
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
        self.out, self.returncode, self.fetched, self.instant, self.trials = out, returncode, [], [], []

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
        self.trials.append((argv, env, sorted(p.name for p in Path(argv[6]).iterdir())))
        return subprocess.CompletedProcess(argv, self.returncode)

    def __call__(self, machine='arm64'):
        with patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', str(self.out)]), \
             patch.object(sys, 'platform', 'darwin'), patch.object(build, 'machine', return_value=machine), \
             patch.object(build, 'fetch', self.fetch), patch.object(build, 'run'), \
             patch.object(build, 'fetch_instant', self.fetch_instant), patch.object(build.subprocess, 'run', self.trial):
            build.main()
        return self

    def members(self):
        with tarfile.open(self.out / 'service.mocap-1.0-macos-arm64.tar.gz') as tar:
            return {m.name: m for m in tar.getmembers()}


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
        self.assertEqual(sorted(p.name for p in (self.out / 'work').iterdir() if p.is_dir() and p.name.startswith(('run-', 'component'))), [])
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

    def test_a_cached_wheel_of_another_torch_pin_is_not_used_and_the_download_names_the_target(self):
        work, payload = self.out / 'work', self.out / 'payload'
        payload.mkdir(parents=True)
        (work / 'torch-2.0.0-cp312-cp312-win_amd64.whl').parent.mkdir()
        with zipfile.ZipFile(work / 'torch-2.0.0-cp312-cp312-win_amd64.whl', 'w') as z:
            z.writestr('torch/lib/cublas64_12.dll', 'old')
        downloads = []

        def download(step, command):
            downloads.append(command)
            target = Path(command[command.index('-d') + 1])
            target.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(target / 'torch-2.15.0+cu132-cp312-cp312-win_amd64.whl', 'w') as z:
                z.writestr('torch/lib/cublas64_13.dll', 'new')
                z.writestr('torch/lib/torch_cpu.dll', 'not cuda')
        with patch.object(build, 'run', download):
            build.stage_cuda(payload, work)
        self.assertEqual(len(downloads), 1)
        self.assertIn('win_amd64', downloads[0])
        self.assertIn('3.12', downloads[0])
        self.assertEqual(sorted(p.name for p in (payload / 'cuda').iterdir()), ['cublas64_13.dll'])

    def test_installed_bytes_counts_every_file_packed_with_compiled_modules(self):
        members = Build(self.out)().members()
        entry = json.loads((self.out / 'service.mocap-macos-arm64.json').read_text(encoding='utf-8'))
        self.assertIn('component/payload/python/lib/python3.12/__pycache__/os.cpython-312.pyc', members)
        self.assertEqual(entry['installed_bytes'], sum(m.size for m in members.values() if m.isfile()))

    def test_an_interrupted_pack_leaves_the_old_archive_whole_and_no_old_entry(self):
        archive, entry = self.out / 'service.mocap-1.0-macos-arm64.tar.gz', self.out / 'service.mocap-macos-arm64.json'
        archive.write_bytes(b'old archive')
        entry.write_text('{"version": "1.0"}', encoding='utf-8')
        with patch.object(tarfile.TarFile, 'add', side_effect=OSError('disk full')), self.assertRaises(OSError):
            Build(self.out)()
        self.assertEqual(archive.read_bytes(), b'old archive')
        self.assertFalse(entry.exists())

    def test_the_trial_runs_with_the_installed_service_environment(self):
        with patch.dict(build.os.environ, {'DYLD_LIBRARY_PATH': '/opt/cuda/lib', 'PATH': '/opt/cuda/bin:/usr/bin'}):
            built = Build(self.out)()
        _, env, _ = built.trials[0]
        self.assertEqual(env['PATH'], '/usr/bin:/bin:/usr/sbin:/sbin')
        self.assertNotIn('DYLD_LIBRARY_PATH', env)

    def test_only_the_declared_weights_are_packed_and_tried(self):
        built = Build(self.out)()
        self.assertEqual(built.trials[0][2], sorted(build.WEIGHTS))
        weights = {Path(n).name for n in built.members() if n.startswith('component/payload/weights/')}
        self.assertEqual(weights, set(build.WEIGHTS))

    def test_python_bin_keeps_only_the_interpreter(self):
        members = Build(self.out)().members()
        self.assertEqual({Path(n).name for n in members if n.startswith('component/payload/python/bin/')}, {'python3.12'})
        self.assertIn('component/payload/python/lib/python3.12/site-packages/numpy/__init__.py', members)

    def test_another_machine_stops_before_any_download(self):
        built = Build(self.out)
        with self.assertRaises(SystemExit):
            built(machine='x86_64')
        self.assertEqual((built.fetched, built.instant), ([], []))


if __name__ == '__main__':
    unittest.main()
