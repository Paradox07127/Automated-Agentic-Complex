"""[motion:<text>|<seconds>] markers in a reply."""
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

    def test_she_makes_what_fits_of_a_motion_marker_that_asks_for_too_much(self):
        for marker, made in (("dances happily|8", [("dances happily", 6.0)]),
                             ("waves her hand|5 > bows|6", [("waves her hand", 5.0), ("bows", 5.0)]),
                             ("jumps up|2 > turns around|1 > bows|2 > waves her hand|2", [("jumps up", 2.0), ("turns around", 1.0), ("bows", 2.0)]),
                             ("dances happily|6 > turns around|4 > bows|2", [("dances happily", 6.0), ("turns around", 4.0)])):
            with self.subTest(marker=marker):
                self.assertEqual(run([f"[motion:{marker}]好"]), ("好", [], [made]))

    def test_an_act_without_seconds_is_made_and_does_not_cost_her_the_others(self):
        for marker, made in (("does one full twirl on the spot > bows deeply|4", [("does one full twirl on the spot", 3.0), ("bows deeply", 4.0)]),
                             ("waves her right hand", [("waves her right hand", 3.0)])):
            with self.subTest(marker=marker):
                self.assertEqual(run([f"[motion:{marker}]好"]), ("好", [], [made]))

    def test_a_bad_motion_marker_is_dropped_and_still_stripped(self):
        for marker in ("[motion:" + "a" * 161 + "|3]", "[motion:waves her right hand|x]", "[motion:|3]"):
            with self.subTest(marker=marker):
                self.assertEqual(run([f"[intent:acknowledge]{marker}好的。"]), ("好的。", ["acknowledge"], []))
