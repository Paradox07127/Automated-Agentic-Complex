"""motion.stage: where a generated motion that goes somewhere may end on the desktop stage."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.stage import fits, way_for  # noqa: E402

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
        stage = {**FRONT, "near": -0.2}
        forward = way_for(stage, [[0.0, 0.0], [0.0, 2.0], [0.0, 4.0]], "A person walks forward.")
        self.assertEqual((abs(round(forward[-1][0], 6)) > 1, round(forward[-1][1], 6)), (True, 0.0))
        self.assertTrue(fits(stage, forward))
        self.assertIsNone(way_for(stage, [[0.0, 0.0], [0.0, 4.0]], "A person walks toward someone."))
        left = way_for(stage, [[0.0, 0.0], [-3.6, 0.0]], "A person side steps to the left.")
        self.assertEqual((left[-1][0] < -1, left[-1][1]), (True, 0.0))
        self.assertIsNone(way_for({**stage, "x": 1.6}, [[0.0, 0.0], [-3.6, 0.0]], "A person side steps to the left."))

    def test_the_whole_way_stays_on_the_stage_not_its_end_alone(self):
        """Fails when a way that comes back to where it began passes for one that never left the stage."""
        stage = {**FRONT, "near": -0.6}
        way = way_for(stage, [[0.0, 0.0], [0.0, 1.5], [0.0, 0.0]], "A person walks in a circle.")
        self.assertTrue(fits(stage, way))
        self.assertGreater(max(abs(x) + abs(z) for x, z in way), 0.4)


if __name__ == "__main__":
    unittest.main()
