"""agentd's own HTTP servers."""
import unittest
from unittest import mock

import support
from daemon.agentd_server import AgentdServer


class LocalServerTests(unittest.TestCase):
    def test_it_starts_without_asking_the_dns_for_its_own_name(self):
        with mock.patch("socket.getfqdn", side_effect=AssertionError("asked the DNS")):
            server = AgentdServer(("127.0.0.1", 0), "hook", support.UI)
        self.addCleanup(server.server_close)
        self.assertEqual(server.server_port, server.socket.getsockname()[1])


if __name__ == "__main__":
    unittest.main()
