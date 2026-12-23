"""NOTICE names every third-party component the packaging ships or downloads."""
from pathlib import Path
import sys
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import check_notice


class NoticeTest(unittest.TestCase):
    def test_the_notice_lists_every_component(self):
        self.assertEqual(check_notice.missing((REPO / 'NOTICE').read_text(encoding='utf-8')), [])

    def test_a_dropped_entry_is_missing(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8')
        entry = '  isbot. Unlicense.\n'
        self.assertIn(entry, text)
        self.assertIn('isbot', str(check_notice.missing(text.replace(entry, ''))))


if __name__ == '__main__':
    unittest.main()
