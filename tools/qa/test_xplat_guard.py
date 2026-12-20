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

    def test_clean(self):
        self.add('a/b.txt')
        self.assertEqual(self.reasons(), [])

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

    def test_attributes_need_an_eol_rule(self):
        (self.root / '.gitattributes').write_text('*.png binary\n', encoding='utf-8')
        self.assertEqual(self.reasons(), ['.gitattributes: no eol rule'])
        (self.root / '.gitattributes').unlink()
        self.assertEqual(self.reasons(), ['.gitattributes: missing'])

    def test_electron_common_imports(self):
        self.source('app/electron/src/common/a.ts', "import { app } from 'electron';\n")
        self.source('app/electron/src/common/b.ts', 'export { join } from "node:path";\n')
        self.source('app/electron/src/common/c.ts', "const m = await import('electron/main');\n")
        self.source('app/electron/src/common/d.ts', "import ops from './ops.ts';\nimport x from 'electron-like';\n")
        self.source('app/electron/src/main/e.ts', "import { app } from 'electron';\nimport fs from 'node:fs';\n")
        self.assertEqual(self.reasons(), [
            "app/electron/src/common/a.ts: src/common imports 'electron'",
            "app/electron/src/common/b.ts: src/common imports 'node:path'",
            "app/electron/src/common/c.ts: src/common imports 'electron/main'",
        ])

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

    def test_electron_process_platform(self):
        self.source('app/electron/src/main/platform/index.ts', "export const mac = process.platform === 'darwin';\n")
        self.source('app/electron/src/main/index.ts', "if (process.platform === 'win32') {}\n")
        self.source('app/electron/src/main/platform/screens.ts', '// picks one by process.platform\n')
        self.source('app/electron/src/preload/index.ts', 'const p = process.platform;\n')
        self.source('web/src/x.ts', 'const p = process.platform;\n')
        self.assertEqual(self.reasons(), [
            "app/electron/src/main/index.ts: names a platform ('win32') outside src/main/platform/",
            'app/electron/src/main/index.ts: reads process.platform outside src/main/platform/index.ts',
            'app/electron/src/main/platform/screens.ts: reads process.platform outside src/main/platform/index.ts',
            'app/electron/src/preload/index.ts: reads process.platform outside src/main/platform/index.ts',
        ])

    def test_electron_platform_names_stay_in_the_platform_layer(self):
        self.source('app/electron/src/main/platform/jump.ts', "if (platform === 'win32') {}\n")
        self.source('app/electron/src/main/ops/x.ts', "if (shellPlatform() === 'darwin') {}\n")
        self.source('app/electron/src/common/y.ts', 'const p = platform !== "win32";\n')
        self.assertEqual(self.reasons(), [
            "app/electron/src/common/y.ts: names a platform ('win32') outside src/main/platform/",
            "app/electron/src/main/ops/x.ts: names a platform ('darwin') outside src/main/platform/"])

    def test_agentd_platform_tests_only_go_down(self):
        limited = 'agent/agentd/codex_hook_forward.py'
        self.source(limited, "if sys.platform == 'darwin': pass\nif os.name == 'nt': pass\n")
        self.source('agent/agentd/infra/platform/__init__.py', 'W = sys.platform == "win32"\n' * 5)
        self.source('agent/agentd/tests/test_x.py', 'if os.name == "nt": pass\n')
        self.source('agent/agentd/x_test_helper.txt', 'os.name\n')
        self.assertEqual(self.reasons(), [])
        self.source(limited, "if sys.platform == 'darwin': pass\nif os.name == 'nt': pass\nplatform.system()\n")
        self.source('agent/agentd/new_module.py', 'WINDOWS = os.name == "nt"\n')
        self.assertEqual([r.split(' (')[0] for r in self.reasons()], [
            'agent/agentd/codex_hook_forward.py: 3 operating-system tests',
            'agent/agentd/new_module.py: 1 operating-system tests',
        ])
        self.assertIn('limit 0; use agent/agentd/infra/platform/', self.reasons()[1])

    def test_qa_python_files_require_explicit_encoding(self):
        self.source('tools/qa/good.py', (
            "import io, tarfile, wave\n"
            "from pathlib import Path\n"
            "open('a.txt', 'r', encoding='utf-8')\n"
            "open('a.bin', 'rb')\n"
            "io.open('a.txt', 'w', encoding='utf-8')\n"
            "Path('a.txt').open('a', encoding='utf-8')\n"
            "Path('a.bin').open('wb')\n"
            "Path('a.txt').read_text(encoding='utf-8')\n"
            "Path('a.txt').write_text('hi', encoding='utf-8')\n"
            "wave.open('a.wav', 'rb')\n"
            "tarfile.open('a.tar')\n"
        ))
        self.source('tools/qa/bad.py', (
            "from pathlib import Path\n"
            "open('a.txt')\n"
            "open('a.txt', 'w')\n"
            "Path('a.txt').open('a')\n"
            "Path('a.txt').read_text()\n"
            "Path('a.txt').write_text('hi')\n"
        ))
        self.assertEqual(self.reasons(), [
            'tools/qa/bad.py: line 2: open() without encoding=',
            'tools/qa/bad.py: line 3: open() without encoding=',
            'tools/qa/bad.py: line 4: .open() without encoding=',
            'tools/qa/bad.py: line 5: .read_text() without encoding=',
            'tools/qa/bad.py: line 6: .write_text() without encoding=',
        ])

    def test_encoding_rule_covers_dev_release_and_platform_tools(self):
        for folder in ('tools/dev', 'tools/release', 'tools/platform'):
            self.source(f'{folder}/bad.py', "open('a.txt')\n")
        self.source('tools/release/art.py', "from PIL import Image\nImage.open('a.png')\n")
        self.source('tools/other/bad.py', "open('a.txt')\n")
        self.assertEqual(self.reasons(), [
            'tools/dev/bad.py: line 1: open() without encoding=',
            'tools/platform/bad.py: line 1: open() without encoding=',
            'tools/release/bad.py: line 1: open() without encoding=',
        ])

    def test_cli_exit_code(self):
        self.add('aux.txt')
        run = subprocess.run([sys.executable, '-I', str(REPO / 'tools/qa/xplat_guard.py'), str(self.root)],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn('aux.txt: Windows reserved name', run.stdout)


if __name__ == '__main__':
    unittest.main()
