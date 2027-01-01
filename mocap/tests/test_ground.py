"""Standing a pose on a level floor: made-up joints, no models."""
from pathlib import Path
import sys
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import ground, smoothing  # noqa: E402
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
                joints[[13, 15, 16, 17]] += [0.07 * np.sin(4 * np.pi * k / rate), 0.02, 0]
                down.append(stand(joints, SEEN, 1 / rate)[1])
            downs.append(down[::rate // 30])
        self.assertIn([False, True], downs[0])
        np.testing.assert_array_equal(*downs)

    def test_a_foot_that_stands_carries_on_while_the_other_swings(self):
        stand, downs = ground.Ground(), []
        for k in range(30):
            joints = _pose(0).astype(float)
            joints[[14, 18, 19, 20]] += [0.15 * np.sin(np.pi * k * DT * 3), 0.02, 0]
            # The camera's shake is taken for a foot's speed over the background, in m/s.
            downs.append(stand(joints, SEEN, DT, np.array([[0.4, 0], [0.3, 0]]))[1])
        self.assertTrue(np.all(downs, axis=0)[0], downs)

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

    def test_the_foot_that_stands_carries_while_the_camera_walks_along(self):
        """The floor is nearer than the background: past such a camera it goes back faster, and the feet on it do too."""
        stand, feet = ground.Ground(), ([13, 15, 16, 17], [14, 18, 19, 20])
        for k in range(90):
            step, s = divmod(k * DT / 0.5, 1)  # half a second each
            swings = int(step % 2)
            joints, speeds = _pose(0).astype(float), np.full((2, 2), [-1.3, 0])
            joints[feet[1 - swings], 0] += 0.3 - 0.6 * s
            joints[feet[swings]] += [-0.3 + 1.2 * (s - np.sin(2 * np.pi * s) / (2 * np.pi)) - 0.6 * s, 0.06 * np.sin(np.pi * s), 0]
            speeds[swings, 0] += 2.4 * (1 - np.cos(2 * np.pi * s))
            down = stand(joints, SEEN, DT, speeds)[1]
            if step:
                self.assertTrue(down[1 - swings], (step, s))
                self.assertFalse(down[swings] and 0.25 < s < 0.75, (step, s))

    def test_the_foot_that_stands_carries_once_the_camera_has_stopped(self):
        """Both feet on the floor show that it no longer goes past."""
        stand = ground.Ground()
        for _ in range(60):
            joints, speeds = _pose(0).astype(float), np.array([[-1.4, 0], [1.4, 0]])
            joints[[14, 18, 19, 20], 1] += 0.06
            stand(joints, SEEN, DT, speeds)
        for _ in range(60):
            stand(_pose(0).astype(float), SEEN, DT, np.zeros((2, 2)))
        for k in range(10):
            joints = _pose(0).astype(float)
            joints[[14, 18, 19, 20]] += [-1.5 * DT * k, 0.01, 0]
            down = stand(joints, SEEN, DT, np.array([[0, 0], [-1.5, 0]]))[1]
        self.assertEqual(down, [True, False])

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

    def test_a_body_that_turns_with_its_legs_unseen_steps_round_on_the_floor(self):
        """What the picture says of its feet is a guess: she stood now on one and now on the other, or hung in the air with both let go."""
        seen, still = SEEN.copy(), _pose(0).astype(float)
        seen[11:21] = False
        for rate in (24, 60):
            for speed in (0, 1, 4):  # radians a second
                stand, was, steps, twisted = ground.Ground(), None, np.zeros(2, int), 0
                for k in range(3 * rate):
                    joints = still @ smoothing._matrix(np.array([0, speed * k / rate, 0])).T
                    out, down = stand(joints, seen, 1 / rate, np.array([[.1 + k % 2, 0], [1.1 - k % 2, 0]]))
                    feet = out[[[13, 15, 16, 17], [14, 18, 19, 20]]]
                    self.assertTrue(any(down), (rate, speed, k))
                    np.testing.assert_allclose(feet[down][:, 1:, 1].min(axis=1), ground.STAND[7, 1], atol=1e-6)
                    for foot in (0, 1):
                        if was and down[foot] and was[1][foot]:
                            np.testing.assert_allclose(feet[foot], was[0][foot], atol=1e-9)
                        steps[foot] += was is not None and was[1][foot] and not down[foot]
                    front, toes = np.cross(out[9] - out[10], [0, 1, 0]), feet[:, 1] - feet[:, 3]
                    ways = [np.arctan2(v[0], v[2]) for v in (front, *toes)]
                    twisted = max(twisted, *(abs((way - ways[0] + np.pi) % (2 * np.pi) - np.pi) for way in ways[1:]))
                    was = feet, down
                self.assertEqual(steps.min() > 1, speed > 0, (rate, speed, steps))
                self.assertLess(np.degrees(twisted), 65 if speed < 4 else 100, (rate, speed))

    def test_a_leg_held_up_comes_down_beside_the_other_when_the_picture_loses_both(self):
        stand, joints, seen, up = ground.Ground(), _pose(0).astype(float), SEEN.copy(), [11, 13, 15, 16, 17]
        joints[up] = joints[9] + tilted(joints[up] - joints[9], 70, 'z')
        for _ in range(20):
            self.assertEqual(stand(joints, SEEN, DT)[1], [False, True])
        seen[11:21] = False
        after = [stand(joints, seen, DT) for _ in range(60)]
        self.assertTrue(all(any(down) for _, down in after))
        self.assertLess(np.abs(after[-1][0][[13, 14]] - ground.STAND[[4, 5]]).max(), ground.ASTRAY)
        self.assertEqual(after[-1][1], [True, True])

    def test_made_up_legs_hang_from_the_hips_whichever_way_the_body_lies(self):
        seen = SEEN.copy()
        seen[11:21] = False
        for degrees in (0, 80, 90, 100):  # upright, then on the side
            joints = ground.Ground()(tilted(_pose(0).astype(float), degrees, 'z'), seen, DT)[0]
            np.testing.assert_allclose(joints[[9, 10]].mean(0), 0, atol=1e-9)
            self.assertGreater((joints[9] - joints[10])[0], 0.16, degrees)


if __name__ == '__main__':
    unittest.main()
