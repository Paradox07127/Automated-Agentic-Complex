"""Unit tests for characters/agentic_complex_build/mocap_retarget.py."""
import io
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(Path(__file__).resolve().parent), str(CHARACTERS.parent / 'agent/agentd'),
                 str(CHARACTERS.parent / 'agent/agentd/tests')]

from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import MocapRetarget  # noqa: E402
from test_import_generated import twisted_rig  # noqa: E402
from test_motion_tool import motion_fixture  # noqa: E402
from support import pack  # noqa: E402
from character_library import Package  # noqa: E402


def _synthetic_mhr70(frames=6):
    joints = np.zeros((frames, 70, 3), dtype=np.float32)
    joints[:, 0] = [0.0, 1.60, 0.03]
    joints[:, 5] = [0.18, 1.38, 0.0]
    joints[:, 6] = [-0.18, 1.38, 0.0]
    joints[:, 7] = [0.28, 1.12, 0.06]
    joints[:, 8] = [-0.28, 1.12, 0.06]
    joints[:, 9] = [0.09, 0.88, 0.0]
    joints[:, 10] = [-0.09, 0.88, 0.0]
    joints[:, 11] = [0.09, 0.48, 0.02]
    joints[:, 12] = [-0.09, 0.48, 0.02]
    joints[:, 13] = [0.09, 0.08, 0.0]
    joints[:, 14] = [-0.09, 0.08, 0.0]
    joints[:, 15] = [0.09, 0.02, 0.14]
    joints[:, 16] = [0.11, 0.02, 0.13]
    joints[:, 17] = [0.09, 0.01, -0.04]
    joints[:, 18] = [-0.09, 0.02, 0.14]
    joints[:, 19] = [-0.11, 0.02, 0.13]
    joints[:, 20] = [-0.09, 0.01, -0.04]
    joints[:, 41] = [-0.32, 0.90, 0.12]
    joints[:, 62] = [0.32, 0.90, 0.12]
    buf = io.BytesIO()
    np.savez(
        buf,
        fps=np.int32(30),
        format=np.asarray('mhr70'),
        joints3d=joints,
    )
    return buf.getvalue()


class MocapRetargetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        motion_fixture(root / 'pkg', rig=twisted_rig())
        self.pkg = Package(pack(root / 'pkg'))
        self.cache = root / 'cache'
        self.rt = MocapRetarget(self.pkg, self.cache)

    def tearDown(self):
        self.tmp.cleanup()

    def test_mhr70_v3_retarget(self):
        meta, keys, face, quality = self.rt.retarget_npz(_synthetic_mhr70(6), 'mc-fedcba9876543210', anime_style=True)
        self.assertTrue(keys.startswith(keys_v2.MAGIC1))
        self.assertEqual(quality['frames'], 6)
        self.assertTrue(quality['finite'])
        self.assertEqual(quality['self_collision_frames'], 0)
        self.assertIsNone(face)

    def test_travel_is_taken_out_before_the_quality_and_reported(self):
        """A subject walking 2 m keeps her place, as Performer keeps a generated clip's; quality names what was taken out."""
        F = 61
        joints = np.load(io.BytesIO(_synthetic_mhr70(F)))['joints3d']
        joints[:, :, 2] += np.linspace(0, 2.0, F, dtype=np.float32)[:, None]
        buf = io.BytesIO()
        np.savez(buf, fps=np.int32(30), format=np.asarray('mhr70'), joints3d=joints, foot_contacts=np.ones((F, 4), np.float32))
        meta, _, _, quality = self.rt.retarget_npz(buf.getvalue(), 'mc-0011223344556677', anime_style=True)
        self.assertGreater(quality['removed_travel_m'], 0.25)
        self.assertEqual(meta['curve_provenance']['quality'], quality)
        _, _, _, still = self.rt.retarget_npz(_synthetic_mhr70(6), 'mc-fedcba9876543210', anime_style=True)
        self.assertEqual(still['removed_travel_m'], 0.0)

    def test_noisy_contacts_and_knee_flip_stabilized(self):
        F = 24
        joints = np.zeros((F, 70, 3), dtype=np.float32)
        joints[:, 0] = [0.0, 1.60, 0.03]
        joints[:, 5] = [0.18, 1.38, 0.0]
        joints[:, 6] = [-0.18, 1.38, 0.0]
        joints[:, 7] = [0.28, 1.12, 0.06]
        joints[:, 8] = [-0.28, 1.12, 0.06]
        joints[:, 9] = [0.09, 0.88, 0.0]
        joints[:, 10] = [-0.09, 0.88, 0.0]
        # Nearly straight legs with a 1-frame monocular backward knee noise flip at f=12
        joints[:, 11] = [0.09, 0.48, 0.01]
        joints[:, 12] = [-0.09, 0.48, 0.01]
        joints[12, 11, 2] = -0.02
        joints[12, 12, 2] = -0.02
        joints[:, 13] = [0.09, 0.08, 0.0]
        joints[:, 14] = [-0.09, 0.08, 0.0]
        joints[:, 15:17] = [0.09, 0.02, 0.14]
        joints[:, 17] = [0.09, 0.01, -0.04]
        joints[:, 18:20] = [-0.09, 0.02, 0.14]
        joints[:, 20] = [-0.09, 0.01, -0.04]
        joints[:, 41] = [-0.32, 0.90, 0.12]
        joints[:, 62] = [0.32, 0.90, 0.12]
        # Rapid 1-frame contact chatter: [1,0,1,0,...] on L, [0,1,0,1,...] on R
        contacts = np.zeros((F, 4), dtype=np.float32)
        for f in range(F):
            cl = 1.0 if f % 2 == 0 else 0.0
            cr = 1.0 - cl
            contacts[f] = [cl, cl, cr, cr]
        buf = io.BytesIO()
        np.savez(buf, fps=np.int32(30), format=np.asarray('mhr70'), joints3d=joints, foot_contacts=contacts)
        _, _, _, quality = self.rt.retarget_npz(buf.getvalue(), 'mc-1122334455667788', anime_style=True)
        self.assertTrue(quality['finite'])
        self.assertLessEqual(quality['contact_transitions'], 4)
        self.assertLess(quality['leg_max_step_deg'], 25.0)


if __name__ == '__main__':
    unittest.main()
