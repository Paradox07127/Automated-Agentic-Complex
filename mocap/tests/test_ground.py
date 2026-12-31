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

    def test_both_feet_let_go_in_a_jump_and_carry_again_after_it(self):
        for rate in (30, 60):
            stand, steps, down = ground.Ground(), ground.Steps(), []
            for k in range(rate):
                t = k / rate - 0.3
                high = max(0, 2 * t - 4.9 * t * t)  # in the air for 0.41 s
                joints = _pose(0).astype(float)
                flat = joints[:, :2] * [0.4, -0.4] + [0.8, 0.5 - 0.4 * high]
                down.append(stand(joints, SEEN, 1 / rate, steps(flat, joints, np.eye(2, 3), 1 / rate))[1])
            at = np.arange(rate) / rate - 0.3
            self.assertTrue(np.all(np.array(down)[(at < 0) | (at > 0.6)]), rate)
            self.assertFalse(np.any(np.array(down)[(at > 0.15) & (at < 0.4)]), rate)

    def test_feet_held_up_behind_somebody_on_their_knees_carry_nobody(self):
        joints = _pose(0).astype(float)
        for knee, foot in ((11, [13, 15, 16, 17]), (12, [14, 18, 19, 20])):
            joints[foot] += joints[knee] + [0, 0.15, -0.4] - joints[foot[0]]
        self.assertEqual(ground.Ground()(joints, SEEN, DT)[1], [False, False])

    def test_a_straight_leg_held_out_is_no_tilt_of_the_camera(self):
        stand, out = ground.Ground(), _pose(0).astype(float)
        leg = [11, 13, 15, 16, 17]
        out[leg] = out[9] + tilted(out[leg] - out[9], 50, 'z')
        out[[12, 14, 18, 19, 20], 0] += [0.045, 0.09, 0.09, 0.09, 0.09]  # the other foot under the body
        for _ in range(30):
            stand(_pose(0).astype(float), SEEN, DT)
        for _ in range(90):
            down = stand(out, SEEN, DT)[1]
        self.assertGreater(stand.up[1], np.cos(np.radians(3)))
        self.assertEqual(down, [False, True])

    def test_a_camera_that_rolls_leaves_both_feet_on_the_floor(self):
        stand, wide = ground.Ground(), _pose(0).astype(float)
        for side, leg in ((0.08, [11, 13, 15, 16, 17]), (-0.08, [12, 14, 18, 19, 20])):
            wide[leg, 0] += side
        for k in range(150):
            joints, down = stand(tilted(wide, min(k, 25), 'z'), SEEN, DT)
        self.assertEqual(down, [True, True])
        self.assertLess(abs(joints[13, 1] - joints[14, 1]), 0.02)

    def test_a_picture_with_collapsed_joints_is_passed_over(self):
        stand, steps, joints = ground.Ground(), ground.Steps(), _pose(0).astype(float)
        still = np.eye(2, 3)
        for body in (joints, joints * 0, joints, joints, joints):
            speed = steps(body[:, :2] * [0.4, -0.4], body, still, DT)
            stand(body, SEEN, DT, speed)
        np.testing.assert_allclose(speed, 0)
        self.assertGreater(stand.up[1], 0.99)

    def test_made_up_feet_let_go_together_when_the_body_turns(self):
        """What the picture says of them is a guess too: by it she stood now on one foot and now on the other."""
        seen, stand, downs = SEEN.copy(), ground.Ground(), []
        seen[11:21] = False
        for k in range(60):
            joints = _pose(0).astype(float)
            joints[:, [0, 2]] = joints[:, [0, 2]] @ np.array([[np.cos(a := 0.1 * max(k - 20, 0)), np.sin(a)], [-np.sin(a), np.cos(a)]])
            downs.append(stand(joints, seen, DT, np.array([[0.1 + k % 2, 0], [1.1 - k % 2, 0]]))[1])
        self.assertEqual({tuple(down) for down in downs[:20]}, {(True, True)})
        self.assertEqual({tuple(down) for down in downs[22:]}, {(False, False)})

    def test_made_up_legs_hang_from_the_hips_whichever_way_the_body_lies(self):
        seen = SEEN.copy()
        seen[11:21] = False
        for degrees in (0, 80, 90, 100):  # upright, then on the side
            joints = ground.Ground()(tilted(_pose(0).astype(float), degrees, 'z'), seen, DT)[0]
            np.testing.assert_allclose(joints[[9, 10]].mean(0), 0, atol=1e-9)
            self.assertGreater((joints[9] - joints[10])[0], 0.16, degrees)


if __name__ == '__main__':
    unittest.main()
