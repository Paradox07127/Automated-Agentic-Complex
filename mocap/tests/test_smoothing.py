"""Steadying a pose: made-up angles and joints, no models."""
from pathlib import Path
import sys
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import smoothing  # noqa: E402

DT = 1 / 30


def facing(angles):
    """Where the front of a body turned by these Euler angles points."""
    return smoothing._from_euler(np.asarray(angles, float))[:, 2]


def degrees(a, b):
    return np.degrees(np.arccos(np.clip(a @ b, -1, 1)))


def smooth(turns):
    """The Euler angles that come out for a body with these going in."""
    smoother, out = smoothing.PoseSmoother(), []
    for turn in turns:
        params = np.zeros(204, np.float32)
        params[smoothing.ROOT] = turn
        out.append(smoother(params, np.zeros(45), DT)[0][smoothing.ROOT])
    return out


class SmoothingTests(unittest.TestCase):
    def test_an_even_turn_stays_even_where_its_euler_angles_jump(self):
        leaning = smoothing._from_euler(np.array([.1, 0, 0]))
        turns = [smoothing._to_euler(smoothing._matrix(np.array([0, a, 0])) @ leaning) for a in np.arange(0, 2 * np.pi, .1)]
        self.assertGreater(np.abs(np.diff(turns, axis=0)).max(), 1)  # they do jump
        for given, got in zip(turns, smooth(turns)):
            self.assertLess(degrees(facing(given), facing(got)), 15)

    def test_front_taken_for_back_for_a_moment_does_not_turn_the_body(self):
        front, back = [0, 0, 0], [0, 3, 0]
        out = smooth([front] * 10 + [back] * 2 + [front] * 5)
        self.assertLess(max(degrees(facing(front), facing(got)) for got in out), 1)
        stays = smooth([front] * 10 + [back] * 10)
        self.assertLess(degrees(facing(back), facing(stays[-1])), 1)

    def test_a_leg_outside_the_picture_keeps_still_and_one_inside_moves(self):
        limbs, seen = smoothing.LimbSmoother(), np.ones(70, bool)
        seen[[11, 13]] = False  # the left knee and ankle
        noise = np.random.default_rng(0).normal(0, .1, (60, 70, 3))
        out = np.array([limbs(joints, seen, DT) - joints[[9]] for joints in noise])
        moved = np.linalg.norm(np.diff(out, axis=0), axis=-1).mean(axis=0)
        self.assertLess(moved[13], .05)
        self.assertGreater(moved[14], .15)

    def test_an_arm_or_hand_outside_the_picture_keeps_still_and_what_shows_of_it_moves(self):
        noise = np.random.default_rng(0).normal(0, .1, (60, 70, 3))
        moved = {}
        for unseen in ((7, 62), (62,)):
            limbs, seen = smoothing.LimbSmoother(), np.ones(70, bool)
            seen[list(unseen)] = False
            out = np.array([limbs(joints, seen, DT) for joints in noise])
            for name, joint, parent in (('elbow', 7, 5), ('wrist', 62, 7), ('finger', 49, 7), ('other wrist', 41, 8)):
                moved[unseen, name] = np.linalg.norm(np.diff(out[:, joint] - out[:, parent], axis=0), axis=-1).mean()
        self.assertLess(max(moved[(7, 62), part] for part in ('elbow', 'wrist', 'finger')), .02)
        self.assertLess(max(moved[(62,), part] for part in ('wrist', 'finger')), .02)
        self.assertGreater(min(moved[(62,), 'elbow'], moved[(62,), 'other wrist']), .15)
        # Nor does it go on to the guess of a still picture.
        still = limbs(noise[0], seen, DT, still=True)
        np.testing.assert_allclose(still[62] - still[7], out[-1, 62] - out[-1, 7])

    def test_a_leg_back_in_the_picture_is_let_go_as_soon_at_any_frame_rate(self):
        places = []
        for rate in (30, 60):
            limbs, seen, joints = smoothing.LimbSmoother(), np.ones(70, bool), np.zeros((70, 3))
            seen[[11, 13]] = False
            for _ in range(rate):
                limbs(joints, seen, 1 / rate)
            joints[13] = [0, 1, 0]
            seen[:] = True
            places.append([limbs(joints, seen, 1 / rate)[13, 1] for _ in range(rate // 2)][rate // 5 - 1])
        self.assertGreater(min(places), .1)
        self.assertLess(max(places), .9)
        self.assertAlmostEqual(*places, delta=.08)

    def test_a_hidden_forearm_that_comes_back_turned_round_keeps_its_length(self):
        limbs, seen, joints, out = smoothing.LimbSmoother(), np.ones(70, bool), np.zeros((70, 3)), []
        for k in range(45):
            seen[62] = k >= 15
            joints[range(42, 63)] = [0.01, -0.25 if k < 10 else 0.25, 0]
            out.append(limbs(joints, seen, DT)[62])
        lengths = np.linalg.norm(out, axis=1)
        self.assertGreater(lengths.min(), 0.24)
        ways = np.array(out) / lengths[:, None]
        self.assertLess(max(map(degrees, ways[1:], ways)), 40)
        self.assertLess(degrees(ways[-1], np.array([0.04, 1, 0])), 2)

    def test_a_finished_clip_has_no_lag(self):
        bend = np.linspace(0, 1.5, 60)
        steady = smoothing.steady_whole([(np.full(204, b), np.zeros(45)) for b in bend], DT)
        self.assertLess(np.abs(np.array([pose[0][80] for pose in steady])[10:-10] - bend[10:-10]).max(), .02)


if __name__ == '__main__':
    unittest.main()
