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


class GateGuardTest(unittest.TestCase):
    def test_a_node_modules_link_exits_2_naming_npm_ci(self):
        for command in LINKED:
            with self.subTest(command=command):
                result = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True,
                                        input=json.dumps(dict(tool_input=dict(command=command))))
                self.assertEqual(result.returncode, 2)
                self.assertIn('npm ci', result.stderr)


    def test_a_command_that_queues_needs_the_background(self):
        for command in ('gate_daemon.py night', 'gate_daemon.py pack', 'land.py'):
            for background, code in ((False, 2), (True, 0)):
                with self.subTest(command=command, background=background):
                    result = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, input=json.dumps(dict(
                        tool_input=dict(command=f'python3 -I tools/qa/{command}', run_in_background=background))))
                    self.assertEqual(result.returncode, code)


    def test_a_session_runs_the_dev_profile_only_with_named_suites(self):
        gate = 'python3 -I tools/qa/gate.py'
        for command, code in ((f'{gate} --profile dev --checkout "$PWD" --changed main 2>&1 | tail -3', 2),
                              (f'{gate} --checkout /x \\\n  --profile=dev', 2),
                              (f'{gate} --profile dev; echo --only', 2),
                              (f'{gate} --profile dev --checkout /x/a--only', 2),
                              (f'{gate} --profile dev --checkout "$PWD" --only web-unit,layer-guard', 0),
                              (f'{gate} --checkout /x \\\n  --only web-unit --profile dev', 0),
                              (f'{gate} --profile dev --no-cache', 0),
                              (f'{gate} --profile mac --changed main', 0)):
            with self.subTest(command=command):
                result = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True,
                                        input=json.dumps(dict(tool_input=dict(command=command, run_in_background=True))))
                self.assertEqual(result.returncode, code, result.stderr)

    def test_the_whole_agentd_suite_does_not_run_in_one_process(self):
        run = 'python3 -I -X warn_default_encoding -m unittest discover -s .'
        for command, cwd, code in ((f"cd agent/agentd/tests && {run} -p 'test_*.py' > full.log 2>&1", '/x', 2),
                                   (run, '/x/agent/agentd/tests', 2),
                                   (f'cd agent/agentd/tests && {run} --pattern "test*.py"', '/x', 2),
                                   (f'cd agent/agentd/tests && {run} -p test_server.py', '/x', 0),
                                   (f'cd agent/agentd/tests && {run} -p "test_*approval*.py"', '/x', 0),
                                   (f'cd agent/agentd/tests && {run} -k approval', '/x', 0),
                                   (f'cd agent/agentd/tests && for f in a b; do {run} -p "$f"; done', '/x', 0),
                                   (f'cd protocol/tests && {run}', '/x', 0)):
            with self.subTest(command=command, cwd=cwd):
                result = subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True,
                                        input=json.dumps(dict(cwd=cwd, tool_input=dict(command=command, run_in_background=True))))
                self.assertEqual(result.returncode, code, result.stderr)


class MainMovesOnlyByLandTest(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp(prefix='gate-guard-move.')).resolve()
        self.addCleanup(shutil.rmtree, self.repo)
        (self.repo / 'tools/qa').mkdir(parents=True)
        (self.repo / 'tools/qa/land.py').touch()
        self.wt = self.repo / 'wt'
        for command in ('init -q -b main', 'add tools', '-c user.name=t -c user.email=t@t commit -q -m base',
                        f'worktree add -q -b work {self.wt}'):
            subprocess.run(['git', '-C', str(self.repo), *command.split()], check=True, capture_output=True)

    def code(self, command, cwd):
        return subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, text=True, input=json.dumps(dict(
            hook_event_name='PreToolUse', cwd=str(cwd), tool_input=dict(command=command)))).returncode

    def test_moving_main_by_hand_is_blocked(self):
        for command in ('git merge work', 'git merge --ff-only work', 'git pull', 'git cherry-pick work', 'git rebase work',
                        'git update-ref refs/heads/main work', 'git push . work:main',
                        'pushd wt && git status; popd; git merge work', 'cd wt && git status; cd -; git merge work',
                        'time git merge work', 'timeout -k 5 60 git merge work', 'env A=1 git merge work', 'command git pull', '! git merge work',
                        '{ git merge work; }', 'git reset --hard work', 'git reset --soft HEAD~1', 'git checkout -B main work', 'git switch -C main work',
                        'git revert HEAD', 'git am 0001.patch'):
            with self.subTest(command=command):
                self.assertEqual(self.code(command, self.repo), 2)
        for command in (f'cd {self.repo} && git merge work', f'git -C {self.repo} merge work',
                        f'git push {self.repo} HEAD:refs/heads/main', 'git update-ref refs/heads/main work'):
            with self.subTest(command=command, cwd='worktree'):
                self.assertEqual(self.code(command, self.wt), 2)

    def test_a_long_command_is_judged_at_once(self):
        for word in ('timeout -a ', 'timeout -k 5 ', 'env -a ', 'A=1 '):
            with self.subTest(word=word):
                subprocess.run([sys.executable, '-I', str(GUARD)], capture_output=True, timeout=10,
                               input=json.dumps(dict(cwd=str(self.wt), tool_input=dict(command=word * 200))).encode())

    def test_a_push_to_github_by_address_or_past_the_hook_is_blocked(self):
        for command in ('git push https://github.com/o/app.git main', 'git push https://github.com/o/app-full.git main', f'git -C {self.repo} push git@github.com:o/app main',
                        'git push --no-verify origin work', 'git push -f https://github.com/o/app HEAD:x'):
            with self.subTest(command=command):
                self.assertEqual(self.code(command, self.wt), 2)

    def test_other_branches_and_the_origin_remote_pass(self):
        for command, cwd in (('git merge main', self.wt), ('git rebase main', self.wt), ('cd wt && git merge main', self.repo),
                             ('pushd wt && git merge main', self.repo),
                             ('git merge --abort', self.repo), ('git merge-base main work', self.repo),
                             ('git reset --hard', self.repo), ('git reset --hard HEAD', self.repo), ('git reset HEAD a.txt', self.repo),
                             ('git checkout -b topic', self.repo), ('git checkout main', self.repo), ('git switch -C topic', self.repo),
                             ('git reset --hard main', self.wt), ('time git rebase main', self.wt), ('echo "time git merge work"', self.repo),
                             ('git push origin work:main', self.repo), ('git commit -m "x; git merge work"', self.repo)):
            with self.subTest(command=command):
                self.assertEqual(self.code(command, cwd), 0)


if __name__ == '__main__':
    unittest.main()
