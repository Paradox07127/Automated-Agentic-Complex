"""agentd's own HTTP servers."""
import unittest
from unittest import mock

import support  # noqa: F401
from daemon.agentd_server import AgentdServer
from infra.local_server import LocalServer


class LocalServerTests(unittest.TestCase):
    def test_it_starts_without_asking_the_dns_for_its_own_name(self):
        self.assertTrue(issubclass(AgentdServer, LocalServer))
        with mock.patch("socket.getfqdn", side_effect=AssertionError("asked the DNS")):
            server = LocalServer(("127.0.0.1", 0), None)
        self.addCleanup(server.server_close)
        self.assertEqual(server.server_port, server.socket.getsockname()[1])


if __name__ == "__main__":
    unittest.main()
