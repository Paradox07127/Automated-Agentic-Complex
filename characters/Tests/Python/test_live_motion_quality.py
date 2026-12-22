"""Unit tests for live_motion.skin_quality, path_of and the twist spread on synthetic rigs: no model or game assets."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS.parent / 'agent/agentd')]

from agentic_complex_build.live_motion import FPS, path_of, skin_quality  # noqa: E402
from agentic_complex_build.mmd import rotation  # noqa: E402
from agentic_complex_build.mmd.rig_math import spread_twists  # noqa: E402

RIG = dict(nodes=[dict(path='Root/a', position=[0., 0, 0]), dict(path='Root/a/b', position=[0., 1, 0])])
MODEL = dict(envelope={})


def turning(degrees):
    """(q, t) of 2 nodes over len(degrees) frames, node b turned about y by each angle, node a still."""
    half = np.radians(degrees)/2
    q = np.zeros((len(degrees), 2, 4)); q[:, :, 3] = 1
    q[:, 1, 1] = np.sin(half); q[:, 1, 3] = np.cos(half)
    t = np.zeros((len(degrees), 2, 3)); t[:, 1, 1] = 1
    return q, t


def steps_deg(q):
    q = q/np.linalg.norm(q, axis=-1, keepdims=True)
    return np.degrees(2*np.arccos(np.abs(np.sum(q[1:]*q[:-1], -1)).clip(0, 1)))


class SkinQualityTest(unittest.TestCase):
    def test_loop_counts_the_step_from_its_last_frame_to_its_first(self):
        q, t = turning([0., 30, 60, 90])
        quality = skin_quality(MODEL, RIG, q, t, loop=True)
        self.assertGreaterEqual(quality['skin_step_deg'], 90 - 1e-6)
        self.assertEqual(quality['skin_node'], 'b')


class PathTest(unittest.TestCase):
    def test_a_path_keeps_the_turn_and_leaves_the_pelvis_its_sway(self):
        t = np.arange(4*FPS)/FPS; sway = np.radians(8)*np.sin(2*np.pi*2*t)  # two steps a second
        still = np.zeros((len(t), 3)); walk = still.copy(); walk[:, 2] = t
        self.assertIsNone(path_of(still, sway*.2))
        path, yaw = path_of(walk, sway+np.radians(90)*np.clip(t-1, 0, 1))
        np.testing.assert_allclose(path, walk[:, [0, 2]])
        self.assertAlmostEqual(np.degrees(yaw[-FPS//2]-yaw[FPS//2]), 90, delta=3)
        self.assertLess(np.degrees(np.ptp(yaw[3*FPS:-FPS//2])), 3)


class SpreadTwistsTest(unittest.TestCase):
    def test_roll_crossing_180_degrees_turns_twist_nodes_smoothly(self):
        # Nodes: 0 upper arm, 1 its twist node, 2 the twist node's child, 3 the forearm whose roll the twists share.
        x = np.array([1.0, 0, 0]); rig = SimpleNamespace(q0=np.tile([0.0, 0, 0, 1], (4, 1)))
        twist = [(x, 3, [(1, x), (2, x)], (.25, .75))]
        roll = np.radians(np.linspace(170, 190, 21)); Q = np.tile([0.0, 0, 0, 1], (len(roll), 4, 1))
        Q[:, 3] = rotation.from_rotvec(roll[:, None]*x)
        spread_twists(rig, twist, Q)
        self.assertLess(steps_deg(Q[:, 1]).max(), 5)
        self.assertLess(steps_deg(Q[:, 2]).max(), 5)


if __name__ == '__main__':
    unittest.main()
