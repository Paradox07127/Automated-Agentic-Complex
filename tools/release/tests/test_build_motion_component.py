"""build_motion_component.py on synthetic inputs: its downloads, pip and the model trial are stood in for; its setup and
the store are real."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(Path(__file__).resolve().parent), str(ROOT / 'tools/release')]
import build_mocap_component as mocap
import build_motion_component as build
import build_components  # after those two: it puts agentd, which has packages named mocap and motion, first on the path
import component_fakes as fakes
import component_index

TEXT_FILES = ('config.json', 'encoder.json', 'tokenizer.json', 'model.safetensors')
PLATFORMS = {'macos-arm64': ('darwin', 'arm64'), 'windows-x64': ('win32', 'AMD64')}
# What agentd starts the installed service with, in a process of its own: agentd has packages named as the build's.
COMMAND = """import json, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import components.service, motion.installed
server = motion.installed.Server(Path(sys.argv[2]), lambda: None)
with patch.object(components.service, 'COMPONENT_PLATFORM', sys.argv[3]), patch.object(motion.installed, 'COMPONENT_PLATFORM', sys.argv[3]):
    print(json.dumps(server._command(Path(sys.argv[2]) / 'payload')[0]))
"""


# torch with the parts the setup leaves out.
TORCH = {'torch/__init__.py': '', 'torch/lib/c10.dll': '', 'torch/include/a.h': '',
         'torch/lib/c10.lib': '', 'torch-2.14.1+cu130.data/scripts/torchrun': '', 'torch-2.14.1+cu130.data/purelib/torchgen.py': ''}
PACKAGES = {'packages': {'torch-2.14.1+cu130-cp312-cp312-win_amd64.whl': TORCH, 'antlr4-python3-runtime-4.9.3.tar.gz': None},
            'ardy': {'e706e27acc.tar.gz': None}}


class BuildMotionComponentTest(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def build(self, platform, returncode=0, lacks=None):
        """build.main() for platform: every repository lists one more file, not the one named lacks, and its small files without a sha256."""
        def fetch(url, dest, sha256=None):
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(fakes.python_archive(platform) if 'python-build-standalone' in url else url.encode())

        def hf_files(repo, revision):
            names = next(names for name, _, names in build.MODELS if name == repo)
            names = [name + 'mean.npy' if name.endswith('/') else name for name in names]
            return {'README.md': None, **{name: None if name.endswith('.json') else hashlib.sha256(
                build.hf_url(repo, revision, name).encode()).hexdigest() for name in names if name != lacks}}

        def trial(argv, **options):
            if '-c' in argv:
                payload = argv[0].parents[len(Path(mocap.PYTHON_PATH[platform]).parts) - 1]
                self.placed = {path.relative_to(payload).as_posix() for path in payload.rglob('*')}
            return subprocess.CompletedProcess(argv, returncode)
        system, machine = PLATFORMS[platform]
        with patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', str(self.out)]), patch.object(sys, 'platform', system), \
             patch.object(mocap, 'machine', return_value=machine), patch.object(mocap, 'check_driver'), \
             patch.object(mocap, 'run', fakes.pip(PACKAGES, [])), patch.object(mocap, 'fetch', fetch), patch.object(build, 'fetch', fetch), \
             patch.object(build, 'hf_files', hf_files), patch.object(subprocess, 'run', trial):
            build.main()

    def test_what_the_setup_makes_of_the_archive_and_the_entrys_files_is_what_agentd_starts(self):
        for platform in PLATFORMS:
            with self.subTest(platform):
                self.build(platform)
                entry = json.loads((self.out / f'service.motion-{platform}.json').read_text(encoding='utf-8'))
                self.assertIsNotNone(component_index.agentd_index.read_entry({**entry, 'url': 'https://example.com/a.tar.gz'}))
                self.assertIn({'name': 'setup/wheels/torch-2.14.1_cu130-cp312-cp312-win_amd64.whl',
                               'url': 'https://files.example/torch-2.14.1%2Bcu130-cp312-cp312-win_amd64.whl'},
                              [{key: file[key] for key in ('name', 'url')} for file in entry['files']])
                self.assertEqual(entry['requires'], {'component-setup': '1', 'motion-encoder': '1'})
                site = mocap.SITE_PACKAGES[platform]
                self.assertLessEqual({f'{site}/{name}' for name in ('torch/lib/c10.dll', 'torchgen.py', 'packages_built.py', 'ardy_built.py')},
                                     self.placed)
                self.assertFalse([name for name in self.placed if name.startswith('setup') or name.endswith(('.h', '.lib', 'torchrun'))])
                command = json.loads(subprocess.run([sys.executable, '-I', '-X', 'utf8', '-c', COMMAND, str(ROOT / 'agent/agentd'), str(self.out),
                                                     platform], capture_output=True, text=True, encoding='utf-8', check=True).stdout)
                payload = self.out / 'payload'
                needed = {Path(part).relative_to(payload).as_posix() for part in command if Path(part).is_relative_to(payload)}
                encoder = 'models/Multilingual-kimodo'
                self.assertEqual(needed, {mocap.PYTHON_PATH[platform], encoder})
                # What server.py looks for there, and the terms the weights may only be passed on with.
                self.assertLessEqual({*needed, *(f'{encoder}/{name}' for name in (*TEXT_FILES, 'LICENSE', 'LICENSE-LLAMA-3.txt', 'NOTICE'))},
                                     self.placed)

    def test_the_apps_oldest_component_is_the_same_in_the_shell_and_agentd(self):
        """Else one of them offers or runs a component the other does not."""
        for name in ('motion', 'mocap'):
            agentd = subprocess.run([sys.executable, '-I', '-X', 'utf8', '-c', f'import sys; sys.path.insert(0, sys.argv[1]); from {name}.installed import OLDEST; '
                                     'print(OLDEST)', str(ROOT / 'agent/agentd')], capture_output=True, text=True, encoding='utf-8',
                                    check=True).stdout
            self.assertEqual(build_components.oldest()[f'service.{name}'], agentd.strip())

    def test_a_trial_that_fails_or_an_archive_github_refuses_leaves_no_entry(self):
        with self.assertRaises(SystemExit):
            self.build('macos-arm64', returncode=1)
        # The model's terms, which the trial does not read.
        with self.assertRaises(SystemExit):
            self.build('macos-arm64', lacks='LICENSE-LLAMA-3.txt')
        with patch.object(component_index, 'MAX_ARCHIVE', 100), self.assertRaisesRegex(ValueError, r'archive_too_large: \S+ is \d+ bytes'):
            self.build('macos-arm64')
        self.assertEqual([path.name for path in self.out.iterdir()], ['work'])


if __name__ == '__main__':
    unittest.main()
