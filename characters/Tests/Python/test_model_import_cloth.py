"""A model's springs as the cloth document the solver reads."""
from collections import Counter
import json
from pathlib import Path
import tempfile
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

    def tied(self, turn=0, cut=1, name='tie_%02d_jnt', rig=None, at=.2):
        """(nodes, slots, the three nodes of a tie on the base's head, the bones of the model's own): the model's lies on the base's, turned by `turn`
        degrees, each stretch of it cut in `cut`; rig: the base it is added to, `at` in front of the head."""
        nodes, slots = rig or box.base_rig(); tie = [len(nodes)+k for k in range(3)]
        for k, i in enumerate(tie):nodes.append(dict(nodes[-1], index=i, parent=i-1 if k else slots['head'], path=nodes[i-1 if k else slots['head']]['path']+'/tie%s_%02d_jnt' % ('' if rig is None else '_b', k+1), source_id=str(i), position=[0., -.2 if k else 0, 0 if k else at]))
        fit = skeleton.Fit(nodes, slots, self.model); a = np.radians(turn); top, end = fit.bind[tie[:2], :3, 3]; way = (end-top)@np.array([[np.cos(a), np.sin(a), 0], [-np.sin(a), np.cos(a), 0], [0, 0, 1]])
        first = len(self.model.bones); self.chain('tie', self.model.humanoid['head'], [(top+way*k/cut+fit.origin)*(-1, 1, 1) for k in range(2*cut+1)])
        bones = list(range(first, len(self.model.bones)))
        for k, b in enumerate(bones):self.model.bones[b].name = name % (k+1)
        return nodes, slots, tie, bones

    def test_a_tie_on_the_bases_own_bones_moves_with_its_clips_and_its_cloth(self):
        nodes, slots, tie, bones = self.tied(); fit = skeleton.Fit(nodes, slots, self.model); self.assertEqual([fit.own[b] for b in bones], tie); self.assertTrue(fit.kept()[tie].all())
        game = dict(schema='actor-cloth/v1', teams=[dict(name='tie', gravity=4., collider=dict(radius=dict(value=.04, keys=[dict(time=0., value=1.)]), colliders=[0]))], colliders=[dict(name='chest', center=[0., .2, 0], size=[.2, .2, .4])],
                    ribbonDrivers=[], followDampers=[], extensions=dict(lengthLimit=1.05))
        self.chain('ribbon', self.model.humanoid['head'], [(.1, 1.3, 0), (.1, 1.2, 0)]); self.model.springs[-1].colliders = [0]; self.model.colliders = [Collider(self.model.humanoid['head'], np.array([.1, 1.2, 0.]), np.array([.1, 1.2, .1]), .02)]
        with tempfile.TemporaryDirectory() as folder:
            work = Work(); work.root = Path(folder); (work.root/'interaction').mkdir(); (work.root/cloth.FILE).write_text(json.dumps(game), encoding='utf-8'); cloth.write(work, self.model, skeleton.Fit(nodes, slots, self.model))
        doc = work.files[cloth.FILE]; self.assertEqual([t['name'] for t in doc['teams']], ['tie', 'VRM_Ribbon_1']); team, own = doc['teams']; scale = fit.scale
        # Lengths are the model's size, a curve over the chain and a pull are not; its own chain finds its colliders after the base's.
        np.testing.assert_allclose((team['collider']['radius']['value'], *doc['colliders'][0]['size'], team['gravity'], team['collider']['radius']['keys'][0]['value']), (.04*scale, .2*scale, .2*scale, .4*scale, 4, 1))
        self.assertTrue(own['collider']['colliders']); self.assertNotIn(0, own['collider']['colliders'])

    def test_a_longer_tie_than_the_bases_swings_on_from_its_end(self):
        nodes, slots, tie, bones = self.tied(); end = self.model.bones[bones[-1]].head; self.model.springs.clear(); own = self.chain('longer', bones[-1], [end-(0, .1*k, 0) for k in (1, 2)], bones)[-2:]
        fit = skeleton.Fit(nodes, slots, self.model); self.assertEqual([fit.own[b] for b in bones], tie); work = Work(); work.root = Path(__file__).parent; cloth.write(work, self.model, fit); team, = work.files[cloth.FILE]['teams']; index = {n['path'].rsplit('/', 1)[-1]: n for n in fit.rest}
        held, *moved = team['bones']; self.assertEqual((held['attribute'], [index[b['bone']]['index'] for b in moved]), ('Fixed', [fit.own[b] for b in own])); self.assertEqual(index[held['bone']]['parent'], tie[-1])
        # A tip alone is no chain of its own.
        self.model.springs[0] = Spring('longer', [*bones, own[0]], np.full(4, 2.), np.zeros((4, 3)), np.full(4, .3), np.full(4, .01), []); work.files.clear(); cloth.write(work, self.model, skeleton.Fit(nodes, slots, self.model)); self.assertEqual(work.files, {})

    def test_what_takes_a_share_of_a_forearms_twist_takes_it_from_the_bases(self):
        nodes, slots = box.base_rig(); fore = slots['leftLowerArm']
        for k in range(2):nodes.append(dict(nodes[-1], index=len(nodes), parent=nodes[-1]['index'] if k else fore, path=nodes[len(nodes)-1 if k else fore]['path']+'/Bip001_L_ForeTwist%d' % k, source_id='twist%d' % k, position=[0., -.18*k, 0]))
        elbow, wrist = (self.model.bones[self.model.humanoid['left'+s]].head for s in ('LowerArm', 'Hand')); twist, = self.chain('左手捩', self.model.humanoid['leftLowerArm'], [(elbow+wrist)/2]); cuff, = self.chain('cuff', self.model.humanoid['leftLowerArm'], [wrist]); self.model.springs.clear()
        self.model.constraints = [Constraint(cuff, twist, .5)]; work = Work(); fit = skeleton.Fit(nodes, slots, self.model); cloth.write(work, self.model, fit); turn, = work.files[cloth.FILE]['boneTurns']
        self.assertEqual((turn['bone'], turn['source'], turn['weight']), (cloth.node_name(fit, fit.own[cuff]), 'Bip001_L_ForeTwist0', .5))

    def test_a_tie_that_only_shares_names_keeps_its_own_bones(self):
        nodes, slots, tie, bones = self.tied(turn=20); fit = skeleton.Fit(nodes, slots, self.model); self.assertTrue(all(fit.own[b] >= len(nodes) for b in bones)); self.assertFalse(fit.kept()[tie].any())

    def test_a_tie_cut_finer_than_the_bases_bends_as_softly(self):
        nodes, slots, *_ = self.tied(); nodes, slots, tie, bones = self.tied(cut=4, name='my_tie_%d', rig=(nodes, slots), at=.4); fit = skeleton.Fit(nodes, slots, self.model); self.assertEqual({fit.own[b] for b in bones}, set(tie[:2]))
        mesh = self.model.meshes[0]; at = {b: np.flatnonzero((mesh.joints[:, 0] == b) & (mesh.weights[:, 0] == 1))[0] for b in bones[1:8]}; found = fit.bound(mesh)
        def held(b):return {int(n): round(float(w), 3) for n, w in zip(*(x[at[b]] for x in found)) if w > 1e-6}
        # The middle of a stretch turns with it alone, its end half with the next.
        self.assertEqual([held(bones[k]) for k in (2, 3, 4, 5, 6)], [{tie[0]: 1}, {tie[0]: .75, tie[1]: .25}, {tie[0]: .5, tie[1]: .5}, {tie[0]: .25, tie[1]: .75}, {tie[1]: 1}])
        # One that ends on the way goes with the next node there, which her clips then move.
        self.model.springs[-1] = Spring('tie', bones[:4], np.full(4, 2.), np.zeros((4, 3)), np.full(4, .3), np.full(4, .01), []); fit = skeleton.Fit(nodes, slots, self.model); self.assertEqual({fit.own[b] for b in bones[:4]}, {tie[0]}); self.assertEqual(fit.blends[bones[3]][0], tie[1]); self.assertTrue(fit.kept()[tie[1]])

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

    def test_a_team_keeps_to_what_the_file_gives_each_bone_of_a_strand(self):
        head = self.model.humanoid['head']; self.model.colliders = [Collider(head, np.array((0, 1.3, .1)), np.array((0, 1.3, .1)), .03)]
        for x in (-.03, .03):
            stem = self.chain('hair', head, [(x, 1.3, 0), (x, 1.2, 0)]); self.chain('hair_end', stem[-1], [(x, 1.1, 0), (x, 1, 0)], stem[-1:]); self.model.springs[-1].limit = np.array((15., 180, 180))
        self.model.springs[-1].colliders = [0]; doc, _ = self.document(); met = [[doc['colliders'][i]['name'].split('_')[0] for i in t['collider']['colliders']] for t in doc['teams']]
        self.assertEqual(sorted('file' in names for names in met), [False, True]); self.assertTrue(all(t['angleLimit']['use'] for t in doc['teams']))

    def test_more_colliders_than_fit_leave_none_of_the_room_empty(self):
        at = np.array((2., 1, 0)); self.model.colliders = [Collider(self.model.humanoid['head'], at, at, .03) for _ in range(cloth.COLLIDERS+1)]; self.chain('hair', self.model.humanoid['head'], [(.1, 1.3, 0), (.1, 1.2, 0)])
        self.model.springs[-1].colliders = list(range(cloth.COLLIDERS+1)); fit = skeleton.Fit(*box.base_rig(), self.model); moves = {b: (self.model.springs[-1], 1) for b in self.model.springs[-1].bones}
        self.assertEqual(sum(s is not None for s in cloth.the_files(self.model, fit, moves, np.zeros((4, 3)))), cloth.COLLIDERS)

    def test_a_breast_stands_as_it_was_made_and_a_strand_of_hair_hangs(self):
        self.chain('左胸', self.model.humanoid['spine'], [(.1, 1.3, .1), (.1, 1.25, .2)]); self.chain('hair', self.model.humanoid['head'], [(.1, 1.3, 0), (.1, 1.2, 0)]); doc, _ = self.document()
        self.assertEqual({t['name']: (t['gravityFalloff'], t['rootRotation']) for t in doc['teams']}, {'VRM_Bust_1': (1., 1.), 'VRM_Hair_1': (.5, .5)})


if __name__ == '__main__':unittest.main()
