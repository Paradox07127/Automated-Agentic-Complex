"""The rig a model gets without any character's package, from synthetic VRM and PMX files."""
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import numpy as np

import test_model_import as box
from test_model_import_pmx import NAMES, Figure
from agentic_complex_build.model_import import face, formats, own_face, own_rig, skeleton
from agentic_complex_build.model_import.model import REQUIRED

SOURCES = ('vrm0', 'vrm1', 'pmx')


def shaped(change):
    """box.BODY with each slot's place through change(slot, place), for the files written inside."""
    return mock.patch.dict(box.BODY, {s: (parent, tuple(change(s, np.array(p, float)))) for s, (parent, p) in box.BODY.items()})


def without(*slots):
    """box.BODY without some bones, what hung from one hanging from the one above it."""
    left = {s: (box.BODY[parent][0] if parent in slots else parent, p) for s, (parent, p) in box.BODY.items() if s not in slots}; return mock.patch.dict(box.BODY, left, clear=True)


def hanging(slot, place):
    """The arms turned 45 degrees down about the shoulders."""
    if slot.endswith(('LowerArm', 'Hand')):
        reach = abs(place[0])-.12; return np.array([np.sign(place[0])*(.12+reach*.5**.5), 1.1-reach*.5**.5, 0])
    return place


class OwnRigTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def read(self, kind, figure=None):
        """The model of BODY in a file of this kind."""
        if kind == 'pmx':
            path = self.folder/'box.pmx'; path.write_bytes((figure or Figure()).bytes()); (self.folder/'tex').mkdir(exist_ok=True); (self.folder/'tex/cloth.png').write_bytes(box.png(box.CLOTH))
        else:path = box.write_vrm(self.folder/'box.vrm', kind == 'vrm0')
        return formats.read(path)

    def rig(self, kind, **options):return own_rig.OwnRig(self.read(kind, **options))

    def test_every_source_gives_the_same_rig(self):
        for kind in SOURCES:
            with self.subTest(kind):
                rig = self.rig(kind); self.assertTrue(set(REQUIRED) <= set(rig.slots)); self.assertTrue(all(n['index'] == i and n['parent'] < i for i, n in enumerate(rig.rest)))
                for slot in set(REQUIRED)-{'hips'}:
                    np.testing.assert_allclose(rig.bind[rig.slots[slot], :3, 3], box.BODY[slot][1]*np.array([-1, 1, 1])-[0, rig.origin[1], 0], atol=1e-5, err_msg=slot)
                low = min(float(m.positions[:, 1].min()) for m in rig.model.meshes); self.assertAlmostEqual(rig.origin[1], low, places=5)
                self.assertAlmostEqual(rig.leg, .69, places=5); self.assertAlmostEqual(rig.ankle, .06-low, places=5)
                top = max(float(m.positions[:, 1].max()) for m in rig.model.meshes); self.assertAlmostEqual(rig.height, top-low, places=5)
                np.testing.assert_allclose(rig.at['head'], (0, 1.2-low, 0), atol=1e-5)

    def test_a_tall_and_a_long_legged_model_keep_their_proportions(self):
        def tall(slot, place):return place*1.5
        def leggy(slot, place):return place*(1, 1.4, 1) if slot.endswith('Leg') else place if slot.endswith('Foot') else place+(0, .3, 0)
        for change in (tall, leggy):
            with self.subTest(change.__name__), shaped(change):
                rig = self.rig('vrm1'); stood = rig.stood[:, :3, 3]
                for side in skeleton.SIDES:
                    for a, b in (('UpperArm', 'LowerArm'), ('LowerArm', 'Hand'), ('UpperLeg', 'LowerLeg'), ('LowerLeg', 'Foot')):
                        want = np.linalg.norm(np.subtract(box.BODY[side+a][1], box.BODY[side+b][1])); self.assertAlmostEqual(np.linalg.norm(stood[rig.slots[side+a]]-stood[rig.slots[side+b]]), want, places=5)
                self.assertAlmostEqual(rig.leg, box.BODY['leftUpperLeg'][1][1]-box.BODY['leftFoot'][1][1], places=5); self.assertAlmostEqual(rig.at['head'][1]+rig.origin[1], box.BODY['head'][1][1], places=5)

    def test_hanging_arms_and_level_ones_stand_alike(self):
        level = self.rig('vrm1')
        with shaped(hanging):hung = self.rig('vrm1')
        np.testing.assert_allclose(hung.stood, level.stood, atol=1e-5); hand = hung.slots['leftHand']; shoulder = hung.slots['leftUpperArm']
        np.testing.assert_allclose(hung.stood[hand, :3, 3]-hung.stood[shoulder, :3, 3], (-.38, 0, 0), atol=1e-5)
        np.testing.assert_allclose(hung.bind[hand, :3, 3]-hung.bind[shoulder, :3, 3], (-.38*.5**.5, -.38*.5**.5, 0), atol=1e-5)

    def test_a_missing_shin_is_named(self):
        for kind in SOURCES:
            with self.subTest(kind), without('leftLowerLeg'), mock.patch.dict(NAMES), self.assertRaisesRegex(ValueError, '^unsupported_model:missing_bone:leftLowerLeg$'):
                del NAMES['leftLowerLeg']; self.rig(kind)

    def test_what_a_file_leaves_out_gets_a_place_on_her(self):
        with without('leftEye', 'rightEye'), mock.patch.dict(NAMES):
            for s in ('leftEye', 'rightEye'):del NAMES[s]
            rig = self.rig('pmx')
        place = {s: rig.bind[i, :3, 3] for s, i in rig.slots.items()}
        self.assertLess(place['leftEye'][0], 0); self.assertAlmostEqual(place['leftEye'][0], -place['rightEye'][0], places=5)
        self.assertGreater(place['leftEye'][2], place['head'][2]); self.assertTrue(place['head'][1] < place['leftEye'][1] < rig.height)
        torso = [place[s][1] for s in ('hips', 'spine', 'chest', 'upperChest', 'neck', 'head')]; self.assertEqual(torso, sorted(torso)); self.assertEqual(len(set(torso)), 6)
        for side, sign in zip(skeleton.SIDES, (-1, 1)):
            self.assertTrue(0 < place[side+'Shoulder'][0]*sign < place[side+'UpperArm'][0]*sign)
            toes, foot = place[side+'Toes'], place[side+'Foot']; front = max(p[2] for m in rig.model.meshes for p in rig.placed(m) if p[1] < foot[1] and p[0]*sign > 0)
            self.assertTrue(foot[2] < toes[2] < front); self.assertTrue(0 < toes[1] < foot[1])

    def test_eyes_over_the_head_and_a_foot_behind_its_ankle_get_their_places(self):
        """The player needs the eyes ahead of the head, and the toes need a number."""
        level = lambda slot, place: np.array([place[0], *box.BODY['head'][1][1:]]) if slot.endswith('Eye') else place
        with shaped(level):model = self.read('vrm1')
        for m in model.meshes:
            m.gaze = np.zeros(len(m.positions)); foot = (m.weights*np.isin(m.joints, [model.humanoid[s+'Foot'] for s in skeleton.SIDES])).sum(1) > .5; m.positions[foot, 2] -= .5
        rig = own_rig.OwnRig(model)
        at = np.array([rig.stood[rig.slots[s+'Toes'], :3, 3]-rig.stood[rig.slots[s+'Foot'], :3, 3] for s in skeleton.SIDES]); self.assertTrue((at[:, 2] > 0).all(), at)
        ahead = (rig.at['leftEye']+rig.at['rightEye'])/2-rig.at['head']; self.assertGreater(ahead[2], .01)

    def test_what_is_never_drawn_has_no_say_in_where_her_eyes_are(self):
        model = self.read('vrm1'); plain = own_rig.OwnRig(model).at['leftEye']; clear = replace(model.materials[0], name='spare', alpha='blend', factor=np.zeros(4))
        model.materials.append(clear); head = model.meshes[0]; model.meshes.append(replace(head, material=len(model.materials)-1, positions=head.positions-(0, .5, 0)))
        np.testing.assert_allclose(own_rig.OwnRig(model).at['leftEye'], plain, atol=1e-6)
        gaze = model.expressions['lookLeft']; model.expressions['lookLeft'] = replace(gaze, binds=[*gaze.binds, (len(model.meshes)-1, *gaze.binds[0][1:])])
        eyes = {}
        for name, shape in (('plain', self.read('vrm1')), ('spare', model)):
            rig = own_rig.OwnRig(shape); own_face.carried(rig, face.Face(shape, rig, np.eye(3))); eyes[name] = rig.bind[rig.slots['leftEye']][:3, 3]
        np.testing.assert_allclose(eyes['spare'], eyes['plain'], atol=1e-6)

    def test_her_own_hair_keeps_its_bones(self):
        figure = Figure(); figure.bone('髪1', (0, 17, 1), NAMES['head']); figure.bone('髪2', (0, 14, 1), '髪1'); figure.box('髪1'); figure.box('髪2')
        rig = self.rig('pmx', figure=figure); names = [b.name for b in rig.model.bones]; first, second = (rig.own[names.index(n)] for n in ('髪1', '髪2'))
        self.assertEqual((rig.rest[first]['parent'], rig.rest[second]['parent']), (rig.slots['head'], first)); np.testing.assert_allclose(rig.stood[second, :3, 3]-rig.stood[first, :3, 3], (0, -.24, 0), atol=1e-5)
        nodes, weights = rig.bound(rig.model.meshes[0]); self.assertIn(second, nodes[weights > .5])

    def test_no_file_is_opened(self):
        model = self.read('vrm1')
        with mock.patch('builtins.open', side_effect=AssertionError), mock.patch('io.open', side_effect=AssertionError), mock.patch('os.open', side_effect=AssertionError):own_rig.OwnRig(model)


if __name__ == '__main__':unittest.main()
