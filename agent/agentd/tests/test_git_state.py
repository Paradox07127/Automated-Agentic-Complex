"""Git state of a work segment's checkout and whether its HEAD landed in the main tree, on real small repositories."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.store import open_store
from sessions import git_state
from sessions.git_state import landed, snapshot
from sessions.tasks import TaskLedger
from tool_gateway.policy import READ_ONLY_PRESETS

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

    def time(self, sha):
        return int(self.git(self.root, "log", "-1", "--format=%ct", sha))

    def commit(self, cwd, name, text):
        (Path(cwd) / name).write_text(text, encoding="utf-8")
        self.git(cwd, "add", name)
        self.git(cwd, "commit", "-q", "-m", name)
        return self.git(cwd, "rev-parse", "HEAD")

    def worktree(self, branch):
        path = self.base / "trees" / "checkout"
        self.git(self.root, "worktree", "add", "-q", "-b", branch, str(path))
        return path


class LandedTest(unittest.TestCase):
    def test_a_merged_branch_landed_and_an_open_one_did_not(self):
        repo = Repo(self)
        tree = repo.worktree("w1")
        head = repo.commit(tree, "b.txt", "b\n")
        self.assertFalse(landed(str(repo.root), head))
        repo.commit(repo.root, "c.txt", "c\n")
        repo.git(repo.root, "merge", "-q", "--no-ff", "-m", "merge", "w1")
        repo.git(repo.root, "worktree", "remove", str(tree))
        self.assertTrue(landed(str(repo.root), head))

    def test_a_rebased_branch_landed_by_its_patches(self):
        repo = Repo(self)
        tree = repo.worktree("w1")
        repo.commit(tree, "b.txt", "b\n")
        head = repo.commit(tree, "d.txt", "d\n")
        repo.commit(repo.root, "c.txt", "c\n")
        repo.git(tree, "rebase", "-q", "main")
        repo.git(repo.root, "merge", "-q", "--ff-only", "w1")
        self.assertNotEqual(repo.git(repo.root, "rev-parse", "HEAD"), head)
        self.assertTrue(landed(str(repo.root), head))


    def test_a_kept_answer_is_asked_again_once_the_main_head_or_the_commit_changes(self):
        repo = Repo(self)
        tree = repo.worktree("w1")
        head = repo.commit(tree, "b.txt", "b\n")
        cached = git_state.Landed()
        calls = []
        real = git_state._git

        def counted(cwd, *args):
            calls.append(args[0])
            return real(cwd, *args)
        with mock.patch.object(git_state, "_git", counted):
            for _ in range(5):
                self.assertFalse(cached(str(repo.root), head))
            self.assertEqual(calls.count("merge-base"), 1)
            self.assertEqual(calls.count("cherry"), 1)
            other = repo.commit(tree, "d.txt", "d\n")
            self.assertFalse(cached(str(repo.root), other))
            self.assertEqual(calls.count("merge-base"), 2)
            repo.git(repo.root, "merge", "-q", "--no-ff", "-m", "merge", "w1")
            self.assertTrue(cached(str(repo.root), head))
            self.assertTrue(cached(str(repo.root), other))
            self.assertEqual(calls.count("merge-base"), 4)
        self.assertEqual(len(cached.known[str(repo.root)][1]), 2)

    def test_a_git_failure_is_not_kept(self):
        repo = Repo(self)
        tree = repo.worktree("w1")
        head = repo.commit(tree, "b.txt", "b\n")
        cached = git_state.Landed()
        real = git_state._git
        with mock.patch.object(git_state, "_git", lambda cwd, *args: None if args[0] == "cherry" else real(cwd, *args)):
            self.assertFalse(cached(str(repo.root), head))
        calls = []
        with mock.patch.object(git_state, "_git", lambda cwd, *args: calls.append(args[0]) or real(cwd, *args)):
            self.assertFalse(cached(str(repo.root), head))
        self.assertIn("cherry", calls)


class HardenedGitTest(unittest.TestCase):
    """agentd's own git calls run no program the checkout's config or the daemon's GIT_* variables name."""

    def test_the_command_overrides_program_config_and_drops_daemon_git_variables(self):
        daemon = {"GIT_DIR": "/x/.git", "GIT_CONFIG_PARAMETERS": "'core.fsmonitor=/x/run'",
                  "GIT_EXTERNAL_DIFF": "/x/run", "GIT_PAGER": "/x/run", "PATH": os.environ.get("PATH", "")}
        with mock.patch.dict(os.environ, daemon), mock.patch.object(git_state, "_available", return_value=True), \
                mock.patch.object(git_state.subprocess, "run") as run:
            git_state.run("/synthetic", ("status", "--short"), 5)
        [argv], kwargs = run.call_args
        env = kwargs["env"]
        self.assertEqual(argv[:2], ["git", "--no-optional-locks"])
        self.assertEqual(argv[-2:], ["status", "--short"])
        options = [argv[i + 1] for i, word in enumerate(argv) if word == "-c"]
        for setting in ("core.fsmonitor=false", f"core.hooksPath={os.devnull}", "core.pager=cat",
                        "log.showSignature=false"):
            self.assertIn(setting, options)
        self.assertEqual([key for key in env if key.upper().startswith("GIT_")], [])
        self.assertEqual(env["PATH"], daemon["PATH"])
        # an empty diff.external does not reset it, so diffs refuse the external program themselves
        for preset in READ_ONLY_PRESETS.values():
            self.assertTrue(preset[0] not in ("diff", "log") or "--no-ext-diff" in preset, preset)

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
        self.assertEqual(snapshot(str(repo.root))["dirty"], 1)
        db = open_store(repo.base / "agentd.sqlite")
        self.addCleanup(db.close)
        ledger = TaskLedger(db)
        for task_id, cmd in (("d-1", "git status --short"), ("d-2", "git diff --stat"), ("d-3", "git log -1 --stat")):
            with self.subTest(cmd):
                ledger.create(task_id, "claude", str(repo.root), "t", "read_only", cmd, now=1.0)
                for state in ("approved", "running", "returned"):
                    ledger.transition(task_id, state, now=2.0)
                row = ledger.verify(task_id, now=3.0)
                self.assertEqual(row["state"], "succeeded")
        self.assertIn("a.txt", ledger.get("d-1")["result"]["output_tail"])
        self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
