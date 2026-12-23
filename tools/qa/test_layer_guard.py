"""layer_guard.py against small throwaway trees, one per rule, and against this checkout."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
GUARD = REPO / 'tools/qa/layer_guard.py'


class LayerGuard(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        self.source('agent/agentd/infra/__init__.py', '')
        self.source('agent/agentd/live/turn.py', '')
        self.source('agent/agentd/sessions/registry.py', '')
        self.source('agent/agentd/character/__init__.py', '')

    def source(self, relative, text):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def run_guard(self):
        run = subprocess.run([sys.executable, '-I', str(GUARD), str(self.root)], capture_output=True, text=True,
                             encoding='utf-8')
        return run.returncode, run.stdout.splitlines()

    def assertFlags(self, *starts):
        code, lines = self.run_guard()
        self.assertEqual(code, 1, lines)
        self.assertEqual([line for line in lines if line.startswith('LAYER ')], [
            next(line for line in lines if line.startswith(start)) for start in starts])
        self.assertTrue(lines[-1].startswith(f'LAYER-GUARD FAIL: {len(starts)} violations'), lines[-1])

    def test_common_imports_neither_main_nor_preload(self):
        self.source('app/electron/src/common/a.ts',
                    "// import { x } from '../main/commented.ts';\n"
                    "import type { Op } from '../main/helper/ops.ts';\n"
                    "export { y } from '../preload/bridge.ts';\nimport { z } from './json.ts';\n")
        self.assertFlags(
            "LAYER app/electron/src/common/a.ts:2 imports ../main/helper/ops.ts: src/common is shared by main and "
            "preload and imports neither. Move the shared type into src/common",
            'LAYER app/electron/src/common/a.ts:3 imports ../preload/bridge.ts: src/common is shared')

    def test_preload_does_not_import_main(self):
        self.source('app/electron/src/preload/index.ts',
                    "const a = require('../main/x.ts');\nconst b = await import(\n  '../common/ok.ts');\n")
        self.assertFlags('LAYER app/electron/src/preload/index.ts:1 imports ../main/x.ts: src/preload runs in the '
                         'renderer and does not import src/main. Move the shared piece into src/common')

    def test_imports_are_read_across_lines_and_not_from_strings_comments_or_regular_expressions(self):
        self.source('app/electron/src/common/b.ts',
                    "import\n  * as api from \"../main/api.ts\";\n"
                    "const s = \"import x from '../main/in-string.ts'\"; // import y from '../main/in-comment.ts'\n"
                    "/* import z from\n   '../main/in-block.ts' */ const r = /['\"`]/g, half = 1 / 2;\n"
                    "const t = `${s.replace(r, '`')} import w from '../main/in-template.ts'`;\n"
                    "const m = await import(`../main/template.ts`);\nimport { ok } from './json.ts';\n")
        self.assertFlags('LAYER app/electron/src/common/b.ts:2 imports ../main/api.ts: src/common is shared',
                         'LAYER app/electron/src/common/b.ts:7 imports ../main/template.ts: src/common is shared')

    def test_infra_imports_only_infra_stdlib_and_third_party(self):
        self.source('agent/agentd/infra/paths.py', 'import os\nimport httpx\nimport fsutil\nfrom infra import store\n'
                                                   'def later():\n    from character import x\n')
        self.assertFlags('LAYER agent/agentd/infra/paths.py:6 imports character: infra imports no other agentd package')

    def test_core_does_not_import_the_edge(self):
        self.source('agent/agentd/character/signals.py', 'from sessions.registry import get\nimport live.turn\n')
        self.source('agent/agentd/daemon/wiring.py', 'from sessions.registry import get\n')
        self.assertFlags(
            'LAYER agent/agentd/character/signals.py:1 imports sessions.registry: core packages',
            'LAYER agent/agentd/character/signals.py:2 imports live.turn: core packages (brain, observation, character, '
            'voice, infra) do not import live, sessions, character_agent or tool_gateway. Have the caller')

    def test_infra_importing_the_edge_is_reported_once(self):
        self.source('agent/agentd/infra/store.py', 'from live import turn\n')
        self.assertFlags('LAYER agent/agentd/infra/store.py:1 imports live: infra imports no other agentd package, '
                         'only the standard library and third-party packages. Pass the value in from the caller')

    def test_relative_imports_only_in_the_harness(self):
        self.source('agent/agentd/character/thoughts.py', 'from . import signals\n')
        self.source('agent/agentd/character_agent/harness/run.py', 'from .transport import send\n')
        self.assertFlags('LAYER agent/agentd/character/thoughts.py:1 imports .: agentd imports absolutely outside '
                         'character_agent/harness/. Write it from the agentd root, as in from character... import X')

    def test_allowed_exceptions_pass_and_a_stale_one_fails(self):
        self.source('agent/agentd/character/signals.py', 'from sessions.registry import get\nfrom sessions import x\n')
        allow = ['agent/agentd/character/signals.py -> sessions']
        self.source('tools/qa/layer_guard_allow.json', json.dumps({'allow': allow}))
        code, lines = self.run_guard()
        self.assertEqual((code, lines[-1]), (0, 'LAYER-GUARD PASS: 0 violations; 5 files, 2 imports, 1 allowed exceptions'))
        allow.append('agent/agentd/observation/gone.py -> live')
        self.source('tools/qa/layer_guard_allow.json', json.dumps({'allow': allow}))
        self.assertFlags('LAYER tools/qa/layer_guard_allow.json lists "agent/agentd/observation/gone.py -> live", '
                         'which the code no longer does: delete that entry.')

    def test_this_checkout_is_clean(self):
        run = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertTrue(run.stdout.startswith('LAYER-GUARD PASS: 0 violations;'), run.stdout)


if __name__ == '__main__':
    unittest.main()
