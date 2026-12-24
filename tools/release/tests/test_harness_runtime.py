import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from build_components import PLATFORMS, SITE_UNUSED
from harness_runtime import (HOST, LAYOUT, SITES, check_voice_wheels, inventory_tree, lock_hashes, pi_bundle, pi_version, python_pins, digest,
                             validate_runtime, verify_node)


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
    component_platform = next(key for key, value in PLATFORMS.items() if value[0] == platform)
    for site, locks in SITES.items():
        for name, version in python_pins(locks).items(): distribution(directory / site, name, version)
        for unused in SITE_UNUSED[site]['all'] + SITE_UNUSED[site].get(component_platform, ()):
            path = directory / site / unused.replace('*', '1'); path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('unused', encoding='utf-8')
    node = directory / LAYOUT[platform]['node']; node.parent.mkdir(parents=True)
    node.write_bytes(b'synthetic executable'); node.chmod(0o755)
    (directory / 'node/LICENSE').write_text('synthetic node notice', encoding='utf-8')
    pi = directory / 'pi-runtime/node_modules/@earendil-works/pi-coding-agent'; pi.mkdir(parents=True)
    (pi / 'package.json').write_text(json.dumps({'name': '@earendil-works/pi-coding-agent', 'version': pi_version()}), encoding='utf-8')
    (directory / 'pi-runtime/THIRD-PARTY-LICENSES.txt').write_text('synthetic notices', encoding='utf-8')
    write_manifest(directory)
    return directory


def wheels_lock(root, wheels):
    path = root / 'app/packaging/voice-frontend-wheels.lock.json'; path.parent.mkdir(parents=True)
    path.write_text(json.dumps({'schema': 'endfield-built-wheels/v1', 'wheels': wheels}), encoding='utf-8')


class VoiceLockTests(unittest.TestCase):

    def test_the_built_wheels_must_be_there_with_their_pinned_hash(self):
        built = {'name': 'pkg', 'version': '1.0', 'sdist': {'url': 'https://files.pythonhosted.org/pkg-1.0.tar.gz', 'sha256': '0' * 64}}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'checkout'; wheels = Path(temporary) / 'wheels'; wheels.mkdir()
            wheel = wheels / 'pkg-1.0-py3-none-any.whl'; wheel.write_bytes(b'built')
            pinned = {'file': wheel.name, 'sha256': digest(wheel), 'toolchain': {}}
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

    def test_source_lock_change_invalidates_cached_runtime(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = prepared_fixture(Path(temporary) / 'runtime')
            with patch('harness_runtime.lock_hashes', return_value={'new-lock': 'changed'}):
                with self.assertRaisesRegex(ValueError, 'locks_stale'): validate_runtime(directory)

    def test_the_number_of_the_pi_bundle_changes_with_what_is_in_it_alone(self):
        locks = lock_hashes(); number = pi_bundle(locks)
        self.assertRegex(number, r'^\d+$')
        changes = {name for name in locks if pi_bundle(locks | {name: 'changed'}) != number}
        self.assertEqual({Path(name).name for name in changes}, {'package-lock.json', 'node-runtime.lock.json', 'pi_install_runtime.py'})

    def test_external_symlink_is_not_a_bundled_dependency(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); directory = root / 'runtime'; directory.mkdir()
            (root / 'outside').mkdir(); (root / 'outside/file').write_text('external', encoding='utf-8')
            if os.name == 'nt':  # a junction, which needs no privilege
                import _winapi
                _winapi.CreateJunction(str(root / 'outside'), str(directory / 'escape'))
            else: (directory / 'escape').symlink_to(root / 'outside')
            with self.assertRaisesRegex(ValueError, 'external_symlink'): inventory_tree(directory)

    def test_homebrew_linkage_is_rejected_even_for_matching_node_version(self):
        with patch('harness_runtime.subprocess.check_output', side_effect=[
            'v24.22.1\n', 'node:\n\t/opt/homebrew/lib/libnode.dylib (compatibility version 0)\n']):
            with self.assertRaisesRegex(ValueError, 'node_external_library'):
                verify_node('/fixture/node', '24.22.1', platform='darwin-arm64')

if __name__ == '__main__': unittest.main()
