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
from infra.secrets import MemorySecrets, ModelError  # noqa: E402
from models.model_backends import ModelSettings  # noqa: E402
from live_support import Talk, until  # noqa: E402

HOOK = "hook-token"
WINDOW = {"x": 0, "y": 25, "width": 1280, "height": 800}


def jpeg(width, height):
    """A JPEG start and frame header of width by height pixels: what image_size reads."""
    frame = b"\xff\xc0\x00\x11\x08" + height.to_bytes(2, "big") + width.to_bytes(2, "big") + b"\x03" + b"\x00" * 9
    return b"\xff\xd8" + frame + b"\xff\xd9"


def frame_body(seq, **changes):
    return {"capture_id": "inactive", "pid": 22, "seq": seq, "jpeg_base64": base64.b64encode(jpeg(640, 400)).decode(), "width": 640, "height": 400,
            "window_id": 7, "screens": [WINDOW], "views": [{"x": 0, "y": 0, "width": 640, "height": 400}], "focus": WINDOW, "captured_at": 1765800000.5,
            "changed": 30, "pointer": {"x": 20, "y": 20}, "changed_rows": [[12, 0, 12], [18, 0, 18]] + [[0, 0, 0]] * 11, **changes}


class LiveRoutesTest(unittest.TestCase):
    def request(self, method, path, body=None):
        if path == "/live/start" and body is None:
            body = {"scope": "display"}
        return support.request(self, method, path, body)

    def setUp(self):
        self.opened = []
        talks = patch("live.stream.KeyTalk", self.open)
        talks.start()
        self.addCleanup(talks.stop)
        support.enable_plugins(self, "screen_live")
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, support.UI)
        support.give_stores(self, self.server, tmp.name)
        self.server.character_agent = support.KernelLines(self.server)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.live.stop)
        self.config = Path(tmp.name) / "config.json"
        self.secrets = MemorySecrets()
        self.server.live_key = LiveCredential(self.config.parent, self.secrets)

    def open(self, key, model, rules, preferences):
        talk = Talk()
        talk.key, talk.preferences = key, preferences
        self.opened.append(talk)
        return talk

    def provide(self, name):
        self.config.write_text(json.dumps({"live_provider": name if "/" in name else "key/" + name}), encoding="utf-8")
        self.server.privacy_config = str(self.config)
        if name == provider.LUNA:
            self.server.live_key.shared = lambda: "fixture-shared"

    def test_each_new_session_reads_the_saved_limits_and_effort(self):
        self.server.live_key.save("sk")
        self.provide(provider.TERRA)
        for fields, expected in (({"live_effort": "none", "live_response_seconds": 68, "live_stall_count": 0}, ("none", 68, 0)),
                                 ({}, (None, 0, 3))):
            self.config.write_text(json.dumps({"live_provider": "key/" + provider.TERRA, **fields}), encoding="utf-8")
            self.assertEqual(self.server.live.start()[0], 200)
            options = self.opened[-1].preferences
            self.assertEqual((options.effort, options.response_seconds, options.stall_count), expected)
            self.server.live.stop()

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

    def test_a_session_that_opens_while_a_bot_boards_does_not_run_beside_it(self):
        self.provide(provider.LUNA)
        self.server.set_avatar(True, "user")
        answers = []
        start = threading.Thread(target=lambda: answers.append(self.request("POST", "/live/start")))
        with self.server._switch_lock:  # board() holds it, and saw no session
            start.start()
            until(lambda: self.server.live.state()["on"])
            self.server.boarded = object()
        start.join(5)
        self.addCleanup(setattr, self.server, "boarded", None)
        self.assertEqual(answers, [(409, {"error": "piloted"})])
        self.assertFalse(self.server.live.active())

    def test_a_session_starts_and_goes_on_under_do_not_disturb(self):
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

    def test_the_largest_picture_a_model_takes_is_taken(self):
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        state = self.request("POST", "/live/start")[1]
        for seq, (width, height) in enumerate(((2576, 1449), (1449, 2576)), 1):
            frame = frame_body(seq, session_id=state["session_id"], capture_id=state["capture_id"], width=width, height=height,
                               jpeg_base64=base64.b64encode(jpeg(width, height)).decode())
            self.assertEqual(self.request("POST", "/live/frame", frame), (200, {"taken": True, "reason": None}))

    def test_a_request_waits_for_the_picture_of_the_capture_it_began(self):
        self.server.avatar["visible"] = True
        self.provide(provider.LUNA)
        state = self.request("POST", "/live/start")[1]
        sid, capture = state["session_id"], state["capture_id"]
        self.assertEqual(self.request("POST", "/live/input", dict(session_id=sid, phase="text", text="帮我看这个页面"))[0], 200)
        until(lambda: self.request("GET", "/live/state")[1]["phase"] == "readingView")
        self.assertTrue(self.request("POST", "/live/invalidate", dict(session_id=sid, seq=1, capture_id=capture))[1]["ok"])
        frame = frame_body(2, session_id=sid, capture_id="another", changed=None)
        self.assertEqual(self.request("POST", "/live/frame", frame)[1]["reason"], "stale_capture")
        self.assertEqual(self.opened[0].asked, [])
        self.assertTrue(self.request("POST", "/live/frame", {**frame, "seq": 3, "capture_id": capture})[1]["taken"])
        until(lambda: self.opened[0].pictures)
        self.assertEqual(self.opened[0].pictures, [frame["jpeg_base64"]])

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
        session = started()
        self.assertEqual(session.key, "chat-key")
        openai(model="gpt-5")
        self.assertFalse(session.closed, "the key is the same")
        openai(api_key="chat-key-2")
        until(lambda: session.closed)
        before = models.snapshot()
        own({"api_key": " own-42 "}, {"has_key": True, "shared": True, "payer": "key", "model": provider.TERRA})
        self.assertEqual(models.snapshot(), before)
        session = started()
        self.assertEqual(session.key, "own-42")
        openai(clear_key=True)
        self.assertFalse(session.closed, "it uses its own key")
        openai(api_key="chat-key-3")
        self.server.live_key = LiveCredential(self.config.parent, self.secrets, models.openai_key)
        self.assertEqual(self.request("GET", "/live/key"), (200, {"has_key": True, "shared": True, "payer": "key", "model": provider.TERRA}))
        for path in self.config.parent.iterdir():
            if path.is_file():
                self.assertNotIn(b"own-42", path.read_bytes())
        own({"clear_key": True}, shared)
        until(lambda: session.closed)
        self.assertEqual(started().key, "chat-key-3")
        openai(clear_key=True)
        until(lambda: self.opened[-1].closed)
        self.assertEqual(self.request("GET", "/live/key"), (200, none))
        self.assertFalse(self.secrets._values)

    def test_another_anthropic_key_ends_a_collaboration_that_runs_on_it_and_no_other(self):
        self.server.models = ModelSettings(self.config.parent, self.secrets)
        for payer, ends in (("claude_key", True), ("claude", False)):
            with self.subTest(payer), patch.object(self.server, "live_serving", return_value=(payer, "sonnet")), patch.object(self.server.live, "stop") as stop:
                for body, stops in (({"api_key": payer + "-1"}, ends), ({"model": payer + "-model"}, False), ({"api_key": "k", "base_url": f"https://{payer[-3:]}.example"}, ends)):
                    stop.reset_mock()
                    self.assertEqual(self.request("POST", "/model/settings", {"provider": "anthropic", **body})[0], 200)
                    self.assertEqual(stop.called, stops, body)

    def test_a_key_that_does_not_read_stops_no_save_of_the_model_settings(self):
        models = self.server.models = ModelSettings(self.config.parent, self.secrets)
        self.server.live_key = LiveCredential(self.config.parent, self.secrets, models.openai_key)
        read = self.secrets.get
        for own in (False, True):
            with self.subTest(own=own):
                models.save({"provider": "openai", "api_key": "lost-key"})
                if own:
                    self.server.live_key.save("lost-own")
                damaged = set(self.secrets._values)

                def get(name):
                    if name in damaged:
                        raise ModelError("secret_store_unavailable")
                    return read(name)
                with patch.object(self.secrets, "get", side_effect=get):
                    for body in ({"provider": "deepseek", "api_key": "other-key"}, {"provider": "openai", "api_key": "new-key"}):
                        self.assertEqual(self.request("POST", "/model/settings", body)[0], 200)
                    self.assertEqual(models.openai_key(), "new-key")

    def test_the_models_to_pick_are_those_of_each_account_and_one_without_any_says_why(self):
        self.server.live_key.save("sk")
        engine, signed = self.server.character_agent.engine, set()
        engine.plan_config = lambda backend, wait=False: {"backend": backend, "auth_source": "existing_login"} if backend in signed else None
        engine.no_plan = {"claude": "runtime_unavailable", "codex": "plan_required"}.get
        lists = {"claude": [{"id": "sonnet", "name": "Sonnet"}], "codex": [{"id": "gpt-6-sol", "name": "GPT-6-Sol"}]}
        engine.plan_models = lambda config: lists[config["backend"]]
        offered = lambda: {row["account"]: ([m["id"] for m in row["models"]], row["error"]) for row in self.request("GET", "/live/models")[1]["accounts"]}
        by_key = {"key": (["key/" + provider.TERRA, "key/" + provider.LUNA], None)}
        self.assertEqual(offered(), {"claude": ([], "runtime_unavailable"), "chatgpt": ([], "plan_required"), **by_key})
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
        self.assertEqual(self.request("POST", "/live/key", {"api_key": "Bearer valid-fixture"})[0], 200)
        self.assertEqual(self.server.live_key.read(), "valid-fixture")
        self.assertEqual(self.request("POST", "/live/start")[0], 200)
        for body in ({}, {"clear_key": 1}, {"api_key": " "}, {"api_key": "first\nnext-key"}, {"api_key": "sk-a sk-b"},
                     {"api_key": "other-key", "base_url": "https://example.org"},
                     {"api_key": "other-key", "clear_key": True}):
            self.assertEqual(self.request("POST", "/live/key", body)[0], 400)
        with patch("live.credential.write_secret", side_effect=OSError("never return this")):
            self.assertEqual(self.request("POST", "/live/key", {"api_key": "replacement"}),
                             (503, {"error": "secret_store_unavailable"}))
        self.assertEqual(self.server.live_key.read(), "valid-fixture")
        self.assertTrue(self.server.live.state()["on"])
        self.assertEqual(self.request("POST", "/live/test")[0], 409)

    def test_local_dictation_sends_only_the_edited_draft_once(self):
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        status, state = self.request("POST", "/live/start")
        self.assertEqual(status, 200)
        sid = state["session_id"]
        session = self.opened[0]
        def post(phase, draft="one", **kw):
            return self.request("POST", "/live/input", dict(session_id=sid, phase=phase,
                                                           draft_id=draft, **kw))[0]
        self.assertEqual(post("draft_begin", pcm="AAAA"), 400)
        self.assertEqual(post("draft_begin"), 200)
        self.assertEqual(self.server.live.state()["phase"], "listening")
        line = dict(text="这张图的单位是什么？", request_id="reviewed")
        self.assertEqual(post("draft_ready"), 200)
        self.assertEqual(self.server.live.state()["phase"], "waiting")
        self.assertEqual(session.asked, [])
        self.assertEqual(post("draft_discard", "other"), 409)
        self.assertEqual(post("text", **line), 200)
        self.assertEqual(post("text", **line), 200)
        capture = self.server.live.state()["capture_id"]
        self.assertTrue(self.request("POST", "/live/frame", frame_body(1, session_id=sid, capture_id=capture))[1]["taken"])
        until(lambda: session.asked)
        self.assertEqual([asked.count(line["text"]) for asked in session.asked], [1])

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

    def feeling(self, *replies, voiced=True):
        """The server whose collaboration has said the last of replies, and her voice, which plays nothing yet."""
        self.provide(provider.LUNA)
        self.server.avatar["visible"] = True
        relay = self.server.speech = support.FakeRelay()
        relay.receipt, relay.added_as, relay.turn_of = lambda *_: (True, None), lambda sid: sid, lambda sid: relay.clauses[sid][0]
        relay.busy = lambda: False
        voice = patch.object(self.server.live, "_voice", lambda: relay if voiced else None)
        voice.start()
        self.addCleanup(voice.stop)
        sid = self.request("POST", "/live/start")[1]["session_id"]
        self.opened[-1].replies += replies
        self.request("POST", "/live/input", dict(session_id=sid, phase="text", text="不用看屏幕，打开它"))
        until(lambda: not self.server.live._live.turn)
        return relay

    def shown(self, event="clause_intent"):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == event]

    def test_what_she_feels_reaches_her_face_as_the_sentence_is_heard_with_chat_turns_before_and_after(self):
        relay = self.feeling('["say","真好看。","happy"]\n["say","没找到。","sad"]\n')
        first, second = relay.clauses
        self.server._new_turn()  # the renderer drops what is older than the newest turn it was told of
        self.assertEqual(self.shown(), [])
        for heard in (first, second):
            self.server.playback(heard, "started", 0, 48000, None)
            self.assertEqual(self.shown()[-1]["turn_generation"], self.server.turn_generation)
        self.assertEqual([(i["utterance_id"], i["clause_id"], i["intent"], i["emotion"]) for i in self.shown()],
                         [("u1", "u1.c0", "none", "happy"), ("u1", "u1.c1", "none", "sad")])
        self.assertEqual([e["data"]["face"] for e in self.server.feed.since(0) if e["event"] == "mood"], ["happy", "sad"])

    def test_without_her_voice_the_feeling_comes_and_goes_with_the_text(self):
        self.feeling('["say","真好看。","happy"]\n', voiced=False)
        [clause] = self.shown()
        self.assertEqual((clause["clause_id"], clause["emotion"]), (None, "happy"))
        self.assertEqual([(t["line_id"], t["state"]) for t in self.shown("text_line")], [(clause["line_id"], "started"), (clause["line_id"], "ended")])

    def test_the_end_of_a_request_moves_her_only_where_she_has_a_motion_for_it(self):
        for has in (True, False):
            with self.subTest(has=has):
                self.setUp()
                relay = self.feeling('["done","没办成","could_not"]\n')
                with patch.object(self.server.spatial, "chooser", Mock(has=lambda intent: has)), \
                        patch.object(self.server.spatial, "motion_clause") as moved:
                    self.server.playback(next(iter(relay.clauses)), "started", 0, 48000, None)
                self.assertEqual([call.args[1:] for call in moved.call_args_list], [("apologize", "sad")] if has else [])
                self.assertEqual([(i["intent"], i["emotion"]) for i in self.shown()], [("apologize", "sad")])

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
                self.server.set_avatar(True, "user")
                status, body = self.request("POST", "/live/start")
                self.assertEqual(status, 200, body)
                with self.assertLogs(None, "INFO") as logged:
                    self.request("POST", "/live/input", dict(session_id=body["session_id"], phase="text", mode="ask", text=asked))
                    ending()
                    until(lambda: self.opened[-1].closed)
                self.assertFalse(self.server.live.state()["on"])
                self.assertNotIn(asked, "\n".join(r.getMessage() for r in logged.records))
                if name == "hidden":
                    self.assertEqual(self.request("POST", "/live/start"), (409, {"error": "paused"}))
