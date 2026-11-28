"""Every tracked test_*.py is run by some gate suite, or is on the allow list below with its reason."""
import fnmatch
import json
from pathlib import Path
import subprocess
import sys
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import gate

ALLOWED = {
    'motion/tests/test_lora.py': 'imports torch, which the motion-http suite python does not have',
}
# gate-selftest runs `unittest discover -s tools/qa -p 'test_g*.py'`; with another command it covers none of them.
SELFTEST_DISCOVER = "-m unittest discover -s \"$1/tools/qa\" -p 'test_g*.py'"


def covered_files(suites, repo):
    covered = set()
    if SELFTEST_DISCOVER in ' '.join(suites.get('gate-selftest', {}).get('run', [])):
        covered |= {p.relative_to(repo).as_posix() for p in (repo / 'tools/qa').glob('test_g*.py')}
    for suite in suites.values():
        if 'modules' in suite:
            for _, directory, name in gate.module_names(suite, {'repo': repo}):
                covered.add((directory / name).relative_to(repo).as_posix())
    return covered


def unplaced(tracked, suites, repo, allowed):
    covered = covered_files(suites, repo)
    return sorted(f for f in tracked if fnmatch.fnmatch(Path(f).name, 'test_*.py') and f not in covered and f not in allowed)


class SuiteCoverageTest(unittest.TestCase):
    def test_without_the_gate_selftest_suite_its_files_are_unplaced(self):
        suites = json.loads((REPO / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites']
        del suites['gate-selftest']
        self.assertIn('tools/qa/test_gate_cache.py', unplaced(['tools/qa/test_gate_cache.py'], suites, REPO, ALLOWED))

    def test_every_tracked_test_file_has_a_suite(self):
        suites = json.loads((REPO / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites']
        tracked = subprocess.run(['git', 'ls-files', '-z'], cwd=REPO, capture_output=True, text=True, check=True).stdout.split('\0')
        self.assertEqual(unplaced(tracked, suites, REPO, ALLOWED), [])

    def test_helper_reports_a_file_no_suite_runs(self):
        suites = {'s': {'modules': {'dirs': ['tools/qa'], 'patterns': ['test_gate_cache.py']}}}
        tracked = ['tools/qa/test_gate_cache.py', 'tools/qa/test_orphan.py', 'tools/qa/helper.py']
        self.assertEqual(unplaced(tracked, suites, REPO, {}), ['tools/qa/test_orphan.py'])
        self.assertEqual(unplaced(tracked, suites, REPO, {'tools/qa/test_orphan.py': 'reason'}), [])


if __name__ == '__main__':
    unittest.main()
