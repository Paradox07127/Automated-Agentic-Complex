from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer
from infra import plugins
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
        self.server.tasks = TaskLedger(self.db, lock=threading.RLock(), clock=lambda: 100)

    def test_each_part_is_the_body_of_its_own_route_and_null_while_its_plug_in_is_off(self):
        get = lambda path: support.request(self, "GET", path)  # noqa: E731
        self.server.tasks.create("d" * 32, "claude", self.tmp.name, "a task", "read_only")
        status, snapshot = get("/agent/snapshot")
        self.assertEqual((status, snapshot["tasks"], snapshot["approvals"]), (200, get("/tasks")[1], get("/approvals")[1]))
        self.assertEqual(len(snapshot["tasks"]["tasks"]), 1)
        # No controller and no reminder store run here.
        self.assertEqual({part for part, body in snapshot.items() if body is None},
                         {"interactions", "personal_tasks", "deliveries", "commitments"})
        with patch.dict(plugins.resolved, {"personal_agent": False}):
            self.assertIsNone(get("/agent/snapshot")[1]["tasks"])


if __name__ == "__main__":
    unittest.main()
