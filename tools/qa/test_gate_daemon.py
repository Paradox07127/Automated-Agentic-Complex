"""gate_daemon.py on a temporary git repo whose tools/qa/gate.py is a stub driven by $GATE_STUB_CTL."""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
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

# Fails every suite named in <checkout>/broken or $GATE_STUB_CTL/red, those named in <checkout>/broken-mac under
# --profile mac, and once the suite 'web' while $GATE_STUB_CTL/flaky exists.
STUB = '''import json, os, subprocess, sys
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, logs, ctl = Path(opt('--checkout')), Path(opt('--logs')), Path(os.environ['GATE_STUB_CTL'])
head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
with open(ctl / 'calls.jsonl', 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head, release_profile=os.environ.get('AAC_RELEASE_PROFILE'),
                            checkout_lock_held=os.environ.get('GATE_CHECKOUT_LOCK_HELD'),
                            runner_held=os.environ.get('LOCK_HELD_runner'))) + '\\n')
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
if (ctl / 'red-until-recheck').exists() and not logs.name.endswith('-recheck'):
    red.append('web')
if opt('--profile') == 'mac' and (checkout / 'broken-mac').exists():
    red += (checkout / 'broken-mac').read_text().split()
if opt('--only'):
    red = [s for s in red if s in opt('--only').split(',')]
logs.mkdir(parents=True, exist_ok=True)
(logs / 'gate-receipt.json').write_text(json.dumps(dict(
    profile=opt('--profile'), suites=[dict(id=s, status='FAIL') for s in red] + [dict(id='swift', status='PASS')])))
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
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text())
        self.write('tools/platform/fifo_lock.py', FIFO.read_text())
        self.write('tools/qa/main_moved.py', (DAEMON.parent / 'main_moved.py').read_text())
        for name in ('release.py', 'gate_receipt.py', 'source_fingerprint.py'):
            self.write('tools/release/' + name, (RELEASE / name).read_text())
        self.write('app/packaging/release.json', json.dumps(dict(
            character_catalog='characters/sample-library/current.json', ui_art=None)))
        self.write('characters/sample-library/current.json', '{}')
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/output/rel-1/library/current.json',
            ui_art='.local/output/ui-art-1/art')))
        self.write('agent/.venv/bin/python', 'stub')
        for name in ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock'):
            self.write(name, 'pkg==1 --hash=sha256:' + '0' * 64 + '\n')
        # A uv that logs its arguments: the runner syncs a checkout's agent/.venv to its locks with it.
        uv_bin = self.tmp / 'uv-bin'
        uv_bin.mkdir()
        (uv_bin / 'uv').write_text(f'#!/bin/sh\necho "$*" >> {self.ctl}/uv.log\n')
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
        path.write_text(text)

    def commit(self, subject):
        self.git('add', '-A')
        self.git('commit', '-q', '-m', subject)
        return self.git('rev-parse', 'HEAD')

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def status(self):
        return json.loads((self.repo / '.local/gate-daemon/status.json').read_text())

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
        # gate.py takes its own gate slot; it runs inside the runner lock and sees no other lock variable.
        # A runner-lock marker would make gate-selftest's own runner tests skip the lock.
        self.assertEqual((call['checkout_lock_held'], call['runner_held']), (None, None))
        for name in ['.local/inputs', '.local/cache/character-system',
                     '.local/output/rel-1', '.local/output/ui-art-1', '.local/gate-receipts',
                     '.local/pi-runtime']:
            self.assertEqual(os.readlink(gr / name), str(self.repo / name), name)
        self.assertFalse((gr / 'agent/.venv').is_symlink())
        self.assertEqual((gr / 'agent/.venv/bin/python').read_text(), 'stub')
        self.assertEqual(self.status()['last']['result'], 'PASS')
        self.assertEqual(self.notes, [])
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

    def test_release_fail_reruns_same_sha_and_second_pass_records_flaky(self):
        (self.ctl / 'flaky').touch()
        self.assertEqual(gate_daemon.release(self.daemon, None), 0)
        calls = self.calls()
        self.assertEqual([c['head'] for c in calls], [self.c0, self.c0])
        logs = self.repo / '.local/gate-daemon/logs'
        self.assertEqual([c['argv'][1] for c in calls], ['release', 'release'])
        self.assertEqual(calls[0]['argv'][-1], str(logs / f'{self.c0[:12]}-release'))
        self.assertEqual(calls[1]['argv'][-1], str(logs / f'{self.c0[:12]}-release-rerun'))
        [flaky] = self.status()['flaky']
        self.assertEqual((flaky['sha'], flaky['suites']), (self.c0, ['web']))

    def test_release_that_fails_twice_is_red(self):
        self.write('broken', 'web')
        self.commit('broken')
        self.assertEqual(gate_daemon.release(self.daemon, None), 1)
        self.assertEqual(len(self.calls()), 2)
        self.assertIsNone(self.daemon.load().get('flaky'))

    def test_verify_and_release_restore_checkout_before_retry(self):
        gr = self.daemon.gr
        for profile in ('commit', 'release'):
            with self.subTest(profile=profile):
                def gate(logs, **kw):
                    tracked, extra, cache = gr / 'characters/sample-library/current.json', gr / 'suite.tmp', gr / '.local/build'
                    if not logs.endswith('-rerun'):
                        tracked.write_text('suite edit')
                        extra.touch()
                        cache.write_text('cached')
                        return False, ['one'], None
                    self.assertEqual((tracked.read_text(), extra.exists(), cache.read_text()), ('{}', False, 'cached'))
                    return True, [], None
                with mock.patch.object(self.daemon, 'run_gate', gate):
                    if profile == 'commit':
                        self.daemon.verify(self.c0)
                    else:
                        gate_daemon.gate_main(self.daemon, self.c0, profile)

    def test_two_failures_bisect_to_first_red_commit(self):
        self.daemon.tick()
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        c2 = self.commit_file('broken', 'agentd', 'Break agentd')
        c3 = self.commit_file('three', 'x', 'three')
        before = len(self.calls())
        self.daemon.tick()
        calls = self.calls()[before:]
        self.assertEqual([c['head'] for c in calls[:2]], [c3, c3])
        bisect = calls[2:4]
        self.assertEqual([c['head'] for c in bisect], [c2, c1])
        for call in bisect:
            self.assertEqual(call['argv'][call['argv'].index('--only') + 1], 'agentd')
        # The revert of c2 then passes and becomes green.
        self.assertEqual(self.status()['last_revert']['culprit'], c2)
        red = self.status()['last_red']
        self.assertEqual((red['sha'], red['suites']), (c3, ['agentd']))
        self.assertEqual((red['first_bad']['sha'], red['first_bad']['subject']), (c2, 'Break agentd'))
        self.assertTrue(red['first_bad']['author_time'])
        self.assertEqual(self.notes[0][0], 'Endfield 门禁红')

    def test_the_runner_takes_the_runner_lock_once_per_step_so_queued_runs_can_go_between(self):
        self.daemon.tick()
        self.daemon.tick()
        self.commit_file('one', 'x', 'one')
        self.commit_file('broken', 'agentd', 'Break agentd')
        self.commit_file('three', 'x', 'three')
        cache, owners, run = self.repo / '.local/cache', [], self.daemon.run_gate

        def gate(*args, **kwargs):
            [holder] = gate_daemon.fifo_lock.holders('runner', cache)
            owners.append(holder['label'].split()[1])
            return run(*args, **kwargs)
        with mock.patch.object(self.daemon, 'run_gate', gate):
            self.daemon.tick()
        # The recheck on main's tip and the revert's run share one hold.
        self.assertEqual(owners, ['verify', 'rerun', 'bisect', 'bisect', 'revert', 'revert'])
        self.assertEqual(gate_daemon.fifo_lock.queue('runner', cache), [])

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
        lines = (self.repo / '.local/gate-daemon/events.jsonl').read_text().splitlines()
        return [e for e in map(json.loads, lines) if e['event'] == kind]

    def test_a_red_main_reverts_its_first_red_commit_and_fast_forwards_main_when_that_passes(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('two', 'x', 'two')
        before = len(self.calls())
        self.daemon.tick()
        calls = self.calls()[before:]
        self.assertEqual([c['head'] for c in calls[:3]], [c2, c2, c1])
        revert = self.git('rev-parse', 'main')
        self.assertNotIn(revert, (c1, c2))
        self.assertEqual(self.git('rev-parse', f'{revert}^'), c2)
        [recheck, last] = calls[3:]
        self.assertEqual((recheck['head'], Path(recheck['argv'][-3]).name), (c2, f'{c2[:12]}-recheck'))
        self.assertIn('--only', recheck['argv'])
        self.assertEqual((last['head'], last['argv'][:2]), (revert, ['--profile', 'commit']))
        self.assertNotIn('--only', last['argv'])
        self.assertEqual(Path(last['argv'][-1]).name, f'{revert[:12]}-revert')
        self.assertFalse((self.repo / 'broken').exists())
        self.assertEqual(self.green(), revert)
        status = self.status()
        self.assertEqual((status['verified'], status['last']['sha'], status['last']['result']), (revert, revert, 'PASS'))
        self.assertEqual({k: status['last_revert'][k] for k in ('culprit', 'revert', 'result')},
                         dict(culprit=c1, revert=revert, result='merged'))
        [event] = self.events('revert')
        self.assertEqual((event['culprit'], event['revert'], event['result']), (c1, revert, 'merged'))
        title, text = self.notes[-1]
        self.assertEqual(title, 'Endfield 门禁自动回退')
        self.assertIn(c1[:8], text)
        self.assertIn('Break agentd', text)
        self.daemon.tick()
        self.assertIn('--no-cache', self.calls()[-1]['argv'])

    def test_two_red_commits_are_reverted_one_verify_at_a_time_until_main_is_green(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('broken-also', 'web', 'Break web')
        self.daemon.tick()
        first = self.git('rev-parse', 'main')
        self.assertEqual(self.git('rev-parse', f'{first}^'), c2)
        self.assertEqual(self.green(), self.c0)
        self.assertEqual([(e['culprit'], e['result']) for e in self.events('revert')], [(c1, 'merged')])
        self.daemon.tick()
        second = self.git('rev-parse', 'main')
        self.assertEqual(self.git('rev-parse', f'{second}^'), first)
        self.assertEqual([(e['culprit'], e['result']) for e in self.events('revert')], [(c1, 'merged'), (c2, 'merged')])
        self.assertEqual(self.green(), second)
        self.assertFalse((self.repo / 'broken').exists() or (self.repo / 'broken-also').exists())

    def test_red_suites_that_pass_again_on_main_s_tip_revert_nothing(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        (self.ctl / 'red-until-recheck').write_text('')
        self.daemon.tick()
        self.assertEqual(self.git('rev-parse', 'main'), c1)
        self.assertEqual(self.green(), self.c0)
        [event] = self.events('revert')
        self.assertEqual((event['culprit'], event['revert'], event['result']), (c1, None, 'flaky'))
        self.assertEqual(self.status()['flaky'][-1]['suites'], ['web'])

    def test_a_revert_is_not_merged_while_the_main_checkout_has_another_branch_checked_out(self):
        self.daemon.tick()
        self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('two', 'x', 'two')
        self.git('checkout', '-q', '-b', 'side')
        self.daemon.tick()
        self.assertEqual((self.git('rev-parse', 'main'), self.git('rev-parse', 'side')), (c2, c2))
        self.assertEqual(self.green(), self.c0)
        [event] = self.events('revert')
        self.assertEqual(event['result'], 'ff-refused')

    def test_a_revert_that_conflicts_leaves_the_main_checkout_alone(self):
        self.daemon.tick()
        self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('broken', 'agentd web', 'Break web too')
        self.daemon.tick()
        self.assertEqual((self.git('rev-parse', 'main'), self.git('status', '--porcelain')), (c2, ''))
        self.assertEqual(self.green(), self.c0)
        [event] = self.events('revert')
        self.assertEqual((event['result'], event['revert']), ('conflict', None))
        self.assertEqual(self.status()['last_revert']['result'], 'conflict')
        self.assertEqual(self.status()['last']['result'], 'FAIL')
        self.assertEqual(len(self.notes), 2)

    def test_a_revert_that_stays_red_is_not_merged_and_a_later_fix_notifies_green(self):
        self.daemon.tick()
        (self.ctl / 'red').write_text('agentd')
        c1 = self.commit_file('one', 'x', 'one')
        c2 = self.commit_file('two', 'x', 'two')
        self.daemon.tick()
        self.assertEqual(self.status()['last_red']['first_bad']['sha'], c1)
        self.assertEqual(self.git('rev-parse', 'main'), c2)
        self.assertEqual(self.green(), self.c0)
        [event] = self.events('revert')
        self.assertEqual(event['result'], 'still-red')
        self.assertEqual(self.status()['last_revert']['result'], 'still-red')
        self.assertEqual(self.status()['verified'], c2)
        self.assertIn(f'回退 {c1[:8]} 没有修好任何红套件', self.notes[-1][1])
        (self.ctl / 'red').unlink()
        c3 = self.commit_file('three', 'x', 'Fix')
        self.daemon.tick()
        self.assertEqual(self.green(), c3)
        self.assertEqual(self.notes[-1][0], 'Endfield 门禁转绿')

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
            self.daemon.tick()
            mac = self.calls()[-1]
            self.assertEqual((mac['head'], mac['argv'][:2]), (self.c0, ['--profile', 'mac']))
            self.assertNotIn('--changed', mac['argv'])
            self.assertEqual(Path(mac['argv'][-1]).name, f'{self.c0[:12]}-mac')
            self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), self.c0)
            self.assertEqual(self.status()['mac_verified'], self.c0)
            self.assertEqual(self.status()['last_mac']['result'], 'PASS')
            self.daemon.tick()
            self.assertIn('--no-cache', self.calls()[-1]['argv'])
            c1 = self.commit_file('one', 'x', 'one')
            self.daemon.tick()
            self.daemon.tick()
            mac = self.calls()[-1]
            self.assertEqual((mac['head'], mac['argv'][:2]), (c1, ['--profile', 'mac']))
            self.assertEqual(mac['argv'][mac['argv'].index('--changed') + 1], self.c0)
            self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), c1)
            count = len(self.calls())
            self.daemon.tick()
            self.assertEqual(len(self.calls()), count)
        self.assertEqual([e['sha'] for e in self.events('green-mac')], [self.c0, c1])

    def test_the_mac_profile_waits_for_an_idle_mac(self):
        for idle in (10, None):
            with self.subTest(idle=idle), mock.patch.object(gate_daemon, 'idle_seconds', lambda: idle):
                self.commit_file('one', str(idle), f'idle {idle}')
                self.daemon.tick()
                self.daemon.tick()
                self.assertNotIn('mac', [c['argv'][1] for c in self.calls()])
                self.assertIsNone(self.daemon.load().get('mac_verified'))

    def test_a_mac_profile_red_twice_bisects_under_the_mac_profile_and_reverts_nothing(self):
        with mock.patch.object(gate_daemon, 'idle_seconds', lambda: 600):
            self.daemon.tick()
            self.daemon.tick()
            c1 = self.commit_file('one', 'x', 'one')
            c2 = self.commit_file('broken-mac', 'renderer', 'Break renderer')
            c3 = self.commit_file('three', 'x', 'three')
            self.daemon.tick()
            self.assertEqual(self.green(), c3)
            before = len(self.calls())
            self.daemon.tick()
            calls = self.calls()[before:]
            self.assertEqual([c['head'] for c in calls], [c3, c3, c2, c1])
            for call in calls:
                self.assertEqual(call['argv'][:2], ['--profile', 'mac'])
            self.assertEqual(calls[1]['argv'][calls[1]['argv'].index('--changed') + 1], self.c0)
            for call in calls[2:]:
                self.assertEqual(call['argv'][call['argv'].index('--only') + 1], 'renderer')
            red = self.status()['last_mac_red']
            self.assertEqual((red['sha'], red['suites'], red['first_bad']['sha']), (c3, ['renderer'], c2))
            self.assertEqual(self.status()['mac_verified'], c3)
            self.assertEqual(self.status()['last_mac']['result'], 'FAIL')
            self.assertEqual(self.git('rev-parse', 'refs/endfield/green-mac'), self.c0)
            self.assertEqual(self.git('rev-parse', 'main'), c3)
            self.assertEqual(self.events('revert'), [])
            self.assertEqual(self.notes[-1][0], 'Endfield GPU 门禁红')
            self.daemon.tick()
            self.assertIn('--no-cache', self.calls()[-1]['argv'])

    def test_bisect_runs_the_red_suites_with_what_they_require(self):
        self.write('tools/qa/suites.json', json.dumps(dict(suites=dict(
            agentd=dict(requires=['prep']), prep=dict(requires=['node']), node={}))))
        self.commit('Add suites')
        self.daemon.tick()
        self.daemon.tick()
        self.commit_file('one', 'x', 'one')
        c2 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.commit_file('three', 'x', 'three')
        before = len(self.calls())
        self.daemon.tick()
        bisect = [c for c in self.calls()[before + 2:] if not c['argv'][-1].endswith('-revert')]
        self.assertTrue(bisect)
        for call in bisect:
            self.assertEqual(call['argv'][call['argv'].index('--only') + 1], 'agentd,prep,node')
        self.assertEqual(self.status()['last_red']['first_bad']['sha'], c2)

    def test_bisect_adds_what_a_private_suite_requires(self):
        self.write('tools/qa/suites.json', json.dumps(dict(suites=dict(core={}, agentd={}))))
        self.write('private/suites.json', json.dumps(dict(suites=dict(renderer=dict(requires=['core'])))))
        self.commit('Add suites')
        self.assertEqual(gate_daemon.with_requires(self.repo, ['renderer']), ['renderer', 'core'])
        self.assertEqual(gate_daemon.with_requires(self.repo, ['gone']), ['gone'], 'a suite an older commit lacks')

    def test_pack_reinstalls_web_and_electron_packages_before_building(self):
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text(f'#!/bin/bash\necho "npm $*" >> {self.ctl}/tools.log\n')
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
        self.assertEqual((self.ctl / 'tools.log').read_text().splitlines(),
                         ['npm --prefix web ci --ignore-scripts --prefer-offline',
                          'npm --prefix app/electron ci --ignore-scripts --prefer-offline',
                          'build '])
        self.assertEqual(subprocess.run(['git', '-C', str(self.repo / '.claude/worktrees/pk'), 'rev-parse', 'HEAD'],
                                        capture_output=True, text=True).stdout.strip(), c1)
        self.assertEqual(sorted(p.name for p in releases.iterdir()), ['.DS_Store', 'new'])

    def test_a_local_pack_builds_without_notarization(self):
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text('#!/bin/bash\n')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', f'echo "build $*" >> {self.ctl}/tools.log\n')
        self.commit('Add build stub')
        self.daemon.tick()
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        gate_daemon.pack(self.daemon, local=True)
        self.assertEqual((self.ctl / 'tools.log').read_text().splitlines(), ['build --skip-notarization'])

    def test_pack_reports_a_failed_build_whose_output_ends_in_a_multiline_json_object(self):
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text('#!/bin/bash\n')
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
        (bin_dir / 'npm').write_text('#!/bin/bash\n')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', f'echo "build $AAC_RELEASE_PROFILE" >> {self.ctl}/tools.log\n'
                                            'mkdir -p "app/build/releases/new/Agentic Complex.app"\n'
                                            'echo "{\\"release_ready\\": true, \\"app\\": \\"$PWD/app/build/releases/new/Agentic Complex.app\\"}"\n')
        sha = self.commit('Add build stub')
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        profile = self.tmp / 'electron.json'
        profile.write_text(json.dumps(dict(character_catalog='characters/sample-library/current.json', ui_art=None)))
        return sha, profile

    def built(self):
        path = self.ctl / 'tools.log'
        return path.read_text().splitlines() if path.exists() else []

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

    def test_wait_has_no_verdict_until_the_runner_judges_the_commits_then_passes_with_green(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        self.assertIsNone(self.verdict(c1))
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 0)
        self.assertTrue(line.startswith(f'RUNNER PASS {c1[:12]}'), line)

    def test_wait_reports_a_reverted_first_red_commit_and_passes_the_innocent_one_after_it(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('two', 'x', 'two')
        self.assertIsNone(self.verdict(c1, c2))
        self.daemon.tick()
        revert = self.git('rev-parse', 'main')
        code, line = self.verdict(c1, c2)
        self.assertEqual(code, 1)
        self.assertTrue(line.startswith(f'RUNNER REVERTED {c1[:12]}'), line)
        self.assertIn(revert[:12], line)
        self.assertIn('agentd', line)
        self.assertEqual(self.verdict(c2)[0], 0)

    def test_wait_reports_a_first_red_commit_the_runner_could_not_revert(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        c2 = self.commit_file('broken', 'agentd web', 'Break web too')
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 1)
        self.assertTrue(line.startswith(f'RUNNER RED {c1[:12]}'), line)
        self.assertIn('conflict', line)
        # c2 comes after the first red commit, which the runner left on main.
        code, line = self.verdict(c2)
        self.assertEqual(code, 2)
        self.assertTrue(line.startswith('RUNNER BLOCKED'), line)
        self.assertIn(c1[:12], line)

    def test_wait_passes_commits_before_the_first_red_commit(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        self.commit_file('broken', 'agentd', 'Break agentd')
        self.commit_file('broken', 'agentd web', 'Break web too')
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 0)
        self.assertIn('the first red commit is the later', line)

    def test_wait_blocks_when_reverting_the_commit_fixes_nothing(self):
        self.daemon.tick()
        (self.ctl / 'red').write_text('agentd')
        c1 = self.commit_file('one', 'x', 'one')
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 2)
        self.assertIn('outside the commits', line)

    def test_wait_reports_red_suites_that_pass_again_on_main_s_tip_as_flaky(self):
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        (self.ctl / 'red-until-recheck').write_text('')
        self.daemon.tick()
        code, line = self.verdict(c1)
        self.assertEqual(code, 0)
        self.assertTrue(line.startswith(f'RUNNER FLAKY {c1[:12]}'), line)

    def test_ensure_installs_a_git_hook_that_records_who_moved_main_and_red_names_them(self):
        self.daemon.tick()
        with mock.patch.object(gate_daemon, 'lock_pid', lambda lock: os.getpid()):
            gate_daemon.ensure(self.daemon)
        self.git('checkout', '-q', '-b', 'work')
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.git('checkout', '-q', 'main')
        landed = self.repo / '.local/gate-daemon/landed.jsonl'
        self.assertFalse(landed.exists())
        with mock.patch.dict(os.environ, CLAUDE_CODE_SESSION_ID='mine'):
            self.git('merge', '-q', '--ff-only', 'work')
        with open(landed, 'a') as f:
            f.write('{"session": "half-writ')
        [record] = gate_daemon.read_jsonl(landed)
        self.assertEqual((record['session'], record['base'], record['tip'], record['commits'], record['cwd']),
                         ('mine', self.c0, c1, [c1], str(self.repo)))
        self.assertEqual(record['processes'][:2], ['sh', 'git'])
        self.daemon.tick()
        [red] = self.events('red')
        self.assertEqual(red['first_bad']['landed_by']['session'], 'mine')
        self.assertIn('(landed by Claude session mine)', gate_daemon.landed_by(red['first_bad']))

    def test_wait_prints_the_verdict_and_exits_with_its_code(self):
        self.daemon.tick()
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = gate_daemon.wait(self.daemon, f'{self.c0}..{c1}')
        self.assertEqual(code, 1)
        self.assertTrue(out.getvalue().startswith(f'RUNNER REVERTED {c1[:12]}'))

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
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text() + '\n# changed\n')
        self.commit('Change the daemon')
        self.assertTrue(self.daemon.tick())

    def test_ensure_starts_the_daemon_of_main_when_a_stopped_runner_left_gr_on_an_older_commit(self):
        self.daemon.tick()
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text() + '\n# main\n')
        main = self.commit('Change the daemon')
        gr = self.repo / '.claude/worktrees/gr'
        subprocess.run(['git', '-C', str(gr), 'checkout', '-q', '--detach', self.c0], check=True)
        started, popen = [], subprocess.Popen

        def start(argv, **kw):
            if argv[-1] != 'serve':
                return popen(argv, **kw)
            started.append((argv, (gr / 'tools/qa/gate_daemon.py').read_text()))
            return mock.Mock(pid=1)
        with mock.patch.object(gate_daemon.subprocess, 'Popen', start):
            self.assertEqual(gate_daemon.ensure(self.daemon), 0)
        self.assertEqual(self.git('-C', str(gr), 'rev-parse', 'HEAD'), main)
        self.assertEqual(started[0][0][2], str(gr / 'tools/qa/gate_daemon.py'))
        self.assertTrue(started[0][1].endswith('# main\n'))

    def test_existing_venv_in_a_checkout_is_left_alone(self):
        gr = self.repo / '.claude/worktrees/gr'
        self.daemon.prepare(gr)
        (gr / 'agent/.venv/bin/python').write_text('kept')
        self.daemon.tick()
        self.assertEqual((gr / 'agent/.venv/bin/python').read_text(), 'kept')

    def test_the_runner_syncs_the_venv_to_the_checked_out_locks_only_when_they_change(self):
        gr = self.repo / '.claude/worktrees/gr'
        venv_python = gr / 'agent/.venv/bin/python'
        uv_log = self.ctl / 'uv.log'
        sync = (f'pip install --python {venv_python} --require-hashes --only-binary=:all: '
                f'-r {gr}/agent/agentd/requirements-character-agent.lock -r {gr}/app/packaging/requirements-content.lock')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text().splitlines(), [sync])
        self.write('notes.txt', 'no lock change')
        self.commit('No lock change')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text().splitlines(), [sync])
        self.write('app/packaging/requirements-content.lock', 'numpy==2 --hash=sha256:' + '1' * 64 + '\n')
        c2 = self.commit('Add numpy')
        self.daemon.tick()
        self.assertEqual(uv_log.read_text().splitlines(), [sync, sync])
        self.assertEqual(self.calls()[-1]['head'], c2)

    def test_link_gives_a_session_worktree_the_runner_inputs_and_a_venv(self):
        wt = self.tmp / 'session-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        daemon = [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'link']
        self.assertEqual(subprocess.run(daemon + [str(wt)], capture_output=True).returncode, 0)
        self.assertEqual((wt / 'agent/.venv/bin/python').read_text(), 'stub')
        self.assertFalse((wt / 'agent/.venv').is_symlink())
        for name in ['private', '.local/gate-receipts', '.local/output/rel-1', '.local/output/ui-art-1']:
            self.assertEqual((wt / name).resolve(), self.repo / name)
        self.assertNotEqual(subprocess.run(daemon + [str(self.repo)], capture_output=True).returncode, 0)

    def test_link_keeps_a_worktree_s_own_private_copy_and_links_the_rest(self):
        wt = self.tmp / 'own-private-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        shutil.copytree(self.repo / 'private', wt / 'private')
        (wt / 'private/renderer').mkdir(parents=True)
        (wt / 'private/renderer/x.swift').write_text('edited')
        self.daemon.link(wt)
        self.assertFalse((wt / 'private').is_symlink())
        self.assertEqual((wt / 'private/renderer/x.swift').read_text(), 'edited')
        self.assertTrue((wt / '.local/gate-receipts').is_symlink())

    def test_link_gives_the_whole_fixed_library_when_the_profile_names_it(self):
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/library/current.json', ui_art=None)))
        (self.repo / '.local/library/packages/si').mkdir(parents=True)
        wt = self.tmp / 'library-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        self.daemon.link(wt)
        self.assertEqual(os.readlink(wt / '.local/library'), str(self.repo / '.local/library'))
        self.assertTrue((wt / '.local/library/packages/si').is_dir())

    def test_link_keeps_a_library_dir_with_real_files(self):
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/library/current.json', ui_art=None)))
        wt = self.tmp / 'own-library-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        (wt / '.local/library').mkdir(parents=True)
        (wt / '.local/library/current.json').write_text('{}')
        self.daemon.link(wt)
        self.assertEqual((wt / '.local/library/current.json').read_text(), '{}')

    def test_link_without_a_local_profile_takes_only_what_the_public_profile_names(self):
        wt = self.tmp / 'public-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        shutil.rmtree(self.repo / 'private')
        self.daemon.link(wt)
        self.assertFalse((wt / 'private').exists())
        self.assertTrue((wt / '.local/gate-receipts').is_symlink())
        self.assertFalse((wt / '.local/output').exists())
        self.assertFalse((wt / 'characters/sample-library/current.json').is_symlink())

    def test_second_serve_is_refused_and_a_dead_holder_is_reclaimed(self):
        lock = self.repo / '.local/cache/gate-daemon.lock'
        lock.mkdir(parents=True)
        (lock / 'pid').write_text(f'{os.getppid()}\n')
        self.assertEqual(gate_daemon.serve(self.daemon), 1)
        self.assertEqual((lock / 'pid').read_text().strip(), str(os.getppid()))
        dead = subprocess.Popen([sys.executable, '-c', 'pass'])
        dead.wait()
        (lock / 'pid').write_text(f'{dead.pid}\n')
        self.assertTrue(gate_daemon.acquire(lock, 'test', wait=False))
        self.assertEqual((lock / 'pid').read_text().strip(), str(os.getpid()))

    def test_a_lock_without_a_pid_is_reclaimed_only_once_it_is_old(self):
        lock = self.repo / '.local/cache/gate-checkout.lock'
        lock.mkdir(parents=True)
        self.assertFalse(gate_daemon.acquire(lock, 'test', wait=False))
        old = time.time() - 60
        os.utime(lock, (old, old))
        self.assertTrue(gate_daemon.acquire(lock, 'test', wait=False))
        self.assertEqual((lock / 'pid').read_text().strip(), str(os.getpid()))

    def test_status_json_fields(self):
        run = lambda: json.loads(subprocess.run(
            [sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'status', '--json'],
            check=True, capture_output=True, text=True).stdout)
        doc = run()
        self.assertEqual((doc['running'], doc['green'], doc['main'], doc['ahead']), (False, None, self.c0, None))
        self.daemon.tick()
        c1 = self.commit_file('one', 'x', 'one')
        doc = run()
        self.assertEqual(set(doc), {'running', 'pid', 'current', 'main', 'green', 'ahead', 'last', 'last_red',
                                    'flaky', 'last_full', 'green_mac', 'last_mac', 'last_mac_red', 'last_revert',
                                    'locks'})
        self.assertEqual((doc['green'], doc['main'], doc['ahead']), (self.c0, c1, 1))
        self.assertEqual(doc['locks'], {'runner': [], 'gate': [], 'gpu': [], 'private-build': []})
        text = subprocess.run([sys.executable, '-I', str(self.repo / 'tools/qa/gate_daemon.py'), 'status'],
                              check=True, capture_output=True, text=True).stdout.splitlines()
        for name in ('runner', 'gate', 'gpu', 'private-build'):
            self.assertIn(f'lock {name}: free', text)
        self.assertFalse([line for line in text if line.startswith('checkout lock')])
        self.assertEqual(doc['last']['sha'], self.c0)

    def test_logs_keep_the_newest_ten_directories(self):
        logs = self.repo / '.local/gate-daemon/logs'
        for n in range(12):
            (logs / f'{n:012d}').mkdir(parents=True)
            os.utime(logs / f'{n:012d}', (n, n))
        gate_daemon.prune(logs)
        self.assertEqual(sorted(p.name for p in logs.iterdir()), [f'{n:012d}' for n in range(2, 12)])


if __name__ == '__main__':
    unittest.main()
