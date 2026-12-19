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
LAND = QA / 'land.py'
sys.path.insert(0, str(QA))
import main_moved  # noqa: E402

# Red on the suites named in $LAND_STUB_CTL/red, on those in $LAND_STUB_CTL/red-once in the next run only, and on
# web-unit when the checkout has the file named in $LAND_STUB_CTL/red-file; with --only, only on the suites it names.
# A red suite named in $LAND_STUB_CTL/skipped is skipped while another suite is red. While $LAND_STUB_CTL/move holds a
# number above 0, each run commits to main in the main checkout and counts it down; while $LAND_STUB_CTL/move-stack
# exists, the next run commits in its checkout. Writes the checkout's dev receipt as gate.py
# does, elsewhere while $LAND_STUB_CTL/no-receipt exists. Only the suites of the checkout's tools/qa/suites.json are
# red, and --only naming another exits 2 without a receipt as gate.py does; with --changed, a suite that
# $LAND_STUB_CTL/selects ({suite: path prefix}) names is red only when a changed file starts with its prefix. While
# $LAND_STUB_CTL/crash exists, each run exits 1 without a receipt. Each call goes to $LAND_STUB_CTL/calls.jsonl with the
# land queue's leader.json as it found it.
STUB = '''import json, os, subprocess, sys
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, ctl = Path(opt('--checkout')), Path(os.environ['LAND_STUB_CTL'])
git = lambda where, *args: subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True).stdout.strip()
head = git(checkout, 'rev-parse', 'HEAD')
leader = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')).parent / '.local/land-queue/leader.json'
with open(ctl / 'calls.jsonl', 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head, first=os.environ.get('AAC_LOCK_FIRST'),
                            leader=json.loads(leader.read_text()) if leader.exists() else None)) + '\\n')
if (ctl / 'crash').exists():
    print('Traceback: the runner stopped')
    sys.exit(1)
known = set(json.loads((checkout / 'tools/qa/suites.json').read_text())['suites'])
if opt('--only') and set(opt('--only').split(',')) - known:
    print('gate.py: error: --only names suites not in dev: ' + ', '.join(sorted(set(opt('--only').split(',')) - known)))
    sys.exit(2)
print('STUB-SUITE: 3 tests, 0 failed')
moves = int((ctl / 'move').read_text()) if (ctl / 'move').exists() else 0
if moves:
    (ctl / 'move').write_text(str(moves - 1))
    main = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')).parent
    git(main, 'commit', '-q', '--allow-empty', '-m', f'moved {moves}')
if (ctl / 'move-stack').exists():
    (ctl / 'move-stack').unlink()
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'stray')
red = (ctl / 'red').read_text().split() if (ctl / 'red').exists() else []
if (ctl / 'red-once').exists():
    red += (ctl / 'red-once').read_text().split()
    (ctl / 'red-once').unlink()
if (ctl / 'red-file').exists() and (checkout / (ctl / 'red-file').read_text()).exists():
    red.append('web-unit')
red = [s for s in red if s in known]
if opt('--changed'):
    selects = json.loads((ctl / 'selects').read_text()) if (ctl / 'selects').exists() else {}
    changed = git(checkout, 'diff', '--name-only', opt('--changed') + '...HEAD').split()
    red = [s for s in red if s not in selects or any(name.startswith(selects[s]) for name in changed)]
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
receipt.write_text(json.dumps(dict(profile='dev', head=head, result='FAIL' if red else 'PASS', suites=suites,
                                   skipped_suites=[dict(id=s, reason='after failed ' + red[0]) for s in skipped])))
print('receipt: ' + str(receipt))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''
# Records each link in $LAND_STUB_CTL/links.jsonl; exits 1 while $LAND_STUB_CTL/link-fail exists.
LINK_STUB = '''import json, os, sys
from pathlib import Path
ctl = Path(os.environ['LAND_STUB_CTL'])
with open(ctl / 'links.jsonl', 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
sys.exit(1 if (ctl / 'link-fail').exists() else 0)
'''
SUITES = {'suites': {name: {} for name in ('swift', 'web-unit', 'web-ci', 'repo-scan')}}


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
        self.write(self.main, 'tools/qa/main_moved.py', (QA / 'main_moved.py').read_text(encoding='utf-8'))
        self.write(self.main, 'tools/qa/gate_daemon.py', LINK_STUB)
        self.write(self.main, 'tools/qa/suites.json', json.dumps(SUITES))
        self.write(self.main, 'shared.txt', 'base\n')
        self.base = self.commit(self.main, 'base')
        self.git(self.main, 'worktree', 'add', '-q', '-b', 'work', str(self.wt), 'main')
        self.write(self.wt, 'feature.txt', 'feature\n')
        self.work = self.commit(self.wt, 'feature')
        self.lb = self.main / '.claude/worktrees/land-batch'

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

    def env(self, **extra):
        # A land.py round that gates these tests ahead of the queue passes its AAC_LOCK_FIRST down to them.
        return dict({k: v for k, v in os.environ.items() if k != 'AAC_LOCK_FIRST'}, LAND_STUB_CTL=str(self.ctl), **extra)

    def land(self, *args, checkout=None, **env):
        return subprocess.run([sys.executable, '-I', str(LAND), '--checkout', str(checkout or self.wt), *args],
                              capture_output=True, text=True, env=self.env(**env))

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
        while not any(p.name[0].isdigit() for p in (locks / 'land.queue').glob('*')):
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
        """The --checkout of each gate run: each land.py run gates its worktree before it queues."""
        return [Path(call['argv'][call['argv'].index('--checkout') + 1]) for call in self.calls()]

    def test_a_green_gate_on_unmoved_main_lands_on_the_first_try(self):
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        own, call = self.calls()
        self.assertEqual(own['argv'], ['--profile', 'dev', '--checkout', str(self.wt), '--changed', 'main'])
        self.assertEqual(call['head'], self.work)
        self.assertEqual(call['argv'], ['--profile', 'dev', '--checkout', str(self.lb), '--changed', 'main'])
        self.assertIn('STUB-SUITE: 3 tests, 0 failed', result.stdout)
        self.assertIn(f'LANDED {self.base[:12]}..{self.work[:12]}', result.stdout)
        # The leader printed its LAND lines as they came, and does not repeat them with its result.
        self.assertEqual(result.stdout.count('LAND batch of'), 1, result.stdout)
        self.assertIn(f'python3 -I tools/qa/gate_daemon.py wait {self.base[:12]}..{self.work[:12]}', result.stdout)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn('GATE PASS', log.read_text(encoding='utf-8'))

    def test_main_moving_during_the_gate_rebases_and_lands_in_the_second_round(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'move').write_text('1', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        _, first, second = self.calls()
        moved = self.git(self.main, 'rev-parse', 'main^')
        self.assertEqual(first['head'], self.work)
        self.assertNotEqual(second['head'], self.work)
        self.assertEqual((first['first'], second['first']), ('gate', 'gate'))
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), second['head'])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', moved), 'moved 1')
        self.assertIn(f'LANDED {moved[:12]}..{second["head"][:12]}', out)

    def test_no_merge_while_another_landing_holds_the_land_lock(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_queued_requests_are_gated_once_as_one_stack_and_land_together(self):
        wt2, work2 = self.worktree('work2', {'feature2.txt': 'feature 2\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        release()
        results = self.finish(*lands)
        self.assertEqual([code for code, _ in results], [0, 0], results)
        self.assertEqual(self.checkouts(), [self.wt, wt2, self.lb])
        call = self.calls()[-1]
        main = self.git(self.main, 'rev-parse', 'main')
        self.assertEqual(call['head'], main)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main~1'), self.work)
        self.assertEqual(self.git(self.main, 'show', 'main:feature2.txt'), 'feature 2')
        # The second request's commit was stacked anew; its worktree moves to the landed copy.
        self.assertEqual(self.git(wt2, 'rev-parse', 'HEAD'), main)
        self.assertIn(f'wait {self.work[:12]}..{main[:12]}', results[1][1])

    def test_a_red_stack_lands_the_green_requests_before_the_one_that_turns_it_red(self):
        wt2, _ = self.worktree('work2', {'bad.txt': 'red\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 1), out1 + out2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        # After the two own runs and the stack: its red suites once more, then the prefix without the second request.
        self.assertEqual(self.calls()[3]['argv'][-2:], ['--only', 'web-unit'])
        self.assertEqual([c['head'] for c in self.calls()][4:5], [self.work])
        self.assertIn('web-unit', out2)

    def test_a_red_that_its_suites_do_not_repeat_blames_no_request(self):
        wt2, _ = self.worktree('work2', {'feature2.txt': 'feature 2\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red-once').write_text('web-unit', encoding='utf-8')
        release()
        results = self.finish(*lands)
        self.assertEqual([code for code, _ in results], [0, 0], results)
        self.assertEqual(self.git(self.main, 'show', 'main:feature2.txt'), 'feature 2')
        # Two own runs, the stack, and its red suites once more: no prefix search.
        self.assertEqual(len(self.calls()), 4)
        self.assertEqual(self.calls()[3]['argv'][-2:], ['--only', 'web-unit'])
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn('LAND flaky: web-unit passed on rerun', log.read_text(encoding='utf-8'))

    def test_a_red_first_request_is_found_and_the_rest_land_without_it(self):
        self.write(self.wt, 'bad.txt', 'red\n')
        self.commit(self.wt, 'red')
        wt2, work2 = self.worktree('work2', {'feature2.txt': 'feature 2\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (1, 0), out1 + out2)
        self.assertEqual(len(self.calls()), 8)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), work2)
        self.assertIn('web-unit', out1)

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
        self.assertEqual(self.checkouts(), [self.wt])

    def test_main_moving_in_every_round_gives_up_with_exit_3(self):
        (self.ctl / 'move').write_text('5', encoding='utf-8')
        result = self.land('--tries', '2')
        self.assertEqual(result.returncode, 3)
        # The own run moves main once, then each of the two stack runs.
        self.assertEqual(self.checkouts(), [self.wt, self.lb, self.lb])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', 'main'), 'moved 3')

    def test_a_red_gate_exits_1_with_the_log_and_the_red_suites(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 1)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn('GATE FAIL', log.read_text(encoding='utf-8'))
        self.assertIn(f'log {log}', out)
        self.assertIn('LAND RED: web-unit', out)
        # The first request is red only once main alone passes the same suites.
        self.assertEqual(self.calls()[-1]['argv'], ['--profile', 'dev', '--checkout', str(self.lb), '--only', 'web-unit'])
        self.assertEqual(self.calls()[-1]['head'], self.base)

    def test_a_suite_red_on_main_itself_blames_no_request(self):
        wt2, _ = self.worktree('work2', {'feature2.txt': 'feature 2\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red').write_text('repo-scan', encoding='utf-8')
        release()
        results = self.finish(*lands)
        self.assertEqual([code for code, _ in results], [5, 5], results)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        for _, out in results:
            self.assertIn(f'LAND BLOCKED: main {self.base[:12]} is red on repo-scan', out)

    def test_a_rebase_conflict_exits_2_naming_the_files_and_leaves_the_rebase(self):
        self.write(self.main, 'shared.txt', 'main side\n')
        self.commit(self.main, 'main edit')
        self.write(self.wt, 'shared.txt', 'work side\n')
        self.commit(self.wt, 'work edit')
        result = self.land()
        self.assertEqual(result.returncode, 2)
        self.assertIn('conflict: shared.txt', result.stderr)
        self.assertIn('rebase --continue', result.stderr)
        self.assertEqual(self.calls(), [])
        rebasing = Path(self.git(self.wt, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge'))
        self.assertTrue(rebasing.is_dir())

    def test_a_dirty_worktree_or_the_main_checkout_is_refused(self):
        self.write(self.wt, 'feature.txt', 'edited\n')
        for checkout in (self.wt, self.main):
            with self.subTest(checkout=checkout):
                result = self.land(checkout=checkout)
                self.assertEqual(result.returncode, 4)
                self.assertIn('LAND REFUSED', result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_pass_without_a_dev_receipt_for_the_commit_is_not_merged(self):
        # gate_guard's Bash hook does not see land.py's merge, so land.py applies its receipt rule itself.
        (self.ctl / 'no-receipt').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('GATE PASS', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_fast_forward_that_fails_on_the_stack_refuses_the_request_and_leaves_its_worktree(self):
        self.git(self.main, 'worktree', 'add', '-q', '-b', 'land-batch', str(self.lb), 'main')
        # An untracked file in the stack that the request tracks stops `git merge --ff-only` there.
        self.write(self.lb, 'feature.txt', 'left over\n')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertNotIn('LANDED', result.stdout)
        self.assertIn('LAND REFUSED', result.stderr)
        self.assertIn('feature.txt', result.stderr)
        self.assertEqual(self.checkouts(), [self.wt])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), self.work)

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

        def other_repository():
            self.lb.mkdir(parents=True)
            self.git(self.lb, 'init', '-q', '-b', 'main')
            return lambda: self.assertEqual(self.git(self.lb, 'rev-parse', '--show-toplevel'), str(self.lb))

        for case in (directory, session_worktree, other_repository):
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
        self.assertEqual(self.calls()[2]['argv'][-2:], ['--only', 'web-ci,web-unit'])
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND RED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_reused_stack_that_does_not_link_refuses_the_batch(self):
        self.assertEqual(self.land().returncode, 0)
        self.assertEqual([json.loads(line) for line in (self.ctl / 'links.jsonl').read_text(encoding='utf-8').splitlines()],
                         [['link', str(self.wt)], ['link', str(self.lb)]])
        self.write(self.wt, 'feature.txt', 'newer\n')
        self.commit(self.wt, 'newer')
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'link-fail').touch()
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertIn(f'LAND REFUSED: `gate_daemon.py link {self.lb}`', out)
        self.assertEqual(self.checkouts(), [self.wt, self.lb, self.wt])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_a_gate_that_stops_without_a_failed_suite_or_a_receipt_blames_no_request(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'crash').touch()
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertNotIn('LAND RED', out)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn(f'log {log}', out)
        self.assertEqual(self.checkouts(), [self.wt, self.lb, self.lb])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_red_suite_main_does_not_have_yet_blames_the_request_that_adds_it(self):
        self.write(self.wt, 'tools/qa/suites.json', json.dumps({'suites': dict(SUITES['suites'], **{'new-suite': {}})}))
        self.commit(self.wt, 'new suite')
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'red').write_text('new-suite', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 1, out)
        self.assertIn('LAND RED: new-suite', out)
        self.assertEqual(self.checkouts()[1:], [self.lb] * 2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_main_red_on_a_suite_the_prefix_before_a_request_did_not_select_does_not_blame_it(self):
        # Main is red on web-unit, which only a change under web/ selects: the first request's prefix passes.
        wt2, _ = self.worktree('work2', {'web/page.ts': 'page\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red').write_text('web-unit', encoding='utf-8')
        (self.ctl / 'selects').write_text(json.dumps({'web-unit': 'web/'}), encoding='utf-8')
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 5), out1 + out2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.assertNotIn('LAND RED', out2)
        self.assertIn(f'LAND BLOCKED: main {self.work[:12]} is red on web-unit', out2)

    def test_a_red_own_run_exits_1_and_queues_nothing(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        result = self.land()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn(f'LAND RED: web-unit with work on main {self.base[:12]}; log {log}; receipt ', result.stderr)
        self.assertIn(f'== own run: {self.work} on main {self.base}', log.read_text(encoding='utf-8'))
        self.assertNotIn('LAND queued', result.stdout)
        self.assertEqual(self.checkouts(), [self.wt])
        self.assertEqual(list((self.main / '.local/land-queue').glob('*')), [])
        self.assertFalse((self.main / '.local/cache/land.queue').exists())
        self.assertFalse(self.lb.exists())
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def runner_red(self, sha, suites):
        """The runner's last verdict, as gate_daemon.py writes it: red on suites at sha."""
        self.write(self.main, '.local/gate-daemon/status.json', json.dumps(dict(last=dict(sha=sha, result='FAIL', red=suites))))

    def test_an_own_run_red_only_where_the_runner_found_main_red_is_blocked(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        self.runner_red(self.base, ['web-unit', 'repo-scan'])
        result = self.land()
        self.assertEqual(result.returncode, 5, result.stdout + result.stderr)
        self.assertIn(f'LAND BLOCKED: main {self.base[:12]} is red on web-unit (the runner\'s verdict)', result.stderr)
        self.assertEqual(list((self.main / '.local/land-queue').glob('*')), [])

    def test_an_own_run_red_beyond_mains_red_is_the_requests_and_names_mains_part(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        (self.ctl / 'red').write_text('repo-scan', encoding='utf-8')
        self.runner_red(self.base, ['repo-scan'])
        result = self.land()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('LAND RED: web-unit with work', result.stderr)
        self.assertIn(f'red on main {self.base[:12]} too: repo-scan', result.stderr)

    def test_a_runner_green_or_a_verdict_off_mains_line_blames_the_request(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        for last in (dict(sha=self.base, result='PASS', red=[]), dict(sha='f' * 40, result='FAIL', red=['web-unit'])):
            with self.subTest(last=last):
                self.write(self.main, '.local/gate-daemon/status.json', json.dumps(dict(last=last)))
                self.assertEqual(self.land().returncode, 1)

    def test_the_stack_runs_go_ahead_of_the_own_runs(self):
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.checkouts(), [self.wt, self.lb])
        self.assertEqual([call['first'] for call in self.calls()], [None, 'gate'])

    def test_a_waiting_run_prints_the_story_of_its_batch_and_its_wait(self):
        wt2, _ = self.worktree('work2', {'feature2.txt': 'feature 2\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 0), out1 + out2)
        main = self.git(self.main, 'rev-parse', 'main')
        self.assertRegex(out2, r'LAND waited \d+\.\d min for the land lock\n'
                               rf'LAND batch of 2 on main {self.base[:12]}: work, work2; log \S+\n'
                               rf'LANDED {self.base[:12]}..{main[:12]}\n')
        self.assertIn('LAND waited', out1)

    def test_a_waiting_request_exits_once_its_result_is_written_without_the_land_lock(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        [request] = (self.main / '.local/land-queue').glob('*.json')
        result = request.with_suffix('.result')
        result.with_suffix('.tmp').write_text(json.dumps(dict(
            code=0, story='', out=f'LANDED by another leader\nlanded as {self.work}\n', err='')), encoding='utf-8')
        result.with_suffix('.tmp').replace(result)
        out, _ = land.communicate(timeout=15)
        self.assertEqual(land.returncode, 0, out)
        self.assertIn('LANDED by another leader', out)
        self.assertEqual([p.name for p in (self.main / '.local/land-queue').glob('*')], [])
        # Only the holder's ticket is left, and the run gated nothing past its own worktree.
        self.assertEqual(len([p for p in (self.main / '.local/cache/land.queue').glob('*') if p.name[0].isdigit()]), 1)
        self.assertEqual(self.checkouts(), [self.wt])
        release()

    def test_the_leader_names_each_stack_run_and_leaves_no_leader_file(self):
        wt2, _ = self.worktree('work2', {'bad.txt': 'red\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        self.assertEqual([code for code, _ in self.finish(*lands)], [0, 1])
        own, stack = self.calls()[:2], self.calls()[2:]
        self.assertEqual([call['leader'] for call in own], [None, None])
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertEqual([(c['leader']['branch'], c['leader']['log'], c['leader']['branches'], c['leader']['run'],
                           c['leader']['step']) for c in stack],
                         [('work', str(log), ['work', 'work2'], run, step) for run, step in
                          enumerate(['batch', 'again', 'prefix 1 of 2', 'base'], 1)])
        self.assertFalse((self.main / '.local/land-queue/leader.json').exists())

    def test_the_move_of_main_is_recorded_with_the_session_that_ran_land(self):
        hook = Path(self.git(self.main, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks')) / 'reference-transaction'
        hook.parent.mkdir(parents=True, exist_ok=True)
        hook.write_text(main_moved.HOOK, encoding='utf-8')
        hook.chmod(0o755)
        result = self.land(CLAUDE_CODE_SESSION_ID='session-land')
        self.assertEqual(result.returncode, 0, result.stderr)
        records = [json.loads(line) for line in (self.main / '.local/gate-daemon/landed.jsonl').read_text(encoding='utf-8').splitlines()]
        self.assertEqual([(r['session'], r['base'], r['tip']) for r in records], [('session-land', self.base, self.work)])


if __name__ == '__main__':
    unittest.main()
