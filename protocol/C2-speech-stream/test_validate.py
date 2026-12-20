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

if __name__ == "__main__":
    unittest.main()
