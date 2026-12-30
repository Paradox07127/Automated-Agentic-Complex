"""build_mocap_component.py on synthetic inputs: its downloads, pip and the model trial are stood in for; its setup and the store are real."""
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1])]
import build_mocap_component as build
import component_fakes as fakes


class Build:
    """build.main() for macos-arm64 with fakes that record what it asks for."""

    def __init__(self, out, returncode=0):
        self.out, self.returncode, self.fetched, self.instant, self.pip = out, returncode, [], [], []

    def fetch(self, url, dest, sha256=None):
        self.fetched.append(dest)
        if not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(fakes.python_archive('macos-arm64', 'python/bin/pip3', 'python/lib/python3.12/test/test_os.py'))

    def fetch_instant(self, root):
        self.instant.append(root)
        for name in ('InstantHMR/instanthmr/__init__.py', 'InstantHMR/LICENSE', 'InstantHMR/LICENSE-SAM', 'weights/extra.onnx',
                     'weights/coreml-cache/model.mlmodelc', *(f'weights/{name}' for name in (*build.WEIGHTS, build.BODY_MODEL))):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(name, encoding='utf-8')

    def trim_body(self, source, dest, work):
        dest.write_text(f'trimmed {source.name}', encoding='utf-8')

    def trial(self, argv, env):
        self.payload = argv[0].parents[2]
        self.placed = {path.relative_to(self.payload).as_posix() for path in self.payload.rglob('*') if path.is_file()}
        self.body = (self.payload / 'weights' / build.BODY_MODEL).read_text(encoding='utf-8')
        return subprocess.CompletedProcess(argv, self.returncode)

    def __call__(self):
        packages = {'packages': {'numpy-2.5.5-cp312-cp312-macosx_14_0_arm64.whl': {'numpy/__init__.py': ''}}}
        with patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', str(self.out)]), \
             patch.object(sys, 'platform', 'darwin'), patch.object(build, 'machine', return_value='arm64'), \
             patch.object(build, 'fetch', self.fetch), patch.object(build, 'run', fakes.pip(packages, self.pip)), \
             patch.object(build, 'fetch_instant', self.fetch_instant), patch.object(build, 'trim_body', self.trim_body), \
             patch.object(build.subprocess, 'run', self.trial):
            build.main()
        return self


class BuildMocapComponentTest(unittest.TestCase):
    def setUp(self):
        self.out = Path(tempfile.mkdtemp()).resolve()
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

    def test_weights_and_wheels_are_downloads_and_the_trimmed_body_model_is_packed(self):
        made = Build(self.out)()
        entry = json.loads((self.out / 'service.mocap-macos-arm64.json').read_text(encoding='utf-8'))
        self.assertEqual({file['name'] for file in entry['files']},
                         {'setup/wheels/numpy-2.5.5-cp312-cp312-macosx_14_0_arm64.whl', *(f'weights/{name}' for name in build.WEIGHTS)})
        # An app whose service is written for other websockets is not offered it.
        self.assertEqual(entry['requires'], {'component-setup': '1', 'mocap-websockets': '17'})
        self.assertEqual(made.body, 'trimmed mhr-body.onnx')
        with tarfile.open(self.out / 'service.mocap-1.0-macos-arm64.tar.gz') as tar:
            packed = {name.removeprefix('component/payload/') for name in tar.getnames()}
        self.assertEqual({name for name in packed if name.startswith('weights/')}, {'weights/mhr-body.onnx'})
        self.assertFalse([name for name in packed if 'numpy' in name or '/test/' in name or 'pip' in name])
        self.assertLessEqual({'python/lib/python3.12/site-packages/numpy/__init__.py', 'InstantHMR/instanthmr/__init__.py',
                              *(f'weights/{name}' for name in build.WEIGHTS)}, made.placed)
        self.assertFalse([name for name in made.placed if name.startswith('setup')])
        # The oldest Mac the app runs on takes them too.
        self.assertTrue(all('macosx_15_0_arm64' in command for command in made.pip if command[4] in ('download', 'install')))

    def test_a_new_pin_is_downloaded_again_and_not_taken_from_the_cache(self):
        first = Build(self.out)()
        triple, sha256 = build.PYTHON['macos-arm64']
        with patch.dict(build.PYTHON, {'macos-arm64': (triple, 'f' * 64)}), \
             patch.object(build, 'INSTANTHMR_MODEL', ('momolesang/InstantHMR', 'a' * 40)):
            second = Build(self.out)()
        self.assertNotEqual(first.fetched, second.fetched)
        self.assertNotEqual(first.instant, second.instant)

    def test_an_interrupted_pack_leaves_the_old_archive_and_its_entry(self):
        archive, entry = self.out / 'service.mocap-1.0-macos-arm64.tar.gz', self.out / 'service.mocap-macos-arm64.json'
        archive.write_bytes(b'old archive')
        entry.write_text('{"version": "1.0"}', encoding='utf-8')
        with patch.object(tarfile.TarFile, 'add', side_effect=OSError('disk full')), self.assertRaises(OSError):
            Build(self.out)()
        self.assertEqual((archive.read_bytes(), entry.read_text(encoding='utf-8')), (b'old archive', '{"version": "1.0"}'))


if __name__ == '__main__':
    unittest.main()
