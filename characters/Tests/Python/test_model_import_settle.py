"""How a model's skirt starts and stands: what the solver is told so that it does not pass through her legs or stand away from her."""
import unittest

import numpy as np

import test_model_import_cloth as springs
from agentic_complex_build.model_import import cloth, skeleton
from agentic_complex_build.model_import.model import Bone, Collider, Constraint


class ModelImportSettle(unittest.TestCase):
    def test_nothing_touches_a_joined_skirt_close_by_its_held_ends(self):
        # A sphere that holds the waist's bones and passes under the middles of what hangs from them.
        case = springs.ModelImportCloth(); case.setUp(); model = case.model; spine = model.humanoid['spine']; middle = np.array([0, .95, 0]); model.colliders = [Collider(spine, middle, middle, .2)]
        case.skirt(range(0, 360, 45)); model.springs[0].colliders = [0]; doc, fit = case.document(); team, = doc['teams']; self.assertGreater(doc['extensions']['settleFrames'], 0)
        place = {n['path'].rsplit('/', 1)[-1]: m for n, m in zip(fit.rest, fit.bind)}; held = np.array([place[b['bone']][:3, 3] for b in team['bones'] if b['attribute'] == 'Fixed']); found = 0
        for c in (doc['colliders'][i] for i in team['collider']['colliders']):
            if c['type'] == 'BeyondBonePlaneCollider':continue
            m, offset = place[c['bone']], c['offsets'][0]; a = (m@[*offset['localPosition'], 1])[:3]; way = m[:3, :3]@skeleton._quat_matrix(np.array(offset['localRotation']))@(-1., 0, 0)
            shape = cloth.Shape(0, a, a+way*max(c['size'][2]-sum(c['size'][:2]), 0), c['size'][:2] if c['size'][1] else c['size'][:1]*2); found += 1; self.assertLess(float(shape.depth(held).max()), -.0099, c['name'])
        self.assertGreater(found, 0)

    def test_a_seat_is_bars_under_what_she_sits_on(self):
        # A chair: a seat board, and a back that stands higher.
        def box(low, high):
            c = np.array([[(low, high)[i >> k & 1][k] for k in range(3)] for i in range(8)], '<f4'); return c, np.array([(0, 1, 3), (0, 3, 2), (4, 5, 7), (4, 7, 6), (0, 1, 5), (0, 5, 4), (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4), (1, 3, 7), (1, 7, 5)], '<u2')
        (a, t), (b, u) = box((-.3, .35, -.8), (.3, .45, -.3)), box((-.3, .55, -.85), (.3, 1, -.8)); case = springs.ModelImportCloth(); case.setUp(); work = springs.Work(); fit = skeleton.Fit(*springs.box.base_rig(), case.model); node = fit.nodes[1]
        blobs = dict(p=np.concatenate([a, b]).tobytes(), i=np.concatenate([t, u+8]).tobytes()); work.read_blob = lambda r: blobs[r['file']]; case.skirt(range(0, 360, 45))
        work.source = dict(draws=[dict(mesh='S_prop_chair', index_component_bytes=2, indices=dict(file='i'), attributes=[dict(source_channel=0, file='p')])])
        work.palette = dict(meshes=[dict(mesh='S_prop_chair', visible_with_clips=['sit'], bones=[dict(source_transform_id=node['source_id'], bindpose_row_major=np.linalg.inv(fit.bind[1]).ravel().tolist())])])
        cloth.write(work, case.model, skeleton.Fit(*springs.box.base_rig(), case.model)); bars = [c for c in work.files[cloth.FILE]['colliders'] if 'clips' in c]; found = cloth.seats(work, fit); self.assertGreater(len(bars), 1); self.assertEqual({tuple(c['clips']) for c in bars}, {('sit',)})
        for s, _ in found:self.assertAlmostEqual(s.start[1]+s.radii[0], .45, 3); self.assertTrue(-.3 <= s.start[0]-s.radii[0]+1e-6 and s.end[0]+s.radii[0] <= .3+1e-6)
        self.assertAlmostEqual(min(s.start[2]-s.radii[0] for s, _ in found), -.8, 3); self.assertAlmostEqual(max(s.start[2]+s.radii[0] for s, _ in found), -.3, 3)
        # A wider seat for another clip begins at the same place.
        wide, _ = box((-.3, .35, -.8), (.5, .45, -.3)); blobs['w'] = np.concatenate([wide, b]).tobytes(); work.source['draws'].append(dict(work.source['draws'][0], mesh='S_prop_bench', attributes=[dict(source_channel=0, file='w')]))
        work.palette['meshes'].append(dict(work.palette['meshes'][0], mesh='S_prop_bench', visible_with_clips=['lie'])); cloth.write(work, case.model, skeleton.Fit(*springs.box.base_rig(), case.model))
        self.assertEqual(sorted(c['clips'][0] for c in work.files[cloth.FILE]['colliders'] if 'clips' in c), ['lie']*len(bars)+['sit']*len(bars))


class ModelImportFit(unittest.TestCase):
    def test_a_bone_turned_by_one_that_moves_nothing_turns_with_what_turns_that_one(self):
        case = springs.ModelImportCloth(); case.setUp(); model = case.model; head = model.humanoid['head']
        helper = len(model.bones); model.bones.append(Bone('helper', model.humanoid['hips'], np.array([0, 1.3, 0.]))); target, = case.chain('target', head, [(0, 1.35, 0)]); model.springs = []
        model.constraints = [Constraint(target, helper, 1.), Constraint(helper, model.humanoid['leftHand'], 1.)]; doc, fit = case.document()
        source = {s['driven']: s['drivers'][1]['driver'] for s in doc['ribbonDrivers'][0]['drivenSetups']}
        self.assertEqual(source, {cloth.node_name(fit, fit.own[target]): cloth.node_name(fit, fit.own[helper]), cloth.node_name(fit, fit.own[helper]): cloth.node_name(fit, fit.slots['leftHand'])})

    def test_a_twist_bone_stays_halfway_along_its_limb_under_a_scaled_root(self):
        nodes, slots = springs.box.base_rig(); nodes[0]['scale'] = [2., 2, 2]; arm, fore, twist = slots['leftUpperArm'], slots['leftLowerArm'], len(nodes)
        nodes.append(dict(nodes[arm], index=twist, parent=arm, path='c/Root/Bip001_leftUpArmTwist', source_id=str(twist), position=(np.array(nodes[fore]['position'])/2).tolist()))
        fit = skeleton.Fit(nodes, slots, springs.box.ModelImport().model()); np.testing.assert_allclose(fit.bind[twist][:3, 3], (fit.bind[arm][:3, 3]+fit.bind[fore][:3, 3])/2, atol=1e-6)

    def test_a_node_hung_from_a_mirrored_node_rests_where_it_was_placed(self):
        fit = skeleton.Fit(*springs.box.base_rig(), springs.box.ModelImport().model()); parent = fit.slots['head']; place = np.array([.1, 1., .2]); turn = skeleton.swing((0, 1, 0), (1, 1, 0))
        fit.bind[parent] = skeleton.matrix(turn@np.diag([-1., 1, 1]), fit.bind[parent][:3, 3]); node = fit.rest[fit.node(parent, 'mirrored', 9999, place)]
        local = skeleton.matrix(skeleton._quat_matrix(np.array(node['rotation']))*node['scale'], node['position']); np.testing.assert_allclose(fit.bind[parent]@local, skeleton.matrix(np.eye(3), place), atol=1e-6)
        # A scale along axes the parent turns away from shears what hangs from it: a rest record cannot hold that.
        fit.bind[parent] = skeleton.matrix(turn@np.diag([1., 2, 1])@turn.T, fit.bind[parent][:3, 3])
        with self.assertRaisesRegex(ValueError, '^unsupported_base:shear:'):fit.node(parent, 'sheared', 9998, place)

    def test_her_eyes_turn_with_her_head_whatever_they_hang_from(self):
        model = springs.box.ModelImport().model(); eyes = [model.humanoid[s] for s in ('leftEye', 'rightEye')]
        for e in eyes:model.bones[e].parent = model.humanoid['hips']
        fit = skeleton.Fit(*springs.box.base_rig(), model); self.assertEqual([int(n) for n in fit.carriers()[eyes]], [fit.slots['head']]*2)

    def test_only_the_bases_own_helpers_keep_their_curves(self):
        nodes, slots = springs.box.base_rig(); kept = ('Root', 'IK_Root', 'Bip001', 'Bip001_LCalfTwist1', 'Bip001 L ForeTwist', 'Bip L Calf_ty_plus', 'corrective_Knee_L_ty_minus')
        others = ('HairRoot', 'hair_Twist', 'Bip001Hair', 'skirt_ty_a', 'Magica Capsule Collider (Bip001_Head)')
        for name in kept+others:nodes.append(dict(nodes[-1], index=len(nodes), parent=0, path='c/Root/'+name, source_id=str(len(nodes))))
        keep = skeleton.Fit(nodes, slots, springs.box.ModelImport().model()).kept(); self.assertEqual(list(keep[-len(kept+others):]), [True]*len(kept)+[False]*len(others))


if __name__ == '__main__':
    unittest.main()
