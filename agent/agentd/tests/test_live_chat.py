"""Collaboration on the chat's engine (live/chat.py): it answers and routes, gets the picture with the question, stops with the
user, and its use is counted."""
import base64
from pathlib import Path
import queue
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
from character.guide import Guide  # noqa: E402
from character_agent.harness.transport import HarnessError  # noqa: E402
from live import provider, router, stream  # noqa: E402
from live.chat import ChatModel, serving, usable  # noqa: E402
from live.session import LiveSessions  # noqa: E402
from test_character_agent_runtime import FakeSession  # noqa: E402
from test_live_session import watched, window_view  # noqa: E402

BOUNDS = dict(x=0, y=20, width=1280, height=720)
ROUTE = '```json\n{"route": "%s", "view": %s, "steps": "one", "when": "now", "bans": [], "each_step": null, "target": null}\n```'
USAGE = {"input_tokens": 40, "cache_read_input_tokens": 60, "cache_creation_input_tokens": 0, "output_tokens": 7}


def done(text="", **fields):
    return {"type": "result", "success": True, "text": text, "model": "chat-model", "usage": USAGE, "cost_usd": .001, **fields}


class Engine:
    """The chat's engine: a request for a function's arguments is the router's, the others give answer(session, prompt, options)."""

    def __init__(self, route, answer):
        self.route, self.answer = route, answer
        self.state, self.picked = "configured", {"backend": "claude", "model": "chat-model"}
        self.opened, self.metered, self.configs, self.accounts = [], [], [], set()

    def config(self):
        return dict(self.picked)

    def capability(self):
        return {"state": self.state, "reason": None}

    def _model(self, config):
        return config["model"]

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True):
        assert native_tools is False
        self.configs.append(config)
        session = FakeSession(lambda *run: (self.routed if "one JSON object" in run[2]["system_prompt"] else self.answer)(*run))
        self.opened.append(session)
        return session

    def routed(self, session, prompt, options):
        yield done(self.route)

    def account(self, config):
        return "openai", "pi_chatgpt_plan" if config["backend"] == "pi" else "claude_existing_login"

    def meter(self, *row):
        self.metered.append(row)

    def check_login(self):
        self.checked = True

    def plan_config(self, backend, wait=False):
        return {"backend": backend, "model": ""} if backend in self.accounts else None


class LiveChatTest(unittest.TestCase):
    def test_chat_judge_accepts_five_seconds_but_drops_seven_and_gives_the_runner_six(self):
        clock = Mock()
        clock.monotonic.return_value = 0
        times = iter((5, 7))
        limits = []

        def judge(session, prompt, options):
            limits.append(options["timeout"])
            clock.monotonic.return_value += next(times)
            yield done('{"stated":true}')

        engine = Engine("", None)
        engine.routed = judge
        made = ChatModel(engine).router()
        self.addCleanup(made.close)
        timings = provider.Timings(model="chat-model")
        schema = {"type": "object", "properties": {"stated": {"type": "boolean"}}, "required": ["stated"]}
        with patch.object(router, "time", clock):
            answers = [made.judge(timings, turn, "Check", {}, schema) for turn in (1, 2)]
        self.assertEqual((answers, limits), ([{"stated": True}, None], [6, 6]))

    def test_a_request_during_prewarm_starts_its_own_runner_on_either_lane(self):
        for lane in ("other", "first"):
            with self.subTest(lane=lane):
                warming, release = threading.Event(), threading.Event()

                def prewarm(session):
                    if session is engine.opened[1]:
                        warming.set()
                        release.wait(5)

                def answer(session, prompt, options):
                    if warming.is_set() and session is engine.opened[1] and not release.is_set():
                        raise HarnessError("run_busy")
                    yield done(prompt)

                engine = Engine("", answer)
                connection = ChatModel(engine).connect()
                try:
                    with patch.object(FakeSession, "prewarm", prewarm):
                        stream.create(connection, "chat-model", "", [stream.message("One")], 16, stream_id="first")
                        self.assertTrue(warming.wait(1))
                        self.assertEqual(stream.response(connection, time.monotonic() + 1)["status"], "completed")
                        stream.create(connection, "chat-model", "", [stream.message("Two")], 16, stream_id=lane)
                        result = stream.response(connection, time.monotonic() + 1)
                        self.assertEqual(result["status"], "completed", result["error"])
                        self.assertEqual(engine.opened[2].calls[0]["prompt"], "Two")
                finally:
                    connection.close()
                    release.set()
                    self.assertTrue(support.wait_for(lambda: all(s.closed for s in engine.opened)))

    def test_a_failed_prewarm_is_closed_and_never_handed_out(self):
        engine = Engine("", lambda *args: iter([done("OK")]))
        connection = ChatModel(engine).connect()
        self.addCleanup(connection.close)
        with patch.object(FakeSession, "prewarm", side_effect=HarnessError("sdk_startup_timeout")):
            stream.create(connection, "chat-model", "", [stream.message("One")], 16)
            self.assertEqual(stream.response(connection, time.monotonic() + 1)["status"], "completed")
            self.assertTrue(support.wait_for(lambda: len(engine.opened) > 1 and engine.opened[1].closed, timeout=1))
        stream.create(connection, "chat-model", "", [stream.message("Two")], 16)
        self.assertEqual(stream.response(connection, time.monotonic() + 1)["status"], "completed")
        self.assertFalse(engine.opened[1].calls)

    def test_a_run_the_rate_limit_holds_is_asked_anew_until_it_passes_or_the_user_goes_on(self):
        def answer(session, prompt, options):
            if len(engine.metered) < held:
                yield {"type": "limited"}
                self.fail("it waited for the engine's own retry")
            yield done("OK")

        for held, pause, asked in ((3, .01, ["failed"] * 3 + ["completed"]), (9, 1, ["failed", "cancelled"])):
            with self.subTest(held=held), patch("live.chat.LIMITED", pause):
                engine, reply = Engine("", answer), Mock(dropped=None, transient=False)
                connection = ChatModel(engine).connect(lambda lane: reply)
                self.addCleanup(connection.close)
                stream.create(connection, "chat-model", "", [stream.message("One")], 16)
                if held == 9:
                    self.assertTrue(support.wait_for(lambda: engine.metered))
                    began, held, reply.dropped = time.monotonic(), 0, 1
                    engine.answer = lambda *_: iter([{"type": "result", "success": False, "subtype": "cancelled"}])
                self.assertEqual(stream.response(connection, time.monotonic() + 5)["status"], asked[-1])
                self.assertEqual([row[3] for row in engine.metered], asked)
                if asked[-1] == "cancelled":
                    self.assertLess(time.monotonic() - began, .6)

    def start(self, route, answer, status=200, key=""):
        self.engine, self.events = Engine(route, answer), queue.Queue()
        emit = lambda name, event: self.events.put((name, event))  # noqa: E731

        def serves():
            chat = ChatModel(self.engine) if usable(self.engine) else None
            return "chat", chat.name if chat else provider.TERRA, key, chat
        self.live = LiveSessions(Guide(emit), emit, lambda: False, serves, lambda: "zh-Hans", lambda: None,
                                 character=lambda: "Aster", controller=watched)
        self.addCleanup(self.live.stop)
        got, body = self.live.start()
        self.assertEqual(got, status)
        return body

    def ask(self, text, mode="auto"):
        self.assertEqual(self.live.input(dict(session_id=self.live.state()["session_id"], phase="text", mode=mode, text=text))[0], 200)

    def told(self):
        """The text of every line she has shown."""
        return [event["text_delta"] for name, event in list(self.events.queue) if name == "line"]

    def test_a_question_about_the_screen_comes_with_its_picture(self):
        picture = b"\xff\xd8shared"
        seen = []

        def answer(session, prompt, options):
            yield {"type": "ready"}
            seen.append((prompt, options["images"]))
            yield {"type": "text_delta", "text": '```json\n["say","这是'}
            yield {"type": "text_delta", "text": '一张报表"]\n```'}
            yield done("whole text")
        self.start(ROUTE % ("ask", "true"), answer)
        self.assertEqual((self.live.state()["on"], self.live.state()["frame_side"]), (True, 1568))
        self.ask("这是什么")
        self.assertTrue(support.wait_for(lambda: self.live.state()["phase"] == "readingView"))
        self.live.frame(1, base64.b64encode(picture).decode(), 640, 360, 17, 1.0, **window_view(BOUNDS, 640, 360))
        self.assertTrue(support.wait_for(lambda: "这是一张报表" in self.told()), self.told())
        prompt, [image] = seen[0]
        self.assertEqual((image["mimeType"], base64.b64decode(image["data"])), ("image/jpeg", picture))
        self.assertNotIn(base64.b64encode(picture).decode(), prompt)
        self.assertTrue(support.wait_for(lambda: len(self.engine.metered) == 2))
        self.assertEqual({row[0] for row in self.engine.metered}, {"live_voice"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["input_tokens"] == 100))
        self.live.stop()
        self.assertTrue(support.wait_for(lambda: all(session.closed for session in self.engine.opened)))

    def test_stop_ends_a_running_answer_at_once_and_still_counts_it(self):
        running, stopped = threading.Event(), threading.Event()

        def answer(session, prompt, options):
            running.set()
            while not options["cancelled"]():
                time.sleep(.01)
            stopped.set()
            yield {"type": "result", "success": False, "subtype": "cancelled"}
        self.start(ROUTE % ("ask", "false"), answer)
        self.ask("讲个笑话")
        self.assertTrue(running.wait(3))
        self.live.stop()
        self.assertTrue(stopped.wait(3))
        self.assertTrue(support.wait_for(lambda: ["cancelled"] == [row[3] for row in self.engine.metered][1:]))

    def test_dropped_runs_are_charged_while_the_connection_stays_open(self):
        started, release, seen = threading.Event(), threading.Event(), []

        def answer(session, prompt, options):
            started.set()
            release.wait(3)
            seen.append(options["cancelled"]())
            yield done('["say","New."]' if "New" in prompt else '["say","Old."]')

        engine = Engine("", answer)
        config = provider.Config("", chat=ChatModel(engine))
        session = provider.open_session("chat-model", config)
        self.addCleanup(session.close)
        self.addCleanup(release.set)
        output = queue.Queue()

        def read():
            for event in session.events():
                output.put(event)

        threading.Thread(target=read, daemon=True).start()
        session.frame(1, "picture", 400, 300, None, None)
        for n, drop in enumerate((session.interrupt, lambda: session.cut(1), lambda: session.text("New", "ask")), 1):
            session.text("Old", "ask")
            self.assertTrue(started.wait(2))
            drop()
            release.set()
            self.assertTrue(support.wait_for(lambda: config.timings.usage()["drained"] == n))
            if n < 3:
                started.clear()
                release.clear()
        self.assertTrue(support.wait_for(lambda: config.timings.usage()["responses"] == 4))
        self.assertEqual(sorted(seen), [False, True, True, True])
        self.assertEqual(sorted(row[3] for row in engine.metered), ["cancelled"] * 3 + ["completed"])
        self.assertEqual(config.timings.usage()["input_tokens"], 400)
        self.assertEqual(output.get(timeout=1).reason, "cut")
        self.assertEqual(output.get(timeout=1).args, ("New.",))
        self.assertEqual(output.get(timeout=1).reason, "completed")

    def test_a_signed_out_or_blind_chat_model_ends_the_session_with_its_reason(self):
        def signed_out(session, prompt, options):
            yield {"type": "result", "success": False, "failure": {"code": "auth_expired"}}
        self.start(ROUTE % ("ask", "false"), signed_out)
        self.ask("讲个笑话")
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "chat_unavailable"))
        self.assertTrue(self.engine.checked)

        def text_only(session, prompt, options):
            yield {"type": "ready", "prompt_images": False}
            self.fail("a picture went to a model that takes none")
        self.start(ROUTE % ("ask", "true"), text_only)
        self.ask("这是什么")
        self.assertTrue(support.wait_for(lambda: self.live.state()["phase"] == "readingView"))
        self.live.frame(1, base64.b64encode(b"\xff\xd8").decode(), 640, 360, 17, 1.0, **window_view(BOUNDS, 640, 360))
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "chat_unavailable"))

    def test_an_engine_that_cannot_serve_picked_during_the_session_gets_no_request_and_ends_it(self):
        self.start(ROUTE % ("ask", "false"), lambda *_: iter([done('["say","好"]')]))
        self.ask("讲个笑话")
        self.assertTrue(support.wait_for(lambda: "好" in self.told()))
        asked = len(self.engine.metered)
        self.engine.picked = {"backend": "acp", "acp_agent": "unknown-agent", "model": "m"}
        self.ask("这是什么")
        self.assertTrue(support.wait_for(lambda: self.live.state()["phase"] == "readingView"))
        self.live.frame(1, base64.b64encode(b"\xff\xd8").decode(), 640, 360, 17, 1.0, **window_view(BOUNDS, 640, 360))
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "chat_unavailable"))
        self.assertEqual(len(self.engine.metered), asked)

    def test_a_picture_goes_to_no_connection_that_was_changed_after_it_was_checked(self):
        pictures, connection = [], {"provider": "compatible", "base_url": "https://old", "supports_images": True}

        def answer(session, prompt, options):
            yield {"type": "ready"}
            pictures.extend(session.address for _ in options["images"])
            yield done('["say","好"]')
        opened = Engine._session_factory

        def session(engine, *args, **options):
            made = opened(engine, *args, **options)
            made.address = connection["base_url"]
            return made
        with patch.object(Engine, "_session_factory", session), \
                patch.object(Engine, "_pi_connection", lambda engine, config: dict(connection), create=True), \
                patch.object(Engine, "config", lambda engine: {"backend": "pi", "model": "m"}):
            for change in ({"base_url": "https://new"}, {"supports_images": False}):
                with self.subTest(change):
                    pictures.clear()
                    connection.update(base_url="https://old", supports_images=True)
                    self.start(ROUTE % ("ask", "true"), answer)
                    connection.update(change)
                    self.live.frame(1, base64.b64encode(b"\xff\xd8").decode(), 640, 360, 17, 1.0, **window_view(BOUNDS, 640, 360))
                    self.ask("这是什么", "ask")
                    self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "chat_unavailable"))
                    self.assertEqual(pictures, [])
                    self.live.stop()

    def test_the_connection_test_asks_the_model_and_a_model_that_cannot_serve_is_no_way_in(self):
        self.start(ROUTE % ("ask", "false"), lambda *_: iter([done("ok")]))
        self.live.stop()
        self.assertEqual(self.live.test_connection(), (200, {"ok": True}))
        self.engine.answer = lambda *_: iter([{"type": "result", "success": False, "failure": {"code": "access_denied"}}])
        self.assertEqual(self.live.test_connection(), (502, {"error": "chat_unavailable"}))
        for change in ({"backend": "acp", "acp_agent": "unknown-agent"}, {"backend": "acp", "acp_agent": "deepseek-harness"}):
            self.engine.picked = {**change, "model": "m"}
            self.assertEqual(self.live.start(), (409, {"error": "missing_api_key"}))
        self.engine.picked = {"backend": "pi", "model": "m"}
        for connection, able in (({"provider": "compatible", "supports_images": False}, False), ({"provider": "deepseek"}, False),
                                 ({"provider": "compatible", "supports_images": True}, True), ({"provider": "anthropic"}, True)):
            self.engine._pi_connection = lambda config: connection
            self.assertEqual(usable(self.engine), able)
        self.engine.state = "unavailable"
        self.assertFalse(usable(self.engine))

    def test_the_picked_model_runs_on_its_own_account_and_an_account_goes_before_a_key(self):
        engine, read = Engine("", None), []
        key = lambda: read.append(1) or "sk"  # noqa: E731
        for accounts, saved, picked, expected in (
                ({"claude", "codex"}, True, "", ("claude", "sonnet")), ({"codex"}, True, "", ("chatgpt", provider.TERRA)),
                ({"claude", "codex"}, True, "claude/opus", ("claude", "opus")), ({"claude", "codex"}, True, "gpt-6-sol", ("chatgpt", "gpt-6-sol")),
                ({"codex"}, True, "claude/opus", None), ({"claude"}, True, provider.LUNA, None), ({"claude"}, True, "key/" + provider.LUNA, ("key", provider.LUNA)),
                ({"codex"}, True, "key/" + provider.LUNA, ("key", provider.LUNA)), ({"codex"}, False, "key/" + provider.LUNA, None),
                ({"claude"}, True, "gpt-6-sol", None), (set(), True, "", ("key", provider.TERRA)),
                (set(), False, "", ("chat", None)), (set(), False, provider.LUNA, None)):
            engine.accounts = accounts
            read.clear()
            with self.subTest(accounts=accounts, saved=saved, picked=picked):
                self.assertEqual(serving(engine, key if saved else lambda: "", picked), expected)
                self.assertEqual(bool(read), saved and not (expected and expected[0] in ("claude", "chatgpt")) and picked in ("", "key/" + provider.LUNA), "a key is read only when it would serve")

    def check(self, chat):
        session = provider.open_session(chat.name, provider.Config("", chat=chat))
        self.addCleanup(session.close)
        session.test()

    def test_a_session_stays_on_the_account_and_model_it_began_with(self):
        for payer, model, tier, side in (("claude", "sonnet", None, 1568), ("chatgpt", provider.TERRA, "priority", None)):
            engine = Engine("", lambda *_: iter([done("ok")]))
            engine.accounts = {"claude", "codex"}
            chat = ChatModel(engine, payer, model)
            self.check(chat)
            backend = {"claude": "claude", "chatgpt": "codex"}[payer]
            self.assertEqual((chat.name, chat.frame_side, {(c["backend"], c["model"], c.get("service_tier")) for c in engine.configs}),
                             (model, side, {(backend, model, tier)}))
            connection = chat.connect()
            self.addCleanup(connection.close)
            engine.accounts, engine.configs = {"claude", "codex"} - {backend}, []
            stream.create(connection, chat.name, "", [stream.message("One")], 16)
            self.assertEqual(stream.response(connection, time.monotonic() + 1)["error"], {"code": "chat_unavailable"})
            self.assertEqual(engine.configs, [], "nothing of the session goes to another account")

    def test_the_real_engine_carries_it_and_the_bill_is_its_own(self):
        from test_character_agent_semantic import SemanticTests
        fixture = SemanticTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.addCleanup(fixture.tearDown)
        engine, usage = fixture.c.engine, fixture.c.semantic.usage
        engine.session_factory_override = lambda definitions: FakeSession(lambda *_: iter([done("ok")]))
        engine.discovery = None
        engine.public()
        self.assertTrue(usable(engine), engine.capability())
        self.check(ChatModel(engine))
        [row] = usage.today()["by_call"].items()
        self.assertEqual((row[0], row[1]["calls"], row[1]["output_tokens"], row[1]["cost_usd"]), ("live_voice", 1, 7, .001))

    def test_prefilled_picture_and_prior_answer_reach_the_next_engine_run(self):
        seen = []

        def answer(session, prompt, options):
            seen.append((options["images"][0]["data"], options["history"], prompt))
            yield done('["say","Invoices."]')

        engine = Engine("", answer)
        config = provider.Config("", chat=ChatModel(engine))
        session = provider.open_session("chat-model", config)
        self.addCleanup(session.close)
        output = queue.Queue()

        def read():
            for event in session.events():
                output.put(event)

        threading.Thread(target=read, daemon=True).start()
        session.attend(True)
        session.frame(1, "picture", 400, 300, None, None)
        self.assertTrue(support.wait_for(lambda: config.timings.usage()["responses"] == 1))
        for question in ("Which page?", "Which row?"):
            session.text(question, "ask")
            self.assertEqual(output.get(timeout=2).args, ("Invoices.",))
            self.assertEqual(output.get(timeout=2).reason, "completed")
            session.interrupt()
        self.assertEqual([run[0] for run in seen], ["picture", "picture"])
        self.assertIn("Invoices.", str(seen[1][1:]))
        self.assertEqual(len(engine.metered), 2)
