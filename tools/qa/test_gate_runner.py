"""gate.py against stub trees: a copy of the runner with a suites.json of stub suites."""
import contextlib
import json
import os
from pathlib import Path
import select
import signal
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
from test_gpu_lock import leaves_no_process
import source_fingerprint

RUNNER_FILES = ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/release/release.py', 'tools/platform/agentd-python.sh', 'tools/platform/fifo_lock.py']


def write(path, text, mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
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
    'full_on': ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/platform/'],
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
        write(root / relative, (REPO / relative).read_text(encoding='utf-8'))
    write(root / 'tools/qa/suites.json', json.dumps(SUITES, indent=1))
    write(root / 'agent/agentd/tests/test_a.py', unit_module(2))
    write(root / 'agent/agentd/tests/test_b.py', unit_module(1))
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
        return json.loads((self.logs / 'gate-receipt.json').read_text(encoding='utf-8'))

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

    def test_release_tools_bind_both_receipt_digests(self):
        inputs = ['tools/release/package_app.py', 'tools/platform/sign_bundle.sh', 'app/build_app.sh']
        write(self.root / 'app/packaging/release.json', '{}')
        for name in inputs:
            write(self.root / name, 'original')
        result = self.gate('--profile', 'p')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        receipt = dict(self.receipt(), profile='commit')
        path = gate_receipt.write(receipt, store=gate_receipt.store_dir(self.root))
        fingerprint = receipt['source']['fingerprint']
        self.assertEqual(gate_receipt.require(self.root, fingerprint)[0], path)
        for name in inputs:
            (self.root / name).write_text('changed', encoding='utf-8')
            with self.subTest(source=name):
                self.assertNotEqual(source_fingerprint.compute(self.root)[1], fingerprint)
            with self.subTest(runner=name), self.assertRaisesRegex(ValueError, 'runner'):
                gate_receipt.require(self.root, fingerprint)
            (self.root / name).write_text('original', encoding='utf-8')

    def test_only_also_runs_the_suites_its_suites_require_and_writes_a_partial_receipt_that_validate_rejects(self):
        result = self.gate('--profile', 'requires', '--only', 'consumer')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([s['id'] for s in self.receipt()['suites']], ['build', 'consumer'])
        self.assertTrue(any('partial' in problem for problem in gate_receipt.validate(self.receipt())))
        self.assertIsNone(gate_receipt.find(gate_receipt.store_dir(self.root), 'requires'))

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

    def test_a_swift_suite_builds_afresh_after_a_c_header_its_modules_name_changes(self):
        # SwiftPM does not recompile Swift against a changed header of a system library module: stale struct layouts.
        bin_dir = Path(self.tmp.name, 'bin')
        # gate.py's toolchain also runs swift --version, from where gate.py runs.
        write(bin_dir / 'swift', '#!/bin/bash\n[ "$1" = --version ] && exit 0\n'
                                 '[ -e .build/gate/obj ] && echo reused >> ../builds || echo fresh >> ../builds\n'
                                 'mkdir -p .build/gate && touch .build/gate/obj\n', mode=0o755)
        write(self.root / 'pkg/Package.swift', 'let package = Package(dependencies: [.package(path: "../dep")])\n')
        write(self.root / 'dep/Package.swift', '')
        write(self.root / 'dep/Sources/C/module.modulemap', 'module C [system] {\n    header "../../../include/c.h"\n}\n')
        write(self.root / 'include/c.h', '#include "inner.h"\n')
        write(self.root / 'include/inner.h', 'typedef struct { int a; int b; } c_t;\n')
        doc = dict(SUITES, suites=dict(SUITES['suites'], swift=dict(run=['swift', 'test', '--scratch-path', '.build/gate'],
                                                                     cwd='pkg', parse='exit',
                                                                     line={'pass': 'SWIFT ok', 'fail': 'SWIFT fail'})),
                   profiles=dict(SUITES['profiles'], swift={'phases': [{'lanes': [['swift']]}]}))
        write(self.root / 'tools/qa/suites.json', json.dumps(doc, indent=1))
        env = dict(os.environ, AGENTD_PYTHON=sys.executable, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        for change in (None, None, 'typedef struct { int a; int pad; int b; } c_t;\n'):
            if change:
                write(self.root / 'include/inner.h', change)
            result = subprocess.run([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                     '--logs', str(self.logs), '--profile', 'swift'], capture_output=True, text=True,
                                    env=env, timeout=300)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(Path(self.root, 'builds').read_text(encoding='utf-8').split(), ['fresh', 'reused', 'fresh'])

    def test_changed_with_no_merge_base_is_an_error_not_a_pass(self):
        def git(*args):
            subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=t', '-c', 'user.email=t@t', *args],
                           check=True, capture_output=True)
        git('checkout', '-q', '--orphan', 'other')
        git('commit', '-q', '--allow-empty', '-m', 'orphan')
        git('checkout', '-q', 'main')
        result = self.gate('--profile', 'p', '--changed', 'other')
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('--changed: git diff', result.stderr)
        self.assertNotIn('GATE PASS', result.stdout)

    def test_sighup_kills_the_running_suite_and_exits_129(self):
        pid_file = Path(self.tmp.name, 'slow.pid')
        doc = dict(SUITES, suites=dict(SUITES['suites'], slow=shell('slow', f'echo $$ > {pid_file}; while :; do sleep 0.05; done')),
                   profiles=dict(SUITES['profiles'], slow={'phases': [{'lanes': [['slow']]}]}))
        write(self.root / 'tools/qa/suites.json', json.dumps(doc, indent=1))
        env = dict(os.environ, AGENTD_PYTHON=sys.executable, AAC_LOCK_DIR=str(Path(self.tmp.name, 'locks')))
        run = subprocess.Popen([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                '--logs', str(self.logs), '--profile', 'slow'], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, env=env)
        self.addCleanup(lambda: (run.kill(), run.wait()))
        deadline = time.monotonic() + 60
        while not (pid_file.is_file() and pid_file.read_text(encoding='utf-8').strip()):
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        suite = int(pid_file.read_text(encoding='utf-8'))
        self.addCleanup(lambda: subprocess.run(['kill', '-KILL', f'-{suite}'], stderr=subprocess.DEVNULL))
        run.send_signal(signal.SIGHUP)
        code = run.wait(30)
        deadline = time.monotonic() + 10
        while subprocess.run(['kill', '-0', str(suite)], stderr=subprocess.DEVNULL).returncode == 0:
            self.assertLess(time.monotonic(), deadline, 'the suite outlived gate.py')
            time.sleep(0.05)
        self.assertEqual(code, 129)

    def test_sigterm_kills_the_running_suite_and_exits_143(self):
        pid_file = Path(self.tmp.name, 'slow.pid')
        doc = dict(SUITES, suites=dict(SUITES['suites'], slow=shell('slow', f'echo $$ > {pid_file}; while :; do sleep 0.05; done')),
                   profiles=dict(SUITES['profiles'], slow={'phases': [{'lanes': [['slow']]}]}))
        write(self.root / 'tools/qa/suites.json', json.dumps(doc, indent=1))
        env = dict(os.environ, AGENTD_PYTHON=sys.executable, AAC_LOCK_DIR=str(Path(self.tmp.name, 'locks')))
        run = subprocess.Popen([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                '--logs', str(self.logs), '--profile', 'slow'], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, env=env)
        self.addCleanup(lambda: (run.kill(), run.wait()))
        deadline = time.monotonic() + 60
        while not (pid_file.is_file() and pid_file.read_text(encoding='utf-8').strip()):
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        suite = int(pid_file.read_text(encoding='utf-8'))
        self.addCleanup(lambda: subprocess.run(['kill', '-KILL', f'-{suite}'], stderr=subprocess.DEVNULL))
        run.send_signal(signal.SIGTERM)
        code = run.wait(30)
        deadline = time.monotonic() + 10
        while subprocess.run(['kill', '-0', str(suite)], stderr=subprocess.DEVNULL).returncode == 0:
            self.assertLess(time.monotonic(), deadline, 'the suite outlived gate.py')
            time.sleep(0.05)
        self.assertEqual(code, 143)

    def test_a_profile_with_empty_changes_none_runs_nothing_without_changes(self):
        result = self.gate('--profile', 'q', '--changed', 'HEAD')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['SELECT: 0 of 1 suites for 0 changed files since HEAD',
                                                      f'receipt: {self.logs}/gate-receipt.json', 'GATE PASS'])
        self.assertEqual(self.receipt()['suites'], [])


class CheckoutLock(unittest.TestCase):
    """gate.py in a worktree is admitted to the `gate` lock of tools/platform/fifo_lock.py in the main checkout by load."""
    SUITES = {'schema': 'endfield-gate-suites/v1', 'full_on': [], 'no_suite': [],
              'suites': {'hold': dict(run=['bash', '-c', 'echo run >> "$1/runs"; until [ -f "$1/release" ]; do sleep 0.05; done',
                                           '_', '{repo}/../../..'],
                                      parse='exit', line={'pass': 'HOLD ok', 'fail': 'HOLD fail'}),
                         'build': dict(run=['bash', '-c', 'echo start >> "$1/marks"; sleep 1; echo end >> "$1/marks"',
                                            '_', '{repo}/../../..'], cwd=gate.PRIVATE_CWD + 'b',
                                       parse='exit', line={'pass': 'BUILD ok', 'fail': 'BUILD fail'}),
                         'quick': dict(run=['true'], parse='exit', line={'pass': 'QUICK ok', 'fail': 'QUICK fail'})},
              'profiles': {'dev': {'phases': [{'lanes': [['hold']]}]}, 'build': {'phases': [{'lanes': [['build']]}]},
                           'win-ci': {'phases': [{'lanes': [['quick']]}]}}}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name, 'main').resolve()
        self.addCleanup(leaves_no_process, self, str(self.root))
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

    def start(self, profile='dev', logs=None, tree='x', load_max='1000'):
        # A command fifo_lock.py run starts has LOCK_HELD_<name>; these runs must queue. Under the gate runner or land
        # they inherit AAC_LOCK_FIRST; a session's run has none. load_max '0' admits the run only while nothing holds.
        env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_') and k != 'AAC_LOCK_FIRST'}
        env.update(AGENTD_PYTHON=sys.executable, AAC_LOCK_LOAD_MAX=load_max, AAC_LOCK_ADMIT_S='0')
        worktree = self.root / '.claude/worktrees' / tree
        run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--checkout',
                                str(worktree), '--profile', profile, *(['--logs', str(logs)] if logs else [])],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
        self.addCleanup(self.end, run)
        return run

    def end(self, run):
        """SIGTERM first: gate.py stops its running suites, which have groups of their own."""
        if run.poll() is None:
            run.terminate()
            try:
                run.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        run.kill()
        run.communicate()

    def until(self, condition, seconds=60):
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)

    def count(self):
        return len(self.runs.read_text(encoding='utf-8').splitlines()) if self.runs.exists() else 0

    def test_a_run_still_holding_when_a_test_ends_is_stopped_with_its_suite(self):
        self.start()
        self.until(lambda: self.count() == 1)

    def test_two_runs_hold_the_gate_at_once_and_a_third_over_the_load_queues_with_one_line(self):
        first = self.start()
        self.until(lambda: self.count() == 1)
        second = self.start(tree='y')
        self.until(lambda: self.count() == 2)
        logs = Path(self.tmp.name, 'third')
        third = self.start(logs=logs, tree='z', load_max='0')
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
        timing = json.loads((logs / 'gate-receipt.json').read_text(encoding='utf-8'))['timing']
        self.assertGreaterEqual(timing['queue_s'], round(held, 1))
        self.assertEqual([p.name for p in self.queue.iterdir()], ['.lock'])

    def test_a_win_profile_run_takes_no_gate_slot(self):
        runs = [self.start(), self.start(tree='y')]
        self.until(lambda: self.count() == 2)
        out = self.start('win-ci', tree='z', load_max='0').communicate(timeout=120)[0]
        self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)
        self.assertNotIn('GATE QUEUE', out)
        (self.root / 'release').touch()
        for run in runs:
            out = run.communicate(timeout=120)[0]
            self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)

    def test_a_second_run_of_one_checkout_waits_for_the_first_though_the_load_admits_it(self):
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
        self.assertEqual((self.root / 'marks').read_text(encoding='utf-8').split(), ['start', 'end', 'start', 'end'])


class Select(unittest.TestCase):
    DOC = {'suites': {'a': {'paths': ['agent/']}, 'w': {'paths': ['web/'], 'requires': ['ci']},
                      'ci': {'paths': ['web/package.json']}, 'any': {}},
           'no_suite': ['docs/'], 'full_on': ['tools/qa/gate.py']}

    def test_selects_the_suites_whose_paths_hold_a_changed_file(self):
        self.assertEqual(gate.select(self.DOC, ['agent/x.py']), ({'a', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/src/a.ts']), ({'w', 'ci', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/package.json']), ({'w', 'ci', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['docs/a.md']), ({'any'}, None))

    def test_falls_back_to_the_full_profile(self):
        self.assertEqual(gate.select(self.DOC, ['agent/x.py', 'other/x']), (None, 'other/x is in no suite\'s paths'))
        self.assertEqual(gate.select(self.DOC, ['tools/qa/gate.py']), (None, 'tools/qa/gate.py changes the gate'))
        # Screenshots a session leaves outside every suite reach nothing; inside a suite's paths they still count.
        self.assertEqual(gate.select(self.DOC, ['agent/x.py', 'wheel-shots/a.png']), ({'a', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/src/a.PNG']), ({'w', 'ci', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, []), (None, 'no changed files'))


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
            path.write_text(json.dumps({'schema': gate.SCHEMA, 'suites': suites, 'profiles': profiles}), encoding='utf-8')
            if private is not None:
                extra.write_text(json.dumps(dict(private, schema=gate.SCHEMA)), encoding='utf-8')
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

    def test_private_lanes_run_beside_the_public_ones_and_after_a_lock_block_or_a_suite_they_require(self):
        suites = {sid: {'run': ['true'], 'parse': 'exit'} for sid in 'ab'}
        gpu = {'lock': 'gpu', 'label': 'x', 'suites': ['g']}
        public = {'phases': [{'lanes': [['a']]}]}
        doc = self.load(suites, {'p': public, 'm': public, 'r': public},
                        private={'suites': {'c': {'run': ['true'], 'parse': 'exit'},
                                            'd': {'run': ['true'], 'parse': 'exit', 'requires': ['a']},
                                            'g': {'run': ['true'], 'parse': 'exit', 'needs': ['gpu']}},
                                 'profiles': {'p': {'phases': [{'lanes': [['b']]}, {'lanes': [['c']]}]},
                                              'm': {'phases': [{'lanes': [[gpu]]}]}, 'r': {'phases': [{'lanes': [['d']]}]},
                                              'q': {'phases': [{'lanes': [['b']]}]}}})
        self.assertEqual(doc['profiles']['p']['phases'], [{'lanes': [['a'], ['b']]}, {'lanes': [['c']]}])
        self.assertEqual(doc['profiles']['m']['phases'], [{'lanes': [['a']]}, {'lanes': [[gpu]]}])
        self.assertEqual(doc['profiles']['r']['phases'], [{'lanes': [['a']]}, {'lanes': [['d']]}])
        self.assertEqual(profile_ids(doc, 'q'), ['b'])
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
                keep = lambda suite: {k: v for k, v in suite.items() if k not in ('id', 'os', 'host', 'requires', 'line', 'jobs')}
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


class CleanTree(unittest.TestCase):
    """A clean checkout keys its tracked files by the index's blob ids; a run reads an ignored file for its sha256 once."""
    SUITE = {'id': 'w', 'paths': ['.', 'agent/', 'private/renderer/host/Sources/'], 'run': ['true'], 'parse': 'exit'}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name, 'checkout').resolve()
        tree(self.root)
        write(self.root / '.git/info/exclude', '/private/renderer/host/Sources/\n')
        self.ignored = self.root / 'private/renderer/host/Sources/Host/main.swift'
        write(self.ignored, 'let x = 1\n')

    def keys(self, index, digests=None):
        return gate.cache_keys({}, [[[('suite', self.SUITE)]]], self.root, {'agentd_python': sys.executable}, {},
                               index=index, digests=digests)

    def test_a_clean_checkout_reads_no_tracked_file_and_keys_as_reading_them_would(self):
        index = gate.clean_index(self.root)
        self.assertEqual(index['agent/agentd/tests/test_a.py'],
                         subprocess.run(['git', '-C', str(self.root), 'hash-object', 'agent/agentd/tests/test_a.py'],
                                        capture_output=True, text=True, check=True).stdout.strip())
        run = subprocess.run
        argvs = []
        with mock.patch.object(gate.subprocess, 'run', lambda argv, **kw: argvs.append(argv) or run(argv, **kw)), \
                mock.patch.object(source_fingerprint, 'digest', wraps=source_fingerprint.digest) as read:
            clean = self.keys(index)
        self.assertFalse([argv for argv in argvs if 'hash-object' in argv])
        self.assertEqual([call.args[0] for call in read.call_args_list], [self.ignored])
        self.assertEqual(clean, self.keys(None))
        write(self.root / 'agent/agentd/tests/test_a.py', unit_module(3))
        self.assertIsNone(gate.clean_index(self.root))
        self.assertNotEqual(self.keys(None), clean)
        (self.root / 'agent/agentd/tests/test_a.py').unlink()
        write(self.root / 'agent/new.py', '')
        self.assertIsNone(gate.clean_index(self.root))

    def test_the_fingerprint_reuses_the_sha256_the_keys_read(self):
        digests = {}
        with mock.patch.object(source_fingerprint, 'digest', wraps=source_fingerprint.digest) as read:
            self.keys(None, digests)
            files, fingerprint = source_fingerprint.compute(self.root, digests=digests)
        self.assertEqual([call.args[0] for call in read.call_args_list].count(self.ignored), 1)
        self.assertIn('private/renderer/host/Sources/Host/main.swift', files)
        self.assertEqual((files, fingerprint), source_fingerprint.compute(self.root))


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
    def write(self, store, n):
        receipt = {'schema': gate_receipt.SCHEMA, 'profile': 'p', 'result': 'FAIL', 'partial': False,
                   'started_at': f'2026-10-31T00:{n // 60:02d}:{n % 60:02d}Z', 'source': {'fingerprint': 'f' * 64}}
        gate_receipt.write(receipt, store=store)

    def names(self, store):
        return sorted(p.name for p in (store / 'p').glob('*.json'))

    def age(self, store, seconds):
        then = time.time() - seconds
        for path in (store / 'p').glob('*.json'):
            os.utime(path, (then, then))

    def test_keeps_the_newest_receipts_per_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp)
            for n in range(gate_receipt.KEEP + 1):
                self.write(store, n)
            self.age(store, gate_receipt.KEEP_S + 60)
            self.write(store, gate_receipt.KEEP + 1)
            names = self.names(store)
            self.assertEqual(len(names), gate_receipt.KEEP)
            self.assertTrue(names[0].startswith('20261031T000002Z'), names[0])

    def test_keeps_receipts_younger_than_the_age_limit_beyond_the_newest_and_prunes_older_ones(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp)
            for n in range(5):
                self.write(store, n)
            self.age(store, gate_receipt.KEEP_S + 60)
            for n in range(5, gate_receipt.KEEP + 15):
                self.write(store, n)
            names = self.names(store)
            self.assertEqual(len(names), gate_receipt.KEEP + 10)
            self.assertTrue(names[0].startswith('20261031T000005Z'), names[0])

    def test_keeps_no_more_than_the_upper_bound_however_young(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(gate_receipt, 'MAX_KEEP', gate_receipt.KEEP + 3):
            store = Path(tmp)
            for n in range(gate_receipt.KEEP + 6):
                self.write(store, n)
            names = self.names(store)
            self.assertEqual(len(names), gate_receipt.KEEP + 3)
            self.assertTrue(names[0].startswith('20261031T000003Z'), names[0])


class Schedule(unittest.TestCase):
    """run_profile starts a suite once the suites it needs are done, not once the phase before it is."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.ctx = {'repo': str(self.root), 'logs': str(self.root / 'logs'), 'agentd_python': sys.executable}

    def suite(self, sid, script, **extra):
        """A suite that runs script in <root> and notes '<sid> start' and '<sid> end' in <root>/marks around it."""
        return dict(shell(sid, f'cd {{repo}}; echo "{sid} start" >> marks; ({script}); code=$?; echo "{sid} end" >> marks; '
                               'exit $code', **extra), id=sid)

    def marks(self):
        return (self.root / 'marks').read_text(encoding='utf-8').splitlines()

    def test_a_suite_starts_while_an_unrelated_suite_of_an_earlier_phase_still_runs(self):
        slow = self.suite('slow', 'for i in $(seq 100); do [ -f free-done ] && exit 0; sleep 0.05; done; exit 1')
        free = self.suite('free', 'touch free-done')
        user = self.suite('user', 'true', requires=['slow'])
        lines, results, skipped, passed, seconds = gate.run_profile(
            [[[('suite', slow)]], [[('suite', free)], [('suite', user)]]], self.ctx)
        self.assertTrue(passed, lines)
        marks = self.marks()
        self.assertLess(marks.index('free start'), marks.index('slow end'))
        self.assertLess(marks.index('slow end'), marks.index('user start'))
        self.assertEqual(lines, ['SLOW ok', 'FREE ok', 'USER ok'])
        self.assertEqual(len(seconds), 2)

    def test_a_dependant_of_a_failing_suite_is_skipped_and_the_rest_runs(self):
        build = self.suite('build', 'false')
        lines, results, skipped, passed, _ = gate.run_profile(
            [[[('suite', build)]], [[('suite', self.suite('use', 'true', requires=['build'])),
                                     ('suite', self.suite('next', 'true'))],
                                    [('suite', self.suite('late', 'true', requires=['use']))]]], self.ctx)
        self.assertFalse(passed)
        self.assertEqual([r.id for r in results], ['build', 'next'])
        self.assertEqual(skipped, [{'id': 'use', 'reason': 'after failed build'},
                                   {'id': 'late', 'reason': 'after failed use'}])
        self.assertEqual(lines, ['BUILD fail', 'NEXT ok'])

    def test_a_requirement_skipped_by_the_selection_skips_no_dependant(self):
        build = self.suite('build', 'true')
        _, results, skipped, passed, _ = gate.run_profile(
            [[[('skip', build, 'not on macos', ['build'])]], [[('suite', self.suite('use', 'true', requires=['build']))]]],
            self.ctx)
        self.assertTrue(passed)
        self.assertEqual(([r.id for r in results], skipped), (['use'], [{'id': 'build', 'reason': 'not on macos'}]))

    def test_no_more_suites_run_at_once_than_the_widest_phase_has_lanes(self):
        count = ('mkdir -p running/$$; ls running | wc -l >> peaks; sleep 0.3; rmdir running/$$')
        phases = [[[('suite', self.suite('a', count))], [('suite', self.suite('b', count))]],
                  [[('suite', self.suite('c', count))], [('suite', self.suite('d', count))]]]
        _, _, _, passed, _ = gate.run_profile(phases, self.ctx)
        self.assertTrue(passed)
        self.assertEqual(max(int(n) for n in (self.root / 'peaks').read_text(encoding='utf-8').split()), 2)

    def test_an_earlier_suite_that_builds_where_a_later_one_reads_or_holds_its_lock_still_runs_first(self):
        builder = self.suite('builder', 'sleep 0.3', cwd='core')
        reader = self.suite('reader', 'true', paths=['core/'])
        whole = self.suite('whole', 'true', paths=['.'])
        (self.root / 'core').mkdir()
        gpu = lambda sid: {'lock': 'gpu', 'label': sid}
        first, second = self.suite('g1', 'sleep 0.3'), self.suite('g2', 'true')
        with mock.patch.object(gate.fifo_lock, 'held', lambda *a: contextlib.nullcontext(0.0)):
            _, _, _, passed, _ = gate.run_profile(
                [[[('suite', builder)], [('block', gpu('g1'), [first])]],
                 [[('suite', reader)], [('suite', whole)], [('block', gpu('g2'), [second])]]], self.ctx)
        self.assertTrue(passed)
        marks = self.marks()
        for before, after in (('builder', 'reader'), ('builder', 'whole'), ('g1', 'g2')):
            with self.subTest(after):
                self.assertLess(marks.index(f'{before} end'), marks.index(f'{after} start'))

    def test_a_gate_fatal_failure_skips_the_later_phases_once_its_own_phase_ran(self):
        abort = self.suite('abort', 'sleep 0.3; false', fatal='gate')
        lines, results, skipped, passed, _ = gate.run_profile(
            [[[('suite', abort)], [('suite', self.suite('same', 'true'))]], [[('suite', self.suite('later', 'true'))]]],
            self.ctx)
        self.assertFalse(passed)
        self.assertEqual([r.id for r in results], ['abort', 'same'])
        self.assertEqual(skipped, [{'id': 'later', 'reason': 'after fatal abort'}])
        self.assertEqual(lines, ['ABORT fail'])


class ModuleOrder(unittest.TestCase):
    """A suite with modules starts them longest first by the seconds each took in the suite's last run."""

    def test_modules_start_longest_first_and_a_module_without_a_time_first_of_all(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            ctx = {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': sys.executable}
            suite = {'id': 'mods', 'run': ['bash', '-c', 'echo "$1" >> "$2/order"; sleep "$(cat "$1")"', '_', '{module}', '{repo}'],
                     'modules': {'dirs': ['mods'], 'patterns': ['test_*.py']}, 'jobs': 1, 'parse': 'unittest_modules',
                     'line': 'MODS: Ran {tests} tests in {modules} modules'}
            for name, seconds in (('a', '0'), ('b', '0.6'), ('c', '0.3')):
                write(root / f'mods/test_{name}.py', seconds)
            order = root / 'order'
            runs = []
            for new in (None, 'd'):
                if new:
                    write(root / f'mods/test_{new}.py', '0')
                order.unlink(missing_ok=True)
                gate.run_suite(suite, ctx)
                runs.append(order.read_text(encoding='utf-8').split())
        self.assertEqual(runs, [['test_a.py', 'test_b.py', 'test_c.py'], ['test_d.py', 'test_b.py', 'test_c.py', 'test_a.py']])


class SuiteTimeout(unittest.TestCase):
    def test_a_suite_that_runs_too_long_is_killed_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(gate, 'SUITE_TIMEOUT', 1):
            start = time.monotonic()
            result = gate.run_suite({'id': 'hang', 'run': ['sleep', '20'], 'parse': 'tail1'},
                                    {'repo': tmp, 'logs': tmp, 'agentd_python': sys.executable})
        self.assertEqual((result.status, result.lines[-1:]), ('FAIL', ['hang: FAIL timed out after 1 s']))
        self.assertLess(time.monotonic() - start, 10)

    def test_a_module_that_hangs_far_past_its_last_time_is_killed_with_its_stacks_in_its_log(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(gate, 'MODULE_FLOOR', 1):
            root = Path(tmp).resolve()
            ctx = {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': sys.executable}
            suite = {'id': 'mods', 'run': [sys.executable, '-X', 'faulthandler', '-c',
                                           'import sys, time; time.sleep(float(open(sys.argv[1]).read()))', '{module}'],
                     'modules': {'dirs': ['mods'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules',
                     'line': 'MODS: Ran {tests} tests in {modules} modules'}
            write(root / 'mods/test_a.py', '0')
            gate.run_suite(suite, ctx)
            write(root / 'mods/test_a.py', '60')
            start = time.monotonic()
            result = gate.run_suite(suite, ctx)
            log = (root / 'logs/mods/test_a.py.log').read_text(encoding='utf-8')
        self.assertLess(time.monotonic() - start, 20)
        self.assertEqual(result.status, 'FAIL')
        # The limit is 10 times the module's first run, at least MODULE_FLOOR.
        self.assertRegex(log, r'timed out after [0-9.]+ s')
        # faulthandler's dump on SIGABRT: where each thread stood when the module was stopped.
        self.assertIn('Fatal Python error: Aborted', log)
        self.assertIn('File "<string>", line 1', log)

    def test_on_windows_a_timed_out_suite_tree_is_killed_with_taskkill(self):
        calls = []

        def taskkill(argv, **_kwargs):
            calls.append(argv)
            os.kill(int(argv[-1]), signal.SIGKILL)

        def no_killpg(*_args):
            raise AttributeError("module 'os' has no attribute 'killpg'")

        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'hang.log'
            with mock.patch.object(gate.os, 'name', 'nt'), mock.patch.object(gate.os, 'killpg', no_killpg), \
                    mock.patch.object(gate.subprocess, 'run', taskkill):
                code, output = gate.run_command(['sleep', '20'], tmp, None, log, 0.5)
        self.assertEqual(code, 124)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][:4], ['taskkill', '/T', '/F', '/PID'])
        self.assertIn('timed out after 0.5 s', output)


if __name__ == '__main__':
    unittest.main()
