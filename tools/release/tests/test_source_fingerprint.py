import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import source_fingerprint


class SourceFingerprintTests(unittest.TestCase):
    def test_compute_hashes_the_shipping_files_and_nothing_else(self):
        # One file per rule: a scope, a file vite copies whole from web/public, the renderer libraries and
        # a single extra file the app ships (the browser host beside agentd, the vendored ufbx license).
        inside = ['agent/agentd/server.py', 'agent/agentd/notes.bin', 'web/src/main.tsx', 'web/public/tests/sample.txt',
                  'protocol/ui-bridge/routes.json', 'app/electron/src/main/index.ts', 'app/helpers/mac/Package.swift',
                  'app/packaging/entitlements/main.plist', 'private/renderer/core/src/deform.cpp',
                  'characters/agentic_complex_build/motion_import/native/UFBX-LICENSE']
        outside = ['agent/agentd/__pycache__/server.py', 'agent/agentd/tests/test_server.py', 'agent/agentd/.DS_Store',
                   'web/node_modules/pkg/index.ts', 'web/tests/unit/main.test.ts', 'web/public/.DS_Store',
                   'characters/dist/out.json', 'app/Tests/Probe.swift', 'app/electron/test/config.test.ts',
                   'app/helpers/mac/.build/release/main.swift', 'private/renderer/core/tests/deform_tests.cpp',
                   'elsewhere/linked.py']
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relative in inside + outside + source_fingerprint.EXTRA_FILES:
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).write_text('content of ' + relative, encoding='utf-8')
            os.symlink(root / 'elsewhere', root / 'agent/agentd/linked')
            os.symlink(root / 'missing.py', root / 'agent/agentd/broken.py')
            files, fingerprint = source_fingerprint.compute(root)
        expected = {relative: hashlib.sha256(('content of ' + relative).encode()).hexdigest()
                    for relative in inside + source_fingerprint.EXTRA_FILES}
        self.assertEqual(files, expected)
        self.assertEqual(fingerprint, hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest())

    def test_the_fingerprint_hashes_every_tracked_shipping_file_and_only_shipping_files(self):
        tracked = subprocess.run(['git', '-C', str(ROOT), 'ls-files', '-z'], check=True, capture_output=True,
                                 text=True, encoding='utf-8', errors='replace').stdout.split('\0')
        files = source_fingerprint.source_files(ROOT, profile_dirs=False)
        self.assertEqual(sorted(p for p in tracked if p and source_fingerprint.shipping_path(p) and p not in files), [])
        self.assertEqual(sorted(p for p in files if not p.startswith('@') and not source_fingerprint.shipping_path(p)), [])
        # The build downloads the previous release through it to make the delta package.
        self.assertTrue(source_fingerprint.shipping_path('tools/release/publish_github.py'))

    def test_breezes_lock_and_patches_ship_and_its_tests_do_not(self):
        # build_components.py builds and stages voice.breeze from them.
        for path in ('voice/breeze/lock.json', 'voice/breeze/patches/0004-breeze-server-token.patch'):
            self.assertTrue(source_fingerprint.shipping_path(path), path)
        self.assertFalse(source_fingerprint.shipping_path('voice/breeze/tests/test_server.py'))

    def test_selected_profile_content_changes_the_fingerprint(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'checkout'
            for relative in source_fingerprint.EXTRA_FILES:
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).touch()
            private = root / 'private/release/release.json'
            private.parent.mkdir(parents=True)
            external = Path(tmp) / 'electron.json'
            for profile in (private, external):
                with self.subTest(profile=profile.name), patch.dict(os.environ, AAC_RELEASE_PROFILE='' if profile == private else str(external)):
                    profile.write_text(json.dumps(dict(notary_keychain_profile='first')), encoding='utf-8')
                    first = source_fingerprint.compute(root)[1]
                    profile.write_text(json.dumps(dict(notary_keychain_profile='second')), encoding='utf-8')
                    self.assertNotEqual(first, source_fingerprint.compute(root)[1])

    def test_profile_dirs_false_leaves_out_the_profile_directories_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relative in source_fingerprint.EXTRA_FILES + ['.local/ui-art/common/tab.png']:
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).touch()
            profile = root / 'private/release/release.json'; profile.parent.mkdir(parents=True)
            profile.write_text(json.dumps(dict(ui_art='.local/ui-art')), encoding='utf-8')
            with patch.dict(os.environ, AAC_RELEASE_PROFILE=''):
                files = source_fingerprint.compute(root, profile_dirs=False)[0]
                self.assertIn(source_fingerprint.PROFILE_KEY, files)
                self.assertFalse([name for name in files if name.startswith('@ui-art/')])
                (root / '.local/ui-art/brand').mkdir(parents=True)
                (root / '.local/ui-art/brand/AppIcon.icns').touch()
                self.assertEqual(source_fingerprint.compute(root, profile_dirs=False)[0], files)
                self.assertEqual(set(source_fingerprint.compute(root)[0]) - set(files),
                                 {'@ui-art/common/tab.png', '@ui-art/brand/AppIcon.icns'})

    def test_the_profile_props_file_enters_the_fingerprint_by_its_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relative in source_fingerprint.EXTRA_FILES:
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).touch()
            props = root / '.local/props/cardtable.acchar'; props.parent.mkdir(parents=True); props.write_bytes(b'one')
            profile = root / 'private/release/release.json'; profile.parent.mkdir(parents=True)
            profile.write_text(json.dumps(dict(props='.local/props/cardtable.acchar')), encoding='utf-8')
            with patch.dict(os.environ, AAC_RELEASE_PROFILE=''):
                first = source_fingerprint.compute(root)
                self.assertEqual(first[0]['@props/cardtable.acchar'], source_fingerprint.digest(props))
                props.write_bytes(b'two')
                self.assertNotEqual(source_fingerprint.compute(root)[1], first[1])


if __name__ == '__main__':
    unittest.main()
