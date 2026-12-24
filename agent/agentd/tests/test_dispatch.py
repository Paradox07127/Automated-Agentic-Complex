from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.dispatch import Dispatcher  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402


class FakeSessions:
    def __init__(self):
        self.created, self.modes = [], []
        self.done = threading.Event()

    def reply_language(self):
        return None

    def create(self, target, cwd, prompt, origin=None, mode="read_only"):
        self.created.append((target, cwd, prompt))
        self.modes.append(mode)
        self.done.set()

    def announce(self, announcement):
        pass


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
            self.dispatcher().propose("claude", "/repo", "x", "x")
            [card] = self.broker.pending()
            self.broker.decide(card["request_id"], card["generation"], "deny")
            self.dispatcher().propose("claude", "/repo", "y", "y")
            [card] = self.broker.pending()
            self.assertIsNone(card["seconds_left"])  # it waits for the user, however long
            self.broker.cancel_all()
        for waiter in waiters:
            waiter.join(2)
            self.assertFalse(waiter.is_alive())
        self.assertEqual(len(waiters), 2)
        self.assertEqual(self.sessions.created, [])

    def ledger(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = open_store(Path(folder.name) / "tasks.sqlite")
        self.addCleanup(db.close)
        return TaskLedger(db)

    def test_a_card_opened_just_as_tasks_are_switched_off_is_withdrawn(self):
        dispatcher = self.dispatcher()
        dispatcher.tasks = self.ledger()
        dispatcher.tasks.open = False
        with self.assertRaisesRegex(ValueError, "plugin_off"):
            dispatcher.propose("codex", "/repo", "x", "x")
        self.assertEqual((self.broker.pending(), dispatcher.tasks.db.execute('SELECT * FROM tasks').fetchall()), ([], []))

    def test_an_allow_that_names_no_mode_writes_nothing(self):
        allowed = []
        self.dispatcher().propose("codex", "/repo", "x", "x", allowed=allowed.append)
        [card] = self.broker.pending()
        self.broker.decide(card["request_id"], card["generation"], "allow")
        self.assertTrue(self.sessions.done.wait(2))
        self.assertEqual(allowed, [])
        self.assertEqual(self.sessions.modes, ["read_only"])

    def test_a_task_whose_session_cannot_start_failed(self):
        dispatcher = self.dispatcher()
        dispatcher.tasks = self.ledger()
        told, said = threading.Event(), []
        self.sessions.create = mock.Mock(side_effect=OSError("disk full"))
        self.sessions.announce = lambda announcement: (said.append(announcement["detail"]), told.set())
        task_id = dispatcher.propose("codex", "/repo", "x", "x", mode="workspace_write")
        self.assertEqual(self.broker.pending(), [])
        self.assertTrue(told.wait(2))
        task = dispatcher.tasks.get(task_id)
        self.assertEqual((task["state"], task["result"]), ("failed", {"reason": "not_started"}))
        self.assertTrue(said[0])


if __name__ == "__main__":
    unittest.main()
