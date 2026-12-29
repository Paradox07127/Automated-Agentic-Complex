"""Synthetic fixtures only: no byte of a user mod or of game data."""
from array import array
import copy
import dataclasses
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import eff_mod, efmi_geometry, efmi_mod, import_outfit, material_look, mod_settings, outfit_cloth, outfit_compose, texture_mips

# Component 0 drawing its list CommandList_Draw0.
COMPONENT = '''
[TextureOverride_Component0]
hash = 1111aaaa
match_index_count = 30
$\\EFMIv1\\component_id = 0
run = CommandList_Draw0
'''


def key(name, variable):
    return f'\n[Key{name}]\nkey = {name}\ntype = toggle\n{variable} = 1\n'


class ImportOutfitTests(unittest.TestCase):
    def test_bc7_mips_match_the_full_image_without_decoding_a_full_size_level(self):
        blocks = bytes.fromhex('c03e2fb81f223f4192c58efd5185f07180f7677a1f132a818d882195a100b28d')
        for fmt in ('BC7_UNORM_BLOCK', 'BC7_SRGB_BLOCK'):
            one = outfit_compose.TextureBlob(blocks*31+blocks[:16]*74, 16, 136, fmt, texture_mips.chain(fmt, 16, 136, 1))
            expected = texture_mips.filled(one, 8)
            held = {}
            with mock.patch.object(texture_mips, 'decode_level', wraps=texture_mips.decode_level) as decode:
                import_outfit.fill_mips({('a', 8): [(held, 'a')]}, {'a': one}.get, [], {})
            self.assertEqual(held['a'], expected)
            self.assertEqual(decode.call_count, 0)

    def test_joined_geometry_follows_the_first_s_vertices_and_shares_their_extra_bones(self):
        def result(n, bones, groups, extra):
            replacement = outfit_compose.GeometryReplacement('m', None, n, {0: bytes(12*n), 13: array('I', bones).tobytes()},
                                                             [outfit_compose.SegmentGroup(array('H', g).tobytes(), 2, {}) for g in groups],
                                                             [dict(source_transform_id=i) for i in extra])
            return efmi_geometry.GeometryResult(replacement, [{'ps-t0': f'{n}.dds'} for _ in groups], [], [None]*len(groups))
        out = import_outfit.joined(result(2, [0, 0, 0, 0, 5, 0, 0, 0], [[0, 1, 0]], [100]), result(1, [5, 6, 0, 0], [[0, 0, 0]], [200, 100]), 5)
        r = out.replacement
        self.assertEqual((r.vertex_count, len(r.channels[0])), (3, 36))
        self.assertEqual([x['source_transform_id'] for x in r.extra_bones], [100, 200])
        self.assertEqual(list(array('I', r.channels[13])), [0, 0, 0, 0, 5, 0, 0, 0, 6, 5, 0, 0])
        self.assertEqual([list(array('H', g.indices)) for g in r.groups], [[0, 1, 0], [2, 2, 2]])
        self.assertEqual(out.group_textures, [{'ps-t0': '2.dds'}, {'ps-t0': '1.dds'}])

    def test_two_mods_whose_folders_share_a_name_are_two_looks_and_removing_one_leaves_the_other(self):
        pack = dict(appearances=[dict(id='default', name='默认')])
        for _ in range(2):pack['appearances'].append(import_outfit.new_appearance(pack, 'Dress', 'efmi', None, 'Mod'))
        first, second = pack['appearances'][1:]
        self.assertNotEqual(first['id'], second['id'])
        self.assertEqual((first['name'], second['name']), ('Dress', 'Dress 2'))
        graph = dict(passes=[], sampler_overrides={}, frame_inputs=dict(visible_draws=[], state_overrides=[], overrides=[]))
        outfit_compose.remove_appearance(dict(draws=[]), graph, dict(meshes=[]), pack, first['id'], None)
        self.assertEqual([a['id'] for a in pack['appearances']], ['default', second['id']])

    def test_a_section_that_draws_without_a_component_id_replaces_the_mesh_of_its_hash(self):
        blobs = {'positions': struct.pack('<9f', *range(9)), 'indices': struct.pack('<3H', 0, 1, 2)}
        read_blob = lambda r: blobs[r['file']]
        h = '%08x' % efmi_geometry.crc32c(blobs['indices'])
        ini = (f'[TextureOverrideBody]\nhash = {h}\nhandling = skip\nib = ResourceIB\nvb0 = ResourcePosition\ndrawindexed = 3, 0, 0\n'
               '\n[ResourceIB]\ntype = Buffer\nformat = DXGI_FORMAT_R32_UINT\nfilename = body.ib\n'
               '\n[ResourcePosition]\ntype = Buffer\nstride = 12\nfilename = position.buf\n')
        moved = struct.pack('<9f', *range(1, 10))
        body = dict(mesh='Body', material='M', pass_name='ForwardLit', index_component_bytes=2, index_count=3, vertex_count=3,
                    indices=dict(file='indices'), resources=[], attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT')])
        # The renderer holds the stage's files, not the package.
        source = dict(draws=[body, dict(body, mesh='stage:Floor', indices=dict(file='stage/floor.idx16'))])
        palette = dict(meshes=[dict(mesh='Body', bones=[]), dict(mesh='stage:Floor', bones=[])])
        with tempfile.TemporaryDirectory() as folder:
            for name, data in (('mod.ini', ini.encode()), ('body.ib', struct.pack('<3I', 2, 1, 0)), ('position.buf', moved)):
                (Path(folder)/name).write_bytes(data)
            mod = efmi_mod.load_mod(folder)
            rows, _, _, _ = import_outfit.match_components(mod, source, palette, read_blob, {})
            results = import_outfit.geometries(mod, rows, mod.components, source, palette, read_blob, set(), {})
        [replacement] = [r.replacement for r in results.values()]
        self.assertEqual((replacement.mesh, replacement.channels, [list(array('H', g.indices)) for g in replacement.groups]),
                         ('Body', {0: moved}, [[2, 1, 0]]))

    def test_two_inis_reusing_a_component_number_each_replace_their_own_mesh(self):
        blobs = {'Body': struct.pack('<3H', 0, 1, 2), 'Hat': struct.pack('<3H', 2, 1, 0), 'positions': bytes(36)}
        read_blob = lambda r: blobs[r['file']]
        source = dict(draws=[]); palette = dict(meshes=[])
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'parts.ib').write_bytes(blobs['Hat']+blobs['Body'])
            (root/'parts.vb').write_bytes(struct.pack('<9f', *range(9)))
            (root/'bones.buf').write_bytes(bytes(24))
            for mesh, first in [('Body', 0), ('Hat', 3)]:
                palette['meshes'].append(dict(mesh=mesh, bones=[dict(source_transform_id=first+1)]))
                source['draws'].append(dict(mesh=mesh, pass_name='ForwardLit', index_component_bytes=2, index_count=3, indices=dict(file=mesh),
                                            attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT'),
                                                        dict(source_channel=13, stride=16, format='R32G32B32A32_UINT')]))
                ini = (f'[TextureOverride_Component0]\nhash = {efmi_geometry.crc32c(blobs[mesh]):08x}\nmatch_index_count = 3\n'
                       f'run = CommandListDraw\n[CommandListDraw]\nib = ResourceIB\nvb0 = ResourceVB\nvb2 = ResourceBones\ndrawindexed = 3, {first}, 0\n'
                       '[ResourceIB]\nformat = R16_UINT\nfilename = parts.ib\n[ResourceVB]\nstride = 12\nfilename = parts.vb\n'
                       f'[ResourceBones]\nstride = 8\nfilename = bones.buf\n[Pool_MergedSkeleton{mesh}]\n'
                       '$pool_mergedskeleton_component_vertexgroupoffsets[0] = 0\n$pool_mergedskeleton_component_vertexgroupcounts[0] = 1\n')
                (root/(mesh+'.ini')).write_text(ini, encoding='utf-8')
            mod = efmi_mod.load_mod(root)
            rows, _, _, meshes = import_outfit.match_components(mod, source, palette, read_blob, {})
            bones = import_outfit.bone_sources(mod.components, meshes, {})
            results = import_outfit.geometries(mod, rows, mod.components, source, palette, read_blob, {1, 4}, bones)
        self.assertEqual({r.replacement.mesh: (r.replacement.groups[0].indices, r.replacement.extra_bones) for r in results.values()},
                         {'Body': (blobs['Hat'], []), 'Hat': (blobs['Body'], [])})

    def test_a_bone_the_mod_s_compute_shader_makes_follows_the_bones_of_the_body_under_its_vertices(self):
        def vertices(*rows):return b''.join(struct.pack('<4H4H', *w, *ids) for w, ids in rows)
        full, none = 65535, (0, 0, 0)
        files = {'leg.vb': struct.pack('<6f', -1, 0, 0, 1, 0, 0), 'leg.sk': vertices(((full, *none), (0, *none)), ((full, *none), (1, *none))),
                 # The skirt hangs from the hip (2); its hem is half hip, half a bone of the mod's own: 3 by the left leg, 4 by the right.
                 'skirt.vb': struct.pack('<9f', 0, 0, 1, -1, 0, .1, 1, 0, .1),
                 'skirt.sk': vertices(((full, *none), (2, *none)), ((32768, 32767, 0, 0), (2, 3, 0, 0)), ((32768, 32767, 0, 0), (2, 4, 0, 0))),
                 'all.ib': struct.pack('<3H', 0, 1, 1)+struct.pack('<3H', 0, 1, 2)}
        blobs = {'Leg': struct.pack('<3H', 0, 1, 1), 'Skirt': struct.pack('<3H', 2, 1, 0), 'positions': bytes(36)}
        ini = '[Constants]\nglobal $bones_count = 5\n[Pool_MergedSkeleton]\n[CustomShaderSkirt]\ncs = skirt.hlsl\ncs-u0 = ResourceSkeleton\ndispatch = 1, 1, 1\n[ResourceSkeleton]\ntype = RWStructuredBuffer\n'
        for cid, (mesh, name, offset, count) in enumerate([('Leg', 'leg', 0, 2), ('Skirt', 'skirt', 2, 1)]):
            ini += (f'[TextureOverride_Component{cid}]\nhash = {efmi_geometry.crc32c(blobs[mesh]):08x}\n$\\EFMIv1\\component_id = {cid}\nrun = CommandListDraw{cid}\n'
                    f'[CommandListDraw{cid}]\nib = ResourceIB\nvb0 = ResourceVB{cid}\nvb2 = ResourceSkin{cid}\ndrawindexed = 3, {3*cid}, 0\n'
                    f'[ResourceVB{cid}]\nstride = 12\nfilename = {name}.vb\n[ResourceSkin{cid}]\ntype = Buffer\nstride = 16\nfilename = {name}.sk\n'
                    f'[CommandListBones{cid}]\n$pool_mergedskeleton_component_vertexgroupoffsets[{cid}] = {offset}\n$pool_mergedskeleton_component_vertexgroupcounts[{cid}] = {count}\n')
        ini += '[ResourceIB]\nformat = R16_UINT\nfilename = all.ib\n'
        palette = dict(meshes=[dict(mesh='Leg', bones=[dict(source_transform_id=10), dict(source_transform_id=11)]), dict(mesh='Skirt', bones=[dict(source_transform_id=12)])])
        source = dict(draws=[dict(mesh=mesh, pass_name='ForwardLit', index_component_bytes=2, index_count=3, indices=dict(file=mesh),
                                  attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT'),
                                              dict(source_channel=12, stride=16, format='R32G32B32A32_SFLOAT'),
                                              dict(source_channel=13, stride=16, format='R32G32B32A32_UINT')]) for mesh in ('Leg', 'Skirt')])
        with tempfile.TemporaryDirectory() as folder:
            for name, data in {'mod.ini': ini.encode(), **files}.items():(Path(folder)/name).write_bytes(data)
            mod = efmi_mod.load_mod(folder)
            rows, _, _, meshes = import_outfit.match_components(mod, source, palette, lambda r: blobs[r['file']], {})
            bones = import_outfit.bone_sources(mod.components, meshes, {})
            def held(mod):
                skirt = import_outfit.geometries(mod, rows, mod.components, source, palette, lambda r: blobs[r['file']], {10, 11, 12, 20, 21}, bones)[1].replacement
                names = [12, *(b['source_transform_id'] for b in skirt.extra_bones)]
                weights, ids = array('f', skirt.channels[12]), array('I', skirt.channels[13])
                return [{names[b]: round(w, 2) for b, w in zip(ids[i:i+4], weights[i:i+4]) if w} for i in range(0, 12, 4)]
            self.assertEqual(held(mod), [{12: 1.0}, {12: .5, 10: .5}, {12: .5, 11: .5}])
            # Bones hung in the cloth hold the skirt themselves.
            hung = dataclasses.replace(mod, hung={3: dict(source_transform_id=20), 4: dict(source_transform_id=21)})
            self.assertEqual(held(hung), [{12: 1.0}, {12: .5, 20: .5}, {12: .5, 21: .5}])

    def skirted(self, *names, out=(0, 0, 0), extra=()):
        """(rig, cloth document, hang()'s records of each) of hips with two legs and a panel of two made bones, 7 and 8, before the thighs for each name."""
        nodes = [dict(index=i, parent=parent, path=path, source_id=str(i), gltf_node_index=i, position=place, rotation=[0, 0, 0, 1], scale=[1, 1, 1]) for i, (parent, path, place) in enumerate(
            [(-1, 'Root', [0, 0, 0]), (0, 'Root/Hips', [0, 1, 0]), (1, 'Root/Hips/L', [.1, 0, 0]), (2, 'Root/Hips/L/Shin', [0, -.5, 0]), (1, 'Root/Hips/R', [-.1, 0, 0]), (4, 'Root/Hips/R/Shin', [0, -.5, 0]), *extra])]
        rig, cloth = dict(nodes=nodes), dict(teams=[], colliders=[dict(name='own')])
        points = np.array([[.1, 1, .1], [-.1, 1, .1], [0, .9, .1], [.1, .7, .1], [-.1, .7, .1]])+np.outer([0, 0, .3, 1, 1], out)
        ids = np.array([[1, 7], [1, 8], [7, 8], [7, 8], [8, 7]]); weights = np.array([[.5, .5], [.5, .5], [.5, .5], [1, 0], [1, 0]])
        slots = dict(leftUpperLeg=2, leftLowerLeg=3, rightUpperLeg=4, rightLowerLeg=5)
        return rig, cloth, [outfit_cloth.hang(outfit_cloth.panels([(points, ids, weights)], {7, 8}), name, rig, slots, {1: np.linalg.inv(outfit_cloth.world(nodes)[1])}, cloth) for name in names]

    def test_the_panels_a_mod_s_compute_shader_swings_hang_as_one_cloth_that_the_thighs_push(self):
        rig, cloth, [made] = self.skirted('mod_a')
        place = outfit_cloth.world(rig['nodes'])[:, :3, 3]; at = {n['path'].rsplit('/', 1)[-1]: place[n['index']] for n in rig['nodes']}
        [team] = cloth['teams']
        self.assertEqual((set(made), sorted(team['rootBones'])), ({7, 8}, ['mod_a_7', 'mod_a_8']))
        for g, x in ((7, .1), (8, -.1)):
            np.testing.assert_allclose([at[f'mod_a_{g}'], at[f'mod_a_{g}_tip']], [[x, 1, .1], [x, .7, .1]], atol=.03)
        # The nearer tip touches each thigh, .1 behind it, as the mod was made.
        thighs = [cloth['colliders'][i] for i in team['collider']['colliders']]
        self.assertEqual([c['bone'] for c in thighs], ['L', 'R'])
        for c in thighs:self.assertAlmostEqual(c['size'][0]+team['collider']['radius']['value'], .1, delta=.01)

    def test_a_panel_that_stands_out_is_no_skirt(self):
        rig, cloth, [made] = self.skirted('mod_a', out=(0, .3, .5))
        self.assertEqual((made, len(rig['nodes']), cloth['teams']), ({}, 6, []))

    def test_taking_off_one_of_two_skirts_leaves_the_other_and_another_package_takes_it_on(self):
        def ordered(rig, cloth):
            for d in cloth['ribbonDrivers']:d['drivenSetups'].sort(key=lambda r: r['driven'])
            return rig, dict(cloth, attachmentRebinds=sorted(cloth['attachmentRebinds'], key=lambda r: r['chain'][0]['bone']))
        rig, cloth, _ = self.skirted('mod_a', 'mod_b'); alone = self.skirted('mod_b')
        worn = copy.deepcopy((rig, cloth))
        self.assertTrue(outfit_compose.remove_chains(rig, cloth, 'mod_a'))
        self.assertEqual(ordered(rig, cloth), ordered(*alone[:2]))
        # The other package has a bone more before the skirt's.
        tail = [(1, 'Root/Hips/Tail', [0, 0, -.1])]; rig, cloth, _ = self.skirted(extra=tail)
        outfit_compose.graft_chains(rig, cloth, *worn, 'mod_b')
        self.assertEqual(ordered(rig, cloth), ordered(*self.skirted('mod_b', extra=tail)[:2]))

    def matched(self, draws, ini, programs=None):
        """(place -> (material, resource) keys, warnings) of the mod `ini`, whose hat.dds is a 2x2 RGBA8 texture, on a template of
        `draws`, mesh -> its same-shaped 2x2 textures: resource name -> fill byte; components 0, 1... replace the meshes in order. Each
        draw runs the program P of the pass table `programs`."""
        blobs, source = {}, dict(draws=[])
        for mesh, textures in draws.items():
            resources = []
            for name, fill in textures.items():
                blobs[mesh+name] = bytes([fill])*16
                resources.append(dict(category='separate_images', names=[name], file=mesh+name, texture=dict(
                    rd_format_name='R8G8B8A8_UNORM', width=2, height=2, mip_count=1, mips=[dict(offset=0, size=16, width=2, height=2)])))
            source['draws'].append(dict(mesh=mesh, material=mesh, pass_name='ForwardLit', stages=[dict(program='p')], resources=resources))
        read_blob = lambda r: blobs[r['file']]
        hashes = {name: h for mesh in draws for h, names in import_outfit.texture_hashes(source, mesh, read_blob).items() for name in names}
        header = bytearray(124); struct.pack_into('<7I', header, 0, 124, 0x100f, 2, 2, 8, 0, 1); struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
        for c in range(len(draws)):
            ini += f'[TextureOverride_Component{c}]\nhash = {c}111aaaa\n$\\EFMIv1\\component_id = {c}\nrun = CommandListDraw\n'
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder)/'mod.ini').write_text(ini.format(**hashes), encoding='utf-8')
            for name, fill in (('hat.dds', 9), ('first.dds', 8)):
                (Path(folder)/name).write_bytes(b'DDS '+bytes(header)+struct.pack('<5I', 28, 3, 0, 1, 0)+bytes([fill])*16)
            mod, meshes = efmi_mod.load_mod(folder), dict(enumerate(draws))
            components = import_outfit.evaluate(mod, source, meshes, {}, mod.components, table=programs)
            rows, assigned, warnings = import_outfit.match_textures(mod, source, read_blob, {}, set(), meshes, {}, {}, components, None, programs or {})
        self.bound = {r['file'] for r in rows if r['resource']}
        return {p: list(m) for p, m in assigned.items()}, warnings

    def test_a_texture_named_normal_that_replaces_by_hash_goes_only_where_the_template_has_that_texture(self):
        ini = ('[CommandListDraw]\nrun = CommandList\\EFMIv1\\OverrideTextures\ndrawindexed = 3, 0, 0\n[ResourceHat_Normal]\nfilename = hat.dds\n'
               '[TextureOverrideHatNormal]\nhash = {_SplitNormalMap}\nthis = ResourceHat_Normal\n')
        self.assertEqual(self.matched({'Body': {'_BumpMap': 1}, 'Hat': {'_SplitNormalMap': 2}}, ini), ({('Hat', None): [('Hat', '_SplitNormalMap')]}, []))

    def test_a_map_bound_by_role_takes_the_template_s_texture_of_that_role_among_others_of_its_shape(self):
        ini = ('[CommandListDraw]\nResource\\RabbitFX\\{role} = ref ResourceHat\nrun = CommandList\\RabbitFX\\SetTextures\ndrawindexed = 3, 0, 0\n'
               '[ResourceHat]\nfilename = hat.dds\n')
        own = {'_LineMap': 1, '_BaseMap': 2, '_MetallicGlossMap': 3, '_SplitNormalMap': 4}
        for role, name in (('Diffuse', '_BaseMap'), ('LightMap', '_MetallicGlossMap'), ('NormalMap', '_SplitNormalMap')):
            for programs, place in ((None, ('Hat', None)), ({'P': dict(programs=['p'], ps_t={'3': '_LineMap'}, ps_cb={}, vs_cb={})}, ('Hat', None, 'P'))):
                with self.subTest(role=role, place=place):
                    self.assertEqual(self.matched({'Hat': own}, ini.replace('{role}', role), programs), ({place: [('Hat', name)]}, []))

    def test_a_map_bound_by_role_wins_over_another_texture_at_the_same_map_s_own_register(self):
        ini = ('[CommandListDraw]\nps-t3 = ResourceOther\nResource\\RabbitFX\\Diffuse = ref ResourceHat\nrun = CommandList\\RabbitFX\\SetTextures\ndrawindexed = 3, 0, 0\n'
               '[ResourceHat]\nfilename = hat.dds\n[ResourceOther]\nfilename = first.dds\n')
        programs = {'P': dict(programs=['p'], ps_t={'3': '_BaseMap'}, ps_cb={}, vs_cb={})}
        self.assertEqual(self.matched({'Hat': {'_BaseMap': 1}}, ini, programs), ({('Hat', None, 'P'): [('Hat', '_BaseMap')]}, ['texture_unbound:first.dds']))
        self.assertEqual(self.bound, {'hat.dds'})

    def test_only_a_map_handed_to_another_mod_for_an_effect_is_reported_as_that_mod_s(self):
        ini = ('[CommandListDraw]\nResource\\RabbitFX\\{role} = ref ResourceHat\nif $worn == 1\nrun = CommandList\\RabbitFX\\SetTextures\ndrawindexed = 3, 0, 0\nendif\n'
               '[ResourceHat]\nfilename = hat.dds\n[Constants]\nglobal $worn = 0\n')
        for role, warnings in (('Diffuse', []), ('FXMap', ['external_namespace:hat.dds'])):
            with self.subTest(role):self.assertEqual(self.matched({'Hat': {'_BaseMap': 1}}, ini.replace('{role}', role)), ({}, warnings))

    def test_a_map_handed_to_an_effect_is_no_texture_of_the_template(self):
        ini = ('[CommandListDraw]\nResource\\RabbitFX\\GlowMap = ref ResourceHat\nrun = CommandList\\RabbitFX\\Run\ndrawindexed = 3, 0, 0\n[ResourceHat]\nfilename = hat.dds\n')
        self.assertEqual(self.matched({'Hat': {'_BaseMap': 1}}, ini), ({}, ['external_namespace:hat.dds']))

    def test_an_effect_draws_the_mod_s_part_cut_out_and_glowing_and_no_other(self):
        def state(comp, under=0.):return dict(fields=dict(stencilRef=16., stencilReadMask=16.), blend=dict(rtBlend0=dict(destBlend=under)), stencil=dict(stencilOp=dict(comp=comp, **{'pass': 0., 'fail': 0., 'zFail': 0.})))
        draws = [dict(mesh='outfit:mod/New', pass_name=p, indices=dict(file=b), native_state=state(6.)) for p, b in (('PreGBuffer', 'lace'), ('ForwardLit', 'lace'), ('ForwardLit', 'coat'))]
        source, graph = dict(draws=draws), dict(frame_inputs=dict(state_overrides=[dict(draw_index=1, native_state=state(6.))]))
        blob = outfit_compose.TextureBlob(bytes(range(80)), 4, 4, 'R8G8B8A8_UNORM', [dict(level=0, width=4, height=4, offset=0, size=64), dict(level=1, width=2, height=2, offset=64, size=16)])
        files = {}
        def put(raw, name):files[name] = raw; return dict(file=name)
        def texture(f):
            if f == 'odd.dds':raise ValueError('unsupported_texture_format:odd.dds')
            return blob
        parts = [('outfit:mod/New', 'lace', {'rabbitfx:cutout': 'fx.dds', 'rabbitfx:glow:5': 'glow.dds', 'ps-t3': 'coat.dds'}), ('outfit:mod/New', 'coat', {'rabbitfx:glow:2': 'odd.dds'})]
        # A map in a format without a reader is left out, and the rest is imported.
        self.assertEqual(import_outfit.draw_effects(source, graph, parts, texture, put), {'fx.dds', 'glow.dds'})
        self.assertEqual([('cutout' in d, 'glow' in d) for d in draws], [(True, False), (True, True), (False, False)])
        cut, glow = draws[1]['cutout'], draws[1]['glow']
        self.assertEqual((cut['channel'], len(files[cut['file']]), glow['scale'], len(files[glow['file']]), glow['texture']['mip_count']), (3, 64, 5., 80, 2))
        # Whatever is not wholly kept is cut out.
        self.assertEqual(cut['threshold'], 1.)
        # What lies behind a blended draw shows through its glow too; a frame may give a draw another state.
        self.assertTrue(glow['replaces'])
        graph['frame_inputs']['state_overrides'][0]['native_state'] = state(3., 10.)
        import_outfit.draw_effects(source, graph, parts, texture, put)
        self.assertFalse(draws[1]['glow']['replaces'])
        for row in (draws[0], draws[1], graph['frame_inputs']['state_overrides'][0]):self.assertEqual(row['native_state']['stencil']['stencilOp']['comp'], 3.)

    def test_a_cutout_of_a_shader_that_drops_pixels_itself_is_marked(self):
        def code(op):return struct.pack('<9I', 0x07230203, 0x10000, 0, 9, 0, 3 << 16 | 71, 252, 252, 1 << 16 | op)
        source = dict(draws=[dict(cutout=dict(file='m'), stages=[dict(stage=0, program='v'), dict(stage=1, program=p)]) for p in ('plain', 'kills', 'absent')]+[dict(stages=[])])
        import_outfit.mark_discarding(source, {'plain': code(253), 'kills': code(252)}.get)
        self.assertEqual([d.get('cutout') for d in source['draws']], [dict(file='m'), dict(file='m', marked=True), dict(file='m', marked=True), None])

    def test_a_group_that_blends_takes_the_translucent_draw_of_its_shader_among_draws_of_the_package_s_own_programs(self):
        def draw(mesh, stage, blend=1):
            return dict(mesh=mesh, pass_name='ForwardLit', stages=[stage], attributes=[], resources=[], native_state=dict(blend=dict(rtBlend0=dict(destBlend=blend))))
        source = dict(draws=[draw('Hair', dict(source_spirv='hair/e1.spv'), 0), draw('effect:Sparks', dict(program='a')), draw('HairTip', dict(source_spirv='hair/e2.spv'))])
        self.assertEqual(import_outfit.blend_template(source, dict(passes=[dict(draws=[0, 1, 2])]), 'Hair'), 'HairTip')


    def test_a_section_that_hides_one_submesh_by_its_index_count_hides_that_mesh(self):
        blobs = {'Body': struct.pack('<3H', 0, 1, 2), 'Lace': struct.pack('<6H', 0, 1, 2, 2, 1, 0), 'positions': bytes(36)}
        source = dict(draws=[dict(mesh=m, material='M', pass_name='ForwardLit', index_component_bytes=2, index_count=len(blobs[m])//2, vertex_count=3,
                                  indices=dict(file=m), resources=[], attributes=[dict(source_channel=0, file='positions', stride=12)]) for m in ('Body', 'Lace')])
        body = '%08x' % efmi_geometry.crc32c(blobs['Body'])
        ini = (f'[TextureOverride_Component0]\nhash = {body}\nmatch_index_count = 3\nhandling = skip\n'
               '[TextureOverride_Component1]\nhash = 1111aaaa\nmatch_index_count = 9\nhandling = skip\ndrawindexed = 9, 0, 0\n'
               '[TextureOverride_{lace}\nmatch_index_count = 6\n{skip}\n')
        switched = 'if $bare == 1\nhandling = skip\nendif'
        for lace in ('Component1_HideLace]\nhash = 1111aaaa', 'Component2]\nhash = %08x' % efmi_geometry.crc32c(blobs['Lace'])):
            for skip, bare, expected in (('handling = skip', 0, {'Body', 'Lace'}), (switched, 0, {'Body'}), (switched, 1, {'Body', 'Lace'})):
                with self.subTest(lace=lace, skip=skip, bare=bare), tempfile.TemporaryDirectory() as folder:
                    (Path(folder)/'mod.ini').write_text(ini.replace('{lace}', lace).replace('{skip}', skip), encoding='utf-8')
                    mod = efmi_mod.load_mod(folder)
                    _, _, hidden, _ = import_outfit.match_components(mod, source, dict(meshes=[dict(mesh='Body'), dict(mesh='Lace')]), lambda r: blobs[r['file']],
                                                                     {'$bare': float(bare)})
                    self.assertEqual(hidden, expected)


    def test_a_switched_texture_fits_the_pass_that_kept_the_template_s_and_leaves_the_part_the_mod_did_not_paint(self):
        def draw(mesh, block, pass_name, file, size):
            return dict(mesh=mesh, material='M', pass_name=pass_name, indices=dict(file=block),
                        resources=[dict(set=1, binding=2, names=['_BaseMap'], file=file, texture=dict(rd_format_name='F', width=size, height=size, mip_count=1))])
        own = [draw('Body', 'own', p, 'skin', 4) for p in ('PreGBuffer', 'ForwardLit')]
        clone = [draw('New', 'neck', 'ForwardLit', 'skin', 4), draw('New', 'arms', 'PreGBuffer', 'skin', 4), draw('New', 'arms', 'ForwardLit', 'painted', 8)]
        source = dict(draws=own+clone); graph = dict(passes=[dict(texture_bindings={'draw:3:separate_images:1:2': 'shared'})])
        self.assertEqual(import_outfit.variant_blocks(source, graph, 'Body', 'New', '_BaseMap', None), ['arms'])
        self.assertEqual([d['resources'][0]['file'] for d in source['draws']], ['skin', 'skin', 'skin', 'painted', 'painted'])
        self.assertEqual(graph['passes'][0]['texture_bindings'], {})


FEATURES = {'Plain': [], 'Coat': ['_ANISOTROPY_SPECULAR_ON'], 'Veil': ['_ALPHABLEND_ON', '_CLEARCOAT'], 'Gem': ['_EMISSION'], 'Glass': ['_ALPHABLEND_ON']}
GAME = dict(shaders=dict(Cloth=dict(srgb=[], defaults={'_Cull': [2.], '_SrcBlend': [1.], '_DstBlend': [0.], '_AlphaSrcBlend': [1.], '_AlphaDstBlend': [0.],
                                                        '_SurfaceType': [0.], '_AlphaClipThreshold': [.5], '_Metallic': [0.], '_AnisotropyColorAdditional': [.25, .25, .25, 1.]})),
            layouts=[[32, [['_Metallic', 0, 1], ['_SurfaceType', 4, 1], ['_AnisotropyColorAdditional', 16, 4]]]],
            materials={name: dict(shader='Cloth', keywords=keywords, without=[], layouts=dict(ForwardLit=0),
                                  textures={'_BaseMap': name+'_D', **({'_ClearCoatMask': name+'_M'} if '_CLEARCOAT' in keywords else {})},
                                  values={'Coat': {'_AnisotropyColorAdditional': [0., .5, 1., 1.]}, 'Gem': {'_Metallic': [.75], '_Cull': [0.]},
                                          'Glass': {'_SrcBlend': [5.], '_DstBlend': [10.]}, 'Veil': {'_DstBlend': [10.]}}.get(name, {}))
                       for name, keywords in FEATURES.items()})


class MaterialLookTests(unittest.TestCase):
    """A package with the meshes Dress (Coat), Hem (Plain) and Scarf (Veil), and a mod's part on Dress."""

    def setUp(self):
        patch = mock.patch.object(material_look, 'table', lambda: GAME); patch.start(); self.addCleanup(patch.stop)
        self.blobs = {'cb': bytes(32), 'part.idx': struct.pack('<3H', 2, 1, 0), 'color': bytes([9])*64, 'positions': bytes(36)}
        def image(name, binding):
            return dict(set=1, binding=binding, category='separate_images', names=[name], file='color',
                        texture=dict(name=name, width=4, height=4, mip_count=1, rd_format_name='R8G8B8A8_UNORM', mips=[dict(level=0, width=4, height=4, offset=0, size=64)]))
        def block():return dict(set=1, binding=0, category='ubos', names=['UnityPerMaterial'], file='cb')
        def state(blend):return dict(fields=dict(culling=2., stencilRef=16., stencilReadMask=16.), stencil=dict(stencilOp=dict(comp=8., **{'pass': 0., 'fail': 0., 'zFail': 0.})), blend=dict(rtBlend0=dict(srcBlend=1., destBlend=10.*blend, srcBlendAlpha=1., destBlendAlpha=10.*blend)))
        draws = [dict(mesh=mesh, material=material, pass_name='ForwardLit', queue=3000 if material == 'Veil' else 2000, index_component_bytes=2, index_count=3, vertex_count=3,
                      indices=dict(file=mesh+'.idx'), attributes=[dict(source_channel=0, file='positions', stride=12, format='F3')], native_state=state(material == 'Veil'),
                      resources=[block(), image('_BaseMap', 1), *([image('_ClearCoatMask', 2)] if material == 'Veil' else [])])
                 for mesh, material in (('Dress', 'Coat'), ('Hem', 'Plain'), ('Scarf', 'Veil'))]
        self.source = dict(draws=draws)
        caster = dict(copy.deepcopy(draws[0]), pass_name='ShadowCaster')
        self.graph = dict(passes=[dict(id='main', draws=[0, 1, 2]), dict(id='shadow', geometry=[caster])], sampler_overrides={}, frame_inputs=dict(
            visible_draws=[0, 1, 2], overrides=[dict(draw_index=i, resource=block()) for i in range(3)], state_overrides=[dict(draw_index=i, native_state=copy.deepcopy(d['native_state'])) for i, d in enumerate(draws)]))
        self.palette = dict(meshes=[dict(mesh=d['mesh'], bones=[]) for d in draws])

    def put(self, raw, name, like=None):
        self.blobs[name] = raw
        return dict(file=name)

    def dressed(self, asset, floats={}, keywords={}):
        """(the draws of a part of Dress in the game material `asset`, their constants and states in force, the clone's shadow casters, its Look)."""
        read = lambda r: self.blobs[r['file']]
        look = material_look.look(self.source, self.graph, 'Dress', eff_mod.Material('M', None, asset, {}, floats, keywords), read)
        group = outfit_compose.SegmentGroup(self.blobs['part.idx'], 2, {(m, n): b for m in look.materials for n, b in (look.textures or {}).items()}, materials=look.materials,
                                            without=look.without, draws=None if look.mesh == 'Dress' else look.mesh, casts=True)
        clone = outfit_compose.clone_mesh(self.source, self.graph, self.palette, dict(appearances=[]), self.put, read, 'Dress',
                                          [outfit_compose.GeometryReplacement('Dress', None, 3, {0: bytes(36)}, [group])], 'mod')
        material_look.apply(self.source, self.graph, clone['new_mesh'], clone['blocks'][0][0], look, self.put, read)
        inputs = self.graph['frame_inputs']; draws = [(n, d) for n, d in enumerate(self.source['draws']) if d['mesh'] == clone['new_mesh']]
        held = [struct.unpack('<8f', read(o['resource'])) for n, _ in draws for o in inputs['overrides'] if o['draw_index'] == n]
        states = [o['native_state'] for n, _ in draws for o in inputs['state_overrides'] if o['draw_index'] == n]
        return [d for _, d in draws], held, states, [e for e in self.graph['passes'][1]['geometry'] if e['mesh'] == clone['new_mesh']], look

    def test_a_part_in_another_character_s_material_has_that_material_s_values_and_none_of_the_program_s_own_effect(self):
        self.source['draws'][1]['attributes'][0]['format'] = 'other'  # Only the glossy program fits the part.
        [draw], [held], [state], casters, look = self.dressed('Gem')
        self.assertEqual((draw['material'], held[0], held[4:]), ('Coat', .75, (0., 0., 0., 0.)))
        self.assertEqual((state['fields']['culling'], len(casters)), (0., 1))
        self.assertTrue(look.partial)  # No program of the package glows.

    def test_a_see_through_material_borrows_a_blending_draw_with_its_own_factors_and_no_coat(self):
        [draw], [held], [state], casters, look = self.dressed('Glass')
        self.assertEqual((draw['material'], draw['queue'], held[1]), ('Veil', 3000, 1.))
        self.assertEqual({k: state['blend']['rtBlend0'][k] for k in ('srcBlend', 'destBlend')}, dict(srcBlend=5., destBlend=10.))
        coat = next(r for r in draw['resources'] if r['names'] == ['_ClearCoatMask'])
        self.assertEqual((self.blobs[coat['file']], len(casters)), (bytes(64), 1))

    def test_a_material_the_mod_makes_cut_out_drops_the_pixels_under_its_threshold(self):
        [draw], _, _, _, look = self.dressed('Coat', {'_AlphaClipThreshold': .25}, {'_ALPHATEST_ON': True})
        self.assertEqual((draw['material'], draw['cutout']['channel'], draw['cutout']['threshold'], look.partial), ('Coat', 3, .25, False))

    def test_a_cut_out_draw_that_tests_the_stencil_for_unequal_tests_for_the_other_value_instead(self):
        for row in (self.source['draws'][0], self.graph['frame_inputs']['state_overrides'][0]):row['native_state']['stencil']['stencilOp']['comp'] = 6.
        [draw], _, [state], _, _ = self.dressed('Coat', {}, {'_ALPHATEST_ON': True})
        self.assertIn('cutout', draw)
        for held in (draw['native_state'], state):self.assertEqual((held['stencil']['stencilOp']['comp'], held['fields']['stencilRef']), (3., 0.))

    def test_a_material_whose_shader_has_no_threshold_is_not_cut_out(self):
        defaults = {k: v for k, v in GAME['shaders']['Cloth']['defaults'].items() if k != '_AlphaClipThreshold'}
        with mock.patch.dict(GAME['shaders']['Cloth'], defaults=defaults):[draw], _, _, _, _ = self.dressed('Coat', {}, {'_ALPHATEST_ON': True})
        self.assertNotIn('cutout', draw)

    def test_a_material_of_another_mesh_with_vertices_the_part_lacks_is_drawn_by_a_program_that_fits(self):
        color = dict(source_channel=3, file='positions', stride=4, format='B4')
        def lit(draws):draws[1]['attributes'].append(color)
        def outline(draws):
            draws.append(dict(copy.deepcopy(draws[1]), pass_name='CharacterOutline')); draws[3]['attributes'].append(color); self.graph['passes'][0]['draws'].append(3)
        def stride(draws):draws[1]['attributes'][0]['stride'] = 16
        for change in (lit, outline, stride):
            with self.subTest(change.__name__):
                self.setUp(); change(self.source['draws'])
                [draw], [held], _, _, _ = self.dressed('Plain')
                self.assertEqual((draw['material'], held[4:]), ('Coat', (0., 0., 0., 0.)))

    def test_the_character_s_own_material_untouched_keeps_what_the_package_holds(self):
        [draw], [held], [state], _, _ = self.dressed('Coat')
        self.assertEqual((draw['material'], held, state['fields']['culling'], 'cutout' in draw), ('Coat', (0.,)*8, 2., False))


class ModSettingsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()

    def mod(self, ini, files=None):
        """The mod with mod.ini `ini` and each (path, bytes) of `files`."""
        for path, data in {'mod.ini': ini.encode(), **(files or {})}.items():
            (self.root/path).parent.mkdir(parents=True, exist_ok=True); (self.root/path).write_bytes(data)
        return efmi_mod.load_mod(self.root)

    def plan(self, mod, switches=None):
        """The Plan of the mod's switches over the defaults, component 0 drawn."""
        switches = switches or mod_settings.Switches(mod)
        return switches.plan({}, efmi_mod.components(mod, {}), {0: 'mesh'}, lambda values: efmi_mod.components(mod, values))

    # $outfit 0 draws 30 indices of IB0, 1 six of IB1, 2 fifteen of IB0.
    MOVED = ('[Constants]\nglobal persist $outfit = 0\n\n[KeyOutfit]\nkey = [\ntype = cycle\n$outfit = 0,1,2\n'+COMPONENT+
             '\n[CommandList_Draw0]\nif $outfit == 1\n    ib = ResourceIB1\n    drawindexed = 6, 0, 0\nelse\n    ib = ResourceIB0\n'
             '    if $outfit == 0\n        drawindexed = 30, 0, 0\n    else\n        drawindexed = 15, 0, 0\n    endif\nendif\n'
             '\n[ResourceIB0]\nformat = DXGI_FORMAT_R32_UINT\nfilename = ib0.buf\n\n[ResourceIB1]\nformat = DXGI_FORMAT_R32_UINT\nfilename = ib1.buf\n')

    def test_a_value_drawing_another_index_buffer_is_its_own_geometry_and_hides_the_defaults(self):
        plan = self.plan(self.mod(self.MOVED, {'ib0.buf': bytes(120), 'ib1.buf': bytes(24)}))
        [(cid, (sid, found))] = plan.moved.items()
        self.assertEqual((cid, sid, sorted(found)), (0, 'outfit', [1]))
        self.assertEqual(([(s.first, s.count) for s in found[1].segments], found[1].ib['file']), ([(0, 6)], 'ib1.buf'))
        self.assertEqual(plan.controlled, {(0, (0, 30)): {'outfit': [0]}})
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (0, 15)): {'outfit': [2]}})
        self.assertEqual((plan.used(), plan.warnings), (['outfit'], []))

    def test_a_switch_of_any_name_is_a_setting_with_all_its_values_and_the_mods_default(self):
        ini = ('[Constants]\nglobal persist $pants = 1\n\n[KeyPants]\nkey = p\ntype = cycle\n$pants = 0,1,2\n'+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $pants == 1\n    drawindexed = 3, 3, 0\nendif\nif $pants == 2\n    drawindexed = 3, 6, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual([(s.id, s.states) for s in plan.settings], [('pants', [{}, {'$pants': 2.0}, {'$pants': 0.0}])])
        self.assertEqual(plan.controlled, {(0, (3, 3)): {'pants': [0]}})
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (6, 3)): {'pants': [1]}})
        self.assertEqual((plan.used(), plan.fixed, plan.warnings), (['pants'], [], []))

    def test_a_switch_of_an_effect_s_map_is_no_variant_of_a_texture(self):
        ini = ('[Constants]\nglobal persist $lit = 1\n\n[KeyLit]\nkey = g\ntype = cycle\n$lit = 0,1\n'+COMPONENT+'\n[CommandList_Draw0]\nResource\\RabbitFX\\Diffuse = ref ResourceCoat\n'
               'run = CommandList\\RabbitFX\\SetTextures\nif $lit == 1\n    Resource\\RabbitFX\\GlowMap = ref ResourceCoat\nendif\nrun = CommandList\\RabbitFX\\Run\n'
               'drawindexed = 3, 0, 0\n\n[ResourceCoat]\nfilename = coat.dds\n')
        plan = self.plan(self.mod(ini, {'coat.dds': b''}))
        self.assertEqual((plan.slots, plan.partial, plan.warnings), ({}, {}, ['variant_unplaced:coat.dds']))

    def test_a_variable_computed_from_two_switches_draws_under_both_of_their_values(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $both = 0\nglobal $differ = 0\n'+key('A', '$a')+key('B', '$b')+
               '\n[Present]\nrun = CommandListDerive\n\n[CommandListDerive]\n$both = ($a == 1 && $b == 1)\n$differ = ($a != $b)\n'+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $both\n    drawindexed = 3, 3, 0\nendif\nif $differ\n    drawindexed = 3, 6, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (3, 3)): {'a': [1], 'b': [1]}})
        self.assertEqual(plan.used(), ['a', 'b'])
        # Drawn where exactly one of them is on: no condition of each switch's values apart.
        self.assertEqual(plan.warnings, ['condition_unsupported:TextureOverride_Component0'])

    def dressed(self, outfits, *others, more=''):
        """The Plan of a mod whose $outfit draws ten indices per value, and each (name, count) of `others` one line more of `count` with it."""
        ini, draws = '[Constants]\nglobal persist $outfit = 0\n', ''
        ini += '\n[KeyOutfit]\nkey = o\ntype = cycle\n$outfit = '+','.join(map(str, range(outfits)))+'\n'
        for v in range(outfits):draws += f'if $outfit == {v}\n    drawindexed = 10, {10*v}, 0\nendif\n'
        for n, (name, count) in enumerate(others):
            ini = ini.replace('[Constants]\n', f'[Constants]\nglobal persist ${name} = 0\n')+f'\n[Key{name}]\nkey = {n}\ntype = cycle\n${name} = 0,1\n'
            draws += f'if $outfit < {outfits-1} && ${name} == 1\n    drawindexed = {count}, {1000*(n+1)}, 0\nendif\n'
        return self.plan(self.mod(ini+COMPONENT+'\n[CommandList_Draw0]\n'+draws+more))

    def test_many_outfits_with_one_part_more_keep_both_switches(self):
        plan = self.dressed(9, ('pants', 3))
        self.assertEqual((sorted(plan.used()), plan.fixed, plan.warnings), (['outfit', 'pants'], [], []))
        self.assertEqual(plan.extras[0, (1000, 3)][0], {'outfit': list(range(8)), 'pants': [1]})

    def test_too_many_switches_in_one_condition_leave_out_the_one_that_draws_least_and_it_still_switches_its_own_part(self):
        for own in ('', 'if $ring == 1\n    drawindexed = 6, 9000, 0\nendif\n'):
            with self.subTest(own_part=bool(own)):
                plan = self.dressed(16, ('ring', 3), ('coat', 90), ('belt', 30), more=own)
                self.assertEqual((plan.used(), plan.fixed), (['outfit']+['ring']*bool(own)+['coat', 'belt'], [] if own else ['ring']))
                self.assertEqual(plan.extras[0, (2000, 90)][0], {'outfit': list(range(15)), 'coat': [1]})
                self.assertNotIn((0, (1000, 3)), plan.extras)
                self.assertEqual(plan.extras.get((0, (9000, 6)), [None])[0], {'ring': [1]} if own else None)


if __name__ == '__main__':
    unittest.main()
