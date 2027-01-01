"""The pose fitted to a picture and to its mirror image, with what the pictures before showed."""
from pathlib import Path
import sys
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap.fit import ANGLES, INNER, PLACES, SIDES, SIGNS, TimedFit  # noqa: E402
from mocap.smoothing import _angle, _from_euler  # noqa: E402

SEEN, HIDDEN = 3 + 30, 3 + 40  # an angle that the 2D joints tell, and one that they tell nothing of


def view(params, mirrored=False):
    """The network's answer that fits `params`, of whose angles its 2D joints tell only SEEN and the turn of the body."""
    params = np.asarray(params, np.float32)
    joints = np.repeat(params[SEEN], 140).reshape(70, 2) + np.arange(70)[:, None]
    if mirrored:
        params = params[PLACES] * SIGNS
    slopes = np.zeros((1, 60, 68), np.float32)
    seen = PLACES[SEEN] if mirrored else SEEN
    for row, angle in enumerate((3, 4, 5, seen)):
        slopes[0, row, angle - ANGLES.start] = 5
    start, off, scale = params[None, 3:71].copy(), np.zeros((1, 60), np.float32), params[None].copy()
    start[0, 65:] = 0
    return {'mhr_params': scale, 'shape_params': np.zeros((1, 45), np.float32), 'joints_2d': (joints[SIDES] if mirrored else joints)[None], **dict(zip(INNER, (start, slopes, off)))}


class TimedFitTests(unittest.TestCase):
    def setUp(self):
        self.params = np.zeros(204, np.float32)
        self.params[ANGLES] = np.random.default_rng(0).uniform(-.4, .4, 65)
        self.params[68:] = np.random.default_rng(1).uniform(-.2, .2, 136)

    def fit(self, *pictures, fps=30):
        fit = TimedFit()
        return np.array([fit(1 + n / fps, *views)[0] for n, views in enumerate(pictures)])

    def test_a_pose_and_its_mirror_image_are_one_pose(self):
        views = view(self.params), view(self.params, mirrored=True)
        [pose] = self.fit(views)
        np.testing.assert_allclose(pose[3:], self.params[3:], atol=1e-5)
        np.testing.assert_allclose(TimedFit()(1, *views)[2], views[0]['joints_2d'][0], atol=1e-5)

    def test_what_the_two_say_otherwise_is_met_halfway(self):
        other = self.params.copy()
        other[SEEN] += .2
        [pose] = self.fit((view(self.params), view(other, mirrored=True)))
        self.assertAlmostEqual(pose[SEEN], self.params[SEEN] + .1, places=3)

    def test_a_side_on_turn_that_the_two_write_otherwise_is_one_turn(self):
        """Near a quarter turn the same way to face is written with the other two angles half a turn on."""
        side, same = self.params.copy(), self.params.copy()
        side[3:6], same[3:6] = [.1, 1.56, .1], [.1 + np.pi, np.pi - 1.56, .1 - np.pi]
        for straight, other in ((side, same), (same, side)):
            pictures = [(view(straight), view(other, mirrored=True)), (view(side), None), (view(same), None)]
            for pose in self.fit(*pictures, fps=100):
                self.assertLess(_angle(_from_euler(pose[3:6]), _from_euler(side[3:6])), .01)

    def test_the_one_that_took_front_for_back_is_left_out(self):
        turned = self.params.copy()
        turned[4] += np.pi
        right = view(self.params), view(self.params, mirrored=True)
        for wrong in ((view(turned), right[1]), (right[0], view(turned, mirrored=True))):
            poses = self.fit(right, wrong, right)
            np.testing.assert_allclose(poses[:, ANGLES], np.tile(self.params[ANGLES], (3, 1)), atol=.02)

    def test_a_picture_without_its_mirror_image_differs_from_the_mean_as_the_last_did(self):
        other, fit, got = self.params.copy(), TimedFit(), []
        other[SEEN] += .2
        for n in range(12):  # 60 pictures a second
            both = fit.wants_mirror(1 + n / 60)
            self.assertEqual(both, n % 2 == 0)
            pose, _, flat = fit(1 + n / 60, view(self.params), view(other, mirrored=True) if both else None)
            got.append([pose[SEEN] - self.params[SEEN], flat[5, 0] - 5 - self.params[SEEN]])
        np.testing.assert_allclose(got, .1, atol=.002)

    def test_after_two_that_disagree_the_next_is_read_both_ways_too(self):
        turned, fit = self.params.copy(), TimedFit()
        turned[4] += np.pi
        for n in range(4):
            self.assertTrue(fit.wants_mirror(1 + n / 60))
            fit(1 + n / 60, view(turned), view(self.params, mirrored=True))

    def test_an_angle_that_the_picture_does_not_tell_shakes_less_and_one_it_tells_keeps_up(self):
        rng, swing, pictures = np.random.default_rng(2), [], []
        for n in range(90):
            params = self.params.copy()
            params[HIDDEN] += rng.normal(0, .1)
            params[SEEN] += .5 * np.sin(n / 30 * 2 * np.pi)
            swing.append(params[[HIDDEN, SEEN]])
            pictures.append((view(params), view(params, mirrored=True)))
        swing, got = np.array(swing)[10:], self.fit(*pictures)[10:, [HIDDEN, SEEN]]
        shake = np.abs(np.diff(got[:, 0])).mean() / np.abs(np.diff(swing[:, 0])).mean()
        self.assertLess(shake, .75)
        self.assertLess(np.abs(got[:, 1] - swing[:, 1]).max(), .05)


if __name__ == '__main__':
    unittest.main()
