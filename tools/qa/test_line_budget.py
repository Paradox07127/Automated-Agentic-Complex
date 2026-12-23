"""line_budget.py against a throwaway git repo, and this checkout against its own budget."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / 'tools/qa/line_budget.py'


class LineBudget(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        for folder in ('app/electron/src', 'tools/qa'):
            (self.root / folder).mkdir(parents=True)
        (self.root / 'app/electron/src/page.ts').write_text('a\nb\nc\n', encoding='utf-8')

    def test_only_a_count_within_a_budget_whose_raise_has_a_reason_passes(self):
        raised = [{'area': 'app/electron', 'kind': 'product', 'from': 2, 'to': 3, 'why': 'the settings page moved here'}]
        for budget, reasons, code in ((2, [], 1), (5, raised, 1), (3, raised, 0)):
            with self.subTest(budget=budget):
                (self.root / 'tools/qa/line_budget.json').write_text(
                    json.dumps({'app/electron': {'product': budget}, 'raised': reasons}), encoding='utf-8')
                run = subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.root)], capture_output=True, text=True, encoding='utf-8')
                self.assertEqual(run.returncode, code, run.stdout)

    def test_this_checkout_is_within_budget(self):
        run = subprocess.run([sys.executable, '-I', str(SCRIPT)], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(run.returncode, 0, run.stdout)


if __name__ == '__main__':
    unittest.main()
