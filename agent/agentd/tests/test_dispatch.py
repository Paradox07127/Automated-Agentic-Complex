from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.dispatch import Dispatcher  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402


class FakeSessions:
    def __init__(self, fail=None):
        self.created, self.modes, self.announced = [], [], []
        self.fail = fail
        self.done = threading.Event()
        self.heard = threading.Event()
        self.language = None

    def reply_language(self):
        return self.language

    def create(self, target, cwd, prompt, origin=None, mode="read_only"):
        if self.fail is not None:
            raise self.fail
        self.created.append((target, cwd, prompt))
        self.modes.append(mode)
        self.done.set()

    def announce(self, announcement):
        self.announced.append(announcement)
        self.heard.set()


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.broker = ApprovalBroker(hook_timeout=5.5, margin=0.5)
        self.sessions = FakeSessions()

    def dispatcher(self):
        return Dispatcher(self.broker, self.sessions)

    def test_nothing_runs_without_a_click(self):
        waiters, spawn = [], threading.Thread

        def record(*args, **kwargs):
            waiters.append(spawn(*args, **kwargs))
            return waiters[-1]

        with mock.patch("sessions.dispatch.threading.Thread", record):
            self.dispatcher().propose("claude", "/repo", "x")
            [card] = self.broker.pending()
            self.broker.decide(card["request_id"], card["generation"], "deny")
            dispatcher = self.dispatcher()
            dispatcher.window = 0.1
            dispatcher.propose("claude", "/repo", "y")
        for waiter in waiters:
            waiter.join(2)
            self.assertFalse(waiter.is_alive())
        self.assertEqual(len(waiters), 2)
        self.assertEqual(self.sessions.created, [])

    def test_allow_starts_an_own_session(self):
        self.dispatcher().propose("codex", "/repo", "查一下测试怎么跑")
        [card] = self.broker.pending()
        self.broker.decide(card["request_id"], card["generation"], "allow")
        self.assertTrue(self.sessions.done.wait(2))
        self.assertEqual(self.sessions.created, [("codex", "/repo", "查一下测试怎么跑")])
        self.assertEqual(self.sessions.modes, ["read_only"])

    def test_a_task_that_cannot_be_stored_leaves_no_card(self):
        class Locked:
            def create(self, *args, **kwargs):
                raise sqlite3.OperationalError("database is locked")
        dispatcher = self.dispatcher()
        dispatcher.tasks = Locked()
        with self.assertRaises(sqlite3.OperationalError):
            dispatcher.propose("codex", "/repo", "x")
        self.assertEqual(self.broker.pending(), [])

    def test_a_dispatch_retired_by_shutdown_cancels_its_task(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = open_store(Path(folder.name) / "tasks.sqlite")
        self.addCleanup(db.close)
        dispatcher = self.dispatcher()
        dispatcher.tasks = TaskLedger(db)
        request = dispatcher.propose("codex", "/repo", "x")
        self.broker.cancel_all("shutdown")
        deadline = time.monotonic() + 2
        while dispatcher.tasks.get(request.request_id)["state"] == "proposed" and time.monotonic() < deadline:
            time.sleep(0.01)
        task = dispatcher.tasks.get(request.request_id)
        self.assertEqual((task["state"], task["result"]), ("cancelled", {"reason": "shutdown"}))

    def test_custom_verify_cmd_can_be_proposed_and_enforced_by_chosen_mode(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = open_store(Path(folder.name) / "tasks.sqlite")
        self.addCleanup(db.close)
        dispatcher = self.dispatcher()
        dispatcher.tasks = TaskLedger(db)
        with self.assertRaisesRegex(ValueError, "invalid_verify_cmd"):
            dispatcher.propose("codex", "/repo", "x", verify_cmd="rm -rf ~")
        req_ws = dispatcher.propose("codex", "/repo", "x", verify_cmd="pytest")
        self.assertEqual(req_ws.dispatch["verify_cmd"], "pytest")
        self.assertEqual(dispatcher.tasks.get(req_ws.request_id)["verify_cmd"], "pytest")
        self.broker.decide(req_ws.request_id, req_ws.generation, "allow", mode="workspace_write")
        self.assertTrue(self.sessions.done.wait(2))
        self.assertEqual(dispatcher.tasks.get(req_ws.request_id)["verify_cmd"], "pytest")
        self.sessions.done.clear()
        req_ro = dispatcher.propose("codex", "/repo", "y", verify_cmd="pytest")
        self.broker.decide(req_ro.request_id, req_ro.generation, "allow", mode="read_only")
        self.assertTrue(self.sessions.done.wait(2))
        task_ro = dispatcher.tasks.get(req_ro.request_id)
        self.assertIsNone(task_ro["verify_cmd"])
        self.assertEqual(task_ro["result"], {"reason": "verify_rejected"})


if __name__ == "__main__":
    unittest.main()
