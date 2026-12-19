"""Unit tests for characters/agentic_complex_build/mocap_retarget.py."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(Path(__file__).resolve().parent), str(CHARACTERS.parent / 'agent/agentd'),
                 str(CHARACTERS.parent / 'agent/agentd/tests')]

from agentic_complex_build import keys_v2, secondary_fit  # noqa: E402
from agentic_complex_build.live_motion import cache_stem  # noqa: E402
from agentic_complex_build.mocap_retarget import LiveRetargetState, MHR70_FINGERS, MocapRetarget  # noqa: E402
from test_import_generated import twisted_rig  # noqa: E402
from test_motion_tool import motion_fixture  # noqa: E402
from support import pack  # noqa: E402
from character_library import Package  # noqa: E402

FACE = dict(schema='endfield-original-face-controls-v2', controls=[dict(name='mouth_A_ctrl', bones=['b'])],
            poses=[dict(name='A', weights=[dict(control='mouth_A_ctrl', weight=.5)])],
            lipsync_groups=[dict(label='normal', vowels=dict(a='A'))])


def mocap_package(tree, face=True):
    """motion_fixture's package on the twisted rig, with FACE as its listed original-face-controls.json when face."""
    motion_fixture(tree, rig=twisted_rig())
    if face:
        (tree / 'animation/original-face-controls.json').write_text(json.dumps(FACE), encoding='utf-8')
        doc = json.loads((tree / 'presentation.json').read_text(encoding='utf-8'))
        doc['animation']['data'].append(dict(file='animation/original-face-controls.json'))
        (tree / 'presentation.json').write_text(json.dumps(doc), encoding='utf-8')
    return Package(pack(tree))


def seed_secondary(package, cache_dir):
    """An empty secondary_fit model in cache_dir: the fixture's clip has no keys to fit one from."""
    Path(cache_dir).mkdir(parents=True, exist_ok=True)
    secondary_fit.save(dict(groups=[], envelope={}, fingers=dict(default={})),
                       Path(cache_dir) / (cache_stem(package) + '.secondary-v2.npz'))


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


def _stand_then_walk():
    """60 frames: standing still for 30, then two steps of 0.6 m forward (+z), left foot first, with their foot contacts."""
    F, D = 60, 0.6
    joints = np.load(io.BytesIO(_synthetic_mhr70(F)))['joints3d']
    f = np.arange(F)
    hips_z = D * np.clip((f - 30) / 29, 0, 1)
    contacts = np.ones((F, 4), np.float32)
    feet = {}
    for cols, first in (((0, 1), 30), ((2, 3), 44)):
        s = np.clip((f - first) / 10, 0, 1)
        feet[cols] = (D * s, 0.06 * np.sin(np.pi * s))
        contacts[first + 1:first + 10, list(cols)] = 0
    joints[:, [0, 5, 6, 7, 8, 9, 10, 41, 62], 2] += hips_z[:, None]
    for (cols, (z, lift)), knee, foot in zip(feet.items(), (11, 12), ((13, 15, 16, 17), (14, 18, 19, 20))):
        joints[:, list(foot), 2] += z[:, None]
        joints[:, list(foot), 1] += lift[:, None]
        joints[:, knee, 2] += 0.5 * (hips_z + z)
    buf = io.BytesIO()
    np.savez(buf, fps=np.int32(30), format=np.asarray('mhr70'), joints3d=joints, foot_contacts=contacts)
    return buf.getvalue(), F


class MocapRetargetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.pkg = mocap_package(root / 'pkg')
        self.cache = root / 'cache'
        seed_secondary(self.pkg, self.cache)
        self.rt = MocapRetarget(self.pkg, self.cache)

    def tearDown(self):
        self.tmp.cleanup()

    def _world(self, meta, keys, frames):
        """World matrices (F, N, 4, 4) of the written clip, in the rig solver's coordinates."""
        root = Path(self.tmp.name) / 'written'
        root.mkdir()
        (root / meta['keys']['file']).write_bytes(keys)
        nodes = self.rt.rig_doc['nodes']
        rest = np.array([n['position'] + n['rotation'] + n['scale'] for n in nodes], float)
        pose = secondary_fit.sample_clip(root, meta, rest, np.arange(frames) / 30, list(range(len(nodes))))
        Q, T = self.rt.rig.unity_pose(pose[..., 3:7], pose[..., :3])
        return self.rt.rig.fk(Q, T)

    def test_hand_switch_gates_body_keypoints_in_clips_and_live_frames(self):
        with np.load(io.BytesIO(_synthetic_mhr70())) as data:
            joints = data['joints3d']
        for i, node in enumerate(MHR70_FINGERS['L']['Index']):
            joints[:, node] = [0.32, 0.90 - 0.025 * i, 0.12]
        frame = dict(format='mhr70', joints3d=joints[0].tolist())
        state = LiveRetargetState()
        # A body with no usable finger span should not report tracking merely because the switch is on.
        with np.load(io.BytesIO(_synthetic_mhr70())) as bare:
            self.rt.step_live(dict(format='mhr70', joints3d=bare['joints3d'][0].tolist()), state)
        self.assertFalse(state.has_hands)
        on = self.rt.step_live(frame, state)
        self.assertTrue(state.has_hands)
        off = self.rt.step_live(frame, state, include_hands=False)
        self.assertFalse(state.has_hands)
        fingers = set(self.rt.meta[2])
        def tracked(pose):
            return [bone for bone in pose['bones'] if bone[0] in fingers]
        self.assertNotEqual(tracked(on), tracked(off))
        self.assertEqual(tracked(off), tracked(self.rt.step_live(frame, LiveRetargetState(), include_hands=False)))
        # Off rests the fingers in the same light curl as a hand with no usable data, not flat in the bind pose.
        with np.load(io.BytesIO(_synthetic_mhr70())) as bare:
            no_data = self.rt.step_live(dict(format='mhr70', joints3d=bare['joints3d'][0].tolist()), LiveRetargetState())
        self.assertEqual(tracked(off), tracked(no_data))
        buffer = io.BytesIO()
        np.savez(buffer, fps=30, format='mhr70', joints3d=joints)
        for enabled in (False, True):
            _, _, _, quality = self.rt.retarget_npz(buffer.getvalue(), 'mc-1122334455667788', include_hands=enabled)
            self.assertEqual(quality['hand_frames'], len(joints) if enabled else 0)

    def test_the_secondary_model_is_fitted_once_per_package_and_replaces_the_characters_older_ones(self):
        cache = Path(self.tmp.name) / 'load'
        cache.mkdir()
        x = np.array([[0., 0.], [1., .5], [.2, 1.]], np.float32)
        model = dict(groups=[dict(drivers=['a', 'b'], bones=['c'], x=x, low=x.min(0), high=x.max(0),
                                  t=np.ones((3, 1, 3), np.float32), r=np.tile(np.float32([0, 0, 0, 1]), (3, 1, 1)))],
                     envelope=dict(c=.1), fingers=dict(default={}))
        stale = [cache / (self.pkg.id + '@0.0.1+0+old.secondary.json'), cache / (self.pkg.id + '@0.0.1+0+old.secondary-v2.npz')]
        kept = [cache / ('other@1.0.0+0+x.secondary-v2.npz'), cache / (cache_stem(self.pkg) + '.reference.json')]
        for path in stale + kept:
            path.write_bytes(b'{}')
        fits = []
        with mock.patch.object(secondary_fit, 'fit', lambda root: fits.append(root) or model):
            first, sha = secondary_fit.load(self.pkg, cache)
            again, same = secondary_fit.load(self.pkg, cache)
            self.assertEqual((len(fits), same), (1, sha))
            self.assertEqual([p.exists() for p in stale + kept], [False, False, True, True])
            np.testing.assert_array_equal(again['groups'][0]['x'], x)
            self.assertEqual((again['groups'][0]['bones'], again['envelope']), (['c'], dict(c=.1)))
            (cache / (cache_stem(self.pkg) + '.secondary-v2.npz')).unlink()
            _, rebuilt = secondary_fit.load(self.pkg, cache)
        # A rebuild of the same model writes the same bytes.
        self.assertEqual((len(fits), rebuilt), (2, sha))

    def test_a_package_without_face_controls_is_an_error(self):
        bare = mocap_package(Path(self.tmp.name) / 'bare', face=False)
        seed_secondary(bare, self.cache)
        with self.assertRaisesRegex(ValueError, 'pack_row_missing:animation/original-face-controls.json'):
            MocapRetarget(bare, self.cache)

    def test_face_rows_map_their_semantic_channels_through_the_package_poses(self):
        face = dict(fps=30, frames=[dict(t=0.0, detected=True, semantic=dict(vowel_a=1.0), controls=dict(mouth_A_ctrl=0.9))])
        buf = io.BytesIO()
        with np.load(io.BytesIO(_synthetic_mhr70(6))) as data:
            np.savez(buf, **data, face_controls_json=np.frombuffer(json.dumps(face).encode(), np.uint8))
        _, _, doc, _ = self.rt.retarget_npz(buf.getvalue(), 'mc-0123456789abcdef', anime_style=True)
        self.assertEqual(doc['frames'][0]['controls'], {'mouth_A_ctrl': 0.5})

    def test_walking_on_after_standing_keeps_the_standing_feet_and_hips_still_and_ends_in_place(self):
        npz, F = _stand_then_walk()
        meta, keys, _, quality = self.rt.retarget_npz(npz, 'mc-2233445566778899', anime_style=True)
        world = self._world(meta, keys, F)
        rig = self.rt.rig
        hips = world[:, rig.hips, [0, 2], 3]
        # The source stands still for 30 frames (its smoothing starts the hips a few frames early): the first third of a
        # second's hips are not moved toward the walk.
        self.assertLess(np.abs(hips[:10] - hips[0]).max(), 1e-4)
        self.assertLess(np.hypot(*(hips[-1] - hips[0])), 0.01)
        slides = []
        for side in ('left', 'right'):
            toe = world[:, rig.humanoid[side + 'Toes'], :3, 3][:, [0, 2]]
            # Both feet are down for the first 30 frames.
            self.assertLess(np.linalg.norm(np.diff(toe[:30], axis=0), axis=1).max() * 1000, 1.0, side)
            down = np.ones(F, bool)
            down[31:40] = side != 'left'
            down[45:54] = side == 'left'
            both = down[:-1] & down[1:]
            slides.extend((np.linalg.norm(np.diff(toe, axis=0), axis=1) * 1000)[both])
        self.assertGreater(quality['removed_travel_m'], 0.25)
        self.assertAlmostEqual(quality['foot_slide_mm_per_step'], float(np.mean(slides)), delta=0.05)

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
