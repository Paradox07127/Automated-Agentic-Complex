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

    def test_the_runtimes_native_libraries_and_text_frontend_parts_are_checked(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8')
        dropped = {
            'Electron': ['  Electron. MIT. It includes Chromium and other components under their own licences, listed in the\n'
                         '  LICENSES.chromium.html file of the Electron distribution.\n'],
            'Node.js': ['  Node.js. MIT, with bundled components under their own licences (the LICENSE file of the Node.js '
                        'distribution).\n'],
            'ufbx': ['ufbx (c) 2020 Samuli Raivio. MIT or public domain.\n  characters/agentic_complex_build/motion_import/'
                     'native/ufbx.c, ufbx.h; licence in UFBX-LICENSE beside them.\n'],
            'bc7enc': ['bc7enc (c) 2020 Richard Geldreich, Jr. MIT or public domain.\n  characters/agentic_complex_build/'
                       'model_import/native/bc7enc.c, bc7enc.h; licence in BC7ENC-LICENSE beside them.\n'],
            'G2PW': ['  G2PW, its code. Apache-2.0.\n', '  g2pW.onnx in it: G2PW\'s model. Apache-2.0.\n'],
            'cmudict': ['nltk_data cmudict: use unrestricted; its authors ask that\n    redistributions acknowledge its origin, '
                        'the CMU Pronouncing Dictionary of Carnegie Mellon University.\n'],
        }
        for name, entries in dropped.items():
            with self.subTest(name=name):
                changed = text
                for entry in entries:
                    self.assertIn(entry, changed)
                    changed = changed.replace(entry, '')
                code, out = run(changed)
                self.assertEqual(code, 1)
                self.assertIn(f'  {name}  (', out)
        self.assertEqual(run(text), (0, 'CHECK-NOTICE PASS\n'))

    def test_a_longer_name_or_another_spelling_does_not_stand_for_a_component(self):
        text = (REPO / 'NOTICE').read_text(encoding='utf-8')
        entry = '  gsv.cpp, llama.cpp and ggml (their texts gsv.cpp-MIT.txt, ggml-llama.cpp-MIT.txt and ggml-MIT.txt).'
        self.assertIn(entry, text)
        # Each is left only inside ggml-llama.cpp.
        for left, name in (('  gsv.cpp, llama.cpp (their texts gsv.cpp-MIT.txt and ggml-llama.cpp-MIT.txt).', 'ggml'),
                           ('  gsv.cpp and ggml (their texts gsv.cpp-MIT.txt, ggml-llama.cpp-MIT.txt and ggml-MIT.txt).',
                            'llama.cpp')):
            with self.subTest(name=name):
                code, out = run(text.replace(entry, left))
                self.assertEqual(code, 1)
                self.assertIn(f'  {name}  (voice/', out)
        # npm names are compared as written; Python's are compared normalized, as pip does.
        self.assertIn('  react, react-dom, scheduler', text)
        code, out = run(text.replace('  react, react-dom, scheduler', '  react, react_dom, scheduler'))
        self.assertEqual(code, 1)
        self.assertIn('  react-dom  (web/package-lock.json)', out)
        self.assertIn(' pydantic_core, PyJWT,', text)
        self.assertEqual(run(text.replace(' pydantic_core, PyJWT,', ' pydantic-core, pyjwt,')), (0, 'CHECK-NOTICE PASS\n'))


if __name__ == '__main__':
    unittest.main()
