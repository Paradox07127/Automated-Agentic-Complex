from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
from daemon.agentd_server import AgentdServer
from motion.performer import Performer
from piloting.pilot import Pilot
from support import fetch
from test_spatial import BODY


class ScriptedLinesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI)
            support.give_stores(self, self.server)
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.server.speech = support.FakeRelay()
        self.server.mouth = support.FakeMouth(["A model reply."])
        self.agent = self.server.character_agent = support.KernelLines(self.server)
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
        status, response = fetch(self.server, "POST", "/interaction/tap", {"character_id": self.server.character})
        self.assertEqual(status, 202, response)
        return self.delivered(response["line_id"])

    def test_offline_taps_speak_in_the_pinned_language_without_repeating(self):
        choices = {line["en"] for line in self.card["lines"]["tap"] if "en" in line}
        first, second = self.tap(), self.tap()
        self.assertEqual({first, second}, choices)
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], [first, second])
        self.assertEqual(self.server.mouth.calls, [])

    def test_a_motion_a_program_asks_for_unasked_is_an_outside_motion(self):
        support.enable_plugins(self, "external_access", "motion_generation")
        server, pilot = self.server, Pilot("bot")
        server.spatial.body_report(BODY)
        server.motion = motion = Performer(SimpleNamespace(backend="generated"), server.registry.publish_event,
                                           lambda: None, server.state_dir / "cache", offer=server.spatial.offer, service_url="unused")
        motion._hers = lambda _: [({"id": "wave"}, 2)]
        reply = "[emotion:happy][motion:wave|2]Hello.[sticker:smile]"
        with patch.object(motion, "start") as generate:
            with patch("api.integration._with_user", return_value=True):
                server.start_line("integration-1", "", written=reply, apart=pilot)
                self.assertEqual(self.delivered("integration-1"), "Hello.")
            self.assertEqual((server.speech.emotions, server._line.sticker), (["happy"], "smile"))
            self.assertFalse(server.spatial.active)
            server.start_line("integration-2", "", written=reply, apart=pilot)
            self.assertEqual(self.delivered("integration-2"), "Hello.")
            generate.assert_not_called()
            self.assertTrue(server.spatial.stop_outside())
