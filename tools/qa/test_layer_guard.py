"""layer_guard.py against a throwaway tree that breaks its rules, and against this checkout."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
GUARD = REPO / 'tools/qa/layer_guard.py'
sys.path.insert(0, str(GUARD.parent))
import layer_guard


class LayerGuard(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)

    def source(self, relative, text):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def test_an_import_across_layers_fails(self):
        bad = {'app/electron/src/common/a.ts': "import type { Op } from '../main/helper/ops.ts';\n",
               'app/electron/src/common/b.ts': "import { app } from 'electron';\n",
               'app/electron/src/common/c.ts': "import fs from 'node:fs';\n",
               'app/electron/src/main/d.ts': "const mac = process.platform === 'darwin';\n",
               'app/electron/src/preload/index.ts': "const a = require('../main/x.ts');\n",
               'agent/agentd/infra/store.py': 'from live import turn\n',
               'agent/agentd/character/signals.py': 'from sessions.registry import get\n'}
        for path, text in {**bad, 'agent/agentd/live/turn.py': '', 'agent/agentd/sessions/registry.py': '',
                           'app/electron/src/main/platform/index.ts': "export const mac = process.platform === 'darwin';\n",
                           'app/electron/src/main/fs.ts': "// process.platform\nimport fs from 'node:fs';\n",
                           'agent/agentd/daemon/wiring.py': 'from sessions.registry import get\n'}.items():
            self.source(path, text)
        self.assertEqual({found[0] for found in layer_guard.violations(self.root)[0]}, set(bad))

    def test_this_checkout_is_clean(self):
        run = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(run.returncode, 0, run.stdout)


if __name__ == '__main__':
    unittest.main()
