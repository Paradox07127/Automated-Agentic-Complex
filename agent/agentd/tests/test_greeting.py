"""Her opening line once the first-run guide is done (POST /character/greeting)."""
import unittest
from unittest.mock import Mock, patch

import support
import test_route_registry
import test_server
from daemon.agentd_server import AgentdServer


class GreetingTest(unittest.TestCase):
    request = test_route_registry.ProactiveRoutesTest.request

    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI)
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.server.speech = test_server.FakeRelay()
        self.server.mouth = test_server.FakeMouth(["A model reply."])
        self.server.desk = Mock()
        self.agent = self.server.character_agent = test_server.KernelLines(self.server)
        self.agent.settings.snapshot = lambda: {"reply_language": "auto"}
        self.agent.reply_language.observe("auto", "I am speaking English.")
        self.card = {"lines": {"greeting_morning": [{"en": "Good to see you today."}]}}
        self.server.characters.load_card = lambda cid: self.card

    def test_a_greeting_during_a_dance_answers_busy(self):
        self.server.spatial.dancing = lambda: True
        self.assertEqual(self.request("POST", "/character/greeting", {}), (409, {"error": "busy"}))
        self.assertEqual(self.server.mouth.calls, [])


if __name__ == "__main__":
    unittest.main()
