"""Check the test files a worktree can actually run, including local additions and removals."""
import fnmatch
import glob
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/qa'))
import gate
import test_artifact_smoke


def checkout_files(root):
    listed = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
                                     cwd=root, text=True, encoding='utf-8')
    return {name for name in listed.split('\0') if name and (root / name).is_file()}


def braces(pattern):
    match = re.search(r'\{([^{}]*)\}', pattern)
    if not match:
        return [pattern]
    return [each for choice in match.group(1).split(',') for each in braces(pattern[:match.start()] + choice + pattern[match.end():])]


def unplaced(tracked, suites, repo):
    covered = {(directory / name).relative_to(repo).as_posix() for suite in suites.values() if 'modules' in suite
               for _, directory, name in gate.module_names(suite, {'repo': repo})}
    return sorted(f for f in tracked if fnmatch.fnmatch(Path(f).name, 'test_*.py') and f not in covered)


class SuiteCoverageTest(unittest.TestCase):
    def test_every_tracked_test_file_has_a_suite(self):
        suites = json.loads((REPO / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites']
        self.assertEqual(unplaced(checkout_files(REPO), suites, REPO), [])

    @unittest.skipUnless((REPO / 'private/suites.json').exists(), 'a public checkout lacks the private suites')
    def test_every_tracked_private_test_file_has_a_suite(self):
        # That repository is committed once a day: the gate runs the files on disk, deleted ones out and new ones in.
        self.assertEqual(unplaced(gate.private_test_files(REPO), gate.load_suites()['suites'], REPO), [])

    def test_every_path_a_suite_names_exists(self):
        # A path that went away keeps the suite from rerunning when what replaced it changes.
        private = (REPO / 'private/suites.json').exists()
        for sid, suite in gate.load_suites()['suites'].items():
            for path in suite.get('paths', []):
                if private or Path(path).parts[:1] != ('private',):
                    with self.subTest(sid=sid):
                        self.assertTrue((REPO / path).exists(), path)

    def test_a_suite_names_the_repo_files_its_tests_read_by_relative_path(self):
        # --changed and the result cache see only `paths`; a test reading '../../x' outside them goes stale silently.
        # Files the installer under test reads for it (install_hooks.py's imports) are not found here.
        runs = {'electron-unit': ['app/electron/test/', 'app/electron/src/'],
                'electron-unit-win': ['app/electron/test/', 'app/electron/src/'],
                'electron-e2e': ['app/electron/test/e2e-headless.test.ts', 'app/electron/src/'],
                'electron-e2e-win': ['app/electron/test/e2e-headless.test.ts', 'app/electron/src/'],
                'web-unit': ['web/tests/unit/', 'web/src/'],
                'web-visual': ['web/tests/e2e/', 'web/tests/fixtures/', 'web/src/'],
                'web-build': ['web/src/', 'web/vite.config.ts'],
                'electron-build': ['app/electron/src/', 'app/electron/build.mjs', 'app/electron/native/']}
        tracked = checkout_files(REPO)
        # A path, a glob (import.meta.glob) or either with a query such as ?raw.
        literal = re.compile(r"""['"`]((?:\.\./)+[\w@.*{-][\w@./*{},-]*)(?:\?[\w&=]*)?['"`]""")
        suites = gate.load_suites()['suites']
        for sid, roots in runs.items():
            if sid not in suites:  # defined in private/suites.json, which a public checkout lacks
                self.assertFalse((REPO / 'private/suites.json').exists(), sid)
                continue
            suite = suites[sid]
            for name in sorted(t for t in tracked if gate._under(t, roots) and t.endswith(('.ts', '.tsx', '.mjs'))):
                for ref in literal.findall((REPO / name).read_text(encoding='utf-8')):
                    for base in (REPO / name).parent, REPO / suite['cwd']:
                        targets = {Path(hit).resolve() for pattern in braces(str(base / ref)) for hit in glob.glob(pattern, recursive=True)}
                        read = sorted(t.relative_to(REPO).as_posix() for t in targets if t.is_relative_to(REPO) and t.relative_to(REPO).as_posix() in tracked)
                        if read:
                            for target in read:
                                with self.subTest(sid=sid, file=name):
                                    self.assertTrue(gate.reads(suite, target), (ref, target))
                            break

    def test_a_suite_names_the_repo_files_its_python_tests_borrow(self):
        # agentd tests import these fixtures from characters/; test_artifact_smoke copies these agentd files into its app.
        suites = gate.load_suites()['suites']
        for sid in ('agentd-unit', 'agentd-unit-win'):
            for path in ('characters/Tests/Python/mmd_fixtures.py', 'characters/Tests/Python/test_model_import.py'):
                with self.subTest(sid=sid):
                    self.assertTrue(gate.reads(suites[sid], path), path)
        for name in test_artifact_smoke.BORROWED:
            with self.subTest(sid='qa-unit'):
                self.assertTrue(gate.reads(suites['qa-unit'], 'agent/agentd/' + name), name)

if __name__ == '__main__':
    unittest.main()
