"""Unit tests for characters/agentic_complex_build/mocap_retarget.py."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(Path(__file__).resolve().parent), str(CHARACTERS.parent / 'agent/agentd'),
                 str(CHARACTERS.parent / 'agent/agentd/tests')]

from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import LiveRetargetState, MocapRetarget, SCHEMA  # noqa: E402
from test_import_generated import twisted_rig  # noqa: E402
from test_motion_tool import motion_fixture  # noqa: E402


def _synthetic_soma77(frames=8):
    joints = np.zeros((frames, 77, 3), dtype=np.float32)
    joints[:, 0] = [0.0, 0.95, 0.0]
    joints[:, 1] = [0.0, 1.08, 0.0]
    joints[:, 2] = [0.0, 1.22, 0.0]
    joints[:, 3] = [0.0, 1.34, 0.0]
    joints[:, 4] = [0.0, 1.44, 0.0]
    joints[:, 6] = [0.0, 1.62, 0.02]
    joints[:, 11] = [0.08, 1.38, 0.0]
    joints[:, 12] = [0.18, 1.36, 0.0]
    joints[:, 13] = [0.28, 1.12, 0.08]
    joints[:, 14] = [0.32, 0.90, 0.16]
    joints[:, 20] = [0.33, 0.84, 0.18]
    joints[:, 35] = [0.30, 0.84, 0.14]
    joints[:, 39] = [-0.08, 1.38, 0.0]
    joints[:, 40] = [-0.18, 1.36, 0.0]
    joints[:, 41] = [-0.28, 1.12, 0.08]
    joints[:, 42] = [-0.32, 0.90, 0.16]
    joints[:, 48] = [-0.33, 0.84, 0.18]
    joints[:, 63] = [-0.30, 0.84, 0.14]
    # Legs with slight swing on right leg
    for f in range(frames):
        lift = 0.06 * max(0.0, np.sin(f / max(1, frames - 1) * np.pi))
        joints[f, 67] = [0.09, 0.88, 0.0]
        joints[f, 68] = [0.09, 0.48, 0.02]
        joints[f, 69] = [0.09, 0.08, 0.0]
        joints[f, 70] = [0.09, 0.02, 0.10]
        joints[f, 71] = [0.09, 0.02, 0.15]
        joints[f, 72] = [-0.09, 0.88, 0.0]
        joints[f, 73] = [-0.09, 0.48 + lift * 0.5, 0.04]
        joints[f, 74] = [-0.09, 0.08 + lift, 0.02]
        joints[f, 75] = [-0.09, 0.02 + lift, 0.12]
        joints[f, 76] = [-0.09, 0.02 + lift, 0.17]

    # 21-joint wrist-local FAH hands with gentle flexion
    hands_l = np.zeros((frames, 21, 3), dtype=np.float32)
    hands_r = np.zeros((frames, 21, 3), dtype=np.float32)
    for fi in range(5):
        off = 1 + fi * 4
        x_lat = (fi - 2) * 0.015
        for k in range(4):
            hands_l[:, off + k] = [x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]
            hands_r[:, off + k] = [-x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]

    contacts = np.tile(np.array([1.0, 1.0, 0.0, 0.0], dtype=np.float32), (frames, 1))
    face_doc = {
        'fps': 30,
        'frames': [{'t': f / 30.0, 'detected': True, 'controls': {'eye_thinkcloseeyes_a_L_ctrl': 0.25}} for f in range(frames)],
    }
    buf = io.BytesIO()
    np.savez(
        buf,
        schema=np.asarray(SCHEMA),
        fps=np.int32(30),
        format=np.asarray('soma77'),
        joints3d=joints,
        foot_contacts=contacts,
        hands_left=hands_l,
        hands_right=hands_r,
        hands_valid=np.ones((frames, 2), dtype=bool),
        face_controls_json=np.frombuffer(json.dumps(face_doc).encode('utf-8'), dtype=np.uint8),
    )
    return buf.getvalue()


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
        self.pkg = root / 'pkg'
        motion_fixture(self.pkg, rig=twisted_rig())
        self.cache = root / 'cache'
        self.rt = MocapRetarget(self.pkg, self.cache)

    def tearDown(self):
        self.tmp.cleanup()

    def test_soma77_with_fah_hands_v3_retarget(self):
        meta, keys, face, quality = self.rt.retarget_npz(_synthetic_soma77(8), 'mc-0123456789abcdef', anime_style=True)
        self.assertTrue(keys.startswith(keys_v2.MAGIC1))
        self.assertEqual(meta['name'], 'mc-0123456789abcdef')
        self.assertEqual(quality['frames'], 8)
        self.assertTrue(quality['finite'])
        self.assertLessEqual(quality['finger_lateral_max_deg'], 5.0)
        self.assertEqual(quality['self_collision_frames'], 0)
        self.assertIsNotNone(face)
        self.assertEqual(face['schema'], 'endfield-mocap-face/v1')
        self.assertEqual(face['detected_frames'], 8)

    def test_mhr70_v3_retarget(self):
        meta, keys, face, quality = self.rt.retarget_npz(_synthetic_mhr70(6), 'mc-fedcba9876543210', anime_style=True)
        self.assertTrue(keys.startswith(keys_v2.MAGIC1))
        self.assertEqual(quality['frames'], 6)
        self.assertTrue(quality['finite'])
        self.assertEqual(quality['self_collision_frames'], 0)
        self.assertIsNone(face)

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

    def test_step_live_causal_smoothing_and_face(self):
        state = LiveRetargetState()
        with np.load(io.BytesIO(_synthetic_soma77(10)), allow_pickle=False) as d:
            j = d['joints3d']
            c = d['foot_contacts']
            hl = d['hands_left']
            hr = d['hands_right']
        poses = []
        for f in range(10):
            frame_doc = {
                'format': 'soma77',
                'joints3d': j[f].tolist(),
                'foot_contacts': c[f].tolist(),
                'hands_left': hl[f].tolist(),
                'hands_right': hr[f].tolist(),
                'face_semantic': {'gaze_x': 0.2, 'blink_l': 0.5, 'happy': 0.4},
            }
            pose = self.rt.step_live(frame_doc, state, anime_style=True, include_hands=True, include_face=True)
            self.assertTrue(pose['active'])
            self.assertIsInstance(pose['hips_node'], int)
            self.assertEqual(len(pose['hips_pos']), 3)
            self.assertGreater(len(pose['bones']), 15)
            for row in pose['bones']:
                self.assertEqual(len(row), 5)
                self.assertTrue(np.isfinite(row[1:]).all())
                self.assertAlmostEqual(float(np.linalg.norm(row[1:])), 1.0, places=2)
            poses.append(pose)
        self.assertEqual(len(poses), 10)


if __name__ == '__main__':
    unittest.main()
