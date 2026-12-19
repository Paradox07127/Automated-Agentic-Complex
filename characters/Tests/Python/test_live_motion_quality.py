"""Unit tests for live_motion.skin_quality."""
from pathlib import Path
import sys
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS.parent / 'agent/agentd')]

from agentic_complex_build.live_motion import skin_quality  # noqa: E402

RIG = dict(nodes=[dict(path='Root/a', position=[0., 0, 0]), dict(path='Root/a/b', position=[0., 1, 0])])
MODEL = dict(envelope={})


def turning(degrees):
    """(q, t) of 2 nodes over len(degrees) frames, node b turned about y by each angle, node a still."""
    half = np.radians(degrees)/2
    q = np.zeros((len(degrees), 2, 4)); q[:, :, 3] = 1
    q[:, 1, 1] = np.sin(half); q[:, 1, 3] = np.cos(half)
    t = np.zeros((len(degrees), 2, 3)); t[:, 1, 1] = 1
    return q, t


class SkinQualityTest(unittest.TestCase):
    def test_loop_counts_the_step_from_its_last_frame_to_its_first(self):
        q, t = turning([0., 30, 60, 90])
        quality = skin_quality(MODEL, RIG, q, t, loop=True)
        self.assertGreaterEqual(quality['skin_step_deg'], 90 - 1e-6)
        self.assertEqual(quality['skin_node'], 'b')

    def test_one_shot_counts_only_consecutive_frames(self):
        q, t = turning([0., 30, 60, 90])
        self.assertAlmostEqual(skin_quality(MODEL, RIG, q, t)['skin_step_deg'], 30, places=4)


if __name__ == '__main__':
    unittest.main()
