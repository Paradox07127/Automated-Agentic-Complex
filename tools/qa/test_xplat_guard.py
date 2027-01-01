"""xplat_guard.py against throwaway git repos."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import xplat_guard


class Guard(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        (self.root / '.gitattributes').write_text('* text=auto eol=lf\n', encoding='utf-8')

    def source(self, relative, text):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def test_names_windows_cannot_hold(self):
        bad = {'a/Readme.md': 'differs only by case', 'a/README.md': 'differs only by case', 'a/con.txt': 'reserved',
               'NUL': 'reserved', 'x/Com3/y.py': 'reserved',
               'x/COM\u00b9.txt': 'reserved', 'x/conout$': 'reserved', 'b\\c.ts': 'illegal', 'a/b?c.txt': '', 'a/d:e': '', 'a/b.': '', 'c /d.txt': '',
               'a/' + 'x' * 200 + '.txt': 'longer than'}
        # Git for Windows rejects reserved names even in an index-only update.
        with patch.object(xplat_guard, 'ls_files', return_value=list(bad)):
            found = dict(xplat_guard.violations(self.root))
        self.assertEqual(set(found), set(bad))
        for name, reason in bad.items():
            self.assertIn(reason, found[name])

    def test_folders_that_differ_only_by_case(self):
        for paths, found in ((['Source/one.ts', 'source/two.ts', 'source/six.ts'], ['Source', 'source']),
                             (['A/x', 'a'], ['A', 'a'])):
            with self.subTest(paths), patch.object(xplat_guard, 'ls_files', return_value=paths):
                self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], found)

    def test_the_line_ending_rule_is_the_one_for_every_file(self):
        for text in ('# * text=auto eol=lf\n', '* text=auto\n*.ps1 text eol=crlf\n'):
            self.source('.gitattributes', text)
            self.assertEqual(xplat_guard.violations(self.root), [('.gitattributes', 'no eol rule for *')])

    def test_windows_child_process_output_has_an_explicit_encoding(self):
        self.source('agent/runner.py', 'subprocess.run(argv, text=True)\n')
        self.source('agent/loader.py', "data = Path(name).read_text(encoding='utf-8')\n")
        self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], ['agent/runner.py'])

    def test_the_tests_of_the_host_and_release_tools_name_their_encodings_too(self):
        checked = ['private/remote/runner.py', 'private/remote/test_runner.py', 'tools/dev/live/test_run.py', 'tools/release/tests/fakes.py']
        for path in (*checked, 'agent/agentd/tests/test_loader.py'):
            self.source(path, 'subprocess.run(argv, text=True, **options)\n')
        self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], checked)

    def test_a_browser_profile_does_not_try_the_account(self):
        start = "subprocess.Popen([chrome, f'--user-data" + "-dir={folder}'])\n"
        self.source('tools/dev/bad.py', start)
        self.source('tools/dev/good.py', 'folder = windows.new_profile(folder)\n' + start)
        self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], ['tools/dev/bad.py'])


if __name__ == '__main__':
    unittest.main()
