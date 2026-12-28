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
from agentic_complex_build import efmi_geometry, efmi_mod, import_outfit, mod_settings, outfit_cloth, outfit_compose, texture_mips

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

    def test_a_group_that_blends_takes_the_translucent_draw_of_its_shader_among_draws_of_the_package_s_own_programs(self):
        def draw(mesh, stage, blend=1):
            return dict(mesh=mesh, pass_name='ForwardLit', stages=[stage], attributes=[], resources=[], native_state=dict(blend=dict(rtBlend0=dict(destBlend=blend))))
        source = dict(draws=[draw('Hair', dict(source_spirv='hair/e1.spv'), 0), draw('effect:Sparks', dict(program='a')), draw('HairTip', dict(source_spirv='hair/e2.spv'))])
        self.assertEqual(import_outfit.blend_template(source, dict(passes=[dict(draws=[0, 1, 2])]), 'Hair'), 'HairTip')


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
