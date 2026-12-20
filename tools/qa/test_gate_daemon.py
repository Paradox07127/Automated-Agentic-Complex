"""gate_daemon.py on a temporary git repo whose tools/qa/gate.py is a stub driven by $GATE_STUB_CTL."""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate_daemon  # noqa: E402
import gate_receipt  # noqa: E402
import source_fingerprint  # noqa: E402

DAEMON = Path(__file__).resolve().parent / 'gate_daemon.py'
RELEASE = Path(__file__).resolve().parents[1] / 'release'
FIFO = Path(__file__).resolve().parents[1] / 'platform/fifo_lock.py'

# Fails every suite named in <checkout>/broken, <checkout>/broken-also or $GATE_STUB_CTL/red, those named in
# <checkout>/broken-mac under --profile mac, and once the suite 'web' while $GATE_STUB_CTL/flaky exists. A *-unit suite logs
# to a directory of module logs. With $GATE_STUB_CTL/empty the profile has no suite. With $GATE_STUB_CTL/hold-mac a mac run
# takes the main checkout's gate lock as gate.py does, writes mac-started and runs until release-mac exists there; SIGTERM
# ends it with gate.py's 143.
STUB = '''import json, os, signal, subprocess, sys, time
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, logs, ctl = Path(opt('--checkout')), Path(opt('--logs')), Path(os.environ['GATE_STUB_CTL'])
head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
with open(ctl / 'calls.jsonl', 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head, release_profile=os.environ.get('AAC_RELEASE_PROFILE'),
                            runner_held=os.environ.get('LOCK_HELD_runner'), first=os.environ.get('AAC_LOCK_FIRST'),
                            gate_held=os.environ.get('LOCK_HELD_gate'))) + '\\n')
if opt('--profile') == 'mac' and (ctl / 'hold-mac').exists():
    signal.signal(signal.SIGTERM, lambda *_: os._exit(143))
    sys.path.insert(0, str(checkout / 'tools/platform'))
    import fifo_lock
    os.environ.pop('LOCK_HELD_gate', None)
    with fifo_lock.held('gate', 'gate mac', checkout.parents[2] / '.local/cache', stop=lambda: not ctl.exists()):
        (ctl / 'mac-started').write_text(head)
        while ctl.exists() and not (ctl / 'release-mac').exists():
            time.sleep(0.05)
red = []
if (ctl / 'flaky').exists():
    (ctl / 'flaky').unlink()
    red.append('web')
if (checkout / 'broken').exists():
    red += (checkout / 'broken').read_text().split()
if (ctl / 'red').exists():
    red += (ctl / 'red').read_text().split()
if (checkout / 'broken-also').exists():
    red += (checkout / 'broken-also').read_text().split()
if opt('--profile') == 'mac' and (checkout / 'broken-mac').exists():
    red += (checkout / 'broken-mac').read_text().split()
if opt('--only'):
    red = [s for s in red if s in opt('--only').split(',')]
logs.mkdir(parents=True, exist_ok=True)
suites = [dict(id=s, status='FAIL', log=s + ('/' if s.endswith('-unit') else '.log')) for s in red]
(logs / 'gate-receipt.json').write_text(json.dumps(dict(
    profile=opt('--profile'), suites=[] if (ctl / 'empty').exists() else suites + [dict(id='swift', status='PASS', log='swift.log')],
    skipped_suites=[])))
print('receipt: ' + str(logs / 'gate-receipt.json'))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''


class VenvLocksTest(unittest.TestCase):
    def test_venv_locks_are_harness_runtimes_python_locks(self):
        import harness_runtime
        self.assertEqual(gate_daemon.VENV_LOCKS, list(harness_runtime.PYTHON_LOCKS))


class GateDaemonTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='gate-daemon-test.')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp)
        # Runs first: link leaves its Pi runtime installs read-only.
        self.addCleanup(subprocess.run, ['chmod', '-R', 'u+w', str(self.tmp)])
        self.repo = self.tmp / 'repo'
        self.ctl = self.tmp / 'ctl'
        self.ctl.mkdir()
        env = mock.patch.dict(os.environ, GATE_STUB_CTL=str(self.ctl))
        env.start()
        self.addCleanup(env.stop)
        self.notes = []
        patch = mock.patch.object(gate_daemon, 'notify', lambda title, text: self.notes.append((title, text)))
        patch.start()
        self.addCleanup(patch.stop)
        idle = mock.patch.object(gate_daemon, 'idle_seconds', lambda: None)
        idle.start()
        self.addCleanup(idle.stop)
        quiet = contextlib.redirect_stdout(io.StringIO())
        quiet.__enter__()
        self.addCleanup(quiet.__exit__, None, None, None)
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'commit.gpgsign', 'false')
        # /private without a slash, as in the main checkout: it ignores a worktree's private symlink too.
        self.write('.gitignore', '.claude/\n.local/\nagent/.venv\n/private\n')
        self.write('tools/qa/gate.py', STUB)
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8'))
        self.write('tools/platform/fifo_lock.py', FIFO.read_text(encoding='utf-8'))
        self.write('tools/qa/main_moved.py', (DAEMON.parent / 'main_moved.py').read_text(encoding='utf-8'))
        for name in ('release.py', 'gate_receipt.py', 'source_fingerprint.py'):
            self.write('tools/release/' + name, (RELEASE / name).read_text(encoding='utf-8'))
        self.write('app/packaging/release.json', json.dumps(dict(
            character_catalog='characters/library/current.json', ui_art=None)))
        self.write('characters/library/current.json', '{}')
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/output/rel-1/library/current.json',
            ui_art='.local/output/ui-art-1/art')))
        self.write('agent/.venv/bin/python', 'stub')
        for name in ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock'):
            self.write(name, 'pkg==1 --hash=sha256:' + '0' * 64 + '\n')
        self.write('agent/agentd/character_agent/pi-runtime/package-lock.json', '{"pi": 1}\n')
        # An installer that logs its arguments and leaves an installed tree: link installs the Pi runtime a lock pins.
        self.write('agent/agentd/character_agent/harness/pi_install_runtime.py',
                   'import os, sys\nfrom pathlib import Path\n'
                   'with open(os.environ["GATE_STUB_CTL"] + "/pi.log", "a") as log: log.write(" ".join(sys.argv[1:]) + "\\n")\n'
                   'Path(sys.argv[sys.argv.index("--destination") + 1], "node_modules").mkdir(parents=True)\n')
        # A uv that logs its arguments: the runner syncs a checkout's agent/.venv to its locks with it.
        uv_bin = self.tmp / 'uv-bin'
        uv_bin.mkdir()
        (uv_bin / 'uv').write_text(f'#!/bin/sh\necho "$*" >> {self.ctl}/uv.log\n', encoding='utf-8')
        (uv_bin / 'uv').chmod(0o755)
        path = mock.patch.dict(os.environ, PATH=f'{uv_bin}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        self.c0 = self.commit('base')
        self.daemon = gate_daemon.Daemon(self.repo)

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True,
                              text=True).stdout.strip()

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def commit(self, subject):
        self.git('add', '-A')
        self.git('commit', '-q', '-m', subject)
        return self.git('rev-parse', 'HEAD')

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def status(self):
        return json.loads((self.repo / '.local/gate-daemon/status.json').read_text(encoding='utf-8'))

    def green(self):
        return self.git('rev-parse', '--verify', '-q', 'refs/endfield/green')

    def test_new_main_commit_turns_green_then_idle_runs_one_no_cache_run(self):
        self.assertFalse(self.daemon.tick())
        self.assertEqual(self.green(), self.c0)
        gr = self.repo / '.claude/worktrees/gr'
        [call] = self.calls()
        self.assertEqual(call['head'], self.c0)
        self.assertEqual(call['argv'], ['--profile', 'commit', '--checkout', str(gr),
                                        '--logs', str(self.repo / '.local/gate-daemon/logs' / self.c0[:12])])
        # A runner-lock marker would make gate-selftest's own runner tests skip the lock.
        self.assertIsNone(call['runner_held'])
        self.assertEqual(call['first'], 'gate')
        for name in ['.local/inputs', '.local/cache/character-system',
                     '.local/output/rel-1', '.local/output/ui-art-1', '.local/gate-receipts']:
            self.assertEqual(os.readlink(gr / name), str(self.repo / name), name)
        self.assertEqual(Path(os.readlink(gr / '.local/pi-runtime')).parent, self.repo / '.local/pi-runtimes')
        self.assertFalse((gr / 'agent/.venv').is_symlink())
        self.assertEqual((gr / 'agent/.venv/bin/python').read_text(encoding='utf-8'), 'stub')
        self.assertEqual(self.status()['last']['result'], 'PASS')
        self.assertEqual(self.notes, [])
        self.daemon.tick()
        self.assertEqual(len(self.calls()), 2)
        self.assertIn('--no-cache', self.calls()[1]['argv'])
        self.assertEqual(self.status()['last_full']['sha'], self.c0)
        self.daemon.tick()
        self.assertEqual(len(self.calls()), 2)

    def test_a_pending_reload_runs_no_no_cache_run_that_would_check_out_an_older_daemon(self):
        self.assertFalse(self.daemon.tick())
        self.daemon.self_hash = 'another daemon'
        self.assertTrue(self.daemon.tick())
        self.assertEqual(len(self.calls()), 1)

    def test_fail_reruns_same_sha_and_second_pass_records_flaky(self):
        (self.ctl / 'flaky').touch()
        self.daemon.tick()
        calls = self.calls()
        self.assertEqual([c['head'] for c in calls], [self.c0, self.c0])
        logs = self.repo / '.local/gate-daemon/logs'
        self.assertEqual(calls[0]['argv'][-1], str(logs / self.c0[:12]))
        self.assertEqual(calls[1]['argv'][-1], str(logs / f'{self.c0[:12]}-rerun'))
        self.assertEqual(self.green(), self.c0)
        [flaky] = self.status()['flaky']
        self.assertEqual((flaky['sha'], flaky['suites']), (self.c0, ['web']))
        self.assertEqual(self.notes, [])

    def test_a_retry_runs_on_a_restored_checkout(self):
        gr = self.daemon.gr

        def gate(checkout, logs, **kw):
            self.assertEqual(checkout, gr)
            tracked, extra, cache = gr / 'characters/library/current.json', gr / 'suite.tmp', gr / '.local/build'
            if not logs.endswith('-rerun'):
                tracked.write_text('suite edit', encoding='utf-8')
                extra.touch()
                cache.write_text('cached', encoding='utf-8')
                return False, ['one'], None
            self.assertEqual((tracked.read_text(encoding='utf-8'), extra.exists(), cache.read_text(encoding='utf-8')), ('{}', False, 'cached'))
            return True, [], None
        with mock.patch.object(self.daemon, 'run_gate', gate):
            self.daemon.verify(self.c0)
        self.assertEqual(self.green(), self.c0)

    def flaky_gate(self, first, rerun_red=()):
        """A run_gate whose first run fails the suites of first ({id: {log name: text}}) and whose rerun fails rerun_red."""
        def gate(checkout, logs_name, *extra, profile='commit'):
            logs = self.daemon.logs / logs_name
            red = list(rerun_red) if logs_name.endswith('-rerun') else list(first)
            suites = []
            for suite in red:
                files = first.get(suite, {})
                name = next(iter(files), suite + '.log')
                for log, text in files.items():
                    (logs / log).parent.mkdir(parents=True, exist_ok=True)
                    (logs / log).write_text(text, encoding='utf-8')
                suites.append(dict(id=suite, status='FAIL', log=name.split('/')[0] + ('/' if '/' in name else '')))
            logs.mkdir(parents=True, exist_ok=True)
            (logs / 'gate-receipt.json').write_text(json.dumps(dict(suites=suites)), encoding='utf-8')
            return not red, red, str(logs / 'gate-receipt.json')
        return gate

    def flaky_lines(self):
        return gate_daemon.read_jsonl(self.repo / '.local/gate-daemon/flaky.jsonl')

    def test_a_red_then_green_rerun_records_the_failing_unittest_tests(self):
        log = ('test_a.py: FAIL: suite above exited non-zero\n'
               'FAIL: test_one (test_a.ATest.test_one)\nTraceback ...\n'
               'ERROR: test_two (test_a.ATest.test_two) (case=1)\nFAIL: suite above exited non-zero\n')
        with mock.patch.object(self.daemon, 'run_gate', self.flaky_gate({'agentd-unit': {'agentd-unit/test_a.py.log': log},
                                                                         'web-ci': {}})):
            self.daemon.verify(self.c0)
        self.assertEqual(self.green(), self.c0)
        logs = self.repo / f'.local/gate-daemon/logs/{self.c0[:12]}'
        self.assertEqual([(r['sha'], r['suite'], r['tests'], r['log']) for r in self.flaky_lines()],
                         [(self.c0, 'agentd-unit', ['test_a.ATest.test_one', 'test_a.ATest.test_two'], str(logs / 'agentd-unit')),
                          (self.c0, 'web-ci', ['web-ci'], str(logs / 'web-ci.log'))])

    def test_a_red_then_green_rerun_records_the_failing_vitest_and_node_tests(self):
        vitest = (' ❯ src/a.test.ts (3 tests | 1 failed) 20ms\n   × group > adds 5ms\n'
                  ' FAIL  src/a.test.ts > group > adds\nAssertionError: expected 1 to be 2\n'
                  ' FAIL  src/b.test.ts > shows the bar\n Test Files  2 failed | 9 passed (11)\n')
        tap = 'ok 1 - fine\nnot ok 2 - HostLink resets on wake\n  ---\nnot ok 3 - later # TODO not yet\n'
        with mock.patch.object(self.daemon, 'run_gate', self.flaky_gate(
                {'web-unit': {'web-unit.log': vitest}, 'electron-unit': {'electron-unit.log': tap}})):
            self.daemon.verify(self.c0)
        self.assertEqual([(r['suite'], r['tests']) for r in self.flaky_lines()],
                         [('web-unit', ['src/a.test.ts > group > adds', 'src/b.test.ts > shows the bar']),
                          ('electron-unit', ['HostLink resets on wake'])])

    def test_a_red_then_red_rerun_records_no_flaky_test(self):
        log = {'agentd-unit/test_a.py.log': 'FAIL: test_one (test_a.ATest.test_one)\n'}
        with mock.patch.object(self.daemon, 'run_gate', self.flaky_gate({'agentd-unit': log}, ['agentd-unit'])):
            self.daemon.verify(self.c0)
        self.assertEqual(self.status()['last']['result'], 'FAIL')
        self.assertEqual(self.flaky_lines(), [])

    def test_status_counts_the_flaky_tests_of_the_last_14_days(self):
        state = self.repo / '.local/gate-daemon'
        state.mkdir(parents=True)
        now = gate_daemon.datetime.datetime.now(gate_daemon.datetime.timezone.utc)
        at = lambda days: gate_daemon.utc(now - gate_daemon.datetime.timedelta(days=days))
        lines = [dict(at=at(20), sha='a' * 40, suite='web-unit', tests=['old > test'], log='x'),
                 dict(at=at(3), sha='b' * 40, suite='agentd-unit', tests=['m.C.test_one', 'm.C.test_two'], log='x'),
                 dict(at=at(2), sha='c' * 40, suite='web-unit', tests=['src/a.test.ts > adds'], log='x'),
                 dict(at=at(1), sha='d' * 40, suite='agentd-unit', tests=['m.C.test_one'], log='x'),
                 dict(at=at(1), sha='e' * 40, suite='web-ci', tests=['web-ci'], log='x')]
        (state / 'flaky.jsonl').write_text(''.join(json.dumps(line) + '\n' for line in lines), encoding='utf-8')
        self.daemon.update(flaky=[dict(sha='d' * 40, suites=['agentd-unit'], at=at(1)),
                                  dict(sha='f' * 40, suites=['win-unit'], at=at(1))])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertEqual([line for line in out.getvalue().splitlines() if line.startswith('flaky:')],
                         [f'flaky: agentd-unit m.C.test_one ×2 (last {at(1)[:10]})',
                          f'flaky: web-ci ×1 (last {at(1)[:10]})',
                          f'flaky: web-unit src/a.test.ts > adds ×1 (last {at(2)[:10]})',
                          f'flaky: agentd-unit m.C.test_two ×1 (last {at(3)[:10]})',
                          f'flaky: {"f" * 12} win-unit at {at(1)}'])

    def test_verify_waits_while_another_process_holds_the_runner_lock(self):
        cache = self.repo / '.local/cache'
        holder = subprocess.Popen([sys.executable, '-I', '-c',
                                   'import sys, time; sys.path.insert(0, sys.argv[1]); import fifo_lock\n'
                                   'with fifo_lock.held("runner", "other", sys.argv[2]):\n'
                                   '    print("held", flush=True); time.sleep(600)', str(FIFO.parent), str(cache)],
                                  stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (holder.kill(), holder.wait(), holder.stdout.close()))
        self.assertEqual(holder.stdout.readline().strip(), 'held')
        done = threading.Event()
        with mock.patch.object(gate_daemon.fifo_lock, 'POLL_S', 0.05):
            thread = threading.Thread(target=lambda: (self.daemon.verify(self.c0), done.set()))
            thread.start()
            self.assertFalse(done.wait(0.5))
            self.assertEqual(self.calls(), [])
            [other, mine] = gate_daemon.fifo_lock.queue('runner', cache)
            self.assertEqual((other['label'], other['holding'], mine['label'], mine['holding']),
                             ('other', True, f'gate-daemon verify {self.c0[:12]}', False))
            holder.kill()
            holder.wait()
            self.assertTrue(done.wait(10))
            thread.join()
        self.assertEqual(self.green(), self.c0)
        self.assertEqual(gate_daemon.fifo_lock.queue('runner', cache), [])

    def events(self, kind):
        lines = (self.repo / '.local/gate-daemon/events.jsonl').read_text(encoding='utf-8').splitlines()
        return [e for e in map(json.loads, lines) if e['event'] == kind]

    def test_a_red_main_reruns_once_then_names_the_logs_and_the_commits_since_green_and_reverts_nothing(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        c2 = self.commit_file('broken', 'agentd', 'Break agentd')
        before = len(self.calls())
        self.daemon.tick()
        self.assertEqual([c['head'] for c in self.calls()[before:]], [c2, c2])
        self.assertEqual((self.git('rev-parse', 'main'), self.green()), (c2, self.c0))
        red = self.status()['last_red']
        self.assertEqual((red['sha'], red['suites']), (c2, ['agentd']))
        self.assertEqual(red['logs'], {'agentd': str(self.repo / f'.local/gate-daemon/logs/{c2[:12]}-rerun/agentd.log')})
        self.assertEqual([(c['sha'], c['subject']) for c in red['commits']], [(c2, 'Break agentd'), (c1, 'one')])
        self.assertEqual(self.events('red')[-1]['commits'], red['commits'])
        self.assertEqual(self.notes[-1][0], 'Endfield 门禁红')
        self.assertTrue(self.notes[-1][1].startswith(f'{c2[:8]} 红: agentd，自 green 起 2 个提交'))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertIn(f'  agentd: {red["logs"]["agentd"]}', out.getvalue())
        self.assertIn(f'  since green: {c1[:12]} one (landed by unknown)', out.getvalue())
        self.assertEqual(self.status()['verified'], c2)
        code, report = self.verdict(c2)
        self.assertEqual(code, 1)
        self.assertTrue(report.startswith(f'RUNNER RED {c2[:12]}: agentd red'), report)
        self.assertEqual(report.splitlines()[1:], [f'  agentd: {red["logs"]["agentd"]}',
                                                   f'  {c2[:12]} Break agentd (yours, landed by unknown)',
                                                   f'  {c1[:12]} one (landed by unknown)'])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(gate_daemon.wait(self.daemon, f'{c1}..{c2}'), 1)
        self.assertEqual(out.getvalue(), report + '\n')

    def test_status_names_the_land_leader_and_the_waiting_requests(self):
        queue = self.repo / '.local/land-queue'
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertNotIn('land', out.getvalue().replace('lock land', ''))
        log = str(self.repo / '.local/gate-logs/land-work-1.log')
        self.write('.local/land-queue/leader.json', json.dumps(dict(
            branch='work', log=log, branches=['work', 'work2'], run=3, step='prefix 1 of 2', started='2026-12-19T10:00:00Z')))
        for name in ('1-1.json', '2-2.json', '2-2.result', '3-3.json'):
            (queue / name).write_text('{}', encoding='utf-8')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertIn(f'land: work leads 2 (prefix 1 of 2, run 3) since 2026-12-19T10:00:00Z; log {log}\n'
                      'land queue: 2 waiting\n', out.getvalue())

    def test_suites_red_on_the_previous_verdict_are_not_rerun_and_a_new_red_suite_is(self):
        self.daemon.tick()
        self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        c2 = self.commit_file('two', 'x', 'two')
        before = len(self.calls())
        self.daemon.tick()
        self.assertEqual([c['head'] for c in self.calls()[before:]], [c2])
        self.assertEqual(self.status()['last_red']['sha'], c2)
        c3 = self.commit_file('broken-also', 'web', 'Break web')
        before = len(self.calls())
        self.daemon.tick()
        self.assertEqual([c['head'] for c in self.calls()[before:]], [c3, c3])
        self.assertEqual(self.status()['last_red']['suites'], ['agentd', 'web'])

    def test_a_mac_profile_red_reruns_once_and_names_the_commits_since_green_mac(self):
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600):
            self.daemon.tick()
            self.daemon.mac_tick()
            c1 = self.commit_file('one', 'x', 'one')
            c2 = self.commit_file('broken-mac', 'renderer', 'Break renderer')
            self.daemon.tick()
            before = len(self.calls())
            self.daemon.mac_tick()
            calls = self.calls()[before:]
            self.assertEqual([(c['head'], c['argv'][1]) for c in calls], [(c2, 'mac'), (c2, 'mac')])
            self.assertEqual(calls[1]['argv'][calls[1]['argv'].index('--changed') + 1], self.c0)
            red = self.status()['last_mac_red']
            self.assertEqual((red['sha'], red['suites']), (c2, ['renderer']))
            self.assertEqual([c['sha'] for c in red['commits']], [c2, c1])
            self.assertTrue(red['logs']['renderer'].endswith(f'{c2[:12]}-mac-rerun/renderer.log'))
            self.assertEqual((self.git('rev-parse', 'refs/endfield/green-mac'), self.git('rev-parse', 'main')),
                             (self.c0, c2))
            self.assertEqual(self.status()['last_mac']['result'], 'FAIL')
            self.assertEqual(self.notes[-1][0], 'Endfield GPU 门禁红')
            self.daemon.tick()
            self.assertIn('--no-cache', self.calls()[-1]['argv'])

    def test_a_red_event_lists_the_private_files_changed_since_green(self):
        self.daemon.tick()
        old = time.time() - 3600
        for path in (self.repo / 'private').rglob('*'):
            os.utime(path, (old, old))
        self.write('private/remote/winhost.py', 'edited')
        self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        [red] = self.events('red')
        self.assertEqual(red['private_changed'], ['private/remote/winhost.py'])
        self.assertEqual(self.status()['last_red']['private_changed'], ['private/remote/winhost.py'])
        [text] = [text for title, text in self.notes if title == 'Endfield 门禁红']
        self.assertIn('private 自 green 起改了 1 个文件', text)

    def test_an_idle_mac_runs_the_mac_profile_once_per_green_with_changed_since_the_last_mac_green(self):
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600):
            self.daemon.tick()
            self.daemon.mac_tick()
            mac = self.calls()[-1]
            self.assertEqual((mac['head'], mac['argv'][:2]), (self.c0, ['--profile', 'mac']))
            self.assertEqual(mac['argv'][mac['argv'].index('--checkout') + 1], str(self.daemon.gm))
            self.assertNotIn('--changed', mac['argv'])
            self.assertEqual(Path(mac['argv'][-1]).name, f'{self.c0[:12]}-mac')
            self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), self.c0)
            self.assertEqual(self.status()['mac_verified'], self.c0)
            self.assertEqual(self.status()['last_mac']['result'], 'PASS')
            self.daemon.tick()
            self.assertIn('--no-cache', self.calls()[-1]['argv'])
            c1 = self.commit_file('one', 'x', 'one')
            self.daemon.tick()
            self.daemon.mac_tick()
            mac = self.calls()[-1]
            self.assertEqual((mac['head'], mac['argv'][:2]), (c1, ['--profile', 'mac']))
            self.assertEqual(mac['argv'][mac['argv'].index('--changed') + 1], self.c0)
            self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), c1)
            count = len(self.calls())
            self.daemon.mac_tick()
            self.assertEqual(len(self.calls()), count)
        self.assertEqual([e['sha'] for e in self.events('green-mac')], [self.c0, c1])

    def test_the_mac_profile_queues_as_a_session_gate_and_the_commit_profile_as_a_first_one(self):
        env = mock.patch.dict(os.environ, {'AAC_LOCK_FIRST': 'gate'})
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('LOCK_HELD_gate', None)
        self.daemon.tick()
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600):
            self.daemon.mac_tick()
        commit, mac = self.calls()
        self.assertEqual((commit['argv'][1], commit['first'], commit['gate_held']), ('commit', 'gate', None))
        self.assertEqual((mac['argv'][1], mac['first'], mac['gate_held']), ('mac', None, None))
        self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), self.c0)

    def test_the_mac_profile_waits_for_an_idle_mac(self):
        for idle in (10, None):
            with self.subTest(idle=idle), mock.patch.object(gate_daemon, 'idle_seconds', lambda: idle):
                self.commit_file('one', str(idle), f'idle {idle}')
                self.daemon.tick()
                self.daemon.mac_tick()
                self.assertNotIn('mac', [c['argv'][1] for c in self.calls()])
                self.assertIsNone(self.daemon.load().get('mac_verified'))

    def test_a_red_mac_profile_is_skipped_until_a_file_under_a_red_suite_s_paths_changes(self):
        import gate
        doc = {'suites': {'renderer': {'paths': ['renderer/']}, 'web': {'paths': ['web/']}, 'qa': {'paths': ['tools/']}},
               'full_on': [], 'no_suite': []}
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600), \
                mock.patch.object(gate, 'load_suites', return_value=doc):
            self.daemon.tick()
            self.daemon.mac_tick()
            c1 = self.commit_file('broken-mac', 'renderer', 'Break renderer')
            self.daemon.tick()
            self.daemon.mac_tick()
            self.assertEqual(self.status()['last_mac']['result'], 'FAIL')
            c2 = self.commit_file('web/page', 'x', 'web')
            self.daemon.tick()
            before = len(self.calls())
            self.daemon.mac_tick()
            self.daemon.mac_tick()
            self.assertEqual(self.calls()[before:], [])
            [skip] = self.events('mac-skip')
            self.assertEqual(skip['sha'], c2)
            self.assertTrue(skip['reason'].startswith(f'renderer red on {c1[:12]}; none of their paths changed in 1 files'),
                            skip['reason'])
            self.assertEqual(self.status()['last_mac']['sha'], c1)
            # A changed suite table may give a red suite new paths: it runs.
            c2b = self.commit_file('tools/qa/suites.json', '{}', 'suites')
            self.daemon.tick()
            before = len(self.calls())
            self.daemon.mac_tick()
            self.assertEqual([(c['head'], c['argv'][1]) for c in self.calls()[before:]], [(c2b, 'mac')])
            c3 = self.commit_file('renderer/shader', 'x', 'renderer')
            self.daemon.tick()
            before = len(self.calls())
            self.daemon.mac_tick()
            self.assertEqual([(c['head'], c['argv'][1]) for c in self.calls()[before:]], [(c3, 'mac')])
            self.assertEqual(len(self.events('mac-skip')), 1)

    def win_tick(self, busy):
        """win_tick with win_gpu_busy() returning busy; the shas win_run was called with."""
        runs = []
        with mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: busy), \
                mock.patch.object(self.daemon, 'win_run', runs.append):
            self.daemon.win_tick()
        return runs

    def test_the_win_tier_runs_nothing_without_winhost(self):
        self.daemon.tick()
        asked = []
        with mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: asked.append(root) or 0), \
                mock.patch.object(self.daemon, 'win_run', asked.append):
            self.daemon.win_tick()
        self.assertEqual(asked, [])
        self.assertEqual(self.events('win-offline'), [])

    def test_an_unreachable_host_is_one_win_offline_event_until_it_answers_again(self):
        self.write('private/remote/winhost.py', '')
        self.daemon.tick()
        for busy in (None, None, None, 90, None):
            self.assertEqual(self.win_tick(busy), [])
        self.assertEqual([e['sha'] for e in self.events('win-offline')], [self.c0, self.c0])
        self.assertIsNone(self.daemon.load().get('win_verified'))

    def test_the_win_tier_waits_while_the_host_gpu_is_busy_and_runs_each_green_once(self):
        self.write('private/remote/winhost.py', '')
        self.daemon.tick()
        self.assertEqual(self.win_tick(gate_daemon.WIN_BUSY_GPU), [])
        self.assertEqual(self.win_tick(gate_daemon.WIN_BUSY_GPU - 1), [self.c0])
        self.assertEqual(self.win_tick(0), [self.c0])
        self.daemon.update(win_verified=self.c0)
        self.assertEqual(self.win_tick(0), [])
        self.assertEqual(self.events('win-offline'), [])

    WIN_DOC = {'suites': {}, 'profiles': {'win-ci': {'phases': [
        {'lanes': [['win-sync', 'protocol-win'], ['helper-win']]}, {'lanes': [[{'suites': ['electron-e2e-win']}]]}]}}}

    def win_run(self, sync=0, tests=()):
        """win_run on c0 with Daemon.winhost replaced: sync exits sync, each test exits 1 with a receipt whose red suites
        are the next of tests, or 0 when none; returns the calls as (args, timeout, log)."""
        import gate
        calls, tests = [], list(tests)
        store = self.daemon.gw / '.local/gate-receipts/win'

        def winhost(log, timeout, *args):
            calls.append((args, timeout, log))
            if args[0] == 'sync':
                return sync
            if args[0] != 'test':
                return 0
            red = tests.pop(0)
            store.mkdir(parents=True, exist_ok=True)
            (store / f'20261218T0000{len(calls):02d}Z-runner-win-win-ci.json').write_text(json.dumps(dict(
                result='FAIL' if red else 'PASS',
                suites=[dict(id=s, status='FAIL') for s in red] + [dict(id='protocol-win', status='PASS')])), encoding='utf-8')
            return 1 if red else 0
        # A receipt of an earlier run is not this run's.
        (self.repo / '.local/gate-receipts/win').mkdir(parents=True, exist_ok=True)
        (self.repo / '.local/gate-receipts/win/20200101T000000Z-runner-win-win-ci.json').write_text(json.dumps(dict(
            result='FAIL', suites=[dict(id='stale', status='FAIL')])), encoding='utf-8')
        with mock.patch.object(self.daemon, 'winhost', winhost), \
                mock.patch.object(gate, 'load_suites', return_value=self.WIN_DOC) as load:
            self.daemon.win_run(self.c0)
        if calls[1:]:
            load.assert_called_once_with(self.daemon.gw / 'tools/qa/suites.json', self.daemon.gw / 'private/suites.json')
        self.assertIsNone(self.status()['current_win'])
        return calls

    def win_green(self):
        return gate_daemon.rev(self.repo, 'refs/endfield/green-win')

    def test_a_passing_win_run_syncs_tests_every_win_ci_suite_and_moves_green_win(self):
        calls = self.win_run(tests=[[]])
        gw = str(self.daemon.gw)
        logs = self.repo / f'.local/gate-daemon/logs/{self.c0[:12]}-win'
        self.assertEqual([(args, timeout) for args, timeout, _ in calls], [
            (('sync', '--checkout', gw, '--task', 'runner-win'), 1800),
            (('test', '--checkout', gw, '--task', 'runner-win', '--timeout', '3600', 'win-sync', 'protocol-win', 'helper-win',
              'electron-e2e-win'), 5400)])
        self.assertEqual([Path(log).parent for _, _, log in calls], [logs, logs])
        self.assertEqual(subprocess.run(['git', '-C', gw, 'rev-parse', 'HEAD'], capture_output=True,
                                        text=True).stdout.strip(), self.c0)
        self.assertEqual(self.win_green(), self.c0)
        [green] = self.events('green-win')
        self.assertEqual((green['sha'], Path(green['receipt']).name),
                         (self.c0, '20261218T000002Z-runner-win-win-ci.json'))
        status = self.status()
        self.assertEqual((status['win_verified'], status['last_win']['result'], status['last_win']['red']),
                         (self.c0, 'PASS', []))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertIn(f'green-win: {self.c0}', out.getvalue())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            gate_daemon.status(self.daemon, True)
        doc = json.loads(out.getvalue())
        self.assertEqual((doc['green_win'], doc['current_win'], doc['last_win']['sha']), (self.c0, None, self.c0))
        self.assertEqual(self.notes, [])

    def test_a_win_run_red_then_green_is_flaky_and_moves_green_win(self):
        calls = self.win_run(tests=[['agentd-unit-win'], []])
        self.assertEqual([args[0] for args, _, _ in calls], ['sync', 'test', 'test'])
        self.assertEqual(calls[1][0], calls[2][0])
        self.assertNotEqual(calls[1][2], calls[2][2])
        [flaky] = self.status()['flaky']
        self.assertEqual((flaky['sha'], flaky['suites']), (self.c0, ['agentd-unit-win']))
        self.assertEqual(self.win_green(), self.c0)
        self.assertEqual(self.events('red-win'), [])

    def test_a_win_run_red_twice_names_its_red_suites_fetches_the_host_logs_and_keeps_green_win(self):
        calls = self.win_run(tests=[['helper-win'], ['helper-win', 'electron-e2e-win']])
        self.assertEqual([args[0] for args, _, _ in calls], ['sync', 'test', 'test', 'fetch'])
        fetch = calls[3][0]
        self.assertEqual(fetch[:3], ('fetch', '--task', 'runner-win'))
        out = Path(fetch[fetch.index('--out') + 1])
        self.assertEqual(out.parent, self.repo / f'.local/gate-daemon/logs/{self.c0[:12]}-win')
        self.assertEqual(fetch[fetch.index('--checkout') + 1], str(self.daemon.gw))
        self.assertIsNone(self.win_green())
        [red] = self.events('red-win')
        self.assertEqual((red['sha'], red['suites'], red['log']), (self.c0, ['helper-win', 'electron-e2e-win'],
                                                                   str(calls[2][2])))
        self.assertEqual(Path(red['receipt']).name, '20261218T000003Z-runner-win-win-ci.json')
        self.assertEqual(self.notes[-1][0], 'Endfield 门禁红')
        status = self.status()
        self.assertEqual((status['win_verified'], status['last_win']['result'], status['last_win']['red']),
                         (self.c0, 'FAIL', ['helper-win', 'electron-e2e-win']))
        self.assertEqual(status.get('flaky', []), [])

    def test_a_failed_win_sync_is_an_error_and_leaves_the_green_unjudged(self):
        calls = self.win_run(sync=69)
        self.assertEqual([args[0] for args, _, _ in calls], ['sync'])
        [error] = self.events('error')
        self.assertEqual((error['tier'], error['sha']), ('win', self.c0))
        status = self.status()
        self.assertEqual((status.get('win_verified'), status.get('last_win')), (None, None))
        self.assertIsNone(self.win_green())
        # The same green is not tried again at once.
        self.write('private/remote/winhost.py', '')
        self.daemon.tick()
        self.assertEqual(self.win_tick(0), [])
        self.daemon.win_retry_at = 0.0
        self.assertEqual(self.win_tick(0), [self.c0])

    SERVE = ('import sys\n'
             'sys.path.insert(0, sys.argv[1])\n'
             'import gate_daemon\n'
             'gate_daemon.idle_seconds = lambda: None if sys.argv[3] == "None" else float(sys.argv[3])\n'
             'gate_daemon.POLL_S = float(sys.argv[4])\n'
             'gate_daemon.notify = lambda title, text: None\n'
             'sys.exit(gate_daemon.serve(gate_daemon.Daemon(sys.argv[2])))\n')

    def serve(self, idle, poll, **env):
        """serve of this checkout's gate_daemon.py on the test repo, with idle_seconds() idle, POLL_S poll and env."""
        with open(self.tmp / 'serve.log', 'w', encoding='utf-8') as out:
            proc = subprocess.Popen([sys.executable, '-I', '-c', self.SERVE, str(DAEMON.parent), str(self.repo), str(idle),
                                     str(poll)], stdout=out, stderr=subprocess.STDOUT, env=dict(os.environ, **env))
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        return proc

    def until(self, condition, seconds=30):
        deadline = time.monotonic() + seconds
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f'not reached in {seconds} s; serve log:\n' + (self.tmp / 'serve.log').read_text(encoding='utf-8'))
            time.sleep(0.05)

    def test_a_new_main_is_verified_while_a_mac_run_runs_and_a_reload_lets_that_run_finish(self):
        (self.ctl / 'hold-mac').touch()
        serve = self.serve(600, 0.2)
        # Runs before the kill: a stub left waiting would outlive the test.
        self.addCleanup((self.ctl / 'release-mac').touch)
        self.until(lambda: (self.ctl / 'mac-started').exists())
        self.assertEqual((self.ctl / 'mac-started').read_text(encoding='utf-8'), self.c0)
        # The mac run holds a gate slot: the reload lets it run on.
        self.assertEqual([t['label'] for t in gate_daemon.fifo_lock.holders('gate', self.daemon.locks)], ['gate mac'])
        c1 = self.reload_daemon()
        self.until(lambda: self.green() == c1)
        self.until(lambda: self.events('restart-wait'))
        [wait] = self.events('restart-wait')
        self.assertEqual((wait['mac']['sha'], wait['mac']['kind']), (self.c0, 'mac'))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon, False)
        self.assertIn(f'checking: {self.c0[:12]} (mac) since ', out.getvalue())
        self.assertIsNone(serve.poll())
        self.assertEqual((self.events('restart'), self.events('green-mac')), ([], []))
        self.assertFalse((self.ctl / 'reloaded').exists())
        (self.ctl / 'release-mac').touch()
        self.assertEqual(serve.wait(30), 0)
        self.assertEqual((self.ctl / 'reloaded').read_text(encoding='utf-8'), 'serve')
        lines = (self.repo / '.local/gate-daemon/events.jsonl').read_text(encoding='utf-8').splitlines()
        kinds = [json.loads(line)['event'] for line in lines]
        self.assertLess(kinds.index('green-mac'), kinds.index('restart'))
        self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), self.c0)
        self.assertEqual(self.status()['mac_verified'], self.c0)
        self.assertIsNone(self.status()['current_mac'])

    def reload_daemon(self):
        """Commits a gate_daemon.py that writes its argv[1] to $GATE_STUB_CTL/reloaded; returns the commit."""
        self.write('tools/qa/gate_daemon.py', 'import os, sys\n'
                                              'open(os.path.join(os.environ["GATE_STUB_CTL"], "reloaded"), "w").write(sys.argv[1])\n')
        return self.commit('Change the runner')

    def test_a_reload_stops_a_mac_run_that_waits_for_a_gate_slot_and_records_no_mac_verdict(self):
        fifo = gate_daemon.fifo_lock
        # A session's gate run holds the only slot the mac run could get for an hour.
        session = fifo.enter(self.daemon.locks / 'gate.queue', 'session', False)
        self.addCleanup(fifo.leave, session)
        self.assertIsNotNone(fifo.wait('gate', self.daemon.locks, session, 'session', None, stop=lambda: True))
        (self.ctl / 'hold-mac').touch()
        serve = self.serve(600, 0.2, AAC_LOCK_ADMIT_S='3600')
        self.until(lambda: [(t['label'], t['holding']) for t in fifo.queue('gate', self.daemon.locks)]
                   == [('session', True), ('gate mac', False)])
        c1 = self.reload_daemon()
        self.until(lambda: (self.ctl / 'reloaded').exists())
        self.assertEqual(serve.wait(30), 0)
        self.assertFalse((self.ctl / 'mac-started').exists())
        [stopped] = self.events('mac-stopped')
        self.assertEqual(stopped['sha'], self.c0)
        self.assertEqual((self.events('red-mac'), self.events('green-mac'), self.events('rerun')), ([], [], []))
        status = self.status()
        self.assertEqual((status.get('mac_verified'), status.get('last_mac'), status['current_mac']), (None, None, None))
        self.assertEqual(status['verified'], c1)

    def test_a_move_of_main_wakes_serve_before_its_poll(self):
        hook = self.repo / '.git/hooks/reference-transaction'
        hook.write_text(gate_daemon.main_moved.HOOK, encoding='utf-8')
        hook.chmod(0o755)
        self.serve(None, 600)
        self.until(lambda: gate_daemon.rev(self.repo, gate_daemon.GREEN) == self.c0)
        c1 = self.commit_file('one', 'x', 'one')
        self.until(lambda: self.green() == c1, 15)

    def test_sigterm_to_serve_stops_the_running_gate(self):
        self.write('tools/qa/gate.py', 'import os, time\n'
                                       'from pathlib import Path\n'
                                       'pid = Path(os.environ["GATE_STUB_CTL"], "gate-pid")\n'
                                       'pid.with_suffix(".tmp").write_text(str(os.getpid()))\n'
                                       'pid.with_suffix(".tmp").replace(pid)\n'
                                       'time.sleep(600)\n')
        self.commit('A gate that runs on')
        serve = self.serve(None, 600)
        self.until(lambda: (self.ctl / 'gate-pid').exists())
        pid = int((self.ctl / 'gate-pid').read_text(encoding='utf-8'))

        def stop():
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
        self.addCleanup(stop)
        serve.send_signal(signal.SIGTERM)
        serve.wait(10)

        def gone():
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            return False
        self.until(gone, 10)

    def test_pack_reinstalls_web_and_electron_packages_before_building(self):
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text(f'#!/bin/bash\necho "npm $*" >> {self.ctl}/tools.log\n', encoding='utf-8')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', f'echo "build $*" >> {self.ctl}/tools.log\n'
                                            'mkdir -p "app/build/releases/new/Agentic Complex.app"\n'
                                            ': > app/build/releases/.DS_Store\n'
                                            'echo "{\\"release_ready\\": true, \\"app\\": \\"$PWD/app/build/releases/new/Agentic Complex.app\\"}"\n')
        c1 = self.commit('Add build stub')
        self.daemon.tick()
        releases = self.repo / '.claude/worktrees/pk/app/build/releases'
        self.daemon.prepare(releases.parents[2])
        (releases / 'old/Agentic Complex.app').mkdir(parents=True)
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        self.assertEqual(gate_daemon.pack(self.daemon), 0)
        self.assertEqual((self.ctl / 'tools.log').read_text(encoding='utf-8').splitlines(),
                         ['npm --prefix web ci --ignore-scripts --prefer-offline',
                          'npm --prefix app/electron ci --ignore-scripts --prefer-offline',
                          'build '])
        self.assertEqual(subprocess.run(['git', '-C', str(self.repo / '.claude/worktrees/pk'), 'rev-parse', 'HEAD'],
                                        capture_output=True, text=True).stdout.strip(), c1)
        self.assertEqual(sorted(p.name for p in releases.iterdir()), ['.DS_Store', 'new'])
        self.assertEqual(gate_daemon.pack(self.daemon, beta=True), 0)
        self.assertEqual((self.ctl / 'tools.log').read_text(encoding='utf-8').splitlines()[-1], 'build --channel beta')

    def test_pack_reports_a_failed_build_whose_output_ends_in_a_multiline_json_object(self):
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text('#!/bin/bash\n', encoding='utf-8')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', 'echo "{\\"release_ready\\": false}"\nprintf "{\\n  \\"result\\": \\"FAIL\\"\\n}\\n"\nexit 1\n')
        self.commit('Add failing build stub')
        self.daemon.tick()
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        self.assertEqual(gate_daemon.pack(self.daemon), 1)

    def electron_pack(self):
        """A main whose sources the fingerprint reads, npm and build_app stubs, and an electron profile; (sha, profile)."""
        for relative in source_fingerprint.EXTRA_FILES:
            if not (self.repo / relative).exists():
                self.write(relative, 'stub\n')
        self.write('app/electron/src/main.ts', 'main\n')
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text('#!/bin/bash\n', encoding='utf-8')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', f'echo "build $AAC_RELEASE_PROFILE" >> {self.ctl}/tools.log\n'
                                            'mkdir -p "app/build/releases/new/Agentic Complex.app"\n'
                                            'echo "{\\"release_ready\\": true, \\"app\\": \\"$PWD/app/build/releases/new/Agentic Complex.app\\"}"\n')
        sha = self.commit('Add build stub')
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        profile = self.tmp / 'electron.json'
        profile.write_text(json.dumps(dict(character_catalog='characters/library/current.json', ui_art=None)), encoding='utf-8')
        return sha, profile

    def built(self):
        path = self.ctl / 'tools.log'
        return path.read_text(encoding='utf-8').splitlines() if path.exists() else []

    def test_pack_with_a_profile_gates_main_under_it_first_then_builds_with_it(self):
        sha, profile = self.electron_pack()
        self.assertEqual(gate_daemon.pack(self.daemon, profile), 0)
        [call] = self.calls()
        gr = self.repo / '.claude/worktrees/gr'
        self.assertEqual((call['head'], call['release_profile']), (sha, str(profile)))
        self.assertEqual(call['argv'], ['--profile', 'commit', '--checkout', str(gr),
                                        '--logs', str(self.repo / '.local/gate-daemon/logs' / f'{sha[:12]}-commit')])
        self.assertEqual(self.built(), [f'build {profile}'])

    def test_pack_with_a_profile_and_a_receipt_of_its_fingerprint_builds_without_gating(self):
        _, profile = self.electron_pack()
        with mock.patch.dict(os.environ, AAC_RELEASE_PROFILE=str(profile)):
            fingerprint = source_fingerprint.compute(self.repo)[1]
            runner = gate_receipt.runner_digest(self.repo)
        self.assertNotEqual(source_fingerprint.compute(self.repo)[1], fingerprint)
        receipts = gate_receipt
        receipts.write(receipts.build(
            profile='commit', result='PASS', partial=False, started_at='2026-11-20T00:00:00Z',
            source=dict(fingerprint=fingerprint, changed_during_run=False),
            suites_sha256=receipts._sha256(self.repo, []), runner_sha256=runner),
            store=receipts.store_dir(self.repo))
        self.assertEqual(gate_daemon.pack(self.daemon, profile), 0)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.built(), [f'build {profile}'])

    def test_pack_with_a_profile_whose_gate_fails_twice_builds_nothing(self):
        self.write('broken', 'web')
        sha, profile = self.electron_pack()
        self.assertEqual(gate_daemon.pack(self.daemon, profile), 1)
        self.assertEqual([Path(c['argv'][-1]).name for c in self.calls()], [f'{sha[:12]}-commit', f'{sha[:12]}-commit-rerun'])
        self.assertEqual(self.built(), [])

    def test_release_with_a_profile_gates_main_under_it(self):
        _, profile = self.electron_pack()
        daemon = [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'release', '--profile', str(profile)]
        result = subprocess.run(daemon, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([(c['argv'][1], c['release_profile']) for c in self.calls()], [('release', str(profile))])

    def verdict(self, *mine):
        return gate_daemon.verdict(self.daemon, mine[-1], list(mine))

    def test_wait_names_a_red_mac_profile_and_the_last_mac_pass_and_nothing_when_mac_passed(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        subprocess.run(['git', '-C', str(self.repo), 'update-ref', gate_daemon.GREEN_MAC, f'{c1}^'], check=True)
        self.daemon.update(last_mac=dict(sha=c1, result='FAIL', red=['render-quality'], finished_at='2026-12-07T00:00:00Z'))
        self.assertEqual(gate_daemon.mac_note(self.daemon),
                         f'MAC RED {c1[:12]}: render-quality (last mac PASS {gate_daemon.rev(self.repo, f"{c1}^")[:12]}, '
                         f'1 main commits ago); logs {self.daemon.logs / (c1[:12] + "-mac")}')
        self.daemon.update(last_mac=dict(sha=c1, result='PASS', red=[], finished_at='2026-12-07T00:00:00Z'))
        self.assertIsNone(gate_daemon.mac_note(self.daemon))

    def test_wait_has_no_verdict_until_the_runner_judges_the_commits_then_passes_with_green(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        self.assertIsNone(self.verdict(c1))
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 0)
        self.assertTrue(line.startswith(f'RUNNER PASS {c1[:12]}'), line)

    def test_wait_blocks_on_suites_red_before_its_commits_and_reports_a_new_red_suite(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        c2 = self.commit_file('two', 'x', 'two')
        self.daemon.tick()
        code, report = self.verdict(c2)
        self.assertEqual(code, 2)
        self.assertTrue(report.startswith(f'RUNNER BLOCKED {c2[:12]}: agentd were red on main before'), report)
        self.assertEqual(self.verdict(c1)[0], 1)
        c3 = self.commit_file('broken-also', 'web', 'Break web')
        self.daemon.tick()
        code, report = self.verdict(c3)
        self.assertEqual(code, 1)
        self.assertTrue(report.startswith(f'RUNNER RED {c3[:12]}: web red'), report)

    def test_a_suite_that_turned_green_and_red_again_with_these_commits_is_new(self):
        self.daemon.tick()
        self.commit_file('broken', 'agentd web', 'Break agentd and web')
        self.daemon.tick()
        self.commit_file('broken', 'agentd', 'Fix web')
        self.daemon.tick()
        c3 = self.commit_file('broken-also', 'web', 'Break web again')
        self.daemon.tick()
        code, report = self.verdict(c3)
        self.assertEqual(code, 1, report)
        self.assertTrue(report.startswith(f'RUNNER RED {c3[:12]}: web red'), report)

    def test_a_mac_profile_without_suites_moves_no_green_mac(self):
        (self.ctl / 'empty').touch()
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600):
            self.daemon.tick()
            self.daemon.mac_tick()
        self.assertEqual(self.calls()[-1]['argv'][:2], ['--profile', 'mac'])
        self.assertIsNone(gate_daemon.rev(self.repo, gate_daemon.GREEN_MAC))

    def test_wait_takes_no_red_of_a_commit_merged_in_beside_its_own(self):
        self.daemon.tick()
        self.git('checkout', '-q', '-b', 'topic')
        tip = self.commit_file('topic', 'x', 'topic')
        self.git('checkout', '-q', 'main')
        self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        self.git('merge', '-q', '--no-ff', '-m', 'Merge topic', 'topic')
        self.assertIsNone(self.verdict(tip))

    def test_wait_refuses_a_base_that_is_not_an_ancestor_of_its_tip(self):
        self.daemon.tick()
        self.git('checkout', '-q', '-b', 'other')
        other = self.commit_file('other', 'x', 'other')
        self.git('checkout', '-q', 'main')
        tip = self.commit_file('one', 'x', 'one')
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(gate_daemon.wait(self.daemon, f'{other}..{tip}'), 4)
            self.assertEqual(gate_daemon.wait(self.daemon, other), 4)
            self.assertEqual(gate_daemon.wait(self.daemon, f'{tip}^..0123456789ab'), 4)
        self.assertIn('is not an ancestor of', err.getvalue())
        self.assertIn('names no commit on main', err.getvalue())

    def test_ensure_keeps_a_hook_it_did_not_install(self):
        hook = self.repo / '.git/hooks/reference-transaction'
        hook.write_text('#!/bin/sh\necho mine\n', encoding='utf-8')
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(gate_daemon.ensure(self.daemon), 1)
        self.assertEqual(hook.read_text(encoding='utf-8'), '#!/bin/sh\necho mine\n')
        self.assertIn(str(hook), err.getvalue())

    def test_ensure_installs_the_hook_where_core_hooks_path_points_and_makes_it_executable(self):
        self.git('config', 'core.hooksPath', 'githooks')
        hook = self.repo / 'githooks/reference-transaction'
        with mock.patch.object(self.daemon, 'checkout') as checkout, \
                mock.patch.object(self.daemon, 'running_pid', return_value=os.getpid()):
            self.assertEqual(gate_daemon.ensure(self.daemon), 0)
            self.assertEqual(hook.read_text(encoding='utf-8'), gate_daemon.main_moved.HOOK)
            hook.chmod(0o644)
            gate_daemon.ensure(self.daemon)
        checkout.assert_not_called()
        self.assertTrue(os.access(hook, os.X_OK))

    def test_ensure_leaves_an_installed_hook_untouched(self):
        hook = self.repo / '.git/hooks/reference-transaction'
        with mock.patch.object(self.daemon, 'running_pid', return_value=os.getpid()):
            gate_daemon.ensure(self.daemon)
            first = hook.stat()
            time.sleep(0.01)
            gate_daemon.ensure(self.daemon)
        second = hook.stat()
        self.assertEqual((second.st_mtime_ns, second.st_ino), (first.st_mtime_ns, first.st_ino))

    def test_ensure_stops_a_gate_left_running_in_gr_before_checkout(self):
        left = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(600)',
                                 str(self.daemon.gr / 'tools/qa/gate.py')])
        self.addCleanup(lambda: (left.kill(), left.wait()))
        popen = subprocess.Popen

        def start(argv, **kw):
            return popen(argv, **kw) if argv[-1] != 'serve' else mock.Mock(pid=1)
        out = io.StringIO()
        with mock.patch.object(gate_daemon.subprocess, 'Popen', start), contextlib.redirect_stdout(out):
            self.assertEqual(gate_daemon.ensure(self.daemon), 0)
        self.assertIsNotNone(left.poll())
        self.assertIn(f'gate-daemon: stopped gate.py left running in {self.daemon.gr}: pids {left.pid}', out.getvalue())

    def test_status_updates_from_two_processes_all_land(self):
        script = ('import sys\n'
                  'sys.path.insert(0, sys.argv[1])\n'
                  'import gate_daemon\n'
                  'daemon = gate_daemon.Daemon(sys.argv[2])\n'
                  'for i in range(200):\n'
                  '    daemon.update(**{f"{sys.argv[3]}{i}": i})\n')
        writers = [subprocess.Popen([sys.executable, '-I', '-c', script, str(DAEMON.parent), str(self.repo), name])
                   for name in ('a', 'b')]
        for writer in writers:
            self.assertEqual(writer.wait(60), 0)
        status = self.status()
        self.assertEqual(sorted(k for k in status if k[0] in 'ab'), sorted(f'{n}{i}' for n in 'ab' for i in range(200)))

    def test_ensure_installs_a_git_hook_that_records_who_moved_main_and_red_names_them(self):
        self.daemon.tick()
        with mock.patch.object(self.daemon, 'running_pid', return_value=os.getpid()):
            gate_daemon.ensure(self.daemon)
        self.git('checkout', '-q', '-b', 'work')
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.git('checkout', '-q', 'main')
        landed = self.repo / '.local/gate-daemon/landed.jsonl'
        self.assertFalse(landed.exists())
        with mock.patch.dict(os.environ, CLAUDE_CODE_SESSION_ID='mine'):
            self.git('merge', '-q', '--ff-only', 'work')
        with open(landed, 'a', encoding='utf-8') as f:
            f.write('{"session": "half-writ')
        [record] = gate_daemon.read_jsonl(landed)
        self.assertEqual((record['session'], record['base'], record['tip'], record['commits'], record['cwd']),
                         ('mine', self.c0, c1, [c1], str(self.repo)))
        self.assertEqual(record['processes'][:2], ['sh', 'git'])
        self.daemon.tick()
        [red] = self.events('red')
        self.assertEqual(red['commits'][0]['landed_by']['session'], 'mine')
        self.assertEqual(gate_daemon.landed_by(red['commits'][0]), 'landed by Claude session mine')

    def test_wait_stops_when_the_runner_is_not_running(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = gate_daemon.wait(self.daemon, c1)
        self.assertEqual(code, 3)
        self.assertTrue(out.getvalue().startswith(f'RUNNER STOPPED before judging {c1[:12]}'))

    def commit_file(self, name, text, subject):
        self.write(name, text)
        return self.commit(subject)

    def test_tick_asks_for_restart_when_the_checked_out_daemon_differs(self):
        self.daemon.tick()
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8') + '\n# changed\n')
        self.commit('Change the daemon')
        self.assertTrue(self.daemon.tick())

    def test_serve_keeps_its_lock_across_exec(self):
        self.daemon.prepare(self.daemon.gr)
        # On reload, probe the lock before serve reopens it, then leave after its first tick.
        self.write('tools/qa/gate_daemon.py',
                   'import fcntl, sys\n'
                   f'sys.path.insert(0, {str(DAEMON.parent)!r})\n'
                   'import gate_daemon\n'
                   f'daemon = gate_daemon.Daemon({str(self.repo)!r})\n'
                   'gate_daemon.idle_seconds = lambda: None\n'
                   'with daemon.daemon_lock.open() as lock:\n'
                   '    try: fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)\n'
                   '    except BlockingIOError: pass\n'
                   '    else: sys.exit("singleton lock released during exec")\n'
                   'daemon.tick = lambda: sys.exit(0)\n'
                   'sys.exit(gate_daemon.serve(daemon))\n')
        self.commit('Update runner')
        done = subprocess.run([sys.executable, '-I', str(self.daemon.gr / 'tools/qa/gate_daemon.py'), 'serve'],
                              capture_output=True, text=True, timeout=10)
        self.assertEqual(done.returncode, 0, done.stderr)
        first, restarted = self.events('serve')
        self.assertEqual(first['pid'], restarted['pid'])

    def test_ensure_starts_the_daemon_of_main_when_a_stopped_runner_left_gr_on_an_older_commit(self):
        self.daemon.tick()
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8') + '\n# main\n')
        main = self.commit('Change the daemon')
        gr = self.repo / '.claude/worktrees/gr'
        subprocess.run(['git', '-C', str(gr), 'checkout', '-q', '--detach', self.c0], check=True)
        started, popen = [], subprocess.Popen

        def start(argv, **kw):
            if argv[-1] != 'serve':
                return popen(argv, **kw)
            started.append((argv, (gr / 'tools/qa/gate_daemon.py').read_text(encoding='utf-8')))
            return mock.Mock(pid=1)
        with mock.patch.object(gate_daemon.subprocess, 'Popen', start):
            self.assertEqual(gate_daemon.ensure(self.daemon), 0)
        self.assertEqual(self.git('-C', str(gr), 'rev-parse', 'HEAD'), main)
        self.assertEqual(started[0][0][2], str(gr / 'tools/qa/gate_daemon.py'))
        self.assertTrue(started[0][1].endswith('# main\n'))

    def test_existing_venv_in_a_checkout_is_left_alone(self):
        gr = self.repo / '.claude/worktrees/gr'
        self.daemon.prepare(gr)
        (gr / 'agent/.venv/bin/python').write_text('kept', encoding='utf-8')
        self.daemon.tick()
        self.assertEqual((gr / 'agent/.venv/bin/python').read_text(encoding='utf-8'), 'kept')

    def test_the_runner_syncs_the_venv_to_the_checked_out_locks_only_when_they_change(self):
        gr = self.repo / '.claude/worktrees/gr'
        venv_python = gr / 'agent/.venv/bin/python'
        uv_log = self.ctl / 'uv.log'
        sync = (f'pip install --python {venv_python} --require-hashes --only-binary=:all: '
                f'-r {gr}/agent/agentd/requirements-character-agent.lock -r {gr}/app/packaging/requirements-content.lock')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text(encoding='utf-8').splitlines(), [sync])
        self.write('notes.txt', 'no lock change')
        self.commit('No lock change')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text(encoding='utf-8').splitlines(), [sync])
        self.write('app/packaging/requirements-content.lock', 'numpy==2 --hash=sha256:' + '1' * 64 + '\n')
        c2 = self.commit('Add numpy')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text(encoding='utf-8').splitlines(), [sync, sync])
        self.assertEqual(self.calls()[-1]['head'], c2)

    def test_link_gives_a_session_worktree_the_runner_inputs_and_a_venv(self):
        wt = self.tmp / 'session-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        daemon = [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'link']
        self.assertEqual(subprocess.run(daemon + [str(wt)], capture_output=True).returncode, 0)
        self.assertEqual((wt / 'agent/.venv/bin/python').read_text(encoding='utf-8'), 'stub')
        self.assertFalse((wt / 'agent/.venv').is_symlink())
        for name in ['private', '.local/gate-receipts', '.local/output/rel-1', '.local/output/ui-art-1']:
            self.assertEqual((wt / name).resolve(), self.repo / name)
        # The voice engine caches a release build fills: shared with the main checkout, which has them before any build ran.
        for name in ['.local/cache/gsv-server', '.local/cache/gsv-frontend', '.local/cache/breeze-server',
                     '.local/cache/voice-frontend-wheels']:
            self.assertEqual(os.readlink(wt / name), str(self.repo / name))
            self.assertTrue((wt / name).is_dir(), name)
        self.assertNotEqual(subprocess.run(daemon + [str(self.repo)], capture_output=True).returncode, 0)

    def test_link_gives_each_worktree_the_pi_runtime_its_own_lock_pins(self):
        pi_log = self.ctl / 'pi.log'
        old, same, new = (self.tmp / name for name in ('old-wt', 'same-wt', 'new-wt'))
        for wt in (old, same, new):
            self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        self.daemon.link(old)
        self.daemon.link(same)
        self.assertEqual(os.readlink(old / '.local/pi-runtime'), os.readlink(same / '.local/pi-runtime'))
        self.assertTrue((old / '.local/pi-runtime/node_modules').is_dir())
        self.assertFalse(os.access(old / '.local/pi-runtime/node_modules', os.W_OK))
        self.assertEqual(len(pi_log.read_text(encoding='utf-8').splitlines()), 1)
        # A branch that moves Pi to another version gets its own install; the others keep theirs.
        (new / 'agent/agentd/character_agent/pi-runtime/package-lock.json').write_text('{"pi": 2}\n', encoding='utf-8')
        self.daemon.link(new)
        self.assertNotEqual(os.readlink(new / '.local/pi-runtime'), os.readlink(old / '.local/pi-runtime'))
        self.assertEqual(len(pi_log.read_text(encoding='utf-8').splitlines()), 2)
        self.assertTrue((old / '.local/pi-runtime/node_modules').is_dir())
        # Linking again after the lock went back points the worktree at the old install without a new one.
        (new / 'agent/agentd/character_agent/pi-runtime/package-lock.json').write_text('{"pi": 1}\n', encoding='utf-8')
        self.daemon.link(new)
        self.assertEqual(os.readlink(new / '.local/pi-runtime'), os.readlink(old / '.local/pi-runtime'))
        self.assertEqual(len(pi_log.read_text(encoding='utf-8').splitlines()), 2)

    def test_link_keeps_a_worktree_s_own_private_copy_and_links_the_rest(self):
        wt = self.tmp / 'own-private-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        shutil.copytree(self.repo / 'private', wt / 'private')
        (wt / 'private/renderer').mkdir(parents=True)
        (wt / 'private/renderer/x.swift').write_text('edited', encoding='utf-8')
        self.daemon.link(wt)
        self.assertFalse((wt / 'private').is_symlink())
        self.assertEqual((wt / 'private/renderer/x.swift').read_text(encoding='utf-8'), 'edited')
        self.assertTrue((wt / '.local/gate-receipts').is_symlink())

    def test_link_gives_the_whole_fixed_library_when_the_profile_names_it(self):
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/library/current.json', ui_art=None)))
        (self.repo / '.local/library/packages/si').mkdir(parents=True)
        wt = self.tmp / 'library-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        self.daemon.link(wt)
        self.assertEqual(os.readlink(wt / '.local/library'), str(self.repo / '.local/library'))
        self.assertTrue((wt / '.local/library/packages/si').is_dir())

    def test_link_gives_the_props_directory_the_profile_names(self):
        self.write('private/release/release.json', json.dumps(dict(
            character_catalog='.local/library/current.json', ui_art=None, props='.local/props/cardtable.acchar')))
        self.write('.local/props/cardtable.acchar', 'props')
        wt = self.tmp / 'props-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        self.daemon.link(wt)
        self.assertEqual(os.readlink(wt / '.local/props'), str(self.repo / '.local/props'))
        self.assertEqual((wt / '.local/props/cardtable.acchar').read_text(encoding='utf-8'), 'props')

    def test_link_without_a_local_profile_takes_only_what_the_public_profile_names(self):
        wt = self.tmp / 'public-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        shutil.rmtree(self.repo / 'private')
        self.daemon.link(wt)
        self.assertFalse((wt / 'private').exists())
        self.assertTrue((wt / '.local/gate-receipts').is_symlink())
        self.assertFalse((wt / '.local/output').exists())
        self.assertFalse((wt / 'characters/library/current.json').is_symlink())

    def test_second_serve_exits_immediately_while_the_first_holds_the_lock(self):
        self.daemon.update(verified=self.c0)
        cli = [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py')]
        first = subprocess.Popen(cli + ['serve'], stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (first.kill(), first.wait(), first.stdout.close()))
        self.assertEqual(json.loads(first.stdout.readline())['event'], 'serve')
        second = subprocess.run(cli + ['serve'], capture_output=True, text=True, timeout=5)
        self.assertEqual(second.returncode, 1)
        self.assertIn(f'already running (pid {first.pid})', second.stderr)
        self.assertEqual(len(self.events('serve')), 1)
        with self.daemon.daemon_lock.open(encoding='utf-8') as lock:
            self.assertEqual(int(lock.read()), first.pid)
            with self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        running = subprocess.run(cli + ['ensure'], capture_output=True, text=True, check=True)
        self.assertIn(f'running, pid {first.pid}', running.stdout)
        first.kill()
        first.wait()
        # A stale PID in the unlocked file can belong to a live process again.
        self.daemon.daemon_lock.write_text(f'{os.getpid()}\n', encoding='utf-8')
        doc = json.loads(subprocess.check_output(cli + ['status', '--json']))
        self.assertEqual((doc['running'], doc['pid']), (False, None))

    def test_status_says_how_far_main_is_ahead_of_green(self):
        run = lambda: json.loads(subprocess.run(
            [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'status', '--json'],
            check=True, capture_output=True, text=True).stdout)
        doc = run()
        self.assertEqual((doc['running'], doc['green'], doc['main'], doc['ahead']), (False, None, self.c0, None))
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        doc = run()
        self.assertEqual((doc['green'], doc['main'], doc['ahead'], doc['last']['sha']), (self.c0, c1, 1, self.c0))

    def test_logs_keep_the_newest_ten_directories(self):
        logs = self.repo / '.local/gate-daemon/logs'
        for n in range(12):
            (logs / f'{n:012d}').mkdir(parents=True)
            os.utime(logs / f'{n:012d}', (n, n))
        gate_daemon.prune(logs)
        self.assertEqual(sorted(p.name for p in logs.iterdir()), [f'{n:012d}' for n in range(2, 12)])


if __name__ == '__main__':
    unittest.main()
