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

# A stub gate records each checkout and can move main or fail selected suites.
STUB = '''import json, os, subprocess, sys
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, ctl = Path(opt('--checkout')), Path(os.environ['LAND_STUB_CTL'])
git = lambda where, *args: subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True).stdout.strip()
head = git(checkout, 'rev-parse', 'HEAD')
with open(ctl / 'calls.jsonl', 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head, first=os.environ.get('AAC_LOCK_FIRST'))) + '\\n')
known = set(json.loads((checkout / 'tools/qa/suites.json').read_text())['profiles']['dev']['phases'][0]['lanes'][0])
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
elif (checkout / 'early-failure.txt').exists():
    red.append('repo-scan')
red = [s for s in red if s in known]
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
LINK_STUB = ''
SUITES = {'suites': {name: {'parse': 'exit'} for name in ('swift', 'web-unit', 'web-ci', 'repo-scan')}}
SUITES['profiles'] = {'dev': {'phases': [{'lanes': [list(SUITES['suites'])]}]}}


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
        self.assertEqual((first['first'], second['first']), ('gate', 'gate'))
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), second['head'])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', moved), 'moved 1')
        self.assertIn(f'LANDED {moved[:12]}..{second["head"][:12]}', out)

    def test_a_red_stack_lands_the_green_requests_before_the_one_that_turns_it_red(self):
        wt2, _ = self.worktree('work2', {'bad.txt': 'red\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 1), out1 + out2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.assertIn('web-unit', out2)
        prefix = [c['argv'][-2:] for c in self.calls() if c['head'] == self.work]
        self.assertIn(['--only', 'web-unit'], prefix)
        self.assertIn(['--changed', 'main'], prefix)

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
        # The stack cherry-picks early on top of the first request, giving it a different commit id.
        probes = {c['head'] for c in self.calls() if c['argv'][-2:] == ['--only', 'web-unit']}
        checked = {c['head'] for c in self.calls() if c['argv'][-2:] == ['--changed', 'main']}
        self.assertTrue(any(self.git(self.main, 'log', '-1', '--format=%s', sha) == 'early' for sha in probes & checked))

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
        # gate_guard's Bash hook does not see land.py's merge, so land.py applies its receipt rule itself.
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
        self.assertEqual(self.calls()[1]['argv'][-2:], ['--only', 'web-ci,web-unit'])
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND RED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_land_run_queues_its_request_without_gating_its_worktree(self):
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.checkouts(), [self.lb])
        self.assertEqual([call['first'] for call in self.calls()], ['gate'])

if __name__ == '__main__':
    unittest.main()
