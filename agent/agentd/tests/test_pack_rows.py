from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character import pack_rows


class PackRowsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.character = Path(self.tmp.name)/'character'
        (self.character/'interaction').mkdir(parents=True); (self.character/'interaction/a.json').write_text('{}', encoding='utf-8')
        (self.character/'animation').mkdir(); (self.character/'animation/palette-contract.json').write_text('{}', encoding='utf-8')
        self.pack = dict(animation=dict(palette_contract=dict(file='animation/palette-contract.json'), data=[]),
                         interaction=dict(data=[dict(file='interaction/a.json'), dict(file='interaction/gone.json'),
                                                dict(file='interaction/../../outside.json')]))

    def tearDown(self):self.tmp.cleanup()

    def test_find_and_need_resolve_listed_entries_from_the_package_root(self):
        self.assertEqual(pack_rows.find(self.character, self.pack, 'interaction', 'a.json'), self.character/'interaction/a.json')
        self.assertIsNone(pack_rows.find(self.character, self.pack, 'interaction', 'b.json'))
        with self.assertRaisesRegex(ValueError, 'pack_row_missing:interaction/b.json'):pack_rows.need(self.character, self.pack, 'interaction', 'b.json')
        with self.assertRaisesRegex(ValueError, 'pack_file_missing:interaction/gone.json'):pack_rows.find(self.character, self.pack, 'interaction', 'gone.json')
        with self.assertRaisesRegex(ValueError, r'pack_file_escapes:interaction/\.\./\.\./outside.json'):
            pack_rows.resolve(self.character, 'interaction/../../outside.json')

    def test_resolve_rejects_drive_names(self):
        for name in ('C:/x.json', 'C:x.json', 'interaction//a.json', 'interaction/./a.json'):
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'pack_file_escapes:'):
                pack_rows.resolve(self.character, name)

    @unittest.skipIf(sys.platform == 'win32', 'creating a symlink needs a privilege Windows does not give by default')
    def test_resolve_rejects_a_link_out_of_a_directory_root(self):
        (Path(self.tmp.name)/'outside.json').write_text('{}', encoding='utf-8')
        (self.character/'animation/link.json').symlink_to(Path(self.tmp.name)/'outside.json')
        with self.assertRaisesRegex(ValueError, 'pack_file_escapes:animation/link.json'):
            pack_rows.resolve(self.character, 'animation/link.json')


if __name__ == '__main__':
    unittest.main()
