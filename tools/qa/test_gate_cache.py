"""gate.py's per-suite result cache against a stub tree with its own suites.json."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

from test_gate_runner import tree, write


def stub_suite(sid, **extra):
    """A suite that notes its id in <tmp>/ran and fails while <tmp>/fail-<id> exists."""
    return dict(run=['bash', '-c', f'echo {sid} >> {{repo}}/../ran; test ! -e {{repo}}/../fail-{sid}'], parse='exit',
                line={'pass': f'{sid.upper()} ok', 'fail': f'{sid.upper()} fail'}, **extra)


def stub_module(name):
    """A test module that notes its name in <tmp>/ran, fails while <tmp>/fail-<name> exists and skips while <tmp>/skip-<name> does."""
    return f'''import unittest
from pathlib import Path
TMP = Path(__file__).absolute().parents[2]


class T(unittest.TestCase):
    def test_one(self):
        with open(TMP / 'ran', 'a', encoding='utf-8') as ran:
            ran.write('{name}\\n')
        self.assertFalse((TMP / 'fail-{name}').exists())

    def test_two(self):
        if (TMP / 'skip-{name}').exists():
            self.skipTest('no input')
'''


SUITES = {
    'full_on': ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/platform/'],
    'no_suite': [],
    'suites': {
        'a': stub_suite('a', paths=['a/'], exclude=['a/unused/']),
        'b': stub_suite('b', paths=['b/']),
        'n': stub_suite('n'),
        'f': stub_suite('f', paths=['f/'], fatal=True),
        'dep': stub_suite('dep', paths=['d/']),
        'user': stub_suite('user', paths=['u/'], requires=['dep']),
        'l': stub_suite('l', paths=['l/']),
        'slow': dict(stub_suite('slow', paths=['l/']), run=['bash', '-c', 'echo slow >> {repo}/../ran; sleep 60']),
        'm': {'paths': ['m/'], 'run': ['{agentd_python}', '-I', '-B', '-m', 'unittest', 'discover', '-s', '.', '-p', '{module}'],
              'modules': {'dirs': ['m'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules', 'max_skipped': 0,
              'line': 'M: Ran {tests} tests in {modules} modules'},
        't': dict(stub_suite('t', paths=['t/']),
                  run=['bash', '-c', 'echo t >> {repo}/../ran; echo "$RANDOM" > t/x.txt']),
    },
    'profiles': {
        'p': {'phases': [{'lanes': [['a', 'b', 'n', 'f'], ['dep', 'user']]},
                         {'lanes': [[{'lock': 'stub', 'label': 'stub-{name}', 'suites': ['l']}]]}]},
        'inputs': {'phases': [{'lanes': [['a', 't']]}]},
        'modules': {'phases': [{'lanes': [['m']]}]},
        'stopped': {'phases': [{'lanes': [[{'lock': 'stub', 'label': 'stub-{name}', 'suites': ['l', 'slow']}]]}]},
    },
}
STORED = {'a', 'b', 'dep', 'user', 'l'}
ALWAYS = {'n', 'f'}


class Cache(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name, 'checkout').resolve()
        self.logs = Path(self.tmp.name, 'logs').resolve()
        tree(self.root)
        write(self.root / 'tools/qa/suites.json', json.dumps(SUITES, indent=1))
        for folder in ('a', 'b', 'f', 'd', 'u', 'l', 't'):
            write(self.root / folder / 'x.txt', f'{folder}\n')
        for args in (['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'suites']):
            subprocess.run(['git', '-C', str(self.root), *args], check=True, capture_output=True)
        self.cache = self.root / '.local/cache/gate-results'

    def tearDown(self):
        self.tmp.cleanup()

    def gate(self, *args, profile='p', python=sys.executable):
        Path(self.tmp.name, 'ran').unlink(missing_ok=True)
        env = dict(os.environ, AGENTD_PYTHON=str(python))
        result = subprocess.run([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                 '--logs', str(self.logs), '--profile', profile, *args],
                                capture_output=True, text=True, env=env, timeout=300)
        ran = Path(self.tmp.name, 'ran')
        self.ran = set(ran.read_text(encoding='utf-8').split()) if ran.exists() else set()
        return result

    def gate_after_lock(self, edit):
        """(exit code, stdout) of the stub tree's gate.py run in this process; its checkout lock calls edit, then yields."""
        Path(self.tmp.name, 'ran').unlink(missing_ok=True)
        spec = importlib.util.spec_from_file_location('stub_gate', self.root / 'tools/qa/gate.py')
        stub = importlib.util.module_from_spec(spec)
        with mock.patch.object(sys, 'path', list(sys.path)):
            spec.loader.exec_module(stub)

        @contextlib.contextmanager
        def lock(repo, profile):
            edit()
            yield 0.0

        out = io.StringIO()
        with mock.patch.object(stub, 'checkout_lock', lock), mock.patch.dict(os.environ, AGENTD_PYTHON=sys.executable), \
                contextlib.redirect_stdout(out):
            code = stub.main(['--checkout', str(self.root), '--logs', str(self.logs), '--profile', 'p'])
        ran = Path(self.tmp.name, 'ran')
        self.ran = set(ran.read_text(encoding='utf-8').split()) if ran.exists() else set()
        return code, out.getvalue()

    def receipt(self):
        return json.loads((self.logs / 'gate-receipt.json').read_text(encoding='utf-8'))

    def stored(self):
        return {p.parent.name for p in self.cache.glob('*/*.json')}

    def test_a_second_run_of_the_same_tree_reuses_every_cacheable_suite(self):
        first = self.gate()
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual(self.ran, STORED | ALWAYS)
        second = self.gate()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertEqual(self.ran, ALWAYS)
        receipt = self.receipt()
        self.assertEqual((receipt['result'], receipt['partial']), ('PASS', False))

    def test_a_changed_file_under_a_suites_paths_reruns_only_that_suite(self):
        self.gate()
        write(self.root / 'a/unused/ignored.txt', 'unrelated\n')
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.ran, ALWAYS)
        write(self.root / 'a/x.txt', 'changed\n')
        write(self.root / 'b/new.txt', 'untracked\n')
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.ran, {'a', 'b'} | ALWAYS)
        (self.root / 'b/x.txt').unlink()
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.ran, {'b'} | ALWAYS)

    def test_a_failure_under_a_stored_key_deletes_that_pass(self):
        self.gate()
        Path(self.tmp.name, 'fail-b').write_text('', encoding='utf-8')
        self.assertEqual(self.gate('--no-cache').returncode, 1)
        self.assertEqual(self.stored(), STORED - {'b'})
        Path(self.tmp.name, 'fail-b').unlink()
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.ran, {'b'} | ALWAYS)

    def test_a_red_run_keeps_the_modules_that_passed_and_the_next_runs_the_rest(self):
        modules = {'one', 'two', 'three'}
        for name in modules:
            write(self.root / f'm/test_{name}.py', stub_module(name))
        fails, skips = Path(self.tmp.name, 'fail-one'), Path(self.tmp.name, 'skip-two')
        fails.touch()
        skips.touch()
        for red in ({'one', 'two', 'three'}, {'one', 'two'}):  # a skip the suite does not allow is no pass
            result = self.gate(profile='modules')
            self.assertEqual((result.returncode, self.ran), (1, red), result.stdout + result.stderr)
        fails.unlink()
        skips.unlink()
        for again, ran in (((), {'one', 'two'}), ((), set()), (('--no-cache',), modules)):
            result = self.gate(*again, profile='modules')
            self.assertEqual((result.returncode, self.ran), (0, ran), result.stdout + result.stderr)
            self.assertIn('M: Ran 6 tests in 3 modules', result.stdout.splitlines())
        for red, again in ((True, ()), (True, ('--no-cache',)), (False, ())):
            fails.touch() if red else fails.unlink()
            write(self.root / 'm/x.txt', 'changed\n')
            self.assertEqual(self.gate(*again, profile='modules').returncode, int(red))
            self.assertEqual(self.ran, modules if red else {'one'})

    def test_a_suite_reading_the_release_library_reruns_when_its_current_json_changes_and_no_other_does(self):
        doc = json.loads(json.dumps(SUITES))
        doc['suites']['agentd-smoke'] = stub_suite('agentd-smoke', paths=['s/'])
        doc['profiles']['library'] = {'phases': [{'lanes': [['a', 'agentd-smoke']]}]}
        write(self.root / 'tools/qa/suites.json', json.dumps(doc, indent=1))
        write(self.root / 's/x.txt', 's\n')
        write(self.root / 'private/release/release.json', json.dumps(
            {'schema': 'endfield-release-config/v1', 'character_catalog': '.local/library/current.json'}))
        for args in (['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'library']):
            subprocess.run(['git', '-C', str(self.root), *args], check=True, capture_output=True)
        catalog = self.root / '.local/library/current.json'
        write(catalog, '{"revision": "1"}\n')
        first = self.gate(profile='library')
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual(self.ran, {'a', 'agentd-smoke'})
        write(catalog, '{"revision": "2"}\n')
        self.assertEqual(self.gate(profile='library').returncode, 0)
        self.assertEqual(self.ran, {'agentd-smoke'})

    def test_a_run_that_edits_a_suite_input_fails_and_stores_only_the_suites_whose_inputs_held(self):
        result = self.gate(profile='inputs')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('SOURCES-CHANGED FAIL', result.stdout.splitlines())
        self.assertEqual(self.stored(), {'a'})

    def test_an_edit_while_the_run_waits_for_the_lock_runs_and_is_stored_under_the_edited_key(self):
        self.gate()
        code, out = self.gate_after_lock(lambda: write(self.root / 'a/x.txt', 'changed\n'))
        self.assertEqual(code, 0, out)
        self.assertIn('a', self.ran)
        self.gate()
        self.assertNotIn('a', self.ran)

    def test_a_run_stopped_in_a_lock_block_keeps_the_suites_that_passed_there(self):
        ran = Path(self.tmp.name, 'ran')
        run = subprocess.Popen([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                '--logs', str(self.logs), '--profile', 'stopped'], stdout=subprocess.DEVNULL,
                               env=dict(os.environ, AGENTD_PYTHON=sys.executable))
        self.addCleanup(lambda: run.poll() is None and run.kill())
        deadline = time.monotonic() + 60
        while not ran.exists() or 'slow' not in ran.read_text(encoding='utf-8'):
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        run.terminate()
        self.assertEqual(run.wait(30), 143)
        self.assertEqual(self.stored(), {'l'})

    def test_a_changed_suite_definition_reruns_that_suite_and_its_dependents_only(self):
        self.gate()
        doc = json.loads(json.dumps(SUITES))
        doc['suites']['dep']['run'][-1] += '; true'
        write(self.root / 'tools/qa/suites.json', json.dumps(doc, indent=1))
        result = self.gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.ran, {'dep', 'user'} | ALWAYS)


if __name__ == '__main__':
    unittest.main()
