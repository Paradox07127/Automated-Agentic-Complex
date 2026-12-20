"""gate_guard.py exit codes for the commands it blocks and the ones it lets through."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

GUARD = Path(__file__).resolve().parent / 'gate_guard.py'

# A link to another checkout's node_modules: web-ci's npm ci empties the target through it.
LINKED = [
    'ln -s /Users/x/Endfield/web/node_modules node_modules',
    'cd .claude/worktrees/w/web && ln -sf ../../../../web/node_modules .',
]

def guard(command, background=None):
    tool_input = dict(command=command)
    if background is not None:
        tool_input['run_in_background'] = background
    return subprocess.run([sys.executable, '-I', str(GUARD)], input=json.dumps(dict(tool_input=tool_input)),
                          capture_output=True, text=True)


class GateGuardTest(unittest.TestCase):
    def test_a_node_modules_link_exits_2_naming_npm_ci(self):
        for command in LINKED:
            with self.subTest(command=command):
                result = guard(command)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(len(result.stderr.strip().splitlines()), 1)
                self.assertIn('npm ci', result.stderr)

    def test_commit_and_release_blocked_even_in_background(self):
        for profile in ('commit', 'release'):
            with self.subTest(profile=profile):
                result = guard(f'python3 -I tools/qa/gate.py --profile {profile}', True)
                self.assertEqual(result.returncode, 2)
                self.assertIn('tools/qa/gate_daemon.py', result.stderr)

class MergeNeedsPassTest(unittest.TestCase):
    """A fast-forward of main needs a dev receipt that is PASS for the commit it moves main to."""

    def setUp(self):
        self.repo = Path(tempfile.mkdtemp(prefix='gate-guard-merge.')).resolve()
        self.addCleanup(shutil.rmtree, self.repo)
        git = lambda *a: subprocess.run(['git', '-C', str(self.repo), *a], check=True, capture_output=True, text=True)
        git('init', '-q', '-b', 'main')
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base')
        git('checkout', '-q', '-b', 'work')
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'tip')
        self.tip = git('rev-parse', 'HEAD').stdout.strip()
        git('checkout', '-q', 'main')
        self.git = git
        self.receipts = self.repo / '.local/gate-receipts/dev'
        self.receipts.mkdir(parents=True)
        (self.repo / 'tools/qa').mkdir(parents=True)
        (self.repo / 'tools/qa/suites.json').write_text('{}', encoding='utf-8')

    def receipt(self, name, head, result):
        (self.receipts / f'{name}.json').write_text(json.dumps(dict(profile='dev', head=head, result=result)), encoding='utf-8')

    def hook(self, command):
        return subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, input=json.dumps(dict(
            hook_event_name='PreToolUse', cwd=str(self.repo), tool_input=dict(command=command))))

    def test_without_a_pass_for_the_tip_the_merge_is_blocked(self):
        for receipts in ([], [('a', self.tip, 'FAIL')], [('a', 'f' * 40, 'PASS')]):
            with self.subTest(receipts=receipts):
                for path in self.receipts.iterdir():
                    path.unlink()
                for receipt in receipts:
                    self.receipt(*receipt)
                for command in ('git merge --ff-only work', f'cd /x && git -C {self.repo} merge --ff-only work'):
                    result = self.hook(command)
                    self.assertEqual(result.returncode, 2, command)
                    self.assertIn('GATE PASS', result.stderr)
                    self.assertIn(self.tip[:12], result.stderr)

    def test_a_pass_for_the_tip_or_a_branch_other_than_main_lets_it_through(self):
        self.receipt('a', self.tip, 'FAIL')
        self.receipt('b', self.tip, 'PASS')
        self.assertEqual(self.hook('git merge --ff-only work').returncode, 0)
        (self.receipts / 'b.json').unlink()
        self.git('checkout', '-q', '-b', 'side')
        self.assertEqual(self.hook('git merge --ff-only work').returncode, 0)

    def test_a_receipt_being_written_or_removed_is_skipped(self):
        (self.receipts / 'x.json').write_text('', encoding='utf-8')
        result = self.hook('git merge --ff-only work')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('GATE PASS', result.stderr)
        self.receipt('b', self.tip, 'PASS')
        self.assertEqual(self.hook('git merge --ff-only work').returncode, 0)


if __name__ == '__main__':
    unittest.main()
