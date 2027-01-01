import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from build_components import PLATFORMS, SITE_UNUSED
import harness_runtime
from harness_runtime import HOST, LAYOUT, LOCKS, lock_hashes, pi_bundle, pi_version, prepare, refuse_outside_links, verify_node


def prepared_fixture(directory, platform=HOST):
    """Synthetic packaging fixture; never presented as an executable runtime."""
    directory.mkdir(parents=True)
    component_platform = next(key for key, value in PLATFORMS.items() if value[0] == platform)
    for site in SITE_UNUSED:
        (directory / site).mkdir(); (directory / site / 'package.py').write_text('', encoding='utf-8')
        for unused in SITE_UNUSED[site]['all'] + SITE_UNUSED[site].get(component_platform, ()):
            path = directory / site / unused.replace('*', '1'); path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('unused', encoding='utf-8')
    node = directory / LAYOUT[platform]['node']; node.parent.mkdir(parents=True)
    node.write_bytes(b'synthetic executable'); node.chmod(0o755)
    (directory / 'node/LICENSE').write_text('synthetic node notice', encoding='utf-8')
    pi = directory / 'pi-runtime/node_modules/@earendil-works/pi-coding-agent'; pi.mkdir(parents=True)
    (pi / 'package.json').write_text(json.dumps({'name': '@earendil-works/pi-coding-agent', 'version': pi_version()}), encoding='utf-8')
    (directory / 'pi-runtime/THIRD-PARTY-LICENSES.txt').write_text('synthetic notices', encoding='utf-8')
    exe = '.exe' if platform == 'win32-x64' else ''
    (directory / 'pi-runtime/bin').mkdir()
    for tool in ('rg', 'fd'):
        path = directory / 'pi-runtime/bin' / (tool + exe); path.write_bytes(b'synthetic executable'); path.chmod(0o755)
    (directory / 'licenses').mkdir(); (directory / 'licenses/fd-LICENSE-MIT').write_text('synthetic fd notice', encoding='utf-8')
    (directory / 'manifest.json').write_text(json.dumps({'locks': lock_hashes(), 'node_version': '24.24.0',
                                                         'pi_version': pi_version()}), encoding='utf-8')
    return directory


class HarnessPackagingTests(unittest.TestCase):

    def prepare(self, root, cache, fail=False):
        """prepare on a checkout of lock files, with stubs for what downloads, installs and runs."""
        def fetch(url, path, want):
            with zipfile.ZipFile(path, 'w') as packed:
                for name in ('LICENSE', 'README.md', 'rg', 'rg.exe', 'fd', 'fd.exe'):
                    packed.writestr(f'{Path(path).stem}/{name}', f'{name} of {url}')
            return path

        def install(pip_python, staging, wheels, root):
            for site in SITE_UNUSED: (staging / site).mkdir()
            if fail: raise ValueError('pip failed')
        wheels = root / 'wheels'; wheels.mkdir(exist_ok=True); (wheels / 'pkg-1.0-py3-none-any.whl').touch()
        pi = types.SimpleNamespace(install_runtime=lambda destination, *a, **k: destination.mkdir())
        with patch.multiple(harness_runtime, fetch=fetch, install_python_sites=install, verify_node=lambda *a: None), \
                patch('harness_runtime.subprocess.run'), \
                patch.dict(sys.modules, {'character_agent.harness.pi_install_runtime': pi}):
            return prepare(cache, sys.executable, root, wheels)

    def test_a_runtime_is_made_once_per_content_of_the_locks_and_never_half_made(self):
        node = {'platform': HOST, 'version': '24.24.0', 'archive': 'node-v24.zip', 'url': 'https://nodejs.org/dist/node-v24.zip', 'sha256': '0' * 64}
        tools = {'tools': {name: {'program': program, 'licenses': ['LICENSE'], 'platform': HOST, 'archive': f'{name}-1.zip',
                                  'url': f'https://example.test/{name}-1.zip', 'sha256': '0' * 64}
                           for name, program in (('ripgrep', 'rg'), ('fd', 'fd'))}}
        pi = {'packages': {'node_modules/@earendil-works/pi-coding-agent': {'version': '1'}}}
        with tempfile.TemporaryDirectory() as temporary:
            root, cache = Path(temporary).resolve() / 'checkout', Path(temporary).resolve() / 'cache'
            for name in LOCKS:
                (root / name).parent.mkdir(parents=True, exist_ok=True); (root / name).write_text('one', encoding='utf-8')
            (root / LOCKS[2]).write_text(json.dumps(pi), encoding='utf-8')
            (root / LOCKS[3]).write_text(json.dumps(node), encoding='utf-8')
            (root / LOCKS[5]).write_text(json.dumps(tools), encoding='utf-8')
            (root / LOCKS[7]).write_text(json.dumps({'wheels': [{'name': 'pkg', 'version': '1.0'}]}), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'pip failed'): self.prepare(root, cache, fail=True)
            self.assertEqual(list(cache.iterdir()), [])
            made = self.prepare(root, cache)
            self.assertTrue((made / 'manifest.json').is_file())
            exe = '.exe' if HOST == 'win32-x64' else ''
            self.assertEqual({path.name: path.read_text(encoding='utf-8') for path in (made / 'pi-runtime/bin').iterdir()},
                             {'rg' + exe: f'rg{exe} of https://example.test/ripgrep-1.zip', 'fd' + exe: f'fd{exe} of https://example.test/fd-1.zip'})
            self.assertEqual({path.name for path in (made / 'licenses').iterdir()}, {'ripgrep-LICENSE', 'fd-LICENSE'})
            self.assertEqual(self.prepare(root, cache, fail=True), made)
            (root / LOCKS[0]).write_text('two', encoding='utf-8')
            self.assertNotEqual(self.prepare(root, cache), made)
            # pi_install_runtime.py copies these two into the runtime as they are.
            for name in ('package.json', 'RUNTIME.md'):
                made = self.prepare(root, cache)
                (root / 'agent/agentd/character_agent/pi-runtime' / name).write_text('two', encoding='utf-8')
                self.assertNotEqual(self.prepare(root, cache), made, name)
            (root / LOCKS[7]).write_text(json.dumps({'wheels': [{'name': 'pkg', 'version': '2.0'}]}), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'voice_wheel_missing: pkg 2.0 in .*build_voice_wheels.py'): self.prepare(root, cache)

    def test_the_number_of_the_pi_bundle_changes_with_what_is_in_it_alone(self):
        locks = lock_hashes(); number = pi_bundle(locks)
        self.assertRegex(number, r'^\d+$')
        changes = {name for name in locks if pi_bundle(locks | {name: 'changed'}) != number}
        self.assertEqual({Path(name).name for name in changes}, {'package-lock.json', 'node-runtime.lock.json', 'pi_install_runtime.py',
                                                                   'search-tools.lock.json', 'package.json', 'RUNTIME.md'})

    def test_external_symlink_is_not_a_bundled_dependency(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); directory = root / 'runtime'; directory.mkdir()
            (root / 'outside').mkdir(); (root / 'outside/file').write_text('external', encoding='utf-8')
            if os.name == 'nt':  # a junction, which needs no privilege
                import _winapi
                _winapi.CreateJunction(str(root / 'outside'), str(directory / 'escape'))
            else: (directory / 'escape').symlink_to(root / 'outside')
            with self.assertRaisesRegex(ValueError, 'external_symlink'): refuse_outside_links(directory)

    def test_homebrew_linkage_is_rejected_even_for_matching_node_version(self):
        with patch('harness_runtime.subprocess.check_output', side_effect=[
            'v24.24.0\n', 'node:\n\t/opt/homebrew/lib/libnode.dylib (compatibility version 0)\n']):
            with self.assertRaisesRegex(ValueError, 'node_external_library'):
                verify_node('/fixture/node', '24.24.0', platform='darwin-arm64')

if __name__ == '__main__': unittest.main()
