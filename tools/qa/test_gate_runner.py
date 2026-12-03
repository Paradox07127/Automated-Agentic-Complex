"""gate.py against stub trees: a copy of the runner with a suites.json of stub suites."""
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/release'))
import gate
import gate_receipt
import source_fingerprint

RUNNER_FILES = ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/release/release.py', 'tools/platform/agentd-python.sh', 'tools/platform/fifo_lock.py']


def write(path, text, mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    if mode: path.chmod(mode)


def profile_ids(doc, name):
    return [s['id'] for lanes in gate.plan(doc, name, None) for items in lanes for e in items
            for s in ([e[1]] if e[0] != 'block' else e[2])]


def unit_module(tests):
    body = ''.join(f'    def test_{n}(self):\n        pass\n' for n in range(tests))
    return f'import unittest\n\n\nclass T(unittest.TestCase):\n{body}'


def shell(sid, script, **extra):
    return dict(run=['bash', '-c', script], parse='exit', line={'pass': f'{sid.upper()} ok', 'fail': f'{sid.upper()} fail'},
                **extra)


SUITES = {
    'schema': gate.SCHEMA, 'no_suite': ['docs/'],
    'full_on': ['tools/qa/gate.py', 'tools/qa/suites.json', 'tools/release/gate_receipt.py',
                'tools/release/source_fingerprint.py', 'tools/platform/'],
    'suites': {
        'unit': {'paths': ['agent/agentd/'], 'run': ['{agentd_python}', '-I', '-m', 'unittest', 'discover', '-s', '.',
                                                     '-p', '{module}'],
                 'modules': {'dirs': ['agent/agentd/tests'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules',
                 'line': 'UNIT: Ran {tests} tests in {modules} modules'},
        'build': shell('build', 'true', paths=['build/']),
        'consumer': shell('consumer', 'true', paths=['consumer/'], requires=['build']),
        'fatal': shell('fatal', 'false', paths=['fatal/'], fatal=True),
        'abort': shell('abort', 'false', paths=['abort/'], fatal='gate'),
        'next': shell('next', 'true', paths=['next/']),
        'win': shell('win', 'true', paths=['win/'], os=['windows']),
    },
    'profiles': {
        'p': {'phases': [{'lanes': [['unit']]}]},
        'q': {'from': 'p', 'empty_changes': 'none'},
        'requires': {'phases': [{'lanes': [['build', 'consumer']]}]},
        'lane': {'phases': [{'lanes': [['fatal', 'next']]}]},
        'abort': {'phases': [{'lanes': [['abort']]}, {'lanes': [['next']]}]},
        'win': {'phases': [{'lanes': [['win']]}]},
    },
}


def tree(root):
    """A git checkout at main with the runner files, the stub suites, every fingerprint extra file and two passing
    unit modules."""
    for relative in source_fingerprint.EXTRA_FILES:
        write(root / relative, 'stub\n')
    for relative in RUNNER_FILES:
        write(root / relative, (REPO / relative).read_text())
    write(root / 'tools/qa/suites.json', json.dumps(SUITES, indent=1))
    write(root / 'agent/agentd/tests/test_a.py', unit_module(2))
    write(root / 'agent/agentd/tests/test_b.py', unit_module(1))
    write(root / 'tools/platform/gpu-lock.sh', '#!/bin/bash\nshift\nexec "$@"\n', 0o755)
    write(root / '.gitignore', '/.local/\n__pycache__/\n')
    for args in (['init', '-q', '-b', 'main'], ['add', '-A'],
                 ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stub']):
        subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True)


class StubTree(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name, 'checkout').resolve()
        self.logs = Path(self.tmp.name, 'logs').resolve()
        tree(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def gate(self, *args):
        env = dict(os.environ, AGENTD_PYTHON=sys.executable)
        return subprocess.run([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                               '--logs', str(self.logs), *args], capture_output=True, text=True, env=env, timeout=300)

    def receipt(self):
        return json.loads((self.logs / 'gate-receipt.json').read_text())

    def test_a_run_prints_its_suite_lines_and_a_receipt_of_the_tree(self):
        result = self.gate('--profile', 'p')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['UNIT: Ran 3 tests in 2 modules',
                                                      f'receipt: {self.logs}/gate-receipt.json', 'GATE PASS'])
        receipt = self.receipt()
        self.assertEqual(receipt['source']['fingerprint'], source_fingerprint.compute(self.root)[1])
        self.assertEqual([s['id'] for s in receipt['suites']], ['unit'])
        self.assertEqual(gate_receipt.validate(receipt, receipt['source']['fingerprint']), [])
        store = gate_receipt.store_dir(self.root)
        self.assertEqual(gate_receipt.find(store, 'p', receipt['source']['fingerprint'])[1], receipt)

    def test_release_tools_and_profile_overrides_bind_both_receipt_digests(self):
        inputs = ['tools/release/package_app.py', 'tools/platform/sign_bundle.sh', 'app/build_app.sh']
        overrides = {'agentd/first': 'local/first'}
        write(self.root / 'app/packaging/release.json', json.dumps(dict(content_overrides=overrides)))
        for name in inputs + list(overrides.values()):
            write(self.root / name, 'original')
        result = self.gate('--profile', 'p')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        receipt = dict(self.receipt(), profile='commit')
        path = gate_receipt.write(receipt, store=gate_receipt.store_dir(self.root))
        fingerprint = receipt['source']['fingerprint']
        self.assertEqual(gate_receipt.require(self.root, fingerprint)[0], path)
        for name in inputs + list(overrides.values()):
            (self.root / name).write_text('changed')
            with self.subTest(source=name):
                self.assertNotEqual(source_fingerprint.compute(self.root)[1], fingerprint)
            with self.subTest(runner=name), self.assertRaisesRegex(ValueError, 'runner'):
                gate_receipt.require(self.root, fingerprint)
            (self.root / name).write_text('original')

    def test_only_writes_a_partial_receipt_that_validate_rejects(self):
        result = self.gate('--profile', 'p', '--only', 'unit')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(any('partial' in problem for problem in gate_receipt.validate(self.receipt())))
        self.assertFalse((gate_receipt.store_dir(self.root) / 'p/gate-receipt.json').exists())

    def test_only_also_plans_the_suites_its_suites_require(self):
        result = self.gate('--profile', 'requires', '--only', 'consumer', '--dry-run')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn('build: skipped', result.stdout)
        self.assertIn('consumer:', result.stdout)

    def test_a_failed_fatal_suite_skips_the_rest_of_its_lane(self):
        result = self.gate('--profile', 'lane')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['FATAL fail', f'receipt: {self.logs}/gate-receipt.json', 'GATE FAIL'])
        self.assertEqual(self.receipt()['skipped_suites'], [{'id': 'next', 'reason': 'after fatal fatal'}])

    def test_a_failed_gate_fatal_suite_skips_the_later_phases(self):
        result = self.gate('--profile', 'abort')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['ABORT fail', f'receipt: {self.logs}/gate-receipt.json', 'GATE FAIL'])
        self.assertEqual(self.receipt()['skipped_suites'], [{'id': 'next', 'reason': 'after fatal abort'}])

    def test_a_profile_with_no_suite_for_this_system_is_refused(self):
        result = self.gate('--profile', 'win')
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('no suite that runs on macos', result.stderr)
        self.assertNotIn('GATE PASS', result.stdout)

    def test_changed_skips_a_suite_the_diff_does_not_reach(self):
        write(self.root / 'docs/n.md', 'note\n')
        result = self.gate('--profile', 'p', '--changed', 'main')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['SELECT: 0 of 1 suites for 1 changed files since main',
                                                      f'receipt: {self.logs}/gate-receipt.json', 'GATE PASS'])
        receipt = self.receipt()
        self.assertTrue(receipt['partial'])
        self.assertEqual(receipt['selection'], {'base': 'main', 'changed': ['docs/n.md'], 'full': None})
        self.assertEqual(receipt['skipped_suites'], [{'id': 'unit', 'reason': 'not reached by the changes'}])

    def test_changed_runs_a_suite_whose_paths_the_diff_touches(self):
        write(self.root / 'agent/agentd/tests/test_c.py', unit_module(1))
        result = self.gate('--profile', 'p', '--changed', 'main')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[:2], ['SELECT: 1 of 1 suites for 1 changed files since main',
                                                          'UNIT: Ran 4 tests in 3 modules'])

    def test_changed_runs_a_private_suite_whose_ignored_files_are_newer_than_the_base(self):
        write(self.root / '.git/info/exclude', '/private/\n')
        write(self.root / 'private/suites.json', json.dumps({'schema': gate.SCHEMA, 'suites': {'private-p': {
            'paths': ['private/renderer/p/'], 'run': [sys.executable, '-I', '-c', 'pass'], 'parse': 'exit',
            'line': {'pass': 'PRIVATE-P ok', 'fail': 'PRIVATE-P fail'}}},
            'profiles': {'p': {'phases': [{'lanes': [['private-p']]}]}}}))
        write(self.root / 'docs/n.md', 'note\n')
        source = self.root / 'private/renderer/p/x.py'
        write(source, 'x = 1\n')
        base = int(subprocess.run(['git', '-C', str(self.root), 'show', '-s', '--format=%ct', 'main'],
                                  capture_output=True, text=True, check=True).stdout)
        os.utime(source, (base - 10, base - 10))
        result = self.gate('--profile', 'p', '--changed', 'main')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], 'SELECT: 0 of 2 suites for 1 changed files since main')
        os.utime(source, (base + 10, base + 10))
        result = self.gate('--profile', 'p', '--changed', 'main')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[:2], ['SELECT: 1 of 2 suites for 2 changed files since main',
                                                          'PRIVATE-P ok'])
        self.assertEqual(self.receipt()['selection']['changed'], ['docs/n.md', 'private/renderer/p/x.py'])

    def test_a_profile_with_empty_changes_none_runs_nothing_without_changes(self):
        result = self.gate('--profile', 'q', '--changed', 'HEAD')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['SELECT: 0 of 1 suites for 0 changed files since HEAD',
                                                      f'receipt: {self.logs}/gate-receipt.json', 'GATE PASS'])
        self.assertEqual(self.receipt()['suites'], [])


class CheckoutLock(unittest.TestCase):
    """gate.py in a worktree takes one of the two gate slots of tools/platform/fifo_lock.py in the main checkout."""
    SUITES = {'schema': 'endfield-gate-suites/v1', 'full_on': [], 'no_suite': [],
              'suites': {'hold': dict(run=['bash', '-c', 'echo run >> "$1/runs"; until [ -f "$1/release" ]; do sleep 0.05; done',
                                           '_', '{repo}/../../..'],
                                      parse='exit', line={'pass': 'HOLD ok', 'fail': 'HOLD fail'}),
                         'build': dict(run=['bash', '-c', 'echo start >> "$1/marks"; sleep 1; echo end >> "$1/marks"',
                                            '_', '{repo}/../../..'], cwd=gate.PRIVATE_CWD + 'b',
                                       parse='exit', line={'pass': 'BUILD ok', 'fail': 'BUILD fail'})},
              'profiles': {'dev': {'phases': [{'lanes': [['hold']]}]}, 'build': {'phases': [{'lanes': [['build']]}]}}}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name, 'main').resolve()
        tree(self.root)
        write(self.root / 'tools/qa/suites.json', json.dumps(self.SUITES))
        # The stub tree's own private directory, not the main checkout's.
        write(self.root / gate.PRIVATE_CWD / 'b/.keep', '')
        write(self.root / '.gitignore', '/.local/\n/.claude/\n/runs\n/release\n/marks\n__pycache__/\n')
        for args in (['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'suites'],
                     *(['worktree', 'add', '-q', '--detach', f'.claude/worktrees/{name}'] for name in 'xyz')):
            subprocess.run(['git', '-C', str(self.root), *args], check=True, capture_output=True)
        self.queue = self.root / '.local/cache/gate.queue'
        self.runs = self.root / 'runs'

    def start(self, profile='dev', logs=None, tree='x'):
        # A command fifo_lock.py run starts has LOCK_HELD_<name>; these runs must queue.
        env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_')}
        env.update(AGENTD_PYTHON=sys.executable)
        worktree = self.root / '.claude/worktrees' / tree
        run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--checkout',
                                str(worktree), '--profile', profile, *(['--logs', str(logs)] if logs else [])],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
        self.addCleanup(lambda: (run.kill(), run.communicate()))
        return run

    def until(self, condition, seconds=60):
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)

    def count(self):
        return len(self.runs.read_text().splitlines()) if self.runs.exists() else 0

    def test_two_runs_hold_the_gate_at_once_and_a_third_queues_with_one_line(self):
        first = self.start()
        self.until(lambda: self.count() == 1)
        second = self.start(tree='y')
        self.until(lambda: self.count() == 2)
        logs = Path(self.tmp.name, 'third')
        third = self.start(logs=logs, tree='z')
        self.assertTrue(select.select([third.stdout], [], [], 60)[0])
        self.assertEqual(third.stdout.readline(),
                         'GATE QUEUE: waiting for gate dev .claude/worktrees/x, gate dev .claude/worktrees/y\n')
        held = time.monotonic()
        self.until(lambda: third.poll() is not None or time.monotonic() - held > 2)
        self.assertIsNone(third.poll())
        self.assertEqual(self.count(), 2)
        (self.root / 'release').touch()
        held = time.monotonic() - held
        for run in (first, second, third):
            out = run.communicate(timeout=120)[0]
            self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)
            self.assertNotIn('GATE QUEUE', out)
        self.assertEqual(self.count(), 3)
        timing = json.loads((logs / 'gate-receipt.json').read_text())['timing']
        self.assertGreaterEqual(timing['queue_s'], round(held, 1))
        self.assertLess(timing['setup_s'], held)
        self.assertEqual([p.name for p in self.queue.iterdir()], ['.lock'])

    def test_a_second_run_of_one_checkout_waits_for_the_first_with_a_gate_slot_free(self):
        first = self.start()
        self.until(lambda: self.count() == 1)
        second = self.start()
        self.assertTrue(select.select([second.stdout], [], [], 60)[0])
        self.assertEqual(second.stdout.readline(), 'GATE QUEUE: waiting for gate dev .claude/worktrees/x\n')
        began = time.monotonic()
        self.until(lambda: second.poll() is not None or time.monotonic() - began > 2)
        self.assertEqual(self.count(), 1)
        (self.root / 'release').touch()
        for run in (first, second):
            out = run.communicate(timeout=120)[0]
            self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)
        self.assertEqual(self.count(), 2)

    def test_suites_under_private_of_two_runs_do_not_overlap(self):
        runs = [self.start('build'), self.start('build', tree='y')]
        for run in runs:
            out = run.communicate(timeout=120)[0]
            self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)
        self.assertEqual((self.root / 'marks').read_text().split(), ['start', 'end', 'start', 'end'])


class Select(unittest.TestCase):
    DOC = {'suites': {'a': {'paths': ['agent/']}, 'w': {'paths': ['web/'], 'requires': ['ci']},
                      'ci': {'paths': ['web/package.json']}, 'any': {}},
           'no_suite': ['docs/'], 'full_on': ['tools/qa/suites.json']}

    def test_selects_the_suites_whose_paths_hold_a_changed_file(self):
        self.assertEqual(gate.select(self.DOC, ['agent/x.py']), ({'a', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/src/a.ts']), ({'w', 'ci', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/package.json']), ({'w', 'ci', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['docs/a.md']), ({'any'}, None))

    def test_falls_back_to_the_full_profile(self):
        self.assertEqual(gate.select(self.DOC, ['agent/x.py', 'other/x']), (None, 'other/x is in no suite\'s paths'))
        self.assertEqual(gate.select(self.DOC, ['tools/qa/suites.json']), (None, 'tools/qa/suites.json changes the gate'))
        self.assertEqual(gate.select(self.DOC, []), (None, 'no changed files'))


class LockedBlock(unittest.TestCase):
    def test_failed_lock_command_cannot_return_a_pass(self):
        with tempfile.TemporaryDirectory() as logs:
            out = Path(logs, 'block-test.results.json')
            result = json.dumps([dict(id='one', lines=[], status='PASS', exit=0)])
            block = dict(label='test', lock='gpu')
            for code in (0, 75):
                with self.subTest(code=code):
                    out.write_text(result)
                    def failed(*args):
                        if code:
                            out.write_text(result)
                        return code, ''
                    with mock.patch.object(gate, 'run_command', failed):
                        [suite] = gate.run_block(block, [dict(id='one')], dict(logs=logs, repo=logs))
                    self.assertEqual(suite.status, 'FAIL')


class XctestSum(unittest.TestCase):
    SUITE = {'id': 'm', 'label': 'METAL-HOST', 'parse': 'xctest_sum'}

    def test_sums_the_bundle_totals_and_names_the_failing_cases(self):
        cases = [
            ("Test Suite 'X.xctest' passed at 1\n\t Executed 12 tests, with 0 failures (0 unexpected) in 0.1 (0.2) seconds\n"
             "Test Suite 'All tests' passed\n\t Executed 12 tests, with 0 failures (0 unexpected)\n", 0,
             'PASS', ['METAL-HOST: 12 tests, 0 failed']),
            ("Test Suite 'A.xctest' passed\nExecuted 1 test, with 0 failures (0 unexpected)\n"
             "/a/T.swift:3: error: -[M.T testX] : XCTAssertEqual failed\n"
             "Test Suite 'B.xctest' failed\nExecuted 5 tests, with 2 failures (0 unexpected)\n", 0,
             'FAIL', ['METAL-HOST case: -[M.T testX] : XCTAssertEqual failed', 'METAL-HOST: 6 tests, 2 failed']),
            ('error: build failed\n', 1, 'FAIL', ['METAL-HOST: FAIL no tests ran', gate.NZ]),
        ]
        for output, code, status, lines in cases:
            with self.subTest(lines[-1]):
                result = gate.evaluate(self.SUITE, output, code)
                self.assertEqual((result.status, result.lines), (status, lines))

    def test_skip_limit_is_visible_in_suite_summary(self):
        for skipped, limit, status in ((1, 0, 'FAIL'), (5, 5, 'PASS'), (7, None, 'PASS')):
            with self.subTest(skipped=skipped, limit=limit):
                output = ("Test Suite 'X.xctest' passed\n"
                          f"\t Executed 11 tests, with {skipped} tests skipped and 0 failures (0 unexpected) in 0.1 (0.2) seconds\n")
                suite = {'id': 'e', 'label': 'E2E', 'parse': 'xctest_sum'}
                if limit is not None:
                    suite['max_skipped'] = limit
                result = gate.evaluate(suite, output, 0)
                self.assertEqual((result.tests, result.skipped, result.status), (11, skipped, status))
                suffix = f', {skipped} skipped > max {limit}' if status == 'FAIL' else ''
                self.assertEqual(result.lines, ['E2E: 11 tests, 0 failed' + suffix])


class Checks(unittest.TestCase):
    SUITE = {'id': 'player-core', 'label': 'PLAYER-CORE', 'parse': 'checks'}

    def test_the_count_line_passes_and_failed_checks_fail_with_their_lines(self):
        result = gate.evaluate(self.SUITE, 'built\ndigest: 1\nPLAYER-CORE: 528 checks, 0 failed\n', 0)
        self.assertEqual((result.status, result.tests, result.failures, result.lines),
                         ('PASS', 528, 0, ['PLAYER-CORE: 528 checks, 0 failed']))
        result = gate.evaluate(self.SUITE, 'FAIL fixture a\nFAIL fixture b\nPLAYER-CORE: 528 checks, 2 failed\n', 1)
        self.assertEqual((result.status, result.failures, result.lines),
                         ('FAIL', 2, ['FAIL fixture a', 'FAIL fixture b', 'PLAYER-CORE: 528 checks, 2 failed']))

    def test_a_build_that_never_ran_the_checks_fails_with_its_tail(self):
        self.assertEqual(gate.evaluate(self.SUITE, 'PLAYER-CORE: 0 checks, 0 failed\n', 0).status, 'FAIL')
        self.assertEqual(gate.evaluate(self.SUITE, 'src/a.cpp:1: error: x\n', 1).lines,
                         ['src/a.cpp:1: error: x', 'PLAYER-CORE: FAIL no checks ran'])


class LoadSuites(unittest.TestCase):
    def load(self, suites, profiles, private=None):
        with tempfile.TemporaryDirectory() as tmp:
            path, extra = Path(tmp, 'suites.json'), Path(tmp, 'private-suites.json')
            path.write_text(json.dumps({'schema': gate.SCHEMA, 'suites': suites, 'profiles': profiles}))
            if private is not None:
                extra.write_text(json.dumps(dict(private, schema=gate.SCHEMA)))
            return gate.load_suites(path, private=extra)

    def test_window_suite_outside_a_gpu_block_is_refused(self):
        suites = {'w': {'run': ['true'], 'parse': 'exit', 'needs': ['window']}}
        with self.assertRaisesRegex(ValueError, 'gpu block'):
            self.load(suites, {'p': {'phases': [{'lanes': [['w']]}]}})
        self.load(suites, {'p': {'phases': [{'lanes': [[{'lock': 'gpu', 'label': 'x', 'suites': ['w']}]]}]}})

    def test_a_windows_host_suite_runs_only_in_a_win_profile_and_only_on_windows(self):
        def load(profile, **suite):
            return self.load({'h': {'run': ['true'], 'parse': 'exit', **suite}}, {profile: {'phases': [{'lanes': [['h']]}]}})
        with self.assertRaisesRegex(ValueError, 'only a win-\\* profile'):
            load('dev', os=['windows'], host='win')
        load('win-ci', os=['windows'], host='win')
        with self.assertRaisesRegex(ValueError, 'host may only'):
            load('win-ci', host='win')

    def test_a_derived_profile_takes_the_phases_of_its_base_with_its_swaps(self):
        suites = {sid: {'run': ['true'], 'parse': 'exit', **({'needs': ['gpu']} if sid != 'a' else {})} for sid in 'abc'}
        gpu = lambda sid: {'lock': 'gpu', 'label': 'x', 'suites': [sid]}
        doc = self.load(suites, {'base': {'phases': [{'lanes': [['a', gpu('b')]]}]},
                                 'swapped': {'from': 'base', 'swap': {'b': 'c'}}, 'same': {'from': 'base'}},
                        private={'suites': {}, 'profiles': {'same': {'phases': [{'lanes': [[gpu('c')]]}]},
                                                            'new': {'empty_changes': 'none', 'phases': [{'lanes': [['a']]}]}}})
        self.assertEqual((profile_ids(doc, 'base'), profile_ids(doc, 'swapped'), profile_ids(doc, 'same')),
                         (['a', 'b'], ['a', 'c'], ['a', 'b', 'c']))
        self.assertEqual(doc['profiles']['new']['empty_changes'], 'none')

    def test_private_suites_join_and_their_phases_follow_the_public_ones(self):
        doc = self.load({'a': {'run': ['true'], 'parse': 'exit'}}, {'p': {'phases': [{'lanes': [['a']]}]}},
                        private={'suites': {'b': {'run': ['true'], 'parse': 'exit'}},
                                 'profiles': {'p': {'phases': [{'lanes': [['b']]}]}, 'q': {'phases': [{'lanes': [['b']]}]}}})
        self.assertEqual((profile_ids(doc, 'p'), profile_ids(doc, 'q')), (['a', 'b'], ['b']))
        with self.assertRaisesRegex(ValueError, 'suite a'):
            self.load({'a': {'run': ['true'], 'parse': 'exit'}}, {},
                      private={'suites': {'a': {'run': ['true'], 'parse': 'exit'}}, 'profiles': {}})

    def test_a_profile_runs_the_suites_a_suite_requires_before_it(self):
        suites = {'build': {'run': ['true'], 'parse': 'exit'}, 'use': {'run': ['true'], 'parse': 'exit', 'requires': ['build']}}
        self.load(suites, {'lane': {'phases': [{'lanes': [['build', 'use']]}]},
                           'phase': {'phases': [{'lanes': [['build']]}, {'lanes': [['use']]}]}})
        for lanes in ([['build'], ['use']], [['use', 'build']], [['use']]):
            with self.subTest(lanes=lanes), self.assertRaisesRegex(ValueError, 'use requires build, which must run before it'):
                self.load(suites, {'p': {'phases': [{'lanes': lanes}]}})

    def test_checked_in_suites_load_and_name_their_paths_and_scripts(self):
        doc = gate.load_suites()
        for sid, suite in doc['suites'].items():
            with self.subTest(sid):
                self.assertTrue(suite.get('paths'))
                # --changed runs a suite only for changes under its paths, so a script it runs must be there.
                for arg in suite['run']:
                    if arg.startswith('{repo}/') and arg.endswith(('.sh', '.py')):
                        self.assertTrue(gate._under(arg[len('{repo}/'):], suite['paths'] + doc['full_on']), arg)

    def test_a_windows_suite_runs_the_modules_of_its_mac_twin(self):
        suites = gate.load_suites(gate.SUITES_FILE)['suites']
        for win, mac in (('protocol-win', 'protocol'), ('agentd-unit-win', 'agentd-unit')):
            with self.subTest(win):
                keep = lambda suite: {k: v for k, v in suite.items() if k not in ('id', 'os', 'host', 'requires', 'line')}
                self.assertEqual(keep(suites[win]), keep(suites[mac]))


class CacheKey(unittest.TestCase):
    def key(self, root, suite):
        return gate.cache_keys({}, [[[('suite', suite)]]], root, {'agentd_python': sys.executable}, {})[suite['id']]

    def test_a_whole_tree_suite_keys_on_every_tracked_file(self):
        suite = {'id': 'w', 'paths': ['.'], 'run': ['true'], 'parse': 'exit'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / 'README.en.md', 'first')
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            subprocess.run(['git', '-C', str(root), 'add', 'README.en.md'], check=True)
            before = self.key(root, suite)
            write(root / 'README.en.md', 'changed')
            self.assertNotEqual(self.key(root, suite), before)

    def test_a_file_under_an_ignored_path_changes_the_key_and_its_build_output_does_not(self):
        suite = {'id': 'p', 'paths': ['local/characters/'], 'run': ['true'], 'parse': 'exit'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / '.gitignore', '/local\n')
            write(root / 'local/characters/si/persona.json', 'first')
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            before = self.key(root, suite)
            write(root / 'local/characters/si/build/out.bin', 'built')
            write(root / 'local/characters/si/.DS_Store', 'finder')
            self.assertEqual(self.key(root, suite), before)
            write(root / 'local/characters/si/persona.json', 'changed')
            self.assertNotEqual(self.key(root, suite), before)


class Remote(unittest.TestCase):
    SUITE = {'id': 'p-win', 'host': 'win', 'os': ['windows'], 'paths': ['protocol/'], 'run': ['{agentd_python}', 'x'],
             'modules': {'dirs': ['d'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules', 'line': 'P {tests}'}

    def test_outside_windows_a_host_suite_runs_winhost_test_and_reuses_no_stored_result(self):
        with mock.patch.object(gate.os, 'name', 'posix'):
            suite = gate.delegated(self.SUITE)
        self.assertEqual(suite['run'], [sys.executable, '-I', '{repo}/private/remote/winhost.py', 'test', '--checkout', '{repo}', 'p-win'])
        self.assertEqual(suite['parse'], 'remote')
        self.assertNotIn('modules', suite)
        with mock.patch.object(gate.os, 'name', 'nt'):
            self.assertIs(gate.delegated(self.SUITE), self.SUITE)
        self.assertEqual(gate.cache_keys({}, [[[('suite', suite)]]], REPO, {'agentd_python': sys.executable}, {}), {})

    def test_a_suite_is_skipped_on_a_system_its_os_does_not_list(self):
        doc = {'suites': {'sync': {'id': 'sync', 'run': ['true']}, 'p-win': self.SUITE},
               'profiles': {'win-ci': {'phases': [{'lanes': [['sync', 'p-win']]}]}}}
        for system, ran in (('macos', ['sync', 'p-win']), ('windows', ['p-win'])):
            with self.subTest(system), mock.patch.object(gate, 'SYSTEM', system), \
                    mock.patch.object(gate.os, 'name', 'nt' if system == 'windows' else 'posix'):
                [[items]] = gate.plan(doc, 'win-ci', None)
                self.assertEqual([e[1]['id'] for e in items if e[0] == 'suite'], ran)

    def test_the_host_result_of_the_suite_becomes_its_result(self):
        line = json.dumps({'result': 'FAIL', 'suites': [{'id': 'p-win', 'status': 'FAIL', 'lines': ['P 3', 'failing: a.py'],
                                                         'tests': 3, 'failures': 1, 'skipped': 0}]})
        result = gate.evaluate(dict(self.SUITE, parse='remote'), 'host output\n' + line, 1)
        self.assertEqual((result.status, result.lines, result.tests, result.failures), ('FAIL', ['P 3', 'failing: a.py'], 3, 1))
        line = json.dumps({'result': 'PASS', 'suites': [{'id': 'p-win', 'status': 'PASS', 'lines': ['P 3'],
                                                         'tests': 3, 'failures': 0, 'skipped': 0}]})
        self.assertEqual(gate.evaluate(dict(self.SUITE, parse='remote'), line, 0).status, 'PASS')
        result = gate.evaluate(dict(self.SUITE, parse='remote'), 'ssh: connect to host buildhost: timed out', 69)
        self.assertEqual((result.status, result.lines[-1]), ('FAIL', 'p-win: FAIL no result from the Windows host'))


class Store(unittest.TestCase):
    def test_keeps_the_newest_receipts_per_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp)
            for n in range(gate_receipt.KEEP + 2):
                receipt = {'schema': gate_receipt.SCHEMA, 'profile': 'p', 'result': 'FAIL', 'partial': False,
                           'started_at': f'2026-10-31T00:00:{n:02d}Z', 'source': {'fingerprint': 'f' * 64}}
                gate_receipt.write(receipt, store=store)
            names = sorted(p.name for p in (store / 'p').glob('*.json'))
            self.assertEqual(len(names), gate_receipt.KEEP)
            self.assertTrue(names[0].startswith('20261031T000002Z'), names[0])


class SuiteTimeout(unittest.TestCase):
    def test_a_suite_that_runs_too_long_is_killed_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(gate, 'SUITE_TIMEOUT', 1):
            start = time.monotonic()
            result = gate.run_suite({'id': 'hang', 'run': ['sleep', '20'], 'parse': 'tail1'},
                                    {'repo': tmp, 'logs': tmp, 'agentd_python': sys.executable})
        self.assertEqual((result.status, result.lines[-1:]), ('FAIL', ['hang: FAIL timed out after 1 s']))
        self.assertLess(time.monotonic() - start, 10)


if __name__ == '__main__':
    unittest.main()
