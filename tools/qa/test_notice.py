"""NOTICE names every third-party component the packaging ships or downloads."""
import contextlib
import io
from pathlib import Path
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import check_notice


def run(text):
    """check_notice's exit code and output on a NOTICE with text."""
    with tempfile.TemporaryDirectory() as directory:
        notice = Path(directory) / 'NOTICE'
        notice.write_text(text, encoding='utf-8')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = check_notice.main(['--notice', str(notice)])
    return code, out.getvalue()


class NoticeTest(unittest.TestCase):
    def test_the_notice_lists_every_component(self):
        self.assertEqual(check_notice.missing((REPO / 'NOTICE').read_text(encoding='utf-8')), [])

    def test_a_dropped_entry_fails_until_it_is_back(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8')
        # A package in a comma list and a weights file the motion capture component carries.
        for entry, name in (('  isbot. Unlicense.\n', 'isbot'), ('  mhr-body.onnx (https://huggingface.co/momolesang/InstantHMR). SAM License.\n', 'mhr-body.onnx')):
            with self.subTest(name=name):
                self.assertIn(entry, text)
                code, out = run(text.replace(entry, ''))
                self.assertEqual(code, 1)
                self.assertIn(name, out)
                self.assertEqual(run(text), (0, 'CHECK-NOTICE PASS\n'))


if __name__ == '__main__':
    unittest.main()
