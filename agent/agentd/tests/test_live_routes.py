"""The /live routes (live/routes.py) on a running agentd: refused while the screen_live plug-in is off, with no session
opened; once on, a session on the live_provider setting's model, or plainly none without one."""
import base64
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import plugins  # noqa: E402
from live import provider  # noqa: E402
from live.credential import LiveCredential  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from models.model_backends import ModelSettings  # noqa: E402
from test_live_session import ACT, ASK, FakeRouter, ScriptedSession  # noqa: E402

HOOK = "hook-token"
WINDOW = {"x": 0, "y": 25, "width": 1280, "height": 800}


def jpeg(width, height):
    """A JPEG start and frame header of width by height pixels: what image_size reads."""
    frame = b"\xff\xc0\x00\x11\x08" + height.to_bytes(2, "big") + width.to_bytes(2, "big") + b"\x03" + b"\x00" * 9
    return b"\xff\xd8" + frame + b"\xff\xd9"


def frame_body(seq, **changes):
    return {"capture_id": "inactive", "pid": 22, "seq": seq, "jpeg_base64": base64.b64encode(jpeg(640, 400)).decode(), "width": 640, "height": 400,
            "window_id": 7, "screens": [WINDOW], "views": [{"x": 0, "y": 0, "width": 640, "height": 400}], "focus": WINDOW, "captured_at": 1765800000.5,
            **changes}


class LiveRoutesTest(unittest.TestCase):
    def request(self, method, path, body=None):
        if path == "/live/start" and body is None:
            body = {"scope": "display"}
        return support.request(self, method, path, body)

    def setUp(self):
        self.opened = []
        registered = patch.dict(provider.PROVIDERS, {provider.LUNA: self.open})
        registered.start()
        self.addCleanup(registered.stop)
        support.enable_plugins(self, "screen_live")
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, support.UI)
        support.give_stores(self, self.server, tmp.name)
        self.server.character_agent = support.KernelLines(self.server)
        self.server.live._router = lambda key: FakeRouter()
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.live.stop)
        self.config = Path(tmp.name) / "config.json"
        self.secrets = MemorySecrets()
        self.server.live_key = LiveCredential(self.config.parent, self.secrets)

    def open(self, config):
        session = ScriptedSession(config)
        self.opened.append(session)
        return session

    def provide(self, name):
        self.config.write_text(json.dumps({"live_provider": name if "/" in name else "key/" + name}), encoding="utf-8")
        self.server.privacy_config = str(self.config)
        if name == provider.LUNA:
            self.server.live_key.shared = lambda: "fixture-shared"

    def test_every_route_is_refused_and_nothing_runs_while_the_plug_in_is_off(self):
        off_now = patch.dict(plugins.resolved, screen_live=False)
        off_now.start()
        self.addCleanup(off_now.stop)
        before = set(threading.enumerate())
        self.provide(provider.LUNA)
        off = (409, {"error": "plugin_off", "plugin": "screen_live"})
        self.assertEqual(self.request("GET", "/live/key"), off)
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "fixture-only"}), off)
        self.assertEqual(self.request("POST", "/live/test"), off)
        self.assertFalse(self.server.live_key.own())
        self.assertEqual(self.request("POST", "/live/start"), off)
        self.assertEqual(self.request("POST", "/live/frame", frame_body(1)), off)
        self.assertEqual(self.request("GET", "/live/state"), off)
        self.assertEqual(self.request("POST", "/live/stop"), off)
        self.assertEqual(self.opened, [])
        self.assertFalse([t for t in set(threading.enumerate()) - before if t.name.startswith("live-")])
        self.assertFalse([d for e, d in [(i["event"], i["data"]) for i in self.server.feed.since(0)] if e == "live"])

    def test_switching_the_plug_in_off_ends_the_session(self):
        self.provide(provider.LUNA)
        self.server.set_avatar(True, "user")
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        self.server.on_switch["screen_live"](False)
        self.assertFalse(self.server.live.active())

    def visual_request(self, sid, goal="帮我看这个页面"):
        status, _ = self.request("POST", "/live/input", dict(session_id=sid, phase="text", mode="auto", text=goal))
        self.assertEqual(status, 200)
        return self.server.live.state()["capture_id"]

    def test_a_session_starts_and_goes_on_under_do_not_disturb_and_ends_when_she_is_hidden(self):
        self.provide(provider.LUNA)
        self.server.set_avatar(True, "user")
        self.server.set_quiet_until(self.server.clock() + 600)
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        self.server.set_quiet_until(None)
        self.server.set_quiet_until(self.server.clock() + 600)
        state = self.request("GET", "/live/state")[1]
        self.assertEqual((state["on"], state["wanted"]), (True, True))
        frame = frame_body(1, session_id=state["session_id"], capture_id=state["capture_id"])
        self.assertTrue(self.request("POST", "/live/frame", frame)[1]["taken"])
        self.server.set_avatar(False, "user")
        self.assertFalse(self.server.live.state()["on"])

    def test_a_cold_request_cannot_follow_a_replaced_window_or_a_cancelled_question(self):
        support.enable_plugins(self, "computer_use")
        self.server.avatar["visible"] = True
        self.provide(provider.LUNA)
        self.server.live._router = lambda key: FakeRouter(ACT, ASK)
        sid = self.request("POST", "/live/start")[1]["session_id"]

        def post(phase, **fields):
            return self.request("POST", "/live/input", dict(session_id=sid, mode="act", phase=phase, **fields))

        first = self.visual_request(sid, "点击审核")
        self.assertTrue(support.wait_for(lambda: post("panel")[1].get("monitor")))
        waiting = post("panel")[1]
        self.assertEqual(waiting["code"], "readingView")
        self.assertEqual(self.server.live.state()["capture_id"], first)
        self.assertEqual(post("aside", token="character:" + self.server.live._live.waiting.run_id)[0], 200)
        self.assertEqual(self.visual_request(sid), first)
        self.assertEqual(post("interrupt", token=waiting["token"])[0], 409)
        self.assertTrue(support.wait_for(lambda: self.server.live.state()["phase"] == "readingView"))
        self.assertTrue(self.request("POST", "/live/invalidate", dict(session_id=sid, seq=1, capture_id=first))[1]["ok"])
        frame = frame_body(2, session_id=sid, capture_id="another", window_id=99)
        self.assertEqual(self.request("POST", "/live/frame", frame)[1]["reason"], "stale_capture")
        self.assertTrue(self.request("POST", "/live/frame", {**frame, "seq": 3, "capture_id": first})[1]["taken"])
        support.settle(self, "live-view", "live-route")
        self.assertFalse(self.opened[0].texts)

    def test_a_session_uses_the_ai_engines_openai_key_until_it_has_its_own(self):
        self.server.avatar["visible"] = True
        models = self.server.models = ModelSettings(self.config.parent, self.secrets)
        self.server.live_key = LiveCredential(self.config.parent, self.secrets, models.openai_key)
        self.provide(provider.TERRA)
        none, shared = {"has_key": False, "shared": False, "payer": None, "model": None}, {"has_key": False, "shared": True, "payer": "key", "model": provider.TERRA}
        self.assertEqual(self.request("GET", "/live/key"), (200, none))
        self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "missing_api_key"}))

        def openai(**fields):
            self.assertEqual(self.request("POST", "/model/settings", {"provider": "openai", **fields})[0], 200)

        def own(body, answer):
            self.assertEqual(self.request("POST", "/live/key", body), (200, answer))

        def started():
            self.assertEqual(self.request("POST", "/live/start")[0], 200)
            return self.opened[-1]

        # A key for a relay is not OpenAI's.
        openai(api_key="relay-key", base_url="https://relay.example.com/v1")
        self.assertEqual(self.request("GET", "/live/key"), (200, none))
        openai(api_key="chat-key", base_url="https://api.openai.com/v1")
        self.assertEqual(self.request("GET", "/live/key"), (200, shared))
        with patch.dict(provider.PROVIDERS, {provider.TERRA: self.open}):
            session = started()
            self.assertEqual(session.config.api_key, "chat-key")
            openai(model="gpt-5")
            self.assertFalse(session.closed.is_set(), "the key is the same")
            openai(api_key="chat-key-2")
            self.assertTrue(session.closed.is_set())
            before = models.snapshot()
            own({"api_key": " own-42 "}, {"has_key": True, "shared": True, "payer": "key", "model": provider.TERRA})
            self.assertEqual(models.snapshot(), before)
            session = started()
            self.assertEqual(session.config.api_key, "own-42")
            self.assertNotIn("own-42", repr(session.config))
            openai(clear_key=True)
            self.assertFalse(session.closed.is_set(), "it uses its own key")
            openai(api_key="chat-key-3")
            self.server.live_key = LiveCredential(self.config.parent, self.secrets, models.openai_key)
            self.assertEqual(self.request("GET", "/live/key"), (200, {"has_key": True, "shared": True, "payer": "key", "model": provider.TERRA}))
            for path in self.config.parent.iterdir():
                if path.is_file():
                    self.assertNotIn(b"own-42", path.read_bytes())
            own({"clear_key": True}, shared)
            self.assertTrue(session.closed.is_set())
            self.assertEqual(started().config.api_key, "chat-key-3")
            openai(clear_key=True)
            self.assertTrue(self.opened[-1].closed.is_set())
            self.assertEqual(self.request("GET", "/live/key"), (200, none))
            self.assertFalse(self.secrets._values)

    def test_the_models_to_pick_are_those_of_each_account_and_a_key_adds_its_own_only_without_chatgpt(self):
        self.server.live_key.save("sk")
        engine, signed = self.server.character_agent.engine, set()
        engine.plan_config = lambda backend, wait=False: {"backend": backend} if backend in signed else None
        lists = {"claude": [{"id": "sonnet", "name": "Sonnet"}], "codex": [{"id": "gpt-6-sol", "name": "GPT-6-Sol"}]}
        engine.plan_models = lambda config: lists[config["backend"]]
        offered = lambda: {row["account"]: ([m["id"] for m in row["models"]], row["error"]) for row in self.request("GET", "/live/models")[1]["accounts"]}
        by_key = {"key": (["key/" + provider.TERRA, "key/" + provider.LUNA], None)}
        self.assertEqual(offered(), by_key)
        signed.update(("claude", "codex"))
        self.assertEqual(offered(), {"claude": (["claude/sonnet"], None), "chatgpt": (["gpt-6-sol"], None), **by_key})
        self.provide("claude/sonnet")
        self.assertEqual(self.request("GET", "/live/key")[1], {"has_key": True, "shared": False, "payer": "claude", "model": "sonnet"})
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/start", {"scope": "display", "payer": "key"}), (409, {"error": "account_changed"}))
        engine.plan_models = Mock(side_effect=ValueError("models_unavailable"))
        self.assertEqual(offered()["claude"], ([], "models_unavailable"))

    def test_invalid_edits_and_failed_storage_preserve_existing_key_and_session(self):
        self.provide(provider.LUNA)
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

    def test_local_dictation_sends_only_the_edited_draft_once_and_rejects_a_replaced_window(self):
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        self.server.live._router = lambda key: FakeRouter(ASK, ACT)
        status, state = self.request("POST", "/live/start")
        self.assertEqual(status, 200)
        sid = state["session_id"]
        session = self.opened[0]
        def post(phase, draft="one", **kw):
            return self.request("POST", "/live/input", dict(session_id=sid, phase=phase,
                                                           mode="auto", draft_id=draft, **kw))[0]
        target = dict(pid=22, window_id=7, bounds=WINDOW)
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
        self.assertEqual(post("draft_ready", "two"), 200)
        self.assertEqual(post("text", "two", text="打开计算器", request_id="late", target=dict(target, window_id=10)), 200)
        self.assertTrue(support.wait_for(lambda: any(
            i["event"] == "live.notice" and i["data"]["code"] == "stale_draft" for i in self.server.feed.since(0))))
        self.assertEqual(session.texts, [line["text"]])

    def test_the_renderer_is_told_once_to_stop_a_sentence_cut_in_a_collaboration(self):
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        relay = SimpleNamespace(epoch="e", utterance_of=lambda speech_id: "u1", heard_utterance=lambda _: "", busy=lambda: False,
                                cancel_utterance=lambda *_args, **_kw: "s1", cancel=lambda *_args, **_kw: False)
        with patch.object(self.server, "speech", relay):
            reactor = self.server.live._live.reactor
            reactor._spoken = (relay, "u1")
            reactor.interrupt()
            reactor.interrupt()
        cut = [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]
        self.assertEqual([(c["speech_id"], c["utterance_id"], c["reason"]) for c in cut], [("s1", "u1", "client_cancel")])

    def test_each_privacy_or_owner_change_ends_the_session_and_the_log_holds_no_request(self):
        support.enable_plugins(self, "screen_live", "computer_use")
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        asked = "斑马七十二号是什么"
        for name, ending in (("key", lambda: self.request("POST", "/live/key", {"api_key": "fixture-only-key"})),
                             ("privacy", lambda: (self.server.consent.revoke({"screenshots"}), self.server.sync_privacy())),
                             ("character", self.server._switch_cut),
                             ("hidden", lambda: self.server.set_avatar(False, "user")),
                             ("shutdown", self.server.shutdown_cleanly)):
            with self.subTest(name):
                self.server.set_quiet_until(None)
                self.server.set_avatar(True, "user")
                status, body = self.request("POST", "/live/start")
                self.assertEqual(status, 200, body)
                with self.assertLogs(None, "INFO") as logged:
                    self.request("POST", "/live/input", dict(session_id=body["session_id"], phase="text", mode="ask", text=asked))
                    ending()
                    self.assertTrue(self.opened[-1].closed.is_set())
                self.assertFalse(self.server.live.state()["on"])
                self.assertNotIn(asked, "\n".join(r.getMessage() for r in logged.records))
                if name == "hidden":
                    self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "paused"}))
