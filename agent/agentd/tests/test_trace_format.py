import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from traces.trace_format import validate_stream  # noqa: E402

SAMPLE = Path(__file__).with_name("trace-sample.ndjson")


def sample():
    return [json.loads(line) for line in SAMPLE.read_text(encoding="utf-8").splitlines() if line.strip()]


class TraceFormatTest(unittest.TestCase):
    def test_sample_is_valid_and_covers_one_typed_turn_to_playback_end(self):
        events = sample()
        self.assertEqual(validate_stream(events), [])
        kinds = [e["kind"] for e in events]
        for kind in ("input.received", "model.finished", "speech.first_audio", "playback.ended", "gate.decided"):
            self.assertIn(kind, kinds)
        self.assertEqual({e["producer"] for e in events}, {"agentd", "tts", "avatar"})


if __name__ == "__main__":
    unittest.main()
