"""Where the package of a model is written."""
import dataclasses
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build import import_vmd, keys_v2
from agentic_complex_build.model_import import build, kit, plain_look, skeleton, switches
from agentic_complex_build.model_import.model import Bone, Switch
from character_library import PackagePath


def rig():
    """box.base_rig() with toes, each at the front of its foot."""
    nodes, slots = box.base_rig()
    for side in skeleton.SIDES:
        slots[side+'Toes'] = len(nodes); nodes.append(dict(nodes[-1], index=len(nodes), parent=slots[side+'Foot'], path='c/Root/Bip001_'+side+'Toes', source_id=str(len(nodes)), position=[0., -.08, .1]))
    return nodes, slots


RAW = box.ModelImport().clip([(rig()[1]['hips'], 'position', 1, [1., 1.1])])


class ModelImportBuild(unittest.TestCase):
    def copy(self, stage, keys, entries, raw=RAW, meshes=()):
        """(the Copy, its move_clips to call) of a base in `stage` whose clip `a` has the keys entry `keys`, of the bytes `raw`, and whose palette has `meshes`."""
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model())
        held = SimpleNamespace(path=stage, entries=set(entries), read=lambda name: raw)
        entry = {k: dict(file=k+'.json') for k in ('source', 'graph', 'presentation', 'actor_archive')}
        for name, doc in dict(native=entry, source=dict(draws=[dict(mesh='face'), dict(mesh='face', material_effect='melts'), dict(mesh='hair')]),
                              graph=dict(passes=[dict(id='main', draws=[0, 1, 2])], sampler_overrides={}, frame_inputs=dict(visible_draws=[], state_overrides=[], overrides=[])), presentation=dict(animation=dict(palette_contract=dict(file='palette.json'))), palette=dict(meshes=[*meshes]), rig=dict(nodes=nodes),
                              actor_archive=dict(rig=dict(file='rig.json'), clips=[dict(name='a', file='a.json', curve_count=1)]), a=dict(keys=dict(file=keys))).items():
            (stage/(name+'.json')).write_text(json.dumps(doc), encoding='utf-8')
        work = build.Copy(SimpleNamespace(root=PackagePath(held, stage), overlay=stage, native_ref=dict(file='native.json')))
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
        return work, lambda: build.move_clips(work, fit, soles, soles)

    def test_a_bases_reference_never_writes_outside_the_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            stage, outside = Path(folder)/'stage', Path(folder)/'outside'; stage.mkdir(); outside.mkdir(); keys = (outside/'clip.keys').as_posix()
            # The package reads an absolute name as the entry below its root.
            work, move = self.copy(stage, keys, [keys.lstrip('/')])
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):move()
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):work.write((outside/'doc.json').as_posix(), {})
            self.assertEqual(list(outside.iterdir()), [])

    def test_a_model_is_fitted_to_none_of_the_base_s_effect_draws(self):
        with tempfile.TemporaryDirectory() as folder:
            work, _ = self.copy(Path(folder), 'a.keys', []); self.assertEqual((work.source['draws'], work.graph['passes'][0]['draws']), ([dict(mesh='face'), dict(mesh='hair')], [0, 1]))


    def test_a_model_keeps_what_the_base_s_clips_put_in_a_hand(self):
        row = lambda mesh, bones=1, **shown: dict(mesh=mesh, bones=[{}]*bones, **shown); read = dict(visible_with_clips=['read'])
        rows = [row('S_prop_bench', **read), row('S_npc_book', **read), row('body'), row('body_glow', 16, **read), row('outfit:coat/pin', **read), row('S_npc_unused', visible_with_clips=[])]
        self.assertEqual([r['mesh'] for r in rows if build.item(r)], ['S_prop_bench', 'S_npc_book'])

    def test_what_a_hand_holds_turns_as_in_the_base_s_clip(self):
        nodes, slots = rig(); mount = next(n for n in nodes if n['path'].endswith('hair_jnt')); raw = box.ModelImport().clip([(mount['index'], 'rotation', 0, [.3, .3])])
        book = dict(mesh='book', bones=[dict(source_transform_id=mount['source_id'])], visible_with_clips=['a'])
        for meshes, kept in (([], []), ([book], [mount['index']])):
            with self.subTest(meshes=meshes), tempfile.TemporaryDirectory() as folder:
                work, move = self.copy(Path(folder), 'a.keys', ['a.keys'], raw, meshes); move()
                self.assertEqual(keys_v2.unpacked((Path(folder)/'a.keys').read_bytes())[1]['node'].tolist(), kept)

    def test_a_switch_draws_what_it_hides_while_off_and_what_it_shows_while_on(self):
        model = box.ModelImport().model(); model.switches = [Switch('脱外套', [], [1]), Switch('照れ', [0], [])]; settings, conditions, _ = switches.read(model)
        self.assertEqual([(s['name'], [v.get('hidden', False) for v in s['values']]) for s in settings], [('外套', [False, True]), ('照れ', [True, False])])
        self.assertEqual(conditions, {1: {settings[0]['id']: [0]}, 0: {settings[1]['id']: [1]}})

    def test_a_hidden_part_without_a_place_among_the_switches_stays_hidden(self):
        model = box.ModelImport().model(); model.switches = [Switch('  ', [0], [])]; settings, conditions, _ = switches.read(model); self.assertEqual(settings[0]['name'], model.materials[0].name); self.assertEqual(conditions[0], {settings[0]['id']: [1]})
        model.switches = [Switch('s%d' % k, [k], []) for k in range(65)]; model.materials = model.materials[:1]*65; settings, conditions, _ = switches.read(model); self.assertEqual((len(settings), conditions[64], len(conditions[0])), (64, False, 1))

    def test_a_model_without_feet_stands_where_the_rig_does(self):
        """Files with long boots or a gown may give the feet no skin at all."""
        model = box.ModelImport().model(); feet = [model.humanoid[s] for s in ('leftFoot', 'rightFoot')]; shin = {f: model.bones[f].parent for f in feet}
        for m in model.meshes:m.joints = np.vectorize(lambda b: shin.get(b, b))(m.joints)
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, model); out = build.soles(fit, fit.carriers()); self.assertEqual([n for n, _ in out], [slots[s] for s in ('leftFoot', 'leftToes', 'rightFoot', 'rightToes')])
        for node, p in out:self.assertAlmostEqual((fit.bind[node]@np.append(p, 1))[1], 0)

    def shod(self, lower, carrier='Foot'):
        """The box figure with shoes that only a switch shows, whose soles lie `lower` metres under hers and hang on the bone `carrier` of each foot."""
        model = box.ModelImport().model(); own = {}
        for side in skeleton.SIDES:
            foot = model.humanoid[side+'Foot']; own[foot] = foot
            if carrier == 'Toes':own[foot] = model.humanoid[side+'Toes'] = len(model.bones); model.bones.append(Bone(side+'Toes', foot, model.bones[foot].head+(0, 0, .05)))
        for mesh in model.meshes[:]:
            feet = np.isin(mesh.joints, [*own]) & (mesh.weights > .5); mine = feet.any(1)[mesh.triangles].all(1)
            if mine.any():model.meshes.append(dataclasses.replace(mesh, material=len(model.materials), triangles=mesh.triangles[mine], positions=mesh.positions-(0, lower, 0), joints=np.vectorize(lambda b: own.get(b, b))(mesh.joints), morphs={}))
        model.materials.append(dataclasses.replace(model.materials[-1], name='shoe')); model.switches = [Switch('shoes', [len(model.materials)-1], [], .1)]; return model

    def test_shoes_that_only_a_switch_shows_do_not_lift_her_from_the_ground(self):
        nodes, slots = rig(); bare, shod = (skeleton.Fit(nodes, slots, m) for m in (box.ModelImport().model(), self.shod(.08)))
        self.assertEqual((shod.origin[1], shod.scale), (bare.origin[1], bare.scale)); self.assertEqual(build.soles(shod, shod.carriers()), build.soles(bare, bare.carriers()))

    def test_a_shoe_that_hangs_on_the_toes_raises_her_as_far_as_its_sole_is_low(self):
        for carrier in ('Foot', 'Toes'):
            with self.subTest(carrier):
                model = self.shod(.05, carrier); chosen = [SimpleNamespace(material=m.material, pieces=[(i, np.ones(len(m.triangles), bool), None)]) for i, m in enumerate(model.meshes)]
                _, conditions, raises = switches.read(model); (_, up), = switches.grounded(model, SimpleNamespace(placed=lambda m: m.positions), chosen, conditions, raises); self.assertAlmostEqual(up, .05)

    def test_a_sole_that_the_toes_hold_less_than_half_of_moves_with_the_toes(self):
        model = self.shod(0, 'Toes'); model.switches = []; *skin, shoes = model.meshes; head = model.humanoid['head']; feet, toes = ([model.humanoid[s+b] for s in skeleton.SIDES] for b in ('Foot', 'Toes'))
        for m in skin:m.joints = np.where(np.isin(m.joints, feet), head, m.joints)
        soles = np.isin(shoes.joints[:, 0], toes); shoes.joints[soles, 1] = head; shoes.weights = np.where(soles[:, None], np.eye(4)[0]*.45+np.eye(4)[1]*.55, shoes.weights)
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, model); self.assertEqual([n for n, _ in build.soles(fit, fit.carriers())][1::2], [slots[s+'Toes'] for s in skeleton.SIDES])

    def test_her_shadow_has_room_for_what_a_switch_shows_and_none_for_what_is_never_drawn(self):
        for clear in (False, True):
            model = box.ModelImport().model(); cape = len(model.bones); model.bones.append(Bone('cape', model.humanoid['spine'], np.array([0, 1., -.1]))); mesh = model.meshes[1]; stuff = model.materials[mesh.material]
            model.materials.append(dataclasses.replace(stuff, name='cape', alpha='blend', factor=(1, 1, 1, 0)) if clear else dataclasses.replace(stuff, name='cape')); model.switches = [Switch('cape', [len(model.materials)-1], [])]
            model.meshes.append(dataclasses.replace(mesh, material=len(model.materials)-1, positions=mesh.positions*3, joints=np.full_like(mesh.joints, cape), morphs={}))
            fit = skeleton.Fit(*rig(), model); own = fit.rest[fit.own[cape]]['source_id']; carried = [fit.bound(m) for m in model.meshes]
            for path, out in dict(worn=build.shadow_spheres(dict(spheres=[]), fit), own=plain_look.spheres(model, fit, carried)).items():
                with self.subTest(path, clear=clear):self.assertEqual(own in [s['source_transform_id'] for s in out], not clear)

    def test_her_seat_is_as_high_as_the_stool_that_is_scaled_with_her(self):
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model()); seat = dict(surface='seat', loop='sit'); wall = dict(surface='wall')
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); out = {}
            for name, doc in {'affordance-uses.json': dict(uses=[seat, wall]), 'light.json': dict(sphere_source=dict(file='spheres.json')), 'spheres.json': dict(spheres=[])}.items():(root/name).write_text(json.dumps(doc), encoding='utf-8')
            work = SimpleNamespace(root=root, write=out.__setitem__, entry=dict(lighting=dict(file='light.json')), pack=dict(interaction=dict(data=[dict(file='affordance-uses.json')]), animation=dict(data=[])))
            build.retold(work, 'box', fit, [], [])
        self.assertEqual(out['affordance-uses.json']['uses'], [dict(seat, seat_height=build.STOOL*float(fit.scale)), wall])

    def test_a_motion_imported_into_the_base_moves_for_the_new_body(self):
        nodes, slots = rig(); q = np.tile((0., 0, 0, 1), (3, len(nodes), 1)); t = np.tile(np.array([n['position'] for n in nodes], float), (3, 1, 1)); t[:, slots['hips'], 1] += (0, .05, .1); moved = {}
        for mode in ('linear', 'pchip'):
            clip, raw = import_vmd.encode_clip(dict(nodes=nodes), 'a', q.copy(), t.copy(), 30, {}, mode)
            with tempfile.TemporaryDirectory() as folder:
                stage = Path(folder); work, move = self.copy(stage, 'a.keys', ['a.json']); (stage/'a.keys').write_bytes(raw); (stage/'a.json').write_text(json.dumps(dict(clip, keys=dict(file='a.keys'))), encoding='utf-8')
                move(); document = json.loads((stage/'a.json').read_text(encoding='utf-8')); moved[mode] = (stage/'a.keys').read_bytes()
            self.assertEqual((document.get('curves'), document['curve_wrap']), (None, [1, 1])); self.assertNotEqual(moved[mode], raw); self.assertEqual(moved[mode][:8], keys_v2.MAGIC2)

    def test_two_joints_at_one_place_shade_no_ground_between_them(self):
        nodes, slots = rig()
        for side in skeleton.SIDES:nodes[slots[side+'Toes']]['position'] = [0., 0, 0]
        whole, short = (build.capsules(skeleton.Fit(n, slots, box.ModelImport().model())) for n in (rig()[0], nodes)); json.dumps(short, allow_nan=False); self.assertEqual(len(whole)-len(short), 2)

    def test_a_part_outlined_twice_is_switched_once(self):
        """The player refuses all switches of a look when two runs of one index file overlap."""
        draw = dict(pass_name='CharacterOutline', mesh='outfit:hair', indices=dict(file='all'), index_count=12, index_component_bytes=2); source = dict(draws=[dict(draw), dict(draw)])
        work = SimpleNamespace(source=source, graph=dict(passes=[], sampler_overrides={}, frame_inputs=dict(visible_draws=[], state_overrides=[], overrides=[])), read_blob=lambda reference: bytes(24), put=lambda raw, name: dict(file='fronts%d' % len(raw)))
        part = SimpleNamespace(kind='hair', material=0); segments = [dict(mesh='outfit:hair', indices='all', first=0, count=12, visible_when=dict(tail=[0]))]
        build.outline(work, None, [(part, 'outfit:hair', 'all')], [2], segments)
        self.assertEqual([(s['indices'], s['count']) for s in segments], [('all', 12), ('fronts12', 6)]); self.assertEqual([d['index_count'] for d in source['draws']], [6, 6])

    def test_gold_cloth_that_the_file_leaves_dull_is_no_metal(self):
        material = box.ModelImport().model().materials[1]; gold = np.full((2, 2, 3), (200, 150, 90), np.float32)
        for shine, metal, smooth in ((None, 215, kit.METAL), (.05, 0, kit.PALE), (.45, 0, kit.METAL)):
            material.shine = shine; self.assertEqual(kit.surface(material, gold)[0, 0, [0, 3]].tolist(), [metal, smooth])


if __name__ == '__main__':
    unittest.main()
