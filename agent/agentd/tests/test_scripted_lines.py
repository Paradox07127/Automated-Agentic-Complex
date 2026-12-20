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
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.server.speech = test_server.FakeRelay()
        self.server.mouth = test_server.FakeMouth(["A model reply."])
        self.agent = self.server.character_agent = test_server.KernelLines(self.server)
        self.agent.settings.snapshot = lambda: {"reply_language": "auto"}
        self.agent.reply_language.observe("auto", "I am speaking English.")
        self.offline = patch.object(self.agent, "public", return_value={"routes": {"chat": {"ready": False}}})
        self.offline.start()
        self.addCleanup(self.offline.stop)
        self.card = {"lines": {"tap": [{"en": "Hello.", "ja": "こんにちは。"}, {"en": "I'm here."}, {"ja": "はい。"}],
                               "head_pat": [{"en": "That feels nice."}], "gift": [{"en": "Thank you."}],
                               "greeting_back": [{"en": "Welcome back."}], "greeting_morning": [{"en": "Good morning."}]}}
        self.server.characters.load_card = lambda cid: self.card

    def delivered(self, line_id):
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        lines = [item["data"] for item in self.server.feed.since(0)
                 if item["event"] == "line" and item["data"]["line_id"] == line_id]
        self.assertTrue(lines and lines[-1]["final"] and not lines[-1]["cancelled"], lines)
        self.assertIsNone(lines[-1]["error"])
        return "".join(line["text_delta"] for line in lines)

    def tap(self, **body):
        status, response = self.request("POST", "/interaction/tap", body)
        self.assertEqual(status, 202, response)
        return self.delivered(response["line_id"])

    def test_offline_taps_speak_in_the_pinned_language_without_repeating(self):
        choices = {line["en"] for line in self.card["lines"]["tap"] if "en" in line}
        first, second = self.tap(), self.tap()
        self.assertEqual({first, second}, choices)
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], [first, second])
        self.assertEqual(self.server.mouth.calls, [])

    def test_a_ready_model_still_receives_the_tap_prompt(self):
        self.offline.stop()
        self.assertEqual(self.tap(), "A model reply.")
        self.assertEqual(len(self.server.mouth.calls), 1)

    def test_offline_gift_without_scripted_line_fails_instead_of_staying_queued(self):
        self.card = {}
        self.assertEqual(self.request("POST", "/interaction/gift", {})[0], 202)
        self.assertIsNone(self.server._gift_pending)
        self.assertFalse(any(i["event"] == "line" for i in self.server.feed.since(0)))
