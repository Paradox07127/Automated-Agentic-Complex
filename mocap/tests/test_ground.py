"""Standing a pose on a level floor: made-up joints, no models."""
from pathlib import Path
import sys
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import ground  # noqa: E402
from mocap.tests.mock_service import _pose  # noqa: E402

DT = 1 / 30
SEEN = np.ones(70, bool)


def tilted(joints, degrees, axis):
    """What a camera tilted by `degrees` gives for `joints`."""
    c, s = np.cos(np.radians(degrees)), np.sin(np.radians(degrees))
    turn = dict(x=[[1, 0, 0], [0, c, -s], [0, s, c]], z=[[c, -s, 0], [s, c, 0], [0, 0, 1]])[axis]
    return joints @ np.array(turn).T


class GroundTests(unittest.TestCase):
    def test_a_tilted_camera_does_not_lean_the_body(self):
        level = ground.Ground()(_pose(0).astype(float), SEEN, DT)[0]
        for axis in 'xz':
            stand = ground.Ground()
            for _ in range(5):
                joints, down = stand(tilted(_pose(0).astype(float), 20, axis), SEEN, DT)
            self.assertLess(np.abs(joints - level).max(), 0.02, axis)
            self.assertEqual(down, [True, True])

    def test_a_body_without_legs_in_the_picture_stands_and_takes_its_own_legs_back_smoothly(self):
        guess, seen = _pose(0).astype(float), SEEN.copy()
        guess[11:21, 1] += 0.6  # the legs guessed up in the air
        seen[11:21] = False
        stand = ground.Ground()
        joints, down = stand(guess, seen, DT)
        self.assertLess(joints[[13, 14], 1].max(), -0.8)
        self.assertEqual(down, [True, True])
        out = [stand(guess, SEEN, DT)[0][13, 1] for _ in range(40)]
        self.assertAlmostEqual(out[-1], (guess[13] - guess[[9, 10]].mean(0))[1], places=3)
        self.assertLess(np.abs(np.diff(out)).max(), 0.12)

    def test_the_foot_in_the_air_carries_nobody_wherever_the_person_is_in_the_picture(self):
        stand = ground.Ground()
        for k in range(30):
            joints = _pose(0).astype(float)
            joints[[14, 18, 19, 20], 1] += min(0.02 * k, 0.3)
            _, down = stand(joints + [0.05 * k, 0, 0], SEEN, DT)
        self.assertEqual(down, [True, False])

    def test_a_foot_that_trembles_carries_on_at_any_frame_rate(self):
        for rate in (30, 60):
            stand, down = ground.Ground(), []
            for k in range(rate):
                joints = _pose(0).astype(float)
                joints[[13, 15, 16, 17]] += [0.006 * (-1) ** k, 0.02, 0]
                down.append(stand(joints, SEEN, 1 / rate)[1])
            self.assertTrue(np.all(down), rate)

    def test_the_feet_carry_at_the_same_moments_at_any_frame_rate(self):
        downs = []
        for rate in (30, 60):
            stand, down = ground.Ground(), []
            for k in range(2 * rate):
                joints = _pose(0).astype(float)
                joints[[13, 15, 16, 17]] += [0.05 * np.sin(4 * np.pi * k / rate), 0.02, 0]
                down.append(stand(joints, SEEN, 1 / rate)[1])
            downs.append(down[::rate // 30])
        self.assertIn([False, True], downs[0])
        np.testing.assert_array_equal(*downs)

    def test_of_two_feet_as_low_the_one_that_stays_with_the_background_carries(self):
        """A foot lifted in front of a camera looks like one that goes back on the floor."""
        stand, steps = ground.Ground(), ground.Steps()
        for k in range(10):
            joints = _pose(0).astype(float)
            joints[[13, 15, 16, 17]] += [0.03 * k, 0.005, -0.02 * k]
            pan = 0.02  # of the picture's height, a frame: the camera turns meanwhile
            flat = joints[:, :2] * [0.4, -0.4] + [0.8 + pan * k, 0.5]
            _, down = stand(joints, SEEN, DT, steps(flat, joints, np.array([[1, 0, pan], [0, 1, 0]]), DT))
        self.assertEqual(down, [False, True])
        self.assertIsNone(steps(flat, joints, None, DT))


if __name__ == '__main__':
    unittest.main()
