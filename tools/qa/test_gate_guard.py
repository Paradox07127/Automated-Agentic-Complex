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

# A link to another checkout's node_modules: web-ci's npm ci empties the target through it.
LINKED = [
    'ln -s /Users/x/Endfield/web/node_modules node_modules',
    'cd .claude/worktrees/w/web && ln -sf ../../../../web/node_modules .',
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
    'ls -la web | grep node_modules',
    '[ -L node_modules ] && rm node_modules',
    'ln -s ../shared/out out',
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
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        self.landed = self.repo / '.local/gate-daemon/landed.jsonl'
        self.landed.parent.mkdir(parents=True)

    def record(self, session, age_s=0):
        at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - age_s))
        with open(self.landed, 'a') as f:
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
        self.landed.write_text('')
        self.record('s1', age_s=120)
        self.record('s2')
        self.assertEqual(self.hook('git merge --ff-only work').stdout, '')


if __name__ == '__main__':
    unittest.main()
