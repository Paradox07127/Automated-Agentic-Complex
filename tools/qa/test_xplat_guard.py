"""xplat_guard.py against throwaway git repos."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import xplat_guard


class Guard(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        (self.root / '.gitattributes').write_text('* text=auto eol=lf\n', encoding='utf-8')

    def add(self, rel, text='x\n'):
        # Index-only, so names that collide or are illegal on this filesystem still work.
        blob = subprocess.run(['git', 'hash-object', '-w', '--stdin'], cwd=self.root, input=text,
                              capture_output=True, text=True, check=True).stdout.strip()
        subprocess.run(['git', 'update-index', '--add', '--cacheinfo', f'100644,{blob},{rel}'],
                       cwd=self.root, check=True)

    def source(self, relative, text):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def test_names_windows_cannot_hold(self):
        bad = {'a/Readme.md': 'differs only by case', 'a/README.md': 'differs only by case', 'a/con.txt': 'reserved',
               'NUL': 'reserved', 'x/Com3/y.py': 'reserved', 'a/b?c.txt': '', 'a/d:e': '', 'a/b.': '', 'c /d.txt': '',
               'a/' + 'x' * 200 + '.txt': 'longer than'}
        for name in bad:
            self.add(name)
        found = dict(xplat_guard.violations(self.root))
        self.assertEqual(set(found), set(bad))
        for name, reason in bad.items():
            self.assertIn(reason, found[name])

    def test_windows_child_process_output_has_an_explicit_encoding(self):
        self.source('agent/runner.py', 'subprocess.run(argv, text=True)\n')
        self.source('agent/loader.py', "data = Path(name).read_text(encoding='utf-8')\n")
        self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], ['agent/runner.py'])


if __name__ == '__main__':
    unittest.main()
