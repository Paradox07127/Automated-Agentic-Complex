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
    def test_the_report_keeps_the_last_windows_result(self):
        with tempfile.TemporaryDirectory() as d:
            repo = make_repo(d)
            os.makedirs(repo + "/tools/qa")
            with open(repo + "/tools/qa/gate_daemon.py", "w", encoding="utf-8") as f:
                f.write("print('line\\n' * 20 + 'win: abc FAIL')\n")
            self.assertIn("win: abc FAIL", where.report(repo))


if __name__ == "__main__":
    unittest.main()
