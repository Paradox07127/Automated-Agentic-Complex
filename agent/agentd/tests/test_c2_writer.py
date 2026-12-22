from array import array
import base64
import importlib.util
import json
import math
from pathlib import Path
import sys
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, ClauseStream, EngineError  # noqa: E402
from voice.providers.c2_writer import C2Writer, c2_items  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402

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
    kind, provider = "cloud", "gsv_remote"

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

    def test_native_stream_rejects_half_a_sample(self):
        with self.assertRaises(ValueError):
            write([AudioChunk(pcm([0]), 48000), AudioChunk(bytes([123]), 48000)])

    def test_a_changed_sample_rate_is_a_bad_stream(self):
        with self.assertRaises(ValueError):
            write([AudioChunk(pcm([1] * 480), 24000), AudioChunk(pcm([1] * 480), 48000)])

    def resampled(self, groups, rate):
        audio, _ = self.check(write([AudioChunk(pcm(g), rate) for g in groups]))
        got = array("h")
        for line in audio:
            got.frombytes(base64.b64decode(line["pcm_base64"]))
        return got

    def test_24khz_speech_comes_out_at_48khz_without_an_image_above_12khz(self):
        import numpy as np
        t = np.arange(24000) / 24000
        x = sum(3000 * np.sin(2 * np.pi * f * t) for f in (300, 3000, 7000, 10000)).round().astype(int).tolist()
        y = np.array(self.resampled([x[:1000], [], x[1000:5800], x[5800:]], 24000), dtype=float)
        self.assertEqual(len(y), 48000)
        spectrum = np.abs(np.fft.rfft(y[4800:-4800] * np.hanning(38400))) ** 2  # 1.25 Hz bins, the edges left out
        image = spectrum[10000:].sum() / spectrum.sum()  # above 12.5 kHz
        self.assertLess(10 * np.log10(image), -60)
        tone = 2 * np.abs(np.fft.rfft(y[4800:-4800])[2400]) / 38400  # the 3 kHz tone keeps its level
        self.assertAlmostEqual(tone, 3000, delta=30)

    def test_any_rate_resamples_alike_however_its_chunks_fall(self):
        cases = [
            (24000, [[-32768, 32767, 0, -1, 1], [], [12345]]),
            (16000, [[777]]),
            (44100, [[(i * 997 % 65535) - 32768 for i in range(137)], [(i * 521 % 65535) - 32768 for i in range(89)]]),
            (96000, [[1000, -1000, 2000, -2000, 3000], [4000, -4000]]),
            (32000, [[], [500], [-500, 1500]]),
        ]
        for rate, groups in cases:
            with self.subTest(rate=rate, sizes=[len(g) for g in groups]):
                flat = [s for g in groups for s in g]
                got = self.resampled(groups, rate)
                self.assertEqual(len(got), -(-len(flat) * 48000 // rate))
                self.assertEqual(got, self.resampled([flat], rate))

    def test_a_long_piece_resamples_in_short_lines_without_a_large_buffer(self):
        import tracemalloc
        x = [round(8000 * math.sin(i * 0.05)) for i in range(5 * 24000)]  # 5 s at 24 kHz in one piece
        tracemalloc.start()
        try:
            lines = write([AudioChunk(pcm(x), 24000)])
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        audio, _ = self.check(lines)
        self.assertLess(peak, 32 << 20)
        self.assertLessEqual(max(line["samples"] for line in audio), 4800)
        pieces = [x[i:i + 100] for i in range(0, len(x), 100)]
        self.assertEqual(self.resampled([x], 24000), self.resampled(pieces, 24000))

    def test_silence_after_the_speech_is_its_tail_not_speech(self):
        for rate in (24000, 48000):
            with self.subTest(rate=rate):
                writer = C2Writer(REQUEST, "local", "breeze_cpp")
                lines = writer.feed(AudioChunk(pcm([1000] * (rate // 10)), rate)) + writer.silence(rate // 20) \
                    + writer.finish()
                self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
                segment = next(line for line in lines if line["event"] == "segment")
                self.assertEqual((segment["speech_samples"], segment["tail_silence_samples"]), (4800, 2400))
                self.assertEqual(lines[-1]["total_samples"], 7200)
                plain = C2Writer(REQUEST, "local", "breeze_cpp")
                segment = self.check(plain.feed(AudioChunk(pcm([1000] * (rate // 10)), rate)) + plain.finish())[1]
                self.assertEqual((segment["speech_samples"], segment["tail_silence_samples"]), (4800, 0))


class RelayTest(unittest.TestCase):
    def relay(self, engine):
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh", engine=engine)
        seen = []
        relay.on_event = lambda kind, speech_id, attrs: seen.append((kind, attrs))
        return relay, seen

    def test_an_audio_engine_clause_relays_as_valid_c2(self):
        relay, seen = self.relay(lambda relay: FakeEngine([AudioChunk(pcm([1] * 2400), 24000)]))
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


if __name__ == "__main__":
    unittest.main()
