"""A model's springs as the cloth document the solver reads."""
from collections import Counter
import unittest
from unittest import mock

import numpy as np

import test_model_import as box
from agentic_complex_build import keys_v2
from agentic_complex_build.model_import import clips, cloth, skeleton
from agentic_complex_build.model_import.model import Bone, Collider, Constraint, Spring


def keys(curves, length):
    """EFKEY002 keys at 30 frames a second of (node, attribute, component, times, values, slope or None) curves: a slope for every segment, else the straight ones."""
    rows, body, offset = [], b'EFKEY001', 8
    for node, attribute, component, times, values, slope in curves:
        t, v = np.float32(times), np.float32(values); k = np.zeros(len(v), keys_v2.KEY); k['t'], k['v'], k['wi'], k['wo'] = t, v, 1/3, 1/3
        k['i'][1:] = k['o'][:-1] = np.diff(v)/np.diff(t) if slope is None else slope
        rows.append(dict(node=node, attribute=attribute, component=component, count=len(v), stride=28, offset=offset)); body += k.tobytes(); offset += k.nbytes
    return keys_v2.encode(body, dict(frame_rate=30, length=length, curves=rows))


def still_legs(slots, but=()):
    """Rotation curves of three frames that hold every leg bone at rest, but those of the slots `but`."""
    return [(slots[s+b], 'rotation', c, (0, 1/30, 2/30), (v,)*3, None) for s in skeleton.SIDES for b in clips.LEG if s+b not in but for c, v in enumerate((0., 0, 0, 1))]


class Work:
    def __init__(self):self.files, self.pack, self.palette = {}, dict(interaction=dict(data=[])), dict(meshes=[])
    def write(self, name, doc):self.files[name] = doc


class ModelImportCloth(unittest.TestCase):
    def setUp(self):self.model = box.ModelImport().model()

    def chain(self, name, parent, places, joints=None, stiffness=2., gravity=0., drag=.3, **options):
        """Add bones `name`0.. at places below the bone parent, the first held, each moving a vertex, and their spring; joints: the bones before them in it."""
        model = self.model; first = len(model.bones); model.bones += [Bone(f'{name}{k}', parent if not k else first+k-1, np.array(p, float)) for k, p in enumerate(places)]
        bones = [*(joints or []), *range(first, len(model.bones))]; n = len(bones); mesh = model.meshes[0]
        for b in range(first, len(model.bones)):mesh.joints[b % 24], mesh.weights[b % 24] = b, (1, 0, 0, 0)
        model.springs.append(Spring(name, bones, np.full(n, stiffness), np.tile((0, -gravity, 0), (n, 1)), np.full(n, drag), np.full(n, .01), [], **options)); return bones

    def document(self):
        """(the document or None, the Fit)."""
        work = Work(); fit = skeleton.Fit(*box.base_rig(), self.model); cloth.write(work, self.model, fit)
        self.assertEqual([r['file'] for r in work.pack['interaction']['data']], list(work.files)); return work.files.get(cloth.FILE), fit

    def skirt(self, angles, parents=None):
        for k, a in enumerate(np.radians(angles)):self.chain(f'skirt_{k}_', self.model.humanoid[parents[k] if parents else 'hips'], [(r*np.sin(a), y, r*np.cos(a)) for r, y in ((.14, .82), (.17, .7), (.2, .58))])

    def test_springs_that_share_bones_are_one_tree_without_her_body(self):
        head = self.model.humanoid['head']; stem = self.chain('hair', head, [(0, 1.3, -.1), (0, 1.2, -.12)], [head])
        for x in (-.05, .05):self.chain('hair_end', stem[-1], [(x, 1.1, -.12), (x, 1, -.12)], stem)
        self.chain('ribbon', head, [(.1, 1.3, 0), (.1, 1.2, 0)]); doc, fit = self.document(); nodes = {n['path'].rsplit('/', 1)[-1]: n for n in fit.rest}
        bones = [b for t in doc['teams'] for b in t['bones']]; moving = [b for b in bones if b['attribute'] == 'Move']
        self.assertEqual(max(Counter(b['bone'] for b in bones).values()), 1); self.assertEqual({nodes[b['bone']]['index'] for b in bones} & set(fit.slots.values()), set())
        self.assertEqual({nodes[b['bone']]['index'] for b in moving}, {fit.own[b] for s in self.model.springs for b in s.bones[1:]})
        for b in moving:self.assertEqual(nodes[b['bone']]['parent'], nodes[b['parent']]['index'])
        self.assertEqual(sorted((t['name'], len(t['rootBones'])) for t in doc['teams']), [('VRM_Hair_1', 1), ('VRM_Ribbon_1', 1)])

    def test_a_springs_numbers_in_the_solvers_units(self):
        head, hips = (self.model.humanoid[s] for s in ('head', 'hips'))
        self.chain('髪', head, [(0, 1.3, -.1), (0, 1.2, -.1), (0, 1.1, -.1)], gravity=.1); self.chain('裙', hips, [(0, .8, .1), (0, .6, .1)], stiffness=0., drag=.1); self.chain('尾', hips, [(0, .8, -.1), (0, .6, -.1)], stiffness=0., gravity=.1, drag=.1)
        hair, tail, skirt = ({**t, **t['angleRestoration']} for t in self.document()[0]['teams'])
        self.assertEqual([t['name'] for t in (hair, skirt, tail)], ['VRM_Hair_1', 'VRM_Skirt_1', 'VRM_Tail_1'])
        for team, expected in ((hair, (.31, 2.6, .6, .01)), (skirt, (0, 5, .34, .01)), (tail, (0, 3.3, .34, .01))):
            self.assertEqual((team['stiffness']['value'], team['gravity'], team['damping']['value'], team['collider']['radius']['value']), expected)

    def test_a_skirt_is_joined_round_her_and_touches_nothing_as_it_was_made(self):
        for angles, parents, joined in ((range(0, 360, 45), None, 'SequentialLoopMesh'), (range(60, 301, 40), None, 'SequentialNonLoopMesh'), (range(30, 360, 60), ['leftUpperLeg']*3+['rightUpperLeg']*3, None)):
            self.setUp(); leg = self.model.humanoid['leftUpperLeg']; at = self.model.bones[leg].head; self.model.colliders = [Collider(leg, at, at-(0, .35, 0), .15)]
            self.skirt(angles, parents); self.model.springs[0].colliders = [0]; doc, fit = self.document(); team, = doc['teams']; self.assertEqual(team.get('overrides', {}).get('connectionMode'), joined)
            if joined != 'SequentialLoopMesh':continue
            place = {fit.rest[i]['path'].rsplit('/', 1)[-1]: m for i, m in enumerate(fit.bind)}; ring = [[place[b['bone']][:3, 3] for b in team['bones'] if b['bone'].rsplit('_', 1)[0].split('_', 2)[2] == f'skirt_{k}' and b['attribute'] == 'Move'] for k in range(8)]
            legs = [doc['colliders'][i] for i in team['collider']['colliders'] if doc['colliders'][i]['bone'] == 'Bip001_leftUpperLeg']; self.assertTrue(legs)
            for c in legs:
                a = (place[c['bone']]@[*c['offsets'][0]['localPosition'], 1])[:3]; way = place[c['bone']][:3, :3]@skeleton._quat_matrix(np.array(c['offsets'][0]['localRotation']))@(-1., 0, 0); b = a+way*(c['size'][2]-sum(c['size'][:2]))
                shape = cloth.Shape(0, a, b, c['size'][:2]); middles = [(np.array(p)+q)/2 for one, other in zip(ring, ring[1:]+ring[:1]) for p, q in zip(one, other)]
                self.assertLess(float(shape.depth(np.array(middles)).max()), -.0099)

    def test_a_chain_of_a_skirt_rises_with_the_thigh_behind_it(self):
        self.skirt(range(0, 360, 45)); doc, fit = self.document(); names = {n['path'].rsplit('/', 1)[-1]: i for i, n in enumerate(fit.rest)}; legs = [fit.slots[s+'UpperLeg'] for s in ('left', 'right')]; seen = 0
        for setup in doc['ribbonDrivers'][0]['drivenSetups']:
            share = {names[d['driver']]: d['weight'] for d in setup['drivers']}; place = fit.bind[names[setup['driven']]][:3, 3]; near, other = sorted(legs, key=lambda i: abs(fit.bind[i][0, 3]-place[0])); self.assertAlmostEqual(sum(share.values()), 1); seen += 1
            if place[2] > .05:self.assertGreater(share[near]+share[other], .5); self.assertGreaterEqual(share[near], share[other]-1e-6)
            if abs(place[0]) > .05 and place[2] > .05:self.assertGreater(share[near], 2*share[other])
            if place[2] < -.05:self.assertLess(share[near]+share[other], .01)
        self.assertEqual(seen, 8)

    def test_a_constrained_bone_turns_with_its_source_in_its_own_place(self):
        chest, arm = (self.model.humanoid[s] for s in ('spine', 'leftUpperArm')); copy = self.chain('crane', chest, [(.2, 1.4, -.2)]); self.model.springs = []
        self.model.constraints = [Constraint(copy[0], arm, .5), Constraint(arm, chest, 1.)]; doc, fit = self.document(); self.assertEqual(doc['teams'], []); (setup,), (back,) = doc['ribbonDrivers'][0]['drivenSetups'], doc['attachmentRebinds']
        names = {n['path'].rsplit('/', 1)[-1]: i for i, n in enumerate(fit.rest)}; self.assertEqual([(names[d['driver']], d['weight']) for d in setup['drivers']], [(fit.slots['spine'], .5), (fit.slots['leftUpperArm'], .5)])
        for d in setup['drivers']:np.testing.assert_allclose((fit.bind[names[d['driver']]]@[*d['bakedLocalPosition'], 1])[:3], fit.heads[copy[0]], atol=1e-6)
        self.assertEqual((names[back['armour']], back['chain'][0]['bakedLocalPosition']), (fit.slots['spine'], fit.rest[fit.own[copy[0]]]['position'])); self.assertEqual(self.model.left_out, ['constraint:leftUpperArm'])

    def test_a_constrained_bone_turns_after_its_source(self):
        arm = self.model.humanoid['leftUpperArm']; a, b, twist, _ = (self.chain(n, arm, [(.2, 1.1, z)])[0] for n, z in (('a', .1), ('b', .2), ('twist', .3), ('idle', .4))); below = self.chain('below', b, [(.2, 1, .2)])[0]; self.model.springs = []
        self.model.constraints = [Constraint(a, below, 1.), Constraint(b, twist, 1.), Constraint(twist, arm, 1., np.array([1., 0, 0]))]; doc, fit = self.document()
        # A driver cannot take the turn about one axis alone.
        self.assertEqual([s['driven'] for s in doc['ribbonDrivers'][0]['drivenSetups']], [cloth.node_name(fit, fit.own[k]) for k in (b, a)]); self.assertEqual(self.model.left_out, ['constraint:twist0'])
        self.model.constraints[1] = Constraint(b, a, 1.); self.assertEqual(len(self.document()[0]['ribbonDrivers'][0]['drivenSetups']), 2)

    def test_a_model_without_springs_has_no_document(self):
        self.model.constraints = [Constraint(self.model.humanoid['leftUpperArm'], self.model.humanoid['spine'], 1.)]; self.assertIsNone(self.document()[0])

    def test_a_joint_that_only_carries_another_bone_keeps_its_tip(self):
        joint, tip = self.chain('hair', self.model.humanoid['head'], [(0, 1.3, -.1), (0, 1.2, -.1)]); self.model.bones.append(Bone('bow', joint, np.array([0, 1.25, -.1]))); mesh = self.model.meshes[0]
        mesh.joints[np.isin(mesh.joints, (joint, tip))] = len(self.model.bones)-1; doc, fit = self.document(); team, = doc['teams']; self.assertIn(cloth.node_name(fit, fit.own[tip]), [b['bone'] for b in team['bones']])

    def test_the_eyes_are_left_and_right_of_the_head(self):
        for slot in ('head', 'leftEye', 'rightEye'):bone = self.model.bones[self.model.humanoid[slot]]; bone.head = bone.head+(.1, 0, 0)
        self.model.meshes[0].positions = self.model.meshes[0].positions+(.1, 0, 0); fit = skeleton.Fit(*box.base_rig(), self.model); np.testing.assert_allclose([fit.at[s+'Eye'][0]-fit.at['head'][0] for s in skeleton.SIDES], (-.03, .03), atol=1e-6)

    def test_a_leg_without_a_plane_or_a_way_still_turns(self):
        """Along its own hinge, folded to its hip, and bent a little backwards with its foot where it should be: that one stays."""
        hip = np.zeros((3, 3)); knee = np.array([(.4, 0, 0), (0, -.4, .02), (0, -.4, -.002)]); ankle = np.array([(.8, 0, 0), (0, -.02, 0), (0, -.8, 0)]); target = np.array([(.7, 0, 0), (0., 0, 0), (0, -.8, 0)])
        for turn in clips.reached(hip, knee, ankle, target, np.tile((1., 0, 0), (3, 1))):np.testing.assert_allclose(turn@turn.transpose(0, 2, 1), np.tile(np.eye(3), (3, 1, 1)), atol=1e-6); np.testing.assert_array_equal(turn[2], np.eye(3))

    def soles(self, slots):return [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]

    def test_a_curve_past_the_clips_frames_still_turns_the_foot(self):
        """Three frames of the other curves, and the left foot's turn reaching 60 degrees at .99 s of a clip a second long."""
        nodes, slots = box.base_rig(); fit = skeleton.Fit(nodes, slots, self.model); foot = slots['leftFoot']; half = np.radians(60)/2; chain = range(1, len(nodes))
        raw = keys([*still_legs(slots, ['leftFoot']), *[(foot, 'rotation', c, (0, .99), v, None) for c, v in ((0, (0, np.sin(half))), (1, (0, 0)), (2, (0, 0)), (3, (1, np.cos(half))))]], 1.)
        moved, _ = clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots)); times = np.array([0, .5, 1])
        new, old = (clips.posed(clips.sampled(k, times, fit.rest, chain)[0], fit.rest)[foot][:, :3, :3] for k in (moved, raw))
        np.testing.assert_allclose(new, old, atol=1e-4); self.assertGreater(np.degrees(np.arccos(old[2, 1, 1])), 59)
        # The clip's own frames stay whole: each curve of a key a frame still has as many as the header counts.
        self.assertEqual(clips.curves(moved)[0][2], 3)

    def test_a_leg_curve_shorter_than_its_clip_goes_on_by_its_wrap(self):
        """The left foot's turn rising to 60 degrees over the first half of a clip a second long: a loop repeats it, a ping-pong
        goes back, and every other wrap holds its last key as before."""
        nodes, slots = box.base_rig(); fit = skeleton.Fit(nodes, slots, self.model); foot = slots['leftFoot']; half = np.radians(60)/2; chain = range(1, len(nodes))
        raw = keys([*still_legs(slots, ['leftFoot']), *[(foot, 'rotation', c, (0, .5), v, None) for c, v in ((0, (0, np.sin(half))), (1, (0, 0)), (2, (0, 0)), (3, (1, np.cos(half))))]], 1.)
        def baked(wrap):
            moved, _ = clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots), wrap)
            return moved, clips.posed(clips.sampled(moved, np.arange(31)/30, fit.rest, chain)[0], fit.rest)[foot][:, :3, :3]
        _, loop = baked((2, 2)); _, back = baked((4, 4)); held, still = baked((0, 0))
        np.testing.assert_allclose(loop[16:30], loop[1:15], atol=1e-5); np.testing.assert_allclose(back[16:], back[14::-1], atol=1e-5)
        self.assertLess(np.degrees(np.arccos(np.clip(loop[18, 1, 1], -1, 1))), 15); np.testing.assert_allclose(still[15:], np.repeat(still[15:16], 16, 0), atol=1e-6)
        for wrap in ((1, 1), (8, 8)):self.assertEqual(clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots), wrap)[0], held)

    def test_a_stepped_curve_holds_its_keys(self):
        nodes, slots = box.base_rig(); fit = skeleton.Fit(nodes, slots, self.model); foot = slots['leftFoot']; times = np.array([0, 1/30, .1])
        for slope, mid in ((np.inf, 0), (-np.inf, 2)):
            raw = keys([*still_legs(slots, ['leftFoot']), (foot, 'rotation', 0, (0, 2/30), (0, .5), [slope]), *[(foot, 'rotation', c, (0,), (v,), None) for c, v in ((1, 0.), (2, 0.), (3, 1.))]], 2/30)
            turn = clips.sampled(raw, times, nodes, [foot])[0][foot]; self.assertTrue(np.isfinite(turn).all()); np.testing.assert_array_equal(turn[1], turn[mid])
            self.assertEqual(np.allclose(turn[1, :3, :3], np.eye(3)), slope > 0)
            moved, _ = clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots)); self.assertTrue(np.isfinite(np.frombuffer(keys_v2.decode(moved), keys_v2.KEY, offset=8)['v']).all())

    def test_a_baked_leg_turns_as_its_curve_at_the_players_frame_times(self):
        """The player takes key and frame times as float32 and plays a clip up to its length: a step whose last key is at 2/30, a loop whose
        last key is at 17/30, and a loop .99 s long, whose last frame falls past it."""
        nodes, slots = box.base_rig(); fit = skeleton.Fit(nodes, slots, self.model); foot = slots['leftFoot']; half = np.radians(60)/2; chain = range(1, len(nodes))
        for end, slope, wrap in ((2/30, [np.inf], (0, 0)), (17/30, None, (2, 2)), (.99, None, (2, 2))):
            with self.subTest(end=end, wrap=wrap):
                raw = keys([*still_legs(slots, ['leftFoot']), *[(foot, 'rotation', c, (0, end), v, slope) for c, v in ((0, (0, np.sin(half))), (1, (0, 0)), (2, (0, 0)), (3, (1, np.cos(half))))]], end)
                moved, _ = clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots), wrap); times = np.append(np.arange(int(np.ceil(end*30-1e-3)))/30, end).astype(np.float32).astype(float)
                new, old = (clips.posed(clips.sampled(k, times, fit.rest, chain, wrap)[0], fit.rest)[foot][:, :3, :3] for k in (moved, raw))
                np.testing.assert_allclose(new, old, atol=1e-4)

    def test_a_leg_with_a_bone_between_thigh_and_calf_still_stands_on_the_ground(self):
        """The base rig with a bone turned 20 degrees at the left thigh that carries the calf; the clip as in test_a_longer_foot_keeps_the_clips_height_above_the_ground."""
        nodes, slots = box.base_rig(); at = slots['leftUpperLeg']+1; turn = np.array([np.sin(np.radians(10)), 0, 0, np.cos(np.radians(10))])
        nodes = [dict(n, index=n['index']+(n['index'] >= at), parent=n['parent']+(n['parent'] >= at)) for n in nodes]; slots = {s: i+(i >= at) for s, i in slots.items()}
        calf = nodes[at]; calf.update(parent=at, position=(skeleton._quat_matrix(turn).T@calf['position']).tolist())
        nodes.insert(at, dict(index=at, parent=slots['leftUpperLeg'], path='c/Root/knee', source_id='knee', position=[0., 0, 0], rotation=turn.tolist(), scale=[1., 1, 1]))
        fit = skeleton.Fit(nodes, slots, self.model); foot = slots['leftFoot']; half = np.radians(30)/2; chain = range(1, len(nodes))
        def soles(ankle, length):return [(slots[s+'Foot'], p) for s in skeleton.SIDES for p in ((0, -ankle, -.03), (0, -ankle, length))]
        before, after = soles(.12, .1), soles(.06-fit.origin[1], .1)
        raw = keys([*still_legs(slots, ['leftFoot']), *[(foot, 'rotation', c, (0, 1/30, 2/30), v, None) for c, v in ((0, (0, np.sin(half), 0)), (1, (0, 0, 0)), (2, (0, 0, 0)), (3, (1, np.cos(half), 1)))]], 2/30)
        moved, _ = clips.moved(raw, fit, fit.kept(), before, after)
        def low(k, rig, points):pose = clips.posed(clips.sampled(k, np.arange(3)/30, rig, chain)[0], rig); return np.min([(pose[i]@[*p, 1])[:, 1] for i, p in points[:2]], 0)
        base, alone = low(raw, nodes, before), low(raw, fit.rest, after); self.assertLess(alone[1]-fit.scale*base[1], -.02); np.testing.assert_allclose(low(moved, fit.rest, after), fit.scale*base, atol=2e-3)

    def test_a_clip_that_does_not_compress_is_not_written(self):
        nodes, slots = box.base_rig(); fit = skeleton.Fit(nodes, slots, self.model); raw = keys(still_legs(slots), 2/30)
        with mock.patch.object(keys_v2, '_LIB', mock.Mock()), mock.patch.object(keys_v2, 'lzfse_available', return_value=True), mock.patch.object(keys_v2, '_lzfse', return_value=b''):
            with self.assertRaisesRegex(ValueError, 'LZFSE compression failed'):clips.moved(raw, fit, fit.kept(), self.soles(slots), self.soles(slots))

    def test_a_skirt_over_thighs_at_one_place_turns_with_both_alike(self):
        self.skirt(range(0, 360, 45)); fit = skeleton.Fit(*box.base_rig(), self.model)
        for s in skeleton.SIDES:fit.at[s+'UpperLeg'] = fit.at[s+'UpperLeg']*(0, 1, 1)
        work = Work(); cloth.write(work, self.model, fit); legs = [cloth.node_name(fit, fit.slots[s+'UpperLeg']) for s in skeleton.SIDES]; setups = work.files[cloth.FILE]['ribbonDrivers'][0]['drivenSetups']
        for setup in setups:share = {d['driver']: d['weight'] for d in setup['drivers']}; self.assertAlmostEqual(sum(share.values()), 1); self.assertEqual(share[legs[0]], share[legs[1]])
        self.assertTrue(any(share[legs[0]] > 0 for share in ({d['driver']: d['weight'] for d in s['drivers']} for s in setups)))

    def test_a_constrained_bone_without_a_parent_waits_for_nothing(self):
        """A root prop turns by the spine and carries the source of a bone on her head, which a later bone copies."""
        head, spine = (self.model.humanoid[s] for s in ('head', 'spine')); p = self.chain('p', head, [(.1, 1.3, 0)])[0]; r = self.chain('r', -1, [(0, 1, .3)])[0]
        q = self.chain('q', r, [(0, 1, .4)])[0]; last = self.chain('last', head, [(-.1, 1.3, 0)])[0]; self.model.springs = []
        self.model.constraints = [Constraint(p, q, 1.), Constraint(r, spine, 1.), Constraint(last, p, 1.)]; doc, fit = self.document()
        self.assertEqual([s['driven'] for s in doc['ribbonDrivers'][0]['drivenSetups']], [cloth.node_name(fit, fit.own[k]) for k in (r, p, last)])

    def test_a_collider_the_model_names_stays_where_her_arm_can_reach_it(self):
        """A ribbon at her waist names her forearm, which only the arm's own reach rules on; hair on her head names her hips, which it cannot reach."""
        arm, hips, hand = (self.model.humanoid[s] for s in ('leftLowerArm', 'hips', 'leftHand')); bones = self.model.bones
        self.chain('ribbon', self.model.humanoid['spine'], [(.1, .85, .12), (.1, .7, .14)]); self.chain('hair', self.model.humanoid['head'], [(0, 1.25, -.1), (0, 1.15, -.1)])
        self.model.colliders = [Collider(arm, bones[arm].head, bones[hand].head, .04), Collider(hips, bones[hips].head, bones[hips].head-(0, .1, 0), .04)]
        for spring, c in zip(self.model.springs, (0, 1)):spring.colliders = [c]
        doc, _ = self.document(); named = {doc['colliders'][i]['bone'] for t in doc['teams'] for i in t['collider']['colliders'] if doc['colliders'][i]['name'].startswith('file')}
        self.assertEqual(named, {'Bip001_leftLowerArm'})


if __name__ == '__main__':unittest.main()
