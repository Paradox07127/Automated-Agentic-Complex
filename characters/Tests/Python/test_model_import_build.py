"""What the package of a model says of its body, its face and its files."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build.model_import import build, skeleton
from agentic_complex_build.model_import.model import Bone
from character_library import PackagePath


def rig():
    """box.base_rig() with toes, each at the front of its foot."""
    nodes, slots = box.base_rig()
    for side in skeleton.SIDES:
        slots[side+'Toes'] = len(nodes); nodes.append(dict(nodes[-1], index=len(nodes), parent=slots[side+'Foot'], path='c/Root/Bip001_'+side+'Toes', source_id=str(len(nodes)), position=[0., -.08, .1]))
    return nodes, slots


class ModelImportBuild(unittest.TestCase):
    def fitted(self, edit=lambda model, feet: None):
        """(the box model, whose vertices on its feet edit() changes, its Fit, its soles)."""
        model = box.ModelImport().model(); mesh = model.meshes[1]
        edit(model, {s: mesh.joints[:, 0] == model.humanoid[s+'Foot'] for s in skeleton.SIDES}); fit = skeleton.Fit(*rig(), model); return model, fit, build.soles(model, fit, fit.carriers())

    def test_shoes_on_bones_of_their_own_are_her_soles(self):
        def shoes(model, feet):
            for side, on in feet.items():
                foot = model.humanoid[side+'Foot']; model.meshes[1].joints[on, 0] = len(model.bones); model.bones.append(Bone(side+' shoe', foot, model.bones[foot].head))
        def blended(model, feet):
            for side, on in feet.items():model.meshes[1].joints[on, 1] = model.humanoid[side+'LowerLeg']; model.meshes[1].weights[on] = .7, .3, 0, 0
        def front_blended(model, feet):
            mesh = model.meshes[1]
            for side, on in feet.items():ahead = on & (mesh.positions[:, 2] > mesh.positions[on, 2].mean()); mesh.joints[ahead, 1] = model.humanoid[side+'LowerLeg']; mesh.weights[ahead] = .85, .15, 0, 0
        _, fit, plain = self.fitted(); self.assertEqual([i for i, _ in plain], [fit.slots[s+'Foot'] for s in skeleton.SIDES for _ in range(2)])
        for edit in (shoes, blended, front_blended):
            _, _, soles = self.fitted(edit); self.assertEqual([i for i, _ in soles], [i for i, _ in plain]); np.testing.assert_allclose([p for _, p in soles], [p for _, p in plain], atol=1e-6)
        def none(model, feet):
            for on in feet.values():model.meshes[1].joints[on, 0] = model.humanoid['hips']
        def flat(model, feet):
            for on in feet.values():model.meshes[1].positions[on, 2] = 0
        for edit in (none, flat):
            with self.assertRaisesRegex(ValueError, '^unsupported_model:no_foot:left$'):self.fitted(edit)

    def test_the_profile_holds_each_sole_on_the_bone_that_carries_it(self):
        model, fit, contacts = self.fitted(); legs = {s: dict(heel_skin='the base\'s', toe_skin='the base\'s') for s in 'LR'}; out = build.profile(dict(character='c', frame={}, bones=[], legs=legs), 'her', fit, contacts)['legs']
        found = [out[s][k] for s in 'LR' for k in ('heel_skin', 'toe_skin')]; self.assertEqual(found, [[dict(source_transform_id=fit.rest[i]['source_id'], position=p, weight=1.)] for i, p in contacts])

    def test_the_room_a_window_seat_needs_is_as_large_as_she_is(self):
        use = dict(surface='window_top', headroom=.9, min_segment=1.1); self.assertEqual(build.scaled(use, build.LENGTHS['affordance-uses.json'], .5), dict(use, headroom=.45, min_segment=.55))

    def retold(self, files):
        """(the base's documents `files`, entry -> document, as build.retold() leaves them for the box model: entry -> what it wrote, the
        presentation's interaction rows, the Fit)."""
        model, fit, contacts = self.fitted(); written = {}; files = dict(files, **{'lighting.json': dict(sphere_source=dict(file='spheres.json')), 'spheres.json': dict(spheres=[])})
        pack = {s: dict(data=[dict(file=n) for n in files if n.startswith(s+'/')]) for s in ('animation', 'interaction')}
        with tempfile.TemporaryDirectory() as folder:
            for name, doc in files.items():path = Path(folder)/name; path.parent.mkdir(exist_ok=True); path.write_text(json.dumps(doc), encoding='utf-8')
            build.retold(SimpleNamespace(root=Path(folder), pack=pack, write=written.__setitem__, entry=dict(lighting=dict(file='lighting.json'))), 'her', model, fit, contacts, [])
        return written, [r['file'] for r in pack['interaction']['data']], fit

    def test_a_one_shot_step_keeps_its_route_as_long_as_its_travel(self):
        step = dict(id='step', one_shot=True, travel=[0., .5, .8], minimum_route_m=.8)
        for least, expected in ((.1, lambda scale: .1*scale), (.03, lambda scale: .02)):
            written, _, fit = self.retold({'interaction/directional-locomotion.json': dict(minimum_move_m=least, profiles=[step])}); doc = written['interaction/directional-locomotion.json']; scale = float(fit.scale)
            (profile,) = doc['profiles']; self.assertNotAlmostEqual(scale, 1); self.assertAlmostEqual(profile['travel'][-1], .8*scale)
            self.assertLess(abs(profile['minimum_route_m']-profile['travel'][-1]), 1e-3); self.assertAlmostEqual(doc['minimum_move_m'], expected(scale))

    def test_every_document_she_keeps_names_her(self):
        written, rows, _ = self.retold({'animation/motion-graph.json': dict(character='base', poses=[]), 'interaction/emotion-profiles.json': dict(character='base'), 'interaction/actions.json': dict(actions=[]),
                                        'interaction/cloth-layers.json': dict(character='base', data=dict(file='interaction/cloth-layers.bin')), 'interaction/source-animator-parameters.json': dict(character='base')})
        self.assertEqual(written, {'animation/motion-graph.json': dict(character='her', poses=[]), 'interaction/emotion-profiles.json': dict(character='her'), 'spheres.json': dict(spheres=[])})
        # The base's cloth layers are read with the animator parameters only.
        self.assertEqual(rows, ['interaction/emotion-profiles.json', 'interaction/actions.json'])

    def test_a_tangent_without_texture_directions_is_a_unit_square_to_its_normal(self):
        for normal in ((.3, .9, .1), (1., 0, 0)):
            normal = np.tile(normal, (3, 1))/np.linalg.norm(normal); out = build.tangents(np.eye(3), normal, np.zeros((3, 2)), np.array([[0, 1, 2]]))
            np.testing.assert_allclose(np.linalg.norm(out[:, :3], axis=1), 1, atol=1e-6); np.testing.assert_allclose((out[:, :3]*normal).sum(1), 0, atol=1e-6)

    def test_only_the_expressions_her_face_shows_are_offered(self):
        def control(name, x):return dict(name=name, bones=[dict(position=dict(x=x, y=0, z=0), rotation=dict(x=0, y=0, z=0), scale=dict(x=0, y=0, z=0))])
        # Pose -> (its controls' weights, the base's flag, hers).
        poses = dict(happym=(dict(mouth_happy_m_ctrl=1), True, True), sprinta=(dict(mouth_happy_m_ctrl=1, mouth_sprint_a_ctrl=1), False, True), sadm=(dict(mouth_sad_m_ctrl=1), True, False),
                     smile01=(dict(mouth_normal_ctrl=1, mouth_happy_m_ctrl=1e-4), True, False), idlea=(dict(mouth_normal_ctrl=1), True, True), idleb=(dict(mouth_normal_ctrl=1), False, False))
        named = {'data_facialmorph_emotion_'+n: v for n, v in poses.items()} | dict(data_facialmorph_pose_normal=(dict(mouth_normal_ctrl=1), True, False))
        files = {build.face.CONTROLS: dict(controls=[control('mouth_happy_m_ctrl', .002), *(control(n, 0) for n in ('mouth_sprint_a_ctrl', 'mouth_sad_m_ctrl', 'mouth_normal_ctrl'))],
                                          poses=[dict(name=n, weights=[dict(control=c, weight=w) for c, w in v[0].items()]) for n, v in named.items()]),
                 build.EXPRESSIONS: dict(schema='s', poses=[dict(name=n, adaptable=v[1]) for n, v in named.items()])}
        with tempfile.TemporaryDirectory() as folder:
            for name, doc in files.items():path = Path(folder)/name; path.parent.mkdir(exist_ok=True); path.write_text(json.dumps(doc), encoding='utf-8')
            build.offered(SimpleNamespace(root=Path(folder), write=files.__setitem__))
        self.assertEqual(files[build.EXPRESSIONS], dict(schema='s', poses=[dict(name=n, adaptable=v[2]) for n, v in named.items()]))

    def test_a_bases_reference_never_writes_outside_the_copy(self):
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model()); raw = box.ModelImport().clip([(slots['hips'], 'position', 1, [1., 1.1])])
        with tempfile.TemporaryDirectory() as folder:
            stage, outside = Path(folder)/'stage', Path(folder)/'outside'; outside.mkdir(); keys = (outside/'clip.oracle').as_posix(); work = build.Copy.__new__(build.Copy)
            # The package reads an absolute name as the entry below its root.
            stage.mkdir(); held = SimpleNamespace(path=stage, entries={keys.lstrip('/')}, read=lambda name: raw)
            work.root, work.stage, work.rig, work.entry = PackagePath(held, stage), stage, dict(nodes=nodes), dict(actor_archive=dict(file='archive.json'))
            (stage/'archive.json').write_text(json.dumps(dict(rig=dict(file='rig.json'), clips=[dict(name='a', file='a.json', curve_count=1)])), encoding='utf-8'); (stage/'a.json').write_text(json.dumps(dict(keys=dict(file=keys))), encoding='utf-8')
            soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):build.move_clips(work, fit, soles, soles)
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):work.write((outside/'doc.json').as_posix(), {})
            self.assertEqual(list(outside.iterdir()), [])

    def test_clips_that_share_keys_wrap_them_alike(self):
        """Two clips on one keys file, written once: wraps that both hold the end keys pass, a loop beside them is refused."""
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model()); raw = box.ModelImport().clip([(slots['hips'], 'position', 1, [1., 1.1])])
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
        for wraps, refused in ((([1, 1], None), False), (([2, 2], [1, 1]), True)):
            with tempfile.TemporaryDirectory() as folder:
                root = Path(folder); (root/'a.keys').write_bytes(raw); written = {}
                (root/'archive.json').write_text(json.dumps(dict(rig=dict(file='rig.json'), clips=[dict(name=n, file=n+'.json', curve_count=1) for n in 'ab'])), encoding='utf-8')
                for n, wrap in zip('ab', wraps):(root/(n+'.json')).write_text(json.dumps(dict(keys=dict(file='a.keys'), **({'curve_wrap': wrap} if wrap else {}))), encoding='utf-8')
                work = SimpleNamespace(root=root, place=lambda name, root=root: root/'out'/name, write=written.__setitem__, rig=dict(nodes=nodes), entry=dict(actor_archive=dict(file='archive.json')))
                (root/'out').mkdir()
                if refused:
                    with self.assertRaisesRegex(ValueError, '^unsupported_base:curve_wrap:b$'):build.move_clips(work, fit, soles, soles)
                else:self.assertEqual(sorted(build.move_clips(work, fit, soles, soles)), ['a', 'b'])

    def test_what_a_model_or_a_persona_says_names_no_entry(self):
        files = {'character.json': dict(origin=dict(license=dict(extension=dict(file='LICENSE.txt'))), components=dict(persona=dict(card=dict(file='persona/card.json')), render=dict(native_bundle=dict(file='bundle.json')))),
                 'persona/card.json': dict(knowledge=dict(file='diary.txt')), 'bundle.json': dict(source=dict(file='source.bin'), files=[dict(file='dropped.json')])}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder)/'persona').mkdir()
            for name, doc in files.items():(Path(folder)/name).write_text(json.dumps(doc), encoding='utf-8')
            self.assertEqual(build.reached(Path(folder)), {*files, 'source.bin'})


if __name__ == '__main__':
    unittest.main()
