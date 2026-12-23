"""[motion:<text>|<seconds>] markers, the generated-motion prompt rule and the C1 perform behavior."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.markers import MarkerStream  # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
