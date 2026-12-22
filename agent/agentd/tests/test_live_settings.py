"""POST /settings/changed: what config.json says takes effect without a restart, a missing key as its table default."""
import datetime
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from brain.product_guide import apply_config_changes  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.proactive import Proactive  # noqa: E402
from character_agent.services.semantic import SemanticVision  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.main import build_capture  # noqa: E402
from infra import plugins  # noqa: E402
import support  # noqa: E402

# what an agentd started without a config.json runs with
DEFAULTS = {"mute": False, "proactive_speech": True, "interaction_preset": "balanced", "redact_sensitive": True,
            "share_page_text": False, "share_window_text": False, "share_typed_text": False,
            "share_agent_sessions": False, "share_screenshots": False, "share_background_screenshots": False, "voice_volume": 1, "ui_language": "zh-Hans"}
NOON = datetime.datetime(2026, 11, 23, 12, 0)
SWITCHES = {"share_page_text": "page_text", "share_window_text": "window_text", "share_typed_text": "typed_text",
            "share_agent_sessions": "agent_sessions", "share_screenshots": "screenshots",
            "share_background_screenshots": "background_screenshots"}
PLUGINS = {"share_page_text": "screen_awareness", "share_typed_text": "screen_awareness",
           "share_agent_sessions": "coding_sessions", "share_background_screenshots": "screen_awareness"}


class LiveSettingsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI,
                                                events_token="events-token", gate=Gate(enabled=True))
        server.server_port = 48810
        self.addCleanup(server.server_close)
        self.addCleanup(server._stopped.set)
        server.proactive = Proactive(None, server.gate, lambda *_: None, lambda: False,
                                     claim=lambda *_, **__: True, activity=lambda: None, sessions=support.NO_SESSIONS,
                                     log=support.NO_LOG)
        server.egress = EgressPolicy()
        server.character_agent = SimpleNamespace(semantic=object(), cancel=lambda reason: None, close=lambda: None)
        server.capture = build_capture(server.feed, None, self.tmp, False)
        self.plugins(True)

    def plugins(self, on):
        enabled = patch.dict(plugins.resolved, {"screen_awareness": on, "coding_sessions": on})
        enabled.start()
        self.addCleanup(enabled.stop)

    def notice(self, body):
        payload = json.dumps(body).encode()
        head = (f"POST /settings/changed HTTP/1.1\r\nHost: 127.0.0.1:48810\r\nAuthorization: Bearer {support.UI}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + payload), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def saved(self, text):
        path = self.tmp / "config.json"
        path.write_text(text, encoding="utf-8")
        self.server.privacy_config = str(path)

    def put(self, **changes):
        """The shell saves config.json with these changes, then sends its change notice."""
        settings = {**DEFAULTS, **changes}
        self.saved(json.dumps({k: v for k, v in settings.items() if k != "ui_language"}))
        self.assertEqual(self.notice({"ui_language": settings["ui_language"]}), (200, {"ok": True}))

    def state(self):
        s = self.server
        return {"interaction": (s.interaction, s.gate.interaction, s.gate.enabled, s.gate.bar("comment"),
                                s.spatial.director.interaction),
                "muted": s.muted, "voice_volume": s.voice_volume,
                "redact": s.egress.observed("a@b.example"), "consent": s.consent.snapshot()[0],
                "vision": s.capture.vision}

    def test_proactive_speech_off_and_on(self):
        gate = self.server.gate
        self.assertIsNone(gate.check("comment", NOON))
        self.put(proactive_speech=False)
        self.assertEqual((gate.enabled, gate.check("comment", NOON)), (False, "disabled"))
        self.put(proactive_speech=True, interaction_preset="quiet")  # the quiet preset holds proactive speech too
        self.assertEqual(gate.check("comment", NOON), "disabled")
        self.put(proactive_speech=True)
        self.assertEqual((gate.enabled, gate.check("comment", NOON)), (True, None))

    def test_redact(self):
        self.assertNotIn("a@b.example", self.server.egress.observed("mail a@b.example"))
        self.put(redact_sensitive=False)
        self.assertEqual(self.server.egress.observed("mail a@b.example"), "mail a@b.example")
        self.put(redact_sensitive=True)
        self.assertNotIn("a@b.example", self.server.egress.observed("mail a@b.example"))

    def test_each_sharing_switch_with_its_plugin(self):
        for key, kind in SWITCHES.items():
            with self.subTest(key):
                self.assertFalse(self.server.consent.snapshot()[0][kind])
                self.put(**{key: True})
                self.assertEqual({k for k, on in self.server.consent.snapshot()[0].items() if on}, {kind})
                self.put(**{key: False})
                self.assertFalse(any(self.server.consent.snapshot()[0].values()))
        self.put(share_screenshots=True)
        vision = self.server.capture.vision
        self.assertIsInstance(vision, SemanticVision)
        self.assertIs(vision.service, self.server.character_agent.semantic)
        self.put(share_screenshots=True)
        self.assertIs(self.server.capture.vision, vision)
        self.put()
        self.assertIsNone(self.server.capture.vision)

    def test_a_switch_whose_plugin_is_off_stays_off(self):
        self.plugins(False)
        self.put(**dict.fromkeys(PLUGINS, True))
        self.assertFalse(any(self.server.consent.snapshot()[0].values()))
        self.server.capture = None  # neither screen awareness nor screen reading: no capture
        self.put(share_window_text=True, share_screenshots=True)
        self.assertFalse(any(self.server.consent.snapshot()[0].values()))

    def test_a_change_notice_applies_what_config_json_now_says(self):
        followed = []
        self.server.character_agent.reply_language = SimpleNamespace(follow=followed.append)
        self.saved(json.dumps({"mute": True, "interaction_preset": "quiet", "voice_volume": 0.5, "proactive_speech": False}))
        self.assertEqual(self.notice({"ui_language": "en"}), (200, {"ok": True}))
        self.assertEqual(followed, ["en"])
        s = self.server
        self.assertEqual((s.muted, s.interaction.name, s.voice_volume, s.gate.enabled, s.ui_language),
                         (True, "quiet", 0.5, False, "en"))

    def test_muting_from_settings_or_the_guide_cuts_the_queued_speech(self):
        cancels = []
        self.server.speech = SimpleNamespace(cancel=lambda reason, immediate: cancels.append((reason, immediate)))
        self.put(mute=True)
        self.assertEqual((self.server.muted, cancels), (True, [("client_cancel", True)]))
        self.put(mute=True)  # a notice that leaves mute as it was cuts nothing
        self.put(mute=False)
        self.assertEqual((self.server.muted, cancels), (False, [("client_cancel", True)]))
        apply_config_changes(SimpleNamespace(server=self.server), {"mute": True})
        self.assertEqual((self.server.muted, cancels), (True, [("client_cancel", True)] * 2))

    def test_an_unreadable_config_or_a_wrong_body_changes_nothing(self):
        self.put(mute=True)
        before = self.state()
        self.saved("{not json")
        self.assertEqual(self.notice({"ui_language": "en"}), (409, {"error": "settings_unreadable"}))
        self.saved("{}")
        for body in ({}, {"ui_language": "fr"}, {"ui_language": "en", "mute": False}, []):
            with self.subTest(body=body):
                status, reply = self.notice(body)
                self.assertEqual((status, reply["error"]), (400, "invalid_payload"))
        self.assertEqual(self.state(), before)


if __name__ == "__main__":
    unittest.main()
