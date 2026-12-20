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
from route_registry import REGISTRY, UI  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402

HOOK = "hook-token"
ROUTE_CLASSES = Path(__file__).resolve().parents[3] / "protocol" / "ui-bridge" / "routes.json"


def jpeg(width, height):
    """A JPEG start and frame header of width by height pixels: what image_size reads."""
    frame = b"\xff\xc0\x00\x11\x08" + height.to_bytes(2, "big") + width.to_bytes(2, "big") + b"\x03" + b"\x00" * 9
    return b"\xff\xd8" + frame + b"\xff\xd9"


def frame_body(seq, **changes):
    return {"capture_id": "inactive", "pid": 22, "seq": seq, "jpeg_base64": base64.b64encode(jpeg(640, 400)).decode(), "width": 640, "height": 400,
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
        before = set(threading.enumerate())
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
        self.assertFalse([t for t in set(threading.enumerate()) - before if t.name.startswith("live-")])
        self.assertFalse([d for e, d in [(i["event"], i["data"]) for i in self.server.feed.since(0)] if e == "live"])

    def test_only_the_host_starts_a_session(self):
        # A start passes the shell's first-start notice and permission checks; no page may send it itself.
        [route] = [r for r in REGISTRY if r.method == "POST" and r.path == "/live/start"]
        self.assertEqual((route.tokens, route.ui_class, route.surfaces), (UI, "host_only", ()))
        listed = [e for e in json.loads(ROUTE_CLASSES.read_text(encoding="utf-8")) if e["path"] == "/live/start"]
        self.assertEqual(listed, [{"method": "POST", "path": "/live/start", "class": "host_only", "surfaces": [], "plugin": "screen_live"}])

    def visual_request(self, sid, goal="帮我看这个页面"):
        status, _ = self.request("POST", "/live/input", dict(session_id=sid, phase="text", mode="auto", text=goal))
        self.assertEqual(status, 200)
        return self.server.live.state()["capture_id"]

    def test_a_cold_request_cannot_follow_a_replaced_window_or_a_cancelled_question(self):
        support.enable_plugins(self, "screen_live", "computer_use")
        self.server.avatar["visible"] = True
        self.provide("scripted")
        sid = self.request("POST", "/live/start")[1]["session_id"]

        def post(phase, **fields):
            return self.request("POST", "/live/input", dict(session_id=sid, mode="act", phase=phase, **fields))

        first = self.visual_request(sid, "点击审核")
        waiting = post("panel")[1]
        self.assertEqual((waiting["code"], waiting["monitor"]), ("readingView", True))
        self.assertEqual(post("nudge", token=waiting["token"])[0], 200)
        self.assertEqual(self.server.live.state()["capture_id"], first)
        self.assertEqual(post("interrupt", token=waiting["token"], input="hover")[0], 400)
        self.assertEqual(post("interrupt", token=waiting["token"], input="click")[0], 200)
        second = self.visual_request(sid)
        self.assertEqual(post("interrupt", token=waiting["token"])[0], 409)
        self.assertTrue(self.request("POST", "/live/invalidate", dict(session_id=sid, seq=1, capture_id=second))[1]["ok"])
        for i, capture in enumerate((first, second), 2):
            frame = frame_body(i, session_id=sid, capture_id=capture, window_id=99)
            self.assertEqual(self.request("POST", "/live/frame", frame)[1]["reason"], "stale_capture")
        self.assertNotIn("capture_id", self.server.live.state())
        self.assertEqual(self.opened[0].texts, [])
        blocked = dict(session_id=sid, seq=4, capture_id=self.visual_request(sid), error="blocked")
        self.assertTrue(self.request("POST", "/live/invalidate", blocked)[1]["ok"])
        self.assertNotIn("capture_id", self.server.live.state())
        self.assertNotIn("capture_error", self.server.live.state())
        self.assertEqual(self.request("POST", "/live/input", dict(session_id=sid, mode="auto", phase="text", text="二加二是多少"))[0], 200)
        progress = post("panel")[1]
        self.assertEqual(progress["code"], "responding")
        self.assertEqual(post("interrupt", token=progress["token"])[0], 200)
        self.assertEqual(post("interrupt", token=progress["token"])[0], 409)
        self.assertEqual(self.opened[0].texts, ["二加二是多少"])

    def test_only_a_submitted_collaboration_request_ends_hardware_idle_absence(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.provide("scripted")
        user = self.server.user_now
        user.coarse(dict(ts=self.server.clock(), idle_s=600))
        sid = self.request("POST", "/live/start")[1]["session_id"]
        def send(phase, **extra):
            return self.request("POST", "/live/input", dict(session_id=sid, mode="auto", phase=phase, **extra))[0]
        self.assertEqual(send("draft_begin", draft_id="voice", unbound=True), 200)
        self.assertEqual(send("draft_ready", draft_id="voice"), 200)
        presence = dict(session_id=sid, mode="ask", phase="presence")
        self.assertEqual(self.request("POST", "/live/input", presence), (200, {"ok": True}))
        for extra in ({"text": "帮我看看"}, {"token": "x"}, {"mode": "auto"}):
            self.assertEqual(self.request("POST", "/live/input", {**presence, **extra}), (400, {"error": "invalid_payload"}))
        self.assertEqual(user.snapshot()["presence"], "away")
        request = dict(draft_id="voice", text="帮我看看这个页面", request_id="one")
        self.assertEqual(send("text", **request), 200)
        self.assertEqual(user.snapshot()["presence"], "present")
        self.assertNotEqual(user.snapshot()["stage"], "offstage")
        self.assertIsNone(self.server.spatial.last_return)
        user.coarse(dict(ts=self.server.clock(), idle_s=601, edge="lock"))
        self.assertEqual(send("text", **request), 200)
        self.assertEqual(user.snapshot()["stage"], "offstage")
        self.assertEqual(sum(e["name"] == "user.return" for e in user.events()), 1)

    def test_live_frames_and_receipts_do_not_trigger_character_runtime_discovery(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.provide("scripted")
        sid = self.request("POST", "/live/start")[1]["session_id"]
        with patch.object(self.server, "runtime_notice") as notice:
            capture = self.visual_request(sid)
            self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=sid, capture_id=capture))[1]["taken"])
            self.request("POST", "/live/invalidate", dict(seq=2, session_id=sid, capture_id=capture))
            notice.poke.assert_not_called()

    def test_once_on_a_session_takes_frames_of_the_named_model_and_none_without_one(self):
        support.enable_plugins(self, "screen_live")
        self.server.avatar["visible"] = True
        self.provide("")
        self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "no_model"}))
        self.provide("scripted")
        status, state = self.request("POST", "/live/start")
        self.assertEqual((status, state["on"], state["wanted"]), (200, True, True))
        self.assertEqual(self.opened[0].config.frame_side, state["frame_side"])
        old = state["session_id"]
        self.assertNotIn("capture_id", state)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=old))[1]["reason"], "stale_capture")
        first = self.visual_request(old)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=old, capture_id=first)),
                         (200, {"taken": True, "reason": None}))
        self.assertEqual(self.opened[0].frames, [1])
        self.assertEqual(self.request("POST", "/live/frame", frame_body(2, session_id=old, capture_id=first, width=641))[0], 400)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=old, capture_id=first))[1]["reason"], "out_of_order")
        self.assertTrue(support.wait_for(lambda: self.opened[0].texts))
        second = self.visual_request(old)
        self.assertNotEqual(first, second)
        stale = dict(seq=3, session_id=old, capture_id=first)
        self.assertFalse(self.request("POST", "/live/invalidate", stale)[1]["ok"])
        self.assertEqual(self.request("POST", "/live/frame", frame_body(3, session_id=old, capture_id=first))[1]["reason"],
                         "stale_capture")
        self.assertFalse(self.server.live.state()["receiving"])
        self.assertTrue(self.request("POST", "/live/frame", frame_body(4, session_id=old, capture_id=second))[1]["taken"])
        self.assertTrue(self.request("POST", "/live/invalidate", dict(stale, seq=5, capture_id=second))[1]["ok"])
        self.request("POST", "/live/stop")
        new = self.request("POST", "/live/start")[1]["session_id"]
        self.assertNotEqual(new, old)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(4, session_id=old, capture_id=first))[0], 409)
        current = self.visual_request(new)
        self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=new, capture_id=current))[1]["taken"])
        self.assertFalse(self.request("POST", "/live/invalidate", stale)[1]["ok"])
        self.assertTrue(self.server.live.state()["receiving"])
        refused = {"seq": 2, "session_id": new, "capture_id": current, "error": "permission_denied"}
        self.assertTrue(self.request("POST", "/live/invalidate", refused)[1]["ok"])
        self.assertEqual(self.request("GET", "/live/state")[1]["ended"], "permission_denied")
        self.assertTrue(self.opened[-1].closed.is_set())
        self.assertEqual(self.request("POST", "/live/frame", frame_body(3, session_id=new))[0], 409)
        fresh = self.request("POST", "/live/start")[1]["session_id"]
        image = frame_body(1, session_id=fresh, capture_id=self.visual_request(fresh), capture_ms=3.2)
        self.assertTrue(self.request("POST", "/live/frame", image)[1]["taken"])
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
            frame = frame_body(2, session_id=token, capture_id=self.visual_request(token, "左边是什么"), focus=None, left=None, pid=0, window_id=0,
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
            self.assertTrue(support.wait_for(lambda: self.opened[0].texts))
            self.assertEqual(self.opened[0].texts, ["左边是什么"])
            self.assertEqual(self.request("POST", "/live/input", dict(phase="end", session_id=token, mode="ask"))[0], 200)
            self.assertFalse(self.server.live.state()["on"])

    def test_the_display_under_the_pointer_is_a_scope_of_its_own_and_unknown_scopes_are_refused(self):
        from infra import plugins
        with patch.dict(plugins.resolved, screen_live=True, screen_reading=False, screen_awareness=False):
            self.provide("scripted")
            self.server.avatar["visible"] = True
            self.assertEqual(self.request("POST", "/live/start", {"scope": "monitor", "fps": 30, "video": False})[0], 400)
            self.assertFalse(self.server.live.state()["on"])
            status, state = self.request("POST", "/live/start", {"scope": "display", "fps": 30, "video": False})
            self.assertEqual((status, state["scope"], state["frame_side"]), (200, "display", 2560))
            token = state["session_id"]
            screen = dict(x=0, y=0, width=1920, height=1080)
            frame = frame_body(1, session_id=token, capture_id=self.visual_request(token, "这里写了什么"), focus=None, left=None,
                               pid=0, window_id=0, window=screen, views=[dict(x=0, y=0, width=640, height=360)], screens=[screen],
                               jpeg_base64=base64.b64encode(jpeg(640, 360)).decode(), height=360)
            self.assertEqual(self.request("POST", "/live/frame", frame_body(1, session_id=token, capture_id=frame["capture_id"])),
                             (409, {"error": "scope_changed"}))
            self.assertTrue(self.request("POST", "/live/frame", frame)[1]["taken"])
            self.assertEqual(self.server.live.state()["scope"], "display")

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
        target = dict(pid=22, window_id=7, bounds=frame_body(1)["window"])
        self.assertNotIn("capture_id", state)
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
            self.assertEqual(self.server.live.state()["phase"], "waiting")
            self.assertFalse(session.texts)
            self.assertEqual(post("draft_discard", "other"), 409)
            self.assertEqual(post("text", **line), 200)
            self.assertEqual(post("text", **line), 200)
            capture = self.server.live.state()["capture_id"]
            self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=sid, capture_id=capture))[1]["taken"])
            self.assertTrue(support.wait_for(lambda: session.texts))
            self.assertEqual(post("draft_begin", "two", target=target), 200)
            self.assertNotIn("capture_id", self.server.live.state())
            self.assertEqual(post("draft_ready", "two"), 200)
            self.assertEqual(post("text", "two", text="打开计算器", request_id="late", target=dict(target, window_id=10)), 409)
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
