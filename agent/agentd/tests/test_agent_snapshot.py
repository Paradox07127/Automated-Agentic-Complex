from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer
import support
import test_server


class AgentSnapshotTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI, tick_interval=3600)
        support.give_stores(self, self.server)
        self.server.timed = None
        self.server.character_agent = test_server.KernelLines(self.server)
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


if __name__ == "__main__":
    unittest.main()
