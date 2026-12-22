"""Her opening line once the first-run guide is done (POST /character/greeting)."""
import time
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

    def test_an_idle_mouth_speaks_the_cards_greeting_line(self):
        status, body = self.request("POST", "/character/greeting", {})
        self.assertEqual(status, 202, body)
        deadline = time.monotonic() + support.HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(0.005)
        [final] = [e["data"] for e in self.server.feed.since(0) if e["event"] == "line" and e["data"]["final"]]
        self.assertEqual((final["line_id"], final["error"]), (body["line_id"], None))
        self.assertIn(("speak", body["line_id"], "Good to see you today."), self.server.speech.calls)
        self.assertEqual(self.server.mouth.calls, [])

    def test_a_greeting_during_a_dance_switch_or_reset_or_without_a_model_is_refused(self):
        self.server.spatial.dancing = lambda: True
        self.assertEqual(self.request("POST", "/character/greeting", {}), (409, {"error": "busy"}))
        self.server.spatial.dancing = lambda: False
        self.server.resetting = True
        self.assertEqual(self.request("POST", "/character/greeting", {}), (503, {"error": "resetting"}))
        self.server.resetting = False
        self.server.switch = object()
        self.assertEqual(self.request("POST", "/character/greeting", {}), (409, {"error": "switching"}))
        self.server.switch = None
        self.card = {"lines": {}}
        self.server.mouth = None
        self.assertEqual(self.request("POST", "/character/greeting", {}), (503, {"error": "no_llm"}))
        self.assertEqual(self.server.speech.calls, [])


if __name__ == "__main__":
    unittest.main()
