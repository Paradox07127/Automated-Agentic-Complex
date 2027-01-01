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

    def test_a_missing_motion_package_or_model_is_reported(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8')
        omitted = {'einx', 'nv-tlabs/ardy', 'Iridium-193/Multilingual-kimodo'}
        for name in omitted:
            text = text.replace(name, '')
        self.assertEqual({name for _, name in check_notice.missing(text)}, omitted)

    def test_a_longer_name_does_not_stand_for_a_component(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8').replace('cmudict', 'cmudict.extra')
        self.assertEqual({name for _, name in check_notice.missing(text)}, {'cmudict'})


if __name__ == '__main__':
    unittest.main()
