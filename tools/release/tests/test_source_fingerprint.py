import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import source_fingerprint


class SourceFingerprintTests(unittest.TestCase):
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

    def test_the_shipped_mocap_code_docs_protocol_and_renderer_library_files_enter_the_fingerprint(self):
        # host-common compiles meshoptimizer from its third_party/, and the agentd component ships its licence.
        shipped = ('private/renderer/common/third_party/meshoptimizer/simplifier.cpp',
                   'private/renderer/common/third_party/meshoptimizer/LICENSE.md', 'mocap/server.py', 'docs/manual/start/a.md', 'docs/manual/index.json', 'docs/guides/x.md', 'docs/product.md',
                   'docs/product.en.md', 'docs/troubleshooting.md', 'docs/troubleshooting.en.md',
                   'docs/guides/build/x.md', 'docs/manual/dist/a.md', 'docs/manual/tests/index.json',
                   'docs/notices/2026-12-20-zero-deploy.md', 'docs/images/voice-settings.webp',
                   'protocol/errors/errors.json', 'protocol/errors/errors.generated.ts', 'protocol/plugins/plugins.generated.mts',
                   'protocol/settings/quality.mts', 'protocol/settings/settings.generated.mts',
                   'protocol/C6-agentd-api/schemas/schedules.json', 'protocol/ids.json', 'protocol/C12-platform-helper/ops.json')
        unshipped = ('mocap/tests/test_server.py', 'mocap/setup_mac.py', 'mocap/requirements-mac.lock', 'docs/manual/a.png',
                     'docs/guides/build/a.png', 'docs/development.md', 'protocol/C12-platform-helper/validate.py')
        for path in shipped:
            with self.subTest(path=path): self.assertTrue(source_fingerprint.shipping_path(path))
        for path in unshipped:
            with self.subTest(path=path): self.assertFalse(source_fingerprint.shipping_path(path))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relative in (*source_fingerprint.EXTRA_FILES, *shipped, *unshipped):
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).touch()
            with patch.dict(os.environ, AAC_RELEASE_PROFILE=''):
                for path in shipped:
                    with self.subTest(path=path):
                        first = source_fingerprint.compute(root)[1]
                        (root / path).write_text(path, encoding='utf-8')
                        self.assertNotEqual(source_fingerprint.compute(root)[1], first)
                for path in unshipped:
                    with self.subTest(path=path):
                        first = source_fingerprint.compute(root)[1]
                        (root / path).write_text(path, encoding='utf-8')
                        self.assertEqual(source_fingerprint.compute(root)[1], first)


if __name__ == '__main__':
    unittest.main()
