import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import where  # noqa: E402


def g(cwd, *args):
    subprocess.run(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", *args],
                   check=True, capture_output=True)


def make_repo(d):
    repo = os.path.realpath(d) + "/repo"
    os.mkdir(repo)
    g(repo, "init", "-q", "-b", "main")
    g(repo, "commit", "-q", "--allow-empty", "-m", "base")
    return repo


class WhereTest(unittest.TestCase):
    def test_own_private_with_changes_blocks_cleanup(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            wt = repo + "/wt"
            g(repo, "worktree", "add", "-q", "-b", "b", wt)
            os.mkdir(wt + "/private")
            g(wt + "/private", "init", "-q")
            with open(wt + "/private/a", "w", encoding="utf-8") as f:
                f.write("a")
            line = where.worktree_line(repo, where.worktrees(repo)[1])
            self.assertIn("自有private 未提交1", line)
            self.assertNotIn("已合入无改动", line)

    def test_the_report_keeps_the_last_windows_result(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            os.makedirs(repo + "/tools/qa")
            with open(repo + "/tools/qa/gate_daemon.py", "w", encoding="utf-8") as f:
                f.write("print('line\\n' * 20 + 'last win: abc FAIL')\n")
            self.assertIn("last win: abc FAIL", where.report(repo))


if __name__ == "__main__":
    unittest.main()
