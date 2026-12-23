from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character import pack_rows
from support import link_file


class PackRowsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.character = Path(self.tmp.name)/'character'
        (self.character/'animation').mkdir(parents=True)

    def tearDown(self):self.tmp.cleanup()

    def test_resolve_rejects_drive_names(self):
        for name in ('C:/x.json', 'C:x.json', 'interaction//a.json', 'interaction/./a.json'):
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'pack_file_escapes:'):
                pack_rows.resolve(self.character, name)

    def test_resolve_rejects_a_link_out_of_a_directory_root(self):
        (Path(self.tmp.name)/'outside.json').write_text('{}', encoding='utf-8')
        link_file(self, self.character/'animation/link.json', Path(self.tmp.name)/'outside.json')
        with self.assertRaisesRegex(ValueError, 'pack_file_escapes:animation/link.json'):
            pack_rows.resolve(self.character, 'animation/link.json')


if __name__ == '__main__':
    unittest.main()
