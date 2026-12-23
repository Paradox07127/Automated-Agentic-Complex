"""POST /settings/changed: what config.json says takes effect without a restart, a missing key as its table default."""
import io
import itertools
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.proactive import Proactive  # noqa: E402
from character_agent.services.semantic import SemanticVision  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
from infra import plugins  # noqa: E402
import support  # noqa: E402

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
        server.character_agent = SimpleNamespace(semantic=object(), cancel=lambda reason: None, busy=lambda: False, close=lambda: None,
                                                 refresh_presentation=lambda: None)  # the ticker's
        server.capture = build_capture(server.feed, None, self.tmp, False, support.budget_store(self))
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
        """The shell saves config.json with these changes, the other keys left to their defaults, then sends its change
        notice."""
        self.saved(json.dumps(changes))
        self.assertEqual(self.notice({"ui_language": "zh-Hans"}), (200, {"ok": True}))

    def test_the_gate_refuses_by_what_the_user_does_now_and_a_held_line_wakes_when_it_ends_or_beats_stop(self):
        now, gate = self.server.user_now, self.server.gate
        gate.spawn = lambda fn: fn()
        start = time.time()
        at = itertools.count(start)
        coarse = lambda **beat: now.coarse({"ts": next(at), "idle_s": 0, **beat})  # noqa: E731
        typing = {"input": {"keys_10s": 20, "key_idle_s": 0}}
        for beat, reason in (({}, None), (typing, "typing"), ({}, None), ({"mic_active": True}, "meeting"), ({}, None),
                             ({"screen_captured": True}, "meeting"), ({}, None), ({"fullscreen": True}, "fullscreen"),
                             ({}, None), ({"user_speaking": True}, "user_speaking"), ({}, None)):
            with self.subTest(beat=beat):
                coarse(**beat)
                self.assertEqual(gate.check("comment"), reason)
        now.set_overrides(hidden=True)
        self.assertEqual(gate.check("comment"), "offstage")
        now.set_overrides(hidden=False)
        for end in (lambda: coarse(), lambda: now.tick(next(at) + 6)):
            with self.subTest(end=end):
                woken = []
                coarse(**typing)
                self.assertEqual(gate.admit("comment", "P2", subject="s", retry=lambda: woken.append(1)), (False, "typing"))
                end()
                self.assertEqual(woken, [1])

    def test_do_not_disturb_holds_her_lines_and_leaves_her_where_she_is(self):
        gate, now = self.server.gate, self.server.user_now
        self.server.set_quiet_until(self.server.clock() + 600)
        self.assertEqual((gate.check("comment"), gate.check("comment", level="P1"), gate.user_reason(body=True)),
                         ("dnd", "dnd", None))
        self.assertTrue(self.server.observation_paused())
        self.assertEqual(now.snapshot()["stage"], "normal")
        self.server.set_quiet_until(None)
        self.assertEqual((now.snapshot()["stage"], gate.check("comment")), ("normal", None))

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

    def test_the_dance_switch_and_no_other_plugin_takes_effect_live(self):
        with patch.dict(plugins.resolved, dance=True, voice=True), patch.dict(plugins.switches):
            self.put(plugins={"dance": False, "voice": False})
            self.assertEqual((plugins.on("dance"), plugins.on("voice")), (False, True))
            self.put(plugins={"dance": True})
            self.assertTrue(plugins.on("dance"))

    def test_an_unreadable_config_or_a_wrong_body_changes_nothing(self):
        self.put(mute=True)
        self.saved("{not json")
        self.assertEqual(self.notice({"ui_language": "en"}), (409, {"error": "settings_unreadable"}))
        self.saved("{}")
        for body in ({}, {"ui_language": "fr"}, {"ui_language": "en", "mute": False}, []):
            with self.subTest(body=body):
                status, reply = self.notice(body)
                self.assertEqual((status, reply["error"]), (400, "invalid_payload"))
        self.assertTrue(self.server.muted)


if __name__ == "__main__":
    unittest.main()
