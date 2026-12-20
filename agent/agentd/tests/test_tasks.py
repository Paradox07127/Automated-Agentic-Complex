import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger, check_verify, run_verify  # noqa: E402


class TaskLedgerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.ledger = TaskLedger(self.db)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def returned(self, task_id="d-1", verify_cmd=None):
        self.ledger.create(task_id, "claude", self.tmp.name, "改一下 README", "workspace_write", verify_cmd, now=1.0)
        self.ledger.transition(task_id, "approved", now=2.0)
        self.ledger.transition(task_id, "running", now=3.0, session_id="s-1")
        return self.ledger.transition(task_id, "returned", now=4.0)

    def events(self, task_id):
        return self.db.execute("SELECT seq, kind FROM task_events WHERE task_id = ? ORDER BY seq",
                               (task_id,)).fetchall()

    def test_a_verifier_does_not_inherit_agentds_own_variables(self):
        with unittest.mock.patch.dict(os.environ, {"AGENTD_HOOK_TOKEN": "hook-secret", "AAC_CODEX_API_KEY": "k"}):
            code, output = run_verify([sys.executable, "-c", "import os; print(sorted(k for k in os.environ"
                                       " if k.startswith(('AGENTD_', 'AAC_'))))"], self.tmp.name, 10)
        self.assertEqual((code, output.strip()), (0, b"[]"))

    def test_restart_interrupts_a_returned_task_before_its_verify(self):
        self.returned()
        self.assertEqual(self.ledger.recover(), [("d-1", "interrupted")])
        self.assertEqual(self.ledger.get("d-1")["state"], "interrupted")

    @unittest.skipIf(os.name == "nt", "Windows takes the command line whole")
    def test_a_verify_cmd_that_cannot_be_split_is_refused_and_fails_a_stored_task(self):
        with self.assertRaisesRegex(ValueError, "invalid_verify_cmd"):
            check_verify("workspace_write", 'pytest "x')
        self.returned()
        self.db.execute("UPDATE tasks SET verify_cmd = ? WHERE task_id = 'd-1'", ('pytest "x',))
        self.db.commit()
        row = self.ledger.verify("d-1", runner=lambda argv, cwd, timeout: self.fail("ran"))
        self.assertEqual((row["state"], row["result"]["reason"]), ("failed", "not_started"))

    def test_a_read_only_preset_runs_as_hardened_git_when_the_platform_keeps_the_command_a_string(self):
        self.returned(verify_cmd="git status --short")
        calls = []

        def hardened(cwd, args, timeout):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, b"ok", b"")
        with unittest.mock.patch("sessions.tasks.command_line", lambda cmd: cmd), \
                unittest.mock.patch("sessions.tasks.git_state.run", hardened):
            row = self.ledger.verify("d-1")
        self.assertEqual(calls, [("status", "--short")])
        self.assertEqual((row["state"], row["result"]["output_tail"]), ("succeeded", "ok"))

    @unittest.skipIf(sys.platform == "win32", "POSIX process groups")
    def test_a_verifier_past_its_timeout_takes_what_it_started(self):
        pid_file = Path(self.tmp.name) / "child.pid"
        script = ("import subprocess, sys, time\n"
                  "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                  f"open({str(pid_file)!r}, 'w').write(str(child.pid))\n"
                  "print('started', flush=True)\n"
                  "time.sleep(60)\n")
        start = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired) as raised:
            run_verify([sys.executable, "-c", script], self.tmp.name, 1)
        self.assertLess(time.monotonic() - start, 5)
        self.assertIn(b"started", raised.exception.stdout)
        pid = int(pid_file.read_text(encoding="utf-8"))
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.02)
        else:
            os.kill(pid, signal.SIGKILL)
            self.fail("the verifier's child outlived its timeout")

    def test_a_resumed_character_task_is_never_stored_approved(self):
        db = self.db

        class Recording:
            states = []

            def execute(self, *args):
                return db.execute(*args)

            def commit(self):
                db.commit()
                self.states.append(db.execute("SELECT state FROM tasks WHERE task_id = 'c-1'").fetchone()[0])
        ledger = TaskLedger(Recording())
        ledger.create("c-1", "character", self.tmp.name, "t", "read_only")
        ledger.transition("c-1", "approved")
        ledger.transition("c-1", "running")
        ledger.transition("c-1", "interrupted")
        Recording.states.clear()
        notified = []
        ledger.on_change = notified.append
        row = ledger.resume_character("c-1")
        self.assertEqual((row["state"], Recording.states), ("running", ["running"]))
        self.assertEqual([task["state"] for task in notified], ["running"])
        self.assertEqual([kind for _, kind in self.events("c-1")][-2:], ["resumed", "running"])


if __name__ == "__main__":
    unittest.main()
