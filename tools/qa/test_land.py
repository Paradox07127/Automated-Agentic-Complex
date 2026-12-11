"""land.py on a temporary repository and worktree whose tools/qa/gate.py is a stub driven by $LAND_STUB_CTL."""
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

# Red on the suites named in $LAND_STUB_CTL/red. While $LAND_STUB_CTL/move holds a number above 0, each run commits to
# main in the main checkout and counts it down. While $LAND_STUB_CTL/edit exists, each run edits a tracked file in the
# checkout after reading HEAD, and commits it when the file says `commit`. Writes the checkout's dev receipt as gate.py
# does, elsewhere while $LAND_STUB_CTL/no-receipt exists.
STUB = '''import json, os, subprocess, sys
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, ctl = Path(opt('--checkout')), Path(os.environ['LAND_STUB_CTL'])
git = lambda where, *args: subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True).stdout.strip()
head = git(checkout, 'rev-parse', 'HEAD')
with open(ctl / 'calls.jsonl', 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head, first=os.environ.get('AAC_LOCK_FIRST'))) + '\\n')
print('STUB-SUITE: 3 tests, 0 failed')
moves = int((ctl / 'move').read_text()) if (ctl / 'move').exists() else 0
if moves:
    (ctl / 'move').write_text(str(moves - 1))
    main = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')).parent
    git(main, 'commit', '-q', '--allow-empty', '-m', f'moved {moves}')
if (ctl / 'edit').exists():
    (checkout / 'shared.txt').write_text('edited during the gate\\n')
    if (ctl / 'edit').read_text() == 'commit':
        git(checkout, 'commit', '-q', '-am', 'edit during the gate')
red = (ctl / 'red').read_text().split() if (ctl / 'red').exists() else []
n = sum(1 for _ in open(ctl / 'calls.jsonl'))
receipts = checkout / '.local/gate-receipts' / ('none' if (ctl / 'no-receipt').exists() else 'dev')
receipts.mkdir(parents=True, exist_ok=True)
suites = [dict(id=s, status='FAIL', log=s + '.log') for s in red] + [dict(id='swift', status='PASS', log='swift.log')]
receipt = receipts / f'{n}.json'
receipt.write_text(json.dumps(dict(profile='dev', head=head, result='FAIL' if red else 'PASS', suites=suites)))
print('receipt: ' + str(receipt))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''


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
        self.write(self.main, 'tools/qa/main_moved.py', (QA / 'main_moved.py').read_text())
        self.write(self.main, 'shared.txt', 'base\n')
        self.base = self.commit(self.main, 'base')
        self.git(self.main, 'worktree', 'add', '-q', '-b', 'work', str(self.wt), 'main')
        self.write(self.wt, 'feature.txt', 'feature\n')
        self.work = self.commit(self.wt, 'feature')

    def git(self, where, *args):
        return subprocess.run(['git', '-C', str(where), *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, where, name, text):
        path = where / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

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

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_a_green_gate_on_unmoved_main_lands_on_the_first_try(self):
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        [call] = self.calls()
        self.assertEqual(call['head'], self.work)
        self.assertEqual(call['argv'], ['--profile', 'dev', '--checkout', str(self.wt), '--changed', 'main'])
        self.assertIn('STUB-SUITE: 3 tests, 0 failed', result.stdout)
        self.assertIn(f'LANDED {self.base[:12]}..{self.work[:12]}', result.stdout)
        self.assertIn(f'python3 -I tools/qa/gate_daemon.py wait {self.base[:12]}..{self.work[:12]}', result.stdout)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn('GATE PASS', log.read_text())

    def test_main_moving_during_the_gate_rebases_and_lands_in_the_second_round(self):
        (self.ctl / 'move').write_text('1')
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stderr)
        first, second = self.calls()
        moved = self.git(self.main, 'rev-parse', 'main^')
        self.assertEqual(first['head'], self.work)
        self.assertNotEqual(second['head'], self.work)
        self.assertEqual((first['first'], second['first']), (None, 'gate'))
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), second['head'])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', moved), 'moved 1')
        self.assertIn(f'LANDED {moved[:12]}..{second["head"][:12]}', result.stdout)

    def test_no_merge_while_another_landing_holds_the_land_lock(self):
        locks = self.main / '.local/cache'
        holder = subprocess.Popen([sys.executable, '-I', str(QA.parent / 'platform/fifo_lock.py'), 'run', 'land', 'other',
                                   sys.executable, '-c', 'import time; time.sleep(60)'],
                                  env=dict(os.environ, AAC_LOCK_DIR=str(locks)), start_new_session=True)
        # A zombie still counts as a live ticket holder: kill its group and reap it.
        release = lambda: (os.killpg(holder.pid, signal.SIGKILL), holder.wait())
        self.addCleanup(lambda: holder.poll() is None and release())
        while not any(p.name[0].isdigit() for p in (locks / 'land.queue').glob('*')):
            time.sleep(0.05)
        land = subprocess.Popen([sys.executable, '-I', str(LAND), '--checkout', str(self.wt)], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, env=self.env())
        lines = []
        while not lines or 'lock land:' not in lines[-1]:
            lines.append(land.stdout.readline())
            self.assertTrue(lines[-1], ''.join(lines))
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        release()
        out, _ = land.communicate(timeout=30)
        self.assertEqual(land.returncode, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_main_moving_in_every_round_gives_up_with_exit_3(self):
        (self.ctl / 'move').write_text('5')
        result = self.land('--tries', '2')
        self.assertEqual(result.returncode, 3)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', 'main'), 'moved 4')

    def test_a_red_gate_exits_1_with_the_log_and_the_red_suites(self):
        (self.ctl / 'red').write_text('web-unit qa-unit')
        result = self.land()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        [log] = (self.main / '.local/gate-logs').glob('land-work-*.log')
        self.assertIn('GATE FAIL', log.read_text())
        self.assertIn(f'log {log}', result.stderr)
        self.assertIn('web-unit, qa-unit', result.stderr)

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

    def assert_edit_during_the_gate_is_refused(self, mode):
        (self.ctl / 'edit').write_text(mode)
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn('changed during the gate', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_pass_with_tracked_edits_left_in_the_checkout_is_not_merged(self):
        self.assert_edit_during_the_gate_is_refused('dirty')

    def test_a_pass_after_which_the_checkout_committed_again_is_not_merged(self):
        self.assert_edit_during_the_gate_is_refused('commit')

    def test_a_pass_without_a_dev_receipt_for_the_commit_is_not_merged(self):
        # gate_guard's Bash hook does not see land.py's merge, so land.py applies its receipt rule itself.
        (self.ctl / 'no-receipt').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('GATE PASS', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_the_move_of_main_is_recorded_with_the_session_that_ran_land(self):
        hook = Path(self.git(self.main, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks')) / 'reference-transaction'
        hook.parent.mkdir(parents=True, exist_ok=True)
        hook.write_text(main_moved.HOOK)
        hook.chmod(0o755)
        result = self.land(CLAUDE_CODE_SESSION_ID='session-land')
        self.assertEqual(result.returncode, 0, result.stderr)
        records = [json.loads(line) for line in (self.main / '.local/gate-daemon/landed.jsonl').read_text().splitlines()]
        self.assertEqual([(r['session'], r['base'], r['tip']) for r in records], [('session-land', self.base, self.work)])


if __name__ == '__main__':
    unittest.main()
