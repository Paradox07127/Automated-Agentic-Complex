"""gate_daemon.py on a temporary git repo whose tools/qa/gate.py is a stub driven by $GATE_STUB_CTL."""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import datetime
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate_daemon  # noqa: E402

real_utc = gate_daemon.utc
DAEMON = Path(__file__).resolve().parent / 'gate_daemon.py'
RELEASE = Path(__file__).resolve().parents[1] / 'release'
FIFO = Path(__file__).resolve().parents[1] / 'platform/fifo_lock.py'

# Fails every suite named in <checkout>/broken, and once those in <ctl>/once.
STUB = '''import json, os, signal, subprocess, sys, time
from pathlib import Path
a = sys.argv[1:]
signal.signal(signal.SIGTERM, lambda *_: os._exit(143))
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, logs = Path(opt('--checkout')), Path(opt('--logs'))
head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
with open(Path(os.environ['GATE_STUB_CTL'], 'calls.jsonl'), 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head)) + '\\n')
end = time.monotonic() + 20
while Path(os.environ['GATE_STUB_CTL'], 'hold').exists() and time.monotonic() < end:
    time.sleep(0.05)
once = Path(os.environ['GATE_STUB_CTL'], 'once')
red = [name for path in (checkout / 'broken', once) if path.exists() for name in path.read_text().split()]
once.unlink(missing_ok=True)
logs.mkdir(parents=True, exist_ok=True)
(logs / 'gate-receipt.json').write_text(json.dumps(dict(profile=opt('--profile'), skipped_suites=[], suites=[
    *(dict(id=s, status='FAIL', log=s + '.log') for s in red), dict(id='swift', status='PASS', log='swift.log')])))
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
        self.enterContext(mock.patch.dict(os.environ, GATE_STUB_CTL=str(self.ctl)))
        self.enterContext(mock.patch.object(gate_daemon, 'notify', lambda title, text: None))
        self.enterContext(mock.patch.object(gate_daemon, 'idle_seconds', lambda: None))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'commit.gpgsign', 'false')
        self.write('.gitignore', '.claude/\n.local/\nagent/.venv\n')
        self.write('tools/qa/gate.py', STUB)
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8'))
        self.write('tools/platform/fifo_lock.py', FIFO.read_text(encoding='utf-8'))
        for name in ('release.py', 'gate_receipt.py', 'source_fingerprint.py'):
            self.write('tools/release/' + name, (RELEASE / name).read_text(encoding='utf-8'))
        self.write('app/packaging/release.json', json.dumps(dict(
            character_catalog='characters/library/current.json', ui_art=None, output_root='out')))
        self.write('characters/library/current.json', '{}')
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/output/rel-1/library/current.json',
            ui_art='.local/output/ui-art-1/art', output_root='out')))
        self.write('agent/.venv/bin/python', 'stub')
        for path in gate_daemon.WIN_DESKTOP_SOURCES:
            self.write(path + '/source', '1\n')
        for name in ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock'):
            self.write(name, 'pkg==1 --hash=sha256:' + '0' * 64 + '\n')
        self.write('agent/agentd/character_agent/pi-runtime/package-lock.json', '{"pi": 1}\n')
        self.write('agent/agentd/character_agent/pi-runtime/package.json', '{"name": "pi"}\n')
        self.write('agent/agentd/character_agent/pi-runtime/RUNTIME.md', 'Pi\n')
        # link installs the Pi runtime a lock pins.
        self.write('agent/agentd/character_agent/harness/pi_install_runtime.py',
                   'import sys\nfrom pathlib import Path\n'
                   'Path(sys.argv[sys.argv.index("--destination") + 1], "node_modules").mkdir(parents=True)\n')
        # The runner syncs a checkout's agent/.venv to its locks with uv.
        uv_bin = self.tmp / 'uv-bin'
        uv_bin.mkdir()
        (uv_bin / 'uv').write_text('#!/bin/sh\n', encoding='utf-8')
        (uv_bin / 'uv').chmod(0o755)
        self.enterContext(mock.patch.dict(os.environ, PATH=f'{uv_bin}:{os.environ["PATH"]}'))
        self.c0 = self.commit('base')
        self.daemon = gate_daemon.Daemon(self.repo)
        self.at(2)
        # As if tonight's daily run were still to come and no Windows host there, unless a test says otherwise.
        self.enterContext(mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: None))

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True,
                              text=True, encoding='utf-8').stdout.strip()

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

    def profiles(self):
        return [call['argv'][1] for call in self.calls()]

    def ref(self, name):
        return gate_daemon.rev(self.repo, name)

    def at(self, hour, days=0):
        """Sets the runner's clock to hour of today, or days later."""
        moment = datetime.datetime.now().astimezone().replace(hour=int(hour), minute=int(hour % 1 * 60)) + datetime.timedelta(days=days)
        for name, value in (('now', lambda: moment), ('utc', lambda m=None: real_utc((m or moment).astimezone(datetime.timezone.utc)))):
            self.enterContext(mock.patch.object(gate_daemon, name, value))

    def idle(self, seconds):
        self.enterContext(mock.patch.object(gate_daemon, 'idle_seconds', seconds if callable(seconds) else lambda: seconds))

    def test_the_whole_dev_profile_runs_once_a_night_and_a_red_one_shows_in_status_and_takes_green_away(self):
        self.daemon.poll()
        self.assertEqual((self.calls()[0]['head'], self.ref(gate_daemon.GREEN)), (self.c0, self.c0))
        self.assertIn('--no-cache', self.calls()[0]['argv'])
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.at(23)
        self.daemon.poll()
        self.assertEqual(len(self.calls()), 1)
        self.at(1.5, days=1)
        self.daemon.poll()
        self.daemon.poll()
        # Once with the rerun, which reuses what passed.
        self.assertEqual([(call['head'], '--no-cache' in call['argv']) for call in self.calls()[1:]], [(c1, True), (c1, False)])
        self.assertIsNone(self.ref(gate_daemon.GREEN))
        self.assertRegex(self.status(), f'(?m)^daily: {c1[:12]} FAIL .*: agentd; last PASS {self.c0}$')

    def status(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate_daemon.status(self.daemon)
        return out.getvalue()

    def test_a_suite_that_passes_on_the_rerun_keeps_main_green_and_shows_as_flaky(self):
        (self.ctl / 'once').write_text('web-unit', encoding='utf-8')
        self.daemon.poll()
        self.assertEqual((len(self.calls()), self.ref(gate_daemon.GREEN)), (2, self.c0))
        self.assertEqual(self.win_run(tests=[['helper-win'], []]), self.c0)
        self.assertEqual([Path(record['log']).read_text(encoding='utf-8') for record in gate_daemon.read_jsonl(self.daemon.state / 'flaky.jsonl')
                          if record['suite'] == 'helper-win'], ['red helper-win'])
        # Whole once a night: a rerun and a later run of the night reuse what passed.
        self.assertEqual(self.uncached, [True, False])
        self.at(4)
        self.win_run(tests=[[]])
        self.assertEqual(self.uncached, [False])
        # A run that starts before the night with the results of the last one is not the new night's whole run.
        for start, end, whole in ((0.9, 1.4, False), (3, 3.5, True), (23, 23.5, False)):
            self.at(start, days=1)
            self.win_run(tests=[[]], ends=lambda: self.at(end, days=1))
            self.assertEqual(self.uncached, [whole], start)
        shown = self.status()
        for line in (f'daily: {self.c0[:12]} PASS ', f'win: {self.c0[:12]} PASS ', 'flaky: web-unit ×1 ', 'flaky: helper-win ×1 '):
            self.assertIn(line, shown)

    def test_the_log_of_a_flaky_suite_outlives_the_runs_logs(self):
        self.daemon.state.mkdir(parents=True)
        log = self.tmp / 'suite.log'
        for n in range(gate_daemon.KEEP_LOGS + 1):
            log.write_text(f'red {n}', encoding='utf-8')
            gate_daemon.record_flaky(self.daemon.state, f'{n:012}', {'web-unit': (['web-unit'], str(log))})
        log.unlink()
        kept = [Path(record['log']) for record in gate_daemon.read_jsonl(self.daemon.state / 'flaky.jsonl')]
        self.assertFalse(kept[0].exists())
        self.assertEqual([path.read_text(encoding='utf-8') for path in kept[1:]],
                         [f'red {n}' for n in range(1, gate_daemon.KEEP_LOGS + 1)])

    def test_a_landing_shows_what_is_red_on_windows_and_the_commits_since_it_passed(self):
        # The state of a runner that has recorded no Windows verdict yet.
        passed = self.c0
        self.git('update-ref', gate_daemon.GREEN_WIN, passed)
        self.c0 = self.commit_file('one', '1', 'Change one')
        self.win_run(tests=[['helper-win'], ['helper-win']])
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(self.daemon, 'running_pid', return_value=1):
            gate_daemon.ensure(self.daemon)
        self.assertRegex(out.getvalue(), rf'(?m)^win: {self.c0[:12]} FAIL .*: helper-win; last PASS {passed}\n'
                                         r'  helper-win: .*/host/out/gate/helper-win\.log\n  since then: \w+ Change one$')

    def test_the_mac_profile_starts_once_a_night_while_nobody_uses_the_mac(self):
        self.daemon.poll()
        for hour, idle in ((0.5, 9999), (12, 9999), (23, 9999), (2, 10), (2, None)):
            with self.subTest(hour=hour, idle=idle):
                self.at(hour)
                self.idle(idle)
                self.daemon.poll()
                self.assertNotIn('mac', self.profiles())
        self.idle(9999)
        self.at(2)
        self.daemon.poll()
        self.assertEqual((self.profiles().count('mac'), self.ref(gate_daemon.GREEN_MAC)), (1, self.c0))
        c1 = self.commit_file('one', '1', 'one')
        self.git('update-ref', gate_daemon.GREEN, c1)
        self.at(4)
        self.daemon.poll()
        self.assertEqual(self.profiles().count('mac'), 1)
        self.at(2, days=1)
        self.daemon.poll()
        self.assertEqual((self.profiles()[-2:], self.ref(gate_daemon.GREEN_MAC)), (['dev', 'mac'], c1))

    def test_a_night_after_which_main_has_another_runner_ends_with_that_one(self):
        self.assertFalse(self.daemon.poll())
        self.commit_file('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8') + '# newer\n', 'Change the runner')
        self.assertFalse(self.daemon.poll())
        self.at(2, days=1)
        self.daemon.poll()
        # The Windows checks end first.
        self.daemon.win = mock.Mock(**{'poll.return_value': None})
        self.assertFalse(self.daemon.poll())
        self.daemon.win.poll.return_value = self.daemon.win.returncode = 0
        with mock.patch.object(self.daemon, 'sync_venv', side_effect=OSError('no network')), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertFalse(self.daemon.poll())
            self.assertIn('no network', err.getvalue())
        self.assertTrue(self.daemon.poll())
        self.assertEqual(gate_daemon.rev(self.daemon.gr, 'HEAD'), self.ref('main'))

    def test_a_night_that_cannot_start_says_so_once_and_takes_a_repaired_runner(self):
        self.enterContext(mock.patch.object(self.daemon, 'sync_venv', side_effect=OSError('no such wheel')))
        with mock.patch.object(gate_daemon, 'notify') as told, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual([self.daemon.poll(), self.daemon.poll()], [False, False])
            told.assert_called_once()
        self.assertFalse(self.daemon.renewed)
        self.commit_file('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8') + '# repaired\n', 'Repair the runner')
        with contextlib.redirect_stderr(io.StringIO()):
            self.daemon.poll()
        self.assertTrue(self.daemon.renewed)

    def test_a_check_somebody_starts_leaves_the_night_its_run_without_stored_results(self):
        self.enterContext(mock.patch.object(self.daemon, 'win_start', lambda sha: mock.Mock()))
        self.at(1.1)
        self.daemon.night(self.c0)
        self.at(2)
        self.daemon.poll()
        self.daemon.poll()
        self.assertEqual(['--no-cache' in call['argv'] for call in self.calls() if call['argv'][1] == 'dev'], [False, True])

    def test_status_shows_a_check_while_its_process_lives(self):
        gone = subprocess.Popen(['true'])
        gone.wait()
        for pid, shown in ((os.getpid(), True), (gone.pid, False)):
            self.daemon.update(current=dict(sha=self.c0, kind='daily', started_at='', pid=pid))
            self.assertEqual('checking: ' in self.status(), shown)

    def test_a_move_of_main_that_land_did_not_make_is_recorded_once_without_a_session(self):
        landed = self.daemon.state / 'landed.jsonl'
        self.daemon.poll()
        self.assertFalse(landed.exists())
        self.write('.local/gate-daemon/landed.jsonl', json.dumps(dict(at='', session='s', base='', tip=self.c0, commits=[])) + '\n')
        c1 = self.commit_file('one', '1', 'one')
        self.daemon.poll()
        self.daemon.poll()
        [_, moved] = gate_daemon.read_jsonl(landed)
        self.assertEqual((moved['session'], moved['base'], moved['tip'], moved['commits']), (None, self.c0, c1, [c1]))

    def test_a_big_log_is_set_aside_once_at_the_start_of_a_night(self):
        self.write('.local/gate-daemon/events.jsonl', 'x' * (gate_daemon.LOG_MAX + 1))
        self.write('.local/gate-daemon/daemon.log', 'small')
        self.daemon.poll()
        self.assertEqual({p.name for p in self.daemon.state.glob('*.1')}, {'events.jsonl.1'})
        self.assertLess((self.daemon.state / 'events.jsonl').stat().st_size, gate_daemon.LOG_MAX)

    def test_input_stops_a_mac_run_which_goes_on_when_the_mac_is_idle_again(self):
        self.daemon.poll()
        (self.ctl / 'hold').touch()
        # Poll at the stub's 50 ms interval.
        self.enterContext(mock.patch.object(gate_daemon, 'STOP_S', 0.05))
        # Somebody touches the mouse once the run has started.
        self.idle(lambda: 0 if 'mac' in self.profiles() else 9999)
        self.daemon.poll()
        self.assertEqual((self.profiles().count('mac'), self.daemon.load().get('mac'), self.ref(gate_daemon.GREEN_MAC)), (1, None, None))
        (self.ctl / 'hold').unlink()
        self.idle(9999)
        self.daemon.poll()
        self.assertEqual((self.profiles().count('mac'), self.ref(gate_daemon.GREEN_MAC)), (2, self.c0))

    def win_run(self, sync=0, tests=(), gpu=0, ends=lambda: None, desktop=(), tick=False):
        """win_run on c0 with a stub Windows host whose GPU is gpu percent busy: sync exits sync; each test leaves a receipt
        whose red suites are the next of tests, or exits the next of tests without a receipt when that is a code. ends runs while a test
        does. The desktop scenarios exit the next of desktop, 75 (the host is in use) after the last. tick: when win_tick starts it."""
        tests, self.uncached, desktop, self.desktops, red = list(tests), [], list(desktop), 0, []
        store = self.daemon.gw / '.local/gate-receipts/win'

        def winhost(log, timeout, *args):
            if args[0] == 'sync':
                return sync
            if args[0] == 'fetch':
                for suite in red:
                    self.write(Path(args[args.index('--out') + 1]) / 'out/gate' / f'{suite}.log', f'red {suite}')
            if args[0] != 'test':
                return 0
            if '--when-idle' in args:
                self.desktops += 1
                return desktop.pop(0) if desktop else 75
            self.uncached.append('--no-cache' in args)
            ends()
            result = tests.pop(0)
            if isinstance(result, int):
                return result
            red[:] = result
            store.mkdir(parents=True, exist_ok=True)
            (store / f'20261218T0000{len(list(store.iterdir())):02d}Z-runner-win-win-ci.json').write_text(json.dumps(dict(
                result='FAIL' if red else 'PASS',
                suites=[dict(id=s, status='FAIL', log=s + '.log') for s in red] + [dict(id='protocol-win', status='PASS')])), encoding='utf-8')
            return 1 if red else 0
        with mock.patch.object(self.daemon, 'winhost', winhost), \
                mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: gpu), \
                mock.patch.object(self.daemon, 'win_start', self.daemon.win_check):
            if tick:
                self.write(gate_daemon.WINHOST, '')
                self.daemon.win_tick()
                self.daemon.win = None
            else:
                self.judged = self.daemon.win_run(self.c0)
        return gate_daemon.rev(self.repo, 'refs/endfield/green-win')

    def test_winhost_is_told_that_the_runner_holds_the_lock_it_would_queue_for(self):
        self.write('.claude/worktrees/gw/' + gate_daemon.WINHOST, 'import os, sys\nsys.exit(os.environ.get("LOCK_HELD_runner_win") != "1")\n')
        with mock.patch.dict(os.environ):
            os.environ.pop('LOCK_HELD_runner_win', None)
            self.assertEqual(self.daemon.winhost(self.repo / 'log', 60, 'sync'), 0)

    def test_only_a_passing_windows_run_moves_green_win(self):
        for name, how in (('sync failed', dict(sync=69)), ('host unreachable', dict(tests=[69])), ('no receipt', dict(tests=[1])),
                          ('host GPU in use', dict(tests=[[]], gpu=gate_daemon.WIN_BUSY_GPU)),
                          ('red twice', dict(tests=[['helper-win'], ['helper-win']]))):
            with self.subTest(name):
                self.assertIsNone(self.win_run(**how))
                self.assertEqual(self.judged, name == 'red twice')
        self.assertEqual((self.win_run(tests=[[]]), self.judged), (self.c0, True))

    def test_the_windows_checks_of_a_green_start_once_and_again_later_when_they_judged_nothing(self):
        self.write(gate_daemon.WINHOST, '')
        started, clock = [], [0.0]
        busy = [gate_daemon.WIN_BUSY_GPU]
        with mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: busy[0]), \
                mock.patch.object(gate_daemon.time, 'monotonic', lambda: clock[0]), \
                mock.patch.object(self.daemon, 'win_start', lambda sha: started.append(sha) or mock.Mock(**{'poll.return_value': None})), \
                mock.patch.object(self.daemon, 'daily_run', lambda sha, *extra: None):
            self.git('update-ref', gate_daemon.GREEN, 'main')
            self.daemon.poll()
            self.assertEqual(started, [])  # somebody uses the host
            busy[0] = 0
            self.daemon.poll()
            self.daemon.poll()
            self.assertEqual(started, [self.c0])
            self.daemon.win.poll.return_value = self.daemon.win.returncode = 1
            self.daemon.poll()
            self.assertEqual(len(started), 1)
            clock[0] = gate_daemon.WIN_RETRY_S + 1
            self.daemon.poll()
            self.assertEqual(len(started), 2)

    def test_the_desktop_scenarios_run_when_the_windows_host_is_idle_and_say_so_when_they_did_not(self):
        self.git('update-ref', gate_daemon.GREEN, self.c0)
        shown = lambda: next(line for line in self.status().splitlines() if line.startswith(gate_daemon.WIN_DESKTOP))
        # In use: the tier passes without them, and says that nobody has checked them.
        self.assertEqual(self.win_run(tests=[[]]), self.c0)
        receipt = lambda: Path(self.daemon.load()['win']['receipt'])
        noted = lambda: json.loads(receipt().read_text(encoding='utf-8'))['desktop']
        self.assertEqual((shown(), noted()), ('helper-win desktop scenarios: not checked since the start',) * 2)
        # Idle, but its GPU works for somebody: they stay unchecked.
        self.win_run(tick=True, gpu=95, desktop=[0])
        self.assertEqual((self.desktops, shown()), (0, noted()))
        # Idle later, on the same commit: red twice takes the verdict back.
        self.assertIsNone(self.win_run(tick=True, desktop=[1, 1]))
        self.assertEqual((self.daemon.load()['win']['result'], self.daemon.load()['win']['red'], self.desktops),
                         ('FAIL', [gate_daemon.WIN_DESKTOP], 2))
        self.assertIn(' FAIL at ', shown())
        self.assertEqual(shown(), noted())
        # A new commit runs them again; still in use, the same sources stay red.
        self.c0 = passed = self.commit_file('one', '1', 'Change one')
        self.assertIsNone(self.win_run(tests=[[]]))
        self.assertEqual(self.win_run(tests=[[]], desktop=[1, 0]), passed)
        # Their result holds until the helper or its protocol changes.
        self.c0 = self.commit_file('two', '2', 'Change two')
        self.assertEqual((self.win_run(tests=[[]]), self.desktops), (self.c0, 0))
        self.c0 = self.commit_file('app/helpers/windows/source', '2', 'Change the helper')
        self.assertEqual((self.win_run(tests=[[]]), self.desktops), (self.c0, 1))
        self.assertEqual(shown(), f'helper-win desktop scenarios: not checked since {passed[:12]}')
        # So long after the tier's verdict that its receipt is gone, a red one still takes it back.
        self.git('update-ref', gate_daemon.GREEN, self.c0)
        receipt().unlink()
        self.assertEqual(self.win_run(tick=True, desktop=[1, 1]), passed)
        self.assertEqual(self.daemon.load()['win']['result'], 'FAIL')
        self.c0 = self.commit_file('app/helpers/windows/source', '3', 'Change it again')
        self.win_run(tests=[[]])
        self.git('update-ref', gate_daemon.GREEN, self.c0)
        self.win_run(tick=True, desktop=[0])
        self.assertIn(' PASS at ', shown())
        self.assertEqual(shown(), noted())

    def electron_pack(self):
        """Build and host stubs that run inside the test repository; the app is in the directory build_app.sh is given."""
        self.write('app/' + 'build_app.sh', f'while [ "$1" != --output ]; do shift; done; mkdir -p "$2"; touch "$2/app" {self.ctl}/built\n')
        self.write(gate_daemon.WINHOST, '')
        self.commit('Add build stub')

    def test_a_pack_for_publishing_needs_every_check_and_a_local_one_none(self):
        self.write('broken', 'web')
        self.electron_pack()
        judged = []

        def win(sha):
            judged.append(sha)
            if (self.ctl / 'windows').exists():
                self.git('update-ref', gate_daemon.GREEN_WIN, sha)
            return mock.Mock()
        self.enterContext(mock.patch.object(self.daemon, 'win_start', win))
        self.assertEqual(gate_daemon.pack(self.daemon), 1)
        self.assertEqual((set(self.profiles()), self.ref(gate_daemon.GREEN), self.ref(gate_daemon.GREEN_MAC)), ({'dev'}, None, None))
        apps = lambda: [*self.daemon.pk.glob('out/*/app')]
        self.assertEqual(apps(), [])
        self.assertEqual(gate_daemon.pack(self.daemon, local=True), 0)
        self.assertEqual(len(apps()), 1)
        shutil.rmtree(self.daemon.pk / 'out')
        (self.repo / 'broken').unlink()
        tip = self.commit('Repair web')
        self.assertEqual(gate_daemon.pack(self.daemon), 1)  # the Windows host gave no verdict
        self.assertEqual((self.ref(gate_daemon.GREEN), self.ref(gate_daemon.GREEN_MAC)), (tip, tip))
        self.assertEqual(apps(), [])
        (self.ctl / 'windows').touch()
        self.assertEqual(gate_daemon.pack(self.daemon), 0)
        self.assertEqual((judged[-1], self.profiles().count('mac'), len(apps())), (tip, 1, 1))

    def test_a_pack_builds_while_the_checks_run_and_a_red_one_stops_the_build(self):
        self.electron_pack()
        self.write('app/' + 'build_app.sh', f'touch {self.ctl}/built\nexec sleep 20\n')
        self.commit('Build for long')

        def daily(sha):
            while not (self.ctl / 'built').exists():
                time.sleep(.01)
            return False
        self.enterContext(mock.patch.object(self.daemon, 'daily_run', daily))
        self.enterContext(mock.patch.object(self.daemon, 'win_start', lambda sha: mock.Mock()))
        began = time.monotonic()
        self.assertEqual(gate_daemon.pack(self.daemon), 1)
        self.assertLess(time.monotonic() - began, 15)

    def test_a_pack_ends_the_windows_run_serve_started_for_another_commit_and_no_other(self):
        locks = gate_daemon.fifo_lock
        self.enterContext(mock.patch.object(self.daemon, 'running_pid', os.getpid))

        def holder(label):
            """A process of this one that holds runner-win as label, and the process."""
            code = (f'import sys, time; sys.path.insert(0, {str(FIFO.parent)!r}); import fifo_lock\n'
                    f'with fifo_lock.held("runner-win", {label!r}, {str(self.daemon.locks)!r}): time.sleep(20)')
            child = subprocess.Popen([sys.executable, '-I', '-c', code])
            self.addCleanup(child.wait)
            self.addCleanup(child.kill)
            while not any(ticket['pid'] == child.pid for ticket in locks.queue('runner-win', self.daemon.locks)):
                time.sleep(.01)
            return child
        own, test, other = (holder(label) for label in (f'gate-daemon win {self.c0[:12]}', 'winhost test', 'gate-daemon win 0123456789ab'))
        self.daemon.win_clear(self.c0)
        self.assertEqual(other.wait(timeout=5), -signal.SIGTERM)
        self.assertEqual((own.poll(), test.poll()), (None, None))

    def test_a_red_daily_run_stops_a_pack_though_a_landing_moves_green_on_meanwhile(self):
        self.write('broken', 'web')
        self.electron_pack()

        def windows(sha):
            self.git('update-ref', gate_daemon.GREEN_WIN, sha)
            return mock.Mock(**{'wait.side_effect': lambda: self.git('update-ref', gate_daemon.GREEN, self.commit_file('note', 'x', 'Land another'))})
        self.enterContext(mock.patch.object(self.daemon, 'win_start', windows))
        self.git('update-ref', gate_daemon.GREEN_MAC, 'main')
        self.assertEqual(gate_daemon.pack(self.daemon), 1)
        self.assertEqual([*self.daemon.pk.glob('out/*')], [])

    def test_a_pack_for_publishing_builds_both_platforms_at_once_with_one_version(self):
        self.electron_pack()
        # Each side ends only once the other has begun.
        side = 'echo "$*" > {ctl}/{own}; for i in $(seq 100); do [ -s {ctl}/{other} ] && exit $(cat {ctl}/{own}-exit 2>/dev/null || echo 0); sleep .1; done; exit 9\n'
        self.write('app/' + 'build_app.sh', side.format(ctl=self.ctl, own='mac', other='windows'))
        self.write(gate_daemon.WINHOST, 'import subprocess, sys\nsys.exit(subprocess.run(["bash", "-c", %r, *sys.argv]).returncode)\n'
                   % side.format(ctl=self.ctl, own='windows', other='mac'))
        tip = self.commit('Build both')
        for ref in gate_daemon.PASSED.values():
            self.git('update-ref', ref, tip)
        self.assertEqual(gate_daemon.pack(self.daemon, beta=True), 0)
        mac, windows = ((self.ctl / name).read_text(encoding='utf-8').split() for name in ('mac', 'windows'))
        version = mac[mac.index('--build-version') + 1]
        self.assertEqual(windows, ['pack', '--checkout', str(self.daemon.pk), '--publish', '--build-version', version, '--beta'])
        for name in ('mac', 'windows'):
            for other in ('mac', 'windows'):
                (self.ctl / other).unlink()
            (self.ctl / f'{name}-exit').write_text('3', encoding='utf-8')
            self.assertEqual(gate_daemon.pack(self.daemon), 3)
            (self.ctl / f'{name}-exit').unlink()

    def test_a_pack_of_a_commit_leaves_out_what_landed_after_it(self):
        self.electron_pack()
        frozen = self.git('rev-parse', 'main')
        self.commit_file('note', 'x', 'Land another')
        self.assertEqual(gate_daemon.pack(self.daemon, local=True, commit=frozen), 0)
        self.assertEqual(gate_daemon.rev(self.daemon.pk, 'HEAD'), frozen)
        (self.ctl / 'built').unlink()
        self.git('checkout', '-q', '-b', 'side')
        self.assertEqual(gate_daemon.pack(self.daemon, local=True, commit=self.commit_file('note', 'y', 'Not landed')), 1)
        self.assertFalse((self.ctl / 'built').exists())

    def test_stopping_a_pack_releases_both_builds(self):
        self.enterContext(mock.patch.object(self.daemon, 'night', lambda sha, build: build() or []))
        self.write('app/' + 'build_app.sh', f'touch "{self.ctl}/mac"\nexec sleep 8\n')
        self.write(gate_daemon.WINHOST, f'import time, pathlib\npathlib.Path("{self.ctl}/win").touch()\ntime.sleep(8)\n')
        self.commit('Build until stopped')
        with ThreadPoolExecutor() as pool:
            pack = pool.submit(gate_daemon.pack, self.daemon)
            while not pack.done() and not all((self.ctl / side).exists() for side in ('mac', 'win')):
                time.sleep(0.01)
            self.daemon.terminate_children()
            self.assertLess(pack.result(timeout=3), 0)

    def test_pack_prunes_only_old_releases_that_are_not_running(self):
        self.electron_pack()
        old, running = (f'20261201-12000{n}-abcd1234' for n in range(2))
        for name in (old, running):
            self.write(f'out/{name}/source-manifest.json', '{}')
        self.write('out/drafts/keep.txt', 'mine')
        self.write('app/build/releases/old/keep.txt', 'outside')
        self.write('app/' + 'build_app.sh', 'while [ "$1" != --output ]; do shift; done; mkdir -p "$2/Agentic Complex.app"\n'
                   'echo "{\\"release_ready\\": true, \\"app\\": \\"$2/Agentic Complex.app\\"}"\n')
        self.commit('Build into out')
        out = self.daemon.pk / 'out'
        ps = self.tmp / 'ps'
        ps.write_text(f'#!/bin/sh\necho "{out / running}/Agentic Complex.app/Contents/MacOS/AgenticComplex"\n', encoding='utf-8')
        ps.chmod(0o755)
        with mock.patch.dict(os.environ, PATH=f'{self.tmp}:{os.environ["PATH"]}'):
            self.assertEqual(gate_daemon.pack(self.daemon, local=True), 0)
        [kept] = [p.parent.name for p in out.glob('*/*.app')]
        self.assertEqual({p.name for p in out.iterdir()}, {running, kept, 'drafts'})
        self.assertTrue((self.daemon.pk / 'app/build/releases/old/keep.txt').is_file())

    def test_checkout_refuses_a_runner_path_that_is_not_its_worktree(self):
        self.daemon.gr.mkdir(parents=True)
        self.write('characters/library/current.json', '{"edited": true}')
        with self.assertRaisesRegex(RuntimeError, 'not a worktree'):
            self.daemon.checkout(self.daemon.gr, self.c0)
        self.assertEqual(list(self.daemon.gr.iterdir()), [])
        self.assertEqual((self.repo / 'characters/library/current.json').read_text(encoding='utf-8'), '{"edited": true}')

    def commit_file(self, name, text, subject):
        self.write(name, text)
        return self.commit(subject)


if __name__ == '__main__':
    unittest.main()
