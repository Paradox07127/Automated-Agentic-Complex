"""gate_guard.py exit codes for the commands it blocks and the ones it lets through."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

GUARD = Path(__file__).resolve().parent / 'gate_guard.py'

BLOCKED = [
    'python3 -I tools/qa/gate.py --profile commit --checkout .',
    'python3 -I tools/qa/gate.py --profile=release',
    'timeout 900 python3 -I tools/qa/gate.py --profile host --only a',
    'bash app/Tests/gate.sh',
    'tools/platform/gpu-lock.sh gate bash app/Tests/gate.sh',
    './tools/qa/mac_gate.sh --fast',
    'bash app/build_app.sh --layout split',
    'app/build_app.sh',
    'bash app/build_app.sh --development',
    'agent/.venv/bin/python -I tools/release/release.py --check',
    'echo start; python3 "$CLAUDE_PROJECT_DIR/tools/qa/gate.py" --profile commit',
    "bash <<'EOF'\nbash app/build_app.sh\nEOF",
    "cat > notes.txt <<EOF\nhi\nEOF\nbash app/build_app.sh",
    '(cd app && bash build_app.sh)',
]

ALLOWED = [
    'python3 -I tools/qa/gate.py --list',
    'python3 -I tools/qa/gate.py --profile dev --dry-run',
    'python3 -I tools/qa/gate_daemon.py status',
    'python3 -I tools/qa/gate_daemon.py ensure',
    'python3 -I tools/qa/gate_daemon.py link x',
    'cat app/build_app.sh',
    'grep -n profile tools/qa/gate.py',
    'git status',
    "cat > t.py <<'EOF'\nself.write('app/build_app.sh', 'echo')\n(bash app/build_app.sh)\nEOF\npython3 t.py",
    "git commit -q -F - <<'EOF'\nRun bash app/build_app.sh only through the runner\nEOF",
    "python3 - <<'EOF'\nBLOCKED = [\n    'echo start; python3 \"tools/qa/gate.py\" --profile commit',\n]\nEOF",
    '',
]


# Blocked in the foreground, allowed with run_in_background: true.
QUEUED = [
    'python3 -I tools/qa/gate.py --profile mac --checkout .',
    'cd /x && python3 -I /x/tools/qa/gate.py --checkout /x --profile mac',
    'python3 -I tools/qa/gate.py --profile dev --checkout . --changed main',
    'python3 -I tools/qa/gate.py --profile agentd',
    'python3 -I tools/qa/gate.py --profile=web',
    'python3 -I tools/qa/gate.py --profile public',
    'tools/platform/gpu-lock.sh probe true',
    'AAC_LOCK=gpu bash tools/platform/gpu-lock.sh x y',
    'python3 -I tools/qa/gate_daemon.py pack',
    'python3 -I tools/qa/gate_daemon.py release',
    'python3 -I "$CLAUDE_PROJECT_DIR/tools/qa/gate_daemon.py" pack',
    "python3 -I 'tools/qa/gate_daemon.py' release",
    'python3 -I tools/qa/gate_daemon.py wait abc..def',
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

    def test_commit_release_host_blocked_even_in_background(self):
        for profile in ('commit', 'release', 'host'):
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
        self.git('init', '-q', '-b', 'main')
        for args in (('user.name', 'Test'), ('user.email', 'test@example.invalid'), ('commit.gpgsign', 'false')):
            self.git('config', *args)
        self.git('commit', '-q', '--allow-empty', '-m', 'base')
        self.base = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', '-b', 'work')
        self.git('commit', '-q', '--allow-empty', '-m', 'one')
        self.git('commit', '-q', '--allow-empty', '-m', 'two')
        self.tip = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', 'main')

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True,
                              text=True).stdout.strip()

    def hook(self, command):
        return subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, input=json.dumps(dict(
            hook_event_name='PostToolUse', session_id='s1', cwd=str(self.repo), tool_input=dict(command=command))))

    def test_a_fast_forward_of_main_records_the_session_and_asks_for_wait(self):
        self.git('merge', '-q', '--ff-only', 'work')
        result = self.hook(f'git -C {self.repo} merge --ff-only work')
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
        self.assertIn(f'gate_daemon.py wait {self.base[:12]}..{self.tip[:12]}', context)
        self.assertIn('run_in_background: true', context)
        [record] = map(json.loads, (self.repo / '.local/gate-daemon/landed.jsonl').read_text().splitlines())
        self.assertEqual((record['session'], record['base'], record['tip'], len(record['commits'])),
                         ('s1', self.base, self.tip, 2))

    def test_other_commands_and_merges_that_move_no_main_say_nothing(self):
        self.git('commit', '-q', '--allow-empty', '-m', 'plain commit on main')
        for command in ('git status', 'git commit -m x', 'git merge --ff-only work'):
            with self.subTest(command=command):
                self.assertEqual(self.hook(command).stdout, '')
        self.assertFalse((self.repo / '.local/gate-daemon/landed.jsonl').exists())


if __name__ == '__main__':
    unittest.main()
