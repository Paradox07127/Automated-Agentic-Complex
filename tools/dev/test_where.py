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
    def test_worktree_lines(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            merged, ahead = repo + "/wt-merged", repo + "/wt-ahead"
            g(repo, "worktree", "add", "-q", "-b", "merged", merged)
            g(repo, "worktree", "add", "-q", "-b", "ahead", ahead)
            g(ahead, "commit", "-q", "--allow-empty", "-m", "work")
            with open(ahead + "/x.txt", "w", encoding="utf-8") as f:
                f.write("x")
            lines = {os.path.basename(w["worktree"]): where.worktree_line(repo, w)
                     for w in where.worktrees(repo)[1:]}
            self.assertIn("已在main", lines["wt-merged"])
            self.assertIn("已合入无改动", lines["wt-merged"])
            self.assertIn("领先1/落后0", lines["wt-ahead"])
            self.assertIn("未合入", lines["wt-ahead"])
            self.assertIn("未提交1", lines["wt-ahead"])
            self.assertNotIn("已合入无改动", lines["wt-ahead"])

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

    def test_a_landed_row_without_a_session(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(d + "/.local/gate-daemon")
            with open(d + "/.local/gate-daemon/landed.jsonl", "w", encoding="utf-8") as f:
                f.write('{"tip": "0123456789abcdef", "session": null, "at": "t"}\n')
            self.assertEqual(where.landed_section(d), ["0123456789ab  ?  t"])

    def test_a_relative_repo(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            sha = subprocess.run(["git", "-C", repo, "rev-parse", "--short", "main"],
                                 capture_output=True, text=True, check=True).stdout.strip()
            out = subprocess.run([sys.executable, "-I", os.path.abspath(where.__file__), "--repo", "repo"],
                                 cwd=os.path.dirname(repo), capture_output=True, text=True, check=True).stdout
            self.assertIn(f"main: {sha} base", out)


if __name__ == "__main__":
    unittest.main()


class RunnerCheckoutTest(unittest.TestCase):
    def test_the_gate_runner_checkouts_are_not_listed(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            g(repo, "worktree", "add", "-q", "--detach", repo + "/.claude/worktrees/gr")
            g(repo, "worktree", "add", "-q", "-b", "s", repo + "/.claude/worktrees/session")
            out = where.report(repo)
            self.assertNotRegex(out, r"(?<![\w-])gr(?![\w-])")
            self.assertIn("session", out)
