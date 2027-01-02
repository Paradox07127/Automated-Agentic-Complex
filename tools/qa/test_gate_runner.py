"""gate.py against stub trees: a copy of the runner with a suites.json of stub suites."""
import contextlib
import io
import json
import os
from pathlib import Path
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
import land
import line_budget
import source_fingerprint

RUNNER_FILES = ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/release/release.py', 'tools/platform/agentd-python.sh', 'tools/platform/fifo_lock.py']


def write(path, text, mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    if mode: path.chmod(mode)


def unit_module(tests):
    body = ''.join(f'    def test_{n}(self):\n        pass\n' for n in range(tests))
    return f'import unittest\n\n\nclass T(unittest.TestCase):\n{body}'


def shell(sid, script, **extra):
    return dict(run=['bash', '-c', script], parse='exit', line={'pass': f'{sid.upper()} ok', 'fail': f'{sid.upper()} fail'},
                **extra)


SUITES = {
    'no_suite': ['docs/'],
    'full_on': ['tools/qa/gate.py', 'tools/release/gate_receipt.py', 'tools/release/source_fingerprint.py',
                'tools/platform/'],
    'suites': {
        'unit': {'tiers': ['dev', 'p'], 'paths': ['agent/agentd/', 'agent/agentd/tests/'], 'run': ['{agentd_python}', '-I', '-m', 'unittest', 'discover', '-s', '.',
                                                     '-p', '{module}'],
                 'modules': {'dirs': ['agent/agentd/tests'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules',
                 'line': 'UNIT: Ran {tests} tests in {modules} modules'},
        'build': shell('build', 'true', tiers=['build'], paths=['build/']),
        'consumer': shell('consumer', 'true', tiers=['requires'], paths=['consumer/'], requires=['build']),
        'win': shell('win', 'true', tiers=['win'], paths=['win/'], os=['windows']),
    },
}


def runner_files(root):
    for relative in source_fingerprint.EXTRA_FILES:
        write(root / relative, 'stub\n')
    for relative in RUNNER_FILES:
        write(root / relative, (REPO / relative).read_text(encoding='utf-8'))
    write(root / 'tools/qa/suites.json', json.dumps(SUITES, indent=1))
    write(root / 'agent/agentd/tests/test_a.py', unit_module(2))
    write(root / 'agent/agentd/tests/test_b.py', unit_module(1))
    write(root / 'private/gate-suites.json', '{"suites": {}}')
    write(root / '.gitignore', '/.local/\n/private/gate-suites.json\n__pycache__/\n')


def tree(root):
    """A git checkout at main with the runner files, the stub suites, every fingerprint extra file and two passing
    unit modules."""
    runner_files(root)
    for args in (['init', '-q', '-b', 'main'], ['add', '-A'],
                 ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stub']):
        subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True)


class StubGit(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        runner_files(self.root)
        self.enterContext(mock.patch.dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}', AGENTD_PYTHON=sys.executable))
        write(self.root / 'git', r"""#!/bin/bash
case " $* " in
    *' status '*) echo dirty; exit ;;
    *' rev-parse '*) exit ;;
    *' --numstat '*) printf '3\t1\t' ;;
esac
[[ " $* " == *' --others '* ]] && prefix=new/
if [[ " $* " == *' -z '* ]]; then printf '%s文 件.py\0' "$prefix"; else printf '"%s\\346\\226\\207 \\344\\273\\266.py"\n' "$prefix"; fi
""", mode=0o755)

    def test_stop_exits_even_when_storing_results_raises(self):
        # Killing the first module leaves the second waiting for STARTING.
        suite = dict(SUITES['suites']['unit'], jobs=1, run=['bash', '-c', 'kill -TERM "$PPID"; sleep 30'])
        write(self.root / 'tools/qa/suites.json', json.dumps({'suites': {'unit': suite}}))
        script = """import sys
sys.path.insert(0, 'tools/qa')
import gate
gate.toolchain = dict
def fail(*args):
    print('store_results: disk full', flush=True)
    raise OSError('disk full')
gate.store_results = fail
gate.main(['--profile', 'p', '--logs', 'logs'])
"""
        try:
            run = subprocess.run([sys.executable, '-I', '-c', script], cwd=self.root, stdout=subprocess.PIPE, encoding='utf-8', timeout=10)
        except subprocess.TimeoutExpired as error:
            self.fail(f'gate still running after 10 seconds: {error.stdout}')
        self.assertIn('store_results: disk full', run.stdout)
        self.assertEqual(run.returncode, 128 + signal.SIGTERM)

    def test_git_names_survive_in_receipts_conflicts_and_line_counts(self):
        name = '文 件.py'
        write(self.root / name, 'a\nb\nc\n')
        output = io.StringIO()
        with self.subTest('receipt'), mock.patch.object(gate, 'on_stop'), mock.patch.object(gate, 'toolchain', dict), \
                mock.patch.object(gate, 'load_suites', return_value={'suites': {'a': shell('a', 'true', id='a')}}):
            gate.main(['--checkout', str(self.root), '--profile', 'dev', '--logs', str(self.root)])
            receipt = json.loads((self.root / 'gate-receipt.json').read_text(encoding='utf-8'))
            self.assertEqual(receipt['dirty_other'], ['new/' + name, name])
        with self.subTest('conflicts'):
            self.assertEqual(land.conflicts(self.root), [name])
        with self.subTest('counts'), mock.patch.object(line_budget, 'ROOT', self.root), contextlib.redirect_stdout(output):
            line_budget.main(['line_budget.py', 'HEAD'])
            self.assertIn('文 件.py product 3 +2', ' '.join(output.getvalue().split()))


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

    def test_module_edit_checks_fixture_consumers_without_caching_a_full_run(self):
        tests = self.root / 'agent/agentd/tests'
        write(tests / 'test_b.py', 'import test_a\n' + unit_module(1))
        write(tests / 'test_c.py', unit_module(1))
        write(tests / 'test_d.py', 'import test_b\n' + unit_module(1))
        subprocess.run(['git', '-C', str(self.root), 'add', '.'], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=t', '-c', 'user.email=t@t',
                        'commit', '-q', '-m', 'test consumers'], check=True)
        write(tests / 'test_a.py', unit_module(1))
        run = self.gate('--profile', 'dev', '--changed', 'HEAD')
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertEqual({p.name for p in (self.logs / 'unit').glob('*.log')},
                         {'test_a.py.log', 'test_b.py.log', 'test_d.py.log'})
        self.assertTrue(self.receipt()['partial'])
        self.assertEqual(self.gate('--profile', 'dev').returncode, 0)
        self.assertEqual(self.receipt()['suites'][0]['tests'], 4)

    def test_release_tools_are_in_the_source_fingerprint(self):
        inputs = ['tools/release/package_app.py', 'tools/platform/sign_bundle.sh', 'app/build_app.sh']
        write(self.root / 'app/packaging/release.json', '{}')
        for name in inputs:
            write(self.root / name, 'original')
        fingerprint = source_fingerprint.compute(self.root)[1]
        for name in inputs:
            (self.root / name).write_text('changed', encoding='utf-8')
            with self.subTest(source=name):
                self.assertNotEqual(source_fingerprint.compute(self.root)[1], fingerprint)
            (self.root / name).write_text('original', encoding='utf-8')

    def test_only_also_runs_the_suites_its_suites_require_and_writes_a_partial_receipt(self):
        result = self.gate('--profile', 'requires', '--only', 'consumer')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([s['id'] for s in self.receipt()['suites']], ['build', 'consumer'])
        self.assertTrue(self.receipt()['partial'])

    def test_a_profile_with_no_suite_for_this_system_is_refused(self):
        result = self.gate('--profile', 'win')
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('no suite that runs on macos', result.stderr)
        self.assertNotIn('GATE PASS', result.stdout)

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
                                                                     tiers=['swift'], cwd='pkg', parse='exit',
                                                                     line={'pass': 'SWIFT ok', 'fail': 'SWIFT fail'})))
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

    def test_a_stopped_run_leaves_no_suite_behind(self):
        # One module at a time: the second would start while the stopped run stores what passed.
        slow = dict(run=['bash', '-c', 'echo $$ >> "$PIDS"; while :; do sleep 0.05; done', '{module}'], tiers=['slow'],
                    modules={'dirs': ['agent/agentd/tests'], 'patterns': ['test_*.py']}, jobs=1, parse='unittest_modules',
                    line='SLOW: {tests} {modules}')
        write(self.root / 'tools/qa/suites.json', json.dumps(dict(SUITES, suites=dict(SUITES['suites'], slow=slow)), indent=1))
        for number in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(number.name):
                pids = Path(self.tmp.name, f'{number.name}.pids')
                env = dict(os.environ, AGENTD_PYTHON=sys.executable, AAC_LOCK_DIR=str(Path(self.tmp.name, 'locks')), PIDS=str(pids))
                run = subprocess.Popen([sys.executable, '-I', str(self.root / 'tools/qa/gate.py'), '--checkout', str(self.root),
                                        '--logs', str(self.logs), '--profile', 'slow'], stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, env=env)
                self.addCleanup(lambda run=run: (run.kill(), run.wait()))
                deadline = time.monotonic() + 60
                while not (pids.is_file() and pids.read_text(encoding='utf-8').strip()):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.05)
                run.send_signal(number)
                try:
                    code = run.wait(30)
                    time.sleep(0.5)
                    alive = lambda pid: subprocess.run(['kill', '-0', pid], stderr=subprocess.DEVNULL).returncode == 0
                    self.assertEqual([pid for pid in pids.read_text(encoding='utf-8').split() if alive(pid)], [])
                finally:
                    for pid in pids.read_text(encoding='utf-8').split():
                        subprocess.run(['kill', '-KILL', f'-{pid}'], stderr=subprocess.DEVNULL)
                self.assertEqual(code, 128 + number)


class CheckoutLock(unittest.TestCase):
    """Runs that would write the same files take turns: two in one checkout, two worktrees' private suites, and all on the
    Windows host."""
    MARK = ['bash', '-c', 'echo start >> "$1/marks"; sleep 1; echo end >> "$1/marks"', '_', '{repo}/../../..']
    SUITES = {'full_on': [], 'no_suite': [],
              'suites': {'mark': dict(tiers=['mark'], run=MARK, parse='exit', line={'pass': 'MARK ok', 'fail': 'MARK fail'}),
                         'build': dict(tiers=['build'], run=MARK, cwd=gate.PRIVATE_CWD + 'b', parse='exit',
                                       line={'pass': 'BUILD ok', 'fail': 'BUILD fail'}),
                         # What winhost.py asks before it queues for the lock its caller holds.
                         'host': dict(tiers=['win-mark'], run=[*MARK[:2], '[ "$LOCK_HELD_runner_win" = 1 ] && ' + MARK[2], *MARK[3:]],
                                      parse='exit', line={'pass': 'HOST ok', 'fail': 'HOST fail'})}}

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()), 'main').resolve()
        tree(self.root)
        write(self.root / 'tools/qa/suites.json', json.dumps(self.SUITES))
        # The stub tree's own private directory, not the main checkout's.
        write(self.root / gate.PRIVATE_CWD / 'b/.keep', '')
        write(self.root / '.gitignore', '/.local/\n/.claude/\n/marks\n__pycache__/\n')
        for args in (['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'suites'],
                     *(['worktree', 'add', '-q', '--detach', f'.claude/worktrees/{name}'] for name in 'xy')):
            subprocess.run(['git', '-C', str(self.root), *args], check=True, capture_output=True)

    def start(self, profile, tree):
        # A command fifo_lock.py run starts has LOCK_HELD_<name>; these runs must queue. The load never holds one back.
        env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_') and k != 'AAC_LOCK_FIRST'}
        env.update(AGENTD_PYTHON=sys.executable, AAC_LOCK_LOAD_MAX='1000', AAC_LOCK_ADMIT_S='0')
        worktree = self.root / '.claude/worktrees' / tree
        run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--checkout', str(worktree),
                                '--profile', profile, '--no-cache'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, env=env)
        self.addCleanup(lambda: run.poll() is None and (run.terminate(), run.wait(30)))
        return run

    def test_runs_that_share_files_do_not_overlap(self):
        for profile, trees in (('mark', 'xx'), ('build', 'xy'), ('win-mark', 'xy')):
            with self.subTest(profile):
                (self.root / 'marks').unlink(missing_ok=True)
                for run in [self.start(profile, tree) for tree in trees]:
                    out = run.communicate(timeout=120)[0]
                    self.assertEqual(out.splitlines()[-1], 'GATE PASS', out)
                self.assertEqual((self.root / 'marks').read_text(encoding='utf-8').split(), ['start', 'end', 'start', 'end'])


class Select(unittest.TestCase):
    DOC = {'suites': {'a': {'paths': ['agent/']}, 'w': {'paths': ['web/'], 'requires': ['ci']},
                      'ci': {'paths': ['web/package.json', 'protocol/i18n/']}, 'any': {}, 'text': {'paths': ['docs/']}},
           'text': ['docs/'], 'no_suite': [], 'full_on': ['tools/qa/gate.py']}

    def test_falls_back_to_the_full_profile(self):
        self.assertEqual(gate.select(self.DOC, ['agent/x.py', 'other/x']), (None, 'other/x is in no suite\'s paths'))
        self.assertEqual(gate.select(self.DOC, ['tools/qa/gate.py']), (None, 'tools/qa/gate.py changes the gate'))
        # Screenshots a session leaves outside every suite reach nothing; inside a suite's paths they still count.
        self.assertEqual(gate.select(self.DOC, ['agent/x.py', 'wheel-shots/a.png']), ({'a', 'any'}, None))
        self.assertEqual(gate.select(self.DOC, ['web/src/a.PNG']), ({'w', 'ci', 'any'}, None))

    def test_a_file_in_a_tests_directory_reaches_only_a_suite_with_a_path_in_there(self):
        reads = lambda path, *paths: gate.reads({'paths': paths}, path)
        self.assertFalse(reads('agent/tests/test_a.py', 'agent/'))
        self.assertFalse(reads('app/Tests/Unit/a.swift', 'app/'))
        for path in ('agent/tests/', 'agent/tests/fixtures/', 'agent/tests/fixtures/a.json'):
            self.assertTrue(reads('agent/tests/fixtures/a.json', 'agent/', path), path)

    def test_text_alone_reaches_only_the_text_suite_and_a_changed_key_or_code_the_suites_that_read_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, table = Path(tmp), 'protocol/i18n/en/chat.json'
            write(root / table, '{"send": {"now": "Send"}}')
            write(root / 'docs/manual/a.md', 'a')
            for args in (['init', '-q', '-b', 'main'], ['add', '-A'],
                         ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']):
                subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True)

            def picked(*changed):
                return gate.select(self.DOC, changed, None, gate.reworded(root, 'main', changed))[0]
            self.assertEqual(picked('docs/manual/a.md', 'web/README.md'), {'text', 'any'})
            write(root / table, '{"send": {"now": "Send it"}}')
            self.assertEqual(picked(table), {'text', 'any'})
            self.assertEqual(picked(table, 'agent/x.py'), {'text', 'a', 'any'})
            write(root / table, '{"send": {"now": "Send", "later": "Send later"}}')
            self.assertEqual(picked(table), {'ci', 'any'})


class Schedule(unittest.TestCase):
    def run_suites(self, *suites):
        """(results, skipped, [(suite or lock, what)] in order) of stub suites, the first of which had the longest last run."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for number, suite in enumerate(suites):
                suite.setdefault('run', ['bash', '-c', f'echo {suite["id"]} start >> marks; sleep 0.3; echo {suite["id"]} end >> marks'])
                suite.update(parse='exit', line={})
                write(gate.cache_dir(root) / suite['id'] / '0.json', json.dumps({'seconds': len(suites) - number}))

            @contextlib.contextmanager
            def held(name, label, directory):
                with open(root / 'marks', 'a', encoding='utf-8') as file:
                    file.write(f'{name} lock\n')
                yield 0.0
            with mock.patch.object(gate.fifo_lock, 'held', held):
                results, skipped = gate.run_suites(list(suites), {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': 'x'})
            return results, skipped, [tuple(line.split()) for line in (root / 'marks').read_text(encoding='utf-8').splitlines()]

    def test_two_suites_that_write_one_directory_never_overlap_and_others_do(self):
        at = self.run_suites(dict(id='a', writes=['x']), dict(id='b', writes=['y', 'x']), dict(id='c', writes=['z']))[2].index
        self.assertLess(at(('a', 'end')), at(('b', 'start')))
        self.assertLess(at(('c', 'start')), at(('a', 'end')))

    def test_the_ready_gpu_suites_run_one_by_one_under_one_hold(self):
        marks = self.run_suites(dict(id='first'), dict(id='a', lock='gpu'), dict(id='b', lock='gpu'),
                                dict(id='late', lock='gpu', requires=['first', 'b']))[2]
        self.assertEqual([mark for mark in marks if mark[0] != 'first'],
                         [('gpu', 'lock'), ('a', 'start'), ('a', 'end'), ('b', 'start'), ('b', 'end'),
                          ('gpu', 'lock'), ('late', 'start'), ('late', 'end')])

    def test_what_requires_a_failed_suite_is_skipped_with_all_that_requires_it(self):
        results, skipped, marks = self.run_suites(dict(id='c', requires=['b']), dict(id='b', requires=['a']),
                                                  dict(id='a', run=['bash', '-c', 'echo a ran >> marks; exit 1']), dict(id='other'))
        self.assertEqual({sid: result.status for sid, result in results.items()}, {'a': 'FAIL', 'other': 'PASS'})
        self.assertEqual(skipped, {'b': 'a', 'c': 'b'})
        self.assertEqual({name for name, _ in marks}, {'a', 'other'})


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


class Checks(unittest.TestCase):
    SUITE = {'id': 'player-core', 'label': 'PLAYER-CORE', 'parse': 'checks'}

    def test_a_build_that_never_ran_the_checks_fails_with_its_tail(self):
        self.assertEqual(gate.evaluate(self.SUITE, 'PLAYER-CORE: 0 checks, 0 failed\n', 0).status, 'FAIL')
        self.assertEqual(gate.evaluate(self.SUITE, 'src/a.cpp:1: error: x\n', 1).lines,
                         ['src/a.cpp:1: error: x', 'PLAYER-CORE: FAIL no checks ran'])


class CacheKey(unittest.TestCase):
    def key(self, root, suite):
        return gate.cache_keys({}, [suite], root, {'agentd_python': sys.executable}, {})[suite['id']]

    def test_a_file_under_an_ignored_path_changes_the_key(self):
        suite = {'id': 'p', 'paths': ['local/characters/'], 'run': ['true'], 'parse': 'exit'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / '.gitignore', '/local\n')
            write(root / 'local/characters/si/persona.json', 'first')
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            before = self.key(root, suite)
            write(root / 'local/characters/si/persona.json', 'changed')
            self.assertNotEqual(self.key(root, suite), before)


class Remote(unittest.TestCase):
    SUITE = {'id': 'p-win', 'host': 'win', 'os': ['windows'], 'paths': ['protocol/'], 'run': ['{agentd_python}', 'x'],
             'modules': {'dirs': ['d'], 'patterns': ['test_*.py']}, 'parse': 'unittest_modules', 'line': 'P {tests}'}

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
        cut = json.dumps({'suites': [{'id': 'p-win', 'status': 'PASS'}]})
        self.assertEqual(gate.evaluate(dict(self.SUITE, parse='remote'), cut, 0).status, 'FAIL')


class SuiteRun(unittest.TestCase):
    def suite(self, root, script):
        write(root / 'mods/test_a.py', script)
        write(root / 'mods/test_b.py', unit_module(1))
        return {'id': 'mods', 'run': [sys.executable, '-m', 'unittest', '{module}'], 'parse': 'unittest_modules',
                'modules': {'dirs': ['mods'], 'patterns': ['test_*.py']}, 'line': 'MODS: {tests} {modules}'}

    def test_a_module_that_ends_before_its_summary_fails_and_runs_again(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            result = gate.run_suite(self.suite(root, 'import os\nos._exit(0)\n'),
                                    {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': sys.executable})
        self.assertEqual((result.status, result.lines), ('FAIL', ['MODS: 1 2', 'failing: test_a.py']))
        self.assertEqual(list(result.modules), ['test_b.py'])

    def test_a_program_that_cannot_start_fails_its_suite_and_the_others_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            suites = [dict(id='gone', run=['no-such-program'], parse='build', line={'fail': 'GONE fail'}),
                      shell('fine', 'true', id='fine')]
            results, _ = gate.run_suites(suites, {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': 'x'})
        self.assertEqual({sid: result.status for sid, result in results.items()}, {'gone': 'FAIL', 'fine': 'PASS'})
        self.assertIn('no-such-program', results['gone'].lines[0])

    def test_a_module_that_hangs_far_past_its_last_time_is_killed_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(gate, 'MODULE_FLOOR', 1):
            root = Path(tmp).resolve()
            ctx = {'repo': str(root), 'logs': str(root / 'logs'), 'agentd_python': sys.executable}
            suite = {'id': 'mods', 'run': [sys.executable, '-c',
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


if __name__ == '__main__':
    unittest.main()
