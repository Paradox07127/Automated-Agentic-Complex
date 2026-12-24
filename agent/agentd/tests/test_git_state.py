"""agentd's own git calls on a real small repository."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sessions import git_state

GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]


class Repo:
    def __init__(self, test):
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "repo"
        subprocess.run(["git", "init", "-q", "-b", "main", str(self.root)], check=True)
        self.commit(self.root, "a.txt", "a\n")

    def git(self, cwd, *args):
        return subprocess.run([*GIT, "-C", str(cwd), *args], check=True, capture_output=True, text=True, encoding="utf-8").stdout.strip()

    def commit(self, cwd, name, text):
        (Path(cwd) / name).write_text(text, encoding="utf-8")
        self.git(cwd, "add", name)
        self.git(cwd, "commit", "-q", "-m", name)
        return self.git(cwd, "rev-parse", "HEAD")


class HardenedGitTest(unittest.TestCase):
    """agentd's own git calls run no program the checkout's config or the daemon's GIT_* variables name."""

    def test_a_repository_fsmonitor_is_not_run(self):
        repo = Repo(self)
        marker = repo.base / "ran"
        hook = repo.base / "fsmonitor.sh"
        hook.write_text(f"#!/bin/sh\ntouch '{marker.as_posix()}'\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)
        with open(repo.root / ".git" / "config", "a", encoding="utf-8") as config:
            config.write(f"[core]\n\tfsmonitor = {hook.as_posix()}\n")
        (repo.root / "a.txt").write_text("changed\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo.root), "status", "--short"], check=True, capture_output=True)
        self.assertTrue(marker.exists())  # control: a plain git status runs it
        marker.unlink()
        self.assertIn(b"a.txt", git_state.run(str(repo.root), ("status", "--porcelain"), 5).stdout)
        self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
