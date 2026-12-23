from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.history import History
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from sessions.tasks import TaskLedger
import support


class AgentSnapshotTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI, tick_interval=3600)
        self.addCleanup(self.server.server_close)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        lock = threading.RLock()
        self.server.history = History(self.db, lock=lock, clock=lambda: 100, character_id="birch")
        self.server.tasks = TaskLedger(self.db, lock=lock, clock=lambda: 100)

    def test_change_during_snapshot_arrives_after_its_watermark(self):
        feed = self.server.feed
        before = feed.publish("test", {"value": "before"})
        conversations = self.server.history.conversations
        read = conversations.list
        def change(character):
            task = self.server.tasks.create("d" * 32, "claude", self.tmp.name, "during snapshot", "read_only")
            feed.publish("task", {"task": task})
            return read(character)
        with patch.object(conversations, "list", side_effect=change):
            status, snapshot = support.request(self, "GET", "/agent/snapshot")
        self.assertEqual(status, 200, snapshot)
        self.assertEqual(snapshot["seq"], before["seq"])
        task = next(t for t in snapshot["tasks"]["tasks"] if t["task_id"] == "d" * 32)
        self.assertEqual([(item["event"], item["data"]["task"]) for item in feed.since(snapshot["seq"])], [("task", task)])


if __name__ == "__main__":
    unittest.main()
