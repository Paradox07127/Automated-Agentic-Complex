import glob
import json
import os
import unittest

from validate import check

HERE = os.path.dirname(os.path.abspath(__file__))


def example(name):
    with open(os.path.join(HERE, "examples", name), encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


def lines(events):
    return [json.dumps(e) for e in events]


class ExamplesTest(unittest.TestCase):
    def test_examples(self):
        paths = sorted(glob.glob(os.path.join(HERE, "examples", "*.ndjson")))
        for p in paths:
            with open(p, encoding="utf-8") as f:
                err = check(f.readlines())
            with self.subTest(os.path.basename(p)):
                if os.path.basename(p).startswith("ok-"):
                    self.assertIsNone(err)
                else:
                    self.assertIsNotNone(err)


class EngineKindTest(unittest.TestCase):
    def test_begin_needs_engine_kind(self):
        for engine in ({"gpt_sovits_commit": "1b47ca07", "variant": "v5dev"}, {"kind": ""}, {"kind": 1}, "gsv"):
            with self.subTest(engine=engine):
                events = example("ok-basic.ndjson")
                events[0]["engine"] = engine
                self.assertEqual(check(lines(events)), "engine.kind")

    def test_provider_is_an_optional_string(self):
        events = example("ok-basic.ndjson")
        events[0]["engine"]["provider"] = "local"
        self.assertIsNone(check(lines(events)))
        events[0]["engine"]["provider"] = 3
        self.assertEqual(check(lines(events)), "engine.provider")

    def test_gsv_segment_needs_tokens_and_hop(self):
        for key in ("semantic_tokens", "token_hop_samples"):
            with self.subTest(key):
                events = example("ok-basic.ndjson")
                del events[1][key]
                self.assertIsNotNone(check(lines(events)))

    def test_other_engines_skip_the_token_checks(self):
        events = example("ok-basic.ndjson")
        events[0]["engine"] = {"kind": "gsv-cpp"}
        for e in events:
            if e["event"] == "segment":
                del e["semantic_tokens"], e["token_hop_samples"]
        self.assertIsNone(check(lines(events)))
        events[1].update(semantic_tokens=7, token_hop_samples=640)
        self.assertIsNone(check(lines(events)))

    def test_new_cue_sources(self):
        for source in ("viseme", "char-align", "phoneme-align"):
            with self.subTest(source):
                events = example("ok-basic.ndjson")
                cues = next(e for e in events if e["event"] == "cues")
                cues["source"] = source
                self.assertIsNone(check(lines(events)))


class GainTest(unittest.TestCase):
    def test_gain_is_an_optional_number_from_0_to_4(self):
        events = example("ok-basic.ndjson")
        self.assertIsNone(check(lines(events)))
        for gain in (0, 0.5, 1, 1.0, 3.98, 4):
            with self.subTest(gain=gain):
                events[0]["gain"] = gain
                self.assertIsNone(check(lines(events)))
        for gain in (-0.1, 4.5, "1", True, None):
            with self.subTest(gain=gain):
                events[0]["gain"] = gain
                self.assertEqual(check(lines(events)), "gain")


if __name__ == "__main__":
    unittest.main()
