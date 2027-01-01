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

    def test_what_the_finder_writes_in_a_profile_directory_is_no_content(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, AAC_RELEASE_PROFILE=''):
            root = Path(tmp)
            for relative in ('art/brand/emblem.png', 'art/.DS_Store', 'art/brand/.DS_Store'):
                (root / relative).parent.mkdir(parents=True, exist_ok=True); (root / relative).touch()
            profile = root / 'private/release/release.json'; profile.parent.mkdir(parents=True)
            profile.write_text(json.dumps(dict(ui_art='art')), encoding='utf-8')
            self.assertEqual(list(source_fingerprint.profile_inputs(root)), [source_fingerprint.PROFILE_KEY, '@ui-art/brand/emblem.png'])

    def test_the_data_a_renderer_source_includes_ships_with_it(self):
        for name in ('room_files.c', 'room.pack'):
            self.assertTrue(source_fingerprint.shipping_path(f'{source_fingerprint.RENDERER}/core/room/{name}'), name)

    def test_the_types_a_type_check_writes_leave_the_fingerprint_as_it_was(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relative in (*source_fingerprint.EXTRA_FILES, 'protocol/i18n/en/chat.json'):
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).touch()
            before = source_fingerprint.compute(root)
            self.assertIn('protocol/i18n/en/chat.json', before[0])
            (root / 'protocol/i18n/resources.d.ts').write_text('made', encoding='utf-8')
            self.assertEqual(source_fingerprint.compute(root), before)


if __name__ == '__main__':
    unittest.main()
