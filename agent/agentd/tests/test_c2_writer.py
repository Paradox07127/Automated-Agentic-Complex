from array import array
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import sys
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, ClauseStream, EngineError, TimingMark  # noqa: E402
from voice.providers.c2_writer import VOWEL_MAP, c2_items  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from support import serve_in_thread  # noqa: E402

_spec = importlib.util.spec_from_file_location("c2_validate", ROOT / "protocol/C2-speech-stream/validate.py")
c2 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c2)

IDS = {"session_epoch": "E1", "turn_id": "T1", "speech_id": "S1"}
V2 = {"utterance_id": "U1", "clause_id": "U1.c0", "clause_index": 0, "spoken_text_revision": 1,
      "voice_profile_id": "voice_a.zh.default", "interrupt_policy": "immediate", "turn_generation": 0,
      "trace_id": "t1"}
REQUEST = ClauseRequest("你好", "voice_a", "zh", IDS, V2, 1792400000000, {})


def pcm(samples):
    return array("h", samples).tobytes()


class FakeStream(ClauseStream):
    def __init__(self, items):
        self.items = iter(items)

    def __next__(self):
        item = next(self.items)
        if isinstance(item, Exception):
            raise item
        return item

    def close(self):
        return True


class FakeEngine:
    kind, provider = "cloud", "fake"

    def __init__(self, items):
        self.items = items

    def synthesize_clause(self, request):
        return FakeStream(self.items)

    def health(self):
        return True, None


def write(items, request=REQUEST):
    return [item.line for item in c2_items(FakeStream(items), request, FakeEngine(()))]


def collect(relay, timeout=5.0):
    lines, seq, deadline = [], 0, time.monotonic() + timeout
    while time.monotonic() < deadline:
        for item in relay.lines.since(seq):
            seq = item["seq"]
            lines.append(item["data"])
        if any(line["event"] in ("complete", "cancelled") for line in lines):
            return lines
        relay.lines.wait(seq, 0.1)
    raise AssertionError(f"only {len(lines)} lines arrived")


class WriterTest(unittest.TestCase):
    def check(self, lines):
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        audio = [line for line in lines if line["event"] == "audio"]
        segment = next(line for line in lines if line["event"] == "segment")
        total = sum(line["samples"] for line in audio)
        self.assertEqual(segment["speech_samples"], total)
        self.assertEqual(lines[-1]["total_samples"], total)
        for line in audio:
            self.assertEqual(len(base64.b64decode(line["pcm_base64"])), 2 * line["samples"])
        return audio, segment

    def test_the_packaged_vowel_map_is_the_protocols(self):
        # The app ships agent/agentd only; its copy must match the C2 protocol's map.
        self.assertEqual(VOWEL_MAP.read_bytes(), (ROOT / "protocol/C2-speech-stream/phone-vowel-map.json").read_bytes())

    def test_audio_only_sends_no_cues_line(self):
        lines = write([AudioChunk(pcm([100] * 4800), 48000), AudioChunk(pcm([-100] * 2400), 48000)])
        audio, segment = self.check(lines)
        self.assertEqual([line["event"] for line in lines], ["speech.begin", "audio", "audio", "segment", "complete"])
        begin = lines[0]
        self.assertEqual(begin["engine"], {"kind": "cloud", "provider": "fake"})
        self.assertEqual(begin["schema"], "endfield-speech-timeline-v2")
        self.assertEqual({k: begin[k] for k in V2}, V2)
        self.assertEqual((begin["lang"], begin["expires_at_ms"]), ("zh", 1792400000000))
        self.assertEqual(segment["speech_samples"], 7200)
        self.assertEqual((segment["norm_text"], segment["phones"]), ("你好", []))
        self.assertNotIn("semantic_tokens", segment)
        self.assertNotIn("token_hop_samples", segment)
        self.assertEqual(base64.b64decode(audio[0]["pcm_base64"]), pcm([100] * 4800))

    def test_a_whole_line_request_begins_a_v1_stream(self):
        lines = write([AudioChunk(pcm([0] * 480), 48000)], ClauseRequest("一", "voice_a", "ja", IDS, None, 0, {}))
        self.check(lines)
        self.assertEqual((lines[0]["schema"], lines[0]["lang"]), ("endfield-speech-timeline-v1", "ja"))
        self.assertNotIn("utterance_id", lines[0])

    def test_timing_marks_become_cues_through_the_phone_vowel_map(self):
        cases = (("phoneme", ["n", "i3", "h", "ao3"], "phoneme-align"),
                 ("viseme", ["x", "i", "y", "o"], "viseme"),
                 ("char", ["n", "i", "h", "a"], "char-align"))
        for unit, symbols, source in cases:
            with self.subTest(unit=unit):
                marks = [TimingMark(0.1 * n, None, unit, symbol) for n, symbol in enumerate(symbols)]
                lines = write([marks[0], AudioChunk(pcm([1] * 24000), 48000), *marks[1:]])
                self.check(lines)
                cues = [line for line in lines if line["event"] == "cues"]
                self.assertEqual(len(cues), 1)
                self.assertEqual((cues[0]["source"], cues[0]["revision"], cues[0]["segment_index"]), (source, 1, 0))
                self.assertIn(cues[0]["source"], c2.SOURCES)
                # Unknown symbols give no cue but end the one before; the last runs to the segment's end.
                self.assertEqual([(c["start"], c["end"]) for c in cues[0]["items"]], [(4800, 9600), (14400, 24000)])
                self.assertEqual([c["vowel"] for c in cues[0]["items"]], ["i", symbols[3][0]])

    def test_cues_keep_a_marks_end_and_stay_inside_the_segment(self):
        marks = [TimingMark(0.0, 0.05, "phoneme", "a1"), TimingMark(0.4, 0.9, "phoneme", "u2"),
                 TimingMark(0.6, None, "phoneme", "e4")]
        lines = write([AudioChunk(pcm([1] * 24000), 48000), *marks])
        self.check(lines)
        items = next(line for line in lines if line["event"] == "cues")["items"]
        self.assertEqual([(c["start"], c["end"], c["vowel"]) for c in items], [(0, 2400, "a"), (19200, 24000, "u")])

    def test_marks_that_map_to_no_vowel_send_no_cues_line(self):
        lines = write([AudioChunk(pcm([1] * 4800), 48000), TimingMark(0.0, 0.1, "phoneme", "sh")])
        self.check(lines)
        self.assertNotIn("cues", [line["event"] for line in lines])

    def test_resamples_to_48k_with_exact_counts(self):
        for rate, sizes in ((24000, (1000, 333, 2401)), (32000, (1000, 333, 2401, 1))):
            with self.subTest(rate=rate):
                n = sum(sizes)
                ramp = [6 * j - 12000 for j in range(n)]
                chunks, at = [], 0
                for size in sizes:
                    chunks.append(AudioChunk(pcm(ramp[at:at + size]), rate))
                    at += size
                audio, segment = self.check(write(chunks))
                expected = -(-n * 48000 // rate)
                self.assertEqual(segment["speech_samples"], expected)
                out = array("h")
                for line in audio:
                    out.frombytes(base64.b64decode(line["pcm_base64"]))
                self.assertEqual(len(out), expected)
                # A linear ramp stays linear: output sample k sits at input position k * rate / 48000.
                for k in range(0, expected - 2):
                    self.assertEqual(out[k], 6 * k * rate // 48000 - 12000)
                self.assertEqual(out[-1], ramp[-1])

    def test_a_stream_without_audio_writes_nothing(self):
        self.assertEqual(write([TimingMark(0.0, 0.1, "phoneme", "a1")]), [])

    def test_a_changed_sample_rate_is_a_bad_stream(self):
        with self.assertRaises(ValueError):
            write([AudioChunk(pcm([1] * 480), 24000), AudioChunk(pcm([1] * 480), 48000)])


class RelayTest(unittest.TestCase):
    def relay(self, engine):
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh", engine=engine)
        seen = []
        relay.on_event = lambda kind, speech_id, attrs: seen.append((kind, attrs))
        return relay, seen

    def test_an_audio_engine_clause_relays_as_valid_c2(self):
        relay, seen = self.relay(lambda relay: FakeEngine([AudioChunk(pcm([1] * 2400), 24000),
                                                           TimingMark(0.0, 0.05, "viseme", "a")]))
        utterance = relay.begin_utterance("line-1", generation=3)
        speech_id = relay.add_clause(utterance, "你好")
        relay.end_utterance(utterance)
        lines = collect(relay)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual({line["speech_id"] for line in lines}, {speech_id})
        self.assertEqual(lines[0]["turn_generation"], 3)
        self.assertEqual(lines[-1], {**lines[-1], "event": "complete", "total_samples": 4800})
        self.assertIn(("speech.finished", {"total_samples": 4800}), seen)

    def test_an_engine_failure_after_audio_ends_in_cancelled(self):
        relay, seen = self.relay(lambda relay: FakeEngine([AudioChunk(pcm([1] * 4800), 48000),
                                                           EngineError("unreachable")]))
        relay.speak("line-1", "你好")
        lines = collect(relay)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual([line["event"] for line in lines], ["speech.begin", "audio", "cancelled"])
        self.assertEqual((lines[-1]["reason"], lines[-1]["last_sample_sent"]), ("error", 4800))

    def test_gsv_remote_lines_pass_through_byte_identical_but_for_the_begin_s_gain(self):
        sent = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                ids = {k: body[k] for k in ("session_epoch", "turn_id", "speech_id")}
                lines = [
                    {"event": "speech.begin", **ids, "seq": 0, "schema": "endfield-speech-timeline-v1",
                     "clock": {"unit": "sample", "sample_rate": 48000, "origin": "first_pcm_sample"},
                     "format": "pcm_s16le", "channels": 1, "lang": "zh",
                     "engine": {"kind": "gsv", "gpt_sovits_commit": "1b47ca07", "variant": "v5dev"},
                     "expires_at_ms": body["expires_at_ms"]},
                    {"event": "segment", **ids, "seq": 1, "segment_index": 0, "norm_text": "你好",
                     "phones": ["n", "i3", "h", "ao3"], "word2ph": [2, 2], "start_sample": 0,
                     "semantic_tokens": 20, "token_hop_samples": 1920, "speech_samples": 38400,
                     "tail_silence_samples": 6400},
                    {"event": "audio", **ids, "seq": 2, "segment_index": 0, "start_sample": 0, "samples": 44800,
                     "pcm_base64": "AAAA"},
                    {"event": "cues", **ids, "seq": 3, "segment_index": 0, "revision": 1, "source": "mrte-attn",
                     "items": [{"start": 0, "end": 9600, "vowel": "i", "weight": 0.8, "confidence": 0.5}]},
                    {"event": "cues", **ids, "seq": 4, "segment_index": 0, "revision": 2, "source": "mfa",
                     "items": [{"start": 960, "end": 9600, "vowel": "i", "weight": 1.0, "confidence": 1.0}]},
                    {"event": "complete", **ids, "seq": 5, "total_samples": 44800, "segments": 1,
                     "cues_complete": True, "result": {"cue_warnings": []}}]
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.end_headers()
                for line in lines:
                    text = json.dumps(line, ensure_ascii=False)
                    sent.append(text)
                    self.wfile.write((text + "\n").encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        relay = SpeechRelay(f"http://127.0.0.1:{server.server_port}", epoch=1, character="voice_a", language="zh")
        relay.speak("line-1", "你好")
        lines = collect(relay)
        self.assertEqual([json.dumps(line, ensure_ascii=False) for line in lines],
                         [json.dumps({**json.loads(sent[0]), "gain": 1.0}, ensure_ascii=False), *sent[1:]])


if __name__ == "__main__":
    unittest.main()
