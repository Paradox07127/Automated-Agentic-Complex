import unittest
from unittest.mock import patch

import support
import test_route_registry
import test_server
from daemon.agentd_server import AgentdServer


class ScriptedLinesTest(unittest.TestCase):
    request = test_route_registry.ProactiveRoutesTest.request

    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI)
            support.give_stores(self, self.server)
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.server.speech = test_server.FakeRelay()
        self.server.mouth = test_server.FakeMouth(["A model reply."])
        self.agent = self.server.character_agent = test_server.KernelLines(self.server)
        self.agent.settings.snapshot = lambda: {"reply_language": "auto"}
        self.agent.reply_language.observe("auto", "I am speaking English.")
        offline = patch.object(self.agent.engine, "public", return_value={"routes": {"chat": {"ready": False}}})
        offline.start()
        self.addCleanup(offline.stop)
        self.card = {"lines": {"tap": [{"en": "Hello.", "ja": "こんにちは。"}, {"en": "I'm here."}, {"ja": "はい。"}]}}
        self.server.characters.load_card = lambda cid: self.card

    def delivered(self, line_id):
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        lines = [item["data"] for item in self.server.feed.since(0)
                 if item["event"] == "line" and item["data"]["line_id"] == line_id]
        self.assertTrue(lines and lines[-1]["final"] and not lines[-1]["cancelled"], lines)
        self.assertIsNone(lines[-1]["error"])
        return "".join(line["text_delta"] for line in lines)

    def tap(self):
        status, response = self.request("POST", "/interaction/tap", {})
        self.assertEqual(status, 202, response)
        return self.delivered(response["line_id"])

    def test_offline_taps_speak_in_the_pinned_language_without_repeating(self):
        choices = {line["en"] for line in self.card["lines"]["tap"] if "en" in line}
        first, second = self.tap(), self.tap()
        self.assertEqual({first, second}, choices)
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], [first, second])
        self.assertEqual(self.server.mouth.calls, [])
