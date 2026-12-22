"""One turn_generation runs through the line, the look and the speech; a newer turn drops older results."""
import base64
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

import c1  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist, history_double  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.providers.base import AudioChunk, EngineError  # noqa: E402
from voice.reasons_generated import UNREACHABLE  # noqa: E402
from voice.providers.gsv_cpp_proc import STARTING, STOPPED, GsvCppStatus  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402
from infra import plugins  # noqa: E402
from live import provider  # noqa: E402
import test_capture  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402
import test_server  # noqa: E402
import test_speech  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import wait_for  # noqa: E402
import support  # noqa: E402


class GatedTTS(test_speech.FakeTTS):
    """FakeTTS that sends nothing until the test sets its gate."""

    def __init__(self, **fake):
        super().__init__(**fake)
        self.gate = threading.Event()
        self.RequestHandlerClass = _GatedHandler


class _GatedHandler(test_speech._TTSHandler):
    def do_POST(self):
        self.server.gate.wait(5)
        super().do_POST()


class TimedTTS(test_speech.FakeTTS):
    """FakeTTS that notes when each request arrives."""

    def __init__(self, **fake):
        super().__init__(**fake)
        self.times = []
        self.RequestHandlerClass = _TimedHandler


class _TimedHandler(test_speech._TTSHandler):
    def do_POST(self):
        self.server.times.append(time.monotonic())
        super().do_POST()


class TimedMouth(test_server.FakeMouth):
    """FakeMouth that notes when each delta goes out."""

    def stream(self, text, context):
        self.times = []
        for chunk in super().stream(text, context):
            self.times.append(time.monotonic())
            yield chunk


class FlipMouth(test_server.FakeMouth):
    """FakeMouth that calls before_first as its stream starts, after the line's claim and before its first delta."""

    def __init__(self, chunks, before_first):
        super().__init__(chunks)
        self.before_first = before_first

    def stream(self, text, context):
        self.before_first()
        yield from super().stream(text, context)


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


class StoppedProcesses:
    """A GsvCppProcesses double, stopped until start(), which adds "start" to order; it never turns ready."""

    def __init__(self, order):
        self.order, self.state = order, STOPPED

    def start(self):
        self.order.append("start")
        self.state = STARTING

    def stop(self):
        self.state = STOPPED

    close = stop

    def status(self):
        return GsvCppStatus(self.state, None, None, None, None, None, None)


class OrderedRelay(test_server.FakeRelay):
    """FakeRelay that adds "clause" to order per clause; a local voice's relay names her package."""
    character, package = "voice_a", None

    def __init__(self, order):
        super().__init__()
        self.order = order

    def add_clause(self, utterance_id, text, text_language=None, *, emotion=None):
        self.order.append("clause")
        return super().add_clause(utterance_id, text, text_language, emotion=emotion)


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


LINE_SEEDS = range(20)
LINE_STEPS = 30  # moves of each run at most before it is drained


class LaneMouth(test_server.ScriptedMouth):
    """A ScriptedMouth whose each stream writes replies[text] a chunk at a time: each chunk and then its end only on a
    step of that stream's own gate. open: the gates of the streams still writing; a gate's idle is set while its stream
    waits for a step. A stream whose line went stale ends at that wait."""

    def __init__(self, **options):
        super().__init__(test_server.Script(), **options)
        self.replies, self.open = {}, []

    @staticmethod
    def step(gate):
        gate.idle.clear()
        gate.steps.release()

    def stream(self, text, context):
        allowed, reply = self.dispatch_allowed, []
        gate = SimpleNamespace(steps=threading.Semaphore(0), idle=threading.Event())
        self.open.append(gate)
        try:
            for chunk in [*self.replies.get(text, ()), None]:
                gate.idle.set()
                while not gate.steps.acquire(timeout=0.005):
                    if not allowed():
                        return
                if not allowed() or chunk is None:
                    break
                reply.append(chunk)
                yield chunk
        finally:
            self.open.remove(gate)
        if not allowed():
            return
        self.usage = self.script.usage
        self.turn = [{"role": "user", "content": text}, {"role": "assistant", "content": "".join(reply)}]
        self.history.append(self.turn)
        del self.history[:-self.max_turns]


class WorkingLines(ForegroundLines):
    """ForegroundLines whose foreground run, once its harness is done, streams its answer through the server's mouth."""

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        reply = super().prepare(line_id, text, cancel, generation, source, trace, wait, refused, **options)
        return test_server.MouthReply(self.server.mouth, None) if text == FOREGROUND else reply


class OneAtATimeEngine(GatedEngine):
    """GatedEngine noting in overlaps each clause requested while the stream of an earlier one was not over."""

    def __init__(self):
        super().__init__()
        self.relay, self.overlaps = None, []

    def synthesize_clause(self, request):
        speeches = self.relay._speeches
        busy = [sid for sid in tuple(self.streams) if sid in speeches and not speeches[sid].done.is_set()]
        if busy:
            self.overlaps.append((request.ids["speech_id"], busy))
        return super().synthesize_clause(request)


class LineRun:
    """One random run of seed over her mouth. The user says lines, which are side answers while her foreground run
    works and otherwise cut the line before; her foreground run's answer streams once its harness ends; proactive lines
    claim an idle mouth; P0 announcements cut in; the user stops her. Each reply is written a chunk at a time
    (LaneMouth), each clause synthesized a chunk at a time (OneAtATimeEngine) and played by receipts, in whatever order
    the seed picks. published: the server feed's (event, data), as they went out."""

    def __init__(self, case, seed, published):
        self.case, self.server, self.seed, self.rng = case, case.server, seed, random.Random(seed)
        self.published, self.first = published, len(published)
        self.engine = OneAtATimeEngine()
        case.addCleanup(self.engine.close)
        self.relay = SpeechRelay(None, 1, "voice_a", "zh", clock=lambda: 100.0, engine=lambda _: self.engine)
        self.engine.relay = self.relay
        self.relay.on_event = self.server.on_speech_event
        self.relay.generation = self.server.turn_generation
        self.server.speech = self.relay
        self.log, self.count, self.foreground_cut = [], 0, None
        self.where = lambda: f"seed {self.seed}: {self.log}"

    def reply(self, text):
        self.count += 1
        self.server.mouth.replies[text] = [self.rng.choice(("", "[intent:explain]")) + "".join(
            self.rng.choice("甲乙丙丁戊己庚辛壬癸") for _ in range(self.rng.randint(2, 5))) + self.rng.choice("，。")
            for _ in range(self.rng.randint(1, 3))]
        return text

    def run(self):
        controller = self.server.character_agent
        controller.release.set()
        try:
            for _ in range(LINE_STEPS):
                name, move = self.rng.choice(self.moves())
                self.log.append(name)
                move()
                self.settle()
        finally:
            self.drain()
        self.check()

    def moves(self):
        server, controller = self.server, self.server.character_agent
        moves = [("say", self.say), ("stop", self.stop)] if self.rng.random() < 0.3 else []
        if self.rng.random() < 0.5:
            moves.append(("proactive", self.proactive))
        # a P0 announcement between a proactive line's claim and its first clause is the one rarely reached otherwise
        if self.rng.random() < 0.15 or self.unvoiced_proactive():
            moves.append(("announce", self.announce))
        if not controller.busy() and self.rng.random() < 0.2:
            moves.append(("foreground", self.foreground))
        if controller.busy() and not controller.release.is_set() and self.rng.random() < 0.2:
            moves.append(("harness_ends", controller.release.set))
        gates = [gate for gate in tuple(server.mouth.open) if gate.idle.is_set()]
        if gates:
            moves.append(("write", lambda: LaneMouth.step(self.rng.choice(gates))))
        streams = self.synthesizing()
        if streams:
            moves.append(("synthesize", lambda: self.rng.choice(streams).step()))
        heard = self.playable()
        if heard:
            moves.append(("play", lambda: self.play(*self.rng.choice(heard))))
        return moves or [("say", self.say)]

    def unvoiced_proactive(self):
        """Whether a proactive line is live and its utterance not begun."""
        begun = {utterance.turn_id for utterance in tuple(self.relay._utterances.values())}
        return any(cancel.line_id.startswith("p-") and cancel.line_id not in begun
                   for cancel in tuple(self.server._live_lines))

    def say(self, text=None):
        text = self.reply(text or f"第{self.seed}-{self.count}句")
        status, body = self.case.request("POST", "/say", {"text": text, "source": "text"})
        self.case.assertEqual(status, 202, self.where())
        return next((c for c in tuple(self.server._live_lines) if c.line_id == body["line_id"]), None)

    def foreground(self):
        controller = self.server.character_agent
        controller.release.clear()
        self.foreground_cut = self.say(FOREGROUND)
        self.case.assertTrue(wait_for(controller.busy, step=0.001), self.where())

    def proactive(self):
        line_id = f"p-{self.seed}-{self.count}"
        self.log.append(f"claimed:{self.server.claim_line(line_id, self.reply('（主动搭话）' + line_id))}")

    def announce(self):
        self.server.announce({"ts": 1.0, "level": "P0", "kind": "reminder_due", "headline": f"提醒{self.count}",
                              "project": None, "session_id": None, "detail": None})
        self.count += 1

    def stop(self):
        reason = self.rng.choice(("client_cancel", "barge_in"))
        self.log.append(f"answer:{self.case.request('POST', '/turn/cancel', {'reason': reason})[0]}")

    def synthesizing(self):
        speeches = self.relay._speeches
        return [stream for sid, stream in tuple(self.engine.streams.items()) if stream.idle.is_set()
                and not stream.closed.is_set() and sid in speeches and not speeches[sid].done.is_set()]

    def playable(self):
        """(speech_id, state) of the receipt the renderer sends next for each utterance: the first of its clauses not
        played out starts, then ends, once its stream is complete; a clause cut before it ends its utterance's play."""
        heard = []
        for utterance_id in tuple(self.relay._utterances):
            for clause in self.relay.utterance(utterance_id):
                if clause["played"] == "ended":
                    continue
                if clause["state"] == "ready":
                    heard.append((clause["speech_id"], "ended" if clause["played"] == "started" else "started"))
                break
        return heard

    def play(self, speech_id, state):
        body = {"speech_id": speech_id, "clause_id": None, "state": state, "rate": 48000,
                "sample": GatedStream.CHUNKS * GatedStream.CHUNK if state == "ended" else 0}
        self.log.append(state)
        self.case.assertEqual(self.case.request("POST", "/speech/playback", body)[0], 200, self.where())

    def settle(self):
        """Until every live line waits for the test (its reply's next step, the line delivering before it, her
        foreground run's harness) and every utterance's worker waits for its stream's next step, its next clause or the
        utterance before it."""
        server, controller = self.server, self.server.character_agent

        def parked(utterance):
            if utterance.finished.is_set():
                return True
            streams = [self.engine.streams.get(c.speech_id) for c in utterance.clauses if not c.done.is_set()]
            if any(streams):
                return all(s is not None and s.idle.is_set() and not s.closed.is_set() for s in streams if s)
            if utterance.queue and not any(c.speech_id in self.engine.streams for c in utterance.clauses):
                return any(other is not utterance and not other.finished.is_set()
                           for other in tuple(self.relay._utterances.values()))
            return not utterance.queue and not utterance.closed and utterance.stopped is None

        def quiet():
            holding = controller.busy() and not controller.release.is_set() \
                and self.foreground_cut is not None and not self.foreground_cut.is_set()
            waiting = sum(gate.idle.is_set() for gate in tuple(server.mouth.open)) + len(server._mouth_cv._waiters)
            return waiting + holding == len(server._live_lines) \
                and all(parked(u) for u in tuple(self.relay._utterances.values()))
        self.case.assertTrue(wait_for(quiet, step=0.001), self.where())
        self.case.assertLessEqual(server._streaming_lines, 1, self.where())

    def drain(self):
        """Her harness ends and every reply is written to its end."""
        self.server.character_agent.release.set()
        for _ in range(200):
            if not self.server._live_lines:
                break
            for gate in tuple(self.server.mouth.open):
                if gate.idle.is_set():
                    LaneMouth.step(gate)
            self.settle()
        self.case.assertEqual(self.server._live_lines, set(), self.where())

    def check(self):
        """Lines and speech went out one at a time: a line shows or gestures nothing from its first text until its final
        item while another does; a clause is requested only once every earlier clause's stream is over; the renderer
        gets each clause's stream whole and in one piece, and an utterance's clauses after every clause of the one
        before."""
        spans = {}  # line_id -> [index of its first text or gesture, index of its final item]
        for at, (event, data) in enumerate(self.published[self.first:]):
            if event != "line":
                continue
            if data["text_delta"] or data["intents"]:
                spans.setdefault(data["line_id"], [at, None])
            if data["final"] and data["line_id"] in spans and spans[data["line_id"]][1] is None:
                spans[data["line_id"]][1] = at
        order = sorted(spans.items(), key=lambda span: span[1][0])
        overlapping = [(a, b) for (a, (_, end)), (b, (start, _)) in zip(order, order[1:]) if end is None or end > start]
        self.case.assertEqual(overlapping, [], self.where())
        self.case.assertEqual(self.engine.overlaps, [], self.where())
        streaming, utterances, interleaved = None, [], []
        for item in self.relay.lines.since(0):
            line = item["data"]
            utterance = self.relay.utterance_of(line["speech_id"])
            if line["event"] == "speech.begin":
                if streaming is not None:
                    interleaved.append((streaming, line["speech_id"]))
                streaming = line["speech_id"]
                if utterances[-1:] != [utterance]:
                    if utterance in utterances:
                        interleaved.append((utterances[-1], utterance))
                    utterances.append(utterance)
            elif line["speech_id"] != streaming:
                interleaved.append((streaming, line["speech_id"], line["event"]))
            elif line["event"] in ("complete", "cancelled"):
                streaming = None
        self.case.assertEqual(interleaved, [], self.where())


class TurnTest(test_server.FeedServerCase):
    request = test_server.SayTest.request
    say = test_server.SayTest.say
    lines_until_final = test_server.SayTest.lines_until_final
    collect = test_speech.SpeechRelayTest.collect

    def setUp(self):
        super().setUp()
        self.server.mouth = test_server.FakeMouth(["[intent:greet]好。"])
        self.server.character_agent = test_server.KernelLines(self.server)

    def cancel(self, **body):
        return self.request("POST", "/turn/cancel", {"reason": "barge_in", **body})

    def relay_events(self, relay):
        return [item["data"]["event"] for item in relay.lines.since(0)]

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

    def test_whatever_comes_in_whatever_order_one_line_and_one_clause_go_out_at_a_time(self):
        """Random but repeatable runs (LineRun): lines the user says, side answers while her run works, her run's
        answer, proactive lines, P0 announcements, stops, and the reply's text, its synthesis and its playback moving in
        any order. At every point at most one line delivers; the feed, the voice and the renderer each get one line's
        and one clause's output at a time."""
        self.server.mouth = LaneMouth(character="aster")
        self.server.character_agent = WorkingLines(self.server)
        self.server.speech_readers = 1
        published, publish = [], self.server.feed.publish
        self.server.feed.publish = lambda event, data: (published.append((event, data)), publish(event, data))[1]
        # a side answer whose speech before it still plays has waited its longest
        with patch("daemon.turns.SIDE_SPEECH_WAIT", 0.0):
            for seed in LINE_SEEDS:
                with self.subTest(seed=seed):
                    LineRun(self, seed, published).run()

    def test_late_observation_is_refused_and_the_line_calls_no_model(self):
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
                                             lambda: test_capture.CODE, None, vision=test_capture.FakeVision())
        conn, response = self.open_feed()
        status, said = self.request("POST", "/say", {"text": "看一下", "look": True})
        self.assertEqual((status, said["command"]), (202, "look"))
        [request] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["observation"], cut["cancelled"]["line"]), (202, True, True))
        image = base64.b64encode(test_capture.png()).decode()
        self.assertEqual(self.request("POST", "/context/image", {"request_id": request["request_id"],
                                                                 "window_id": 2, "png_base64": image})[0], 404)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertEqual(self.server.mouth.calls, [])
        record = self.server.capture.observation(request["request_id"])
        self.assertEqual((record["status"], record["reason"]), ("cancelled", "turn_cancelled"))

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

    def test_stale_cancel_leaves_the_new_turn_alone(self):
        self.server.mouth = test_server.FakeMouth(["一", "二。"], delay=0.05)
        self.server.speech = test_server.FakeRelay()
        conn, response = self.open_feed()
        first = self.start_line("一")
        self.lines_until_final(response)
        second = self.start_line("二")
        self.assertEqual(second["generation"], first["generation"] + 1)
        self.assertEqual(self.cancel(generation=first["generation"]),
                         (409, {"error": "stale_generation", "generation": second["generation"]}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["line_id"], events[-1]["cancelled"]), (second["line_id"], False))
        self.assertTrue(wait_for(lambda: ("speak", second["line_id"], "一二。") in self.server.speech.calls))

    def test_regular_say_and_voice_never_enter_the_collaboration_session(self):
        opened = []
        registered = patch.dict(provider.PROVIDERS, {"scripted": lambda config: opened.append(ScriptedSession(config))
                                                     or opened[-1]})
        registered.start()
        self.addCleanup(registered.stop)
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"live_provider": "scripted"}), encoding="utf-8")
        self.server.privacy_config = str(config)
        accepted = lambda: [i for i in self.server.feed.since(0) if i["event"] == "turn_accepted"]  # noqa: E731
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.live.start()[0], 200)
        self.addCleanup(self.server.live.stop)
        self.assertEqual(self.say("这个按钮是干什么的")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.say("帮我操作，打印", source="voice")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(opened[0].texts, [])
        self.assertTrue(self.server.live.state()["on"])
        self.assertEqual(len(accepted()), 3)

    def test_a_plug_in_action_s_line_names_its_plug_in_when_accepted(self):
        self.assertEqual(self.server.say("翻译", remember=False, plugin="alice.t.translate")[0], 202)
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        accepted = [i["data"] for i in self.server.feed.since(0) if i["event"] == "turn_accepted"]
        self.assertEqual([a.get("plugin") for a in accepted], ["alice.t.translate", None])

    def test_a_refused_say_leaves_the_announcements_and_the_line_it_answers_alone(self):
        server, said = self.server, []
        server.proactive = SimpleNamespace(said=lambda reply_to: said.append(reply_to), reset=lambda: None)
        reply_to = {"kind": "thought", "id": "t1"}
        mouth, history = server.mouth, server.history
        refusals = {"plugin_off": (lambda: patch.dict(plugins.resolved, screen_reading=False), {"look": True}),
                    "no_llm": (lambda: patch.object(server, "mouth", None), {}),
                    "conversation_not_active": (lambda: patch.object(
                        server, "history", SimpleNamespace(conversations=SimpleNamespace(active="c-now"))),
                        {"conversation_id": "c-old"})}
        for error, (refusing, extra) in refusals.items():
            with self.subTest(error), refusing():
                server._announce_slots["s1"] = (0.0, 1, "任务完成", "session_done", "P2", False)
                self.assertEqual(server.say("好", reply_to=reply_to, **extra)[1]["error"], error)
                self.assertEqual((list(server._announce_slots), said), (["s1"], []))
        self.assertEqual((server.mouth, server.history), (mouth, history))
        self.assertEqual(server.say("好", reply_to=reply_to)[0], 202)  # control
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertEqual((server._announce_slots, said), ({}, [reply_to]))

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

    def test_first_clause_goes_to_tts_while_the_model_still_streams(self):
        tts, relay = relay_for(self, tts_class=TimedTTS)
        self.server.speech = relay
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.4)
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2 and not self.server._live_lines))
        self.assertLess(tts.times[0], self.server.mouth.times[-1])
        self.assertEqual([b["text"] for _, b in tts.bodies], ["你来了，管理员。", "今天的测试都过了。"])
        self.assertEqual({b["turn_id"] for _, b in tts.bodies}, {self.server._turn_trace["turn_id"]})
        # Control: a muted line sends nothing.
        self.assertEqual(self.say("静音")[0], 200)
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.1)
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: self.server.mouth.calls and not self.server._live_lines))
        self.assertEqual(len(tts.bodies), 2)

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def test_mute_and_hiding_tell_events_the_utterance_they_cut(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        muted = self.server._voiced[1]
        self.assertEqual(self.say("静音")[0], 200)
        self.assertEqual(self.say("取消静音")[0], 200)
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: self.relay_events(relay).count("speech.begin") == 2))
        hidden = self.server._voiced[1]
        self.server.set_avatar(False, "user")
        self.assertEqual([(e["reason"], e["utterance_id"]) for e in self.speech_cancelled()],
                         [("client_cancel", muted), ("client_cancel", hidden)])
        self.assertNotIn(None, (muted, hidden))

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

    def test_character_switch_aborts_the_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.server.prepare_switch("birch")[0], 200)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._mouth_lock.locked(), 1))

    def local_voice(self):
        """A local engine's EngineVoice on stopped processes, as server.voice and its relay as server.speech; the list
        it returns gets "start" when the processes start, "warm" when the warm-up line runs and "clause" per clause."""
        order = []
        processes = StoppedProcesses(order)
        relay = OrderedRelay(order)
        relay.engine = SimpleNamespace(provider="gsv_cpp", wire_provider="local-gsv", warm=lambda *voice: order.append("warm"))
        voice = EngineVoice(relay, base=SimpleNamespace(state=lambda: SimpleNamespace(name="ready")),
                            processes=processes)
        self.addCleanup(voice.close)
        self.server.voice, self.server.speech = voice, relay
        return order

    def test_a_turn_with_her_voice_off_starts_no_engine(self):
        order = self.local_voice()
        self.server.character_voice_enabled = False
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(order, [])

    def test_a_proactive_line_that_fails_its_delivery_check_is_never_voiced(self):
        tts, relay = relay_for(self)
        self.server.speech = relay
        rows = []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row), conversations=SimpleNamespace(active=None))
        for holds in (False, True):
            with self.subTest(holds=holds):
                still, checked, sent = [True], [], len(tts.bodies)
                self.server.mouth = FlipMouth(["好久", "没动了。"], lambda: still.__setitem__(0, holds))
                recheck = lambda: checked.append(still[0]) or still[0]
                line_id = f"p-{holds}"
                self.assertTrue(self.server.claim_line(line_id, "（主动搭话）", recheck))
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
                time.sleep(0.2)  # a clause sent to TTS would have arrived by now
                self.assertEqual(checked, [True, holds])  # before the kernel runs, then before its first text
                lines = [i["data"] for i in self.server.feed.since(0)
                         if i["event"] == "line" and i["data"]["line_id"] == line_id]
                self.assertEqual((lines[-1]["final"], lines[-1]["cancelled"], rows[-1]["turn_id"], rows[-1]["state"]),
                                 (True, not holds, line_id, "completed" if holds else "cancelled"))
                self.assertEqual([b["text"] for _, b in tts.bodies[sent:]], ["好久没动了。"] if holds else [])
                self.assertEqual("".join(line["text_delta"] for line in lines), "好久没动了。" if holds else "")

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

    def test_a_stop_or_a_switch_cancels_the_pending_look_and_new_input_keeps_it(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: test_capture.CODE, None,
            vision=test_capture.FakeVision())
        cancelled, real = [], capture.cancel
        capture.cancel = lambda request_id, reason: cancelled.append(request_id) or real(request_id, reason)

        def drain_lines():
            self.server.cancel_turn("client_cancel")
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.addCleanup(drain_lines)

        def requests():
            return [i["data"]["request_id"] for i in self.server.feed.since(0) if i["event"] == "request"]
        # The switch goes last: an open switch refuses every /say after it.
        cuts = (("new_input", lambda: self.request("POST", "/say", {"text": "看一下", "look": True})),
                ("stop", lambda: self.say("停下")),
                ("switch", lambda: self.server.prepare_switch("birch")))
        for name, cut in cuts:
            with self.subTest(cut=name):
                self.assertEqual(self.request("POST", "/say", {"text": "看一下", "look": True})[1].get("command"), "look")
                pending = requests()[-1]
                cut()
                if name == "new_input":  # its image still comes in (test_capture: each look waits for its own)
                    self.assertNotIn(pending, cancelled)
                    self.assertEqual(capture.result(pending), "pending")
                else:
                    self.assertEqual(cancelled[-1:], [pending])

    def test_a_cancel_of_the_old_generation_leaves_a_line_said_meanwhile_alone(self):
        server, main = self.server, threading.current_thread()
        rows = []
        server.history = history_double(rows)
        turn_lock, announce_lock = server._turn_lock, server._announce_lock
        settled, said = threading.Event(), []  # settled: the /say returned, or waits for the turn lock

        def say():
            said.append(server.say("你好"))
            settled.set()
        sayer = threading.Thread(target=say, daemon=True)

        class TurnLock:
            def __enter__(lock):
                if not turn_lock.acquire(blocking=False):
                    if threading.current_thread() is sayer:
                        settled.set()
                    turn_lock.acquire()

            def __exit__(lock, *exc):
                turn_lock.release()

        class AnnounceLock:
            """The barge-in's slot clearing runs the /say first, from a thread of its own."""
            armed = True

            def __enter__(lock):
                if lock.armed and threading.current_thread() is main:
                    lock.armed = False
                    sayer.start()
                    settled.wait(5)
                announce_lock.acquire()

            def __exit__(lock, *exc):
                announce_lock.release()
        server._turn_lock, server._announce_lock = TurnLock(), AnnounceLock()
        generation = server.turn_generation
        self.assertEqual(server.cancel_turn("barge_in", generation)[:2], ("cancelled", generation + 1))
        sayer.join(5)
        [(status, body)] = said
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not server._live_lines))
        [final] = [i["data"] for i in server.feed.since(0)
                   if i["event"] == "line" and i["data"]["line_id"] == body["line_id"] and i["data"]["final"]]
        self.assertFalse(final["cancelled"])
        self.assertEqual(rows[-1]["state"], "completed")


class ClauseEmotionTest(test_server.FeedServerCase):
    """Each clause_intent carries the reply's latest [emotion:x] at or before its clause's end, else null."""
    say, request = test_server.SayTest.say, test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final
    line, clause_intents = test_server.ClauseIntentTest.line, test_server.ClauseIntentTest.clause_intents

    def setUp(self):
        super().setUp()
        self.server.speech = test_server.FakeRelay()

    def cues(self, chunks):
        _, events = self.line(chunks)
        for event in events:
            self.assertEqual(c1.check_message(event), [])
        return [(e["clause_id"], e["intent"], e["emotion"]) for e in events]

    def test_each_clause_goes_to_tts_with_its_emotion(self):
        self.cues(["你好，管理员。[emotion:happy]构建通过了，", "[emotion:wor", "ried]可是测试失败了。"])
        self.assertEqual(self.server.speech.emotions, [None, "happy", "worried"])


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


class LateSpeechTest(unittest.TestCase):
    collect = test_speech.SpeechRelayTest.collect

    def test_lines_arriving_after_the_generation_moved_are_dropped(self):
        tts, relay = relay_for(self, tts_class=GatedTTS)
        relay.generation = 1
        relay.speak("t1", "你好", generation=1)
        relay.generation = 2
        tts.gate.set()
        self.assertTrue(relay._current.done.wait(5))
        self.assertEqual(relay.lines.since(0), [])
        self.assertFalse(relay.busy())
        # Control: an announcement has no generation and is never compared.
        relay.speak("announce-1", "你好")
        self.assertEqual(self.collect(relay, 1)[-1]["event"], "complete")


if __name__ == "__main__":
    unittest.main()
