"""gate_guard.py exit codes for the commands it blocks and the ones it lets through."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

GUARD = Path(__file__).resolve().parent / 'gate_guard.py'

BLOCKED = [
    'python3 -I tools/qa/gate.py --profile commit --checkout .',
    'python3 -I tools/qa/gate.py --profile=release',
    'timeout 900 python3 -I tools/qa/gate.py --profile commit --only a',
    'bash app/build_app.sh --skip-notarization',
    'app/build_app.sh',
    'agent/.venv/bin/python -I tools/release/release.py --check',
    'echo start; python3 "$CLAUDE_PROJECT_DIR/tools/qa/gate.py" --profile commit',
    "bash <<'EOF'\nbash app/build_app.sh\nEOF",
    "cat > notes.txt <<EOF\nhi\nEOF\nbash app/build_app.sh",
    '(cd app && bash build_app.sh)',
    'cd x && tools/qa/gate.py --profile release',
    "bash -c 'cd x && python3 tools/qa/gate.py --profile commit'",
    "# don't\npython3 -I tools/qa/gate.py --profile commit",
]

# A link to another checkout's node_modules: web-ci's npm ci empties the target through it.
LINKED = [
    'ln -s /Users/x/Endfield/web/node_modules node_modules',
    'cd .claude/worktrees/w/web && ln -sf ../../../../web/node_modules .',
]

ALLOWED = [
    'python3 -I tools/qa/gate_daemon.py status',
    'python3 -I tools/qa/gate_daemon.py ensure',
    'python3 -I tools/qa/gate_daemon.py link x',
    'cat app/build_app.sh',
    'grep -n profile tools/qa/gate.py',
    'git status',
    'ls -la web | grep node_modules',
    '[ -L node_modules ] && rm node_modules',
    'ln -s ../shared/out out',
    "cat > t.py <<'EOF'\nself.write('app/build_app.sh', 'echo')\n(bash app/build_app.sh)\nEOF\npython3 t.py",
    "git commit -q -F - <<'EOF'\nRun bash app/build_app.sh only through the runner\nEOF",
    "python3 - <<'EOF'\nBLOCKED = [\n    'echo start; python3 \"tools/qa/gate.py\" --profile commit',\n]\nEOF",
    '',
    # Quoted text is an argument, not a command, unless a shell runs it.
    'grep -n "keep = \\|keep=" tools/qa/gate.py',
    "grep -n -E 'dev|gate.py|wait' x.md",
    'git commit -m "Fix it; tools/qa/gate.py --profile commit runs on the runner"',
    'python3 -I tools/qa/gate.py --help',
    'python3 -I tools/qa/gate.py --checkout . -h',
    'grep -n main tools/qa/land.py',
    'python3 -I -m unittest discover -s tools/qa -p test_land.py',
]


# Blocked in the foreground, allowed with run_in_background: true.
QUEUED = [
    'python3 -I tools/qa/gate.py --profile mac --checkout .',
    'cd /x && python3 -I /x/tools/qa/gate.py --checkout /x --profile mac',
    'python3 -I tools/qa/gate.py --profile dev --checkout . --changed main',
    'python3 -I tools/qa/gate.py --profile=public',
    'tools/platform/gpu-lock.sh probe true',
    'AAC_LOCK=gpu bash tools/platform/gpu-lock.sh x y',
    'python3 -I tools/qa/gate_daemon.py pack',
    'python3 -I "$CLAUDE_PROJECT_DIR/tools/qa/gate_daemon.py" pack',
    "python3 -I 'tools/qa/gate_daemon.py' release",
    'python3 -I tools/qa/gate_daemon.py wait abc..def',
    'bash -c "python3 tools/qa/gate.py --profile dev"',
    'bash -lc "cd /x && tools/qa/gate.py --profile dev"',
    'echo "$(python3 tools/qa/gate.py --profile dev)"',
    "bash <<'EOF'\npython3 tools/qa/gate.py --profile dev\nEOF",
    'python3 -I tools/qa/land.py',
    'python3 -I /x/tools/qa/land.py --checkout /x --tries 5',
    'cd /x && python3 -I tools/qa/land.py',
]
QUEUED_ALLOWED = [
    "cat > t.sh <<'EOF'\ntools/platform/gpu-lock.sh probe true\npython3 tools/qa/gate.py --profile dev\nEOF",
    "git commit -q -F - <<'EOF'\nRun python3 tools/qa/gate_daemon.py pack\nEOF",
]


def guard(command, background=None):
    tool_input = dict(command=command)
    if background is not None:
        tool_input['run_in_background'] = background
    return subprocess.run([sys.executable, '-I', str(GUARD)], input=json.dumps(dict(tool_input=tool_input)),
                          capture_output=True, text=True)


class GateGuardTest(unittest.TestCase):
    def test_blocked_commands_exit_2_with_one_line_naming_the_daemon(self):
        for command in BLOCKED:
            with self.subTest(command=command):
                result = guard(command)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(len(result.stderr.strip().splitlines()), 1)
                self.assertIn('tools/qa/gate_daemon.py', result.stderr)

    def test_a_node_modules_link_exits_2_naming_npm_ci(self):
        for command in LINKED:
            with self.subTest(command=command):
                result = guard(command)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(len(result.stderr.strip().splitlines()), 1)
                self.assertIn('npm ci', result.stderr)

    def test_allowed_commands_exit_0_silently(self):
        for command in ALLOWED:
            with self.subTest(command=command):
                result = guard(command)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_queued_commands_need_run_in_background(self):
        for command in QUEUED:
            with self.subTest(command=command):
                for background in (None, False):
                    result = guard(command, background)
                    self.assertEqual(result.returncode, 2)
                    self.assertEqual(len(result.stderr.strip().splitlines()), 1)
                    self.assertIn('run_in_background', result.stderr)
                result = guard(command, True)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_commit_and_release_blocked_even_in_background(self):
        for profile in ('commit', 'release'):
            with self.subTest(profile=profile):
                result = guard(f'python3 -I tools/qa/gate.py --profile {profile}', True)
                self.assertEqual(result.returncode, 2)
                self.assertIn('tools/qa/gate_daemon.py', result.stderr)

    def test_heredoc_data_is_not_queued(self):
        for command in QUEUED_ALLOWED:
            with self.subTest(command=command):
                result = guard(command)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))


class LandedTest(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp(prefix='gate-guard-test.')).resolve()
        self.addCleanup(shutil.rmtree, self.repo)
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        self.landed = self.repo / '.local/gate-daemon/landed.jsonl'
        self.landed.parent.mkdir(parents=True)

    def record(self, session, age_s=0):
        at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - age_s))
        with open(self.landed, 'a', encoding='utf-8') as f:
            f.write(json.dumps(dict(at=at, session=session, base='a' * 40, tip='b' * 40, commits=['b' * 40])) + '\n')

    def hook(self, command):
        return subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, input=json.dumps(dict(
            hook_event_name='PostToolUse', session_id='s1', cwd=str(self.repo), tool_input=dict(command=command))))

    def test_a_move_of_main_by_this_session_asks_for_wait(self):
        self.record('s1')
        for command in (f'git -C {self.repo} merge --ff-only work', 'git update-ref refs/heads/main x y'):
            with self.subTest(command=command):
                result = self.hook(command)
                self.assertEqual((result.returncode, result.stderr), (0, ''))
                context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
                self.assertIn(f'gate_daemon.py wait {"a" * 12}..{"b" * 12}', context)
                self.assertIn('run_in_background: true', context)

    def test_other_commands_sessions_and_old_moves_say_nothing(self):
        self.record('s1')
        for command in ('git status', 'git merge-base --is-ancestor x main && git branch -d x'):
            with self.subTest(command=command):
                self.assertEqual(self.hook(command).stdout, '')
        self.landed.write_text('', encoding='utf-8')
        self.record('s1', age_s=120)
        self.record('s2')
        self.assertEqual(self.hook('git merge --ff-only work').stdout, '')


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

    def test_a_repository_without_the_gate_merges_without_a_receipt(self):
        (self.repo / 'tools/qa/suites.json').unlink()
        result = self.hook(f'git -C {self.repo} merge --ff-only work')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_receipt_being_written_or_removed_is_skipped(self):
        (self.receipts / 'x.json').write_text('', encoding='utf-8')
        result = self.hook('git merge --ff-only work')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('GATE PASS', result.stderr)
        self.receipt('b', self.tip, 'PASS')
        self.assertEqual(self.hook('git merge --ff-only work').returncode, 0)


if __name__ == '__main__':
    unittest.main()
