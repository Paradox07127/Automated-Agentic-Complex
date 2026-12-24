"""build_motion_component.py on synthetic inputs: its downloads, pip and the model trial are stood in for."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'tools/release'))
import build_mocap_component as mocap
import build_motion_component as build
import component_index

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


def python_archive(platform):
    data, site = io.BytesIO(), mocap.SITE_PACKAGES[platform]
    with tarfile.open(fileobj=data, mode='w:gz') as tar:
        for name in (mocap.PYTHON_PATH[platform], f'{site}/torch/__init__.py', f'{site}/torch/include/a.h', f'{site}/torch/lib/a.lib'):
            info = tarfile.TarInfo(name)
            info.size = 1
            tar.addfile(info, io.BytesIO(b'x'))
    return data.getvalue()


class BuildMotionComponentTest(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def build(self, platform, returncode=0):
        """build.main() for platform: every repository lists one more file, and its small files without a sha256."""
        def fetch(url, dest, sha256=None):
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(python_archive(platform) if 'python-build-standalone' in url else url.encode())

        def hf_files(repo, revision):
            names = next(names for name, _, names in build.MODELS[platform] if name == repo)
            names = [name + 'mean.npy' if name.endswith('/') else name for name in names]
            return {'README.md': None, **{name: None if name.endswith('.json') else hashlib.sha256(
                build.hf_url(repo, revision, name).encode()).hexdigest() for name in names}}

        def made(path):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('x', encoding='utf-8')
        system, machine = PLATFORMS[platform]
        with patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', str(self.out)]), patch.object(sys, 'platform', system), \
             patch.object(mocap, 'machine', return_value=machine), patch.object(mocap, 'check_driver'), patch.object(mocap, 'run'), \
             patch.object(mocap, 'fetch', fetch), patch.object(build, 'fetch', fetch), patch.object(build, 'hf_files', hf_files), \
             patch.object(build, 'fetch_projection', lambda python, path: made(path)), \
             patch.object(build, 'fetch_llama', lambda folder: made(folder / 'llama-server.exe')), \
             patch.object(subprocess, 'run', lambda argv, **options: subprocess.CompletedProcess(argv, returncode, 'Vulkan0: a GPU')):
            build.main()

    def test_the_archive_and_the_entrys_files_make_up_what_agentd_starts(self):
        for platform in PLATFORMS:
            with self.subTest(platform):
                self.build(platform)
                entry = json.loads((self.out / f'service.motion-{platform}.json').read_text(encoding='utf-8'))
                self.assertIsNotNone(component_index.agentd_index.read_entry({**entry, 'url': 'https://example.com/a.tar.gz'}))
                self.assertEqual([file['sha256'] for file in entry['files']],
                                 [hashlib.sha256(file['url'].encode()).hexdigest() for file in entry['files']])
                with tarfile.open(self.out / f'service.motion-1.0-{platform}.tar.gz') as tar:
                    packed = {name.removeprefix('component/payload/') for name in tar.getnames()}
                    manifest = json.load(tar.extractfile('component/component.json'))
                self.assertFalse([name for name in packed if name.startswith('models') or name.endswith(('.h', '.lib', 'README.md'))])
                self.assertEqual(manifest['bytes'], entry['installed_bytes'] - len(json.dumps(manifest, indent=2)) - 1)
                files = {file['name'] for file in entry['files']}
                there = packed | files | {parent.as_posix() for name in files for parent in Path(name).parents}
                command = json.loads(subprocess.run([sys.executable, '-I', '-c', COMMAND, str(ROOT / 'agent/agentd'), str(self.out), platform],
                                                    capture_output=True, text=True, check=True).stdout)
                payload = self.out / 'payload'
                needed = [Path(part).relative_to(payload).as_posix() for part in command if Path(part).is_relative_to(payload)]
                self.assertGreater(len(needed), 3)
                self.assertEqual([name for name in needed if name not in there], [])

    def test_a_trial_that_fails_or_an_archive_github_refuses_leaves_no_entry(self):
        with self.assertRaises(SystemExit):
            self.build('macos-arm64', returncode=1)
        with patch.object(component_index, 'MAX_ARCHIVE', 100), self.assertRaisesRegex(ValueError, r'archive_too_large: \S+ is \d+ bytes'):
            self.build('macos-arm64')
        self.assertEqual([path.name for path in self.out.iterdir()], ['work'])


if __name__ == '__main__':
    unittest.main()
