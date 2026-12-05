"""Every tracked test_*.py is run by some gate suite, or is on the allow list below with its reason."""
import fnmatch
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import gate

ALLOWED = {}


def unplaced(tracked, suites, repo, allowed):
    covered = {(directory / name).relative_to(repo).as_posix() for suite in suites.values() if 'modules' in suite
               for _, directory, name in gate.module_names(suite, {'repo': repo})}
    return sorted(f for f in tracked if fnmatch.fnmatch(Path(f).name, 'test_*.py') and f not in covered and f not in allowed)


class SuiteCoverageTest(unittest.TestCase):
    def test_every_tracked_test_file_has_a_suite(self):
        suites = json.loads((REPO / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites']
        tracked = subprocess.run(['git', 'ls-files', '-z'], cwd=REPO, capture_output=True, text=True, check=True).stdout.split('\0')
        self.assertEqual(unplaced(tracked, suites, REPO, ALLOWED), [])

    @unittest.skipUnless((REPO / 'private/suites.json').exists(), 'a public checkout lacks the private suites')
    def test_every_tracked_private_test_file_has_a_suite(self):
        listed = subprocess.run(['git', '-C', str(REPO / 'private'), 'ls-files', '-z'], capture_output=True, text=True, check=True).stdout
        tracked = [Path('private', f).as_posix() for f in listed.split('\0') if f]
        self.assertEqual(unplaced(tracked, gate.load_suites()['suites'], REPO, ALLOWED), [])

    def test_a_suite_names_the_repo_files_its_tests_read_by_relative_path(self):
        # --changed and the result cache see only `paths`; a test reading '../../x' outside them goes stale silently.
        # Files the installer under test reads for it (install_hooks.py's imports) are not found here.
        runs = {'electron-unit': ['app/electron/test/', 'app/electron/src/'],
                'electron-unit-win': ['app/electron/test/', 'app/electron/src/'],
                'electron-e2e': ['app/electron/test/e2e-headless.test.ts', 'app/electron/src/'],
                'electron-e2e-win': ['app/electron/test/e2e-headless.test.ts', 'app/electron/src/'],
                'web-unit': ['web/tests/unit/', 'web/src/']}
        tracked = set(subprocess.run(['git', 'ls-files'], cwd=REPO, capture_output=True, text=True, check=True).stdout.split())
        literal = re.compile(r"""['"`]((?:\.\./)+[\w@.-][\w@./-]*)['"`]""")
        suites = gate.load_suites()['suites']
        for sid, roots in runs.items():
            if sid not in suites:  # defined in private/suites.json, which a public checkout lacks
                self.assertFalse((REPO / 'private/suites.json').exists(), sid)
                continue
            suite = suites[sid]
            for name in sorted(t for t in tracked if gate._under(t, roots) and t.endswith(('.ts', '.tsx', '.mjs'))):
                for ref in literal.findall((REPO / name).read_text()):
                    for base in (REPO / name).parent, REPO / suite['cwd']:
                        target = (base / ref).resolve()
                        if target.is_relative_to(REPO) and str(target.relative_to(REPO)) in tracked:
                            with self.subTest(sid=sid, file=name):
                                self.assertTrue(gate._under(str(target.relative_to(REPO)), suite['paths']), ref)
                            break

    def test_helper_reports_a_file_no_suite_runs(self):
        suites = {'s': {'modules': {'dirs': ['tools/qa'], 'patterns': ['test_gate_cache.py']}}}
        tracked = ['tools/qa/test_gate_cache.py', 'tools/qa/test_orphan.py', 'tools/qa/helper.py']
        self.assertEqual(unplaced(tracked, suites, REPO, {}), ['tools/qa/test_orphan.py'])
        self.assertEqual(unplaced(tracked, suites, REPO, {'tools/qa/test_orphan.py': 'reason'}), [])


if __name__ == '__main__':
    unittest.main()
