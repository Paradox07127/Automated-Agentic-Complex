"""What a stop, a shutdown or the user's next words end: the line, its look, its speech and her desktop work."""
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from voice.providers.base import AudioChunk  # noqa: E402
import test_capture  # noqa: E402
import test_server  # noqa: E402
import test_speech  # noqa: E402
from support import serve_in_thread, wait_for  # noqa: E402
import support  # noqa: E402


def history_double(rows):
    """A History double whose rows end as the store's would: a row record() began, progress() and finish() update."""
    def record(**row):
        rows.append(row)
        return len(rows) - 1

    return SimpleNamespace(record=record, progress=lambda index, reply, raw_reply: None,
                           finish=lambda index, **row: rows[index].update(row), window=lambda *_: [],
                           conversations=SimpleNamespace(active=None))


def relay_for(case,tts_class=test_speech.FakeTTS, clock=time.monotonic, **fake):
    tts = tts_class(**fake)
    serve_in_thread(tts)
    case.addCleanup(tts.server_close)
    case.addCleanup(tts.shutdown)
    relay = support.speech_relay(f"http://127.0.0.1:{tts.server_port}", epoch=1, clock=clock, engine=test_speech.ServiceEngine)
    relay.current_generation = lambda: case.server.turn_generation
    return tts, relay


class GatedEngine:
    """A voice whose clause streams move only when the test steps them (GatedStream). streams: speech_id -> its
    stream, in the order they were requested."""
    provider, kind, wire_provider = "gsv_api", "remote", "gsv-api"

    def __init__(self, log=None):
        self.streams, self.log = {}, log  # log: a list each request is noted in, as (turn_id, text)

    def synthesize_clause(self, request):
        if self.log is not None:
            self.log.append((request.ids["turn_id"], request.text))
        stream = self.streams[request.ids["speech_id"]] = GatedStream()
        return stream

    def close(self):
        for stream in tuple(self.streams.values()):
            stream.close()


class GatedStream:
    """CHUNKS chunks of CHUNK samples at 48 kHz, then the end; each only after a step(). idle is set while the stream
    waits for its next step, so the relay has handled all it gave before."""
    CHUNKS, CHUNK = 3, 16000

    def __init__(self):
        self.given = 0
        self.steps, self.idle, self.closed = threading.Semaphore(0), threading.Event(), threading.Event()

    def __iter__(self):
        return self

    def __next__(self):
        self.idle.set()
        self.steps.acquire(timeout=support.HANG)
        if self.closed.is_set() or self.given == self.CHUNKS:
            raise StopIteration
        self.given += 1
        return AudioChunk(bytes(2 * self.CHUNK), 48000)

    def step(self):
        self.idle.clear()
        self.steps.release()

    def close(self):
        self.closed.set()
        self.steps.release()
        return True


class GatedMouth(support.ScriptedMouth):
    """A ScriptedMouth that, while gated, writes each chunk of its script and then its end only on a step(); idle is
    set while it waits for one. A stream whose line went stale ends at that wait."""

    def __init__(self, script, **options):
        super().__init__(script, **options)
        self.gated, self.steps, self.idle = True, threading.Semaphore(0), threading.Event()

    def step(self):
        self.idle.clear()
        self.steps.release()

    def stream(self, text, context):
        if not self.gated:
            yield from super().stream(text, context)
            return
        allowed = self.dispatch_allowed
        for chunk in [*self.script.chunks, None]:
            self.idle.set()
            while not self.steps.acquire(timeout=0.005):
                if not allowed():
                    return
            if not allowed():
                return
            if chunk is None:
                break
            yield chunk
        self.usage = self.script.usage


FOREGROUND = "把这周的资料整理成一份报告"


class ForegroundLines(support.KernelLines):
    """KernelLines whose line asking FOREGROUND is her long foreground run: its harness works (prepare holds, before
    the line's context is built) until the line is cut, or, while obey is False, until release is set; till then busy()
    and the runtime's active run name the line. calls: each cancel and cancel_sides, as (reason, line_ids)."""

    def __init__(self, server):
        super().__init__(server)
        self.obey, self.release, self.calls = True, threading.Event(), []

    def busy(self):
        return self.runtime is not None and self.runtime.active is not None

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        if text != FOREGROUND:
            return super().prepare(line_id, text, cancel, generation, source, trace, wait, refused, **options)
        self.runtime = SimpleNamespace(active=SimpleNamespace(run_id=line_id), own_turns=None, close=lambda: None)
        while not self.release.wait(0.002) and not (self.obey and cancel.is_set()):
            pass
        self.runtime.active = None
        return support.MouthReply(support.FakeMouth([]), None)  # its run's answer adds nothing here

    def cancel(self, reason="turn_cancelled", *args, **kwargs):
        self.calls.append((reason, None))
        super().cancel(reason, *args, **kwargs)

    def cancel_sides(self, sides, reason):
        self.calls.append((reason, {side.line_id for side in sides}))


# What the user stops while the first clause of her reply plays and the last is not written: how, beside a long run of hers
# (which obeys the stop or ignores it) or not, with a reply or not; the answer, and what goes on after it.
STOPS = (("stop", None, True, (202, None), ()),
         ("word", None, True, (200, None), ()),
         ("barge_in", None, True, (202, None), ()),
         ("bubble", None, True, (202, None), ()),
         ("bubble_old", None, True, (409, "stale_line"), ("reply",)),
         ("stop", "obeys", True, (202, None), ("run",)),
         ("word", "obeys", True, (200, None), ("run",)),
         ("barge_in", "obeys", True, (202, None), ("run",)),
         ("bubble", "ignores", True, (202, None), ("run",)),
         ("bubble_run", "obeys", True, (202, None), ()),
         ("bubble_run", "ignores", True, (409, "not_stopped"), ("run",)),
         ("bubble_old", "obeys", True, (409, "stale_line"), ("reply", "run")),
         ("stop", "obeys", False, (202, None), ()),
         ("word", "obeys", False, (200, None), ()),
         ("stop", "ignores", False, (409, "not_stopped"), ("run",)),
         ("barge_in", "obeys", False, (202, None), ("run",)))


class TurnTest(test_server.FeedServerCase):
    request = test_server.SayTest.request
    say = test_server.SayTest.say
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.mouth = support.FakeMouth(["[intent:greet]好。"])
        self.server.character_agent = support.KernelLines(self.server)

    def cancel(self, **body):
        return self.request("POST", "/turn/cancel", {"reason": "barge_in", **body})

    def test_after_a_confirmed_stop_nothing_more_of_what_it_ended_comes_and_a_stop_not_honoured_says_so(self):
        server = self.server
        mouth = server.mouth = GatedMouth(support.Script(["[intent:explain]今天先把资料整理完。", "然后我们一起看一遍。", "最后再写报告。"]), character="aster")
        controller = server.character_agent = ForegroundLines(server)
        server.speech_readers = 1
        old, reply = self.line("你好")
        self.write_out(mouth, reply)
        for kind, run, replies, answer, goes_on in STOPS:
            with self.subTest(kind=kind, run=run, replies=replies), patch("daemon.speech_control.STOP_WAIT", 0.05):
                asked = []
                engine = GatedEngine(asked)
                relay = server.speech = support.speech_relay(None, 1, clock=lambda: 100.0, engine=lambda _: engine)
                relay.on_event = server.on_speech_event
                relay.current_generation = lambda: server.turn_generation
                controller.obey = run != "ignores"
                controller.release.clear()
                lines = {}
                if run:
                    lines["run"] = self.line(FOREGROUND)
                    self.assertTrue(wait_for(controller.busy))
                if replies:
                    mouth.idle.clear()
                    lines["reply"] = self.line("今天做什么？")
                    for _ in range(2):  # a clause goes to the voice once the next one begins
                        self.assertTrue(mouth.idle.wait(support.HANG))
                        mouth.step()
                    self.assertTrue(wait_for(lambda: engine.streams))
                    (speech_id, stream), = engine.streams.items()
                    stream.idle.wait(support.HANG)
                    stream.step()
                    stream.idle.wait(support.HANG)
                    self.request("POST", "/speech/playback", {"speech_id": speech_id, "clause_id": None, "state": "started",
                                                              "sample": 0, "rate": 48000})
                named = {"bubble": "reply", "bubble_run": "run"}.get(kind)
                body = {"reason": "barge_in" if kind == "barge_in" else "client_cancel",
                        **({"line_id": lines[named][0]} if named else {"line_id": old} if kind == "bubble_old" else {})}
                stop = ("/say", {"text": "停下", "source": "text"}) if kind == "word" else ("/turn/cancel", body)
                feed, spoken, voiced, gestures = server.feed.seq, len(asked), relay.lines.seq, server.registry.intent_seq
                for _ in range(2 if answer[1] == "not_stopped" else 1):  # a second press while it still runs says so again
                    status, got = self.request("POST", *stop)
                    self.assertEqual((status, got.get("error")), answer)
                self.assertEqual({name for name, (_, cancel) in lines.items() if not cancel.is_set()} |
                                 ({"run"} if run and controller.busy() and not controller.obey else set()), set(goes_on))
                self.assertEqual(bool(run) and controller.busy(), "run" in goes_on)
                self.assertEqual(relay.busy(), "reply" in goes_on)
                controller.release.set()
                engine.close()
                self.write_out(mouth, lines["reply"][1] if replies else None)
                ended = {line_id for name, (line_id, _) in lines.items() if name not in goes_on}
                texts = [i["data"] for i in server.feed.since(feed) if i["event"] == "line"]
                self.assertEqual("最后再写报告。" in "".join(d["text_delta"] for d in texts), "reply" in goes_on)
                self.assertEqual([d for d in texts if d["line_id"] in ended and (d["text_delta"] or d["intents"])], [])
                self.assertEqual([text for line_id, text in asked[spoken:] if line_id in ended], [])
                self.assertEqual([i["data"]["event"] for i in relay.lines.since(voiced)
                                  if i["data"]["turn_id"] in ended and i["data"]["event"] != "cancelled"], [])
                self.assertEqual([e for e in server.registry.intents_since(gestures) if e.get("line_id") in ended], [])

    def test_a_result_told_while_she_replies_waits_for_the_end_of_the_reply(self):
        mouth = self.server.mouth = GatedMouth(support.Script(["今天先把资料整理完。", "然后我们一起看一遍。"]), character="aster")
        reply_id, reply = self.line("今天做什么？")
        self.assertTrue(mouth.idle.wait(support.HANG))
        mouth.step()
        self.server.start_line("result", "", scripted=("result", "资料整理好了。"), plain="资料整理好了。")
        told = lambda: [i["data"]["line_id"] for i in self.server.feed.since(0) if i["event"] == "line"]  # noqa: E731
        self.assertFalse(wait_for(lambda: "result" in told(), 0.3))
        self.write_out(mouth, reply)
        lines = told()
        self.assertIn("result", lines)
        self.assertNotIn(reply_id, lines[lines.index("result"):])

    def test_the_voice_makes_one_line_at_a_time_also_past_one_stopped_while_it_waited(self):
        engine = GatedEngine(asked := [])
        self.addCleanup(engine.close)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        for turn in ("first", "second", "third"):  # each ends the one before, whose clause under way is said to its end
            utterance = relay.begin_utterance(turn, interrupt_policy="clause_end")
            relay.add_clause(utterance, turn)
            relay.end_utterance(utterance)
            self.assertTrue(wait_for(lambda: asked))
        self.assertFalse(wait_for(lambda: len(asked) > 1, 0.3))
        for _ in range(GatedStream.CHUNKS + 1):
            next(iter(engine.streams.values())).step()
        self.assertTrue(wait_for(lambda: len(asked) > 1))
        self.assertEqual(asked, [("first", "first"), ("third", "third")])

    def line(self, text):
        line_id = self.say(text)[1]["line_id"]
        return line_id, next(line for line in tuple(self.server._live_lines) if line.line_id == line_id)

    def write_out(self, mouth, reply):
        """The reply is written to its end unless it was cut, and every line ends."""
        def ended():
            if reply in self.server._live_lines and not reply.is_set() and mouth.idle.is_set():
                mouth.step()
            return not self.server._live_lines
        self.assertTrue(wait_for(ended))

    def test_shutdown_settles_pending_look_without_starting_model(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(Path(self.tmp.name) / "blacklist.json"), lambda: test_capture.CODE,
            support.budget_store(self), vision=test_capture.FakeVision())
        status, said = self.request("POST", "/say", {"text": "看一下", "look": True})
        self.assertEqual((status, said["command"]), (202, "look"))
        [request] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "request"]
        request_id = request["request_id"]
        self.assertEqual(capture.result(request_id), "pending")

        self.server.shutdown_cleanly(timeout=1)

        self.assertEqual(capture.result(request_id), "cancelled")
        self.assertEqual(capture.image(request_id, 2, test_capture.png())[0], 404)
        self.assertFalse(self.server._live_lines)
        [line] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "line"]
        self.assertEqual((line["line_id"], line["final"], line["cancelled"]), (said["line_id"], True, True))
        self.assertEqual(self.server.say(Message("你好")), (503, {"error": "shutting_down"}))
        self.assertFalse(self.server.start_line("late-proactive", "你好"))
        self.assertEqual(self.server.mouth.calls, [])

    def test_the_next_message_does_not_wait_for_an_engine_that_is_slow_to_stop(self):
        controller = self.server.character_agent = ForegroundLines(self.server)
        controller.obey = False
        self.addCleanup(controller.release.set)
        _, run = self.line(FOREGROUND)
        self.assertTrue(wait_for(controller.busy))
        stopping = threading.Thread(target=self.say, args=("停下",))
        stopping.start()
        self.assertTrue(run.wait(support.HANG))
        self.assertEqual(self.say("换个话题")[0], 202)
        self.assertTrue(stopping.is_alive())
        controller.release.set()
        stopping.join(support.HANG)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def test_deny_with_two_pending_approvals_asks_which_one(self):
        self.server.broker.pending = lambda: [{"request_id": "a", "generation": 1}, {"request_id": "b", "generation": 1}]
        self.assertEqual(self.say("拒绝"), (409, {"error": "ambiguous_approval"}))

    def tasking(self):
        """Her run run-1 works (each new input is a side line) with real leases over test_tool_gateway_desktop's client."""
        from unittest.mock import patch
        from tool_gateway.desktop import DesktopLeases
        import test_tool_gateway_desktop
        test_tool_gateway_desktop.Logged.log = []
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=test_tool_gateway_desktop.Logged)
        patcher.start()
        self.addCleanup(patcher.stop)
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None, SimpleNamespace(noted=lambda _: []))
        self.server.character_agent.tools = SimpleNamespace(desktop=leases)
        self.server.character_agent.busy = lambda: True
        key = "run-1"
        leases.enter(key)
        return leases, key, test_tool_gateway_desktop.Logged

    def test_a_question_while_she_works_on_the_desktop_leaves_that_work_going_and_a_stop_word_ends_it(self):
        leases, key, shell = self.tasking()
        guide = MagicMock()
        leases._consent = lambda run_id, run, client, args, settle, live: (args, None, None)
        calls = (("desktop_observe", {"target": {"pid": 7}}), ("desktop_show", {"snapshot_id": "s0", "element_id": "3", "text": "x"}),
                 ("desktop_act", {"snapshot_id": "s0", "action": "press", "consequence": "none", "element_id": "3"}))
        works = lambda: [leases.call(key, name, dict(args), guide=guide).get("error", {}).get("code") for name, args in calls]  # noqa: E731
        self.assertEqual(works(), [None] * 3)
        self.assertEqual(self.say("今天几号？")[1]["side"], True)
        self.assertEqual(works(), [None] * 3)
        self.assertEqual(self.cancel()[0], 202)  # the talk key
        self.assertEqual(works(), [None] * 3)
        side = self.server.character_agent.prepare = MagicMock(side_effect=lambda *args, **options: args[2].wait(support.HANG))
        self.assertEqual(self.say("还要多久？")[0], 202)
        self.assertTrue(wait_for(lambda: side.called))
        self.assertEqual(self.say("停下"), (200, {"command": "stop"}))
        self.assertEqual(works(), ["stopped"] * 3)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def test_be_quiet_with_nothing_said_reaches_no_model(self):
        self.assertEqual(self.say("别说了"), (200, {"command": "hush"}))
        self.assertEqual((self.server.mouth.calls, self.server._live_lines), ([], set()))

    def test_only_a_reply_that_is_being_written_or_heard_counts_as_her_speaking(self):
        server = self.server
        controller = server.character_agent = ForegroundLines(server)
        speaking = lambda: server.spatial_situation()["speaking"]  # noqa: E731
        with patch("daemon.rituals_glue.WORDS_OVER", 0.3):
            _, run = self.line(FOREGROUND)
            self.assertTrue(speaking(), "a reply may begin at any moment")
            self.assertTrue(wait_for(lambda: controller.busy() and not speaking()))
            relay = server.speech = support.FakeRelay()
            with patch.object(support.FakeRelay, "busy", lambda relay: True):
                self.assertTrue(speaking())
            self.assertFalse(speaking())
            self.assertIn(run, server._live_lines)
            self.assertIs(server.speech, relay)
        controller.release.set()
        self.assertTrue(wait_for(lambda: not server._live_lines))

    def test_a_line_whose_cleanup_fails_still_frees_the_mouth(self):
        self.server.speech = None

        def failing(line_id, generation, trace_id, shown=None):
            if shown is not None:
                raise RuntimeError("window")
        self.server._text_line = failing
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server._streaming_lines, 0)

    def test_a_line_shown_only_as_text_that_fails_its_delivery_check_shows_none_of_its_text(self):
        self.server.speech = None
        self.server.mouth = support.FakeMouth(["好久", "没动了。"])
        checked = []
        # It holds before the kernel runs, and no longer at the line's delivery.
        recheck = lambda: checked.append(1) or len(checked) == 1  # noqa: E731
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）", recheck))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line" and i["data"]["line_id"] == "p-1"]
        self.assertEqual(([line["text_delta"] for line in lines if line["text_delta"]], lines[-1]["cancelled"], len(checked)),
                         ([], True, 2))


class BreezeLineTest(test_server.FeedServerCase):
    """Local and remote Breeze can speak inline sounds without showing them or saving them in history."""
    say, request = test_server.SayTest.say, test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def line(self, chunks, provider, sounds=True):
        """(the text shown, [the text of each clause sent to TTS], the reply the history keeps)."""
        relay = self.server.speech = support.FakeRelay()
        relay.engine = SimpleNamespace(provider=provider, wire_provider="x")
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"voice_inline_sounds": sounds}), encoding="utf-8")
        self.server.privacy_config = config
        rows = []
        self.server.history = history_double(rows)
        self.server.mouth = support.FakeMouth(chunks)
        conn, response = self.open_feed()
        self.start_line("你好")
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: rows))
        return ("".join(e["text_delta"] for e in events), [c[2] for c in relay.calls if c[0] == "speak"],
                rows[0]["reply"])

    def test_inline_sounds_reach_only_the_voice_while_on_under_breeze(self):
        chunks = ["[intent:greet]哈哈[笑]，你好呀管理员(la", "ugh)。今天[叹气]有点累。"]
        shown = "哈哈，你好呀管理员。今天有点累。"
        for engine in ("breeze_cpp", "breeze_api"):
            with self.subTest(provider=engine):
                self.assertEqual(self.line(chunks, engine),
                                 (shown, ["哈哈[笑]，你好呀管理员(laugh)。", "今天[叹气]有点累。"], shown))
        for engine, sounds in (("breeze_cpp", False), ("gsv_api", True)):
            with self.subTest(provider=engine, sounds=sounds):
                self.assertEqual(self.line(chunks, engine, sounds), (shown, ["哈哈，你好呀管理员。", "今天有点累。"], shown))
