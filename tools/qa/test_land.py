"""land.py on a temporary repository and worktrees whose tools/qa/gate.py is a stub driven by $LAND_STUB_CTL."""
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

QA = Path(__file__).resolve().parent
sys.path.insert(0, str(QA))
import gate  # noqa: E402
from gate_daemon import clone_private  # noqa: E402
LAND = QA / 'land.py'

# A stub gate records each checkout and can move main or fail selected suites.
STUB = '''import json, os, subprocess, sys, time
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, ctl = Path(opt('--checkout')), Path(os.environ['LAND_STUB_CTL'])
git = lambda where, *args: subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True).stdout.strip()
head = git(checkout, 'rev-parse', 'HEAD')
with open(ctl / 'calls.jsonl', 'a') as f:
    mine = checkout / 'private' / 'mine.txt'
    f.write(json.dumps(dict(argv=a, head=head, private=mine.read_text() if mine.exists() else None)) + '\\n')
if (ctl / 'hold').exists():
    (ctl / 'held').write_text(str(os.getpid()))
    while (ctl / 'hold').exists():
        time.sleep(0.05)
moves = int((ctl / 'move').read_text()) if (ctl / 'move').exists() else 0
if moves:
    (ctl / 'move').write_text(str(moves - 1))
    main = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')).parent
    git(main, 'commit', '-q', '--allow-empty', '-m', f'moved {moves}')
if (ctl / 'move-stack').exists():
    (ctl / 'move-stack').unlink()
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'stray')
red = []
if (ctl / 'red-once').exists():
    red = (ctl / 'red-once').read_text().split()
    (ctl / 'red-once').unlink()
if (ctl / 'red-times').exists():
    left, *names = (ctl / 'red-times').read_text().split()
    if int(left):
        red = names
        (ctl / 'red-times').write_text(' '.join([str(int(left) - 1), *names]))
if (ctl / 'red-file').exists() and (checkout / (ctl / 'red-file').read_text()).exists():
    red.append('web-unit')
elif (checkout / 'early-failure.txt').exists():
    red.append('repo-scan')
if opt('--only'):
    red = [s for s in red if s in opt('--only').split(',')]
behind = (ctl / 'skipped').read_text().split() if (ctl / 'skipped').exists() else []
skipped = [s for s in red if s in behind] if any(s not in behind for s in red) else []
red = [s for s in red if s not in skipped]
n = sum(1 for _ in open(ctl / 'calls.jsonl'))
receipts = checkout / '.local/gate-receipts' / ('none' if (ctl / 'no-receipt').exists() else 'dev')
receipts.mkdir(parents=True, exist_ok=True)
suites = [dict(id=s, status='FAIL', log=s + '.log') for s in red] + [dict(id='swift', status='PASS', log='swift.log')]
receipt = receipts / f'{n}.json'
receipt.write_text(json.dumps(dict(profile='dev', head=head, selection=dict(base=opt('--changed')),
                                   result='FAIL' if red else 'PASS', suites=suites,
                                   skipped_suites=[dict(id=s, reason='after failed ' + red[0]) for s in skipped])))
print('receipt: ' + str(receipt))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''
SUITES = {'suites': {name: {'parse': 'exit'} for name in ('swift', 'web-unit', 'web-ci', 'repo-scan')}}


class LandTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='land-test.')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.main, self.wt, self.ctl = self.tmp / 'main', self.tmp / 'wt', self.tmp / 'ctl'
        self.ctl.mkdir()
        self.main.mkdir()
        self.git(self.main, 'init', '-q', '-b', 'main')
        self.git(self.main, 'config', 'user.name', 'Test')
        self.git(self.main, 'config', 'user.email', 'test@example.invalid')
        self.git(self.main, 'config', 'commit.gpgsign', 'false')
        self.write(self.main, '.gitignore', '.local/\n')
        self.write(self.main, 'tools/qa/gate.py', STUB)
        self.write(self.main, 'tools/qa/gate_daemon.py', '')
        self.write(self.main, 'tools/qa/suites.json', json.dumps(SUITES))
        self.write(self.main, 'shared.txt', 'base\n')
        self.base = self.commit(self.main, 'base')
        self.git(self.main, 'worktree', 'add', '-q', '-b', 'work', str(self.wt), 'main')
        self.write(self.wt, 'feature.txt', 'feature\n')
        self.work = self.commit(self.wt, 'feature')
        self.lb = self.main / '.claude/worktrees/land-batch'
        # A red main notifies: a stand-in keeps that off this Mac's screen.
        self.write(self.tmp, 'bin/osascript', f'#!/bin/sh\necho "$@" >> {self.ctl}/notified\n')
        (self.tmp / 'bin/osascript').chmod(0o755)

    def git(self, where, *args):
        return subprocess.run(['git', '-C', str(where), *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, where, name, text):
        path = where / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def commit(self, where, subject):
        self.git(where, 'add', '-A')
        self.git(where, 'commit', '-q', '-m', subject)
        return self.git(where, 'rev-parse', 'HEAD')

    def env(self):
        # A land.py round that gates these tests ahead of the queue passes its AAC_LOCK_FIRST down to them.
        return dict({k: v for k, v in os.environ.items() if k != 'AAC_LOCK_FIRST'}, LAND_STUB_CTL=str(self.ctl),
                    PATH=f'{self.tmp}/bin:{os.environ["PATH"]}',
                    CLAUDE_CODE_SESSION_ID='session-1')

    def land(self, *args, checkout=None):
        return subprocess.run([sys.executable, '-I', str(LAND), '--checkout', str(checkout or self.wt), *args],
                              capture_output=True, text=True, env=self.env())

    def worktree(self, name, files):
        """A second worktree on main with one commit that writes files ({name: text})."""
        where = self.tmp / name
        self.git(self.main, 'worktree', 'add', '-q', '-b', name, str(where), 'main')
        for path, text in files.items():
            self.write(where, path, text)
        return where, self.commit(where, name)

    def hold_land_lock(self):
        """Holds the land lock from another process; returns the function that releases it."""
        locks = self.main / '.local/cache'
        holder = subprocess.Popen([sys.executable, '-I', str(QA.parent / 'platform/fifo_lock.py'), 'run', 'land', 'other',
                                   sys.executable, '-c', 'import time; time.sleep(60)'],
                                  env=dict(os.environ, AAC_LOCK_DIR=str(locks)), start_new_session=True)
        # A zombie still counts as a live ticket holder: kill its group and reap it.
        release = lambda: holder.poll() is None and (os.killpg(holder.pid, signal.SIGKILL), holder.wait())
        self.addCleanup(release)
        deadline = time.monotonic() + 30
        while not any(p.name[0].isdigit() for p in (locks / 'land.queue').glob('*')):
            self.assertIsNone(holder.poll(), 'fifo_lock exited before it held the land lock')
            self.assertLess(time.monotonic(), deadline, 'fifo_lock did not hold the land lock within 30 s')
            time.sleep(0.05)
        return release

    def queued(self, checkout):
        """A land.py run on checkout, started and read until it waits for the land lock."""
        land = subprocess.Popen([sys.executable, '-I', str(LAND), '--checkout', str(checkout)], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, env=self.env())
        self.addCleanup(lambda: land.poll() is None and land.kill())
        lines = []
        while not lines or 'lock land:' not in lines[-1]:
            lines.append(land.stdout.readline())
            self.assertTrue(lines[-1], ''.join(lines))
        return land

    def finish(self, *lands):
        """(exit code, output) of each land.py run."""
        return [(land.returncode, out) for land in lands for out, _ in [land.communicate(timeout=60)]]

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def checkouts(self):
        """The --checkout of each gate run."""
        return [Path(call['argv'][call['argv'].index('--checkout') + 1]) for call in self.calls()]

    def test_a_branch_with_a_merge_commit_is_refused(self):
        self.worktree('other', {'other.txt': 'other\n'})
        self.git(self.wt, 'merge', '-q', '-m', 'merge other', 'other')
        merge = self.git(self.wt, 'rev-parse', 'HEAD')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn(merge[:12], result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_main_moving_during_the_gate_rebases_and_lands_in_the_second_round(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'move').write_text('1', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        first, second = self.calls()
        moved = self.git(self.main, 'rev-parse', 'main^')
        self.assertEqual(first['head'], self.work)
        self.assertNotEqual(second['head'], self.work)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), second['head'])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', moved), 'moved 1')
        self.assertIn(f'LANDED {moved[:12]}..{second["head"][:12]}', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'refs/endfield/green'), second['head'])

    def test_a_green_probe_cannot_land_a_prefix_that_fails_another_suite(self):
        # The last request hides an earlier failure from the initial gate. Probing just web-unit misses it.
        early, _ = self.worktree('early', {'early-failure.txt': 'red\n'})
        late, _ = self.worktree('late', {'bad.txt': 'red\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(early), self.queued(late)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        first, second, third = self.finish(*lands)
        self.assertEqual((first[0], second[0], third[0]), (0, 1, 1), (first, second, third))
        self.assertIn('LAND RED: repo-scan with early', second[1])
        self.assertIn('LAND RED: web-unit with late', third[1])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_a_request_that_conflicts_with_an_earlier_one_in_the_stack_gets_exit_2_after_it_lands(self):
        self.write(self.wt, 'shared.txt', 'work side\n')
        work = self.commit(self.wt, 'work edit')
        wt2, _ = self.worktree('work2', {'shared.txt': 'work2 side\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 2), out1 + out2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), work)
        self.assertIn('shared.txt', out2)

    def test_a_request_whose_worktree_moved_while_it_waited_is_refused(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        self.write(self.wt, 'feature.txt', 'newer\n')
        self.commit(self.wt, 'newer')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertIn('LAND REFUSED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        self.assertEqual(self.checkouts(), [])

    def held(self):
        """Waits until the stub gate holds; its pid."""
        deadline = time.monotonic() + 30
        while not (self.ctl / 'held').exists() or not (self.ctl / 'held').read_text(encoding='utf-8'):
            self.assertLess(time.monotonic(), deadline, 'no gate run within 30 s')
            time.sleep(0.05)
        return int((self.ctl / 'held').read_text(encoding='utf-8'))

    def test_a_stopped_leader_leaves_no_gate_run_and_no_request(self):
        (self.ctl / 'hold').touch()
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        release()
        gate = self.held()
        self.addCleanup(lambda: subprocess.run(['kill', '-KILL', str(gate)], capture_output=True))
        land.terminate()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 128 + signal.SIGTERM, out)
        self.assertRaises(ProcessLookupError, os.kill, gate, 0)
        self.assertEqual(list((self.main / '.local/land-queue').iterdir()), [])

    def test_a_request_stopped_while_the_leader_gates_does_not_land(self):
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        (self.ctl / 'hold').touch()
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(other)
        release()
        self.held()
        lands[1].terminate()
        self.finish(lands[1])
        (self.ctl / 'hold').unlink()
        [(code, out)] = self.finish(lands[0])
        self.assertEqual(code, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        [record] = (self.main / '.local/gate-daemon/landed.jsonl').read_text(encoding='utf-8').splitlines()
        self.assertEqual((json.loads(record)['session'], json.loads(record)['commits']), ('session-1', [self.work]))

    def test_a_dirty_worktree_or_the_main_checkout_is_refused(self):
        self.write(self.wt, 'feature.txt', 'edited\n')
        for checkout in (self.wt, self.main):
            with self.subTest(checkout=checkout):
                result = self.land(checkout=checkout)
                self.assertEqual(result.returncode, 4)
                self.assertIn('LAND REFUSED', result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_an_ignored_file_beside_tracked_files_of_its_kind_is_refused(self):
        # .git/info/exclude ignores by name: a new schemas/chatgpt-auth.json once stayed out of its commit.
        self.write(self.main, '.git/info/exclude', 'secret.json\nbuild/\n')
        self.write(self.wt, 'schemas/a.json', '{}\n')
        self.commit(self.wt, 'schemas')
        self.write(self.wt, 'schemas/secret.json', '{}\n')
        self.write(self.wt, 'build/out.json', '{}\n')
        self.write(self.main, '.git/info/exclude', 'secret.json\nbuild/\nlocal.json\n')
        self.write(self.main, 'schemas/local.json', '{}\n')
        self.write(self.wt, 'schemas/local.json', '{}\n')
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('schemas/secret.json', result.stderr)
        self.assertNotIn('build/out.json', result.stderr)
        self.assertNotIn('schemas/local.json', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_a_pass_without_a_dev_receipt_for_the_commit_is_not_merged(self):
        (self.ctl / 'no-receipt').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('GATE PASS', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_stack_that_moves_during_its_gate_is_not_landed(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'move-stack').touch()
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND REFUSED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), self.work)

    def test_a_land_batch_path_that_is_not_lands_own_worktree_is_refused_and_left_alone(self):
        self.write(self.main, 'shared.txt', 'edited in main\n')

        def directory():
            self.write(self.lb, 'note.txt', 'mine\n')
            return lambda: self.assertEqual((self.lb / 'note.txt').read_text(encoding='utf-8'), 'mine\n')

        def session_worktree():
            self.git(self.main, 'worktree', 'add', '-q', '-b', 'worktree-land-batch', str(self.lb), 'main')
            self.write(self.lb, 'shared.txt', 'session edit\n')
            return lambda: (self.assertEqual((self.lb / 'shared.txt').read_text(encoding='utf-8'), 'session edit\n'),
                            self.assertEqual(self.git(self.lb, 'branch', '--show-current'), 'worktree-land-batch'),
                            self.assertEqual(self.git(self.lb, 'rev-parse', 'HEAD'), self.base))

        for case in (directory, session_worktree):
            with self.subTest(case=case.__name__):
                intact = case()
                result = self.land()
                self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
                self.assertIn(f'LAND REFUSED: {self.lb}', result.stderr)
                self.assertNotIn(self.lb, self.checkouts())
                self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
                self.assertEqual(self.git(self.main, 'branch', '--show-current'), 'main')
                self.assertEqual((self.main / 'shared.txt').read_text(encoding='utf-8'), 'edited in main\n')
                self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), self.work)
                intact()
            if case is session_worktree:
                self.git(self.main, 'worktree', 'remove', '--force', str(self.lb))
            shutil.rmtree(self.lb, ignore_errors=True)

    def test_a_retried_red_runs_the_suites_skipped_behind_it_too(self):
        # web-ci is red once, and web-unit, red with this request, is skipped behind it in that run.
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'red-once').write_text('web-ci', encoding='utf-8')
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        (self.ctl / 'skipped').write_text('web-unit', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 1, out)
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND RED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main', '--glob=refs/endfield/*'), self.base)

    def test_a_test_red_under_two_branches_runs_on_main_before_anything_else(self):
        # main itself is red: shared.txt is in it.
        (self.ctl / 'red-file').write_text('shared.txt', encoding='utf-8')
        self.assertEqual(self.land().returncode, 5)
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        before = len(self.calls())
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 5, result.stdout + result.stderr)
        batch, probe, again = self.calls()[before:]
        for run in (probe, again):
            self.assertEqual(run['head'], self.base)
            # A stored PASS of main would hide a test that the clock turned red.
            self.assertIn('--no-cache', run['argv'])
        self.assertIn('web-unit', (self.ctl / 'notified').read_text(encoding='utf-8'))

    def test_a_chance_red_of_main_alone_does_not_block_the_request(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        self.assertEqual(self.land().returncode, 1)
        (self.ctl / 'red-file').unlink()
        other, tip = self.worktree('other', {'other.txt': 'other\n'})
        # Red by chance in the batch and once more on main alone.
        (self.ctl / 'red-times').write_text('2 web-unit', encoding='utf-8')
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), tip)

    def generator(self):
        """Gives main a generated file: the sorted lines of names.txt on one line, which any two changes conflict in."""
        self.write(self.main, 'names.txt', ''.join(f'{c}\n' for c in 'bdfhjlnp'))
        self.write(self.main, 'protocol/tools/gen_plugins.py', """from pathlib import Path
names = Path('names.txt').read_text().split()
Path('agent/agentd/infra/plugins_generated.py').write_text(' '.join(names) + '\\n')
""")
        self.write(self.main, 'agent/agentd/infra/plugins_generated.py', 'b d f h j l n p\n')
        self.write(self.main, '.gitignore', '.local/\n.venv/\n')
        (self.main / 'agent/.venv/bin').mkdir(parents=True)
        (self.main / 'agent/.venv/bin/python3').symlink_to(sys.executable)
        self.commit(self.main, 'generator')

    def test_a_conflict_in_a_generated_file_alone_is_generated_again(self):
        self.generator()
        first, _ = self.worktree('first', {'names.txt': 'a\nb\nd\nf\nh\nj\nl\nn\np\n',
                                           'agent/agentd/infra/plugins_generated.py': 'a b d f h j l n p\n'})
        second, _ = self.worktree('second', {'names.txt': 'b\nd\nf\nh\nj\nl\nn\np\nz\n',
                                             'agent/agentd/infra/plugins_generated.py': 'b d f h j l n p z\n'})
        third, _ = self.worktree('third', {'names.txt': 'b\nd\nf\nh\ni\nj\nl\nn\np\n',
                                           'agent/agentd/infra/plugins_generated.py': 'b d f h i j l n p\n'})
        # Stacked in one batch: a cherry-pick. The third comes after both: a rebase.
        release = self.hold_land_lock()
        lands = self.queued(first), self.queued(second)
        release()
        for code, out in self.finish(*lands):
            self.assertEqual(code, 0, out)
        result = self.land(checkout=third)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.main / 'agent/agentd/infra/plugins_generated.py').read_text(encoding='utf-8'),
                         'a b d f h i j l n p z\n')

    def private(self):
        """Gives main a private repository and wt a clone of it with a commit; returns the clone and both commits."""
        live, own = self.main / 'private', self.wt / 'private'
        self.write(self.main, '.git/info/exclude', '/private\n')
        live.mkdir()
        self.git(live, 'init', '-q', '-b', 'main')
        for key, value in (('user.name', 'Test'), ('user.email', 'test@example.invalid'), ('commit.gpgsign', 'false')):
            self.git(live, 'config', key, value)
        self.write(live, 'mine.txt', 'old\n')
        self.write(live, 'other.txt', 'old\n')
        self.write(live, 'gate-suites.json', '{"suites": {}}')
        base = self.commit(live, 'private base')
        shutil.copytree(live, own)
        self.write(own, 'mine.txt', 'new\n')
        return live, own, base, self.commit(own, 'private change')

    def test_commits_of_the_worktrees_private_land_with_it_and_were_gated(self):
        live, own, _, mine = self.private()
        # Another session moved the private repository and has an uncommitted change there.
        self.write(live, 'third.txt', 'landed\n')
        self.commit(live, 'another')
        self.write(live, 'other.txt', 'being edited\n')
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([call['private'] for call in self.calls()], ['new\n'])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.assertEqual(self.git(live, 'log', '--format=%s', 'main').splitlines(), ['private change', 'another', 'private base'])
        self.assertEqual((live / 'mine.txt').read_text(encoding='utf-8'), 'new\n')
        self.assertEqual((live / 'other.txt').read_text(encoding='utf-8'), 'being edited\n')
        self.assertFalse((self.lb / 'private').exists())
        # Landed already: nothing private is left to go with the next request.
        self.write(self.wt, 'feature.txt', 'more\n')
        self.commit(self.wt, 'more')
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn('private landed', result.stdout)

    def test_neither_repository_moves_when_one_cannot(self):
        live, own, base, _ = self.private()

        def red():
            (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
            return 1

        def edited():
            (self.ctl / 'red-file').unlink()
            self.write(live, 'mine.txt', 'being edited\n')
            return 4

        def conflict():
            self.commit(live, 'another')
            return 2

        def uncommitted():
            self.write(own, 'forgotten.txt', 'x\n')
            return 4

        for case in (red, edited, conflict, uncommitted):
            with self.subTest(case=case.__name__):
                code = case()
                before = self.git(live, 'rev-parse', 'main')
                result = self.land()
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                self.assertEqual(self.git(live, 'rev-parse', 'main'), before)
                self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def between(self, live, script):
        """Runs script in the moment after the private repository's main moved and before main does."""
        hook = live / '.git/hooks/post-merge'
        self.write(live, '.git/hooks/post-merge', f'#!/bin/sh\nrm "{hook}"\n{script}\n')
        hook.chmod(0o755)

    def test_a_file_in_mains_way_stops_the_landing_before_either_repository_moves(self):
        live, _, base, _ = self.private()
        self.between(live, f'touch {self.ctl}/moved')
        self.write(self.main, 'feature.txt', 'of another session\n')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertFalse((self.ctl / 'moved').exists())
        self.assertEqual(self.git(live, 'rev-parse', 'main'), base)

    def test_what_another_session_commits_between_the_two_merges_stays(self):
        live, _, _, mine = self.private()
        self.between(live, f'echo x > hers.txt; git add hers.txt; git commit -q -m hers; echo x > {self.main}/feature.txt')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn(mine[:12], result.stderr)
        self.assertEqual(self.git(live, 'log', '--format=%s', 'main').splitlines(), ['hers', 'private change', 'private base'])
        # The next run, of any branch, brings main after it once it can move.
        (self.main / 'feature.txt').unlink()
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'log', '--format=%s', 'main').splitlines(), ['other', 'feature', 'base'])

    def test_a_landing_stopped_between_the_two_merges_leaves_both_or_is_finished_by_the_next(self):
        live, own, _, mine = self.private()
        land = '$(ps -o ppid= -p $PPID)'
        self.between(live, f'kill -TERM {land}')
        self.land()
        self.assertEqual(self.git(live, 'rev-parse', 'main'), mine)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.write(own, 'mine.txt', 'newer\n')
        self.commit(own, 'second private change')
        self.write(self.wt, 'feature.txt', 'more\n')
        self.commit(self.wt, 'more')
        self.between(live, f'kill -KILL {land}')
        self.assertEqual(self.land().returncode, -signal.SIGKILL)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'log', '--format=%s', 'main').splitlines(), ['other', 'more', 'feature', 'base'])

    def test_a_file_git_ignores_in_the_private_repository_is_not_replaced(self):
        live, own, base, _ = self.private()
        self.write(live, '.git/info/exclude', 'dist/\n')
        self.write(live, 'dist/report.txt', 'hours of work\n')
        self.write(own, 'dist/report.txt', 'mine\n')
        self.git(own, 'add', '-f', 'dist/report.txt')
        self.git(own, 'commit', '-q', '-m', 'report')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertEqual((live / 'dist/report.txt').read_text(encoding='utf-8'), 'hours of work\n')
        self.assertEqual(self.git(live, 'rev-parse', 'main'), base)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_private_commit_that_landed_while_the_request_waited_is_no_conflict(self):
        live, _, _, mine = self.private()
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        self.write(live, 'third.txt', 'landed\n')
        self.commit(live, 'another')
        self.git(live, 'fetch', '-q', str(self.wt / 'private'), 'HEAD')
        self.git(live, 'cherry-pick', 'FETCH_HEAD')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_a_clone_of_the_private_repository_holds_its_main_alone_and_tells_what_changed_since(self):
        live, _, base, _ = self.private()
        old = time.time() - 1000
        for name in ('mine.txt', 'other.txt', 'gate-suites.json'):
            os.utime(live / name, (old, old))
        self.write(live, 'other.txt', 'being edited\n')
        self.write(live, 'wip.txt', 'being written\n')
        self.git(self.main, 'worktree', 'add', '-q', '--detach', str(self.tmp / 'fresh'), 'main')
        own = self.tmp / 'fresh/private'
        self.assertEqual(clone_private(live, own), base)
        self.assertEqual(self.git(own, 'status', '--porcelain'), '')
        self.assertEqual((own / 'other.txt').read_text(encoding='utf-8'), 'old\n')
        self.assertEqual((live / 'other.txt').read_text(encoding='utf-8'), 'being edited\n')
        self.assertLess((own / 'mine.txt').stat().st_mtime, time.time() - 900)
        self.git(own, 'rm', '-q', 'mine.txt')
        self.git(own, 'commit', '-q', '-m', 'removed')
        doc = {'suites': {'a': {'paths': [f'{own.name}/gate-suites.json']}}}
        self.assertEqual(gate.private_changes(self.tmp / 'fresh', doc, 'main'), {f'{own.name}/mine.txt'})


if __name__ == '__main__':
    unittest.main()
