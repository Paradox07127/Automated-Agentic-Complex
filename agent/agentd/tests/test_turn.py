"""What a stop, a shutdown or the user's next words end: the line, its look, its speech and her desktop work."""
import json
from pathlib import Path
import random
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist, history_double  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.providers.base import AudioChunk, EngineError  # noqa: E402
from voice.reasons_generated import UNREACHABLE  # noqa: E402
import test_capture  # noqa: E402
import test_server  # noqa: E402
import test_speech  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import wait_for  # noqa: E402
import support  # noqa: E402


class BlockedMouth(test_server.FakeMouth):
    """FakeMouth whose stream sends nothing until cancel_active aborts it, as a provider stream waits for its
    next delta."""

    def __init__(self):
        super().__init__(["这句不会说完。"])
        self.started, self.release, self.aborts, self.open = threading.Event(), threading.Event(), 0, False

    def stream(self, text, context):
        self.calls.append((text, context))
        self.open = True
        self.started.set()
        self.release.wait(5)
        self.open = False
        yield from self.chunks

    def cancel_active(self):
        """As Mouth.cancel_active: aborts the stream open now; with none open it does nothing."""
        if self.open:
            self.aborts += 1
            self.release.set()


def relay_for(case,tts_class=test_speech.FakeTTS, clock=time.monotonic, **fake):
    tts = tts_class(**fake)
    serve_in_thread(tts)
    case.addCleanup(tts.server_close)
    case.addCleanup(tts.shutdown)
    return tts, SpeechRelay(f"http://127.0.0.1:{tts.server_port}", epoch=1, character="voice_a", language="zh",
                            clock=clock)


class GatedEngine:
    """A voice whose clause streams move only when the test steps them (GatedStream). streams: speech_id -> its
    stream, in the order they were requested."""
    provider, kind, wire_provider = "gsv_remote", "remote", "remote-ws"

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
        self.given, self.fail = 0, False
        self.steps, self.idle, self.closed = threading.Semaphore(0), threading.Event(), threading.Event()

    def __iter__(self):
        return self

    def __next__(self):
        self.idle.set()
        self.steps.acquire(timeout=support.HANG)
        if self.closed.is_set() or self.given == self.CHUNKS:
            raise StopIteration
        if self.fail:
            raise EngineError(UNREACHABLE)
        self.given += 1
        return AudioChunk(bytes(2 * self.CHUNK), 48000)

    def step(self, fail=False):
        self.fail = fail
        self.idle.clear()
        self.steps.release()

    def close(self):
        self.closed.set()
        self.steps.release()
        return True


class GatedMouth(test_server.ScriptedMouth):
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
        allowed, reply = self.dispatch_allowed, []
        for chunk in [*self.script.chunks, None]:
            self.idle.set()
            while not self.steps.acquire(timeout=0.005):
                if not allowed():
                    return
            if not allowed():
                return
            if chunk is None:
                break
            reply.append(chunk)
            yield chunk
        self.usage = self.script.usage
        self.turn = [{"role": "user", "content": text}, {"role": "assistant", "content": "".join(reply)}]
        self.history.append(self.turn)
        del self.history[:-self.max_turns]


FOREGROUND = "把这周的资料整理成一份报告"


class ForegroundLines(test_server.KernelLines):
    """KernelLines whose line asking FOREGROUND is her long foreground run: its harness works (prepare holds, before
    the line's context is built) until the line is cut, or, while obey is False, until release is set; till then busy()
    and the runtime's active run name the line. calls: each cancel and cancel_sides, as (reason, line_ids)."""

    def __init__(self, server):
        super().__init__(server)
        self.obey, self.release, self.calls = True, threading.Event(), []

    def busy(self):
        return self.runtime is not None and self.runtime._active is not None

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        if text != FOREGROUND:
            return super().prepare(line_id, text, cancel, generation, source, trace, wait, refused, **options)
        self.runtime = SimpleNamespace(_active={"run_id": line_id}, close=lambda: None)
        while not self.release.wait(0.002) and not (self.obey and cancel.is_set()):
            pass
        self.runtime._active = None
        return test_server.MouthReply(test_server.FakeMouth([]), None)  # its run's answer adds nothing here

    def cancel(self, reason="turn_cancelled", *args, **kwargs):
        self.calls.append((reason, None))
        super().cancel(reason, *args, **kwargs)

    def cancel_sides(self, sides, reason):
        self.calls.append((reason, {side.line_id for side in sides}))


STOP_SEEDS = range(50)
STOP_STEPS = 40  # moves of each turn at most before it is ended
STOP_WAIT = 0.05  # seconds a stop waits for the harness here
STOPS = ("stop", "word", "barge_in", "bubble", "bubble_foreground", "bubble_old")


class StopRun:
    """One random turn of seed: her reply's 1-3 clauses (some with a gesture) written a step at a time (GatedMouth),
    each synthesized a chunk at a time (GatedEngine) and played by a renderer whose receipts arrive at once or later.
    In half the turns the reply is a side answer while her long foreground run works (ForegroundLines), whose harness
    ignores a stop in some. At random steps the user stops: by the stop route naming nothing, by saying stop, by talking
    over her, from the bubble of the reply, of the foreground run or of an old line; sometimes twice. Every confirmed
    stop is kept as a mark: the lines it ended and how far each downstream record went."""

    def __init__(self, case, seed):
        self.case, self.server, self.seed, self.rng = case, case.server, seed, random.Random(seed)
        self.side, self.obey = self.rng.random() < 0.5, self.rng.random() < 0.6
        self.tts = []
        self.engine = GatedEngine(self.tts)
        case.addCleanup(self.engine.close)
        self.relay = SpeechRelay(None, 1, "voice_a", "zh", clock=lambda: 100.0, engine=lambda _: self.engine)
        self.relay.on_event = self.server.on_speech_event
        self.relay.generation = self.server.turn_generation
        self.server.speech = self.relay
        self.chunks = [self.rng.choice(("", "[intent:explain]")) + "".join(self.rng.choice("甲乙丙丁戊己庚辛壬癸")
                       for _ in range(self.rng.randint(3, 6))) + "。" for _ in range(self.rng.randint(1, 3))]
        self.log, self.held, self.marks = [f"side={self.side} obey={self.obey}", f"chunks={self.chunks}"], [], []
        self.k = None  # characters played of the clause the renderer plays
        self.at = 0
        self.where = lambda: f"seed {self.seed}: {self.log}"

    def say(self, text):
        status, body = self.case.request("POST", "/say", {"text": text, "source": "text"})
        self.case.assertEqual(status, 202, body)
        return body["line_id"], next(c for c in tuple(self.server._live_lines) if c.line_id == body["line_id"])

    def check(self, old):
        mouth, controller = self.server.mouth, self.server.character_agent
        mouth.gated, mouth.script.chunks = True, self.chunks
        mouth.idle.clear()
        controller.obey, controller.calls = self.obey, []
        controller.release.clear()
        self.foreground = None
        if self.side:
            self.foreground = self.say(FOREGROUND)
            self.case.assertTrue(wait_for(controller.busy, step=0.001), self.where())
        self.reply = self.say(f"第{self.seed}个问题")
        self.old = old
        try:
            self.settle()
            for _ in range(STOP_STEPS):
                moves = self.moves()
                if not moves:
                    break
                name, move = self.rng.choice(moves)
                self.log.append(name)
                move()
                self.settle()
        finally:
            self.end()
        for mark in self.marks:
            self.silent_since(*mark)
        return self.reply[0]

    def moves(self):
        moves, mouth = [], self.server.mouth
        if self.live(self.reply) and mouth.idle.is_set():
            moves.append(("write", mouth.step))
        stream = self.synthesizing()
        if stream is not None:
            moves.append(("synthesize", stream.step))
        clauses = self.clauses()
        if self.at < len(clauses) and all(c["speech_id"] in self.engine.streams for c in clauses[:self.at + 1]):
            clause, audio = clauses[self.at], self.audio(clauses[self.at]["speech_id"])
            if clause["state"] == "cancelled" or self.relay.was_cut(self.utterance):
                pass  # the renderer plays nothing of a cut line
            elif self.k is None and audio[0]:
                moves.append(("start", self.start))
            elif self.k is not None and self.k < len(clause["text"]) and audio[1] is not None:
                moves.append(("play", self.play))
            elif self.k is not None and audio[1] is not None:
                moves.append(("finish", self.finish))
        if self.held and self.rng.random() < 0.3:
            moves.append(("late", lambda: self.deliver(self.held.pop(self.rng.randrange(len(self.held))))))
        if self.rng.random() < 0.12:
            moves.append(("stop", self.stop))
        if self.foreground is not None and not self.obey and self.server.character_agent.busy() \
                and self.rng.random() < 0.05:
            moves.append(("harness_ends", self.server.character_agent.release.set))
        return moves

    def start(self):
        self.k = 0
        self.send(self.clauses()[self.at]["speech_id"], "started", 0)

    def play(self):
        self.k += 1
        if self.rng.random() < 0.3:
            self.send(self.clauses()[self.at]["speech_id"], "resumed", self.k * 1000)

    def finish(self):
        clause = self.clauses()[self.at]
        self.send(clause["speech_id"], "ended", self.audio(clause["speech_id"])[1])
        self.at, self.k = self.at + 1, None

    def send(self, speech_id, state, sample):
        held = self.rng.random() < 0.3
        self.log.append(f"{state}:{'held' if held else 'now'}")
        if held:
            self.held.append((speech_id, state, sample))
        else:
            self.deliver((speech_id, state, sample))

    def deliver(self, receipt):
        speech_id, state, sample = receipt
        body = {"speech_id": speech_id, "clause_id": None, "state": state, "sample": sample, "rate": 48000}
        self.case.assertEqual(self.case.request("POST", "/speech/playback", body)[0], 200, self.where())

    def stop(self, kind=None):
        """One stop (kind: the same one again), its answer checked against which lines it ends and which it spares."""
        controller, server = self.server.character_agent, self.server
        kind = kind or self.rng.choice(STOPS)
        if kind == "word" and not (server.busy() or server._live_lines):
            kind = "stop"  # with nothing going on, saying stop is a new turn
        if kind == "bubble_old" and self.old is None or kind == "bubble_foreground" and self.foreground is None:
            kind = "bubble"
        if self.log[-1] == "stop":
            self.log.pop()
        self.log.append(f"stop:{kind}")
        working = controller.busy()
        voiced = server._voiced is not None and server._voiced[0] == self.reply[0] and self.relay.busy()
        named = {"bubble": self.reply, "bubble_foreground": self.foreground, "bubble_old": (self.old, None)}.get(kind)
        spared = self.live(self.foreground)  # until ends below says otherwise
        # her harness, ignoring a stop, still works
        runs = working and not self.obey and self.foreground is not None and self.foreground[1] in server._live_lines
        if named is self.foreground and runs and self.foreground[1].is_set():
            ends, expect = {self.foreground}, (409, "not_stopped")  # a stop repeated while it still runs
        elif named is not None and not (self.live(named) or named is self.reply and voiced):
            ends, expect = set(), (409, "stale_line")
        else:
            if not working:
                keep = False
            elif kind == "barge_in":
                keep = True  # talking over her spares her run
            elif named is not None:
                keep = named is not self.foreground
            else:
                keep = self.side and self.live(self.reply)  # a stop naming nothing spares it for a side answer
            ends = {self.reply} | (set() if keep or self.foreground is None else {self.foreground})
            if self.foreground in ends and runs:
                expect = (409, "not_stopped")
            else:
                expect = (200 if kind == "word" else 202, None)
        mark = (ends, server.feed.seq, len(self.tts), self.relay.lines.seq, server.registry.intent_seq)
        calls = len(controller.calls)
        if kind == "word":
            answer = self.case.request("POST", "/say", {"text": "停下", "source": "text"})
        else:
            body = {"reason": "barge_in" if kind == "barge_in" else "client_cancel"}
            if named is not None:
                body["line_id"] = named[0]
            answer = self.case.request("POST", "/turn/cancel", body)
        self.log.append(f"answer:{answer[0]}")
        self.case.assertEqual((answer[0], answer[1].get("error")), expect, self.where())
        spared = spared and self.foreground not in ends
        if expect[1] == "not_stopped":
            self.case.assertTrue(controller.busy(), self.where())  # said so only while her run goes on
            if self.rng.random() < 0.5:
                self.log.append("again")
                self.stop(kind)
        if expect[0] >= 300:
            return
        self.marks.append(mark)
        self.case.assertFalse(self.relay.busy(), self.where())
        cut = {reason for reason, _ in controller.calls[calls:]}
        if spared:
            self.case.assertNotIn("turn_cancelled", cut, self.where())  # her run goes on
            self.case.assertFalse(self.foreground[1].is_set(), self.where())
        if self.foreground in ends:
            self.case.assertTrue(self.foreground[1].is_set(), self.where())

    def silent_since(self, ends, feed_seq, tts, relay_seq, intents):
        """Nothing new from the lines a confirmed stop ended: no text, no speech asked of the voice or sent to the
        renderer (but the end of a stream it cut), no gesture."""
        ids = {line_id for line_id, _ in ends}
        texts = [i["data"] for i in self.server.feed.since(feed_seq)
                 if i["event"] == "line" and i["data"]["line_id"] in ids and (i["data"]["text_delta"] or i["data"]["intents"])]
        lines = [i["data"]["event"] for i in self.relay.lines.since(relay_seq)
                 if i["data"]["turn_id"] in ids and i["data"]["event"] != "cancelled"]
        asked = [text for turn, text in self.tts[tts:] if turn in ids]
        gestures = [e for e in self.server.registry.intents_since(intents)
                    if e.get("event") == "clause_intent" and e.get("line_id") in ids]
        self.case.assertEqual((texts, asked, lines, gestures), ([], [], [], []), self.where())

    def end(self):
        """The turn runs out: the reply is written to its end unless cut, her run ends, every late receipt arrives."""
        mouth, controller = self.server.mouth, self.server.character_agent
        controller.release.set()
        while self.live(self.reply) and not self.reply[1].is_set():
            if mouth.idle.is_set():
                mouth.step()
            self.settle()
        while self.held:
            self.deliver(self.held.pop())
        self.case.assertTrue(wait_for(lambda: not self.server._live_lines, step=0.001), self.where())

    def live(self, line):
        return line is not None and line[1] in self.server._live_lines and not line[1].is_set()

    @property
    def utterance(self):
        voiced = self.server._voiced
        if getattr(self, "_utterance", None) is None and voiced is not None and voiced[0] == self.reply[0]:
            self._utterance = voiced[1]
        return getattr(self, "_utterance", None)

    def clauses(self):
        return self.relay.utterance(self.utterance) if self.utterance is not None else ()

    def synthesizing(self):
        clause = next((c for c in self.clauses() if c["state"] is None), None)
        stream = clause and self.engine.streams.get(clause["speech_id"])
        return stream if stream is not None and stream.idle.is_set() else None

    def audio(self, speech_id):
        got, total = 0, None
        for item in self.relay.lines.since(0):
            line = item["data"]
            if line["speech_id"] == speech_id:
                got += line["samples"] if line["event"] == "audio" else 0
                total = line["total_samples"] if line["event"] == "complete" else total
        return got, total

    def settle(self):
        """Until every thread of the turn waits for the test: the reply's model for its next step, the voice for its
        next chunk, her run's harness for its end; a line a stop cut is gone."""
        def quiet():
            controller = self.server.character_agent
            if controller.release.is_set() and controller.busy():
                return False
            if any(c.is_set() and not (self.foreground and c is self.foreground[1] and controller.busy())
                   for c in tuple(self.server._live_lines)):
                return False
            if self.live(self.reply) and not self.server.mouth.idle.is_set():
                return False
            return next((c for c in self.clauses() if c["state"] is None), None) is None or self.synthesizing()
        self.case.assertTrue(wait_for(quiet, step=0.001), self.where())


class TurnTest(test_server.FeedServerCase):
    request = test_server.SayTest.request
    say = test_server.SayTest.say
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.mouth = test_server.FakeMouth(["[intent:greet]好。"])
        self.server.character_agent = test_server.KernelLines(self.server)

    def cancel(self, **body):
        return self.request("POST", "/turn/cancel", {"reason": "barge_in", **body})

    def test_after_a_confirmed_stop_nothing_more_of_what_it_ended_comes_and_a_stop_not_honoured_says_so(self):
        """Random but repeatable turns (StopRun), each stop arriving in whatever state the reply, its voice and her
        run are in. A stop is confirmed (2xx), refused as naming no live line (stale_line), or answered not_stopped
        exactly when it ends her foreground run and its harness ignores the interrupt, which then still runs. After a
        confirmed stop her voice is idle and the lines it ended send no more text, gesture, request to the voice or
        speech to the renderer (only the end of a stream it cut). Talking over her, a stop from the bubble of a side
        answer, or one naming nothing while a side answer is written, spares her run; one naming her run ends it."""
        self.server.mouth = GatedMouth(test_server.Script(), character="aster")
        self.server.character_agent = ForegroundLines(self.server)
        self.server.speech_readers = 1
        old = None
        with patch("daemon.speech_control.STOP_WAIT", STOP_WAIT):
            for seed in STOP_SEEDS:
                with self.subTest(seed=seed):
                    old = StopRun(self, seed).check(old)

    def test_shutdown_settles_pending_look_without_starting_model(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: test_capture.CODE, None,
            vision=test_capture.FakeVision())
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
        self.assertEqual(self.server.say("你好"), (503, {"error": "shutting_down"}))
        self.assertFalse(self.server.start_line("late-proactive", "你好"))
        self.assertEqual(self.server.mouth.calls, [])

    def test_deny_with_two_pending_approvals_asks_which_one(self):
        self.server.broker.pending = lambda: [{"request_id": "a", "generation": 1}, {"request_id": "b", "generation": 1}]
        self.assertEqual(self.say("拒绝"), (409, {"error": "ambiguous_approval"}))

    def tasking(self):
        """Her run run-1 works (each new input is a side line) with real leases over test_desktop_guide's client."""
        from unittest.mock import patch
        from tool_gateway.desktop import DesktopLeases
        from tool_gateway.gateway import SessionKey
        import test_desktop_guide
        test_desktop_guide.Logged.log = []
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=test_desktop_guide.Logged)
        patcher.start()
        self.addCleanup(patcher.stop)
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        self.server.character_agent.tools = SimpleNamespace(desktop=leases)
        self.server.character_agent.busy = lambda: True
        key = SessionKey("character", "run-1", "conv-1")
        leases.enter(key)
        return leases, key, test_desktop_guide.Logged

    def test_the_users_next_turn_ends_her_own_wait_for_their_step_and_the_act_she_is_about_to_send(self):
        from character.guide import Guide
        from tool_gateway.gateway import SessionKey
        leases, key, shell = self.tasking()
        guide, done = Guide(lambda event, data: None), []
        wait = {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}
        waiting = threading.Thread(target=lambda: done.append(leases.call(key, "desktop_wait_user", wait, guide=guide)),
                                   daemon=True)
        waiting.start()
        self.assertTrue(wait_for(lambda: guide._pressed))
        self.assertEqual(self.say("算了，先不弄了")[0], 202)
        waiting.join(1)
        self.assertEqual(done, [{"outcome": "stopped"}])
        leases.release("run-1", "run_end")
        key = SessionKey("character", "run-2", "conv-1")
        leases.enter(key)
        going = threading.Event()

        class Going:
            def before_act(self, snapshot_id, element_id=None, client=None, point=None, is_current=lambda: True):
                going.set()
                deadline = time.monotonic() + 3
                while is_current() and time.monotonic() < deadline:
                    time.sleep(0.01)

            def after_act(self, ran=True):
                pass
        act = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
        acting = threading.Thread(target=lambda: done.append(leases.call(key, "desktop_act", act, guide=Going())),
                                  daemon=True)
        acting.start()
        self.assertTrue(going.wait(2))
        shell.log = []
        self.assertEqual(self.say("等一下，我自己来")[0], 202)
        acting.join(1)
        self.assertEqual(done[-1]["error"]["code"], "stopped")
        self.assertNotIn("desktop_act", shell.log)

    def test_the_users_next_turn_refuses_the_next_act_of_her_desktop_task(self):
        leases, key, shell = self.tasking()
        act = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
        with leases.task("run-1"):
            self.assertNotIn("error", leases.computer_call(key, "desktop_act", act, timeout=60))
            self.assertEqual(self.say("等一下，我自己来")[0], 202)
            self.assertEqual(leases.computer_call(key, "desktop_act", act, timeout=60)["error"]["code"], "stopped")
        self.assertEqual([method for method in shell.log if method != "desktop_cancel"], ["desktop_act"])

    def test_a_line_whose_cleanup_fails_still_frees_the_mouth(self):
        def failing():
            raise RuntimeError("window")
        self.server._window_changed = failing
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server._streaming_lines, 0)

    def blocked_line(self):
        """A line said whose model stream waits for its next delta; its BlockedMouth."""
        mouth = self.server.mouth = BlockedMouth()
        self.addCleanup(mouth.release.set)
        self.assertEqual(self.say("说个长的")[0], 202)
        self.assertTrue(mouth.started.wait(2))
        return mouth

    def test_stop_command_aborts_the_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.say("停下")[0], 200)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._mouth_lock.locked(), 1))

    def test_a_line_shown_only_as_text_that_fails_its_delivery_check_shows_none_of_its_text(self):
        self.server.speech = None
        self.server.mouth = test_server.FakeMouth(["好久", "没动了。"])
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
        relay = self.server.speech = test_server.FakeRelay()
        relay.engine = SimpleNamespace(provider=provider, wire_provider="x")
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"voice_inline_sounds": sounds}), encoding="utf-8")
        self.server.privacy_config = config
        rows = []
        self.server.history = history_double(rows)
        self.server.mouth = test_server.FakeMouth(chunks)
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
        for engine, sounds in (("breeze_cpp", False), ("gsv_remote", True)):
            with self.subTest(provider=engine, sounds=sounds):
                self.assertEqual(self.line(chunks, engine, sounds), (shown, ["哈哈，你好呀管理员。", "今天有点累。"], shown))


if __name__ == "__main__":
    unittest.main()
