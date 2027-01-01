from pathlib import Path
import sqlite3
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer
import support


class AgentSnapshotTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI, tick_interval=3600)
        support.give_stores(self, self.server)
        self.server.timed = None
        self.server.character_agent = support.KernelLines(self.server)
        self.addCleanup(self.server.server_close)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)

    def test_each_part_is_the_body_of_its_own_route_and_null_without_its_service(self):
        get = lambda path: support.request(self, "GET", path)  # noqa: E731
        status, snapshot = get("/agent/snapshot")
        self.assertEqual(status, 200)
        for part, path in (("approvals", "/approvals"), ("interactions", "/agent/interactions")):
            self.assertEqual(snapshot[part], get(path)[1])
        # No reminder store runs here.
        self.assertEqual({part for part, body in snapshot.items() if body is None},
                         {"timed"})

    def test_a_part_whose_store_cannot_be_used_leaves_the_others(self):
        with mock.patch.object(self.server.character_agent, 'open_questions', side_effect=sqlite3.OperationalError('database is locked')):
            status, snapshot = support.request(self, "GET", "/agent/snapshot")
        self.assertEqual((status, snapshot["interactions"], snapshot["approvals"]), (200, None, {"approvals": []}))
