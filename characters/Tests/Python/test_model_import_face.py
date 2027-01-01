"""The model's expressions on a base's face bones: a patch of skin with shape keys, posed from the written documents as the renderer poses it."""
import copy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import numpy as np

import test_model_import as fixture
from agentic_complex_build.model_import import face, skeleton
from agentic_complex_build.model_import.model import Bone, Constraint, Expression, Look, Mesh, Spring, Switch, check

SIDES = 'L', 'R'
CONTROLS = [*(f'{part}_{family}_{side}_ctrl' for part in ('brow', 'eye') for family in ('happy_m', 'happy_l', 'relax_a', 'thinkcloseeyes_a') for side in SIDES),
            *(f'eye_offset_{way}_{side}_ctrl' for way in 'lrud' for side in SIDES), 'mouth_happy_m_ctrl', 'mouth_happy_l_ctrl', 'mouth_relax_a_M_ctrl',
            *(f'mouth_{v}_{mood}_ctrl' for v in 'aiueo' for mood in ('normal', 'happy')), 'shader_CharacterNPR_Skin__EmotionBlend']
LIDS = [f'eye_thinkcloseeyes_a_{side}_ctrl' for side in SIDES]


def patch(model):
    """Add a curved patch of skin before the head box: `aa` drops its lower half, `blink` its lids, `happy` lifts the corners of the mouth and the
    lids a little; a point that `happy` alone swells to a drop lies behind it."""
    u, v = np.meshgrid(np.linspace(-1, 1, 25), np.linspace(-1, 1, 25)); u, v = u.ravel(), v.ravel(); p = np.stack([.07*u, 1.26+.07*v, .1-.02*u*u], 1); n = len(p)
    corner = np.arange(n).reshape(25, 25); a, b, c, d = (q.ravel() for q in (corner[:-1, :-1], corner[:-1, 1:], corner[1:, :-1], corner[1:, 1:]))
    drop = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)])*.01; box = np.array([[0, 1, 3], [4, 7, 6], [0, 5, 4], [2, 3, 7]])
    p = np.concatenate([p, drop*1e-3+(.05, 1.28, .05)]); triangles = np.concatenate([np.stack([a, b, d], 1), np.stack([a, d, c], 1), box+n])
    lids = sum(np.exp(-((u-x)**2+(v-.35)**2)/.03) for x in (-.43, .43)); smile = np.exp(-((abs(u)-.4)**2+(v+.4)**2)/.03); jaw = np.clip(-.3-v, 0, .4)/.4
    moves = dict(aa=np.outer(jaw, (0, -.012, -.002)), blink=np.outer(lids, (0, -.015, .002)), happy=np.outer(smile, (0, .008, 0))+np.outer(lids, (0, -.002, 0)))
    morphs = {k: (np.arange(n+8), np.concatenate([m, drop+(0, .02, .06) if k == 'happy' else np.zeros((8, 3))])) for k, m in moves.items()}
    weights = np.zeros((n+8, 4)); weights[:, 0] = 1; head = model.humanoid['head']
    model.meshes.append(Mesh('patch', 0, p, np.tile((0., 0, 1), (n+8, 1)), np.zeros((n+8, 2)), np.full((n+8, 4), head), weights, triangles, morphs))
    model.expressions.update({k: Expression([(len(model.meshes)-1, k, 1.)]) for k in moves}); return check(model)


def fitted(model, base=None):
    """(the controls' bones by name, the emotion profiles, a function: weights of controls -> each vertex's place in rig axes and in rest)."""
    nodes, slots = fixture.base_rig(); curve = dict(m_Curve=[dict(time=0, value=0)])
    def node(name, parent):
        i = len(nodes); nodes.append(dict(index=i, parent=parent, path=nodes[parent]['path']+'/'+name, source_id='f%d' % i, position=[.01*(i % 5), .1, .1], rotation=[0., .6, 0, .8], scale=[1., 1, 1])); return i
    faces = [slots['leftEye'], slots['rightEye']]
    for slot in ('leftEye', 'rightEye'):
        iris = node(slot+'Iris', slots[slot]); faces += [iris, node(slot+'Pupil', iris), node(slot+'Shine', iris)]
    faces += [node('skin%d' % k, slots['head']) for k in range(40)]; still = {k: 0. for k in 'xyz'}; base = base or {}
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder); (root/'animation').mkdir(); write = lambda name, doc: (root/name).write_text(json.dumps(doc), encoding='utf-8')
        write(face.CONTROLS, dict(controls=[dict(name=c, bones=[], blend_shapes=[]) for c in CONTROLS], poses=base.get('poses', []), lipsync_groups=[]))
        write(face.PROFILES, dict(emotions=[dict(name=p['name'], blink_anim=None) for p in base.get('poses', [])], animations=[dict(name='blink', role='blink', animation=dict(file='animation/blink.json'))]))
        write('animation/blink.json', dict(curves=[dict(control=c) for c in LIDS]))
        palette = dict(face_base=[dict(source_transform_id=nodes[i]['source_id'], position=still, rotation=still, scale=still) for i in faces], blink=dict(curves=[dict(control=LIDS[1], curve=curve)]), face_blink_controls=[dict(name=LIDS[1])])
        body = skeleton.Fit(nodes, slots, model); bound = face.fit(SimpleNamespace(root=root, palette=palette, write=write), model, body); doc, profiles = (json.loads((root/n).read_text(encoding='utf-8')) for n in (face.CONTROLS, face.PROFILES))
        assert {c['control'] for c in json.loads((root/'animation/blink.json').read_text(encoding='utf-8'))['curves']} == {*LIDS}
    controls = {c['name']: c['bones'] for c in doc['controls']}; ids = {n['source_id']: n['index'] for n in nodes}; of = lambda b: [np.array([b[k][c] for c in 'xyz']) for k in ('position', 'rotation', 'scale')]
    def posed(**weights):
        moved = {ids[b['source_transform_id']]: of(b) for b in palette['face_base']}
        for name, weight in weights.items():
            for b in controls[name]:moved[ids[b['source_transform_id']]] = [v+weight*d for v, d in zip(moved[ids[b['source_transform_id']]], of(b))]
        local = [dict(n) for n in body.rest]; places = []
        for i, n in enumerate(local):
            m = skeleton.world([dict(n, parent=-1)])[0]
            if i in moved:p, e, s = moved[i]; m = skeleton.matrix(face.turns(e)*s, p)
            places.append(m if n['parent'] < 0 else places[n['parent']]@m)
        # The head's own turn between the rest and the bind pose is not the face's.
        head = slots['head']; places = [body.bind[head]@np.linalg.inv(places[head])@m@np.linalg.inv(b) for m, b in zip(places, body.bind)]; out = []
        for i, mesh in enumerate(model.meshes):
            if i in bound:out.append(np.einsum('nk,nkij,nj->ni', bound[i][1], np.array(places)[bound[i][0]], np.c_[body.placed(mesh), np.ones(len(mesh.positions))])[:, :3])
            else:out.append(body.placed(mesh))
        return out
    return controls, {e['name']: e['blink_anim'] for e in profiles['emotions']}, posed, palette, bound


class Faces(unittest.TestCase):
    def model(self):return fixture.ModelImport().model()

    def test_an_iris_that_only_a_switch_shows_turns_with_the_gaze_and_does_not_move_the_eye(self):
        def places(other):
            model = patch(self.model()); eye = model.humanoid['leftEye']; x, y, z = model.bones[eye].head; mesh = model.meshes[-1]; model.materials.append(copy.copy(model.materials[0]))
            box = np.array([[a, b, c] for a in (-1, 1) for b in (-1, 1) for c in (-1, 1)])*.01; sides = np.array([[0, 1, 3], [4, 7, 6], [0, 5, 4], [2, 3, 7]])
            for material, up in ((0, 0), (len(model.materials)-1, .1)) if other else ((0, 0),):
                weights = np.zeros((8, 4)); weights[:, 0] = 1
                model.meshes.append(Mesh('iris', material, box+(x, y+up, z), mesh.normals[:8], np.zeros((8, 2)), np.full((8, 4), eye), weights, sides, {}))
            if other:model.switches.append(Switch('目替え', [len(model.materials)-1], []))
            nodes, slots = fixture.base_rig(); body = skeleton.Fit(nodes, slots, check(model)); shown = face.Face(model, body, np.eye(3)); return body.at['leftEye'], shown.eyes[0], shown.irises[0][1][-8:]
        for seen, alone in zip(places(True), places(False)):np.testing.assert_allclose(seen, alone, atol=1e-6)

    def off(self, model, got, rest, **shown):
        """How far the patch is from the shape keys, in metres."""
        mesh = model.meshes[-1]; want = rest[-1].copy()
        for name, weight in shown.items():at, moves = mesh.morphs[name]; want[at] += moves@skeleton.RIG*weight
        return np.linalg.norm(got[-1]-want, axis=1).max()

    def test_a_mouth_that_only_opens_opens_for_every_vowel(self):
        model = patch(self.model()); model.expressions['Mouth_Open'] = model.expressions.pop('aa'); _, _, posed, _, _ = fitted(model); rest = posed()
        for vowel, wide in (('a', 1), ('i', .35)):self.assertLess(self.off(model, posed(**{f'mouth_{vowel}_normal_ctrl': 1}), rest, aa=wide), 1e-3, vowel)

    def test_the_controls_show_the_shape_keys(self):
        model = patch(self.model()); controls, _, posed, palette, _ = fitted(model); rest = posed(); body = [m.positions@skeleton.RIG for m in model.meshes]
        np.testing.assert_allclose(rest[-1]-rest[-1].mean(0), body[-1]-body[-1].mean(0), atol=1e-6)
        happy = {f'{part}_happy_{{}}_{side}_ctrl': 1 for part in ('brow', 'eye') for side in SIDES}; happy['mouth_happy_{}_ctrl'] = 1; smile = lambda size: {k.format(size): w for k, w in happy.items()}
        for weights, shown in ((dict(mouth_a_normal_ctrl=1), dict(aa=1)), ({c: 1 for c in LIDS}, dict(blink=1)), ({c: .5 for c in LIDS}, dict(blink=.5)), (smile('l'), dict(happy=1)), (smile('m'), dict(happy=.7)),
                               (dict(smile('l'), mouth_a_normal_ctrl=1), dict(happy=1, aa=1))):
            self.assertLess(self.off(model, posed(**weights), rest, **shown), 1e-3, shown)
        # The speech's own controls leave the lids alone, and one lid the other.
        np.testing.assert_allclose(posed(mouth_happy_l_ctrl=1)[-1][model.meshes[-1].positions[:, 1] > 1.29], rest[-1][model.meshes[-1].positions[:, 1] > 1.29], atol=1e-4)
        left = np.linalg.norm(posed(**{LIDS[0]: 1})[-1]-rest[-1], axis=1); self.assertLess(left[model.meshes[-1].positions[:, 0] < -.01].max(), 1e-4); self.assertGreater(left.max(), .014)
        # The player's calm face is the base's relaxed one at full weight.
        np.testing.assert_array_equal(posed(**{c: 1 for c in CONTROLS if '_relax_' in c})[-1], rest[-1])
        self.assertTrue(all(controls.values())); self.assertEqual({c['name'] for c in palette['face_blink_controls']}, set(LIDS)); self.assertEqual(palette['face_blink_controls'][0]['bones'], controls[LIDS[1]])

    def test_both_eyes_follow_the_gaze(self):
        by_keys = patch(self.model()); by_bones = patch(self.model()); mesh = by_bones.meshes[0]; by_bones.expressions.pop('lookLeft'); by_bones.look = Look(True, *[(90., 30.)]*4)
        for slot, at in (('leftEye', slice(8, 16)), ('rightEye', slice(16, 24))):mesh.joints[at] = by_bones.humanoid[slot]
        # The eye bone itself holds no skin: the irises hang on a bone below it.
        by_child = copy.deepcopy(by_bones); mesh = by_child.meshes[0]
        for slot, at in (('leftEye', slice(8, 16)), ('rightEye', slice(16, 24))):
            eye = by_child.humanoid[slot]; mesh.joints[at] = len(by_child.bones); by_child.bones.append(Bone(slot+'Iris', eye, by_child.bones[eye].head))
        for model in (by_keys, check(by_bones), check(by_child)):
            _, _, posed, _, _ = fitted(model); rest = posed()[0]; ways = dict(l=(0, -1)) if model is by_keys else dict(l=(0, -1), r=(0, 1), u=(1, 1), d=(1, -1))
            for way, (axis, sign) in ways.items():
                move = posed(**{f'eye_offset_{way}_{side}_ctrl': .5 for side in SIDES})[0]-rest; np.testing.assert_allclose(move[:8], 0, atol=1e-9)
                for eye in (move[8:16], move[16:]):self.assertGreater(eye[:, axis].mean()*sign, 5e-4, way)
        self.assertEqual((by_keys.left_out, by_bones.left_out, by_child.left_out), ([], [], []))

    def test_an_iris_that_the_head_holds_in_part_moves_as_far_as_its_shape_key(self):
        model = patch(self.model()); whole = patch(self.model()); mesh = model.meshes[0]; mesh.joints[8:16, 1] = model.humanoid['spine']; mesh.weights[8:16, :2] = .5
        moves = []
        for one in (whole, model):posed = fitted(check(one))[2]; moves.append((posed(eye_offset_l_L_ctrl=.5)[0]-posed()[0])[8:16])
        np.testing.assert_allclose(moves[1], moves[0], atol=1e-5)

    def test_eyes_straight_above_the_head_move_no_further_than_others(self):
        moves = []
        for back in (0, .0005):
            model = self.irises(); mesh = model.meshes[0]; head = model.bones[model.humanoid['head']].head; depth = np.mean([mesh.positions[at].mean(0)[2] for at in (slice(8, 16), slice(16, 24))])
            mesh.positions[8:24, 2] += head[2]+back-depth
            for bone in model.bones:
                if bone.name.endswith('Back'):bone.head = bone.head+(0, 0, head[2]+back-depth)
            posed = fitted(check(model))[2]; moves.append((posed(eye_offset_l_L_ctrl=.5)[0]-posed()[0])[8:16])
        np.testing.assert_allclose(moves[0], moves[1], atol=5e-4)

    def test_an_expression_of_the_irises_alone_is_no_approximation(self):
        model = patch(self.model()); mesh = model.meshes[0]; at = np.arange(8, 24); mesh.morphs['wide'] = at, np.tile((0., .004, 0), (16, 1)); model.expressions['surprised'] = Expression([(0, 'wide', 1.)])
        fitted(check(model)); self.assertEqual(model.left_out, [])

    def irises(self, *links):
        """The patch model whose irises hang on bones of their own at their middles, below the eye bones; links: what ties such a bone to its eye."""
        model = patch(self.model()); mesh = model.meshes[0]; model.expressions.pop('lookLeft'); model.look = Look(True, *[(90., 30.)]*4)
        for slot, at in (('leftEye', slice(8, 16)), ('rightEye', slice(16, 24))):
            eye, own = model.humanoid[slot], len(model.bones); mesh.joints[at] = own; model.bones.append(Bone(slot+'Back', eye, mesh.positions[at].mean(0)))
            for link in links:link(model, eye, own)
        return check(model)

    def test_a_bone_that_takes_back_a_share_of_its_eyes_turn_keeps_the_iris_facing_ahead(self):
        """MikuMikuDance files hang the irises on such bones: they go where the eye takes them and turn by the rest."""
        moves = []
        for links in ((), (lambda model, eye, own: model.constraints.append(Constraint(own, eye, -.7)),)):
            model = self.irises(*links); _, _, posed, _, _ = fitted(model); self.assertEqual(model.left_out, []); moves.append(posed(eye_offset_l_L_ctrl=.5)[0][8:16]-posed()[0][8:16])
        whole, less = moves; self.assertLess(whole[:, 0].mean(), -5e-4); np.testing.assert_allclose(less.mean(0), whole.mean(0), atol=2e-5); np.testing.assert_allclose(np.ptp(less, 0), .3*np.ptp(whole, 0), rtol=.1, atol=1e-6)

    def test_the_gaze_turns_all_that_takes_a_share_of_the_eyes_turn(self):
        def turned(*links):model = self.irises(*links); self.assertGreater(model.meshes[0].gaze[8:16].min(), 0); shown = face.Face(model, skeleton.Fit(*fixture.base_rig(), model), np.eye(3)); return shown.looks(0, shown.eyes[0])['lookLeft'][1][1]
        # The bone of the iris hangs beside the eye's, from the head.
        def beside(model, eye, own):model.bones[own].parent = model.bones[eye].parent; model.constraints.append(Constraint(own, eye, 1.))
        whole = turned(); self.assertAlmostEqual(turned(beside)/whole, 1, places=5)
        # The eye's bone holds some of the iris, and one that takes back 70 percent the rest.
        def mixed(share):
            def link(model, eye, own):mesh = model.meshes[0]; at = mesh.joints[:, 0] == own; mesh.joints[at], mesh.weights[at] = [eye, own, 0, 0], [share, 1-share, 0, 0]; model.constraints.append(Constraint(own, eye, -.7))
            return link
        for share in (.49, .51):self.assertAlmostEqual(turned(mixed(share))/whole, .3+.7*share, delta=.02)

    def test_what_the_face_does_not_hold_keeps_its_weights(self):
        """The mesh of her face may be her whole body, whose forearms take their share of the hand's twist."""
        model = patch(self.model()); mesh = model.meshes[-1]; mesh.joints[0], mesh.weights[0] = [model.humanoid['leftLowerArm'], 0, 0, 0], [1, 0, 0, 0]; plain = skeleton.Fit.bound
        def shared(fit, m):nodes, weights = (np.array(a) for a in plain(fit, m)); weights[0], nodes[0, :2] = 0, (3, 4); weights[0, :2] = .75, .25; return nodes, weights
        with mock.patch.object(skeleton.Fit, 'bound', shared):nodes, weights = fitted(model)[4][len(model.meshes)-1]
        self.assertEqual({n: w for n, w in zip(nodes[0].tolist(), weights[0].tolist()) if w}, {3: .75, 4: .25})

    def test_an_iris_that_swings_has_no_gaze(self):
        def swings(model, eye, own):model.bones.append(Bone('tip', own, model.bones[own].head-(0, .01, 0))); model.springs.append(Spring('iris', [own, own+1], np.ones(2), np.zeros((2, 3)), np.zeros(2), np.zeros(2), []))
        model = self.irises(swings); fitted(model); self.assertEqual(model.left_out, ['gaze'])

    def test_a_mood_that_closes_the_eyes_does_not_blink(self):
        pose = lambda name, *controls: dict(name=name, weights=[dict(control=c, weight=1.) for c in controls]); eyes = [f'eye_happy_m_{side}_ctrl' for side in SIDES]
        poses = [pose('calm', 'eye_relax_a_L_ctrl'), pose('happy', *eyes), pose('asleep', *LIDS), pose('data_facialmorph_emotion_sleepy', 'brow_relax_a_L_ctrl')]; model = patch(self.model())
        self.assertEqual(fitted(model, dict(poses=poses))[1], dict(calm='blink', happy='blink', asleep=None, data_facialmorph_emotion_sleepy=None))
        poses.append(pose('laughing', *(c.replace('_m_', '_l_') for c in eyes))); model.expressions['happy'].blocks_blink = True; blinks = fitted(model, dict(poses=poses))[1]
        self.assertEqual((blinks['happy'], blinks['laughing']), ('blink', None))

    def test_a_smile_that_closes_the_eyes_shows_whole_or_leaves_them_open(self):
        model = patch(self.model()); mesh = model.meshes[-1]; at, moves = mesh.morphs['happy']; mesh.morphs['happy'] = at, moves+mesh.morphs['blink'][1]; _, _, posed, _, _ = fitted(model); rest = posed()[-1]; lids = np.linalg.norm(mesh.morphs['blink'][1], axis=1) > .01
        def closes(size):return np.linalg.norm((posed(**{f'eye_happy_{size}_{side}_ctrl': 1 for side in SIDES})[-1]-rest)[lids], axis=1).min()
        self.assertLess(closes('m'), 1e-4); self.assertGreater(closes('l'), .01); self.assertGreater(np.linalg.norm(posed(mouth_happy_m_ctrl=1)[-1]-rest, axis=1).max(), .004)

    def test_groups_that_fall_together_again_end_the_search(self):
        r = np.random.default_rng(138); n, e = int(r.integers(4, 30)), int(r.integers(1, 4)); p = r.normal(size=(n, 3))*.02; r.normal(size=(e, n, 3)); d = -p[None]*r.uniform(.5, 2.5, (e, 1, 1))
        pool = face.Pool(p, d, np.ones(n), np.full(n, 3), ()); self.assertLessEqual(len(pool.clusters(int(r.integers(2, 40)))[0]), n)


if __name__ == '__main__':
    unittest.main()
