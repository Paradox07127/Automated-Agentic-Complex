from argparse import Namespace
from array import array
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import math
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import speech as speech_module  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from infra.service_ensure import ServiceEnsurer  # noqa: E402
from voice.voice_provider import make_provider  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import wait_for  # noqa: E402

_spec = importlib.util.spec_from_file_location("c2_validate", ROOT / "protocol/C2-speech-stream/validate.py")
c2 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c2)


def _cues(ids, index, start, revision, source):
    return {"event": "cues", **ids, "segment_index": index, "revision": revision, "source": source,
            "items": [{"start": start, "end": start + 9600, "vowel": "a", "weight": 0.8}]}


V2_FIELDS = ("utterance_id", "clause_id", "clause_index", "spoken_text_revision", "voice_profile_id",
             "interrupt_policy", "turn_generation", "trace_id")


def upstream_lines(body, segments=2, end="complete", cues=False):
    """A C2 stream as the ws service would send it, echoing the request ids."""
    ids = {k: body[k] for k in ("session_epoch", "turn_id", "speech_id")}
    lines = [{"event": "speech.begin", **ids, "schema": "endfield-speech-timeline-v1",
              "clock": {"unit": "sample", "sample_rate": 48000, "origin": "first_pcm_sample"},
              "format": "pcm_s16le", "channels": 1, "lang": "zh",
              "engine": {"kind": "gsv", "gpt_sovits_commit": "1b47ca07", "variant": "v5dev"},
              "expires_at_ms": body["expires_at_ms"]}]
    if "utterance_id" in body:  # a clause request: its clause fields come back in the begin
        lines[0].update({k: body[k] for k in V2_FIELDS}, schema="endfield-speech-timeline-v2")
    start = 0
    for index in range(segments):
        lines.append({"event": "segment", **ids, "segment_index": index, "norm_text": "你好",
                      "phones": ["n", "i3", "h", "ao3"], "word2ph": [2, 2], "start_sample": start,
                      "semantic_tokens": 20, "token_hop_samples": 1920, "speech_samples": 38400,
                      "tail_silence_samples": 6400})
        lines.append({"event": "audio", **ids, "segment_index": index, "start_sample": start,
                      "samples": 44800, "pcm_base64": "AAAA"})
        if cues:
            lines.append(_cues(ids, index, start, 1, "mrte-attn"))
        start += 44800
    if cues:
        lines += [_cues(ids, index, index * 44800, 2, "mfa") for index in range(segments)]
    if end == "complete":
        lines.append({"event": "complete", **ids, "total_samples": start, "segments": segments,
                      "cues_complete": cues})
    for seq, line in enumerate(lines):
        line["seq"] = seq
    return lines


class FakeTTS(ThreadingHTTPServer):
    def __init__(self, segments=2, end="complete", delay=0.0, cues=False, status=200, fail=None, hold=None):
        """fail: request number (from 0) -> 500 (refused), "drop" (the stream stops without an end), or a callable
        that rewrites the lines sent. hold: request number -> an Event that stream waits for after its first line."""
        self.segments, self.end, self.delay, self.cues, self.bodies = segments, end, delay, cues, []
        self.status, self.auth = status, []
        self.registry = {}  # /health's installed voices, "<voice>:<language>[@<profile>]" -> entry
        self.fail, self.hold = fail or {}, hold or {}
        self.lock = threading.Lock()
        self.active = self.max_active = 0  # requests synthesizing at once
        super().__init__(("127.0.0.1", 0), _TTSHandler)


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        raw = json.dumps({"status": "running", "registry": self.server.registry}).encode()
        self.send_response(200 if self.path.endswith("/health") else 404)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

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
        status = 500 if fail == 500 else self.server.status
        if status != 200:
            leave()
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        # The service echoes whatever ids it is given; use foreign ones to prove the rewrite.
        echoed = {**body, "session_epoch": "upstream", "turn_id": "upstream"}
        if "utterance_id" in body:
            echoed.update(turn_generation=99, trace_id="upstream")
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        lines = upstream_lines(echoed, self.server.segments, None if fail == "drop" else self.server.end,
                               self.server.cues)
        if callable(fail):
            lines = fail(lines)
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
    def test_prepared_local_audio_uses_the_live_utterance_and_never_crosses_a_voice_change(self):
        from voice.providers.base import AudioChunk
        requests = []

        class Local:
            provider, kind = "gsv_cpp", "local"
            def synthesize_clause(self, request):
                requests.append(request)
                yield AudioChunk(b"\x01\x00" * 4800, 48000)

        engine = Local()
        relay = SpeechRelay(None, "test", "voice", "zh", engine=lambda _: engine)
        text = "嗯，我在。"
        prepared = relay.prepare_local(text, lambda: True)
        self.assertTrue(relay.prepared_for(prepared, text))
        self.assertFalse(relay.lines.since(0))
        relay.tuning = lambda: {"reference_id": "changed"}
        self.assertFalse(relay.prepared_for(prepared, text))
        relay.tuning = None
        utterance = relay.begin_utterance("test")
        sid = relay.add_clause(utterance, text, prepared=prepared)
        relay.end_utterance(utterance)
        self.assertTrue(wait_for(lambda: any(l["data"]["event"] == "complete" for l in relay.lines.since(0))))
        audio = [l["data"] for l in relay.lines.since(0)]
        self.assertEqual(audio[0]["utterance_id"], utterance)
        self.assertEqual({l["speech_id"] for l in audio}, {sid})
        self.assertEqual(sum(l.get("samples", 0) for l in audio if l["event"] == "audio"), 4800)
        engine.provider = "gsv_remote"
        self.assertIsNone(relay.prepare_local(text, lambda: True))
        self.assertEqual(len(requests), 1)

    def test_a_cancelled_clause_lets_go_of_its_prepared_audio(self):
        from voice.providers.base import AudioChunk
        release, armed = threading.Event(), threading.Event()

        class Local:
            provider, kind = "gsv_cpp", "local"
            def synthesize_clause(self, request):
                if armed.is_set():
                    release.wait(5)
                yield AudioChunk(b"\x01\x00" * 4800, 48000)

        engine = Local()
        relay = SpeechRelay(None, "test", "voice", "zh", engine=lambda _: engine)
        self.addCleanup(release.set)
        text = "嗯，我在。"
        prepared = [relay.prepare_local(text, lambda: True) for _ in range(3)]
        self.assertNotIn(None, prepared)
        armed.set()
        first = relay.begin_utterance("first", interrupt_policy="clause_end")  # streams on to its end
        relay.add_clause(first, "前一句。")
        relay.end_utterance(first)
        self.assertTrue(wait_for(relay.busy))
        queued = []
        for n, ready in enumerate(prepared):  # each waits behind the first, then is cut before the worker takes it
            utterance = relay.begin_utterance(f"ack-{n}")
            sid = relay.add_clause(utterance, text, prepared=ready)
            queued.append(relay._speeches[sid])
            relay.cancel_utterance(utterance)
        self.assertEqual(sum(clause.prepared is not None for clause in queued), 0)
        release.set()
        self.assertTrue(wait_for(lambda: not relay.busy()))

    def relay(self, token=None, **fake):
        tts = FakeTTS(**fake)
        serve_in_thread(tts)
        self.addCleanup(tts.server_close)
        self.addCleanup(tts.shutdown)
        return tts, SpeechRelay(f"http://127.0.0.1:{tts.server_port}", epoch=1792300000, character="voice_a",
                                language="zh", token=token)

    def held(self, *requests, **fake):
        """relay() whose streams for `requests` stop after their first line until the event returned is set."""
        release = threading.Event()
        tts, relay = self.relay(hold=dict.fromkeys(requests, release), **fake)
        self.addCleanup(release.set)
        return tts, relay, release

    def failures(self, relay):
        seen = []
        relay.on_event = lambda kind, speech_id, attrs: seen.append((kind, speech_id, attrs))
        return seen

    def test_token_goes_as_a_bearer_header(self):
        tts, relay = self.relay(token="tok-1")
        relay.speak("line-1", "一")
        self.collect(relay, 1)
        _, bare = self.relay()
        bare.speak("line-1", "一")
        self.collect(bare, 1)
        self.assertEqual(tts.auth, ["Bearer tok-1"])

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

    def test_forwarded_stream_is_valid_c2_with_our_ids(self):
        tts, relay = self.relay()
        before = time.time() * 1000
        speech_id = relay.speak("line-1", "你好，管理员。")
        lines = self.collect(relay, 1)
        self.assertIsNone(c2.check([json.dumps(l) for l in lines]))
        self.assertEqual({(l["session_epoch"], l["turn_id"], l["speech_id"]) for l in lines},
                         {("1792300000", "line-1", speech_id)})
        path, body = tts.bodies[0]
        self.assertEqual(path, "/speech_stream")
        self.assertEqual((body["character"], body["language"], body["text"],
                          body["accelerated"], body["session_epoch"], body["turn_id"]),
                         ("voice_a", "zh", "你好，管理员。", True, "1792300000", "line-1"))
        self.assertGreater(body["expires_at_ms"], before)

    def test_cancel_ends_the_stream_with_client_cancel(self):
        _, relay = self.relay(segments=20, delay=0.05)
        relay.speak("line-1", "很长的一句")
        time.sleep(0.4)
        relay.cancel()
        lines = self.collect(relay, 1)
        last = lines[-1]
        self.assertEqual((last["event"], last["reason"]), ("cancelled", "client_cancel"))
        self.assertEqual(last["last_sample_sent"], sum(l["samples"] for l in lines if l["event"] == "audio"))
        self.assertIsNone(c2.check([json.dumps(l) for l in lines]))
        self.assertLess(len(lines), 30)

    def test_upstream_without_an_end_is_closed_as_error(self):
        _, relay = self.relay(end=None)
        relay.speak("line-1", "x")
        lines = self.collect(relay, 1)
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "error"))
        self.assertIsNone(c2.check([json.dumps(l) for l in lines]))

    def test_cancel_by_old_speech_id_leaves_the_current_one_alone(self):
        _, relay, release = self.held(0, 1, segments=20)
        old = relay.speak("line-1", "一")
        self.assertTrue(wait_for(lambda: relay.lines.since(0)))
        relay.speak("line-2", "二")
        self.assertEqual(relay.cancel_speech(old), "ended")
        release.set()
        lines = self.collect(relay, 2)
        self.assertEqual(lines[-1]["event"], "complete")

    def test_a_speech_stuck_before_its_socket_does_not_hold_the_lock(self):
        tts, relay = self.relay()
        gate = threading.Event()
        self.addCleanup(gate.set)
        real = speech_module.http.client.HTTPConnection.connect
        connects = []

        def held(conn):  # only the first speech hangs in connect
            connects.append(conn)
            if len(connects) == 1:
                gate.wait(5)
            return real(conn)
        with mock.patch.object(speech_module.http.client.HTTPConnection, "connect", held):
            stuck = relay.speak("line-1", "一")
            self.assertTrue(wait_for(lambda: connects))
            threading.Thread(target=relay.cancel, daemon=True).start()
            self.assertTrue(wait_for(lambda: relay._speeches[stuck].reason))
            started = time.monotonic()
            relay.busy()
            relay.receipt(stuck, "started", 0, 48000)
            self.assertLess(time.monotonic() - started, 0.1)
            relay.speak("line-2", "二")
            lines = self.collect(relay, 1)
            gate.set()
            self.assertTrue(relay._speeches[stuck].done.wait(2))
        self.assertEqual({item["data"]["turn_id"] for item in relay.lines.since(0)}, {"line-2"})
        self.assertEqual(lines[-1]["event"], "complete")


class ReceiptTest(unittest.TestCase):
    """The renderer's playback receipts decide busy; 44800 samples per segment are 0.933 s of audio."""
    collect = SpeechRelayTest.collect

    def spoken(self, text="一句", segments=1, generation=None, relay=None):
        """A synthesized speech on a relay with a hand-moved clock: (relay, now, speech_id)."""
        if relay is None:
            tts = FakeTTS(segments=segments)
            serve_in_thread(tts)
            self.addCleanup(tts.server_close)
            self.addCleanup(tts.shutdown)
            self.now = [100.0]
            relay = SpeechRelay(f"http://127.0.0.1:{tts.server_port}", epoch=1, character="voice_a", language="zh",
                                clock=lambda: self.now[0])
            self.ended = 0
        speech_id = relay.speak(f"line-{self.ended + 1}", text, generation)
        self.ended += 1
        self.collect(relay, self.ended)
        return relay, speech_id

    def test_failed_playback_frees_at_once(self):
        relay, speech_id = self.spoken()
        relay.receipt(speech_id, "started", 0, 48000)
        self.assertTrue(relay.busy())
        self.assertEqual(relay.receipt(speech_id, "failed", 100, 48000, "device_lost"), (True, None))
        self.assertFalse(relay.busy())

    def test_old_speech_receipt_leaves_the_new_turn_alone(self):
        relay, old = self.spoken(generation=1)
        relay.generation = 2
        relay, new = self.spoken(generation=2, relay=relay)
        relay.receipt(new, "started", 0, 48000)
        self.assertEqual(relay.receipt(old, "buffering", 4800, 48000), (False, "superseded"))
        # An old speech's end still settles that speech (what the user heard of it), never the new one.
        self.assertEqual(relay.receipt(old, "interrupted", 22400, 48000, "barge_in"), (True, None))
        self.assertEqual(relay.heard(old)[0], relay.heard(old)[1][:round(len(relay.heard(old)[1]) / 2)])
        self.assertEqual(relay.played(), "started")
        self.assertTrue(relay.busy())
        # Control: the same receipt for the current speech applies.
        self.assertEqual(relay.receipt(new, "ended", 44800, 48000), (True, None))
        self.assertFalse(relay.busy())


TRACE = "7d0c2f1e-5a3b-4c6d-8e9f-0a1b2c3d4e5f"


class UtteranceTest(unittest.TestCase):
    """One line spoken clause by clause, one C2 stream per clause."""
    relay = SpeechRelayTest.relay
    held = SpeechRelayTest.held
    failures = SpeechRelayTest.failures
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
        for index, body in enumerate(bodies):
            self.assertEqual({k: body[k] for k in V2_FIELDS},
                             {"utterance_id": utterance_id, "clause_id": f"{utterance_id}.c{index}",
                              "clause_index": index, "spoken_text_revision": 1,
                              "voice_profile_id": "voice_a.zh.default", "interrupt_policy": "immediate",
                              "turn_generation": 7, "trace_id": TRACE})
        self.assertEqual(tts.max_active, 1)
        self.assertEqual(self.states(relay, utterance_id, 3), ["ready"] * 3)
        self.assertEqual([c["text"] for c in relay.utterance(utterance_id)], texts)

    def test_a_chinese_voice_is_sent_the_spoken_text_and_keeps_the_written_one(self):
        tts, relay = self.relay()
        utterance_id, _ = self.spoken(relay, ["打开了Chrome，", "有3个新的PR。"])
        self.assertEqual(self.states(relay, utterance_id, 2), ["ready"] * 2)
        self.assertEqual([b["text"] for _, b in tts.bodies], ["打开了谷歌浏览器，", "有3个新的合并请求。"])
        self.assertEqual([c["text"] for c in relay.utterance(utterance_id)], ["打开了Chrome，", "有3个新的PR。"])

    def test_a_japanese_reply_asks_the_service_for_the_voice_in_japanese(self):
        tts, relay = self.relay()
        tts.registry = {"voice_a:zh": {}, "voice_a:ja": {}}
        relay.text_language = lambda: "ja"
        utterance_id, _ = self.spoken(relay, ["こんにちは。"])
        self.states(relay, utterance_id, 1)
        self.assertEqual([(b["character"], b["language"], b["text"]) for _, b in tts.bodies],
                         [("voice_a", "ja", "こんにちは。")])

    def test_a_bad_stream_line_ends_the_utterance_and_the_next_one_still_synthesizes(self):
        tts, relay = self.relay(fail={0: lambda lines: [lines[0], []]})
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
                    self.assertTrue(relay.cancel_utterance(utterance_id, "client_cancel"))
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
        for how in ("by_id", "current"):
            with self.subTest(how=how):
                tts, relay, release = self.held(0, segments=10)
                utterance_id, _ = self.spoken(relay, ["第一个分句，", "第二个分句，", "第三个分句。"],
                                              interrupt_policy="clause_end")
                self.assertTrue(wait_for(lambda: relay.lines.since(0)))
                if how == "by_id":
                    self.assertTrue(relay.cancel_utterance(utterance_id, "client_cancel"))
                else:
                    self.assertTrue(relay.cancel())
                release.set()
                lines = self.collect(relay, 1)
                self.assertEqual(lines[-1]["event"], "complete")
                self.assertNotIn("cancelled", [l["event"] for l in lines])
                self.assertIsNone(c2.check([json.dumps(l) for l in lines]))
                self.assertEqual(self.states(relay, utterance_id, 3), ["ready", "cancelled", "cancelled"])
                time.sleep(0.2)
                self.assertEqual(len(tts.bodies), 1)

    def test_the_heard_share_is_of_the_words_not_of_the_inline_sounds(self):
        for raw, heard in (("(clears throat)一二三四", "一二"), ("一二(clears throat)三四五六", "一二三")):
            for total in (48000, None):
                with self.subTest(raw=raw, total=total):
                    speech = Namespace(text=raw, interrupted=True, total_samples=total, segments=[],
                                       played_samples=24000, sent_samples=48000 if total is None else 0)
                    if total is None:
                        speech.played_samples = SpeechRelay._estimated_samples(heard * 2) // 2
                    self.assertEqual(SpeechRelay._heard_locked(speech)[0], heard)

    def test_the_silence_between_segments_counts_no_words_heard(self):
        text = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸"
        for sample, heard in ((44800, text[:10]), (19200, text[:5]), (44800 + 19200, text[:15]), (89600, text)):
            with self.subTest(sample=sample):
                _, relay = self.relay()
                speech_id = relay.speak("t1", text)
                lines = self.collect(relay, 1)
                self.assertEqual([(l["start_sample"], l["speech_samples"], l["tail_silence_samples"])
                                  for l in lines if l["event"] == "segment"], [(0, 38400, 6400), (44800, 38400, 6400)])
                relay.receipt(speech_id, "started", 0, 48000)
                relay.receipt(speech_id, "interrupted", sample, 48000, "barge_in")
                self.assertEqual(relay.heard(speech_id)[0], heard)

    def test_clause_end_supersede_cuts_after_the_playing_clause_not_the_streaming_one(self):
        tts, relay, _ = self.held(2, segments=10)
        relay.generation = 1
        old = relay.begin_utterance("line-1", generation=1, interrupt_policy="clause_end")
        ids = [relay.add_clause(old, text) for text in ("甲乙丙丁，", "一二三四，", "五六七八。")]
        streamed = lambda: {item["data"]["speech_id"] for item in relay.lines.since(0)}
        self.assertTrue(wait_for(lambda: ids[2] in streamed()))
        relay.receipt(ids[0], "started", 0, 48000)  # the renderer plays clause 1; clause 2 waits there, clause 3 streams
        new = relay.begin_utterance("line-2", generation=2)
        relay.generation = 2
        self.assertEqual([c["state"] for c in relay.utterance(old)], ["ready", "cancelled", "cancelled"])
        relay.receipt(ids[0], "ended", 44800, 48000)  # clause 1 plays to its end
        self.assertEqual(relay.heard_utterance(old), "甲乙丙丁，")
        relay.add_clause(new, "新台词。")
        relay.end_utterance(new)
        lines = [l for l in self.collect(relay, 4) if l["speech_id"] == ids[2]]
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "superseded"))


class _PortTTS(FakeTTS):
    """A FakeTTS on a given port."""
    def __init__(self, port, **fake):
        self.port = port
        super().__init__(**fake)

    def server_bind(self):
        self.server_address = ("127.0.0.1", self.port)
        super().server_bind()


class EnsureTest(unittest.TestCase):
    """A TTS that is down at the first connect is started by the ensurer and tried once more."""
    collect = SpeechRelayTest.collect
    failures = SpeechRelayTest.failures

    def setUp(self):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        self.port = probe.getsockname()[1]
        probe.close()  # nothing listens there until the ensurer starts the fake TTS
        self.tts = None

    def tearDown(self):
        if self.tts is not None:
            self.tts.shutdown()
            self.tts.server_close()

    def start_tts(self):
        self.tts = _PortTTS(self.port)
        serve_in_thread(self.tts)

    def relay(self, run):
        self.run = FakeRun(run)
        self.ensurer = ServiceEnsurer("tts", "ws", "ensure.sh", run=self.run)
        return SpeechRelay(f"http://127.0.0.1:{self.port}", epoch=1, character="voice_a", language="zh",
                           ensurer=self.ensurer)

    def test_unreachable_tts_is_started_and_the_speech_is_voiced(self):
        def run():
            self.start_tts()
            return "ready 3\n", 0
        relay = self.relay(run)
        seen = self.failures(relay)
        speech_id = relay.speak("line-1", "你好")
        lines = self.collect(relay, 1)
        self.assertEqual(lines[-1]["event"], "complete")
        self.assertTrue(any(l["event"] == "audio" for l in lines))
        self.assertNotIn(("speech.failed", speech_id, {"reason": "unreachable"}), seen)
        self.assertEqual(len(self.run.calls), 1)

    def stuck_relay(self):
        """A relay whose TTS is down and whose ensure never ends."""
        ensurer = StuckEnsurer()
        self.addCleanup(ensurer.gate.set)
        return ensurer, SpeechRelay(f"http://127.0.0.1:{self.port}", epoch=1, character="voice_a", language="zh",
                                    ensurer=ensurer)

    def test_a_speech_cut_while_ensuring_ends_at_once(self):
        ensurer, relay = self.stuck_relay()
        seen = self.failures(relay)
        speech_id = relay.speak("line-1", "你好")
        self.assertTrue(ensurer.waiting.wait(2))
        self.assertEqual(relay.cancel_speech(speech_id), "cancelled")
        self.assertTrue(wait_for(lambda: relay.cancel_speech(speech_id) == "ended", timeout=1.0))
        self.assertEqual(seen, [])  # a cut is no failure


class RemoteFailureTest(unittest.TestCase):
    """A remote TTS that fails before its first line fails the line; agentd asks no other TTS address."""

    def tts(self, **fake):
        tts = FakeTTS(**fake)
        serve_in_thread(tts)
        self.addCleanup(tts.server_close)
        self.addCleanup(tts.shutdown)
        return tts

    def test_a_5xx_fails_the_line_without_asking_another_address(self):
        tts, other = self.tts(status=503), self.tts()
        args = Namespace(tts_url=f"http://127.0.0.1:{tts.server_port}", tts_ensure_host=None, tts_ensure_script=None,
                         character="voice_a",
                         fallback_tts_url=f"http://127.0.0.1:{other.server_port}")
        voice = make_provider(args, Namespace(voice=lambda character: ("voice_a", "zh"), package=lambda c: None,
                                              voice_provider="gsv_remote"), "voice_a", 1, "tok-1")
        relay, seen = voice.relay(), []
        relay.on_event = lambda kind, speech_id, attrs: (seen.append((kind, speech_id, attrs)),
                                                         voice.on_speech(kind, attrs))
        speech_id = relay.speak("line-1", "你好")
        self.assertTrue(wait_for(lambda: not relay.busy() and seen))
        self.assertEqual(other.bodies, [])
        self.assertEqual(len(tts.bodies), 1)
        self.assertEqual(seen, [("speech.failed", speech_id, {"reason": "http_503"})])
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "http_503"))
        self.assertEqual(relay.lines.since(0), [])

    def test_a_stream_the_tts_breaks_off_fails_with_its_code_and_one_agentd_cuts_is_cancelled(self):
        release = threading.Event()
        self.addCleanup(release.set)
        tts = self.tts(fail={0: "drop"}, hold={1: release})
        args = Namespace(tts_url=f"http://127.0.0.1:{tts.server_port}", tts_ensure_host=None, tts_ensure_script=None,
                         character="voice_a", fallback_tts_url=None)
        voice = make_provider(args, Namespace(voice=lambda character: ("voice_a", "zh"), package=lambda c: None,
                                              voice_provider="gsv_remote"), "voice_a", 1, "tok-1")
        relay, seen = voice.relay(), []
        relay.on_event = lambda kind, speech_id, attrs: (seen.append((kind, speech_id, attrs)),
                                                         voice.on_speech(kind, attrs))

        def finished(speech_id):
            self.assertTrue(wait_for(lambda: any(k == "speech.finished" and s == speech_id for k, s, _ in seen)))
            return next(a for k, s, a in seen if k == "speech.finished" and s == speech_id)
        broken = relay.speak("line-1", "你好")
        self.assertEqual(finished(broken), {"total_samples": 2 * 44800, "failed": True, "reason": "empty_stream"})
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "empty_stream"))
        cut = relay.speak("line-2", "你好")
        self.assertTrue(wait_for(lambda: any(i["data"]["speech_id"] == cut for i in relay.lines.since(0))))
        relay.cancel()
        self.assertEqual(finished(cut), {"total_samples": 0, "cancelled": True})
        self.assertEqual((voice.state().state, voice.state().reason), ("ready", None))

    def test_a_tts_host_that_does_not_answer_is_given_up_after_the_connect_timeout(self):
        relay = SpeechRelay("http://192.0.2.1:9880", epoch=1, character="voice_a", language="zh")  # TEST-NET-1
        seen, waited = SpeechRelayTest.failures(self, relay), []

        def unanswered(address, timeout, source_address=None):
            """A connect whose SYN no host answers, without depending on what this network does with TEST-NET-1."""
            waited.append(timeout)
            raise TimeoutError("timed out")
        with mock.patch("voice.speech.CONNECT_S", 0.2), mock.patch("voice.speech.connect_tcp", unanswered):
            speech_id = relay.speak("line-1", "你好")
            self.assertTrue(wait_for(lambda: seen))
        self.assertEqual(seen, [("speech.failed", speech_id, {"reason": "unreachable"})])
        self.assertTrue(waited)
        self.assertEqual(set(waited), {0.2})


RATE = 24000  # Breeze PCM


def tone(seconds):
    return array("h", (round(8000 * math.sin(2 * math.pi * 220 * i / RATE)) for i in range(round(seconds * RATE)))).tobytes()


class FakeBreeze:
    """A Breeze voice: each clause in a request comes back as speech its _estimated_samples long whose last 0.3 s are
    silent. hold[n]: request n stops after its first 0.3 s until that event is set. slow[text language]: the speech of
    a clause in that language takes this many times its estimate."""
    provider, kind = "breeze_cpp", "local"

    def __init__(self, clauses):
        self.clauses, self.texts, self.hold, self.streams, self.slow = clauses, [], {}, [], {}

    def synthesize_clause(self, request):
        pcm, rest = b"", request.text
        while rest:
            clause = next(c for c in self.clauses if rest.startswith(c))
            seconds = SpeechRelay._estimated_samples(clause) / 48000 * self.slow.get(request.text_language, 1)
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
        return True


class BreezePacingTest(unittest.TestCase):
    """A Breeze line: clauses after the first go to the engine together once the audio still to play runs short,
    and come back as their own C2 streams, cut in a pause; a group's last clause ends with a pause by its mark."""

    def spoken(self, engine, texts, emotions=None, policy="immediate", end=True):
        relay = SpeechRelay(None, 1, "voice", "zh", engine=lambda _: engine)
        utterance = relay.begin_utterance("line-1", generation=2, interrupt_policy=policy)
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

    def test_a_clause_end_cut_inside_a_group_lets_the_streaming_clause_finish_and_drops_the_rest(self):
        texts = ["嗯，我回来了，", "刚才那个问题，我看了一下。", "还要再查一遍吗？"]
        engine = FakeBreeze(texts)
        engine.hold[1] = threading.Event()
        relay, utterance, ids = self.spoken(engine, texts, policy="clause_end")
        self.assertTrue(wait_for(lambda: ids[1] in self.streams(relay)))
        relay.receipt(ids[0], "ended", 0, 48000)  # clause 1 is the one playing out, not only streaming
        relay.cancel_utterance(utterance)
        engine.hold[1].set()
        self.assertEqual(self.settled(relay, utterance), ["ready", "ready", "cancelled"])
        streams = self.streams(relay)
        self.assertEqual(streams[ids[1]][-1]["event"], "complete")
        self.assertNotIn(ids[2], streams)
        self.assertTrue(engine.streams[1].closed.is_set())

    def test_a_cut_while_a_clause_s_lines_are_written_publishes_none_of_them_after_it(self):
        from voice.providers.c2_writer import C2Writer
        texts = ["嗯，我回来了，"]
        for method, call in (("feed", 2), ("finish", 1)):
            with self.subTest(method=method):
                reached, release, calls = threading.Event(), threading.Event(), []

                def held(writer, *args, original=getattr(C2Writer, method), call=call, reached=reached,
                         release=release, calls=calls):
                    lines = original(writer, *args)
                    calls.append(1)
                    if len(calls) == call:
                        reached.set()
                        release.wait(5)
                    return lines

                with mock.patch.object(C2Writer, method, held):
                    relay, utterance, ids = self.spoken(FakeBreeze(texts), texts)
                    self.assertTrue(reached.wait(5))
                    cutting = threading.Thread(target=relay.cancel_utterance, args=(utterance,))
                    cutting.start()
                    self.assertTrue(wait_for(lambda: relay.was_cut(utterance)))
                    before = len(relay.lines.since(0))
                    release.set()
                    self.assertEqual(self.settled(relay, utterance), ["cancelled"])
                    cutting.join(5)
                lines = [item["data"] for item in relay.lines.since(0)]
                self.assertEqual([(line["event"], line.get("reason")) for line in lines[before:]],
                                 [("cancelled", "client_cancel")])
                self.assertIsNone(c2.check([json.dumps(line) for line in lines]))

    def test_a_later_clause_s_receipt_counts_the_one_before_as_heard_only_when_it_shows_playback(self):
        texts = ["甲乙丙丁，", "一二三四。"]
        for later, sample, reason, heard in (("failed", 0, "device_lost", ""),
                                             ("interrupted", 0, speech_module.CONNECTION_LOST, ""),
                                             ("interrupted", 0, "barge_in", ""),
                                             # the lost one too, as far as its renderer reported playing it
                                             ("interrupted", 24000, speech_module.CONNECTION_LOST, "甲乙丙丁，一二"),
                                             ("started", 0, None, "甲乙丙丁，"),
                                             ("interrupted", 4800, "barge_in", "甲乙丙丁，")):
            with self.subTest(later=later, sample=sample, reason=reason):
                relay, utterance, ids = self.spoken(FakeBreeze(texts), texts)
                self.assertEqual(self.settled(relay, utterance), ["ready"] * 2)
                relay.receipt(ids[0], "started", 0, 48000)
                relay.receipt(ids[1], later, sample, 48000, reason)
                relay.cancel_utterance(utterance)
                self.assertEqual(relay.heard_utterance(utterance), heard)
        # A later clause that began playing and then ended at its first sample still proves the one before was played.
        for later, reason in (("interrupted", "barge_in"), ("interrupted", speech_module.CONNECTION_LOST), ("failed", "device_lost")):
            with self.subTest(began_then=later, reason=reason):
                relay, utterance, ids = self.spoken(FakeBreeze(texts), texts)
                self.assertEqual(self.settled(relay, utterance), ["ready"] * 2)
                relay.receipt(ids[0], "started", 0, 48000)
                relay.receipt(ids[1], "started", 0, 48000)
                relay.receipt(ids[1], later, 0, 48000, reason)
                relay.cancel_utterance(utterance)
                self.assertEqual(relay.heard_utterance(utterance), "甲乙丙丁，")

    def test_a_cut_in_the_pause_after_a_group_s_last_clause_keeps_all_its_words(self):
        texts = ["好的，我看看。"]
        spoken = round(1.54 * 48000)  # its speech; the line goes on, so the sentence's 0.4 s pause follows
        for sample, heard in ((spoken + 9600, "好的，我看看。"), (spoken // 2, "好的，我")):
            with self.subTest(sample=sample):
                relay, utterance, ids = self.spoken(FakeBreeze(texts), texts, end=False)
                self.assertTrue(wait_for(lambda: relay.utterance(utterance)[0]["state"] == "ready"))
                relay.end_utterance(utterance)
                lines = self.streams(relay)[ids[0]]
                self.assertEqual(lines[-1]["total_samples"], spoken + round(0.4 * 48000))
                relay.receipt(ids[0], "started", 0, 48000)
                relay.receipt(ids[0], "interrupted", sample, 48000, "barge_in")
                self.assertEqual(relay.heard(ids[0])[0], heard)
                segment = next(line for line in lines if line["event"] == "segment")
                self.assertEqual((segment["speech_samples"], segment["tail_silence_samples"]),
                                 (spoken, round(0.4 * 48000)))

    def test_each_language_keeps_its_own_pace_for_where_clauses_are_cut_and_how_many_go_together(self):
        english = ["One two three, ", "four five six, ", "seven eight nine."]
        chinese = ["嗯，我回来了，", "刚才那个问题，我看了一下。", "还要再查一遍吗？"]
        engine = FakeBreeze(english + chinese)
        engine.slow = {"en": 2.0}  # her English runs at twice its estimate
        relay = SpeechRelay(None, 1, "voice", "zh", engine=lambda _: engine)

        def spoken(texts, language=None):
            utterance = relay.begin_utterance("line-1")
            ids = [relay.add_clause(utterance, text, language) for text in texts]
            relay.end_utterance(utterance)
            self.settled(relay, utterance)
            return ids

        spoken(english, "en")
        ids = spoken(chinese)
        self.assertEqual(engine.texts[-2:], [chinese[0], chinese[1] + chinese[2]])
        middle = self.audio(self.streams(relay)[ids[1]])
        # The Chinese clause is cut in its own pause, not where the slow English would put its end.
        self.assertTrue(2.59 * 48000 < len(middle) < 2.86 * 48000, len(middle) / 48000)
        # 2.24 s of estimated English fit in 2.7 s, but not at the pace her English was heard to run.
        with mock.patch("voice.pacing.GROUP_S", 2.7):
            spoken(english, "en")
        self.assertEqual(engine.texts[-3:], english)


class CutsTest(unittest.TestCase):
    """Cuts splits a request's audio among its clauses at pauses."""

    def clauses(self, spans, ends):
        """Each clause's PCM for spans of (seconds, voiced) and boundaries expected at ends seconds."""
        pcm = b"".join(tone(seconds) if voiced else bytes(2 * round(seconds * RATE)) for seconds, voiced in spans)
        cuts = speech_module.pacing.Cuts([round(end * RATE) for end in ends], RATE)
        out = [array("h") for _ in range(len(ends) + 1)]
        for index, piece in cuts.feed(pcm) + cuts.end():
            out[index].frombytes(piece)
        return out

    def test_one_pause_ends_one_clause_however_near_the_next_boundary_is_expected(self):
        # A 0.7 s pause from 1.3 s holds both boundaries' search starts (1.275 s and 1.785 s).
        first, middle, last = self.clauses([(1.3, True), (0.7, False), (0.8, True), (0.4, False), (1.0, True)],
                                           [1.5, 2.1])
        self.assertAlmostEqual(len(first) / RATE, 1.36, delta=0.011)
        self.assertAlmostEqual(len(middle) / RATE, 2.86 - 1.36, delta=0.011)
        self.assertGreater(max(map(abs, middle)), 1000)
        self.assertGreater(max(map(abs, last)), 1000)

    def test_a_boundary_still_falls_in_the_pause_its_search_starts_in(self):
        # Boundary 1 is looked for from 1.105 s, inside the pause after 1 s: it ends 60 ms into the 120 ms it needs.
        clauses = self.clauses([(1.0, True), (0.3, False), (1.0, True), (0.3, False), (1.0, True)], [1.3, 2.6])
        self.assertEqual([len(c) for c in clauses], [27960, 56640 - 27960, 86400 - 56640])


class FakeRun:
    """subprocess.run for the ensurer: answer() gives (stdout, returncode)."""
    def __init__(self, answer):
        self.answer, self.calls = answer, []

    def __call__(self, command, **_kwargs):
        self.calls.append(command)
        stdout, code = self.answer()
        return subprocess.CompletedProcess(command, code, stdout, "")


class StuckEnsurer:
    """An ensure that never ends: wait_ready holds for its whole timeout and answers not ready."""
    def __init__(self):
        self.waiting = threading.Event()  # a worker called wait_ready
        self.gate = threading.Event()  # set: wait_ready returns at once
        self.requests = 0  # speeches that found the TTS down and asked for it

    def request(self):
        self.requests += 1

    def wait_ready(self, timeout):
        self.waiting.set()
        self.gate.wait(timeout)
        return False


if __name__ == "__main__":
    unittest.main()
