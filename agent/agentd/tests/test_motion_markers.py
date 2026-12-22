"""[motion:<text>|<seconds>] markers, the generated-motion prompt rule and the C1 perform behavior."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1_files  # noqa: E402
from brain.markers import MarkerStream  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C1-agent-events" / "fixtures"
WAVE = [("waves her right hand happily", 3.0)]


def run(chunks):
    """(text, intents, motions) of a whole reply fed chunk by chunk."""
    stream = MarkerStream()
    out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
    return "".join(o[0] for o in out), [i for o in out for i in o[1]], stream.motions


class MotionMarkerTest(unittest.TestCase):
    def test_a_valid_motion_marker_is_parsed_and_stripped(self):
        self.assertEqual(run(["[intent:greet][motion:waves her right hand happily|3]你好。"]),
                         ("你好。", ["greet"], [WAVE]))
        self.assertEqual(run(["你好[motion:waves her", " right hand happily|", "3]。"]), ("你好。", [], [WAVE]))
        long = "a slow bow " * 15  # 165 characters: longer than any other marker may be
        self.assertEqual(run([f"[motion:{long.strip()[:160]}|2.5]好"]),
                         ("好", [], [[(long.strip()[:160], 2.5)]]))
        self.assertEqual(run(["[motion:waves her hand|2 > walks to the right|3>bows|2]好"]),
                         ("好", [], [[("waves her hand", 2.0), ("walks to the right", 3.0), ("bows", 2.0)]]))

    def test_a_bad_motion_marker_is_dropped_and_still_stripped(self):
        for marker in ("[motion:" + "a" * 161 + "|3]",  # too long a text
                       "[motion:ab|3]",  # too short a text
                       "[motion:waves her right hand|0]", "[motion:waves her right hand|7]",
                       "[motion:waves her hand|5 > bows|6]",  # over 10 s together
                       "[motion:waves|1 > bows|1 > jumps|1 > spins|1]", "[motion:waves her hand > bows|3]",
                       "[motion:waves her right hand|x]", "[motion:waves her right hand]",
                       "[motion:挥手|3]", "[motion:waves her right hand " + "很开心" * 20 + "|3]"):  # non-ASCII
            with self.subTest(marker=marker):
                self.assertEqual(run([f"[intent:acknowledge]{marker}好的。"]), ("好的。", ["acknowledge"], []))

    def test_non_control_brackets_and_url_markdown_links_are_preserved(self):
        self.assertEqual(run(["[note: keep me] 看 [http://example.com](https://example.com)"]),
                         ("[note: keep me] 看 http://example.com", [], []))

    def test_a_link_target_ends_at_its_balancing_parenthesis(self):
        page = "see [docs](https://en.wikipedia.org/wiki/Foo_(bar)) ok"
        self.assertEqual(run([page]), ("see docs ok", [], []))
        self.assertEqual(run([page[:30], page[30:47], page[47:]]), ("see docs ok", [], []))
        self.assertEqual(run([r"[a](b\)c) end"]), ("a end", [], []))
        self.assertEqual(run(["真好笑[叹气](clears throat)，看[文档](https://example.com)（完）"]),
                         ("真好笑[叹气](clears throat)，看文档（完）", [], []))


class PerformBehaviorTest(unittest.TestCase):
    def test_the_shared_fixture_passes_and_the_invalid_sample_fails(self):
        self.assertEqual(c1_files.check_file(json.loads((FIXTURES / "14-perform.json").read_text(encoding="utf-8"))), [])
        self.assertTrue(c1_files.check_file(json.loads((FIXTURES / "invalid" / "14-perform-bad-motion.json").read_text(encoding="utf-8"))))


if __name__ == "__main__":
    unittest.main()
