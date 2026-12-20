import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from harness_runtime import (HOST, LAYOUT, ROOT, check_voice_wheels, inventory_tree,
                             lock_hashes, normalized, pi_version, python_pins, sha,
                             validate_runtime, verify_node)
sys.path.insert(0, str(ROOT / 'agent/agentd'))
from character_agent.harness.pi_install_runtime import bundle_runtime


def distribution(site, name, version, payload=None):
    info = site / (name.replace('-', '_') + '-' + version + '.dist-info')
    info.mkdir(parents=True)
    (info / 'METADATA').write_text(f'Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n', encoding='utf-8')
    records = [str((info / 'METADATA').relative_to(site)), str((info / 'RECORD').relative_to(site))]
    for path, content in (payload or {}).items():
        target = site / path; target.parent.mkdir(parents=True, exist_ok=True); target.write_text(content, encoding='utf-8'); records.append(path)
    (info / 'RECORD').write_text('\n'.join(record + ',,' for record in records) + '\n', encoding='utf-8')


def write_manifest(directory):
    manifest = {'schema': 'endfield-personal-agent-runtime/v1', 'locks': lock_hashes(),
                'node_version': '24.22.1', 'pi_version': pi_version(), 'files': inventory_tree(directory)}
    (directory / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')


def prepared_fixture(directory, platform=HOST):
    """Synthetic packaging fixture; never presented as an executable runtime."""
    directory.mkdir(parents=True)
    for name, version in python_pins().items(): distribution(directory / 'python-site', name, version)
    notice = directory / 'python-site' / ('numpy-' + python_pins()['numpy'] + '.dist-info/licenses/LICENSE.txt')
    notice.parent.mkdir(); notice.write_text('synthetic numpy notice', encoding='utf-8')
    node = directory / LAYOUT[platform]['node']; node.parent.mkdir(parents=True)
    node.write_bytes(b'synthetic executable'); node.chmod(0o755)
    (directory / 'node/LICENSE').write_text('synthetic node notice', encoding='utf-8')
    pi = directory / 'pi-runtime/node_modules/@earendil-works/pi-coding-agent'; pi.mkdir(parents=True)
    (pi / 'package.json').write_text(json.dumps({'name': '@earendil-works/pi-coding-agent', 'version': pi_version()}), encoding='utf-8')
    (directory / 'pi-runtime/runtime-manifest.json').write_text('{}', encoding='utf-8')
    (directory / 'pi-runtime/THIRD-PARTY-LICENSES.txt').write_text('synthetic notices', encoding='utf-8')
    write_manifest(directory)
    return directory


def requirements(lock, root=ROOT):
    """{normalized name: (version, win32 only, hashes)} of a hashed requirements lock."""
    found = {}
    for line in (root / lock).read_text(encoding='utf-8').splitlines():
        if not line.strip() or line.startswith('#'): continue
        match = re.fullmatch(r'([A-Za-z0-9_.-]+)==(\S+)( ; sys_platform == "win32")?((?: --hash=sha256:[0-9a-f]{64})+)', line)
        found[normalized(match[1])] = (match[2], bool(match[3]), re.findall('[0-9a-f]{64}', match[4]))
    return found


def wheels_lock(root, wheels):
    path = root / 'app/packaging/voice-frontend-wheels.lock.json'; path.parent.mkdir(parents=True)
    path.write_text(json.dumps({'schema': 'endfield-built-wheels/v1', 'wheels': wheels}), encoding='utf-8')


class VoiceLockTests(unittest.TestCase):

    def test_the_built_wheels_must_be_there_with_their_pinned_hash(self):
        built = {'name': 'pkg', 'version': '1.0', 'sdist': {'url': 'https://files.pythonhosted.org/pkg-1.0.tar.gz', 'sha256': '0' * 64}}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'checkout'; wheels = Path(temporary) / 'wheels'; wheels.mkdir()
            wheel = wheels / 'pkg-1.0-py3-none-any.whl'; wheel.write_bytes(b'built')
            pinned = {'file': wheel.name, 'sha256': sha(wheel), 'toolchain': {}}
            wheels_lock(root, [built | {'platforms': {'darwin-arm64': pinned, 'win32-x64': {'file': '', 'sha256': '', 'toolchain': {}}}}])
            check_voice_wheels(wheels, root, 'darwin-arm64')
            with self.assertRaisesRegex(ValueError, 'voice_wheel_missing: pkg  in'): check_voice_wheels(wheels, root, 'win32-x64')
            wheel.write_bytes(b'another build')
            with self.assertRaisesRegex(ValueError, 'voice_wheel_missing: pkg pkg-1.0-py3-none-any.whl'):
                check_voice_wheels(wheels, root, 'darwin-arm64')
            wheel.unlink()
            with self.assertRaisesRegex(ValueError, 'voice_wheel_missing'): check_voice_wheels(wheels, root, 'darwin-arm64')

class HarnessPackagingTests(unittest.TestCase):

    def test_package_rejects_missing_dependencies_before_staging(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = prepared_fixture(Path(temporary) / 'runtime')
            self.assertEqual(validate_runtime(directory)['pi_version'], pi_version())
            (directory / LAYOUT[HOST]['node']).unlink()
            with self.assertRaisesRegex(ValueError, 'integrity_mismatch'): validate_runtime(directory)

    def test_prepared_site_rejects_unlocked_distributions(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = prepared_fixture(Path(temporary) / 'runtime')
            distribution(directory / 'python-site', 'unrelated-package', '1.0')
            write_manifest(directory)
            with self.assertRaisesRegex(ValueError, 'unrelated-package'):
                validate_runtime(directory)

    def test_pi_bundle_keeps_pi_s_own_files_the_packages_node_resolves_and_the_host_s_prebuilds(self):
        pi = 'node_modules/@earendil-works/pi-coding-agent/'
        own = [pi + name for name in ('package.json', 'README.md', 'CHANGELOG.md', 'docs/extensions.md', 'examples/hello.ts')]
        kept = ['node_modules/quickjs-wasi/package.json', 'node_modules/quickjs-wasi/quickjs.wasm',
                'node_modules/@silvia-odwyer/photon-node/package.json', 'node_modules/@silvia-odwyer/photon-node/photon_rs.js',
                'node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm']
        tui = 'node_modules/@earendil-works/pi-tui/native/'
        dropped = [pi + 'dist/index.js', 'node_modules/openai/index.js', 'node_modules/quickjs-wasi/dist/index.js',
                   'node_modules/@silvia-odwyer/photon-node/photon_rs_bg.js', tui + 'darwin/prebuilds/darwin-arm64/darwin-platform.node',
                   tui + 'win32/prebuilds/win32-arm64/win32-platform.node']
        host = tui + 'win32/prebuilds/win32-x64/win32-platform.node'

        def esbuild(command, cwd, **_):
            out = Path(next(arg for arg in command if arg.startswith('--outdir='))[len('--outdir='):]); out.mkdir(exist_ok=True)
            for name in ('index.js', 'chunk-A.js') if '--splitting' in command else ('codemode-worker.js',):
                (out / name).write_text(name, encoding='utf-8')

        with tempfile.TemporaryDirectory() as temporary, patch('subprocess.run', side_effect=esbuild) as run:
            root = Path(temporary)
            for relative in own + kept + dropped + [host]:
                (root / relative).parent.mkdir(parents=True, exist_ok=True); (root / relative).write_text(relative, encoding='utf-8')
            bundle_runtime(root, 'win32-x64')
            files = {path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_file()}
        bundle = [pi + 'dist/' + name for name in ('index.js', 'chunk-A.js', 'codemode-worker.js',
                                                   'native/win32/prebuilds/win32-x64/win32-platform.node')]
        self.assertEqual(files, set(own + kept + bundle))
        self.assertEqual({call.args[0][0] for call in run.call_args_list},
                         {str(root / 'node_modules/@esbuild/win32-x64/esbuild.exe')})

    def test_source_lock_change_invalidates_cached_runtime(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = prepared_fixture(Path(temporary) / 'runtime')
            with patch('harness_runtime.lock_hashes', return_value={'new-lock': 'changed'}):
                with self.assertRaisesRegex(ValueError, 'locks_stale'): validate_runtime(directory)

    def test_external_symlink_is_not_a_bundled_dependency(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); directory = root / 'runtime'; directory.mkdir()
            (root / 'outside').write_text('external', encoding='utf-8')
            (directory / 'escape').symlink_to(root / 'outside')
            with self.assertRaisesRegex(ValueError, 'external_symlink'): inventory_tree(directory)

    def test_homebrew_linkage_is_rejected_even_for_matching_node_version(self):
        with patch('harness_runtime.subprocess.check_output', side_effect=[
            'v24.22.1\n', 'node:\n\t/opt/homebrew/lib/libnode.dylib (compatibility version 0)\n']):
            with self.assertRaisesRegex(ValueError, 'node_external_library'):
                verify_node('/fixture/node', '24.22.1', platform='darwin-arm64')

    def test_windows_runtime_has_node_exe_at_the_node_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = prepared_fixture(Path(temporary) / 'runtime', 'win32-x64')
            self.assertTrue((directory / 'node/node.exe').is_file())
            self.assertEqual(validate_runtime(directory, platform='win32-x64')['pi_version'], pi_version())
            with self.assertRaisesRegex(ValueError, 'harness_runtime_incomplete'):
                validate_runtime(directory, platform='darwin-arm64')

if __name__ == '__main__': unittest.main()
