"""Unit tests for characters/agentic_complex_build/mocap_retarget.py."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(Path(__file__).resolve().parent), str(CHARACTERS.parent / 'agent/agentd'),
                 str(CHARACTERS.parent / 'agent/agentd/tests')]

from agentic_complex_build import mocap_retarget, secondary_fit  # noqa: E402
from agentic_complex_build.mocap_retarget import BODY_DIGITS, LiveRetargetState, MocapRetarget  # noqa: E402
from agentic_complex_build.mmd import rotation  # noqa: E402
from test_import_generated import twisted_rig  # noqa: E402
from test_motion_tool import motion_fixture  # noqa: E402
from support import pack  # noqa: E402
from character_library import Package  # noqa: E402

FACE = dict(schema='endfield-original-face-controls-v2', controls=[dict(name=name, bones=['b']) for name in ('mouth_A_ctrl', 'brow_ctrl', 'eye_ctrl')],
            poses=[dict(name='A', weights=[dict(control='mouth_A_ctrl', weight=.5)]),
                   dict(name='data_facialmorph_emotion_happym', weights=[dict(control='brow_ctrl', weight=1)]),
                   dict(name='data_facialmorph_emotion_happyl', weights=[dict(control='eye_ctrl', weight=1)]),
                   dict(name='data_facialmorph_emotion_angrym', weights=[dict(control='brow_ctrl', weight=1)])],
            lipsync_groups=[dict(label='normal', vowels=dict(a='A'))])


def mocap_package(tree, rig=None):
    """motion_fixture's package on rig or the twisted rig, with FACE as its listed original-face-controls.json."""
    motion_fixture(tree, rig=rig or twisted_rig())
    (tree / 'animation/original-face-controls.json').write_text(json.dumps(FACE), encoding='utf-8')
    doc = json.loads((tree / 'presentation.json').read_text(encoding='utf-8'))
    doc['animation']['data'].append(dict(file='animation/original-face-controls.json'))
    (tree / 'presentation.json').write_text(json.dumps(doc), encoding='utf-8')
    return Package(pack(tree))


def seed_secondary(package, cache_dir):
    """An empty secondary_fit model in cache_dir: the fixture's clip has no keys to fit one from."""
    Path(cache_dir).mkdir(parents=True, exist_ok=True)
    secondary_fit.save(dict(groups=[], cloth=[], envelope={}, fingers=dict(default={})),
                       Path(cache_dir) / (secondary_fit.cache_stem(package) + '.secondary-v5.npz'))


def _synthetic_mhr70(frames=6):
    joints = np.zeros((frames, 70, 3), dtype=np.float32)
    joints[:, 0] = [0.0, 1.60, 0.03]
    joints[:, 3], joints[:, 4], joints[:, 69] = [0.075, 1.61, -0.10], [-0.075, 1.61, -0.10], [0.0, 1.44, 0.0]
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
    return joints


def _stand_then_walk():
    """60 frames: standing still for 30, then two steps of 0.6 m forward (+z), left foot first, with their foot contacts."""
    F, D = 60, 0.6
    joints = _synthetic_mhr70(F)
    f = np.arange(F)
    hips_z = D * np.clip((f - 30) / 29, 0, 1)
    contacts = np.ones((F, 4), np.float32)
    feet = {}
    for cols, first in (((0, 1), 30), ((2, 3), 44)):
        s = np.clip((f - first) / 10, 0, 1)
        feet[cols] = (D * s, 0.06 * np.sin(np.pi * s))
        contacts[first + 1:first + 10, list(cols)] = 0
    joints[:, [0, 3, 4, 5, 6, 7, 8, 9, 10, 41, 62, 69], 2] += hips_z[:, None]
    for (cols, (z, lift)), knee, foot in zip(feet.items(), (11, 12), ((13, 15, 16, 17), (14, 18, 19, 20))):
        joints[:, list(foot), 2] += z[:, None]
        joints[:, list(foot), 1] += lift[:, None]
        joints[:, knee, 2] += 0.5 * (hips_z + z)
    buf = io.BytesIO()
    np.savez(buf, fps=np.int32(30), joints3d=joints, foot_contacts=contacts, cuts=[])
    return buf.getvalue(), F


def _bent_knees(joints):
    """joints (F, 70, 3) with each knee moved ahead (+z) as far as thigh and shin of 0.40 m need."""
    for hip, knee, ankle in ((9, 11, 13), (10, 12, 14)):
        leg = joints[:, ankle] - joints[:, hip]
        joints[:, knee] = joints[:, hip] + leg / 2
        joints[:, knee, 2] += np.sqrt(np.maximum(0.16 - (leg ** 2).sum(-1) / 4, 0))
    return joints


def _walk(steps=8, per=16):
    """(joints (F, 70, 3), contacts (F, 2)) of a walk forward (+z), 0.5 m in each `per` frames, left foot first; one foot stands at a time."""
    joints, f = _synthetic_mhr70(steps * per).astype(float), np.arange(steps * per)
    joints[:, [0, 3, 4, 5, 6, 7, 8, 9, 10, 41, 62, 69], 1] -= 0.07
    contacts = np.empty((len(f), 2), bool)
    for k, foot in enumerate(((13, 15, 16, 17), (14, 18, 19, 20))):
        n, s = np.divmod(f / per + 1 - k, 2)
        swing = np.clip(s - 1, 0, 1)
        joints[:, list(foot), 2] += (0.5 * (2 * swing - np.sin(2 * np.pi * swing) / np.pi - s + 0.5))[:, None]  # from the hips, which stay at 0
        joints[:, list(foot), 1] += 0.12 * np.sin(np.pi * swing)[:, None]
        contacts[:, k] = s <= 1
    return _bent_knees(joints), contacts


def live_frame(joints, semantic=None, dt=1 / 30, unseen=()):
    """The first of joints as the service answers it, `semantic` the face in the picture, None without one; the joints `unseen` lie outside it."""
    return dict(joints3d=joints[0].tolist(), joints2d=[[0.5, 0.5, int(k not in unseen)] for k in range(70)], dt=dt, detected_face=semantic is not None, face_semantic=semantic or {})


class MocapRetargetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.pkg = mocap_package(root / 'pkg')
        self.cache = root / 'cache'
        seed_secondary(self.pkg, self.cache)
        self.rt = MocapRetarget(self.pkg, self.cache)

    def _world(self, meta, keys, frames):
        """World matrices (F, N, 4, 4) of the written clip, in the rig solver's coordinates."""
        root = Path(self.tmp.name) / 'written'
        root.mkdir(exist_ok=True)
        (root / meta['keys']['file']).write_bytes(keys)
        nodes = self.rt.rig_doc['nodes']
        rest = np.array([n['position'] + n['rotation'] + n['scale'] for n in nodes], float)
        pose = secondary_fit.sample_clip(root, meta, rest, np.arange(frames) / 30, list(range(len(nodes))))
        Q, T = self.rt.rig.unity_pose(pose[..., 3:7], pose[..., :3])
        return self.rt.rig.fk(Q, T)

    def test_a_new_cache_replaces_every_older_kind_of_the_same_character_only(self):
        old = [self.cache / (self.pkg.id + '@0.9.0' + suffix) for suffix in ('.secondary.json', '.reference.json')]
        other = [self.cache / ('someone@0.9.0' + suffix) for suffix in ('.secondary.json', '.reference.json')]
        other.append(self.cache / (self.pkg.id + '@0.9.0.secondary-v5.npz.x1.tmp'))  # another process is writing it
        for path in old + other: path.write_text('{}', encoding='utf-8')
        for path in self.cache.glob(secondary_fit.cache_stem(self.pkg) + '*'): path.unlink()
        with mock.patch.multiple(secondary_fit, dataset=lambda root: None, fit_data=lambda data: dict(groups=[], cloth=[])):
            secondary_fit.load(self.pkg, self.cache)
        self.assertFalse([path for path in old if path.exists()])
        self.assertTrue(all(path.exists() for path in other))
        self.assertEqual(len(list(self.cache.iterdir())), 4)
        other[-1].unlink()
        os.utime(self.pkg.path, ns=(1, 1))  # another build under the same name
        with mock.patch.object(secondary_fit, 'dataset', side_effect=AssertionError('fitted again')), self.assertRaisesRegex(AssertionError, 'fitted again'):
            secondary_fit.load(self.pkg, self.cache)

    def test_what_the_user_adds_to_her_package_fits_no_new_model(self):
        with mock.patch.object(secondary_fit, 'dataset', side_effect=AssertionError('fitted again')):
            with mock.patch.object(self.pkg, 'overlay', self.cache):  # its time is part of the package's key
                self.assertIsNotNone(self.pkg.key[3])
                secondary_fit.load(self.pkg, self.cache)
            with mock.patch.object(self.pkg, 'version', '9.0.0'), self.assertRaisesRegex(AssertionError, 'fitted again'):
                secondary_fit.load(self.pkg, self.cache)

    def test_hand_switch_gates_body_keypoints_in_clips_and_live_frames(self):
        joints = _synthetic_mhr70()
        for i, node in enumerate(BODY_DIGITS['L'][1]):
            joints[:, node] = [0.32, 0.90 - 0.025 * i, 0.12]
        frame = live_frame(joints)
        state = LiveRetargetState()
        # A body with no usable finger span should not report tracking merely because the switch is on.
        self.rt.step_live(live_frame(_synthetic_mhr70()), state)
        self.assertFalse(state.has_hands)
        on = self.rt.step_live(frame, state)
        self.assertTrue(state.has_hands)
        off = self.rt.step_live(frame, state, include_hands=False)
        self.assertFalse(state.has_hands)
        fingers = set(self.rt.finger_nodes)
        def tracked(pose):
            return [bone for bone in pose['bones'] if bone[0] in fingers]
        self.assertNotEqual(tracked(on), tracked(off))
        self.assertEqual(tracked(off), tracked(self.rt.step_live(frame, LiveRetargetState(), include_hands=False)))
        # Off rests the fingers in the same light curl as a hand with no usable data, not flat in the bind pose.
        no_data = self.rt.step_live(live_frame(_synthetic_mhr70()), LiveRetargetState())
        self.assertEqual(tracked(off), tracked(no_data))
        buffer = io.BytesIO()
        np.savez(buffer, fps=30, joints3d=joints, foot_contacts=np.ones((len(joints), 4)), cuts=[])
        clips = [self.rt.retarget_npz(buffer.getvalue(), 'gm-1122334455667788', include_hands=enabled)[1] for enabled in (False, True)]
        self.assertNotEqual(*clips)

    def test_the_last_finger_joints_of_a_rig_without_finger_tips_follow_the_hand(self):
        doc = twisted_rig()
        nodes = [n for n in doc['nodes'] if not n['path'].endswith('Nub')]
        at = {n['index']: i for i, n in enumerate(nodes)}
        doc['nodes'] = [dict(n, index=i, gltf_node_index=i, parent=at.get(n['parent'], -1)) for i, n in enumerate(nodes)]
        package = mocap_package(Path(self.tmp.name) / 'tipless', doc)
        seed_secondary(package, self.cache)
        retarget = MocapRetarget(package, self.cache)
        joints = _synthetic_mhr70()
        pose = {}
        for bend in (0.0, 0.9):
            at = np.array([0.32, 0.90, 0.12])
            for i, node in enumerate(BODY_DIGITS['L'][1]):
                joints[:, node] = at
                at = at + 0.025 * np.array([-np.sin(i * bend), -np.cos(i * bend), 0.0])
            pose[bend] = {i: q for i, *q in retarget.step_live(live_frame(joints), LiveRetargetState())['bones']}
        moved = {doc['nodes'][i]['path'] for i in pose[0.0] if np.abs(np.subtract(pose[0.0][i], pose[0.9][i])).max() > 0.05}
        self.assertIn('Bip001_L_Finger12', moved)

    def test_a_live_pose_has_a_face_only_while_the_picture_shows_one(self):
        joints = _synthetic_mhr70()
        state = LiveRetargetState()
        self.assertEqual(self.rt.step_live(live_frame(joints, dict(vowel_a=1.0)), state)['face'], [['mouth_A_ctrl', 0.5]])
        self.assertEqual(self.rt.step_live(live_frame(joints, dict(vowel_a=0.0)), state)['face'], [])
        self.assertNotIn('face', self.rt.step_live(live_frame(joints), state))
        self.assertNotIn('face', self.rt.step_live(live_frame(joints, dict(vowel_a=1.0)), state, include_face=False))

    def test_an_expression_grows_and_goes_without_a_step(self):
        """A face that shakes about a limit would switch its brows and eyes on and off."""
        with mock.patch.dict(self.rt.face_poses):
            del self.rt.face_poses['data_facialmorph_emotion_happyl']
            self.assertEqual(self.rt._controls({'happy': 1}), {'brow_ctrl': 1})
        for key in ('happy', 'angry'):
            faces = [self.rt._controls({key: k / 100}) for k in range(101)]
            for name in ('brow_ctrl', 'eye_ctrl'):
                self.assertLess(np.abs(np.diff([face.get(name, 0) for face in faces])).max(), 0.08, (key, name))
            self.assertAlmostEqual(max(faces[-1].values()), 1.0)
            self.assertFalse(any(faces[5].values()))

    def _stands(self, joints, contacts=(1, 1, 1, 1), state=None, dt=1 / 30):
        """(world (N, 4, 4) of the live pose of joints (70, 3), the pose)."""
        frame = dict(live_frame(joints[None], dt=dt), foot_contacts=list(contacts))
        pose = self.rt.step_live(frame, state or LiveRetargetState())
        rig = self.rt.rig
        q, t = rig.unity_pose(rig.q0.copy(), rig.t0.copy())
        t[pose['hips_node']] = pose['hips_pos']
        for rows, into in ((pose['bones'], q), (pose['offsets'], t)):
            for node, *row in rows:
                into[node] = row
        return rig.fk(*rig.unity_pose(q, t)), pose

    def test_a_person_at_rest_gives_her_rest_head_and_soles_though_her_bones_run_otherwise(self):
        at_rest = _synthetic_mhr70()[0].astype(float)
        for joint, place in mocap_retarget.REST.items():
            at_rest[joint] = place
        rig, (world, _) = self.rt.rig, self._stands(at_rest)
        turned = lambda name: np.degrees(np.linalg.norm(rotation.as_rotvec(rotation.from_matrix(
            (rig.rotations(world[None])[0] @ np.swapaxes(rig.restR, -1, -2))[rig.humanoid[name]]))))
        for name in ('head', 'leftFoot', 'rightFoot'):
            self.assertLess(turned(name), 1.0, name)
        # Her head follows a nod and a tilt.
        for axis in np.eye(3):
            joints = at_rest.copy()
            head = [0, 1, 2, 3, 4]
            joints[head] = (joints[head] - joints[69]) @ rotation.as_matrix(rotation.from_rotvec(axis * 0.4)).T + joints[69]
            world, _ = self._stands(joints)
            self.assertAlmostEqual(turned('head'), np.degrees(0.4), delta=1.0)

    def test_her_size_and_a_foot_that_comes_down_settle_as_soon_at_any_frame_rate(self):
        stand = _synthetic_mhr70()[0].astype(float)
        lifted = stand.copy()
        lifted[[13, 15, 16, 17], 1] += 0.2
        lifted[11, 1:] += [0.1, 0.3]  # only a bent knee lifts the foot
        ankle = self.rt.rig.humanoid['leftFoot']
        for name, before, after, contacts, times, value in (
                ('foot', lifted, lifted, (0, 0, 1, 1), ((0.1, 1.0), (0.4, 0.2)), lambda world, state: world[ankle, 1, 3]),
                ('size', stand, stand * 1.3, (0, 0, 0, 0), ((0.4, 1.0), (0.4, 0.2)), lambda world, state: state.scale)):
            for seconds, start in times:
                changes = []
                for rate in (30, 60):
                    state = LiveRetargetState()
                    for _ in range(round(start * rate)):
                        first = value(self._stands(before, contacts, state, 1 / rate)[0], state)
                    for _ in range(round(seconds * rate)):
                        last = value(self._stands(after, (1, 1, 1, 1) if name == 'foot' else contacts, state, 1 / rate)[0], state)
                    changes.append(last - first)
                self.assertGreater(min(np.abs(changes)), 0.02, name)
                self.assertAlmostEqual(*changes, delta=0.01, msg=f'{name} after {seconds} s')

    def test_a_hand_guessed_outside_the_picture_is_not_put_on_her_head(self):
        joints = _synthetic_mhr70().astype(float)
        joints[:, 7], joints[:, 62] = [0.40, 1.50, 0.15], [0.20, 1.62, 0.05]  # the left wrist beside the face
        turns = {}
        for unseen in ((), (62,)):
            pose = self.rt.step_live(live_frame(joints, unseen=unseen), LiveRetargetState())
            turns[unseen] = {node: q for node, *q in pose['bones']}[self.rt.rig.humanoid['leftUpperArm']]
        with mock.patch.multiple(mocap_retarget, **dict.fromkeys(('TOUCH', 'AT_TRUNK', 'TOGETHER', 'AT_KNEE'), (0.0, 0.001))):  # no hand is near anything
            pose = self.rt.step_live(live_frame(joints), LiveRetargetState())
        free = {node: q for node, *q in pose['bones']}[self.rt.rig.humanoid['leftUpperArm']]
        self.assertGreater(np.abs(np.subtract(turns[()], free)).max(), 0.01)
        np.testing.assert_allclose(turns[(62,)], free, atol=1e-4)

    def test_a_foot_whose_contact_blinks_keeps_its_place(self):
        stand = _synthetic_mhr70()[0].astype(float)
        wide = stand.copy()
        wide[[13, 15, 16, 17], 0] += 0.02  # it slides out while both are down
        state, ankle = LiveRetargetState(), self.rt.rig.humanoid['leftFoot']
        for joints in [stand] * 5 + [wide] * 5:
            before = self._stands(joints, state=state)[0][ankle, :3, 3]
        for contacts in ((0, 0, 1, 1), (1, 1, 1, 1), (1, 1, 1, 1)):
            now = self._stands(wide, contacts, state)[0][ankle, :3, 3]
            self.assertLess(np.linalg.norm(now - before), 0.01)
        self.assertLess(np.linalg.norm(now - before), 1e-3)

    def test_a_foot_said_to_stand_as_it_goes_far_goes_along(self):
        joints = _synthetic_mhr70()[0].astype(float)
        rig, state, off = self.rt.rig, LiveRetargetState(), []
        for _ in range(20):
            world = self._stands(joints, state=state)[0]
            off.append(world[[rig.humanoid['leftFoot'], rig.humanoid['rightFoot']], 0, 3] - world[rig.hips, 0, 3] - state.scale * joints[[13, 14], 0])
            joints[[13, 15, 16, 17], 0] += 0.02
        self.assertLess(np.abs(off).max(), 0.06)

    def test_the_knees_of_a_walk_bend_as_the_persons_do(self):
        joints, contacts = _walk()
        rig, state = self.rt.rig, LiveRetargetState()

        def bend(hip, knee, ankle):
            return np.degrees(np.arccos((knee - hip) @ (ankle - knee) / np.linalg.norm(knee - hip) / np.linalg.norm(ankle - knee)))
        for f, frame in enumerate(joints):
            world = self._stands(frame, np.repeat(contacts[f], 2).astype(float), state)[0]
            for side, chain in (('left', [9, 11, 13]), ('right', [10, 12, 14])):
                hers = bend(*(world[rig.humanoid[side + part], :3, 3] for part in ('UpperLeg', 'LowerLeg', 'Foot')))
                self.assertAlmostEqual(hers, bend(*frame[chain]), delta=12, msg=(f, side))

    def test_whoever_lies_down_lies_on_the_floor(self):
        lies = _synthetic_mhr70()[0].astype(float)
        lies -= lies[[9, 10]].mean(0)
        for tilt in (0, 0.4):  # radians that the hips are higher than the shoulders
            joints = lies @ rotation.as_matrix(rotation.from_rotvec([-np.pi / 2 - tilt, 0, 0])).T
            world = self._stands(joints, (0, 0, 0, 0))[0]
            trunk = [world[self.rt.rig.humanoid[name], 1, 3] for name in ('hips', 'chest', 'head')]
            self.assertGreater(min(trunk), 0.08, tilt)
            self.assertLess(min(trunk), 0.12, tilt)

    def test_hands_that_meet_do_so_on_her(self):
        rig, joints = self.rt.rig, _synthetic_mhr70()[0].astype(float)
        joints[[7, 8]] = [[0.30, 1.14, 0.05], [-0.30, 1.14, 0.05]]
        joints[[62, 41]] = [[0.03, 1.15, 0.30], [-0.03, 1.15, 0.30]]
        joints[[5, 6], 0] *= 1.5  # a person of far wider shoulders than hers
        world = self._stands(joints)[0]
        left, right = (world[rig.humanoid[side + 'Hand'], 0, 3] for side in ('left', 'right'))
        self.assertGreater(left - right, 0)
        self.assertLess(left - right, 0.08)

    def test_a_hand_that_rests_on_the_knee_does_so_on_her(self):
        """Somebody who squats and leans over their knees."""
        rig, state, joints = self.rt.rig, LiveRetargetState(), _synthetic_mhr70()[0].astype(float)
        joints[[0, 3, 4, 5, 6, 7, 8, 41, 62, 69], 1:] += [-0.45, 0.25]
        joints[[9, 10], 1] -= 0.40
        joints[[11, 12]] += [0, 0, 0.38]
        joints[[7, 62]] = [[0.30, 0.75, 0.33], [0.12, 0.55, 0.42]]
        world = self._stands(joints, state=state)[0]
        off = world[rig.humanoid['leftHand'], :3, 3] - world[rig.humanoid['leftLowerLeg'], :3, 3]
        np.testing.assert_allclose(off, state.scale * (joints[62] - joints[11]), atol=0.02)

    def test_hips_that_stop_fast_do_not_run_on(self):
        stand = _synthetic_mhr70()[0].astype(float)
        for rate in (30, 60):
            state, heights = LiveRetargetState(), []
            for down in 0.45 * np.clip(np.arange(1.5 * rate) / rate / 0.3 - 1, 0, 1):  # a squat of 0.3 seconds, then held
                joints = stand.copy()
                joints[[0, 3, 4, 5, 6, 7, 8, 9, 10, 41, 62, 69], 1] -= down
                heights.append(self._stands(_bent_knees(joints[None])[0], state=state, dt=1 / rate)[0][self.rt.rig.hips, 1, 3])
            self.assertGreater(heights[0] - heights[-1], 0.3)
            self.assertLess(heights[-1] - min(heights), 0.015, rate)

    def test_a_short_step_ends_where_it_lands_and_leaves_her_hips(self):
        stand = _synthetic_mhr70()[0].astype(float)
        rig, foot = self.rt.rig, [13, 15, 16, 17]
        for slid in (0.0, 0.05):  # before it, while both feet are down
            for air in (3, 4):
                with self.subTest(slid=slid, air=air):
                    state, joints = LiveRetargetState(), stand.copy()
                    for _ in range(5):
                        before = self._stands(joints, state=state)[0]
                    joints[foot, 0] += slid
                    for _ in range(5):
                        self._stands(joints, state=state)
                    for k in range(air):
                        joints[foot, 0] += 0.12 / air
                        joints[foot, 1] = stand[foot, 1] + 0.03
                        self._stands(joints, (0, 0, 1, 1), state)
                    joints[foot, 1] = stand[foot, 1]
                    for _ in range(5):
                        after = self._stands(joints, state=state)[0]
                    moved = after[:, [0, 2], 3] - before[:, [0, 2], 3]
                    np.testing.assert_allclose(moved[rig.humanoid['leftFoot']], [(slid + 0.12) * state.scale, 0], atol=1e-3)
                    np.testing.assert_allclose(moved[rig.hips], 0, atol=2e-3)

    def test_a_foot_that_lifts_is_not_pulled_back_down_and_the_other_stays(self):
        joints = _synthetic_mhr70(24).astype(float)
        joints[np.ix_(range(4, 20), (13, 15, 16, 17), (1,))] += 0.25 * np.sin(np.linspace(0, np.pi, 16))[:, None, None]
        _bent_knees(joints)
        rig, ankles = self.rt.rig, [self.rt.rig.humanoid[side + 'Foot'] for side in ('left', 'right')]
        up, both = [1, 1, 0, 0], [1, 1, 1, 1]
        for name, blinks, most in (('lifts', (), 0.01), ('a contact blinks as it swings', (11, 12, 13), 0.08)):
            state, loose, places, own = LiveRetargetState(), LiveRetargetState(), [], []
            for f, frame in enumerate(joints):
                down = both if not 5 <= f < 19 else up if f in blinks else up[::-1]
                places.append(self._stands(frame, down, state)[0][ankles, :3, 3])
                own.append(self._stands(frame, (0, 0, 0, 0), loose)[0][ankles, :3, 3])
            places, own = np.array(places), np.array(own)
            with self.subTest(name):
                self.assertGreater(np.ptp(own[:, 0, 1]), 0.15)
                self.assertLess(np.abs(places - own)[:, 0, 1].max(), most)
                self.assertLess(np.ptp(places[:, 1], axis=0).max(), 0.01)
                self.assertLess(np.abs(places[-1] - places[0]).max(), 1e-3)

    def test_a_leg_taken_for_the_other_does_not_fly_up_in_one_frame(self):
        joints = _synthetic_mhr70(2).astype(float)
        joints[1, [13, 15, 16, 17], 1:] += [0.7, 0.4]
        _bent_knees(joints)
        state, ankle, heights = LiveRetargetState(), self.rt.rig.humanoid['leftFoot'], []
        for frame, down in zip(joints[[0, 0, 1, 1, 1, 1]], [(1, 1, 1, 1)] * 2 + [(0, 0, 1, 1)] * 4):
            heights.append(self._stands(frame, down, state)[0][ankle, 1, 3])
        self.assertGreater(heights[-1] - heights[0], 0.6)
        self.assertLess(np.diff(heights).max(), 0.3)

    def test_the_toes_of_a_foot_raised_on_its_ball_lie_flat(self):
        joints = _synthetic_mhr70()[0].astype(float)
        for joint, place in mocap_retarget.REST.items():
            joints[joint] = place
        ball, turn = joints[[15, 16]].mean(0), rotation.as_matrix(rotation.from_rotvec([0.6, 0, 0]))
        joints[[13, 15, 16, 17]] = (joints[[13, 15, 16, 17]] - ball) @ turn.T + ball
        rig, (world, _) = self.rt.rig, self._stands(joints)
        turned = {name: np.degrees(np.linalg.norm(rotation.as_rotvec(rotation.from_matrix(
            (rig.rotations(world[None])[0] @ np.swapaxes(rig.restR, -1, -2))[rig.humanoid[name]])))) for name in ('leftFoot', 'leftToes')}
        self.assertGreater(turned['leftFoot'], 25)
        self.assertLess(turned['leftToes'], 3)

    def test_only_steps_carry_her_and_no_farther_than_her_room(self):
        stand = _synthetic_mhr70()[0].astype(float)
        state, ankle = LiveRetargetState(), self.rt.rig.humanoid['leftFoot']
        # Anywhere in the picture: her place and her feet stay.
        still = [self._stands(stand + [x, 0, 0], state=state)[0] for x in np.linspace(0, 3, 40)]
        self.assertLess(np.ptp([w[ankle, :3, 3] for w in still], axis=0).max(), 1e-3)
        self.assertLess(np.ptp([w[self.rt.rig.hips, :3, 3] for w in still], axis=0).max(), 1e-3)
        # A long walk to her left, the feet by turns.
        sides = ([9, 11, 13, 15, 16, 17], [10, 12, 14, 18, 19, 20])
        places, offset = [], np.zeros(2)
        for step in range(40):
            swing = step % 2
            for s in np.linspace(0.1, 1, 10):
                joints = stand.copy()
                at = offset + np.array([s * 0.4 if swing == 0 else 0, s * 0.4 if swing == 1 else 0])
                middle = at.mean()
                for k in (0, 1):
                    joints[sides[k][1:], 0] += (at[k] - middle)
                down = [float(swing != 0)] * 2 + [float(swing != 1)] * 2
                places.append(self._stands(joints, down, state)[0][self.rt.rig.hips, 0, 3])
            offset = at
        self.assertGreater(max(places), 0.15)
        self.assertLess(np.abs(places).max(), 1.0)

    def test_the_feet_of_a_clip_of_a_walk_swing_as_the_persons_do(self):
        joints, contacts = _walk()
        buffer = io.BytesIO()
        np.savez(buffer, fps=30, joints3d=joints, foot_contacts=np.repeat(contacts, 2, 1), cuts=[])
        world = self._world(*self.rt.retarget_npz(buffer.getvalue(), 'gm-3344556677889900', include_hands=True), len(joints))
        rig = self.rt.rig
        scale = self.rt.rig_leg / 0.8
        for side, ankle in (('left', 13), ('right', 14)):
            hers = world[:, rig.humanoid[side + 'Foot'], 2, 3] - world[:, rig.hips, 2, 3]
            np.testing.assert_allclose(np.diff(hers)[12:-12], scale * np.diff(joints[:, ankle, 2])[12:-12], atol=0.06, err_msg=side)

    def _clip(self, joints, cuts, motion_id):
        """World matrices of the clip of joints (F, 70, 3) with every foot down."""
        buffer = io.BytesIO()
        np.savez(buffer, fps=30, joints3d=joints, foot_contacts=np.ones((len(joints), 4)), cuts=cuts)
        return self._world(*self.rt.retarget_npz(buffer.getvalue(), motion_id, include_hands=True), len(joints))

    def test_she_goes_over_to_another_shot_of_a_clip_and_does_not_leap_there(self):
        joints = _synthetic_mhr70(40).astype(float)
        other = joints[20:]
        for wrist, elbow, shoulder, side in ((62, 7, 5, 1), (41, 8, 6, -1)):
            other[:, [elbow, wrist]] = other[:, [shoulder]] + np.array([[side * 0.3, 0, 0], [side * 0.55, 0, 0]])
        world = self._clip(joints, [20], 'gm-4455667788990011')
        hand = world[:, self.rt.rig.humanoid['leftHand'], :3, 3]
        self.assertGreater(np.linalg.norm(hand[-1] - hand[0]), 0.4)
        self.assertLess(np.linalg.norm(np.diff(hand, axis=0), axis=1).max(), 0.15)
        np.testing.assert_allclose(hand[32:], hand[[-1] * 8], atol=1e-3)

    def test_nobody_in_one_shot_of_a_clip_moves_whoever_is_in_another(self):
        """The second person is larger, stands a metre away and faces another way."""
        joints = _synthetic_mhr70(40).astype(float)
        joints[20:] = 1.4 * joints[20:] @ rotation.as_matrix(rotation.from_rotvec([0, 1.2, 0])).T + [1, 0, 0]
        world = self._clip(joints, [0, 20], 'gm-5566778899001122')  # a cut at the first frame is its start
        alone = [self._clip(shot, [], f'gm-556677889900112{k}') for k, shot in enumerate((joints[:20], joints[20:]), 3)]
        np.testing.assert_allclose(world[:20], alone[0], atol=1e-4)
        np.testing.assert_allclose(world[20 + mocap_retarget.JOIN_FRAMES:], alone[1][mocap_retarget.JOIN_FRAMES:], atol=1e-4)

    def test_a_cut_outside_the_clip_is_refused(self):
        for cut in (-1, 6):
            with self.subTest(cut), self.assertRaisesRegex(ValueError, 'invalid_mocap_npz'):
                self._clip(_synthetic_mhr70(6), [cut], 'gm-6677889900112233')

    def test_a_capture_without_arms_still_gives_a_pose(self):
        joints = _synthetic_mhr70()[0].astype(float)
        joints[[7, 62]], joints[[8, 41]] = joints[5], joints[6]
        self.assertTrue(np.isfinite(self._stands(joints)[0]).all())

    def test_walking_on_after_standing_keeps_the_standing_feet_and_hips_still_and_ends_in_place(self):
        npz, F = _stand_then_walk()
        meta, keys = self.rt.retarget_npz(npz, 'gm-2233445566778899', include_hands=True)
        world = self._world(meta, keys, F)
        rig = self.rt.rig
        hips = world[:, rig.hips, [0, 2], 3]
        # The source stands still for 30 frames (its smoothing starts the hips a few frames early): the first third of a
        # second's hips are not moved toward the walk.
        self.assertLess(np.abs(hips[:10] - hips[0]).max(), 1e-4)
        self.assertLess(np.hypot(*(hips[-1] - hips[0])), 0.01)
        for side in ('left', 'right'):
            toe = world[:, rig.humanoid[side + 'Toes'], :3, 3][:, [0, 2]]
            # Both feet are down for the first 30 frames.
            self.assertLess(np.linalg.norm(np.diff(toe[:30], axis=0), axis=1).max() * 1000, 1.0, side)


if __name__ == '__main__':
    unittest.main()
