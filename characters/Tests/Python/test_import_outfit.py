"""Synthetic fixtures only: no byte of a user mod or of game data."""
from array import array
import copy
import dataclasses
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import eff_mod, efmi_geometry, efmi_mod, import_outfit, material_look, mesh_codec, mod_settings, outfit_cloth, outfit_compose, texture_mips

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
        for limit, most in (('MAX_VERTICES', 5), ('MAX_INDICES', 8)):
            three = lambda: result(3, [0]*12, [[0, 1, 2], [2, 1, 0]][:1 if limit == 'MAX_VERTICES' else 2], [])
            with self.subTest(limit), mock.patch.object(efmi_geometry, limit, most):self.assertIsNone(import_outfit.joined(three(), three(), 5))

    def test_two_mods_whose_folders_share_a_name_are_two_looks_and_removing_one_leaves_the_other(self):
        pack = dict(appearances=[dict(id='default', name='默认')])
        for _ in range(2):pack['appearances'].append(import_outfit.new_appearance(pack, 'Dress', 'efmi', None, 'Mod'))
        first, second = pack['appearances'][1:]
        self.assertNotEqual(first['id'], second['id'])
        self.assertEqual((first['name'], second['name']), ('Dress', 'Dress 2'))
        graph = dict(passes=[], sampler_overrides={}, frame_inputs=dict(visible_draws=[], state_overrides=[], overrides=[]))
        outfit_compose.remove_appearance(dict(draws=[]), graph, dict(meshes=[]), pack, first['id'], None)
        self.assertEqual([a['id'] for a in pack['appearances']], ['default', second['id']])

    def test_a_mod_is_not_for_a_character_of_the_user_s_own_model(self):
        # Her graph has no frame of the game's whose draws a mod could replace.
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(import_outfit, 'Copy', lambda package: mock.Mock(source=dict(draws=[]), graph=dict(passes=[]))):
            (Path(folder)/'mod.ini').write_text('[TextureOverrideBody]\nhash = 1111aaaa\n', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, '^not_this_character'):import_outfit.import_outfit(SimpleNamespace(id='mine'), folder)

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
            rows, _, _ = import_outfit.match_components(mod, source, palette, read_blob, {})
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
            rows, _, meshes = import_outfit.match_components(mod, source, palette, read_blob, {})
            bones = import_outfit.bone_sources(mod.components, meshes, rows, {})
            results = import_outfit.geometries(mod, rows, mod.components, source, palette, read_blob, {1, 4}, bones)
        self.assertEqual({r.replacement.mesh: (r.replacement.groups[0].indices, r.replacement.extra_bones) for r in results.values()},
                         {'Body': (blobs['Hat'], []), 'Hat': (blobs['Body'], [])})

    def test_a_stale_hash_is_matched_by_positions_that_lie_after_another_element(self):
        points = [struct.pack('<3f', *range(i, i+3)) for i in range(3)]
        blobs = {'indices': struct.pack('<3H', 0, 1, 2), 'positions': b''.join(points)}
        source = dict(draws=[dict(mesh='Body', index_component_bytes=2, index_count=3, indices=dict(file='indices'),
                                  attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT')])])
        elements = {n: dict(name=n, format='R32G32B32_FLOAT', stride=12) for n in ('NORMAL', 'POSITION')}
        for names in (('POSITION', 'NORMAL'), ('NORMAL', 'POSITION')):
            with self.subTest(first=names[0]), tempfile.TemporaryDirectory() as folder:
                root = Path(folder); (root/'Meshes').mkdir()
                (root/'mod.ini').write_text(COMPONENT.replace('= 30', '= 3')+'[CommandList_Draw0]\nib = ResourceIB\nvb0 = ResourcePosition\ndrawindexed = 3, 0, 0\n'
                                            '[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n[ResourcePosition]\nstride = 24\nfilename = body.vb\n', encoding='utf-8')
                (root/'Meshes/Components.buf').write_text(json.dumps(dict(Position=dict(semantics=[elements[n] for n in names]))), encoding='utf-8')
                (root/'body.ib').write_bytes(struct.pack('<3H', 2, 1, 0))
                (root/'body.vb').write_bytes(b''.join(p+b'\1'*12 if names[0] == 'POSITION' else b'\1'*12+p for p in points))
                [row], _, _ = import_outfit.match_components(efmi_mod.load_mod(root), source, dict(meshes=[dict(mesh='Body')]), lambda r: blobs[r['file']], {})
                self.assertEqual((row['action'], row['mesh'], row['matched_by'], row['geometry']), ('kept', 'Body', 'positions', 'unmodified'))

    def test_a_mesh_of_32_bit_indices_is_hidden_by_its_hash(self):
        blobs = {'Body': struct.pack('<3H', 0, 1, 2), 'Fur': struct.pack('<3I', 0, 1, 2)}
        source = dict(draws=[dict(mesh=m, index_component_bytes=w, index_count=3, indices=dict(file=m), attributes=[]) for m, w in (('Body', 2), ('Fur', 4))])
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder)/'mod.ini').write_text(f'[TextureOverrideFur]\nhash = {efmi_geometry.crc32c(blobs["Fur"]):08x}\nhandling = skip\n', encoding='utf-8')
            _, hidden, _ = import_outfit.match_components(efmi_mod.load_mod(folder), source, dict(meshes=[dict(mesh='Body'), dict(mesh='Fur')]), lambda r: blobs[r['file']], {})
        self.assertEqual(hidden, {'Fur'})

    def test_the_template_s_texture_of_one_resource_replaces_another_by_its_hash(self):
        ini = '[CommandListDraw]\nrun = CommandList\\EFMIv1\\OverrideTextures\ndrawindexed = 3, 0, 0\n[ResourceHat]\nfilename = hat.dds\n[TextureOverrideHat]\nhash = {%s}\nthis = ResourceHat\n'
        for name, placed in (('_MetallicGlossMap', {('Body', None): [('Body', '_MetallicGlossMap')]}), ('_BaseMap', {})):
            with self.subTest(name=name):self.assertEqual(self.matched({'Body': {'_BaseMap': 9, '_MetallicGlossMap': 3}}, ini % name), (placed, []))

    def test_a_texture_hash_names_every_resource_the_template_binds_that_texture_as(self):
        texture = dict(rd_format_name='R8G8B8A8_UNORM', width=1, height=1, mip_count=1, mips=[dict(offset=0, size=4)])
        source = dict(draws=[dict(mesh='Body', resources=[dict(category='separate_images', names=[n], file='white', texture=texture) for n in ('_BaseMap', '_MetallicGlossMap')])])
        self.assertEqual([*import_outfit.texture_hashes(source, 'Body', lambda r: bytes(4)).values()], [{'_BaseMap', '_MetallicGlossMap'}])

    def test_a_file_equal_to_the_texture_of_a_later_draw_only_is_still_placed(self):
        # The first draw's texture is the one the importer replaces.
        texture = dict(rd_format_name='R8G8B8A8_UNORM', width=2, height=2, mip_count=1, mips=[dict(offset=0, size=16, width=2, height=2)])
        source = dict(draws=[dict(mesh='Body', material='M', resources=[dict(category='separate_images', names=['_DissolveTex'], file=f, texture=texture)]) for f in ('a', 'b')])
        blobs = {'a': bytes(16), 'b': bytes([9])*16}
        blob = outfit_compose.TextureBlob(blobs['b'], 2, 2, 'R8G8B8A8_UNORM', texture['mips'])
        mod = SimpleNamespace(files={'hat.dds': None}, color_spaces={})
        with mock.patch.object(efmi_mod, 'read_dds', lambda *_: blob):
            changed, unchanged, *_ = import_outfit.learn_textures(mod, source, lambda r: blobs[r['file']], {'hat.dds': {('Body', None)}}, {}, {})
        self.assertEqual((set(changed), unchanged), ({'hat.dds'}, {}))

    def test_a_part_hangs_on_the_bones_of_a_component_that_a_switch_leaves_as_it_is(self):
        blobs = {'Body': struct.pack('<3H', 0, 1, 2), 'Coat': struct.pack('<3H', 2, 1, 0), 'positions': bytes(36)}
        source = dict(draws=[dict(mesh=mesh, pass_name='ForwardLit', index_component_bytes=2, index_count=3, indices=dict(file=mesh),
                                  attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT'), dict(source_channel=13, stride=16, format='R32G32B32A32_UINT')])
                             for mesh in ('Body', 'Coat')])
        palette = dict(meshes=[dict(mesh='Body', bones=[dict(source_transform_id=10)]), dict(mesh='Coat', bones=[dict(source_transform_id=11)])])
        ini = '[Pool_MergedSkeleton]\n'
        for cid, (mesh, run) in enumerate([('Body', 'if $bare == 1\nrun = CommandListDraw\nendif'), ('Coat', 'run = CommandListDraw')]):
            ini += (f'[TextureOverride_Component{cid}]\nhash = {efmi_geometry.crc32c(blobs[mesh]):08x}\n$\\EFMIv1\\component_id = {cid}\n{run}\n[CommandListBones{cid}]\n'
                    f'$pool_mergedskeleton_component_vertexgroupoffsets[{cid}] = {cid}\n$pool_mergedskeleton_component_vertexgroupcounts[{cid}] = 1\n')
        ini += ('[Constants]\nglobal $bare = 0\n[CommandListDraw]\nif $\\EFMIv1\\component_id == 1\nib = ResourceIB\nvb0 = ResourceVB\nvb2 = ResourceSkin\ndrawindexed = 3, 0, 0\nendif\n'
                '[ResourceIB]\nformat = R16_UINT\nfilename = coat.ib\n[ResourceVB]\nstride = 12\nfilename = coat.vb\n[ResourceSkin]\nstride = 16\nfilename = coat.sk\n')
        # The coat's vertices are the body bone's, 0.
        files = {'mod.ini': ini.encode(), 'coat.ib': blobs['Coat'], 'coat.vb': struct.pack('<9f', *range(9)), 'coat.sk': struct.pack('<4H4H', 65535, 0, 0, 0, 0, 0, 0, 0)*3}
        with tempfile.TemporaryDirectory() as folder:
            for name, data in files.items():(Path(folder)/name).write_bytes(data)
            mod = efmi_mod.load_mod(folder); read_blob = lambda r: blobs[r['file']]
            rows, hidden, meshes = import_outfit.match_components(mod, source, palette, read_blob, mod.defaults)
            bones = import_outfit.bone_sources(mod.components, meshes, rows, {})
            coat = import_outfit.geometries(mod, rows, mod.components, source, palette, read_blob, {10, 11}, bones)[1].replacement
        self.assertEqual((hidden, meshes, [b['source_transform_id'] for b in coat.extra_bones]), (set(), {1: 'Coat'}, [10]))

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
            mod = efmi_mod.load_mod(folder); mod.worn = efmi_geometry.own_meshes(mod, mod.components)
            rows, _, meshes = import_outfit.match_components(mod, source, palette, lambda r: blobs[r['file']], {})
            bones = import_outfit.bone_sources(mod.components, meshes, rows, {})
            def held(mod):
                skirt = import_outfit.geometries(mod, rows, mod.components, source, palette, lambda r: blobs[r['file']], {10, 11, 12, 20, 21}, bones)[1].replacement
                names = [12, *(b['source_transform_id'] for b in skirt.extra_bones)]
                weights, ids = array('f', skirt.channels[12]), array('I', skirt.channels[13])
                return [{names[b]: round(w, 2) for b, w in zip(ids[i:i+4], weights[i:i+4]) if w} for i in range(0, 12, 4)]
            self.assertEqual(held(mod), [{12: 1.0}, {12: .5, 10: .5}, {12: .5, 11: .5}])
            # Bones hung in the cloth hold the skirt themselves.
            hung = dataclasses.replace(mod, hung={3: dict(source_transform_id=20), 4: dict(source_transform_id=21)})
            self.assertEqual(held(hung), [{12: 1.0}, {12: .5, 20: .5}, {12: .5, 21: .5}])
            # One that hangs leaves the other to the body, also where only the skirt is known.
            self.assertEqual(held(dataclasses.replace(hung, hung={3: dict(source_transform_id=20)})), [{12: 1.0}, {12: .5, 20: .5}, {12: .5, 11: .5}])
            self.assertEqual(held(dataclasses.replace(mod, worn={})), [{12: 1.0}]*3)

    def test_a_skirt_alone_follows_the_body_bones_of_its_seam_and_a_place_without_weight_names_no_bone(self):
        mod = SimpleNamespace(merged_skeleton=True, bones_count=3, custom_shaders={'CustomShaderSkirt': 'compute'}, skeleton={0: (0, 2)})
        elements = dict(POSITION0=(np.float32([0, 1, 0, 0, 0, 0]), ''), BLENDWEIGHTS0=(np.uint16([32768, 32767, 0, 0, 65535, 0, 0, 0]), ''),
                        BLENDINDICES0=(np.uint32([1, 2, 0xffffffff, 0, 2, 0xffffffff, 0, 0]), 'R32G32B32A32_UINT'))
        points, ids, weights = efmi_geometry.skinned_vertices(elements)
        self.assertEqual(ids.tolist(), [[1, 2, 0, 0], [2, 0, 0, 0]])
        self.assertEqual(efmi_geometry.followed_bones(mod, [(points, ids, weights)], {2}), {2: {1: 1.0}})
        del elements['BLENDWEIGHTS0']
        self.assertEqual(efmi_geometry.skinned_vertices(elements)[2].tolist(), [[1, 0, 0, 0]]*2)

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

    def test_a_panel_that_stands_out_or_has_no_length_is_no_skirt(self):
        for out in ((0, .3, .5), (0, .3, 0)):
            rig, cloth, [made] = self.skirted('mod_a', out=out)
            self.assertEqual((made, len(rig['nodes']), cloth['teams']), ({}, 6, []))

    def test_a_skirt_all_round_is_joined_round_the_body_and_an_ornament_that_does_not_hang_leaves_it_swinging(self):
        rig, cloth, _ = self.skirted(); nodes = rig['nodes']; n = 8; angle = np.arange(n)*2*np.pi/n
        ring = np.stack([.2*np.sin(angle), 0*angle, .2*np.cos(angle)], 1)
        # A panel's hinge half on the hips, its tip, and the seam it shares with the next; then an ornament on no body bone.
        points = np.concatenate([ring+[0, 1, 0], ring+[0, .6, 0], (ring+np.roll(ring, -1, 0))/2+[0, .7, 0], [[0, 2, 0]]])
        own = 10+np.arange(n); half, full = np.full((n, 2), .5), np.tile([1., 0], (n, 1))
        ids = np.concatenate([np.stack([own*0+1, own], 1), np.stack([own, own], 1), np.stack([own, np.roll(own, -1)], 1), [[30, 0]]])
        found = outfit_cloth.panels([(points, ids, np.concatenate([half, full, half, [[1., 0]]]))], {*own.tolist(), 30})
        slots = dict(leftUpperLeg=2, leftLowerLeg=3, rightUpperLeg=4, rightLowerLeg=5)
        made = outfit_cloth.hang(found, 'mod_ribbon', rig, slots, {1: np.linalg.inv(outfit_cloth.world(nodes)[1])}, cloth)
        [team] = cloth['teams']; order = [int(b.rsplit('_', 1)[1])-10 for b in team['rootBones']]
        self.assertEqual((set(made), team['overrides']['connectionMode']), (set(own.tolist()), 'SequentialLoopMesh'))
        self.assertEqual({(b-a) % n for a, b in zip(order, order[1:]+order[:1])}, {1})
        # The solver tells what a cloth is by its name.
        self.assertNotIn('ribbon', team['name'])

    def test_a_flap_on_one_side_is_pushed_by_that_thigh_alone(self):
        rig, cloth, _ = self.skirted(); nodes = rig['nodes']
        found = {7: outfit_cloth.Panel(1, np.array([.15, 1, 0]), np.array([.25, .6, 0]), set())}
        outfit_cloth.hang(found, 'mod_a', rig, dict(leftUpperLeg=2, leftLowerLeg=3, rightUpperLeg=4, rightLowerLeg=5), {1: np.linalg.inv(outfit_cloth.world(nodes)[1])}, cloth)
        [thigh] = [cloth['colliders'][i] for i in cloth['teams'][0]['collider']['colliders']]
        # It clears the whole flap, whose upper end is the nearer.
        self.assertEqual((thigh['bone'], thigh['size'][0]), ('L', .045))

    def test_taking_off_one_of_two_skirts_leaves_the_other_and_another_package_takes_it_on(self):
        def ordered(rig, cloth):
            for d in cloth['ribbonDrivers']:d['drivenSetups'].sort(key=lambda r: r['driven'])
            return rig, dict(cloth, attachmentRebinds=sorted(cloth['attachmentRebinds'], key=lambda r: r['chain'][0]['bone']))
        rig, cloth, _ = self.skirted('mod_a', 'mod_b'); alone = self.skirted('mod_b')
        for c in (cloth, alone[1]):c['teams'].insert(0, dict(name='unused', enabled=False, rootBones=[], collider=dict(colliders=[])))
        worn = copy.deepcopy((rig, cloth))
        self.assertTrue(outfit_compose.remove_chains(rig, cloth, 'mod_a'))
        self.assertEqual(ordered(rig, cloth), ordered(*alone[:2]))
        # The other package has a bone more before the skirt's.
        tail = [(1, 'Root/Hips/Tail', [0, 0, -.1])]; rig, cloth, _ = self.skirted(extra=tail)
        outfit_compose.graft_chains(rig, cloth, *worn, 'mod_b')
        self.assertEqual(ordered(rig, cloth), ordered(*self.skirted('mod_b', extra=tail)[:2]))

    def matched(self, draws, ini, programs=None, groups=None):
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
            for name, fill in (('hat.dds', 9), ('first.dds', 8), ('0111aaaa-3-0-DiffuseMap.dds', 7)):
                (Path(folder)/name).write_bytes(b'DDS '+bytes(header)+struct.pack('<5I', 28, 3, 0, 1, 0)+bytes([fill])*16)
            (Path(folder)/'cut.dds').write_bytes((Path(folder)/'hat.dds').read_bytes()[:-1])
            mod, meshes = efmi_mod.load_mod(folder), dict(enumerate(draws))
            components = import_outfit.evaluate(mod, source, meshes, {}, mod.components, table=programs)
            rows, assigned, warnings = import_outfit.match_textures(mod, source, read_blob, set(), meshes, {}, {}, components, groups, programs or {})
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

    def test_a_map_handed_to_an_effect_is_no_texture_of_the_template_by_its_file_s_name_either(self):
        ini = ('[CommandListDraw]\nResource\\RabbitFX\\GlowMap = ref ResourceHat\nrun = CommandList\\RabbitFX\\Run\ndrawindexed = 3, 0, 0\n[ResourceHat]\nfilename = 0111aaaa-3-0-DiffuseMap.dds\n')
        self.assertEqual(self.matched({'Hat': {'_BaseMap': 1}}, ini), ({}, ['external_namespace:0111aaaa-3-0-DiffuseMap.dds']))

    def test_a_texture_cut_short_leaves_the_template_s_and_the_rest_of_the_mod(self):
        ini = ('[CommandListDraw]\nResource\\RabbitFX\\Diffuse = ref ResourceCut\nResource\\RabbitFX\\LightMap = ref ResourceHat\nrun = CommandList\\RabbitFX\\SetTextures\n'
               'drawindexed = 3, 0, 0\n[ResourceHat]\nfilename = hat.dds\n[ResourceCut]\nfilename = cut.dds\n')
        self.assertEqual(self.matched({'Hat': {'_BaseMap': 1, '_MetallicGlossMap': 2}}, ini), ({('Hat', None): [('Hat', '_MetallicGlossMap')]}, ['texture_unsupported:cut.dds']))

    def test_a_role_a_map_has_in_one_part_is_not_its_role_in_another(self):
        ini = '[CommandListDraw]\ndrawindexed = 3, 0, 0\n[ResourceHat]\nfilename = hat.dds\n[ResourceFirst]\nfilename = first.dds\n'
        own = {'_BaseMap': 1, '_MetallicGlossMap': 2}
        first, second = ('Hat', (0, 0)), ('Hat', (0, 1))
        for groups, expected in (([{'ps-t70': 'hat.dds'}, {'ps-t0': 'hat.dds', 'ps-t70': 'first.dds'}], {first: [('Hat', '_BaseMap')], second: [('Hat', '_BaseMap')]}),
                                 ([{'ps-t70': 'hat.dds'}, {'ps-t71': 'hat.dds'}], {first: [('Hat', '_BaseMap')], second: [('Hat', '_MetallicGlossMap')]})):
            with self.subTest(groups):self.assertEqual(self.matched({'Hat': own}, ini, groups={0: groups}), (expected, []))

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
        # A program is given what the mod binds for it alone.
        for d in draws:d.pop('cutout', None); d.pop('glow', None)
        self.assertEqual(import_outfit.draw_effects(source, graph, [('outfit:mod/New', 'lace', {'lit|rabbitfx:cutout': 'fx.dds'})], texture, put, lambda d: 'lit' if d['pass_name'] == 'ForwardLit' else 'depth'), {'fx.dds'})
        self.assertEqual(['cutout' in d for d in draws], [False, True, False])
        # A draw whose stencil test leaves the mask no bit stays whole, with all of the part.
        draws[0]['native_state'] = state(6.); draws[0]['native_state']['fields']['stencilReadMask'] = 24.
        before = copy.deepcopy(draws)
        self.assertEqual(import_outfit.draw_effects(source, graph, parts[:1], texture, put), {'glow.dds'})
        self.assertEqual([(d['native_state'], d.get('cutout')) for d in draws], [(d['native_state'], d.get('cutout')) for d in before])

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
        # A line before the test decides it too.
        assigned = ini.replace('{lace}', 'Component1_HideLace]\nhash = 1111aaaa').replace('{skip}', '$bare = 0\n'+switched)
        # A lower level of another part has a hash of its own.
        lower = ini.replace('{lace}', 'Component1_LOD1]\nhash = 2222bbbb').replace('{skip}', 'handling = skip')
        def hides(ini, bare):
            with tempfile.TemporaryDirectory() as folder:
                (Path(folder)/'mod.ini').write_text(ini, encoding='utf-8')
                rows, hidden, _ = import_outfit.match_components(efmi_mod.load_mod(folder), source, dict(meshes=[dict(mesh=d['mesh']) for d in source['draws']]), lambda r: blobs[r['file']], {'$bare': bare})
            return hidden, {m: b for m, b in import_outfit.hidden_blocks(rows).items() if m not in hidden}
        for text in (assigned, lower):self.assertEqual(hides(text, 1.), ({'Body'}, {}))
        for lace in ('Component1_HideLace]\nhash = 1111aaaa', 'Component2]\nhash = %08x' % efmi_geometry.crc32c(blobs['Lace'])):
            for skip, bare, expected in (('handling = skip', 0, {'Body', 'Lace'}), (switched, 0, {'Body'}), (switched, 1, {'Body', 'Lace'})):
                with self.subTest(lace=lace, skip=skip, bare=bare), tempfile.TemporaryDirectory() as folder:
                    (Path(folder)/'mod.ini').write_text(ini.replace('{lace}', lace).replace('{skip}', skip), encoding='utf-8')
                    mod = efmi_mod.load_mod(folder)
                    _, hidden, _ = import_outfit.match_components(mod, source, dict(meshes=[dict(mesh='Body'), dict(mesh='Lace')]), lambda r: blobs[r['file']],
                                                                     {'$bare': float(bare)})
                    self.assertEqual(hidden, expected)
        # Of a mesh of two submeshes only the one it counts goes.
        blobs['Ring'] = bytes(24)
        source['draws'].append(dict(source['draws'][1], index_count=12, indices=dict(file='Ring')))
        self.assertEqual(hides(ini.replace('{lace}', 'Component2]\nhash = 2222bbbb').replace('{skip}', 'handling = skip').replace('_Component1]', '_Component3]'), 0.), ({'Body'}, {'Lace': {'Lace'}}))

    def test_a_switched_texture_fits_the_pass_that_kept_the_template_s_and_leaves_the_part_the_mod_did_not_paint(self):
        def draw(mesh, block, pass_name, file, size):
            return dict(mesh=mesh, material='M', pass_name=pass_name, indices=dict(file=block),
                        resources=[dict(set=1, binding=2, names=['_BaseMap'], file=file, texture=dict(rd_format_name='F', width=size, height=size, mip_count=1))])
        own = [draw('Body', 'own', p, 'skin', 4) for p in ('PreGBuffer', 'ForwardLit')]
        clone = [draw('New', 'neck', 'ForwardLit', 'skin', 4), draw('New', 'arms', 'PreGBuffer', 'skin', 4), draw('New', 'arms', 'ForwardLit', 'painted', 8)]
        source = dict(draws=own+clone); graph = dict(passes=[dict(texture_bindings={'draw:3:separate_images:1:2': 'shared'})])
        blobs = {'skin': bytes(16), 'painted': bytes([1])*64, 'other': bytes([2])*64}
        def blob(name, size):return outfit_compose.TextureBlob(blobs[name], size, size, 'F', [dict(offset=0, size=len(blobs[name]))])
        def switched(default, variant):return import_outfit.variant_blocks(source, graph, 'Body', 'New', '_BaseMap', None, lambda r: blobs[r['file']], default, variant)
        # One of another size takes no place, so the depth pass keeps its own.
        self.assertEqual(switched(blob('painted', 8), blob('skin', 4)), ['arms'])
        self.assertEqual(source['draws'][3]['resources'][0]['file'], 'skin')
        self.assertEqual(switched(blob('painted', 8), blob('other', 8)), ['arms'])
        self.assertEqual([d['resources'][0]['file'] for d in source['draws']], ['skin', 'skin', 'skin', 'painted', 'painted'])
        self.assertEqual(graph['passes'][0]['texture_bindings'], {})
        # A switch of one part's texture leaves another's, and the template's.
        source['draws'].append(draw('New', 'torso', 'ForwardLit', 'other', 8))
        self.assertEqual([switched(blob(name, size), blob(name, size)) for name, size in (('painted', 8), ('other', 8), ('skin', 4))], [['arms'], ['torso'], ['neck']])

    def test_a_part_only_an_effect_changes_is_drawn_as_the_mod_s(self):
        blobs = {'indices': struct.pack('<3H', 0, 1, 2), 'positions': struct.pack('<9f', *range(9)), 'uvs': struct.pack('<6f', *range(6))}
        source = dict(draws=[dict(mesh='Body', material='M', pass_name='ForwardLit', index_component_bytes=2, index_count=3, vertex_count=3, indices=dict(file='indices'), resources=[],
                                  attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT'), dict(source_channel=4, file='uvs', stride=8, format='R32G32_SFLOAT')])])
        ini = (f'[TextureOverrideBody]\nhash = {efmi_geometry.crc32c(blobs["indices"]):08x}\nhandling = skip\nib = ResourceIB\nvb0 = ResourceVB\n{{glow}}drawindexed = 3, 0, 0\n'
               '[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n[ResourceVB]\nstride = 12\nfilename = body.vb\n[ResourceGlow]\nfilename = glow.dds\n')
        for glow in ('', 'Resource\\RabbitFX\\GlowMap = ref ResourceGlow\nrun = CommandList\\RabbitFX\\Run\n'):
            with self.subTest(glow=glow), tempfile.TemporaryDirectory() as folder:
                for name, data in (('mod.ini', ini.format(glow=glow).encode()), ('body.ib', blobs['indices']), ('body.vb', blobs['positions']), ('glow.dds', b'')):(Path(folder)/name).write_bytes(data)
                mod = efmi_mod.load_mod(folder); [component] = mod.components.values()
                result = efmi_geometry.component_geometry(mod, component, 'Body', source, dict(meshes=[dict(mesh='Body', bones=[])]), lambda r: blobs[r['file']], set(), {})
                self.assertEqual(result and (result.group_textures, result.replacement.channels[4]), ([{'rabbitfx:glow:1': 'glow.dds'}], blobs['uvs']) if glow else None)

    def test_a_part_whose_second_uvs_alone_changed_is_the_mod_s(self):
        blobs = {'indices': struct.pack('<3H', 0, 1, 2), 'positions': struct.pack('<9f', *range(9)), 'uvs': struct.pack('<6f', *range(6)), 'uvs1': struct.pack('<6f', *range(6, 12))}
        source = dict(draws=[dict(mesh='Body', material='M', pass_name='ForwardLit', index_component_bytes=2, index_count=3, vertex_count=3, indices=dict(file='indices'), resources=[],
                                  attributes=[dict(source_channel=c, file=f, stride=w, format=fmt) for c, f, w, fmt in
                                              ((0, 'positions', 12, 'R32G32B32_SFLOAT'), (4, 'uvs', 8, 'R32G32_SFLOAT'), (5, 'uvs1', 8, 'R32G32_SFLOAT'))])])
        ini = (f'[TextureOverrideBody]\nhash = {efmi_geometry.crc32c(blobs["indices"]):08x}\nhandling = skip\nib = ResourceIB\nvb0 = ResourceVB\nvb1 = ResourceUV\ndrawindexed = 3, 0, 0\n'
               '[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n[ResourceVB]\nstride = 12\nfilename = body.vb\n[ResourceUV]\nstride = 16\nfilename = body.uv\n')
        for second, changed in ((range(6, 12), False), ([0.5]*6, True)):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as folder:
                uv = np.hstack([np.float32([[0, 1], [2, 3], [4, 5]]), np.float32([*second]).reshape(3, 2)]).tobytes()
                for name, data in (('mod.ini', ini.encode()), ('body.ib', blobs['indices']), ('body.vb', blobs['positions']), ('body.uv', uv)):(Path(folder)/name).write_bytes(data)
                mod = efmi_mod.load_mod(folder); [component] = mod.components.values()
                result = efmi_geometry.component_geometry(mod, component, 'Body', source, dict(meshes=[dict(mesh='Body', bones=[])]), lambda r: blobs[r['file']], set(), {})
                self.assertEqual(result and result.replacement.channels[5], struct.pack('<6f', *second) if changed else None)

    def test_only_the_resources_of_a_file_tell_its_stride(self):
        mod = SimpleNamespace(custom_shaders={'CustomShaderMove': 'geometry'}, sections=[efmi_mod.Section('ResourceBase', [efmi_mod.Entry('stride', '12'), efmi_mod.Entry('filename', 'body.vb')]),
                                                                                         efmi_mod.Section('Metadata', [efmi_mod.Entry('filename', 'body.vb')])])
        component = SimpleNamespace(id=0, deform=dict(writers=['CustomShaderMove']), shape_keys={})
        stream = SimpleNamespace(rw=True, resource='ResourceOut', base_file='body.vb', stride=12)
        self.assertEqual(efmi_geometry.stream_file(mod, component, stream, []), 'body.vb')

    def test_an_effect_on_both_sides_of_a_shell_leaves_each_its_normals(self):
        def words(z):return mesh_codec.encode_tbn(np.outer([0., 0., z], np.ones(3)), np.outer([1., 0., 0.], np.ones(3)), np.ones(3))
        blobs = {'indices': struct.pack('<6H', 0, 1, 2, 3, 5, 4), 'positions': struct.pack('<9f', 0, 0, 0, 1, 0, 0, 0, 1, 0)*2, 'uvs': struct.pack('<6f', 0, 0, 1, 0, 0, 1)*2,
                 'words': np.concatenate([words(1), words(-1)]).tobytes()}
        self.assertNotEqual(blobs['words'][:12], blobs['words'][12:])
        source = dict(draws=[dict(mesh='Body', material='M', pass_name='CharacterOutline', index_component_bytes=2, index_count=6, vertex_count=6, indices=dict(file='indices'), resources=[], attributes=[
            dict(source_channel=c, file=f, stride=s, format=fmt) for c, f, s, fmt in ((0, 'positions', 12, 'R32G32B32_SFLOAT'), (1, 'words', 4, 'R32_SFLOAT'), (4, 'uvs', 8, 'R32G32_SFLOAT'))])])
        ini = (f'[TextureOverrideBody]\nhash = {efmi_geometry.crc32c(blobs["indices"]):08x}\nhandling = skip\nib = ResourceIB\nvb0 = ResourceVB\nvb1 = ResourceUV\n'
               'Resource\\RabbitFX\\GlowMap = ref ResourceGlow\nrun = CommandList\\RabbitFX\\Run\ndrawindexed = 6, 0, 0\n[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n'
               '[ResourceVB]\nstride = 12\nfilename = body.vb\n[ResourceUV]\nstride = 8\nfilename = body.uv\n[ResourceGlow]\nfilename = glow.dds\n')
        with tempfile.TemporaryDirectory() as folder:
            for name, data in (('mod.ini', ini.encode()), ('body.ib', blobs['indices']), ('body.vb', blobs['positions']), ('body.uv', blobs['uvs']), ('glow.dds', b'')):(Path(folder)/name).write_bytes(data)
            mod = efmi_mod.load_mod(folder); [component] = mod.components.values()
            result = efmi_geometry.component_geometry(mod, component, 'Body', source, dict(meshes=[dict(mesh='Body', bones=[])]), lambda r: blobs[r['file']], set(), {})
        self.assertEqual(result.replacement.channels[1], blobs['words'])


class EffectDrawTests(unittest.TestCase):
    """A package whose mesh Body has, between its own draw and Hat's, one of a material effect with a vertex channel and a texture of its own."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.root, self.mod = Path(folder.name)/'package', Path(folder.name)/'mod'; self.mod.mkdir()
        def image(name, binding, side):
            return dict(set=1, binding=binding, category='separate_images', names=[name], file=name, texture=dict(name=name, width=side, height=side, mip_count=1, rd_format_name='R8G8B8A8_UNORM',
                        mips=[dict(level=0, width=side, height=side, offset=0, size=4*side*side)]))
        def draw(mesh):
            return dict(mesh=mesh, material='M', pass_name='ForwardLit', queue=2000, index_component_bytes=2, index_count=3, vertex_count=3, indices=dict(file=mesh+'.idx'), resources=[image('_BaseMap', 1, 4)],
                        attributes=[dict(source_channel=0, file='positions', stride=12, format='R32G32B32_SFLOAT')])
        effect = dict(draw('Body'), material_effect='melts'); effect['resources'].append(image('_DissolveTex', 2, 2)); effect['attributes'].append(dict(source_channel=5, file='uv1', stride=8, format='R32G32_SFLOAT'))
        self.draws = [draw('Body'), effect, draw('Hat')]
        documents = dict(native={k: dict(file=k+'.json') for k in ('source', 'graph', 'presentation', 'actor_archive')}, source=dict(draws=self.draws), rig=dict(nodes=[]), actor_archive=dict(rig=dict(file='rig.json')),
                         graph=dict(passes=[dict(id='main', draws=[0, 1, 2])], sampler_overrides={}, frame_inputs=dict(visible_draws=[0, 1, 2], overrides=[], state_overrides=[])),
                         presentation=dict(animation=dict(palette_contract=dict(file='palette.json')), appearances=[dict(id='default', name='Default')]), palette=dict(meshes=[dict(mesh=m, bones=[]) for m in ('Body', 'Hat')]))
        self.files = {'Body.idx': struct.pack('<3H', 0, 1, 2), 'Hat.idx': struct.pack('<3H', 2, 1, 0), 'positions': struct.pack('<9f', *range(9)), 'uv1': struct.pack('<6f', *range(6)), '_BaseMap': bytes([1])*64, '_DissolveTex': bytes([2])*16,
                      **{k+'.json': json.dumps(d).encode() for k, d in documents.items()}}
        (self.root/'provenance').mkdir(parents=True)
        for name, data in self.files.items():(self.root/name).write_bytes(data)
        self.package = SimpleNamespace(id='someone', version='1', root=self.root, overlay=self.root, native_ref=dict(file='native.json'))
        header = bytearray(124); struct.pack_into('<7I', header, 0, 124, 0x100f, 2, 2, 8, 0, 1); struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
        (self.mod/'new.dds').write_bytes(b'DDS '+bytes(header)+struct.pack('<5I', 28, 3, 0, 1, 0)+bytes([9])*16)

    def worn(self, source):
        """The outfit's one draw: (its place, vertex channels, texture -> its first byte); the package's own draws are as they were."""
        self.assertEqual(source['draws'][:3], self.draws)
        [(n, d)] = [(n, d) for n, d in enumerate(source['draws']) if d['mesh'].startswith('outfit:')]
        return n, [a['source_channel'] for a in d['attributes']], {r['names'][0]: (self.root/r['file']).read_bytes()[0] for r in d['resources']}

    def test_a_mod_is_fitted_to_the_mesh_s_own_draw_beside_that_of_an_effect(self):
        ini = (f'[TextureOverrideBody]\nhash = {efmi_geometry.crc32c(self.files["Body.idx"]):08x}\nhandling = skip\n{{buffers}}ps-t9 = ResourceNew\ndrawindexed = 3, 0, 0\n[ResourceNew]\nfilename = new.dds\n'
               '[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n[ResourceVB]\nstride = 12\nfilename = body.vb\n')
        (self.mod/'body.ib').write_bytes(self.files['Hat.idx']); (self.mod/'body.vb').write_bytes(struct.pack('<9f', *range(1, 10)))
        for buffers in ('ib = ResourceIB\nvb0 = ResourceVB\n', ''):
            with self.subTest(buffers=buffers):
                for name in ('source.json', 'graph.json', 'presentation.json', 'palette.json'):(self.root/name).write_bytes(self.files[name])
                (self.mod/'mod.ini').write_text(ini.format(buffers=buffers), encoding='utf-8')
                import_outfit.import_outfit(self.package, self.mod)
                source, graph = (json.loads((self.root/name).read_bytes()) for name in ('source.json', 'graph.json'))
                self.assertEqual(self.worn(source), (3, [0], {'_BaseMap': 9}))
                self.assertEqual((sorted(graph['passes'][0]['draws']), graph['frame_inputs']['visible_draws']), ([0, 1, 2, 3], [0, 1, 2, 3]))

    def test_new_indices_over_the_game_s_positions_are_reported_as_left_out(self):
        (self.mod/'mod.ini').write_text(f'[TextureOverrideBody]\nhash = {efmi_geometry.crc32c(self.files["Body.idx"]):08x}\nhandling = skip\nib = ResourceIB\nps-t9 = ResourceNew\ndrawindexed = 3, 0, 0\n'
                                        '[ResourceNew]\nfilename = new.dds\n[ResourceIB]\nformat = R16_UINT\nfilename = body.ib\n', encoding='utf-8')
        (self.mod/'body.ib').write_bytes(self.files['Hat.idx'])
        self.assertEqual(import_outfit.import_outfit(self.package, self.mod)['warnings'], ['geometry_not_applied:TextureOverrideBody'])

    def test_an_eff_part_is_fitted_to_the_mesh_s_own_draw_beside_that_of_an_effect(self):
        texture = eff_mod.Texture(self.mod/'new.dds', True)
        part = eff_mod.Part('part', None, eff_mod.Material('M', {'_BaseMap': texture}), 0, '1')
        mod = SimpleNamespace(root=self.mod, id='mod', warnings=[], defaults={}, switches=[], textures={'new': texture}, replaces=[SimpleNamespace(target_asset='Body', skip=False, parts=[part])])
        mesh = eff_mod.EffMesh(3, {0: eff_mod.Channel(0, 3, struct.pack('<9f', *range(1, 10)))}, [np.uint32([0, 1, 2])], [], [], 0)
        work = import_outfit.Copy(self.package)
        with mock.patch.object(eff_mod, 'read_mesh', lambda path: mesh):import_outfit.compose_eff(mod, work, None)
        self.assertEqual(self.worn(work.source), (3, [0], {'_BaseMap': 9}))

    def test_every_eff_replacement_of_one_mesh_is_drawn(self):
        part = lambda n: eff_mod.Part(n, None, None, 0, '1')
        replace = lambda skip, *parts: SimpleNamespace(target_asset='Body', skip=skip, parts=[*map(part, parts)])
        mod = SimpleNamespace(root=self.mod, id='mod', warnings=[], defaults={}, switches=[], textures={}, replaces=[replace(False, 'a'), replace(True), replace(False, 'b')])
        mesh = eff_mod.EffMesh(3, {0: eff_mod.Channel(0, 3, struct.pack('<9f', *range(1, 10)))}, [np.uint32([0, 1, 2])], [], [], 0)
        with mock.patch.object(eff_mod, 'read_mesh', lambda path: mesh):
            work = import_outfit.Copy(self.package); _, _, hidden, _ = import_outfit.compose_eff(mod, work, None)
            self.assertEqual((hidden, sum(d['mesh'].startswith('outfit:') for d in work.source['draws'])), (set(), 2))
            with mock.patch.object(efmi_geometry, 'MAX_INDICES', 5), self.assertRaisesRegex(ValueError, '^geometry_too_large:Body$'):
                import_outfit.compose_eff(mod, import_outfit.Copy(self.package), None)

    def test_a_document_named_outside_the_package_is_not_written(self):
        work = import_outfit.Copy(self.package)
        with self.assertRaisesRegex(ValueError, 'escaping_path'):work.write(str(self.mod/'rig.json'), {})
        self.assertFalse((self.mod/'rig.json').exists())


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
        if like is not None and self.blobs.get(like['file']) == raw:return dict(file=like['file'])
        self.blobs[name] = raw
        return dict(file=name)

    def dressed(self, asset, floats={}, keywords={}):
        """(the draws of a part of Dress in the game material `asset`, their constants and states in force, the clone's shadow casters, its Look)."""
        read = lambda r: self.blobs[r['file']]
        look = material_look.look(self.source, self.graph, 'Dress', eff_mod.Material(asset, {}, floats, keywords), read)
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
        # A factor of zero is one too.
        self.setUp(); self.assertEqual(self.dressed('Glass', {'_DstBlend': 0.})[2][0]['blend']['rtBlend0']['destBlend'], 0.)

    def test_a_feature_is_off_too_where_the_game_leaves_its_map_to_a_plain_colour(self):
        coat = self.source['draws'][2]['resources'][2]; del coat['file'], coat['texture']
        self.graph['passes'][0]['texture_bindings'] = {'draw:2:separate_images:1:2': 'white-texture2D'}
        [draw], _, _, _, _ = self.dressed('Glass')
        coat = next(r for r in draw['resources'] if r['names'] == ['_ClearCoatMask'])
        self.assertEqual((self.blobs[coat['file']], coat['texture']['rd_format_name'], [k for k in self.graph['passes'][0]['texture_bindings'] if k.startswith('draw:3:')]), (bytes(64), 'R8G8B8A8_UNORM', []))

    def test_an_outfit_takes_no_draw_of_an_effect_and_leaves_the_mesh_its_own(self):
        plain = copy.deepcopy(self.source['draws'][0]); self.source['draws'].insert(1, dict(plain, material_effect='melts')); passes = self.graph['passes']
        passes[0]['draws'].append(3); passes[1]['geometry'].append(dict(copy.deepcopy(passes[1]['geometry'][0]), source_draw=1))
        draws, _, _, casters, _ = self.dressed('Gem')
        self.assertEqual(([d.get('material_effect') for d in draws], [c.get('source_draw') for c in casters]), ([None], [None]))
        outfit_compose.remove_draws(self.source, self.graph, lambda d: d['mesh'] == 'Hem' or d is self.source['draws'][0])
        kept = next(c for c in passes[1]['geometry'] if 'source_draw' in c)
        self.assertEqual((kept['source_draw'], self.source['draws'][0]['material_effect']), (0, 'melts'))

    def test_an_outfit_moves_to_a_package_with_new_effects_and_is_made_again_for_one_that_lights_the_mesh_otherwise(self):
        """What is lit otherwise: another pass that the mesh casts a shadow in, or another texture or sampler for its draw."""
        self.graph['passes'][0]['texture_bindings'] = {'draw:0:separate_images:1:7': 'white'}; self.graph['passes'][0]['sampler_overrides'] = {'draw:0:0:6': dict(mag_filter='nearest')}
        fresh = [copy.deepcopy(d) for d in (self.source, self.graph, self.palette)]; packs = [dict(appearances=[dict(id='default')]) for _ in range(2)]
        self.dressed('Coat'); packs[0]['appearances'].append(dict(id='mod', kind='imported')); old = self.source, self.graph, self.palette, packs[0]
        def grafted(change):
            source, graph, palette = copy.deepcopy(fresh); change(source, graph['passes'])
            outfit_compose.graft_appearance(source, graph, palette, copy.deepcopy(packs[1]), old, 'mod', None, None); return source, graph
        def effect(source, passes):
            source['draws'].append(dict(copy.deepcopy(source['draws'][0]), material_effect='melts')); passes[0]['draws'].append(3)
            passes[0]['texture_bindings']['draw:3:separate_images:1:7'] = 'noise'; passes[1]['geometry'].append(dict(copy.deepcopy(passes[1]['geometry'][0]), source_draw=3))
        source, graph = grafted(effect); [n] = [n for n, d in enumerate(source['draws']) if d['mesh'].startswith('outfit:')]
        self.assertEqual((n, graph['passes'][0]['texture_bindings'][f'draw:{n}:separate_images:1:7'], [e['mesh'] for e in graph['passes'][1]['geometry']]), (4, 'white', ['Dress', 'Dress', 'outfit:mod/Dress']))
        for name, change in dict(caster=lambda _, passes: passes.append(dict(copy.deepcopy(passes[1]), id='lamp')), texture=lambda _, passes: passes[0]['texture_bindings'].update({'draw:0:separate_images:1:7': 'lamp'}),
                                 sampler=lambda _, passes: passes[0]['sampler_overrides']['draw:0:0:6'].update(mag_filter='linear')).items():
            with self.subTest(name), self.assertRaisesRegex(ValueError, '^template_changed:Dress$'):grafted(change)

    def test_a_part_in_a_borrowed_material_casts_one_shadow_in_that_material_s_textures(self):
        casters = self.graph['passes'][1]['geometry']; casters.append(dict(copy.deepcopy(casters[0]), material='Lace'))
        look = material_look.Look('Hem', frozenset({'Plain'}))
        new = outfit_compose.TextureBlob(bytes([5])*64, 4, 4, 'R8G8B8A8_UNORM', [dict(level=0, width=4, height=4, offset=0, size=64)])
        group = outfit_compose.SegmentGroup(self.blobs['part.idx'], 2, {('Plain', '_BaseMap'): new}, materials=look.materials, draws='Hem', casts=True)
        outfit_compose.clone_mesh(self.source, self.graph, self.palette, dict(appearances=[]), self.put, lambda r: self.blobs[r['file']], 'Dress',
                                  [outfit_compose.GeometryReplacement('Dress', None, 3, {0: bytes(36)}, [group])], 'mod')
        [caster] = [e for e in casters if e['mesh'] == 'outfit:mod/Dress']
        self.assertEqual(self.blobs[next(r['file'] for r in caster['resources'] if r['names'] == ['_BaseMap'])], new.data)

    def test_two_parts_over_the_same_triangles_are_each_drawn_at_their_own_values(self):
        for raw in (self.blobs['part.idx'], struct.pack('<6H', 0, 1, 2, 2, 1, 0)):
            with self.subTest(indices=len(raw)//2):
                self.setUp()
                groups = [outfit_compose.SegmentGroup(raw, 2, {}, condition=when) for when in (None, {'c': [1]}, {'c': [2]})]
                clone = outfit_compose.clone_mesh(self.source, self.graph, self.palette, dict(appearances=[]), lambda data, name, like=None: self.put(data, data.hex()), lambda r: self.blobs[r['file']], 'Dress',
                                                  [outfit_compose.GeometryReplacement('Dress', None, 3, {0: bytes(36)}, groups)], 'mod')
                self.assertEqual([(s['indices'], s['visible_when']) for s in clone['segments']], [(clone['blocks'][0][1], {'c': [1]}), (clone['blocks'][0][2], {'c': [2]})])
                def triangles(block):
                    found = [struct.unpack_from('<3H', self.blobs[block], n) for n in range(0, len(raw), 6)]
                    return sorted(min(t[n:]+t[:n] for n in range(3)) for t in found)
                self.assertEqual([triangles(b) for b in clone['blocks'][0]], [triangles(clone['blocks'][0][0])]*3)

    def test_a_layer_over_the_material_that_the_part_has_no_channels_for_is_left_out(self):
        draws = self.source['draws']; draws.append(dict(copy.deepcopy(draws[1]), material='Lace')); self.graph['passes'][0]['draws'].append(3)
        draws[3]['attributes'].append(dict(source_channel=3, file='positions', stride=4, format='B4'))
        look = material_look.look(self.source, self.graph, 'Dress', eff_mod.Material('Plain', {}), lambda r: self.blobs[r['file']])
        self.assertEqual((look.mesh, look.materials), ('Hem', frozenset({'Plain'})))

    def test_a_material_the_mod_makes_cut_out_drops_the_pixels_under_its_threshold(self):
        [draw], _, _, _, look = self.dressed('Coat', {'_AlphaClipThreshold': .25}, {'_ALPHATEST_ON': True})
        self.assertEqual((draw['material'], draw['cutout']['channel'], draw['cutout']['threshold'], look.partial), ('Coat', 3, .25, False))

    def test_a_pass_without_the_color_is_cut_out_as_the_one_that_has_it(self):
        draws = self.source['draws']; draws.append(dict(copy.deepcopy(draws[0]), pass_name='PreGBuffer', resources=draws[0]['resources'][:1])); self.graph['passes'][0]['draws'].insert(0, 3)
        lit, depth = self.dressed('Coat', {}, {'_ALPHATEST_ON': True})[0]
        self.assertEqual((lit['pass_name'], depth['pass_name'], depth['cutout']), ('ForwardLit', 'PreGBuffer', lit['cutout']))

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

    # $shape 1 draws the same indices of other vertices.
    SHAPED = ('[Constants]\nglobal persist $shape = 0\nglobal persist $b = 0\n'+key('S', '$shape')+key('B', '$b')+COMPONENT+
              '\n[CommandList_Draw0]\nib = ResourceIB\nps-t0 = ResourceT\nif $shape == 1\n    vb0 = ResourceB\nelse\n    vb0 = ResourceA\nendif\n%s'
              '\n[ResourceIB]\nformat = DXGI_FORMAT_R32_UINT\nfilename = ib.buf\n\n[ResourceT]\nfilename = t.dds\n\n[ResourceU]\nfilename = u.dds\n'+
              ''.join(f'\n[Resource{n}]\nstride = 12\nfilename = {n.lower()}.buf\n' for n in 'ABC'))

    def shaped(self, lines):
        plan = self.plan(self.mod(self.SHAPED % lines, {'ib.buf': bytes(36), 't.dds': b'', 'u.dds': b'', **{n+'.buf': bytes(36) for n in 'abc'}}))
        self.assertEqual([(cid, sid, [(v, c.streams[0].file) for v, c in found.items()]) for cid, (sid, found) in plan.shapes.items()], [(0, 'shape', [(1, 'b.buf')])])
        self.assertEqual(plan.moved, {})
        return plan

    def test_a_value_drawing_the_same_indices_of_other_vertices_is_its_own_geometry_and_the_part_keeps_its_other_switches(self):
        plan = self.shaped('drawindexed = 3, 0, 0\nif $b == 0\n    drawindexed = 3, 3, 0\nelse\n    drawindexed = 3, 6, 0\nendif\n')
        self.assertEqual(plan.controlled, {(0, (3, 3)): {'b': [0]}})
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (6, 3)): {'b': [1]}})
        self.assertEqual((plan.used(), plan.warnings), (['shape', 'b'], []))

    def test_a_second_switch_of_a_part_s_vertices_keeps_its_texture_and_says_that_its_vertices_are_left_out(self):
        plan = self.shaped('if $b == 1\n    vb0 = ResourceC\n    ps-t0 = ResourceU\nendif\ndrawindexed = 3, 0, 0\n')
        self.assertEqual(plan.slots, {(0, 'ps-t0'): ('t.dds', [('b', 1, 'u.dds')])})
        self.assertEqual((plan.used(), plan.warnings), (['shape', 'b'], ['segment_unmappable:TextureOverride_Component0']))

    def test_a_value_that_draws_nothing_of_a_part_and_binds_no_index_buffer_hides_the_part(self):
        ini = ('[Constants]\nglobal persist $a = 0\n'+key('A', '$a')+COMPONENT+'\n[CommandList_Draw0]\nif $a == 0\n    ib = ResourceIB\n    drawindexed = 3, 0, 0\nendif\n'
               '\n[ResourceIB]\nformat = DXGI_FORMAT_R32_UINT\nfilename = ib.buf\n')
        plan = self.plan(self.mod(ini, {'ib.buf': bytes(12)}))
        self.assertEqual((plan.controlled, plan.moved, plan.warnings), ({(0, (0, 3)): {'a': [0]}}, {}, []))

    def test_a_part_drawn_twice_by_one_value_in_two_textures_is_drawn_in_both(self):
        ini = ('[Constants]\nglobal persist $a = 0\n'+key('A', '$a')+COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $a == 1\n    ps-t0 = ResourceT\n    drawindexed = 3, 3, 0\n'
               '    ps-t0 = ResourceU\n    drawindexed = 3, 3, 0\nendif\n\n[ResourceT]\nfilename = t.dds\n\n[ResourceU]\nfilename = u.dds\n')
        plan = self.plan(self.mod(ini, {'t.dds': b'', 'u.dds': b''}))
        self.assertEqual([(k[:2], e[0]) for k, e in plan.extras.items()], [((0, (3, 3)), {'a': [1]})]*2)

    def test_a_texture_switched_by_its_hash_is_a_switch_whichever_branch_is_the_default(self):
        for first, then, otherwise in (('0', 'A', 'B'), ('1', 'B', 'A')):
            ini = ('[Constants]\nglobal persist $a = 0\n'+key('A', '$a')+f'\n[TextureOverrideT]\nhash = 0a0a0a0a\nif $a == {first}\n    this = Resource{then}\nelse\n    this = Resource{otherwise}\nendif\n'
                   +COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\n\n[ResourceA]\nfilename = a.dds\n\n[ResourceB]\nfilename = b.dds\n')
            plan = self.plan(self.mod(ini, {'a.dds': b'', 'b.dds': b''}))
            self.assertEqual((plan.this, plan.used(), plan.warnings), ({'a.dds': [('a', 1, 'b.dds')]}, ['a'], []), first)

    def test_a_flag_set_under_one_switch_and_read_with_another_draws_under_both_and_one_set_anew_reads_none(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $y = 0\n'+key('A', '$a')+key('B', '$b')+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\n$y = 0\nif $a == 1\n    $y = 2\nendif\n%sif $y == 2 && $b == 1\n    drawindexed = 3, 3, 0\nendif\n')
        mod = self.mod(ini % ''); switches = mod_settings.Switches(mod); plan = self.plan(mod, switches)
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (3, 3)): {'a': [1], 'b': [1]}})
        switches = mod_settings.Switches(self.mod(ini % '$y = 2\n'))
        self.assertEqual(switches.couples(mod_settings.Plan(switches.settings)), [])

    def test_a_value_the_mod_does_not_name_has_no_name_and_the_one_that_hides_the_part_says_so(self):
        switch = lambda key, n: SimpleNamespace(id=key, name=key, icon=None, picture=None, origin='key', states=[{key: v} for v in range(n)])
        plan = SimpleNamespace(settings=[switch('bag', 2), switch('coat', 3)], labels={'coat': {1: 'Red'}})
        segments = [dict(mesh='a', visible_when=dict(bag=[0])), dict(mesh='b', visible_when=dict(coat=[0, 1]))]
        bag, coat = mod_settings.entry(plan, segments, [])['settings']
        self.assertEqual(bag['values'], [dict(value=0), dict(value=1, hidden=True)])
        self.assertEqual(coat['values'], [dict(value=0), dict(value=1, name='Red'), dict(value=2)])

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

    def test_a_switch_that_moves_the_mod_s_textures_among_its_parts_changes_those_parts(self):
        ini = ('[Constants]\nglobal persist $c = 0\n\n[KeyC]\nkey = c\ntype = cycle\n$c = 0,1,2\n'+COMPONENT+'\n[CommandList_Draw0]\n'
               'if $c == 2\n    ps-t0 = ResourceB\nelse\n    ps-t0 = ResourceA\nendif\ndrawindexed = 3, 0, 0\nif $c == 0\n    ps-t0 = ResourceB\nelse\n    ps-t0 = ResourceA\nendif\ndrawindexed = 3, 3, 0\n'
               '\n[ResourceA]\nfilename = a.dds\n\n[ResourceB]\nfilename = b.dds\n')
        plan = self.plan(self.mod(ini, {'a.dds': b'', 'b.dds': b''}))
        self.assertEqual(plan.partial, {(0, 'ps-t0'): [('c', 1, 'b.dds', 'a.dds', [(3, 3)]), ('c', 2, 'a.dds', 'b.dds', [(0, 3)]), ('c', 2, 'b.dds', 'a.dds', [(3, 3)])]})
        self.assertEqual((plan.used(), plan.warnings), (['c'], []))

    def test_parts_of_one_texture_that_a_value_gives_different_ones_are_drawn_apart(self):
        ini = '[Constants]\nglobal persist $c = 0\n\n[KeyC]\nkey = c\ntype = cycle\n$c = 0,1\n'+COMPONENT+'\n[CommandList_Draw0]\n'
        for k, (before, after) in enumerate(('AB', 'AC', 'BB', 'CC')):
            ini += f'if $c == 1\n    ps-t0 = Resource{after}\nelse\n    ps-t0 = Resource{before}\nendif\ndrawindexed = 3, {3*k}, 0\n'
        plan = self.plan(self.mod(ini+''.join(f'\n[Resource{n}]\nfilename = {n}.dds\n' for n in 'ABC'), {n+'.dds': b'' for n in 'ABC'}))
        self.assertEqual(plan.partial, {(0, 'ps-t0'): [('c', 1, 'A.dds', 'B.dds', [(0, 3)]), ('c', 1, 'A.dds', 'C.dds', [(3, 3)])]})
        self.assertNotEqual(plan.split[0, (0, 3)], plan.split[0, (3, 3)])

    def test_a_switch_that_also_sets_an_effect_by_the_time_keeps_its_parts(self):
        ini = ('[Constants]\nglobal persist $lit = 0\n\n[KeyLit]\nkey = g\nrun = CommandListLit\n\n[CommandListLit]\n$lit = 1 - $lit\n$\\RabbitFX\\Brightness = 3 + time % 2\n'+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $lit == 1\n    drawindexed = 3, 3, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (3, 3)): {'lit': [1]}})

    def test_a_variable_computed_from_two_switches_draws_under_both_of_their_values(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $both = 0\nglobal $differ = 0\n'+key('A', '$a')+key('B', '$b')+
               '\n[Present]\nrun = CommandListDerive\n\n[CommandListDerive]\n$both = ($a == 1 && $b == 1)\n$differ = ($a != $b)\n'+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $both\n    drawindexed = 3, 3, 0\nendif\nif $differ\n    drawindexed = 3, 6, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (3, 3)): {'a': [1], 'b': [1]}})
        self.assertEqual(plan.used(), ['a', 'b'])
        # Drawn where exactly one of them is on: no condition of each switch's values apart.
        self.assertEqual(plan.warnings, ['condition_unsupported:TextureOverride_Component0'])

    def test_a_count_of_the_switches_that_are_on_draws_under_all_of_their_values(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $on = 0\n'+key('A', '$a')+key('B', '$b')+COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\n'
               '$on = 0\nif $a == 1\n    $on = 1\nendif\nif $b == 1\n    $on = $on + 1\nendif\nif $on == 2\n    drawindexed = 3, 3, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual(({k: e[0] for k, e in plan.extras.items()}, plan.warnings), ({(0, (3, 3)): {'a': [1], 'b': [1]}}, []))

    def test_a_part_added_in_another_texture_by_each_value_is_drawn_in_that_value_s_texture(self):
        ini = ('[Constants]\nglobal persist $c = 0\n\n[KeyC]\nkey = c\ntype = cycle\n$c = 0,1,2,3\n'+COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $c == 1 || $c == 3\n    ps-t0 = ResourceA\n'
               '    drawindexed = 3, 3, 0\nendif\nif $c == 2\n    ps-t0 = ResourceB\n    drawindexed = 3, 3, 0\nendif\n\n[ResourceA]\nfilename = a.dds\n\n[ResourceB]\nfilename = b.dds\n')
        plan = self.plan(self.mod(ini, {'a.dds': b'', 'b.dds': b''}))
        self.assertEqual([(w, s.first, s.count, [c[0] for c in s.textures['ps-t0']]) for w, s in plan.extras.values()], [({'c': [1, 3]}, 3, 3, ['a.dds']), ({'c': [2]}, 3, 3, ['b.dds'])])

    def test_a_draw_of_no_indices_is_no_part(self):
        ini = ('[Constants]\nglobal persist $a = 0\n'+key('A', '$a')+COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $a == 0\n    drawindexed = 0, 3, 0\nelse\n    drawindexed = 0, 6, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual((plan.controlled, plan.extras), ({}, {}))

    def test_a_switch_after_many_that_change_nothing_is_a_setting(self):
        names = [f'x{n}' for n in range(70)]+['last']
        ini = ('[Constants]\nglobal $at = 0\n'+''.join(f'global persist ${n} = 0\n' for n in names)+'\n[KeyMenu]\nkey = m\nrun = CommandListMenu\n\n[CommandListMenu]\n'
               +''.join(f'if $at == {k}\n    ${n} = 1 - ${n}\nendif\n' for k, n in enumerate(names, 1))+COMPONENT+'\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $last == 1\n    drawindexed = 3, 3, 0\nendif\n')
        self.assertEqual(self.plan(self.mod(ini)).used(), ['last'])

    def test_a_list_a_key_runs_first_ties_the_switches_it_sets(self):
        for phase in ('run', 'pre run'):
            with self.subTest(phase=phase):
                mod = self.mod(f'[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\n\n[KeyBoth]\nkey = b\n{phase} = CommandListBoth\n\n[CommandListBoth]\n$a = 1 - $a\n$b = 1 - $b\n'+COMPONENT)
                self.assertEqual([s.states for s in mod_settings.read(mod)], [[{}, {'$a': 1, '$b': 1}]])

    def test_two_files_of_one_value_for_one_slot_are_one_variant(self):
        blob = outfit_compose.TextureBlob(bytes(64), 4, 4, 'R8G8B8A8_UNORM', [dict(level=0, width=4, height=4, offset=0, size=64)])
        slot = dict(category='separate_images', names=['_BaseMap'], texture=dict(rd_format_name='R8G8B8A8_UNORM', width=4, height=4, mip_count=1))
        source, warned = dict(draws=[dict(mesh='m', indices=dict(file='b'), resources=[slot])]), []
        entries, textures = mod_settings.place_variants('mod', source, [('c', 1, 'm', '_BaseMap', f, None) for f in ('a.dds', 'b.dds')], lambda f: blob, lambda data, name: dict(file=name), warned.append)
        self.assertEqual((len(entries), [len(t['variants']) for t in textures], warned), (1, [1], ['variant_unplaced:b.dds']))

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
