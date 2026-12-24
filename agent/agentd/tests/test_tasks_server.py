from pathlib import Path
import sys
import tempfile
import time
import unittest
import unittest.mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.store import RunStore  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from sessions.own import SessionManager  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
import test_server  # noqa: E402
from support import enable_plugins, serve_in_thread  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


class TaskServerTest(unittest.TestCase):
    """One task_id from the dispatch card through its session to a verified result."""
    request = test_server.SayTest.request

    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"
        process = unittest.mock.patch("sessions.own.ClaudeBackend", test_server.FakeProcess)
        process.start()
        self.addCleanup(process.stop)
        self.server = self.start()

    def start(self):
        """A server with its own ledger on the shared db, as main() builds one."""
        server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        server.state_dir = Path(self.tmp.name)
        db = open_store(self.path)
        self.addCleanup(db.close)
        manager = SessionManager(server.broker, server.announce, Path(self.tmp.name),
                                 f"http://127.0.0.1:{server.server_port}", HOOK, store=db)
        self.addCleanup(manager.close, 0)
        server.tasks = server.dispatcher.tasks = manager.tasks = TaskLedger(db)
        server.runs = RunStore(Path(self.tmp.name) / "runs.sqlite")
        self.addCleanup(server.runs.close)
        server.sessions = server.dispatcher.sessions = manager
        thread = serve_in_thread(server)

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.addCleanup(stop)
        return server

    def test_a_task_cut_off_in_any_version_is_interrupted_at_the_next_start(self):
        tasks = self.server.tasks
        for state in ("running", "returned", "verifying"):
            tasks.create(state, "codex", self.tmp.name, state, "read_only")
            tasks.db.execute("UPDATE tasks SET state = ? WHERE task_id = ?", (state, state))
        tasks.db.commit()
        self.assertEqual(tasks.recover(), [(state, "interrupted") for state in ("running", "returned", "verifying")])

    def announced(self, server=None):
        return [i["data"] for i in (server or self.server).feed.since(0) if i["event"] == "announce"]

    def tasks(self):
        rows = self.server.tasks.db.execute("SELECT task_id FROM tasks").fetchall()
        return {task_id: self.server.tasks.get(task_id) for task_id, in rows}

    def until(self, task_id, *states):
        for _ in range(300):
            task = self.tasks().get(task_id)
            if task is not None and task["state"] in states:
                return task
            time.sleep(0.01)
        self.fail(f"{task_id} is {task and task['state']}")

    def dispatch(self):
        """propose → card → allow; the task once it runs and its session."""
        request_id = self.server.dispatcher.propose("claude", self.tmp.name, "改一下 README", "改一下 README")
        [card] = self.request("GET", "/approvals")[1]["approvals"]
        self.assertEqual(self.tasks()[request_id]["state"], "proposed")
        decision = {"decision": "allow", "generation": card["generation"]}
        self.assertEqual(self.request("POST", f"/approvals/{request_id}/decision", decision)[0], 200)
        task = self.until(request_id, "running")
        session = self.server.sessions.sessions[task["session_id"]]
        return task, session

    def end_turn(self, session, status, text=None):
        self.server.sessions.turn_ended(session, status, text, backend=session.backend)

    def test_a_restart_interrupts_a_running_task_and_a_chat_s_work_with_one_announcement_each(self):
        task, _ = self.dispatch()
        for run_id in ("written", "bg-job", "chatted"):  # a job tells its own end, and a turn that only talked was no work
            self.server.runs.begin(run_id, "topic", self.server.character, 0)
            if run_id != "chatted":
                self.server.runs.checkpoint(run_id, "character-" + run_id, {"goal": "写周报"})
        second = self.start()
        second.recover_tasks()
        told = self.announced(second)
        self.assertEqual([(a["kind"], a["origin"]) for a in told],
                         [("task_interrupted", task["task_id"]), ("task_interrupted", "character-written")])
        self.assertIn("写周报", told[1]["headline"])
        self.assertEqual(second.tasks.get(task["task_id"])["state"], "interrupted")
        third = self.start()
        third.recover_tasks()
        self.assertEqual(self.announced(third), [])


if __name__ == "__main__":
    unittest.main()
