"""xplat_guard.py against throwaway git repos, one per violation class."""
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

    def reasons(self):
        return [f'{p}: {r}' for p, r in xplat_guard.violations(self.root)]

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

    def test_layer_rules_read_unstaged_and_untracked_sources(self):
        directory = self.root / 'app/electron/src/common'
        directory.mkdir(parents=True)
        self.add('app/electron/src/common/a.ts', 'export const value = 1;')
        self.add('app/electron/src/common/deleted.ts', "import 'electron';")
        (directory / 'a.ts').write_text("import 'node:path';", encoding='utf-8')
        (directory / 'new.ts').write_text("import 'electron';", encoding='utf-8')
        (directory / '.gitignore').write_text('ignored.ts\n', encoding='utf-8')
        (directory / 'ignored.ts').write_text("import 'electron';", encoding='utf-8')
        self.assertEqual(self.reasons(), [
            "app/electron/src/common/a.ts: src/common imports 'node:path'",
            "app/electron/src/common/new.ts: src/common imports 'electron'",
        ])

    def test_windows_child_process_output_has_an_explicit_encoding(self):
        self.source('agent/runner.py', 'subprocess.run(argv, text=True)\n')
        self.source('agent/loader.py', "data = Path(name).read_text(encoding='utf-8')\n")
        self.assertEqual([path for path, _ in xplat_guard.violations(self.root)], ['agent/runner.py'])

    def test_encoding_rule_covers_dev_release_and_platform_tools(self):
        for folder in ('tools/dev', 'tools/release', 'tools/platform'):
            self.source(f'{folder}/bad.py', "open('a.txt')\n")
        self.source('tools/release/art.py', "from PIL import Image\nImage.open('a.png')\n")
        self.source('tools/other/bad.py', "open('a.txt')\n")
        self.assertEqual({p for p, _ in xplat_guard.violations(self.root)},
                         {'tools/dev/bad.py', 'tools/platform/bad.py', 'tools/release/bad.py'})

    def test_cli_exit_code(self):
        self.add('aux.txt')
        run = subprocess.run([sys.executable, '-I', str(REPO / 'tools/qa/xplat_guard.py'), str(self.root)],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn('aux.txt: Windows reserved name', run.stdout)


if __name__ == '__main__':
    unittest.main()
