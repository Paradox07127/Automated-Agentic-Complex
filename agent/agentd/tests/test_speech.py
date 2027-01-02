from array import array
import base64
import gc
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import math
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import weakref

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import pacing, speech as speech_module  # noqa: E402
from voice.pacing import Cuts, sounding  # noqa: E402
from voice.providers.base import AudioChunk, EngineError  # noqa: E402
from voice.providers.gsv_api import HttpStream  # noqa: E402
from voice.reasons_generated import BAD_STREAM  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import wait_for  # noqa: E402

_spec = importlib.util.spec_from_file_location("c2_validate", ROOT / "protocol/C2-speech-stream/validate.py")
c2 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c2)


class ServiceEngine:
    """A remote engine on FakeTTS: POST <base>/speech_stream, answered with one JSON count of silent 48 kHz samples per
    chunk and then null."""
    kind, provider, wire_provider = "remote", "gsv_api", "gsv-api"

    def __init__(self, endpoint):
        self.endpoint = endpoint

    def synthesize_clause(self, request):
        return _ServiceStream(self.endpoint, request)

    def health(self):
        return True, None


class _ServiceStream(HttpStream):
    def __init__(self, endpoint, request):
        super().__init__(endpoint)
        self.request = request

    def _exchange(self):
        request = self.request
        response = self._send("POST", "/speech_stream", json.dumps({"text": request.text, **request.tuning,
                                                                     **request.ids}).encode())
        return response and self._read(response)

    def _read(self, response):
        for line in response:
            count = json.loads(line)
            if count is None:
                return
            yield AudioChunk(bytes(2 * count), 48000)
        raise EngineError(BAD_STREAM)


class FakeTTS(ThreadingHTTPServer):
    def __init__(self, segments=2, end="complete", delay=0.0, fail=None, hold=None):
        """segments: the chunks of 44800 samples in a stream. fail: request number (from 0) -> 500 (refused) or
        "bad" (it sends a count below 0). hold: request number -> an Event that stream waits for after its first line."""
        self.segments, self.end, self.delay, self.bodies, self.auth = segments, end, delay, [], []
        self.fail, self.hold = fail or {}, hold or {}
        self.lock = threading.Lock()
        self.active = self.max_active = 0  # requests synthesizing at once
        super().__init__(("127.0.0.1", 0), _TTSHandler)


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with self.server.lock:
            fail, hold = self.server.fail.get(len(self.server.bodies)), self.server.hold.get(len(self.server.bodies))
            self.server.bodies.append((self.path, body))
            self.server.active += 1
            self.server.max_active = max(self.server.max_active, self.server.active)
        left = []

        def leave():  # synthesis is over once the last line is out or the stream is cut
            if not left:
                left.append(True)
                with self.server.lock:
                    self.server.active -= 1

        self.server.auth.append(self.headers.get("Authorization"))
        if fail == 500:
            leave()
            self.send_response(500)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        lines = [0, *([44800] * self.server.segments)] if fail != "bad" else [0, -1]
        if self.server.end:
            lines.append(None)
        try:
            for n, line in enumerate(lines):
                if n == len(lines) - 1:
                    leave()
                self.wfile.write((json.dumps(line) + "\n").encode())
                self.wfile.flush()
                if n == 0 and hold is not None:
                    hold.wait(10)
                time.sleep(self.server.delay)
        except OSError:
            pass
        finally:
            leave()


class SpeechRelayTest(unittest.TestCase):
    @mock.patch(__name__ + ".RATE", 48000)
    def test_an_interrupted_repeat_keeps_the_longest_heard_prefix(self):
        text = "一二三四五六七八九十"
        engine = FakeBreeze([text])
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        first = support.say_line(relay, "line", text)
        utterance = relay.utterance_of(first)
        self.assertTrue(relay._utterance.finished.wait(5))
        relay.receipt(first, "started", 0, 48000)
        relay.hold(60)
        relay.receipt(first, "interrupted", 84480, 48000, "C3_stop_speech")
        relay.release()
        self.assertTrue(relay._utterance.finished.wait(5))
        repeat = relay.utterance(utterance)[0]["speech_id"]
        relay.receipt(repeat, "interrupted", 10560, 48000, "client_cancel")
        self.assertEqual(relay.heard_utterance(utterance), text[:8])

    @mock.patch(__name__ + ".RATE", 48000)
    def test_a_buffering_stream_can_resume_and_late_receipts_restore_playback(self):
        text = "等一等。"
        engine = FakeBreeze([text])
        engine.hold[0] = threading.Event()
        self.addCleanup(engine.hold[0].set)
        now = 0
        relay = support.speech_relay(None, 1, clock=lambda: now, engine=lambda _: engine)
        sid = support.say_line(relay, "line", text)
        support.until(self, lambda: any(i["data"]["event"] == "audio" for i in relay.lines.since(0)))
        relay.receipt(sid, "buffering", 14400, 48000)
        now += 11
        self.assertTrue(relay.busy())
        engine.hold[0].set()
        self.assertTrue(relay._utterance.finished.wait(5))
        self.assertEqual(relay.receipt(sid, "resumed", 14400, 48000), (True, None))
        now += 20
        self.assertFalse(relay.busy())
        self.assertEqual(relay.receipt(sid, "resumed", 16000, 48000), (True, None))
        self.assertEqual(relay.cancel(immediate=True), sid)
        self.assertEqual(relay.receipt(sid, "ended", 42240, 48000), (True, None))
        self.assertEqual(relay.receipt(sid, "resumed", 16000, 48000), (False, "already_ended"))

    def test_prepared_local_audio_uses_the_live_utterance_and_never_crosses_a_voice_change(self):
        requests = []

        class Local:
            provider, kind = "gsv_cpp", "local"
            def synthesize_clause(self, request):
                requests.append(request)
                yield AudioChunk(b"\x01\x00" * 4800, 48000)

        engine = Local()
        relay = support.speech_relay(None, "test", engine=lambda _: engine)
        text = "嗯，我在。"
        prepared = relay.prepare_local(text, lambda: True)
        self.assertTrue(relay.prepared_for(prepared, text))
        self.assertFalse(relay.lines.since(0))
        relay.tuning = lambda: {"reference_id": "changed"}
        self.assertFalse(relay.prepared_for(prepared, text))
        relay.tuning = dict
        utterance = relay.begin_utterance("test")
        sid = relay.add_clause(utterance, text, prepared=prepared)
        relay.end_utterance(utterance)
        self.assertTrue(wait_for(lambda: any(l["data"]["event"] == "complete" for l in relay.lines.since(0))))
        audio = [l["data"] for l in relay.lines.since(0)]
        self.assertEqual(audio[0]["utterance_id"], utterance)
        self.assertEqual({l["speech_id"] for l in audio}, {sid})
        self.assertEqual(sum(l.get("samples", 0) for l in audio if l["event"] == "audio"), 4800)
        engine.provider = "gsv_api"
        self.assertIsNone(relay.prepare_local(text, lambda: True))
        self.assertEqual(len(requests), 1)

    def relay(self, **fake):
        tts = FakeTTS(**fake)
        serve_in_thread(tts)
        self.addCleanup(tts.server_close)
        self.addCleanup(tts.shutdown)
        return tts, support.speech_relay(f"http://127.0.0.1:{tts.server_port}", epoch=1792300000, engine=ServiceEngine)

    def held(self, *requests, **fake):
        """relay() whose streams for `requests` stop after their first line until the event returned is set."""
        release = threading.Event()
        tts, relay = self.relay(hold=dict.fromkeys(requests, release), **fake)
        self.addCleanup(release.set)
        return tts, relay, release

    def collect(self, relay, speeches, timeout=5.0):
        """Lines from the relay's buffer until `speeches` streams have ended."""
        lines, seq, deadline = [], 0, time.monotonic() + timeout
        while time.monotonic() < deadline:
            for item in relay.lines.since(seq):
                seq = item["seq"]
                lines.append(item["data"])
            if sum(l["event"] in ("complete", "cancelled") for l in lines) >= speeches:
                return lines
            relay.lines.wait(seq, 0.1)
        self.fail(f"only {len(lines)} lines arrived")

    def test_failed_playback_frees_at_once(self):
        _, relay = self.relay(segments=1)
        speech_id = support.say_line(relay, "line-1", "一句")
        self.collect(relay, 1)
        relay.receipt(speech_id, "started", 0, 48000)
        self.assertTrue(relay.busy())
        self.assertEqual(relay.receipt(speech_id, "failed", 100, 48000, "device_lost"), (True, None))
        self.assertFalse(relay.busy())

    def test_upstream_without_an_end_is_closed_as_error(self):
        _, relay = self.relay(end=None)
        support.say_line(relay, "line-1", "x")
        lines = self.collect(relay, 1)
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "error"))
        self.assertIsNone(c2.check([json.dumps(l) for l in lines]))

    def test_cancel_by_old_speech_id_leaves_the_current_one_alone(self):
        _, relay, release = self.held(0, 1, segments=20)
        old = support.say_line(relay, "line-1", "一")
        self.assertTrue(wait_for(lambda: relay.lines.since(0)))
        support.say_line(relay, "line-2", "二")
        self.assertEqual(relay.cancel_speech(old), "ended")
        release.set()
        lines = self.collect(relay, 2)
        self.assertEqual(lines[-1]["event"], "complete")

    def test_a_speech_stuck_before_its_socket_holds_neither_the_lock_nor_the_next_line(self):
        tts, relay = self.relay()
        gate = threading.Event()
        self.addCleanup(gate.set)
        real = speech_module.http.client.HTTPConnection.connect
        connects = []

        def held(conn):  # only the first speech hangs in connect
            connects.append(conn)
            if len(connects) == 1:
                gate.wait(support.HANG)
            return real(conn)
        with mock.patch.object(speech_module.http.client.HTTPConnection, "connect", held):
            stuck = support.say_line(relay, "line-1", "一")
            self.assertTrue(wait_for(lambda: connects))
            threading.Thread(target=relay.cancel, daemon=True).start()
            self.assertTrue(wait_for(lambda: relay._speeches[stuck].reason))
            started = time.monotonic()
            relay.busy()
            relay.receipt(stuck, "started", 0, 48000)
            self.assertLess(time.monotonic() - started, 0.1)
            support.say_line(relay, "line-2", "二")
            lines = self.collect(relay, 1)
            gate.set()
            self.assertTrue(relay._speeches[stuck].done.wait(2))
        self.assertEqual({item["data"]["turn_id"] for item in relay.lines.since(0)}, {"line-2"})
        self.assertEqual(lines[-1]["event"], "complete")


TRACE = "7d0c2f1e-5a3b-4c6d-8e9f-0a1b2c3d4e5f"


class UtteranceTest(unittest.TestCase):
    """One line spoken clause by clause, one C2 stream per clause."""
    relay = SpeechRelayTest.relay
    held = SpeechRelayTest.held
    collect = SpeechRelayTest.collect

    def streams(self, lines):
        """Forwarded lines per speech_id, in the order the streams began."""
        out = {}
        for line in lines:
            out.setdefault(line["speech_id"], []).append(line)
        return out

    def states(self, relay, utterance_id, count):
        """Each clause's end state once all `count` clauses have one."""
        settled = lambda: [c["state"] for c in relay.utterance(utterance_id)]
        self.assertTrue(wait_for(lambda: len(settled()) == count and None not in settled()))
        return settled()

    def spoken(self, relay, texts, **begin):
        utterance_id = relay.begin_utterance("line-1", **begin)
        ids = [relay.add_clause(utterance_id, text) for text in texts]
        relay.end_utterance(utterance_id)
        return utterance_id, ids

    def test_a_voice_that_is_gone_reports_failure_for_every_queued_clause(self):
        for error, reason in ((ConnectionRefusedError, "unreachable"),
                              (speech_module.EngineError("engine_broke"), "engine_broke")):
            with self.subTest(reason=reason):
                engine = ServiceEngine(None)
                engine.synthesize_clause = mock.Mock(side_effect=error)
                relay = support.speech_relay(None, 1, engine=lambda _: engine)
                events = []
                relay.on_event = lambda *event: events.append(event)
                relay.hold(5)
                utterance, ids = self.spoken(relay, ["第一句。", "第二句。", "第三句。"])
                relay.release()
                self.assertEqual(self.states(relay, utterance, len(ids)), ["failed"] * len(ids))
                self.assertEqual(events, [("speech.failed", sid, {"reason": reason}) for sid in ids])
                self.assertEqual(engine.synthesize_clause.call_count, 1)

    def test_clauses_go_in_order_one_at_a_time_as_valid_v2_streams(self):
        tts, relay = self.relay(delay=0.01)
        texts = ["嗯，我们先看看报错吧。", "然后再说，", "好吗？"]
        utterance_id, ids = self.spoken(relay, texts, generation=7, trace_id=TRACE)
        lines = self.collect(relay, 3)
        streams = self.streams(lines)
        self.assertEqual(list(streams), ids)
        self.assertEqual([l["speech_id"] for l in lines], sorted((l["speech_id"] for l in lines), key=ids.index))
        for stream in streams.values():
            self.assertIsNone(c2.check([json.dumps(l) for l in stream]))
        self.assertEqual([(s[0]["schema"], s[0]["clause_index"], s[0]["turn_generation"], s[0]["trace_id"],
                           s[0]["utterance_id"], s[0]["turn_id"]) for s in streams.values()],
                         [("endfield-speech-timeline-v2", i, 7, TRACE, utterance_id, "line-1") for i in range(3)])
        bodies = [body for _, body in tts.bodies]
        self.assertEqual([b["text"] for b in bodies], texts)
        self.assertEqual([b["speech_id"] for b in bodies], ids)
        self.assertEqual(len(set(ids)), 3)
        self.assertEqual(tts.max_active, 1)
        self.assertEqual(self.states(relay, utterance_id, 3), ["ready"] * 3)
        self.assertEqual([c["text"] for c in relay.utterance(utterance_id)], texts)

    def test_a_hold_nobody_ends_is_over_by_itself_and_a_line_still_written_goes_on_in_its_new_revision(self):
        tts, relay, release = self.held(1)
        utterance_id = relay.begin_utterance("line-1", generation=7, trace_id=TRACE)
        ids = [relay.add_clause(utterance_id, text) for text in ("第一句。", "第二句。")]
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2))
        relay.receipt(ids[0], "started", 0, 48000)
        relay.receipt(ids[0], "ended", 89600, 48000)
        now = [relay.clock()]
        relay.clock = lambda: now[0]
        refs = relay.hold(60)
        self.assertEqual([(r["clause_id"], r["spoken_text_revision"]) for r in refs], [(f"{utterance_id}.c1", 2)])
        self.assertEqual(relay.hold(60), [])  # asked again: only longer
        relay.add_clause(utterance_id, "第三句。")
        relay.end_utterance(utterance_id)
        release.set()
        self.assertFalse(wait_for(lambda: len(tts.bodies) > 2, 0.2))
        now[0] += 61
        with relay._wake:  # the worker reads the clock again
            relay._wake.notify_all()
        self.assertEqual(self.states(relay, utterance_id, 3), ["ready"] * 3)
        self.assertEqual([(v["clause_id"], v["clause_index"], v["spoken_text_revision"]) for _, b in tts.bodies[2:] for v in [relay._v2(b["speech_id"])]],
                         [(f"{utterance_id}.c1", 0, 2), (f"{utterance_id}.c2", 1, 2)])
        for stream in self.streams(self.collect(relay, 4)).values():
            self.assertIsNone(c2.check([json.dumps(line) for line in stream]))

    def test_a_clause_heard_whole_whose_end_is_told_after_the_hold_is_not_said_again(self):
        for texts in (["只有一句。"], ["第一句。", "第二句。"]):
            with self.subTest(clauses=len(texts)):
                tts, relay = self.relay()
                utterance_id, ids = self.spoken(relay, texts)
                self.states(relay, utterance_id, len(texts))
                relay.receipt(ids[0], "started", 0, 48000)
                relay.hold(60)
                self.assertEqual(relay.receipt(ids[0], "ended", 89600, 48000), (True, None))
                relay.release()
                self.assertEqual(self.states(relay, utterance_id, len(texts)), ["ready"] * len(texts))
                self.assertTrue(relay._utterances[utterance_id].finished.wait(2))
                self.assertEqual([(b["text"], v["clause_index"], v["spoken_text_revision"]) for _, b in tts.bodies[len(texts):] for v in [relay._v2(b["speech_id"])]],
                                 [(text, n, 2) for n, text in enumerate(texts[1:])])
                self.assertEqual((relay.heard_utterance(utterance_id), relay.interrupted()), (texts[0], None))

    def test_a_clause_the_user_heard_whole_settles_as_that_whatever_receipt_was_lost(self):
        now = [0.0]
        _, relay = self.relay()
        relay.clock = lambda: now[0]
        with self.subTest("its end was never told and the next one plays"):
            utterance_id, ids = self.spoken(relay, ["第一句。", "第二句。"])
            self.states(relay, utterance_id, 2)
            relay.receipt(ids[0], "started", 24000, 48000)
            now[0] += 60
            self.assertFalse(relay.busy())
            relay.receipt(ids[1], "started", 0, 48000)
            relay.receipt(ids[1], "ended", 89600, 48000)
            self.assertEqual(relay.heard_utterance(utterance_id), "第一句。第二句。")
        with self.subTest("its end was told once its repeat was queued, in a line whose stream broke"):
            utterance_id, ids = self.spoken(relay, ["第一句。", "第二句。"])
            self.states(relay, utterance_id, 2)
            relay.receipt(ids[0], "interrupted", 24000, 48000, "speech_stream_cancelled")
            relay.receipt(ids[1], "started", 0, 48000)
            relay.hold(60)
            self.assertFalse(relay.was_cut(utterance_id))
            self.assertEqual(relay.receipt(ids[1], "ended", 89600, 48000), (True, None))
            self.assertTrue(relay.was_cut(utterance_id))

    def test_she_talks_while_a_clause_of_the_line_before_still_plays_to_its_end(self):
        _, relay = self.relay()
        before, ids = self.spoken(relay, ["第一句。", "第二句。"], interrupt_policy="clause_end")
        self.states(relay, before, 2)
        relay.receipt(ids[0], "started", 0, 48000)
        relay.begin_utterance("line-2")
        self.assertTrue(relay.busy())
        relay.receipt(ids[0], "ended", 89600, 48000)
        self.assertFalse(relay.busy())

    def test_a_long_reply_can_be_held_and_stopped_while_the_first_clause_plays(self):
        tts, relay, _ = self.held(1)
        first = "先读完这一句。"
        utterance, ids = self.spoken(relay, [first] + ["后面还有很多句。"] * 300)
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2))
        self.assertEqual(relay.receipt(ids[0], "started", 0, 48000), (True, None))
        again = relay.hold(60)
        self.assertEqual(again[0]["clause_id"], f"{utterance}.c0")
        self.assertEqual(relay.receipt(ids[0], "ended", 89600, 48000), (True, None))
        self.assertEqual(relay.heard_utterance(utterance), first)
        self.assertEqual(relay.cancel_speech(relay.utterance(utterance)[1]["speech_id"]), "cancelled")
        self.assertFalse(relay.busy())

    def test_a_chinese_voice_is_sent_the_spoken_text_and_keeps_the_written_one(self):
        tts, relay = self.relay()
        utterance_id, _ = self.spoken(relay, ["打开了Chrome，", "有3个新的PR。"])
        self.assertEqual(self.states(relay, utterance_id, 2), ["ready"] * 2)
        self.assertEqual([b["text"] for _, b in tts.bodies], ["打开了谷歌浏览器，", "有3个新的合并请求。"])
        self.assertEqual([c["text"] for c in relay.utterance(utterance_id)], ["打开了Chrome，", "有3个新的PR。"])

    def test_a_bad_stream_line_ends_the_utterance_and_the_next_one_still_synthesizes(self):
        tts, relay = self.relay(fail={0: "bad"})
        first, _ = self.spoken(relay, ["甲乙丙丁，"])
        self.assertIn(self.states(relay, first, 1)[0], ("failed", "cancelled"))
        second, _ = self.spoken(relay, ["一二三四五六"])
        self.assertEqual(self.states(relay, second, 1), ["ready"])
        self.assertEqual(len(tts.bodies), 2)

    def test_immediate_cut_ends_the_current_stream_and_drops_the_queue(self):
        for how in ("by_id", "current"):
            with self.subTest(how=how):
                tts, relay = self.relay(segments=10, delay=0.03)
                utterance_id, _ = self.spoken(relay, ["第一个分句，", "第二个分句，", "第三个分句。"])
                self.assertTrue(wait_for(lambda: relay.lines.since(0)))
                self.assertTrue(relay.busy())
                if how == "by_id":
                    self.assertTrue(relay.cancel_utterance(utterance_id))
                else:
                    self.assertTrue(relay.cancel())
                lines = self.collect(relay, 1)
                self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "client_cancel"))
                self.assertIsNone(c2.check([json.dumps(l) for l in lines]))
                self.assertEqual(self.states(relay, utterance_id, 3), ["cancelled"] * 3)
                self.assertFalse(relay.busy())
                time.sleep(0.2)
                self.assertEqual(len(tts.bodies), 1)

    def test_clause_end_cut_lets_the_current_stream_finish_and_drops_the_queue(self):
        tts, relay, release = self.held(0, segments=10)
        utterance_id, _ = self.spoken(relay, ["第一个分句，", "第二个分句，", "第三个分句。"], interrupt_policy="clause_end")
        self.assertTrue(wait_for(lambda: relay.lines.since(0)))
        self.assertTrue(relay.cancel())
        release.set()
        lines = self.collect(relay, 1)
        self.assertEqual(lines[-1]["event"], "complete")
        self.assertNotIn("cancelled", [l["event"] for l in lines])
        self.assertIsNone(c2.check([json.dumps(l) for l in lines]))
        self.assertEqual(self.states(relay, utterance_id, 3), ["ready", "cancelled", "cancelled"])
        time.sleep(0.2)
        self.assertEqual(len(tts.bodies), 1)

    def test_silence_also_ends_the_line_before_that_still_plays_to_its_end(self):
        for texts in ([], ["下一句。"]):
            with self.subTest(texts=texts):
                tts, relay, release = self.held(1, segments=2)
                before, (playing,) = self.spoken(relay, ["上一句还在说。"], interrupt_policy="clause_end")
                self.assertEqual(self.states(relay, before, 1), ["ready"])
                relay.receipt(playing, "started", 0, 48000)
                utterance = relay.begin_utterance("line-2")
                for text in texts:
                    relay.add_clause(utterance, text)
                self.assertTrue(wait_for(lambda: len(tts.bodies) == 1 + len(texts)))
                self.assertEqual(relay.cancel(immediate=True), playing)
                self.assertFalse(relay.cancel(immediate=True))
                release.set()

    def test_silence_names_the_newest_clause_once_its_last_audio_is_out(self):
        _, relay = self.relay(segments=2)
        before, (playing,) = self.spoken(relay, ["上一句还在说。"], interrupt_policy="clause_end")
        self.assertEqual(self.states(relay, before, 1), ["ready"])
        relay.receipt(playing, "started", 0, 48000)
        told, go_on = threading.Event(), threading.Event()
        self.addCleanup(go_on.set)
        relay.on_event = lambda kind, *_: kind == "speech.finished" and (told.set(), go_on.wait(5))
        newest = relay.add_clause(relay.begin_utterance("line-2"), "下一句。")
        self.assertTrue(told.wait(5))
        cut = []
        silence = threading.Thread(target=lambda: cut.append(relay.cancel(immediate=True)))
        silence.start()
        self.assertTrue(wait_for(lambda: relay._speeches[newest].reason))
        go_on.set()
        silence.join(5)
        self.assertEqual(cut, [newest])


RATE = 24000  # Breeze PCM


def tone(seconds):
    return array("h", (round(8000 * math.sin(2 * math.pi * 220 * i / RATE)) for i in range(round(seconds * RATE)))).tobytes()


class FakeBreeze:
    """A Breeze voice: each clause in a request comes back as speech its _estimated_samples long whose last 0.3 s are
    silent. hold[n]: request n stops after its first 0.3 s until that event is set."""
    provider, kind = "breeze_cpp", "local"

    def __init__(self, clauses):
        self.clauses, self.texts, self.hold, self.streams = clauses, [], {}, []

    def synthesize_clause(self, request):
        pcm, rest = b"", request.text
        while rest:
            clause = next(c for c in self.clauses if rest.startswith(c))
            seconds = SpeechRelay._estimated_samples(clause) / 48000
            pcm += tone(seconds - 0.3) + bytes(2 * round(0.3 * RATE))
            rest = rest[len(clause):]
        stream = _BreezeStream(pcm, self.hold.get(len(self.texts)))
        self.texts.append(request.text)
        self.streams.append(stream)
        return stream


class _BreezeStream:
    def __init__(self, pcm, hold):
        self.pcm, self.hold, self.at, self.closed = pcm, hold, 0, threading.Event()

    def __iter__(self):
        return self

    def __next__(self):
        if self.hold is not None and self.at >= 2 * round(0.3 * RATE):
            self.hold.wait(5)
        if self.closed.is_set() or self.at >= len(self.pcm):
            raise StopIteration
        chunk = self.pcm[self.at:self.at + 4800]
        self.at += len(chunk)
        return speech_module.AudioChunk(chunk, RATE)

    def close(self):
        self.closed.set()
        if self.hold is not None:
            self.hold.set()
        return True


class SpokenTextTest(unittest.TestCase):
    def test_only_a_voice_that_cannot_read_english_gets_it_in_chinese(self):
        written = "OK，bug 修好了，去看 GitHub 的 PR"
        chinese = "好的，问题 修好了，去看 代码仓库 的 合并请求"
        for provider, said in (("breeze_cpp", written), ("breeze_api", written), ("openai_speech", written),
                               ("gsv_cpp", chinese), ("gsv_api", chinese)):
            with self.subTest(provider=provider):
                relay = support.speech_relay(None, 1, engine=lambda _: SimpleNamespace(provider=provider))
                self.assertEqual(relay.request(written).text, said)

    def test_an_english_line_has_its_notations_in_words_only_for_a_voice_that_needs_it(self):
        for provider, said in (("breeze_cpp", "It took 200 milliseconds"), ("openai_speech", "It took 200 milliseconds"), ("gsv_cpp", "It took 200ms")):
            with self.subTest(provider=provider):
                relay = support.speech_relay(None, 1, engine=lambda _: SimpleNamespace(provider=provider))
                self.assertEqual(relay.request("It took 200ms", "en").text, said)


class BreezePacingTest(unittest.TestCase):
    """A Breeze line: clauses after the first go to the engine together once the audio still to play runs short,
    and come back as their own C2 streams, cut in a pause; a group's last clause ends with a pause by its mark."""

    def spoken(self, engine, texts, emotions=None, end=True):
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        utterance = relay.begin_utterance("line-1", generation=2)
        ids = [relay.add_clause(utterance, text, emotion=(emotions or {}).get(text)) for text in texts]
        if end:
            relay.end_utterance(utterance)
        return relay, utterance, ids

    def settled(self, relay, utterance):
        states = lambda: [c["state"] for c in relay.utterance(utterance)]
        self.assertTrue(wait_for(lambda: None not in states()), states())
        return states()

    def streams(self, relay):
        out = {}
        for item in relay.lines.since(0):
            out.setdefault(item["data"]["speech_id"], []).append(item["data"])
        return out

    @staticmethod
    def audio(lines):
        pcm = array("h")
        for line in lines:
            if line["event"] == "audio":
                pcm.frombytes(base64.b64decode(line["pcm_base64"]))
        return pcm

    def test_an_unreadable_reference_fails_each_clause_and_releases_the_voice(self):
        engine = FakeBreeze([])
        engine.voicing = mock.Mock(side_effect=PermissionError("reference"))
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        events = []
        relay.on_event = lambda *event: events.append(event)
        utterance = relay.begin_utterance("line")
        ids = [relay.add_clause(utterance, text) for text in ("第一句。", "第二句。")]
        relay.end_utterance(utterance)
        self.assertTrue(relay._utterance.finished.wait(5))
        self.assertEqual([c["state"] for c in relay.utterance(utterance)], ["failed", "failed"])
        self.assertEqual(events, [("speech.failed", sid, {"reason": "unsupported:no_reference"}) for sid in ids])
        self.assertFalse(relay.busy())

    @mock.patch(__name__ + ".RATE", 48000)
    def test_one_voice_lookup_per_request_including_a_group(self):
        texts = ["第一句。", "第二句。", "第三句。"]
        engine = FakeBreeze(texts)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.voice = mock.Mock(wraps=relay.voice)
        relay.hold(60)
        utterance = relay.begin_utterance("line")
        ids = [relay.add_clause(utterance, text) for text in texts]
        relay.end_utterance(utterance)
        relay.release()
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
        self.assertEqual(engine.texts, [texts[0], texts[1] + texts[2]])
        self.assertEqual([(i["data"]["speech_id"], i["data"]["norm_text"]) for i in relay.lines.since(0)
                          if i["data"]["event"] == "segment"], list(zip(ids, texts)))
        self.assertEqual(relay.voice.call_count, 2)

    def test_later_clauses_wait_for_the_audio_to_run_short_and_come_back_as_their_own_streams_cut_in_a_pause(self):
        texts = ["嗯，我回来了，", "刚才那个问题，我看了一下。", "还要再查一遍吗？"]
        engine = FakeBreeze(texts)
        engine.hold[1] = threading.Event()  # the group ends after the line did
        with mock.patch("voice.pacing.PACE_S", 0.8):
            relay, utterance, ids = self.spoken(engine, texts, end=False)
            self.assertTrue(wait_for(lambda: len(engine.texts) == 2))
            relay.end_utterance(utterance)
            engine.hold[1].set()
            self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
        self.assertEqual(engine.texts, [texts[0], texts[1] + texts[2]])
        streams = self.streams(relay)
        self.assertEqual(list(streams), ids)
        for lines in streams.values():
            self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
            self.assertEqual(lines[0]["turn_generation"], 2)
        first, middle, last = (self.audio(streams[i]) for i in ids)
        # 1.54 s of speech and the comma's 0.15 s pause, as clause 1 was waiting.
        self.assertAlmostEqual(len(first), round(1.69 * 48000), delta=4)
        # Clause 1's 2.56 s of tone ends in the 0.3 s pause after it, 60 ms in; clause 2 starts in the same pause.
        self.assertTrue(2.59 * 48000 < len(middle) < 2.86 * 48000, len(middle) / 48000)
        self.assertLess(max(map(abs, middle[-960:])), 100)
        self.assertLess(max(map(abs, last[:960])), 100)
        self.assertAlmostEqual(len(middle) + len(last), round((2.86 + 1.76) * 48000), delta=4)  # no pause: the line is over

    def test_each_clause_of_a_group_gets_its_own_words_though_its_commas_pause_as_long_as_its_ends(self):
        texts = ["好的，我看看。", "把测试报错那段读出来，再告诉你没通过的原因。", "你先喝口水吧。", "好不好？"]
        # Seconds of (sound, silence) as Breeze spoke the last three: faster than estimated, its comma a long pause.
        said = [[(1.35, 0.5), (1.5, 0.7)], [(0.8, 0.3)], [(0.4, 0.05)]]
        engine = FakeBreeze(texts)
        first = engine.synthesize_clause
        group = b"".join(tone(on) + bytes(2 * round(off * RATE)) for clause in said for on, off in clause)
        engine.synthesize_clause = lambda request: first(request) if request.text == texts[0] else _BreezeStream(group, None)
        relay, utterance, ids = self.spoken(engine, texts)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 4)
        streams = self.streams(relay)
        for sid, clause in zip(ids[1:], said):
            loud = sum(abs(sample) > 1000 for sample in self.audio(streams[sid])) / 48000
            whole = sum(abs(sample) > 1000 for sample in array("h", b"".join(tone(on) for on, _ in clause))) / RATE
            self.assertAlmostEqual(loud, whole, delta=0.05)

    def test_a_slow_engine_s_clause_does_not_end_in_the_pause_at_the_comma_inside_it(self):
        texts = ["上次你说想学做饭，学得怎么样了？", "要是忘了步骤，就随时问我。"]
        cuts = Cuts([pacing.sounding(t) for t in texts], [pacing.inner_marks(t) for t in texts], RATE, 0.8)
        pause = bytes(2 * round(0.5 * RATE))
        out = cuts.feed(tone(1.6) + pause + tone(0.2), need=2.2)
        out += cuts.feed(tone(1.1) + pause + tone(1.0) + pause + tone(1.0)) + cuts.end()
        said = sum(len(pcm) for index, pcm in out if index == 0) / 2 / RATE
        self.assertAlmostEqual(said, 1.6 + 0.5 + 1.3, delta=0.07)

    def test_audio_needed_now_settles_no_boundary_beyond_it(self):
        texts = ["如果还是不行，把日志发给我看看。", "别着急，我们一步一步来。"]
        cuts = Cuts([pacing.sounding(t) for t in texts], [pacing.inner_marks(t) for t in texts], RATE, 0.8)
        pause = lambda seconds: bytes(2 * round(seconds * RATE))  # noqa: E731
        first = tone(0.8) + pause(0.4) + tone(0.8)
        out = cuts.feed(first + pause(0.8) + tone(0.5) + pause(0.7) + tone(0.8), need=1.8)
        self.assertGreaterEqual(sum(len(pcm) for _, pcm in out), 2 * round(1.8 * RATE))
        out += cuts.feed(tone(0.3)) + cuts.end()
        said = sum(len(pcm) for index, pcm in out if index == 0)
        self.assertAlmostEqual(said / 2 / RATE, len(first) / 2 / RATE, delta=0.07)

    def test_a_clause_whose_audio_went_to_the_one_before_it_is_a_moment_of_silence_not_a_failure(self):
        gap = bytes(2 * round(0.5 * RATE))
        cuts = Cuts([3.0, 1.0, 3.0], [0, 0, 0], RATE, 4.0)  # she speaks far faster than she was heard to
        out = cuts.feed(tone(3.0) + gap + tone(1.0) + gap + tone(0.3), need=9.0)
        self.assertEqual({index for index, _ in out}, {0})
        out += cuts.feed(tone(2.7)) + cuts.end()
        self.assertEqual({index for index, pcm in out if pcm}, {0, 1, 2})

    def test_the_last_clause_is_a_moment_of_silence_when_the_audio_ended_in_the_pause_before_it(self):
        cuts = Cuts([1.0, 1.0], [0, 0], RATE, 0.8)
        out = cuts.feed(tone(1.0) + bytes(2 * round(0.5 * RATE)), need=9.0)
        self.assertEqual({index for index, _ in out + cuts.end()}, {0, 1})

    def test_silence_in_the_last_clause_is_not_heard_as_speech_however_its_audio_is_split(self):
        cuts, audio = Cuts([1.0], [0], RATE, 0.8), tone(1.0) + bytes(2 * round(0.6 * RATE))
        out = [piece for at in range(0, len(audio), 3334) for piece in cuts.feed(audio[at:at + 3334])] + cuts.end()
        self.assertEqual(b"".join(pcm for _, pcm in out), audio)
        self.assertAlmostEqual(cuts.heard_pace(), 1.0, delta=0.02)

    def test_an_engine_that_is_slower_than_her_speech_is_never_waited_for_with_audio_at_hand(self):
        cuts = Cuts([4.0, 1.4, 0.6], [1, 0, 0], RATE, 0.8)
        group = tone(1.35) + bytes(2 * round(0.5 * RATE)) + tone(1.5)  # a comma, and the first clause's end not yet
        given = b""
        for at in range(0, len(group), 3334):  # no whole number of 10 ms
            given += b"".join(pcm for _, pcm in cuts.feed(group[at:at + 3334], need=1.0))
        self.assertGreater(len(given), len(group) - 2 * 0.01 * RATE)
        self.assertEqual(given, group[:len(given)])
        self.assertEqual((cuts.index, len(cuts.pauses)), (0, 1))

    def test_a_line_that_sounds_far_longer_or_shorter_than_its_text_at_her_usual_pace_is_told_once(self):
        text = "文件我已经整理好了，等你有空再看。"
        engine, paces = FakeBreeze([text]), iter([1.0, 1.0, 1.3, 0.4, 2.0, 1.0])
        engine.synthesize_clause = lambda request: _BreezeStream(tone(next(paces) * pacing.PACE * pacing.sounding(text)), None)
        relay, events = support.speech_relay(None, 1, engine=lambda _: engine), []
        relay.clock = lambda: 50 * time.monotonic()  # each line waits until the one before was heard
        relay.on_event = lambda kind, speech_id, attrs: kind == "speech.off_pace" and events.append((speech_id, attrs["ratio"]))
        said = []
        for _ in range(6):
            said.append(support.say_line(relay, "turn", text))
            self.assertTrue(wait_for(lambda: not relay.busy()))
        self.assertEqual([speech_id for speech_id, _ in events], said[3:5])
        self.assertLess(events[0][1], 0.5)
        self.assertGreater(events[1][1], 2)

    def test_a_removed_reference_leaves_no_words_or_path_in_the_pace_cache(self):
        text = "我已经整理好了。"
        engine = FakeBreeze([text])
        removed = clip = ("uploads/user-12345678/audio.wav", 1, "private transcript")
        engine.voicing = lambda request: ({"reference_id": None}, clip)
        relay, events = support.speech_relay(None, 1, engine=lambda _: engine), []
        relay.on_event = lambda kind, *_: events.append(kind)
        self.say(relay, [text])
        clip = ("uploads/user-87654321/audio.wav", 1, "another voice")
        engine.synthesize_clause = lambda request: _BreezeStream(tone(0.3), None)
        self.say(relay, [text])
        self.assertNotIn("speech.off_pace", events)
        self.assertNotIn(removed[2], repr(relay._paces))
        self.assertNotIn(removed[0], repr(relay._paces))

    def test_a_pause_the_engine_makes_too_long_is_shortened_and_no_word_is_lost(self):
        cuts, audio = Cuts([1.0], [0], RATE, 0.8), tone(1.0) + bytes(2 * round(1.6 * RATE)) + tone(0.5)
        out = [piece for at in range(0, len(audio), 3334) for piece in cuts.feed(audio[at:at + 3334])] + cuts.end()
        said = b"".join(pcm for _, pcm in out)
        self.assertAlmostEqual(len(said) / 2 / RATE, 1.0 + 0.8 + 0.5, delta=0.03)
        self.assertEqual((said[:len(tone(1.0))], said[-len(tone(0.4)):]), (audio[:len(tone(1.0))], audio[-len(tone(0.4)):]))

    def test_a_line_that_is_quiet_all_through_keeps_every_word_and_its_pauses_are_still_found(self):
        hiss = array("h", (10 if i // 3 % 2 else -10 for i in range(round(2.4 * RATE)))).tobytes()
        quiet = lambda seconds: array("h", (sample // 25 for sample in array("h", tone(seconds)))).tobytes()  # noqa: E731
        audio = hiss[:2 * round(0.1 * RATE)] + quiet(2.0) + hiss[:2 * round(0.5 * RATE)] + quiet(1.0)
        for size in (3334, len(audio)):
            cuts = Cuts([2.0, 1.0], [0, 0], RATE, 1.0)
            out = [piece for at in range(0, len(audio), size) for piece in cuts.feed(audio[at:at + size])] + cuts.end()
            self.assertEqual(b"".join(pcm for _, pcm in out), audio)
            self.assertAlmostEqual(sum(len(pcm) for index, pcm in out if index == 0) / 2 / RATE, 2.1, delta=0.07)
            self.assertAlmostEqual(cuts.heard_pace(), 1.0, delta=0.02)
        cuts = Cuts([2.0], [0], RATE, 1.0)
        out = cuts.feed(quiet(1.0) + hiss[:2 * round(1.6 * RATE)] + quiet(1.0)) + cuts.end()
        self.assertAlmostEqual(sum(len(pcm) for _, pcm in out) / 2 / RATE, 1.0 + 0.8 + 1.0, delta=0.03)

    def slow_relay(self, texts, phrasing, pace, provider="breeze_cpp"):
        """A relay on a fake clock whose engine takes pace() seconds for each second it speaks, giving pieces that grow, as
        Breeze does; the (clock time, seconds) of each audio line it sends, by speech_id."""
        engine, now, given = FakeBreeze(texts), [100.0], {}
        engine.provider, synthesize = provider, engine.synthesize_clause

        def slowly(request):
            def chunks():
                pcm, size = synthesize(request).pcm, 3840
                while pcm:
                    now[0] += pace() * len(pcm[:size]) / 2 / RATE
                    yield speech_module.AudioChunk(pcm[:size], RATE)
                    pcm, size = pcm[size:], min(96000, size * 4 // 6 * 2)
            return chunks()
        engine.synthesize_clause = slowly
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.clock, relay.phrasing = lambda: now[0], lambda: phrasing
        publish = relay.lines.publish

        def heard(event, line, *rest, **named):
            if line["event"] == "audio":
                given.setdefault(line["speech_id"], []).append((now[0], len(base64.b64decode(line["pcm_base64"])) / 2 / 48000))
            return publish(event, line, *rest, **named)
        relay.lines.publish = heard
        return relay, engine, now, given

    def say(self, relay, texts, emotions=None):
        utterance = relay.begin_utterance("line")
        ids = [relay.add_clause(utterance, text, emotion=(emotions or {}).get(text)) for text in texts]
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * len(texts))
        self.assertTrue(relay._utterances[utterance].finished.wait(5))
        return ids

    @staticmethod
    def ran_dry(pieces):
        """Seconds the player had nothing to play between the pieces."""
        silent, end = 0.0, pieces[0][0]
        for at, seconds in pieces:
            silent, end = silent + max(0.0, at - end), max(end, at) + seconds
        return silent

    def test_a_piece_that_takes_the_engine_twice_as_long_is_no_gap_while_audio_is_at_hand(self):
        texts = ["嗯，我回来了。"] + [f"第{n}件事我已经替你办好了，你什么时候有空再看就行。" for n in "一二三四"]
        for late in range(8, 20):
            with self.subTest(late=late):
                pieces = iter(range(1, 99))
                relay, _, _, given = self.slow_relay(texts, "quick", lambda: 1.0 if next(pieces) == late else 0.5)
                ids = self.say(relay, texts)
                self.assertLess(self.ran_dry([piece for sid in ids for piece in given[sid]]), 0.05)

    def test_a_whole_reply_begins_once_all_its_audio_is_made_and_never_stops_midway(self):
        texts = ["嗯，我现在就回来了，", "刚才那个问题，我看了一下。", "真是的！"] + [f"还要再从头到尾仔细地查第{n}遍吗？" for n in "一二三四五六七八"]
        for provider in ("breeze_cpp", "breeze_api"):
            with self.subTest(provider=provider):
                relay, engine, now, given = self.slow_relay(texts, "whole", lambda: 1.4, provider)
                wait, asked = relay._wake.wait, []
                relay.on_event = lambda *_: asked.append(len(engine.texts))

                def waits(seconds=None):  # the wait for audio to run short passes on the fake clock
                    now[0] += seconds or 0
                    return wait(0.001 if seconds else None)
                relay._wake.wait = waits
                ids = self.say(relay, texts, {"真是的！": "worried"})
                self.assertGreater(len(engine.texts), 3)
                self.assertEqual("".join(engine.texts), "".join(texts), "each clause is synthesized once")
                pieces = [piece for sid in ids for piece in given[sid]]
                self.assertEqual(asked[0], len(engine.texts), "all of it is made before she begins")
                self.assertEqual(self.ran_dry(pieces), 0)
                sent = 0
                for at, seconds in pieces:  # the feed of /speech keeps 512 lines, about 50 s of audio, for a renderer that stalls
                    sent += seconds
                    self.assertLess(sent - (at - pieces[0][0]), 30)

    def test_what_fails_while_a_whole_reply_is_made_is_made_again_before_she_begins(self):
        texts = ["第一句话在这里。", "第二句话在这里。"]
        engine, tries = FakeBreeze(texts), []
        synthesize = engine.synthesize_clause

        def breaks_once(request):
            stream = synthesize(request)
            tries.append(request.text)
            if len(tries) > 1:
                return stream

            def chunks():
                yield next(stream)
                raise EngineError("stream_closed")
            return chunks()
        engine.synthesize_clause = breaks_once
        relay, events = support.speech_relay(None, 1, engine=lambda _: engine), []
        relay.phrasing, relay.on_event = lambda: "whole", lambda kind, *rest: events.append(kind)
        ids = self.say(relay, texts)
        self.assertEqual(tries, ["".join(texts)] * 2)
        self.assertNotIn("speech.failed", events)
        self.assertAlmostEqual(sum(len(self.audio(self.streams(relay)[sid])) for sid in ids),
                               sum(SpeechRelay._estimated_samples(text) for text in texts), delta=8)

    def test_a_whole_reply_that_lost_words_is_made_again_and_the_likelier_take_is_heard(self):
        text = "文件我已经整理好了，等你有空再看。"
        usual = pacing.PACE * pacing.sounding(text)
        engine, takes = FakeBreeze([text]), iter([1.0, 0.4, 1.0, 0.5, 0.4])
        engine.synthesize_clause = lambda request: _BreezeStream(tone(next(takes) * usual), None)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        said = [self.say(relay, [text])[0] for _ in range(3)]
        lengths = [len(self.audio(self.streams(relay)[sid])) / 48000 / usual for sid in said]
        for length, take in zip(lengths, (1.0, 1.0, 0.5)):
            self.assertAlmostEqual(length, take, delta=0.02)

    def test_automatic_waits_for_the_whole_reply_after_her_voice_ran_dry_and_starts_early_again_once_it_keeps_up(self):
        texts, pace = ["嗯，我现在就回来了，", "刚才那个问题，我看了一下，还得再想一想。"], [0.5]
        relay, _, now, given = self.slow_relay(texts, "auto", lambda: pace[0])

        def line():
            now[0] += 60  # the line before was heard
            ids = self.say(relay, texts)
            pieces = [piece for sid in ids for piece in given[sid]]
            return self.ran_dry(pieces), {at for at, _ in pieces} == {now[0]}
        self.assertEqual(line(), (0.0, False))
        pace[0] = 1.6
        dry, waited = line()
        self.assertGreater(dry, 0.3)
        self.assertFalse(waited)
        for _ in range(3):
            self.assertEqual(line(), (0.0, True))
        pace[0] = 0.5
        early = [not line()[1] for _ in range(speech_module.SMOOTH_REQUESTS + 1)]
        self.assertEqual((early[0], early[-1]), (False, True))

    def test_automatic_counts_a_wait_between_two_requests_but_not_one_before_her_first_word(self):
        texts = ["嗯，我现在就回来了，", "刚才那个问题，我看了一下，还得再想一想。"]
        for slow, waits in ((texts[0], False), (texts[1], True)):
            with self.subTest(slow=slow):
                relay, engine, now, _ = self.slow_relay(texts, "auto", lambda: 0.1)
                synthesize = engine.synthesize_clause

                def late(request):
                    now[0] += 8 if request.text == slow else 0
                    return synthesize(request)
                engine.synthesize_clause = late
                self.say(relay, texts)
                self.assertEqual(relay._utterance.whole, False)
                self.say(relay, texts)
                self.assertEqual(relay._utterance.whole, waits)

    def test_automatic_counts_a_stream_slow_to_close_only_while_the_next_clause_is_waiting(self):
        texts = ["稍等一下。", "我找到了。"]
        for queued in (True, False):
            with self.subTest(queued=queued):
                relay, engine, now, _ = self.slow_relay(texts, "auto", lambda: 0)

                def slow_close(request):
                    yield AudioChunk(tone(0.1), RATE)
                    if request.text == texts[0]:
                        if queued:
                            relay.add_clause(utterance, texts[1])
                        now[0] += 1.5

                engine.synthesize_clause = slow_close
                utterance = relay.begin_utterance("line")
                relay.add_clause(utterance, texts[0])
                if not queued:
                    self.assertEqual(self.settled(relay, utterance), ["ready"])
                    now[0] += 2
                    relay.add_clause(utterance, texts[1])
                self.assertEqual(self.settled(relay, utterance), ["ready", "ready"])
                relay.end_utterance(utterance)
                self.assertEqual(list(relay._dry), [False, queued])

    def test_automatic_does_not_count_audio_still_held_for_a_clause_boundary(self):
        texts = ["稍等一下。", "我找到了。", "这就发给你。"]
        for whole in (False, True):
            with self.subTest(whole=whole):
                relay, engine, now, given = self.slow_relay(texts, "whole" if whole else "auto", lambda: 0)

                def pieces(request):
                    if request.text == texts[0]:
                        yield AudioChunk(tone(0.8), RATE)
                    else:
                        yield AudioChunk(tone(2), RATE)
                        now[0] += 2.2
                        yield AudioChunk(tone(0.2), RATE)

                engine.synthesize_clause = pieces
                if whole:
                    self.say(relay, texts[1:])
                else:
                    relay.hold(60)
                    utterance = relay.begin_utterance("line")
                    ids = [relay.add_clause(utterance, text) for text in texts]
                    relay.end_utterance(utterance)
                    relay.release()
                    self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
                    self.assertGreater(self.ran_dry([p for sid in ids for p in given[sid]]), speech_module.DRY_S)
                self.assertTrue(relay._dry[-1])

    def test_automatic_counts_the_wait_she_is_heard_to_make(self):
        texts = ["嗯，我现在就回来了，", "刚才那个问题，我看了一下，还得再想一想。"]
        quiet = bytes(2 * 3 * RATE)  # of which a pause keeps LONGEST_FRAMES
        # the pieces of her second request: (seconds the engine takes, audio)
        for name, whole, pieces, waits in (
                ("the silence left out of a pause plays no time", False,
                 [(0.1, tone(2.0) + quiet), (5.5, tone(2.0))], True),
                ("a short preceding group provides less than the usual lead", True,
                 [(0.1, tone(0.2)), (3.0, tone(3.0))], True),
                ("a whole reply's short first piece plays once the audio before it is over", True,
                 [(0.1, tone(0.2)), (1.0, tone(3.0))], False)):
            with self.subTest(name):
                relay, engine, now, _ = self.slow_relay(texts, "auto", lambda: 0.1)
                synthesize = engine.synthesize_clause

                def second(request):
                    for seconds, pcm in pieces:
                        now[0] += seconds
                        yield speech_module.AudioChunk(pcm, RATE)
                engine.synthesize_clause = lambda request: (
                    second(request) if request.text == texts[1] else synthesize(request))
                if whole:
                    relay._dry.append(True)
                    self.say(relay, texts, {texts[1]: "worried"})
                    self.assertEqual(list(relay._dry)[1:], [False, waits])
                    continue
                self.say(relay, texts)
                self.say(relay, texts)
                self.assertEqual(relay._utterance.whole, waits)

    def test_a_whole_reply_cut_while_it_is_made_ends_the_request_and_frees_the_voice(self):
        texts = ["第一句话在这里。", "第二句话在这里。"]
        engine = FakeBreeze(texts)
        engine.hold[0] = threading.Event()
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        utterance = relay.begin_utterance("line")
        for text in texts:
            relay.add_clause(utterance, text)
        relay.end_utterance(utterance)
        self.assertTrue(wait_for(lambda: engine.streams and engine.streams[0].at))
        relay.cancel_utterance(utterance)
        self.assertTrue(engine.streams[0].closed.is_set())
        self.assertEqual(self.settled(relay, utterance), ["cancelled"] * 2)
        self.assertEqual(self.streams(relay), {})
        self.say(relay, texts[:1])

    def test_a_whole_reply_held_while_it_is_made_is_said_after_the_hold(self):
        texts = ["第一句话在这里。", "真是的！"]
        engine = FakeBreeze(texts)
        engine.hold[1] = threading.Event()
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        utterance = relay.begin_utterance("line")
        for text, emotion in zip(texts, (None, "worried")):
            relay.add_clause(utterance, text, emotion=emotion)
        relay.end_utterance(utterance)
        self.assertTrue(wait_for(lambda: len(engine.streams) == 2 and engine.streams[1].at))
        self.assertEqual(len(relay.hold(60)), 2)
        self.assertTrue(engine.streams[1].closed.is_set())
        self.assertEqual(self.streams(relay), {})
        relay.release()
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 2)
        self.assertEqual(engine.texts, [texts[0], texts[1], texts[1]], "what was made before the hold is kept")

    def whole(self, engine, texts, emotions=None):
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        utterance = relay.begin_utterance("line")
        return relay, utterance, lambda: [relay.add_clause(utterance, text, emotion=(emotions or {}).get(text)) for text in texts]

    def test_a_request_of_a_whole_reply_that_keeps_failing_is_made_twice_and_the_rest_is_ready_when_she_begins(self):
        texts = ["第一句。", "第二句。", "第三句。", "第四句。"]
        engine, asked, events = FakeBreeze(texts), [], []
        synthesize = engine.synthesize_clause

        def third_fails(request):
            asked.append(request.text)
            if request.text == texts[2]:
                raise EngineError("http_503")
            return synthesize(request)
        engine.synthesize_clause = third_fails
        relay, utterance, add = self.whole(engine, texts, {texts[1]: "worried", texts[3]: "worried"})
        relay.on_event = lambda kind, speech_id, attrs: events.append((kind, speech_id, attrs.get("reason"), len(asked)))
        ids = add()
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready", "ready", "failed", "ready"])
        self.assertEqual(asked, [texts[0], texts[1], texts[2], texts[2], texts[3]])
        self.assertEqual({count for *_, count in events}, {5}, "nothing is asked for once she speaks")
        self.assertEqual([event[:3] for event in events if event[0] == "speech.failed"], [("speech.failed", ids[2], "http_503")])

    def test_an_acknowledgement_at_hand_is_heard_at_once_and_the_answer_after_it_is_made_whole(self):
        texts = ["嗯，我在。", "第一句。", "第二句。"]
        engine = FakeBreeze(texts)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        ready = relay.prepare_local(texts[0], lambda: True)
        utterance = relay.begin_utterance("line")
        first = relay.add_clause(utterance, texts[0], prepared=ready)
        self.assertTrue(wait_for(lambda: relay.utterance(utterance)[0]["state"] == "ready"))
        self.assertEqual(list(self.streams(relay)), [first])
        rest = [relay.add_clause(utterance, text) for text in texts[1:]]
        self.assertFalse(wait_for(lambda: len(engine.texts) > 1, 0.1))
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
        self.assertEqual(engine.texts, [texts[0], texts[1] + texts[2]])
        self.assertEqual(list(self.streams(relay)), [first, *rest])

    def test_a_turn_deleted_while_its_whole_reply_s_voice_is_looked_up_ends_its_worker(self):
        engine, looked, found = FakeBreeze(["第一句。"]), threading.Event(), threading.Event()
        engine.voicing = lambda request: (looked.set() or found.wait(5), None)
        with mock.patch("threading.excepthook") as crashed:
            relay, utterance, add = self.whole(engine, ["第一句。"])
            add()
            relay.end_utterance(utterance)
            self.assertTrue(looked.wait(5))
            finished = relay._utterance.finished
            relay.forget({"line"})
            found.set()
            self.assertTrue(finished.wait(5))
            self.assertFalse(wait_for(lambda: crashed.called, 0.1))

    def test_a_hold_as_the_audio_made_ahead_begins_keeps_that_audio_for_the_repeat(self):
        texts = ["第一句。", "第二句。"]
        engine = FakeBreeze(texts)
        relay, utterance, add = self.whole(engine, texts)
        matches = relay._matches

        def held(*args):
            relay._matches = matches
            relay.hold(60)
            relay.release()
            return matches(*args)
        relay._matches = held
        add()
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 2)
        self.assertEqual(engine.texts, ["".join(texts)])

    def test_a_clause_told_heard_while_its_repeat_is_under_way_is_passed_over_and_the_next_keeps_its_own_words(self):
        texts = ["第一句话在这里。", "第二句话要长一些，它在这里。", "第三句。"]
        with mock.patch("threading.excepthook") as crashed:
            relay, utterance, add = self.whole(FakeBreeze(texts), texts)
            ids = add()
            relay.end_utterance(utterance)
            self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
            relay.receipt(ids[0], "started", 0, 48000)
            relay.hold(60)
            heard = []

            def told(kind, speech_id, attrs):
                if kind == "speech.first_audio" and not heard:
                    heard.append(relay.receipt(ids[1], "ended", 48000, 48000))
            relay.on_event = told
            relay.release()
            self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
            self.assertTrue(relay._utterances[utterance].finished.wait(5))
            self.assertFalse(crashed.called)
            self.assertEqual(heard, [(True, None)])
            again, streams = [c["speech_id"] for c in relay.utterance(utterance)], self.streams(relay)
            self.assertNotIn(again[1], streams)
            self.assertEqual([streams[again[n]][0]["clause_index"] for n in (0, 2)], [0, 1])
            self.assertAlmostEqual(len(self.audio(streams[again[2]])), SpeechRelay._estimated_samples(texts[2]), delta=0.3 * 48000)

    def test_the_audio_of_a_whole_reply_cut_as_it_begins_is_let_go(self):
        text = "文件我已经整理好了，等你有空再看。"
        engine, chunks = FakeBreeze([text]), []
        synthesize = engine.synthesize_clause

        def watched(request):
            for chunk in synthesize(request):
                chunks.append(weakref.ref(chunk))
                yield chunk
        engine.synthesize_clause = watched
        relay, utterance, add = self.whole(engine, [text])
        relay.on_event = lambda kind, *rest: kind == "speech.first_audio" and threading.Thread(target=relay.cancel_utterance, args=(utterance,)).start()
        add()
        relay.end_utterance(utterance)
        self.settled(relay, utterance)
        self.assertGreater(len(chunks), 10)
        self.assertTrue(wait_for(lambda: gc.collect() is not None and not any(ref() for ref in chunks)))

    def test_the_first_request_of_a_new_voice_s_whole_reply_tells_when_a_later_one_lost_words(self):
        texts = ["文件我已经整理好了，等你有空再看。", "真是的，又忘了把它关上！", "我现在就去把它关好。"]
        takes, asked = iter([1.0, 0.3, 1.0, 0.3, 1.0]), []
        engine = FakeBreeze(texts)

        def take(request):
            asked.append(request.text)
            return _BreezeStream(tone(next(takes) * pacing.PACE * pacing.sounding(request.text)), None)
        engine.synthesize_clause = take
        relay, utterance, add = self.whole(engine, texts, {texts[1]: "worried"})
        add()
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
        self.assertEqual(asked, [texts[0], texts[1], texts[1], texts[2], texts[2]])

    def test_a_whole_reply_is_requested_only_once_it_is_all_written(self):
        texts = ["第一句。", "第二句。", "第三句。"]
        engine = FakeBreeze(texts)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.phrasing = lambda: "whole"
        utterance = relay.begin_utterance("line")
        for text in texts:
            relay.add_clause(utterance, text)
        time.sleep(0.1)
        self.assertEqual(engine.texts, [])
        relay.end_utterance(utterance)
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 3)
        self.assertEqual(engine.texts, ["".join(texts)])

    def test_a_clause_with_another_emotion_goes_alone_and_the_group_before_it_ends_with_a_sentence_pause(self):
        texts = ["好的，我看看。", "这个文件有问题，", "得改一下。", "真是的！"]
        engine = FakeBreeze(texts)
        relay, utterance, ids = self.spoken(engine, texts, emotions={"真是的！": "worried"})
        self.assertEqual(self.settled(relay, utterance), ["ready"] * 4)
        self.assertEqual(engine.texts, [texts[0], texts[1] + texts[2], texts[3]])
        streams = self.streams(relay)
        group_end, alone = self.audio(streams[ids[2]]), self.audio(streams[ids[3]])
        self.assertLess(max(map(abs, group_end[-round(0.7 * 48000):])), 100)  # its own 0.3 s and the 0.4 s pause
        self.assertAlmostEqual(len(alone), round(0.88 * 48000), delta=4)

    def test_an_immediate_cut_inside_a_group_cancels_its_streaming_clause_and_the_rest_never_begins(self):
        texts = ["嗯，我回来了，", "刚才那个问题，我看了一下。", "还要再查一遍吗？"]
        engine = FakeBreeze(texts)
        engine.hold[1] = threading.Event()
        relay, utterance, ids = self.spoken(engine, texts)
        self.assertTrue(wait_for(lambda: ids[1] in self.streams(relay)))
        relay.cancel_utterance(utterance)
        engine.hold[1].set()
        self.assertEqual(self.settled(relay, utterance), ["ready", "cancelled", "cancelled"])
        streams = self.streams(relay)
        self.assertEqual(streams[ids[1]][-1]["event"], "cancelled")
        self.assertNotIn(ids[2], streams)
        self.assertTrue(engine.streams[1].closed.is_set())
