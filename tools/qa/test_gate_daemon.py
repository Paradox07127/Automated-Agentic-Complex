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
        marker = ctl / 'mac-started'
        marker.with_suffix('.tmp').write_text(head)
        marker.with_suffix('.tmp').replace(marker)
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
        self.write('agent/agentd/character_agent/pi-runtime/package.json', '{"name": "pi"}\n')
        self.write('agent/agentd/character_agent/pi-runtime/RUNTIME.md', 'Pi\n')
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
        for queue in ('land', 'gate'):
            with gate_daemon.fifo_lock.held(queue, 'development in progress', self.daemon.locks):
                self.daemon.tick()
                self.assertEqual(len(self.calls()), 1)
        self.daemon.tick()
        self.assertEqual(len(self.calls()), 2)
        self.assertIn('--no-cache', self.calls()[1]['argv'])
        self.assertEqual(self.status()['last_full']['sha'], self.c0)
        self.daemon.tick()
        self.assertEqual(len(self.calls()), 2)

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
        self.assertEqual(self.notes[-1][0], 'Agentic Complex 门禁红')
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

    def test_the_mac_profile_waits_for_an_idle_mac(self):
        for idle in (10, None):
            with self.subTest(idle=idle), mock.patch.object(gate_daemon, 'idle_seconds', lambda: idle):
                self.commit_file('one', str(idle), f'idle {idle}')
                self.daemon.tick()
                self.daemon.mac_tick(threading.Event())
                self.assertNotIn('mac', [c['argv'][1] for c in self.calls()])
                self.assertIsNone(self.daemon.load().get('mac_verified'))

    def win_tick(self, busy):
        """win_tick with win_gpu_busy() returning busy; the shas win_run was called with."""
        runs = []
        with mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: busy), \
                mock.patch.object(self.daemon, 'win_run', lambda sha, reloading: runs.append(sha)):
            self.daemon.win_tick(threading.Event())
        return runs

    WIN_DOC = {'suites': {}, 'profiles': {'win-ci': {'phases': [
        {'lanes': [['win-sync', 'protocol-win'], ['helper-win']]}, {'lanes': [[{'suites': ['electron-e2e-win']}]]}]}}}

    def win_run(self, sync=0, tests=(), gpu=0, calls=None, reloading=None):
        """win_run on c0 with Daemon.winhost replaced and the host's GPU gpu percent busy: sync exits sync, each test
        exits 1 with a receipt whose red suites are the next of tests, or 0 when none, or exits the next of tests without
        a receipt when that is a code; returns the calls (into calls when given) as (args, timeout, log)."""
        import gate
        calls, tests = [] if calls is None else calls, list(tests)
        store = self.daemon.gw / '.local/gate-receipts/win'

        def winhost(log, timeout, *args):
            calls.append((args, timeout, log))
            if args[0] == 'sync':
                return sync
            if args[0] != 'test':
                return 0
            red = tests.pop(0)
            if isinstance(red, int):
                return red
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
                mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: gpu), \
                mock.patch.object(gate, 'load_suites', return_value=self.WIN_DOC) as load:
            self.daemon.win_run(self.c0, reloading or threading.Event())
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
        self.assertEqual(self.notes[-1][0], 'Agentic Complex 门禁红')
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

    def test_a_win_test_that_reaches_no_host_or_leaves_no_receipt_is_an_error_and_judges_nothing(self):
        # winhost.py test: 69 the host is unreachable, 124 ssh timed out, 1 without a receipt a failed scp.
        for n, code in enumerate((69, 124, 1), 1):
            with self.subTest(code=code):
                self.daemon.win_retry_at = 0.0
                calls = self.win_run(tests=[code])
                self.assertEqual([args[0] for args, _, _ in calls], ['sync', 'test'])
                errors = self.events('error')
                self.assertEqual(len(errors), n)
                self.assertEqual((errors[-1]['tier'], errors[-1]['sha']), ('win', self.c0))
                self.assertGreater(self.daemon.win_retry_at, time.monotonic())
                status = self.status()
                self.assertEqual((status.get('win_verified'), status.get('last_win'), status.get('flaky')), (None, None, None))
                self.assertEqual((self.events('red-win'), self.events('rerun')), ([], []))
                self.assertIsNone(self.win_green())
                self.assertEqual(self.notes, [])

    def queued(self, name, count):
        """Waits until the lock name has count tickets in the test repo's lock directory."""
        deadline = time.monotonic() + 10
        while len(gate_daemon.fifo_lock.queue(name, self.daemon.locks)) < count:
            if time.monotonic() > deadline:
                self.fail(f'{name} never had {count} tickets')
            time.sleep(0.05)

    def test_a_win_test_waits_for_one_of_the_two_win_gate_slots_the_session_win_gates_hold(self):
        calls, done = [], []
        with contextlib.ExitStack() as sessions:
            for n in range(2):
                sessions.enter_context(gate_daemon.fifo_lock.held('win-gate', f'gate win-ci wt{n}', self.daemon.locks))
            run = threading.Thread(target=lambda: done.append(self.win_run(tests=[[]], calls=calls)))
            run.start()
            self.addCleanup(run.join, 30)
            self.queued('win-gate', 3)
            self.assertEqual([args[0] for args, _, _ in calls], ['sync'])
        run.join(30)
        self.assertEqual([args[0] for args, _, _ in calls], ['sync', 'test'])
        self.assertEqual(len(done), 1)
        self.assertEqual(self.win_green(), self.c0)
        self.assertEqual(gate_daemon.fifo_lock.queue('win-gate', self.daemon.locks), [])

    def test_a_busy_or_unreachable_host_gpu_after_the_sync_defers_the_win_test_without_a_verdict(self):
        self.write('.local/gate-daemon/events.jsonl', '')
        for gpu in (gate_daemon.WIN_BUSY_GPU, None):
            with self.subTest(gpu=gpu):
                self.daemon.win_retry_at = 0.0
                calls = self.win_run(tests=[[]], gpu=gpu)
                self.assertEqual([args[0] for args, _, _ in calls], ['sync'])
                self.assertGreater(self.daemon.win_retry_at, time.monotonic())
                status = self.status()
                self.assertEqual((status.get('win_verified'), status.get('last_win')), (None, None))
                self.assertEqual((self.events('red-win'), self.events('green-win')), ([], []))

    def test_a_reload_during_gpu_or_idle_checks_starts_no_device_run(self):
        self.write('private/remote/winhost.py', '')
        self.daemon.tick()
        reloading, calls = threading.Event(), []
        with mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: reloading.set() or 0), \
                mock.patch.object(self.daemon, 'winhost', lambda log, timeout, *args: calls.append(args) or 0):
            self.daemon.win_tick(reloading)
        self.assertEqual(calls, [])
        self.assertFalse(self.daemon.gw.exists())
        self.assertIsNone(self.status().get('win_verified'))

        reloading = threading.Event()
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: reloading.set() or 600):
            self.daemon.mac_tick(reloading)
        self.assertEqual([c['argv'][1] for c in self.calls()], ['commit'])
        self.assertIsNone(self.status().get('mac_verified'))

    def test_a_reload_that_starts_while_a_win_run_waits_for_runner_win_checks_out_nothing(self):
        reloading, calls, done = threading.Event(), [], []
        with gate_daemon.fifo_lock.held('runner-win', 'another win run', self.daemon.locks):
            run = threading.Thread(target=lambda: done.append(self.win_run(tests=[[]], calls=calls, reloading=reloading)))
            run.start()
            self.addCleanup(run.join, 30)
            self.queued('runner-win', 2)
            reloading.set()
        run.join(30)
        self.assertEqual(done, [[]])
        self.assertFalse(self.daemon.gw.exists())
        self.assertIsNone(self.status().get('win_verified'))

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

    def test_pack_with_a_profile_whose_gate_fails_twice_builds_nothing(self):
        self.write('broken', 'web')
        sha, profile = self.electron_pack()
        self.assertEqual(gate_daemon.pack(self.daemon, profile), 1)
        self.assertEqual([Path(c['argv'][-1]).name for c in self.calls()], [f'{sha[:12]}-commit', f'{sha[:12]}-commit-rerun'])
        self.assertEqual(self.built(), [])

    def test_pack_prunes_only_beside_the_release_it_kept(self):
        self.electron_pack()
        self.write('app/' + 'build_app.sh', 'mkdir -p app/build/releases/old out/old "out/new/Agentic Complex.app"\n'
                                            'echo "{\\"release_ready\\": true, \\"app\\": \\"$PWD/out/new/Agentic Complex.app\\"}"\n')
        self.commit('Build into out')
        self.assertEqual(gate_daemon.pack(self.daemon), 0)
        self.assertEqual(sorted(p.name for p in (self.daemon.pk / 'out').iterdir()), ['new'])
        self.assertTrue((self.daemon.pk / 'app/build/releases/old').is_dir())

    def test_checkout_refuses_a_runner_path_that_is_not_its_worktree(self):
        self.daemon.gr.mkdir(parents=True)
        (self.daemon.gr / 'agent/.venv').mkdir(parents=True)
        self.write('characters/library/current.json', '{"edited": true}')
        with self.assertRaisesRegex(RuntimeError, 'not a worktree'):
            self.daemon.checkout(self.daemon.gr, self.c0)
        self.assertEqual((self.repo / 'characters/library/current.json').read_text(encoding='utf-8'), '{"edited": true}')

    def verdict(self, *mine):
        return gate_daemon.verdict(self.daemon, mine[-1], list(mine))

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

    def test_ensure_keeps_a_hook_it_did_not_install(self):
        hook = self.repo / '.git/hooks/reference-transaction'
        hook.write_text('#!/bin/sh\necho mine\n', encoding='utf-8')
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(gate_daemon.ensure(self.daemon), 1)
        self.assertEqual(hook.read_text(encoding='utf-8'), '#!/bin/sh\necho mine\n')
        self.assertIn(str(hook), err.getvalue())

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

    def commit_file(self, name, text, subject):
        self.write(name, text)
        return self.commit(subject)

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
        # The installer installs from package.json and RUNTIME.md beside the lock too.
        for wt, name in ((same, 'package.json'), (new, 'RUNTIME.md')):
            (wt / 'agent/agentd/character_agent/pi-runtime' / name).write_text('changed\n', encoding='utf-8')
            self.daemon.link(wt)
            self.assertNotEqual(os.readlink(wt / '.local/pi-runtime'), os.readlink(old / '.local/pi-runtime'), name)

    def test_link_that_loses_the_pi_install_to_another_link_takes_its_store_and_leaves_no_staging(self):
        wt = self.tmp / 'race-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        # Another link renames its install of the same lock into the store while this one installs.
        (wt / gate_daemon.PI_LOCKS[1]).write_text(
            'import sys\nfrom pathlib import Path\n'
            'staging = Path(sys.argv[sys.argv.index("--destination") + 1])\n'
            '(staging / "node_modules").mkdir()\n'
            '(staging.parent / staging.name.split(".")[0] / "node_modules").mkdir(parents=True)\n', encoding='utf-8')
        self.daemon.link(wt)
        [store] = (self.repo / gate_daemon.PI_STORE).iterdir()
        self.assertEqual(os.readlink(wt / '.local/pi-runtime'), str(store))

    def test_a_failed_pi_install_leaves_no_staging(self):
        wt = self.tmp / 'failed-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        (wt / gate_daemon.PI_LOCKS[1]).write_text(
            'import sys\nfrom pathlib import Path\n'
            'Path(sys.argv[sys.argv.index("--destination") + 1], "node_modules").mkdir()\n'
            'sys.exit(1)\n', encoding='utf-8')
        with self.assertRaises(subprocess.CalledProcessError):
            self.daemon.link(wt)
        self.assertEqual(list((self.repo / gate_daemon.PI_STORE).iterdir()), [])
        self.assertFalse(os.path.lexists(wt / '.local/pi-runtime'))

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

    def test_link_gives_the_props_directory_the_profile_names(self):
        self.write('private/release/release.json', json.dumps(dict(
            character_catalog='.local/library/current.json', ui_art=None, props='.local/props/cardtable.acchar')))
        self.write('.local/props/cardtable.acchar', 'props')
        wt = self.tmp / 'props-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        self.daemon.link(wt)
        self.assertEqual(os.readlink(wt / '.local/props'), str(self.repo / '.local/props'))
        self.assertEqual((wt / '.local/props/cardtable.acchar').read_text(encoding='utf-8'), 'props')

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

if __name__ == '__main__':
    unittest.main()
