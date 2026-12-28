"""A model's springs as the cloth document the solver reads."""
from collections import Counter
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build.model_import import cloth, skeleton
from agentic_complex_build.model_import.model import Bone, Collider, Constraint, Spring
from agentic_complex_build.mmd.rotation import as_matrix


class Work:
    def __init__(self):self.files, self.pack, self.palette = {}, dict(interaction=dict(data=[])), dict(meshes=[])
    def write(self, name, doc):self.files[name] = doc


class ModelImportCloth(unittest.TestCase):
    def setUp(self):self.model = box.ModelImport().model()

    def chain(self, name, parent, places, joints=()):
        """Add bones `name`0.. at places below the bone parent, the first held, each moving a vertex, and their spring; joints: the bones before them in it."""
        model = self.model; first = len(model.bones); model.bones += [Bone(f'{name}{k}', parent if not k else first+k-1, np.array(p, float)) for k, p in enumerate(places)]
        bones = [*joints, *range(first, len(model.bones))]; n = len(bones); mesh = model.meshes[0]
        for b in range(first, len(model.bones)):mesh.joints[b % 24], mesh.weights[b % 24] = b, (1, 0, 0, 0)
        model.springs.append(Spring(name, bones, np.full(n, 2.), np.zeros((n, 3)), np.full(n, .3), np.full(n, .01), [])); return bones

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

    def test_a_skirt_is_joined_round_her_and_touches_nothing_as_it_was_made(self):
        for angles, parents, joined in ((range(0, 360, 45), None, 'SequentialLoopMesh'), (range(60, 301, 40), None, 'SequentialNonLoopMesh'), (range(30, 360, 60), ['leftUpperLeg']*3+['rightUpperLeg']*3, None)):
            self.setUp(); leg = self.model.humanoid['leftUpperLeg']; at = self.model.bones[leg].head; self.model.colliders = [Collider(leg, at, at-(0, .35, 0), .15)]
            self.skirt(angles, parents); self.model.springs[0].colliders = [0]; doc, fit = self.document(); team, = doc['teams']; self.assertEqual(team.get('overrides', {}).get('connectionMode'), joined)
            if joined != 'SequentialLoopMesh':continue
            place = {fit.rest[i]['path'].rsplit('/', 1)[-1]: m for i, m in enumerate(fit.bind)}; ring = [[place[b['bone']][:3, 3] for b in team['bones'] if b['bone'].rsplit('_', 1)[0].split('_', 2)[2] == f'skirt_{k}' and b['attribute'] == 'Move'] for k in range(8)]
            legs = [doc['colliders'][i] for i in team['collider']['colliders'] if doc['colliders'][i]['bone'] == 'Bip001_leftUpperLeg']; self.assertTrue(legs)
            for c in legs:
                a = (place[c['bone']]@[*c['offsets'][0]['localPosition'], 1])[:3]; way = place[c['bone']][:3, :3]@skeleton.as_matrix(np.array(c['offsets'][0]['localRotation']))@(-1., 0, 0); b = a+way*(c['size'][2]-sum(c['size'][:2]))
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

    def test_a_bone_takes_its_share_of_anothers_turn_after_the_cloth_when_that_one_swings(self):
        chest = self.model.humanoid['spine']; arm = self.model.humanoid['leftUpperArm']; swung = self.chain('胸', chest, [(.1, 1.3, .1), (.1, 1.2, .15)])[0]
        skin, twice, twist = (self.chain(n, p, [(.1, 1.25, .1)])[0] for n, p in (('skin', chest), ('twice', chest), ('twist', chest))); del self.model.springs[1:]
        self.model.constraints = [Constraint(skin, twice, .7), Constraint(twice, swung, 1.2), Constraint(twist, arm, -.5)]; doc, fit = self.document(); names = {n['path'].rsplit('/', 1)[-1]: i for i, n in enumerate(fit.rest)}
        self.assertEqual([(names[t['bone']], names[t['source']], t['weight'], t['afterCloth']) for t in doc['boneTurns']], [(fit.own[twice], fit.own[swung], 1.2, True), (fit.own[twist], fit.slots['leftUpperArm'], -.5, False), (fit.own[skin], fit.own[twice], .7, True)])
        # In the pose the model was made in nothing turns, and a turn is the same one in her axes whichever bone it is read from.
        for t in doc['boneTurns']:
            node, source = names[t['bone']], names[t['source']]; above, beside = (fit.bind[fit.rest[i]['parent']][:3, :3] for i in (node, source)); above, beside = (m/np.linalg.norm(m, axis=0) for m in (above, beside)); made = beside@as_matrix(np.array(t['sourceRotation'])); at = fit.bind[source][:3, :3]
            np.testing.assert_allclose(made, at/np.linalg.norm(at, axis=0), atol=1e-6); np.testing.assert_allclose(above@as_matrix(np.array(t['between'])), beside, atol=1e-6)

    def test_what_holds_a_chain_keeps_the_share_it_takes_of_another_bone(self):
        arm = self.model.humanoid['leftUpperArm']; held, moved = self.chain('胸', self.model.humanoid['spine'], [(.1, 1.3, .1), (.1, 1.2, .15)]); taker, = self.chain('skin', self.model.humanoid['spine'], [(.1, 1.25, .1)]); del self.model.springs[1:]
        self.model.constraints = [Constraint(held, arm, .5), Constraint(moved, arm, .5), Constraint(taker, held, 1.)]; doc, fit = self.document(); names = {n['path'].rsplit('/', 1)[-1]: i for i, n in enumerate(fit.rest)}
        self.assertEqual([(names[t['bone']], names[t['source']], t['afterCloth']) for t in doc['boneTurns']], [(fit.own[held], fit.slots['leftUpperArm'], False), (fit.own[taker], fit.own[held], True)])

    def test_a_strap_on_a_breast_meets_only_what_the_file_lists_for_it(self):
        spine = self.model.humanoid['spine']; at = np.array((0, 1.1, .1))
        for held in (False, True):
            # On the bone that swings itself, and on one that takes its turn; beside it the same strap on her body.
            self.setUp(); self.model.colliders = [Collider(spine, at, at+(0, .1, 0), .03)]; on = self.chain('胸', spine, [(.06, 1.2, .15), (.06, 1.15, .25)])[0]
            if held:taker, = self.chain('skin', spine, [(.06, 1.2, .15)]); self.model.springs.pop(); self.model.constraints = [Constraint(taker, on, 1.)]; on = taker
            for x, parent in ((.06, on), (-.06, spine)):self.chain('strap', parent, [(x, 1.2, .2), (x, 1.05, .2)]); self.model.springs[-1].colliders = [0]
            doc, _ = self.document(); met = {t['name']: [doc['colliders'][i]['name'].split('_')[0] for i in t['collider']['colliders']] for t in doc['teams']}
            self.assertEqual((met['VRM_Bust_1'], met['VRM_Belt_1']), ([], ['file'])); self.assertLess({'file', 'ground'}, set(met['VRM_Belt_2']))

    def test_a_bone_takes_its_share_from_a_mirrored_limb(self):
        nodes, slots = box.base_rig(); arm = nodes[slots['leftUpperArm']]; arm['scale'] = [-1., -1, -1]
        for n in nodes:
            if n['parent'] == arm['index']:n['position'] = [-v for v in n['position']]
        bone, = self.chain('twist', self.model.humanoid['spine'], [(.1, 1.25, .1)]); self.model.springs.clear(); work = Work()
        for part in ('UpperArm', 'LowerArm'):
            self.model.constraints = [Constraint(bone, self.model.humanoid['left'+part], .5)]; cloth.write(work, self.model, skeleton.Fit(nodes, slots, self.model)); turn, = work.files[cloth.FILE]['boneTurns']; self.assertAlmostEqual(np.linalg.norm(turn['between']), 1, 6)

    def test_a_breast_stands_as_it_was_made_and_a_strand_of_hair_hangs(self):
        self.chain('左胸', self.model.humanoid['spine'], [(.1, 1.3, .1), (.1, 1.25, .2)]); self.chain('hair', self.model.humanoid['head'], [(.1, 1.3, 0), (.1, 1.2, 0)]); doc, _ = self.document()
        self.assertEqual({t['name']: (t['gravityFalloff'], t['rootRotation']) for t in doc['teams']}, {'VRM_Bust_1': (1., 1.), 'VRM_Hair_1': (.5, .5)})


if __name__ == '__main__':unittest.main()
