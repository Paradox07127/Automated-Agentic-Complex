"""motion.stage: where a generated motion that goes somewhere may end on the desktop stage."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.stage import end_for, fits  # noqa: E402

FRONT = {"x": 0.0, "depth": 0.0, "near": 0.0, "far": 4.9, "width": 3.8, "z0": 3.07}  # on the front line, mid screen


class StageTest(unittest.TestCase):
    def test_the_ground_is_wider_farther_back(self):
        across = [[0.0, 0.0], [-2.5, 0.0]]
        self.assertFalse(fits(FRONT, across))
        self.assertTrue(fits({**FRONT, "depth": 3.0}, across))
        self.assertFalse(fits({**FRONT, "depth": 4.0}, [[0.0, 0.0], [0.0, -1.0]]))
        # Kept in place she still has the stage's own edges.
        self.assertFalse(fits({**FRONT, "x": 1.6, "within": 0.5}, [[0.0, 0.0], [-0.4, 0.0]]))
        self.assertTrue(fits({**FRONT, "within": 0.5}, [[0.0, 0.0], [-0.4, 0.0]]))
        self.assertFalse(fits({**FRONT, "within": 0.5}, [[0.0, 0.0], [-0.6, 0.0]]))
        # Pushed off the stage by something else she still does what stays in place.
        self.assertTrue(fits({**FRONT, "x": 3.0}, [[0.0, 0.0], [0.05, 0.0]]))

    def test_a_way_with_no_room_turns_unless_the_words_name_it(self):
        forward = end_for(FRONT, [[0.0, 4.0]], "A person walks forward.")
        self.assertEqual((abs(forward["turned"]), round(forward["z"], 6)), (90, 0.0))
        self.assertTrue(fits(FRONT, [[forward["x"], forward["z"]]]))
        self.assertIsNone(end_for(FRONT, [[0.0, 4.0]], "A person walks toward someone."))
        left = end_for(FRONT, [[-3.6, 0.0]], "A person side steps to the left.")
        self.assertEqual((left["turned"], left["x"] < -1), (0, True))
        self.assertIsNone(end_for({**FRONT, "x": 1.6}, [[-3.6, 0.0]], "A person side steps to the left."))


if __name__ == "__main__":
    unittest.main()
