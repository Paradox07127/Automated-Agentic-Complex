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
        out.append(smoother(params, np.zeros(45), np.zeros(2), DT)[0][smoothing.ROOT])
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
        legs, seen = smoothing.LegSmoother(), np.ones(70, bool)
        seen[[11, 13]] = False  # the left knee and ankle
        noise = np.random.default_rng(0).normal(0, .1, (60, 70, 3))
        out = np.array([legs(joints, seen, DT) - joints[[9]] for joints in noise])
        moved = np.linalg.norm(np.diff(out, axis=0), axis=-1).mean(axis=0)
        self.assertLess(moved[13], .05)
        self.assertGreater(moved[14], .15)

    def test_a_finished_clip_has_no_lag(self):
        place = np.linspace(0, 6, 60)[:, None] * [1, 0]
        steady = smoothing.steady_whole([(np.zeros(204), np.zeros(45), p) for p in place], DT)
        self.assertLess(np.abs(np.array([pose[2] for pose in steady])[10:-10] - place[10:-10]).max(), .02)


if __name__ == '__main__':
    unittest.main()
