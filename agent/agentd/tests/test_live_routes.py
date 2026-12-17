"""The /live routes (live/routes.py) on a running agentd: refused while the screen_live plug-in is off, with no session
opened; once on, a session on the live_provider setting's model, or plainly none without one."""
import base64
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402

from daemon.agentd_server import AgentdServer  # noqa: E402
from live import provider  # noqa: E402
from live.credential import LiveCredential  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from models.model_backends import ModelSettings  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402

HOOK = "hook-token"


def jpeg(width, height):
    """A JPEG start and frame header of width by height pixels: what image_size reads."""
    frame = b"\xff\xc0\x00\x11\x08" + height.to_bytes(2, "big") + width.to_bytes(2, "big") + b"\x03" + b"\x00" * 9
    return b"\xff\xd8" + frame + b"\xff\xd9"


def frame_body(seq, **changes):
    return {"pid": 22, "seq": seq, "jpeg_base64": base64.b64encode(jpeg(640, 400)).decode(), "width": 640, "height": 400,
            "window_id": 7, "window": {"x": 0, "y": 25, "width": 1280, "height": 800}, "captured_at": 1765800000.5,
            "change_ratio": 0.4, **changes}


class LiveRoutesTest(unittest.TestCase):
    def request(self, method, path, body=None):
        if path == "/live/start" and body is None:
            body = {"scope": "window", "fps": 30, "video": False}
        return support.request(self, method, path, body)

    def setUp(self):
        self.opened = []
        registered = patch.dict(provider.PROVIDERS, {"scripted": self.open})
        registered.start()
        self.addCleanup(registered.stop)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, support.UI)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.live.stop)
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.config = Path(tmp.name) / "config.json"
        self.secrets = MemorySecrets()
        self.server.live_key = LiveCredential(self.config.parent, self.secrets)

    def open(self, config):
        session = ScriptedSession(config)
        self.opened.append(session)
        return session

    def provide(self, name):
        self.config.write_text(json.dumps({"live_provider": name}), encoding="utf-8")
        self.server.privacy_config = str(self.config)

    def test_every_route_is_refused_and_nothing_runs_while_the_plug_in_is_off(self):
        self.provide("scripted")
        off = (409, {"error": "plugin_off", "plugin": "screen_live"})
        self.assertEqual(self.request("GET", "/live/key"), off)
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "fixture-only"}), off)
        self.assertEqual(self.request("POST", "/live/test"), off)
        self.assertFalse(self.server.live_key.read())
        self.assertEqual(self.request("POST", "/live/start"), off)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1)), off)
        self.assertEqual(self.request("GET", "/live/state"), off)
        self.assertEqual(self.request("POST", "/live/stop"), off)
        self.assertEqual(self.opened, [])
        self.assertFalse([t for t in threading.enumerate() if t.name.startswith("live-")])
        self.assertFalse([d for e, d in [(i["event"], i["data"]) for i in self.server.feed.since(0)] if e == "live"])

    def test_once_on_a_session_takes_frames_of_the_named_model_and_none_without_one(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.provide("")
        self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "no_model"}))
        self.provide("scripted")
        status, state = self.request("POST", "/live/start")
        self.assertEqual((status, state["on"], state["wanted"]), (200, True, True))
        self.assertEqual(self.opened[0].config.frame_side, state["frame_side"])
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=state["session_id"])), (200, {"taken": True, "reason": None}))
        self.assertEqual(self.opened[0].frames, [1])
        self.assertEqual(self.request("POST", "/live/frame", frame_body(2, session_id=state["session_id"], width=641))[0], 400)
        old = state["session_id"]
        self.assertTrue(self.request("POST", "/live/invalidate", {"seq": 3, "session_id": old})[1]["ok"])
        self.assertEqual(self.request("POST", "/live/frame", frame_body(2, session_id=old))[1]["reason"], "out_of_order")
        self.assertFalse(self.server.live.state()["receiving"])
        self.request("POST", "/live/stop")
        new = self.request("POST", "/live/start")[1]["session_id"]
        self.assertNotEqual(new, old)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(4, session_id=old))[0], 409)
        self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=new))[1]["taken"])
        self.assertFalse(self.request("POST", "/live/invalidate", {"seq": 5, "session_id": old})[1]["ok"])
        self.assertTrue(self.server.live.state()["receiving"])
        refused = {"seq": 2, "session_id": new, "error": "permission_denied"}
        self.assertTrue(self.request("POST", "/live/invalidate", refused)[1]["ok"])
        self.assertEqual(self.request("GET", "/live/state")[1]["ended"], "permission_denied")
        self.assertTrue(self.opened[-1].closed.is_set())
        self.assertEqual(self.request("POST", "/live/frame", frame_body(3, session_id=new))[0], 409)
        fresh = self.request("POST", "/live/start")[1]["session_id"]
        self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=fresh, capture_ms=3.2))[1]["taken"])
        self.assertNotIn("capture_error", self.server.live.state())
        self.assertEqual(self.request("POST", "/live/stop"), (200, {"stopped": True}))
        self.assertEqual(self.request("GET", "/live/state")[1]["ended"], "stopped")

    def test_frame_tiles_are_binary_exact_and_relative_to_an_earlier_sequence(self):
        import base64
        from live.geometry import tile_count
        from live.routes import _frame
        body = frame_body(3, session_id="source")
        count = tile_count(body["width"], body["height"])
        valid = {"base_seq": 2, "changed": base64.b64encode(bytes(count)).decode()}
        self.assertEqual(_frame(dict(body, regions=valid))["regions"], (2, bytes(count)))
        for invalid in (dict(valid, base_seq=3), dict(valid, base_seq=True),
                        dict(valid, changed=base64.b64encode(bytes([2]) * count).decode()),
                        dict(valid, changed="!"), dict(valid, changed="AA==")):
            self.assertIsNone(_frame(dict(body, regions=invalid)))
        self.assertIsNone(_frame(dict(body, regions=valid, gap=True)))

    def test_live_key_is_independent_persistent_and_never_returned(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.server.models = ModelSettings(self.config.parent, self.secrets)
        self.provide(provider.REALTIME)
        self.assertEqual(self.request("POST", "/model/settings", {"provider": "openai", "api_key": "chat-only"})[0], 200)
        before = self.server.models.snapshot()
        self.assertEqual(self.request("GET", "/live/key"), (200, {"has_key": False}))
        self.assertEqual(self.request("POST", "/live/test"), (409, {"error": "missing_api_key"}))
        self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "missing_api_key"}))
        self.assertEqual(self.request("POST", "/live/key", {"api_key": " live-only "}), (200, {"has_key": True}))
        self.assertEqual(self.server.models.snapshot(), before)
        self.server.live_key = LiveCredential(self.config.parent, self.secrets)
        self.assertEqual(self.request("GET", "/live/key"), (200, {"has_key": True}))
        for path in self.config.parent.iterdir():
            if path.is_file():
                self.assertNotIn(b"live-only", path.read_bytes())
        self.assertFalse(self.opened)
        with patch.dict(provider.PROVIDERS, {provider.REALTIME: self.open}):
            self.assertEqual(self.request("POST", "/live/start")[0], 200)
            self.assertEqual(self.opened[0].config.api_key, "live-only")
            self.assertNotIn("live-only", repr(self.opened[0].config))
            self.assertEqual(self.request("POST", "/model/settings", {"provider": "openai", "clear_key": True})[0], 200)
            self.assertFalse(self.opened[0].closed.is_set())
            self.assertEqual(self.request("POST", "/live/key", {"api_key": "new-live-key"}), (200, {"has_key": True}))
            self.assertTrue(self.opened[0].closed.is_set())
            self.assertEqual(self.request("POST", "/live/start")[0], 200)
            self.assertEqual(self.opened[-1].config.api_key, "new-live-key")
            self.assertEqual(self.request("POST", "/live/key", {"clear_key": True}), (200, {"has_key": False}))
            self.assertTrue(self.opened[-1].closed.is_set())
            self.assertEqual(self.request("GET", "/live/key"), (200, {"has_key": False}))
            self.assertFalse(self.secrets._values)

    def test_check_connects_without_character_context_capture_or_prompts(self):
        support.enable_plugins(self, "screen_live")
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "probe-key"})[0], 200)
        with patch.dict(provider.PROVIDERS, {provider.REALTIME: self.open}):
            self.assertEqual(self.request("POST", "/live/test"), (200, {"ok": True}))
        check, = self.opened
        self.assertEqual(check.config.api_key, "probe-key")
        self.assertEqual(check.config.system_prompt, "")
        self.assertTrue(check.closed.is_set())
        self.assertFalse(check.frames or check.texts or self.server.live.state()["on"])
        self.assertFalse(any(e["event"] == "live" for e in self.server.feed.since(0)))

    def test_model_choice_matches_connection_check_and_share_without_defaulting_an_invalid_choice(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "fixture-only"})[0], 200)
        with patch.dict(provider.PROVIDERS, {provider.MINI: self.open, provider.REALTIME: self.fail}):
            self.provide("unavailable")
            self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "no_model"}))
            self.provide(provider.MINI)
            self.assertEqual(self.request("POST", "/live/test")[0], 200)
            self.assertEqual(self.request("POST", "/live/start")[0], 200)
            self.assertEqual([sess.config.api_key for sess in self.opened], ["fixture-only", "fixture-only"])

    def test_invalid_edits_and_failed_storage_preserve_existing_key_and_session(self):
        support.enable_plugins(self, "screen_live")
        self.provide("scripted")
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "valid-fixture"})[0], 200)
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        for body in ({}, {"clear_key": 1}, {"api_key": " "}, {"api_key": "first\nnext-key"},
                     {"api_key": "other-key", "base_url": "https://example.org"},
                     {"api_key": "other-key", "clear_key": True}):
            self.assertEqual(self.request("POST", "/live/key", body)[0], 400)
        with patch("live.credential.write_secret", side_effect=OSError("never return this")):
            self.assertEqual(self.request("POST", "/live/key", {"api_key": "replacement"}),
                             (503, {"error": "secret_store_unavailable"}))
        self.assertEqual(self.server.live_key.read(), "valid-fixture")
        self.assertTrue(self.server.live.state()["on"])
        self.assertEqual(self.request("POST", "/live/test")[0], 409)

    def test_desktop_only_needs_the_collaboration_plugin_and_own_session_input(self):
        from infra import plugins
        with patch.dict(plugins.resolved, screen_live=True, screen_reading=False, screen_awareness=False):
            self.provide("scripted")
            self.server.avatar["visible"] = True
            self.assertEqual(self.request("POST", "/live/start", {"scope": "desktop", "fps": 90, "video": True})[0], 400)
            status, state = self.request("POST", "/live/start", {"scope": "desktop", "fps": 60, "video": True})
            self.assertTrue(state["video"])
            self.assertEqual((status, state["scope"], state["fps"], state["frame_side"]), (200, "desktop", 60, 2560))
            token = state["session_id"]
            self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=token))[0], 409)
            frame = frame_body(2, session_id=token, focus=None, left=None, pid=0, window_id=0,
                               window=dict(x=-1280, y=0, width=3200, height=1080),
                               views=[dict(x=0, y=0, width=512, height=320), dict(x=512, y=125, width=128, height=72)],
                               screens=[dict(x=-1280, y=100, width=1280, height=800),
                                        dict(x=0, y=0, width=1920, height=1080)])
            for invalid in ([], [frame["views"][0]] * 2, [*frame["views"][:1], dict(x=601, y=0, width=100, height=50)]):
                self.assertEqual(self.request("POST", "/live/frame", dict(frame, views=invalid))[0], 400)
            self.assertTrue(self.request("POST", "/live/frame", frame)[1]["taken"])
            query = dict(phase="text", text="左边是什么", session_id=token, mode="ask")
            self.assertEqual(self.request("POST", "/live/input", dict(query, session_id="old"))[0], 409)
            self.assertEqual(self.request("POST", "/live/input", dict(query, mode="act"))[0], 409)
            self.assertEqual(self.request("POST", "/live/input", query)[0], 200)
            self.assertEqual(self.opened[0].texts, ["左边是什么"])
            self.assertEqual(self.request("POST", "/live/input", dict(phase="end", session_id=token, mode="ask"))[0], 200)
            self.assertFalse(self.server.live.state()["on"])

    def test_local_dictation_sends_only_the_edited_draft_once_and_rejects_a_replaced_window(self):
        support.enable_plugins(self, "screen_live")
        self.provide("scripted")
        self.server.avatar["visible"] = True
        status, state = self.request("POST", "/live/start")
        self.assertEqual(status, 200)
        sid = state["session_id"]
        session = self.opened[0]
        def post(phase, draft="one", **kw):
            return self.request("POST", "/live/input", dict(session_id=sid, phase=phase,
                                                           mode="auto", draft_id=draft, **kw))[0]
        self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=sid))[1]["taken"])
        with patch.object(session, "audio") as audio:
            self.assertEqual(post("draft_begin", pcm="AAAA"), 400)
            self.assertEqual(post("draft_begin", unbound="true"), 400)
            self.assertEqual(post("draft_begin", unbound=True), 200)
            self.assertEqual(post("draft_ready", unbound=True), 400)
            self.assertEqual(post("draft_discard"), 200)
            self.assertEqual(post("draft_begin"), 200)
            self.assertEqual(self.server.live.state()["phase"], "listening")
            line = dict(text="这张图的单位是什么？", request_id="reviewed")
            self.assertEqual(post("text", **line), 409)
            self.assertEqual(post("draft_ready"), 200)
            self.assertEqual(self.server.live.state()["phase"], "sharing")
            self.assertFalse(session.texts)
            self.assertEqual(post("draft_discard", "other"), 409)
            self.assertEqual(post("text", **line), 200)
            self.assertEqual(post("text", **line), 200)
            self.assertEqual(post("draft_begin", "two"), 200)
            self.assertEqual(post("draft_ready", "two"), 200)
            self.assertTrue(self.request("POST", "/live/frame", frame_body(2, session_id=sid, window_id=10))[1]["taken"])
            self.assertEqual(post("text", "two", text="打开计算器", request_id="late"), 409)
            self.assertEqual(session.texts, [line["text"]])
            audio.assert_not_called()

    def test_hiding_stops_the_stream_and_refuses_reopening_while_hidden(self):
        support.enable_plugins(self, "screen_live")
        self.provide("scripted")
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        self.server.set_avatar(False, "user")
        self.assertTrue(self.opened[0].closed.is_set())
        self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "paused"}))
        self.assertEqual(len(self.opened), 1)

    def test_agentd_shutting_down_ends_the_session_on(self):
        support.enable_plugins(self, "screen_live")
        self.provide("scripted")
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        self.server.shutdown_cleanly()
        self.assertTrue(self.opened[0].closed.is_set())
        self.assertEqual(self.server.live.state()["ended"], "stopped")


if __name__ == "__main__":
    unittest.main()
