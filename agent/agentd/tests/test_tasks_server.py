import datetime
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
import unittest.mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer  # noqa: E402
from personal.rituals import Rituals  # noqa: E402
from personal.memory import Memory  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.own import SessionManager  # noqa: E402
from infra.platform import command_line  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
import test_server  # noqa: E402
from support import deny_blacklist, enable_plugins, serve_in_thread, until  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


class TaskServerTest(unittest.TestCase):
    """One task_id from the dispatch card through its session to a verified result."""
    request = test_server.SayTest.request

    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"
        process = unittest.mock.patch("sessions.own.ClaudeProcess", test_server.FakeProcess)
        process.start()
        self.addCleanup(process.stop)
        self.server = self.start()

    def start(self):
        """A server with its own ledger on the shared db, as main() builds one."""
        server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        server.state_dir = Path(self.tmp.name)
        deny_blacklist(server.state_dir / "blacklist.json")
        db = open_store(self.path)
        self.addCleanup(db.close)
        manager = SessionManager(server.broker, server.announce, Path(self.tmp.name),
                                 f"http://127.0.0.1:{server.server_port}", HOOK, 10, store=db)
        self.addCleanup(manager.close, 0)
        server.tasks = server.dispatcher.tasks = manager.tasks = TaskLedger(db)
        server.sessions = server.dispatcher.sessions = manager
        thread = serve_in_thread(server)

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.addCleanup(stop)
        return server

    def announced(self, server=None):
        return [i["data"] for i in (server or self.server).feed.since(0) if i["event"] == "announce"]

    def tasks(self):
        status, body = self.request("GET", "/tasks")
        self.assertEqual(status, 200)
        return {t["task_id"]: t for t in body["tasks"]}

    def until(self, task_id, *states):
        for _ in range(300):
            task = self.tasks().get(task_id)
            if task is not None and task["state"] in states:
                return task
            time.sleep(0.01)
        self.fail(f"{task_id} is {task and task['state']}")

    def dispatch(self, verify_cmd=None, mode=None):
        """propose → card → allow; the task once it runs and its session."""
        req = self.server.dispatcher.propose("claude", self.tmp.name, "改一下 README", source="text", verify_cmd=verify_cmd)
        request_id = req.request_id
        [card] = self.request("GET", "/approvals")[1]["approvals"]
        self.assertEqual(card["dispatch"]["verify_cmd"], verify_cmd)
        self.assertEqual(self.tasks()[request_id]["state"], "proposed")
        decision = {"decision": "allow", "generation": card["generation"], **({"mode": mode} if mode else {})}
        self.assertEqual(self.request("POST", f"/approvals/{request_id}/decision", decision)[0], 200)
        task = self.until(request_id, "running")
        session = self.server.sessions.sessions[task["session_id"]]
        return task, session

    def end_turn(self, session, status, text=None):
        self.server.sessions.turn_ended(session, status, text, backend=session.backend)

    def verified(self, code):
        calls = []

        def runner(argv, cwd, timeout):
            calls.append((argv, cwd))
            return code, b"out"
        with unittest.mock.patch("sessions.tasks.run_verify", runner):
            before = len(self.announced())
            task, session = self.dispatch(verify_cmd="git status --short", mode="workspace_write")
            self.assertEqual(task["mode"], "workspace_write")
            self.end_turn(session, "completed", "改好了")
            task = self.until(task["task_id"], "succeeded", "failed")
            until(self, lambda: len(self.announced()) > before, message="the result was never announced")
        self.assertEqual(calls, [(command_line("git status --short"), self.tmp.name)])
        return task, self.announced()

    def test_only_a_passing_verify_cmd_makes_the_task_done(self):
        for code, state, kind in ((0, "succeeded", "dispatch_done"), (1, "failed", "dispatch_failed")):
            with self.subTest(code=code):
                task, announced = self.verified(code)
                self.assertEqual((task["state"], announced[-1]["kind"]), (state, kind))

    def test_read_only_card_refuses_a_verify_cmd_outside_its_presets(self):
        from sessions.tasks import check_verify
        with self.assertRaisesRegex(ValueError, "invalid_verify_cmd"):
            check_verify("read_only", "pytest")
        self.assertEqual(self.request("POST", "/say", {"text": "让 claude 跑测试", "cwd": self.tmp.name,
                                                       "verify_cmd": 1}),
                         (400, {"error": "invalid_payload", "path": "verify_cmd"}))
        self.assertEqual((self.server.broker.pending(), self.tasks()), ([], {}))

    def test_a_restart_interrupts_a_running_task_with_one_announcement(self):
        task, _ = self.dispatch()
        second = self.start()
        second.recover_tasks()
        [interrupted] = self.announced(second)
        self.assertEqual(interrupted["kind"], "task_interrupted")
        self.assertEqual(second.tasks.get(task["task_id"])["state"], "interrupted")
        third = self.start()
        third.recover_tasks()
        self.assertEqual(self.announced(third), [])

    def test_the_day_and_the_evening_report_read_coding_sessions_only_with_consent(self):
        root = Path(self.tmp.name) / "ledger"
        at = datetime.datetime(2026, 10, 22, 10).astimezone()
        for project, sid in (("-w-alpha", "A1"), ("-w-beta", "B1")):
            folder = root / project / "2026-10-22"
            folder.mkdir(parents=True)
            (folder / f"{sid}.jsonl").write_text(json.dumps(
                {"timestamp": at.isoformat(), "event_name": "session.start", "severity_text": "INFO",
                 "attributes": {"session.id": sid}}) + "\n", encoding="utf-8")
        self.server.ledger_root = root
        own = {"session_id": "own:1", "cwd": "/w/alpha", "title": "fix", "state": "awaiting_input",
               "last_line": None, "started_at": at.timestamp(), "updated_at": at.timestamp()}
        # busy keeps the reaper off the fake until the cleanup takes it out again
        self.server.sessions.sessions["own:1"] = type("Own", (), {"busy": True, "to_dict": lambda _: own})()
        self.addCleanup(self.server.sessions.sessions.pop, "own:1")
        self.server.registry.ingest(normalize_claude({
            "hook_event_name": "Notification", "notification_type": "idle_prompt",
            "session_id": "external-hook", "cwd": "/w/external-waiting",
        }))
        policy = Path(self.tmp.name) / "config.json"
        self.server.privacy_config = policy
        self.server.share_agent_sessions = True  # the saved config can still revoke the startup grant
        db = open_store(self.path)
        self.addCleanup(db.close)
        ritual = Rituals(db, clock=lambda: at.replace(hour=20).timestamp(), summary=self.server.day_session_summary,
                         memory=Memory(db), character=lambda: self.server.character, on_change=lambda: None,
                         greeted=lambda day: False)

        def rows():
            status, body = self.request("GET", "/day/segments?date=2026-10-22")
            self.assertEqual(status, 200)
            self.assertEqual(body["date"], "2026-10-22")
            return [(g["project"], [s["session_id"] for s in g["sessions"]],
                     [o["session_id"] for o in g["own"]]) for g in body["projects"]]

        def report():
            kind, data = ritual.pick()
            self.assertEqual(kind, "report")
            self.assertEqual(data["own_sessions"], 1)
            self.assertIn("alpha", data["waiting"])
            return data

        own_only = [("-w-alpha", [], ["own:1"])]
        for share in (False, True):
            with self.subTest(share=share):
                policy.write_text(json.dumps({"observe_activity": True, "share_agent_sessions": share}), encoding="utf-8")
                self.assertEqual(rows(), [("-w-alpha", ["A1"], ["own:1"]), ("-w-beta", ["B1"], [])] if share else own_only)
                data = report()
                self.assertEqual((data["sessions"], "external-waiting" in data["waiting"]), (2 if share else 0, share))

        self.server.set_paused_until(self.server.clock() + 120)
        self.assertEqual(rows(), own_only)
        self.assertEqual(report()["sessions"], 0)
        self.server.set_paused_until(None)
        with unittest.mock.patch.dict("infra.plugins.resolved", coding_sessions=False):
            self.assertEqual(rows(), own_only)
            self.assertEqual(report()["sessions"], 0)


if __name__ == "__main__":
    unittest.main()
