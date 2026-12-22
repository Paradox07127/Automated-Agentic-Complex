"""The model's expressions on a base's face bones: a patch of skin with shape keys, posed from the written documents as the renderer poses it."""
import json
from pathlib import Path
import sys
import tempfile
import tracemalloc
from types import SimpleNamespace
import unittest
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_model_import as fixture
from agentic_complex_build.model_import import face, skeleton
from agentic_complex_build.model_import.model import Expression, Look, Mesh, check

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


def fitted(model, base=None, lids=LIDS, irises=True):
    """irises: the base's eyes have nodes of their own. (the controls' bones by name, the emotion profiles, a function: weights of controls -> each vertex's place in rig axes and in rest)."""
    nodes, slots = fixture.base_rig(); curve = dict(m_Curve=[dict(time=0, value=0)])
    def node(name, parent):
        i = len(nodes); nodes.append(dict(index=i, parent=parent, path=nodes[parent]['path']+'/'+name, source_id='f%d' % i, position=[.01*(i % 5), .1, .1], rotation=[0., .6, 0, .8], scale=[1., 1, 1])); return i
    faces = [slots['leftEye'], slots['rightEye']]
    for slot in ('leftEye', 'rightEye') if irises else ():
        iris = node(slot+'Iris', slots[slot]); faces += [iris, node(slot+'Pupil', iris), node(slot+'Shine', iris)]
    faces += [node('skin%d' % k, slots['head']) for k in range(40)]; still = {k: 0. for k in 'xyz'}; base = base or {}
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder); (root/'animation').mkdir(); write = lambda name, doc: (root/name).write_text(json.dumps(doc), encoding='utf-8')
        write(face.CONTROLS, dict(controls=[dict(name=c, bones=[], blend_shapes=[]) for c in CONTROLS], poses=base.get('poses', []), lipsync_groups=[]))
        write(face.PROFILES, dict(emotions=[dict(name=p['name'], blink_anim=None) for p in base.get('poses', [])], animations=[dict(name='blink', role='blink', animation=dict(file='animation/blink.json'))]))
        write('animation/blink.json', dict(curves=[dict(control=c) for c in lids]))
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


def documented(controls, palette, emotions, clips):
    """face.document() with no fitted bones on a base of these controls, emotions (name -> its blink) and blink clips (name -> their lids): (the
    palette, the emotions' blinks, the clips' lids)."""
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder); (root/'animation').mkdir(); write = lambda name, doc: (root/name).write_text(json.dumps(doc), encoding='utf-8'); read = lambda name: json.loads((root/name).read_text(encoding='utf-8'))
        write(face.CONTROLS, dict(controls=[dict(name=c, bones=[], blend_shapes=[]) for c in controls], poses=[], lipsync_groups=[]))
        write(face.PROFILES, dict(emotions=[dict(name=n, blink_anim=a) for n, a in emotions.items()], animations=[dict(name=n, role='blink', animation=dict(file=f'animation/{n}.json')) for n in clips]))
        for n, lids in clips.items():write(f'animation/{n}.json', dict(curves=[dict(control=c) for c in lids]))
        face.document(SimpleNamespace(root=root, palette=palette, write=write), [], [(None, {}), (None, {})], 'f0', {})
        return palette, {e['name']: e['blink_anim'] for e in read(face.PROFILES)['emotions']}, {n: [c['control'] for c in read(f'animation/{n}.json')['curves']] for n in clips}


class Faces(unittest.TestCase):
    def model(self):return fixture.ModelImport().model()

    def off(self, model, got, rest, **shown):
        """How far the patch is from the shape keys, in metres."""
        mesh = model.meshes[-1]; want = rest[-1].copy()
        for name, weight in shown.items():at, moves = mesh.morphs[name]; want[at] += moves@skeleton.RIG*weight
        return np.linalg.norm(got[-1]-want, axis=1).max()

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
        for model in (by_keys, check(by_bones)):
            _, _, posed, _, _ = fitted(model); rest = posed()[0]; ways = dict(l=(0, -1), r=(0, 1), u=(1, 1), d=(1, -1)) if model is by_bones else dict(l=(0, -1))
            for way, (axis, sign) in ways.items():
                move = posed(**{f'eye_offset_{way}_{side}_ctrl': .5 for side in SIDES})[0]-rest; np.testing.assert_allclose(move[:8], 0, atol=1e-9)
                for eye in (move[8:16], move[16:]):self.assertGreater(eye[:, axis].mean()*sign, 5e-4, way)
        self.assertEqual((by_keys.left_out, by_bones.left_out), ([], []))

    def test_a_face_without_shape_keys_stands_still(self):
        model = self.model(); model.expressions.clear(); check(model); controls, _, posed, _, bound = fitted(model)
        self.assertEqual((model.left_out, bound), (['expressions', 'gaze'], {})); self.assertTrue(all(controls.values()))
        self.assertTrue(all(v == 0 for bones in controls.values() for b in bones for k in ('position', 'rotation', 'scale') for v in b[k].values()))

    def test_a_mood_that_closes_the_eyes_does_not_blink(self):
        pose = lambda name, *controls: dict(name=name, weights=[dict(control=c, weight=1.) for c in controls]); eyes = [f'eye_happy_m_{side}_ctrl' for side in SIDES]
        poses = [pose('calm', 'eye_relax_a_L_ctrl'), pose('happy', *eyes), pose('asleep', *LIDS), pose('data_facialmorph_emotion_sleepy', 'brow_relax_a_L_ctrl')]; model = patch(self.model())
        self.assertEqual(fitted(model, dict(poses=poses))[1], dict(calm='blink', happy='blink', asleep=None, data_facialmorph_emotion_sleepy=None))
        model.expressions['happy'].blocks_blink = True; self.assertIsNone(fitted(model, dict(poses=poses))[1]['happy'])

    def test_a_base_with_one_eye_covered_blinks_with_both(self):
        poses = [dict(name='calm', weights=[])]; self.assertEqual(fitted(patch(self.model()), dict(poses=poses), LIDS[1:])[1], dict(calm='blink'))

    def test_the_gaze_is_one_way_and_the_sum_of_its_moves(self):
        model = self.model(); mesh = model.meshes[0]; at, moves = mesh.morphs['0']; mesh.morphs['back'] = at, -moves; binds = model.expressions['lookLeft'].binds; binds.append((0, 'back', 1.)); self.assertEqual(check(model).meshes[0].gaze.max(), 0)
        # Lids that hang from the eye bones do not turn the eyes of a file that looks by its expressions.
        binds.pop(); mesh.joints[:8] = model.humanoid['leftEye']; model.look = Look(False, *[(90., 1.)]*4); gaze = check(model).meshes[0].gaze; np.testing.assert_allclose(gaze, [0]*8+[.004]*16, atol=1e-6)
        model.look.bones = True; gaze = check(model).meshes[0].gaze; self.assertTrue((gaze[:8] > 0).all() and not gaze[8:].any())

    def test_groups_that_fall_together_again_end_the_search(self):
        r = np.random.default_rng(138); n, e = int(r.integers(4, 30)), int(r.integers(1, 4)); p = r.normal(size=(n, 3))*.02; r.normal(size=(e, n, 3)); d = -p[None]*r.uniform(.5, 2.5, (e, 1, 1))
        pool = face.Pool(p, d, np.ones(n), np.full(n, 3), ()); bones = pool.bones; calls = []
        def counted(*a):calls.append(1); self.assertLess(len(calls), 500); return bones(*a)
        pool.bones = counted; self.assertLessEqual(len(pool.clusters(int(r.integers(2, 40)))[0]), n)

    def test_a_vertex_keeps_what_the_body_holds_of_it(self):
        model = patch(self.model()); mesh = model.meshes[-1]; low = mesh.positions[:, 1] < 1.22; mesh.joints[low, 1] = model.humanoid['spine']; mesh.weights[low, :2] = .5
        *_, bound = fitted(model); nodes, slots = fixture.base_rig(); on, weights = bound[len(model.meshes)-1]
        np.testing.assert_allclose((weights*(on == slots['spine'])).sum(1), np.where(low, .5, 0), atol=1e-9); np.testing.assert_allclose(weights.sum(1), 1)
        # Three vertices that one face bone moves.
        model = self.model(); mesh = model.meshes[1]; mesh.joints[:3] = model.humanoid['head'], model.humanoid['spine'], 0, 0; mesh.weights[:3] = .5, .5, 0, 0; mesh.morphs['aa'] = np.arange(3), np.tile((0, -.01, 0), (3, 1)); model.expressions['aa'] = Expression([(1, 'aa', 1.)])
        on, weights = fitted(check(model))[-1][1]; np.testing.assert_allclose((weights*(on == slots['spine'])).sum(1)[:3], .5, atol=1e-9)

    def test_a_detailed_face_is_fitted_a_batch_of_vertices_at_a_time(self):
        r = np.random.default_rng(5)
        def pool(n):
            p = r.normal(size=(n, 3))*.03; d = np.stack([np.outer(np.exp(-(p[:, 0]-c)**2/2e-4), r.normal(size=3)*.01) for c in (-.02, .02)]); return face.Pool(p, d, r.uniform(.5, 1, n), r.integers(1, 4, n), [0])
        small, fits = pool(300), []
        for size in (1 << 30, 2000):
            with mock.patch.object(face, 'BATCH', size):centres, moves, weights = small.fit(6); fits.append((centres, *moves, weights))
        # The matrix products of a batch may round the last bit otherwise.
        for a, b in zip(*fits):np.testing.assert_allclose(a, b, rtol=1e-9, atol=1e-15)
        # Half of what the moves of every vertex on every bone, whole and half shown, take at once.
        big = pool(2000); whole = 2*2*20*2000*3*8
        with mock.patch.object(face, 'MANY', 400), mock.patch.object(face, 'BATCH', 1 << 14):tracemalloc.start(); big.fit(20); peak = tracemalloc.get_traced_memory()[1]; tracemalloc.stop()
        self.assertLess(peak, whole/2)

    def test_eyes_that_hang_from_the_spine_follow_the_gaze(self):
        model = patch(self.model()); mesh = model.meshes[0]; model.expressions.pop('lookLeft'); model.look = Look(True, *[(90., 30.)]*4)
        for slot, at in (('leftEye', slice(8, 16)), ('rightEye', slice(16, 24))):mesh.joints[at] = model.humanoid[slot]; model.bones[model.humanoid[slot]].parent = model.humanoid['spine']
        _, _, posed, _, _ = fitted(check(model)); move = posed(**{f'eye_offset_l_{side}_ctrl': .5 for side in SIDES})[0]-posed()[0]
        for eye in (move[8:16], move[16:]):self.assertLess(eye[:, 0].mean(), -5e-4)
        self.assertEqual(model.left_out, [])

    def test_a_vertex_on_both_eyes_follows_both(self):
        model = patch(self.model()); mesh = model.meshes[0]; model.expressions.pop('lookLeft'); model.look = Look(True, *[(90., 30.)]*4)
        for slot, at in (('leftEye', slice(8, 16)), ('rightEye', slice(16, 24))):mesh.joints[at] = model.humanoid[slot]
        mesh.joints[8, 1] = model.humanoid['rightEye']; mesh.weights[8, :2] = .6, .4; on, weights = fitted(check(model))[-1][0]; first = len(fixture.base_rig()[0])
        # Each eye's pupil and shine, which hang from its own node.
        for k, share in enumerate((.6, .4)):self.assertAlmostEqual((weights[8]*np.isin(on[8], [first+3*k+1, first+3*k+2])).sum(), share)

    def test_eyes_straight_above_the_head_stand_before_it(self):
        model = self.model(); model.expressions.clear(); head = model.bones[model.humanoid['head']].head
        for slot in face.EYES:model.bones[model.humanoid[slot]].head = head+(0, .06, 0)
        palette = fitted(check(model))[3]; slots = fixture.base_rig()[1]; at = {b['source_transform_id']: b['position'] for b in palette['face_base']}
        self.assertGreater(np.linalg.norm(np.mean([[at[str(slots[s])][c] for c in 'xz'] for s in face.EYES], 0)), 1e-3)

    def test_no_way_of_gazing_moves_nothing(self):
        model = self.model(); mesh = model.meshes[0]; model.expressions.pop('lookLeft'); model.look = Look(False, *[(90., 1.)]*4)
        mesh.joints[8:16, 1] = model.humanoid['leftEye']; mesh.weights[8:16, :2] = .8, .2; self.assertFalse(check(model).meshes[0].gaze.any())

    def test_an_optional_slot_on_a_bone_another_names_is_left_out(self):
        model = self.model(); model.humanoid['leftEye'] = model.humanoid['head']; check(model)
        self.assertNotIn('leftEye', model.humanoid); self.assertIn('rightEye', model.humanoid); self.assertFalse(model.meshes[0].gaze[:8].any())

    def test_a_base_without_nodes_for_the_eyes_or_blinks_goes_without(self):
        model = patch(self.model()); controls, _, posed, _, _ = fitted(model, irises=False); self.assertIn('gaze', model.left_out)
        self.assertLess(self.off(model, posed(mouth_a_normal_ctrl=1), posed(), aa=1), 1e-3)
        # The renderer gazes from the head to the eye bones, which no expression takes and which stand where the eyes are.
        eyes = {str(fixture.base_rig()[1][s]) for s in face.EYES}; moving = lambda b: any(v for k in ('position', 'rotation', 'scale') for v in b[k].values())
        self.assertFalse(eyes & {b['source_transform_id'] for bones in controls.values() for b in bones if moving(b)})
        stood = lambda palette: {b['source_transform_id']: b['position'] for b in palette['face_base'] if b['source_transform_id'] in eyes}
        self.assertEqual(stood(fitted(patch(self.model()), irises=False)[3]), stood(fitted(patch(self.model()))[3]))
        palette, blinks, _ = documented(CONTROLS, dict(blink=dict(curves=[]), face_blink_controls=[]), dict(calm=None), {}); self.assertEqual((palette['face_blink_controls'], blinks), ([], dict(calm=None)))

    def test_each_lid_is_one_control_and_one_curve(self):
        palette, _, clips = documented(CONTROLS, dict(blink=dict(curves=[dict(control=LIDS[1])]), face_blink_controls=[dict(name=c) for c in LIDS]), {}, dict(blink=LIDS[1:]))
        self.assertEqual(sorted(c['name'] for c in palette['face_blink_controls']), LIDS); self.assertEqual(sorted(c['control'] for c in palette['blink']['curves']), LIDS); self.assertEqual(sorted(clips['blink']), LIDS)
        # A lid the base's controls lack gets no curve in its clip.
        _, _, clips = documented([c for c in CONTROLS if c != LIDS[0]], dict(blink=dict(curves=[dict(control=LIDS[1])]), face_blink_controls=[dict(name=LIDS[1])]), {}, dict(blink=LIDS[1:])); self.assertEqual(clips['blink'], LIDS[1:])

    def test_a_mood_keeps_its_own_blink(self):
        _, blinks, _ = documented(CONTROLS, dict(blink=dict(curves=[dict(control=c) for c in LIDS]), face_blink_controls=[dict(name=c) for c in LIDS]), dict(calm='soft', happy=None), dict(blink=LIDS, soft=LIDS))
        self.assertEqual(blinks, dict(calm='soft', happy='blink'))

    def test_an_expression_the_face_bones_cannot_show_is_reported(self):
        model = self.model(); model.meshes[1].morphs['aa'] = np.arange(8), np.tile((0, -.01, 0), (8, 1)); model.expressions['aa'] = Expression([(1, 'aa', 1.)]); fitted(check(model))
        self.assertIn('approximate_expression:aa', model.left_out)


if __name__ == '__main__':
    unittest.main()
