"""Which texture a draw of an EFMI mod sees, by the XXMI runtime's rules; synthetic inis only: no byte of a user mod or of game data."""
from array import array
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import efmi_geometry, efmi_mod, import_outfit, mesh_codec

CHECK = 'run = CommandList\\EFMIv1\\OverrideTextures'


def dds(dxgi=98, mips=1, width=4):
    """A DDS header with a DX10 header naming `dxgi`, enough for its format to be read."""
    header = bytearray(124)
    struct.pack_into('<7I', header, 0, 124, 0x1007, 4, width, 0, 0, mips)
    struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
    return b'DDS '+bytes(header)+struct.pack('<5I', dxgi, 3, 0, 1, 0)+bytes(16)


def component(body, cid=0, h='1111aaaa', count=30, first=None):
    """A component entry point of index count `count` running its draw list `body`."""
    return (f'\n[TextureOverride_Component{cid}]\nhash = {h}\nmatch_index_count = {count}\n'
            + (f'match_first_index = {first}\n' if first is not None else '')
            + f'$\\EFMIv1\\component_id = {cid}\nrun = CommandList_Draw{cid}\n\n[CommandList_Draw{cid}]\n{body}\n')


def resources(*names):
    """[Resource<N>] sections of Textures/<n>.dds, and the files they name."""
    return ''.join(f'\n[Resource{n}]\nfilename = Textures/{n.lower()}.dds\n' for n in names), [f'Textures/{n.lower()}.dds' for n in names]


# A pixel shader that only drops the pixels where its mask's alpha, read at the texel frac(uv) falls in, is below one half.
CLIP_HLSL = '''Texture2D<float4> mask : register(t110);
void main(float2 uv : TEXCOORD0) {
    uint w, h; mask.GetDimensions(w, h);
    clip(mask.Load(int3(int2(frac(uv) * float2(w, h)), 0)).a - 0.5);
}
'''
# Additive into the first target and a weight into the second, without depth writes: weighted blended transparency.
BLEND = 'blend[0] = ADD ONE ONE\nblend[1] = ADD ZERO INV_SRC_COLOR\ndepth_write_mask = ZERO\n'


class Semantics(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()

    def mod(self, ini, files=(), name='mod', extra=()):
        """The mod folder `name` with mod.ini `ini`, a DDS at each of `files`, and each (path, text) of `extra`."""
        root = self.root/name
        for path, text in (('mod.ini', ini), *extra):
            (root/path).parent.mkdir(parents=True, exist_ok=True); (root/path).write_text(text, encoding='utf-8')
        for f in files:
            (root/f).parent.mkdir(parents=True, exist_ok=True); (root/f).write_bytes(dds())
        return efmi_mod.load_mod(root)

    def textures(self, mod, cid=0, values=None, slot_formats=None):
        components = mod.components if values is None and slot_formats is None else efmi_mod.components(mod, values, slot_formats)
        return [s.textures for s in components[cid].segments]

    def spans(self, components, cid=0):
        return [(s.first, s.count) for s in components[cid].segments]

    def test_a_texture_file_the_mod_does_not_ship_is_absent_with_a_warning_and_a_missing_buffer_is_refused_where_bound(self):
        ini = resources('A')[0]+'\n[ResourceB]\nfilename = Textures/b.dds\n'+component(f'ps-t0 = ResourceB\n{CHECK}')
        mod = self.mod(ini, ['Textures/a.dds'])
        self.assertEqual([w for w in mod.warnings if w.startswith('file_missing')], ['file_missing:Textures/b.dds'])
        self.assertNotIn('Textures/b.dds', mod.files)
        self.assertEqual(mod.slot_textures, [])
        # A binding of the resource binds nothing, as the game binds a resource it could not load.
        self.assertIsNone(efmi_mod.Scene(mod).file('resourceb'))
        buffer = '[ResourceIB]\ntype = Buffer\nformat = DXGI_FORMAT_R32_UINT\nfilename = Meshes/x.ib\n'
        with self.assertRaisesRegex(ValueError, 'unsupported_mod:missing_file:Meshes/x.ib'):
            self.mod(buffer+component('ib = ResourceIB\ndrawindexed = 30, 0, 0'), name='other')
        # One no line binds, such as another level's, is left unloaded.
        mod = self.mod(buffer+component('drawindexed = 30, 0, 0'), name='unbound')
        self.assertEqual((mod.buffers, mod.warnings), ({}, []))

    def test_a_this_inside_an_if_and_inside_a_called_list_follows_the_values(self):
        text, files = resources('A', 'B', 'C')
        ini = '[Constants]\nglobal persist $skin = 0\n' + component(CHECK+'\ndrawindexed = 30, 0, 0') + text + '''
[TextureOverrideCalled]
hash = 4444dddd
run = CommandListSkin

[CommandListSkin]
if $skin == 1
    this = ResourceA
else
    this = ResourceB
endif

[TextureOverrideInline]
hash = 5555eeee
if $skin == 1
    this = null
endif
'''
        mod = self.mod(ini, files)
        [default] = self.textures(mod)
        self.assertEqual(default['hash:4444dddd'], (('Textures/b.dds', ()),))
        self.assertNotIn('hash:5555eeee', default)
        [skin] = self.textures(mod, values={'$skin': 1})
        self.assertEqual(skin['hash:4444dddd'], (('Textures/a.dds', ()),))
        self.assertEqual(skin['hash:5555eeee'], ((None, ()),))

    def test_an_override_s_match_index_count_and_first_index_pick_the_components_it_fires_at(self):
        text, files = resources('A', 'B')
        body = 'ResourceSel = ref ResourceA\nResourceFirst = ref ResourceB\n'+CHECK+'\ndrawindexed = {n}, 0, 0'
        ini = component(body.format(n=30), 0, '1111aaaa', 30, first=0) + component(body.format(n=60), 1, '6666ffff', 60, first=30) + text + '''
[ResourceSel]
[ResourceFirst]

[TextureOverrideByCount]
hash = 7777aaaa
match_index_count = 30
this = ref ResourceSel

[TextureOverrideByFirst]
hash = 8888bbbb
match_first_index = 30
this = ref ResourceFirst
'''
        mod = self.mod(ini, files)
        [zero], [one] = self.textures(mod, 0), self.textures(mod, 1)
        self.assertEqual((zero.get('hash:7777aaaa'), one.get('hash:7777aaaa')), ((('Textures/a.dds', ()),), None))
        self.assertEqual((zero.get('hash:8888bbbb'), one.get('hash:8888bbbb')), (None, (('Textures/b.dds', ()),)))

    def test_efmi_restores_the_slots_and_hash_textures_after_the_custom_draw_callback(self):
        text, files = resources('A', 'B')
        ini = '''
[TextureOverride_Component0]
hash = 1111aaaa
match_index_count = 30
$\\EFMIv1\\component_id = 0
ps-t1 = ResourceB
CommandList\\EFMIv1\\Callback_Component_DrawCustom = ref CommandList_Draw0
run = CommandList\\EFMIv1\\Component_DrawInstances
drawindexed = 30, 0, 0

[CommandList_Draw0]
ps-t0 = ResourceA
ps-t1 = null
''' + CHECK + '\ndrawindexed = 30, 0, 0\n' + text + '\n[TextureOverrideTex]\nhash = 2222bbbb\nthis = ResourceA\n'
        inner, after = self.textures(self.mod(ini, files))
        self.assertEqual(inner, {'ps-t0': (('Textures/a.dds', ()),), 'ps-t1': ((None, ()),), 'hash:2222bbbb': (('Textures/a.dds', ()),)})
        self.assertEqual(after, {'ps-t1': (('Textures/b.dds', ()),)})
        # Component_DrawInstances_NoDecomposition runs the callback with no snapshot around it.
        bare = ini.replace('Component_DrawInstances', 'Component_DrawInstances_NoDecomposition')
        inner, after = self.textures(self.mod(bare, files, 'bare'))
        self.assertEqual(after, inner)

    def test_a_filter_slot_binds_under_its_dhash_format_and_distance(self):
        text, files = resources('Texture0', 'Texture1')
        ini = component('ps-t[FilterTexture0] = ref ResourceTexture0\nps-t[FilterTexture1] = ResourceTexture1\n'
                        'ps-t[$slot] = ref ResourceTexture1\nps-t[NoFilter] = ref ResourceTexture1\ndrawindexed = 30, 0, 0') + text + '''
[FilterTexture0]
match_format = bc7_unorm_srgb
match_dhash = 8cb4796369a42c84

[FilterTexture1]
match_dhash = 0xFF
match_confidence = 0.9

[NoFilter]
match_format = BC7_UNORM
'''
        mod = self.mod(ini, files)
        slots = {slot.filename: slot.slot for slot in mod.slot_textures}
        key = slots['Textures/texture0.dds']
        target = 0x8cb4796369a42c84
        candidates = [('colour', 'BC7_SRGB_BLOCK', target), ('normal', 'BC7_UNORM_BLOCK', target)]
        self.assertEqual(import_outfit.filtered(candidates, key), {'colour'})
        key = slots['Textures/texture1.dds']
        self.assertEqual(import_outfit.filtered([('near', 'BC7_UNORM_BLOCK', 0xfe)], key), {'near'})
        self.assertEqual(import_outfit.filtered([('far', 'BC7_UNORM_BLOCK', 0x100)], key), set())

    def test_toggles_derive_what_draws_from_the_swap_vars_at_the_defaults_and_at_other_values(self):
        ini = '''[Constants]
global $mod_id = -1000
global $mod_enabled = 0
global $object_detected = 0
global persist $swapvar_scarf = 0
global $draw_hat = 1
global $draw_scarf = 1

[Present]
if $object_detected
    if $mod_enabled
        post $object_detected = 0
        run = CommandListProcessToggles
    else
        if $mod_id == -1000
            run = CommandListRegisterMod
        endif
    endif
endif

[CommandListRegisterMod]
run = CommandList\\EFMIv1\\RegisterMod
$mod_id = $\\EFMIv1\\mod_id
if $mod_id >= 0
    $mod_enabled = 1
endif

[CommandListProcessToggles]
$draw_hat = ($swapvar_scarf == 0)
$draw_scarf = ($swapvar_scarf == 1)

[TextureOverride_EntryPoint_Component0]
hash = 1111aaaa
match_index_count = 6
$object_detected = 1
if $mod_enabled
    $\\EFMIv1\\component_id = 0
    run = CommandList_Draw_Component0
endif

[CommandList_Draw_Component0]
if $draw_hat
    drawindexed = 3, 0, 0
endif
if $draw_scarf
    drawindexed = 3, 3, 0
endif
'''
        mod = self.mod(ini)
        self.assertEqual(self.spans(mod.components), [(0, 3)])
        self.assertEqual((mod.defaults['$draw_hat'], mod.defaults['$draw_scarf']), (1.0, 0.0))
        self.assertEqual(self.spans(efmi_mod.components(mod, {'$swapvar_scarf': 1})), [(3, 3)])

    def test_a_subfolder_texture_loads_but_disabled_overrides_stay_off(self):
        ini = component('ps-t0 = ResourceSub\ndrawindexed = 30, 0, 0')
        extra = [('b.ini', '[ResourceB]\nfilename = b.dds\n'), ('Sub/sub.ini', '[ResourceSub]\nfilename = Tex/sub.dds\n'),
                 ('a/a.ini', '[ResourceLower]\nfilename = ../b.dds\n'), ('DISABLED_Old/old.ini', component('drawindexed = 3, 0, 0', 1, '2222bbbb', 3)),
                 ('disabled.ini', '[ResourceGone]\n'), ('desktop.ini', '[ResourceDesk]\n'), ('Upper.INI', '[ResourceUpper]\n')]
        (self.root/'mod/Sub/Tex').mkdir(parents=True); (self.root/'mod/Sub/Tex/sub.dds').write_bytes(dds())
        mod = self.mod(ini, ['b.dds'], extra=extra)
        self.assertEqual(sorted(mod.components), [0])
        self.assertEqual(self.textures(mod), [{'ps-t0': (('Sub/Tex/sub.dds', ()),)}])

    def test_a_section_name_in_two_inis_is_one_per_file_and_each_file_reads_its_own(self):
        ini = ('[Constants]\nglobal $top = 1\n\n[Present]\n$top_present = 1\n\n[ResourceTex]\nfilename = mod.dds\n'
               + component('ps-t0 = ResourceTex\ndrawindexed = 30, 0, 0'))
        sub = ('[Constants]\nglobal $sub = 1\n\n[Present]\n$sub_present = 1\n\n[ResourceTex]\nfilename = sub.dds\n'
               + component('ps-t0 = ResourceTex\ndrawindexed = 3, 0, 0', 1, '2222bbbb', 3))
        mod = self.mod(ini, ['mod.dds', 'Sub/sub.dds'], extra=[('Sub/sub.ini', sub)])
        self.assertEqual(self.textures(mod, 0), [{'ps-t0': (('mod.dds', ()),)}])
        self.assertEqual(self.textures(mod, 1), [{'ps-t0': (('Sub/sub.dds', ()),)}])
        # A file naming a section it does not have, which two other files have, could mean either.
        with self.assertRaisesRegex(ValueError, r'^ambiguous_ini:c\.ini:ResourceTex$'):
            self.mod(ini, ['mod.dds', 'Sub/sub.dds'], name='other', extra=[('Sub/sub.ini', sub), ('c.ini', '[CommandListC]\nps-t2 = ResourceTex\n')])
        for folder in ('A', 'B'):(self.root/'two'/folder).mkdir(parents=True); (self.root/'two'/folder/'mod.ini').write_text(ini, encoding='utf-8')
        with self.assertRaisesRegex(ValueError, r'^ambiguous_ini:A, B$'):efmi_mod.load_mod(self.root/'two')

    def test_a_reference_into_another_namespace_names_the_section_of_that_file(self):
        ini = '''namespace = Top

[Constants]
global $outfit = 0

[TextureOverride_Component0]
hash = 1111aaaa
match_index_count = 30
$\\EFMIv1\\component_id = 0
ps-t1 = Resource\\B\\OnlyB
if $outfit == 0
    run = CommandList\\A\\Draw
else
    run = CommandList\\B\\Draw
endif
'''
        def part(ns, extra=''):
            return f'namespace = {ns}\n\n[CommandListDraw]\nps-t0 = ResourceTex\ndrawindexed = 30, 0, 0\n\n[ResourceTex]\nfilename = tex.dds\n{extra}'
        mod = self.mod(ini, ['A/tex.dds', 'B/tex.dds', 'B/onlyb.dds'],
                       extra=[('A/a.ini', part('A')), ('B/b.ini', part('B', '\n[ResourceOnlyB]\nfilename = onlyb.dds\n'))])
        only = (('B/onlyb.dds', ()),)
        self.assertEqual(self.textures(mod), [{'ps-t0': (('A/tex.dds', ()),), 'ps-t1': only}])
        self.assertEqual(self.textures(mod, values={'$outfit': 1}), [{'ps-t0': (('B/tex.dds', ()),), 'ps-t1': only}])

    def test_an_ini_of_another_encoding_than_utf_8_loads(self):
        root = self.root/'gbk'; root.mkdir()
        (root/'mod.ini').write_bytes(('; 衣服开关\n'+component('drawindexed = 30, 0, 0')).encode('gbk'))
        self.assertEqual(sorted(efmi_mod.load_mod(root).components), [0])

    def test_a_cb_size_test_takes_the_branch_of_the_pass_whose_programs_are_given(self):
        sections, files = resources('Pre', 'Lit', 'Line', 'Dead')
        body = ('if ps->cb_size(0) == 27 && ps->cb_size(2) == 7 && ps-t0->Format == 99 && ps-t1->Format == 83\n    ps-t0 = ResourcePre\n'
                'elif ps->cb_size(6) == 17 && ps-t17->Format == 99 && ps-t18->Format == 98\n    ps-t17 = ResourceLit\n'
                'elif ps->cb_size(6) == 15 && vs->cb_size(3) == 14 && ps-t13->Format == 99 && ps-t14->Format != 83\n    ps-t13 = ResourceLine\nendif\n'
                'if ps->cb_size(1) == 7\n    ps-t1 = ResourceDead\nendif\ndrawindexed = 30, 0, 0')
        mod = self.mod(component(body)+sections, files)
        passes = {'pre': ({'ps-t0': 99, 'ps-t1': 83}, {'ps': {0: 27, 1: 4086, 2: 7}, 'vs': {3: 11}}),
                  'lit': ({'ps-t17': 99, 'ps-t18': 98, 'ps-t19': 83}, {'ps': {0: 45, 2: 4094, 6: 17}, 'vs': {3: 11}}),
                  # A slot the pass binds to a texture of no known format.
                  'line': ({'ps-t13': 99, 'ps-t14': None}, {'ps': {2: 4086, 6: 15}, 'vs': {3: 14}})}
        bound = {k: efmi_geometry.slot_files(efmi_mod.components(mod, None, *facts)[0].segments[0].textures) for k, facts in passes.items()}
        self.assertEqual(bound, {'pre': {'ps-t0': 'Textures/pre.dds'}, 'lit': {'ps-t17': 'Textures/lit.dds'}, 'line': {'ps-t13': 'Textures/line.dds'}})
        # Without the pass's programs every branch stays a candidate under its untaken tests.
        [textures] = self.textures(mod)
        self.assertEqual(sorted(textures), ['ps-t0', 'ps-t1', 'ps-t13', 'ps-t17'])

    def test_a_custom_shader_s_state_is_read_from_its_blend_and_depth_keys_and_its_pixel_shader(self):
        shaders = {'Veil': BLEND, 'Solid': 'blend = ADD ONE ZERO\ndepth_write_mask = ZERO\n', 'Deep': 'blend = ADD ONE ONE\n',
                   'Off': 'blend = disable\ndepth_write_mask = ZERO\n', 'Cut': 'ps = hlsl\\cut.hlsl\ncull = none\n',
                   'Paint': 'ps = hlsl/paint.hlsl\n', 'Gone': 'ps = hlsl/gone.hlsl\n'}
        ini = ''.join(f'\n[CustomShader{n}]\n{body}drawindexed = 3, 0, 0\n' for n, body in shaders.items())
        paint = CLIP_HLSL.replace('void main(float2 uv : TEXCOORD0)', 'float4 main(float2 uv : TEXCOORD0) : SV_Target')
        mod = self.mod(ini, extra=[('hlsl/cut.hlsl', CLIP_HLSL), ('hlsl/paint.hlsl', paint)])
        self.assertEqual(mod.shader_states, {'CustomShaderVeil': 'blend', 'CustomShaderCut': 'clip'})
        self.assertEqual(mod.clip_masks, {'CustomShaderCut': (110, 3, 0.5)})

    def test_a_dds_declaring_more_mips_than_its_size_holds_or_no_size_is_refused_at_the_header(self):
        levels = []
        def mip_size(*args):
            levels.append(args)
            if len(levels) > 33:raise AssertionError('a mip level past the header bound was built')
            return 16
        for name, raw in (('mips', dds(mips=0xFFFFFFFF)), ('width', dds(width=0))):
            with self.subTest(name), mock.patch.object(efmi_mod, 'mip_size', mip_size):
                (self.root/f'{name}.dds').write_bytes(raw)
                levels.clear()
                with self.assertRaisesRegex(ValueError, 'texture_size'):efmi_mod.read_dds(self.root/f'{name}.dds')

    def test_repeated_draws_past_the_index_budget_are_refused_before_their_indices_are_joined(self):
        (self.root/'ib.buf').write_bytes(struct.pack('<1000I', *range(1000)))
        mod = SimpleNamespace(files={'ib.buf': self.root/'ib.buf'}, custom_shaders={})
        draw = efmi_mod.Segment(0, 1000, (), {})
        component = SimpleNamespace(ib={'file': 'ib.buf', 'format': 'R32_UINT'}, section='TextureOverride_Component0', id=0,
                                    segments=[draw]*(efmi_geometry.MAX_INDICES//1000+1))
        with mock.patch.object(mesh_codec, 'concat_ranges', side_effect=AssertionError('indices joined')):
            with self.assertRaisesRegex(ValueError, 'geometry_too_large:0'):efmi_geometry.index_groups(mod, component, 1000)

    def test_a_merged_bone_past_every_component_s_bones_that_a_compute_shader_makes_is_named_a_virtual_bone(self):
        palette = {'meshes': [{'mesh': 'body', 'bones': ['b0', 'b1']}, {'mesh': 'skirt', 'bones': ['s0', 's1']}]}
        parts = SimpleNamespace(elements={'BLENDINDICES0': (None, 'R16G16B16A16_UINT')}, mesh='skirt')
        def bone(g, shaders):
            mod = SimpleNamespace(merged_skeleton=True, skeleton={0: (0, 2), 1: (2, 2)}, bones_count=6, custom_shaders=shaders)
            return efmi_geometry.component_bones(parts, mod, SimpleNamespace(id=1), palette, {0: 'body', 1: 'skirt'})(g)
        self.assertEqual(bone(3, {'CustomShaderSkirtPhysics': 'compute'}), 's1')
        with self.assertRaisesRegex(ValueError, r'^unsupported_geometry:virtual_bones:1:4$'):bone(4, {'CustomShaderSkirtPhysics': 'compute'})
        with self.assertRaisesRegex(ValueError, r'^unsupported_geometry:bone_unresolved:1:4$'):bone(4, {})
        with self.assertRaisesRegex(ValueError, r'^unsupported_geometry:bone_unresolved:1:6$'):bone(6, {'CustomShaderSkirtPhysics': 'compute'})

    def test_a_component_with_the_template_s_positions_and_indices_but_other_uvs_or_skin_is_modified(self):
        positions, uvs = array('f', [0, 0, 0, 1, 0, 0, 0, 1, 0]), array('f', [0, 0, 1, 0, 0, 1])
        weights, bones = array('f', [1, 0, 0, 0]*3), array('I', [0, 0, 0, 0]*3)
        blobs = {'p': positions.tobytes(), 'uv': uvs.tobytes(), 'i': array('H', [0, 1, 2]).tobytes(), 'w': weights.tobytes(), 'b': bones.tobytes()}
        def attribute(c, fmt, stride, file):return dict(source_channel=c, format=fmt, stride=stride, file=file)
        draw = dict(mesh='m', indices=dict(file='i'), index_component_bytes=2, index_count=3, pass_name='Lit',
                    attributes=[attribute(0, 'R32G32B32_SFLOAT', 12, 'p'), attribute(4, 'R32G32_SFLOAT', 8, 'uv'),
                                attribute(12, 'R32G32B32A32_SFLOAT', 16, 'w'), attribute(13, 'R32G32B32A32_UINT', 16, 'b')])
        component = SimpleNamespace(deform=None, custom_shaders=[], section='TextureOverride_Component0', id=0)
        def unmodified(mod_uvs):
            found = {'POSITION0': (positions, 'R32G32B32_FLOAT'), 'TEXCOORD0': (mod_uvs, 'R32G32_FLOAT')}
            with mock.patch.object(efmi_geometry, 'read_streams', return_value=(found, [3], False)), \
                    mock.patch.object(efmi_geometry, 'index_groups', return_value=([], array('I', [0, 1, 2]), [])):
                return efmi_geometry.read_component(None, component, 'm', {'draws': [draw]}, lambda ref: blobs[ref['file']]).unmodified
        self.assertTrue(unmodified(uvs))
        self.assertFalse(unmodified(array('f', [0.5, 0, 1, 0, 0, 1])))
        palette = {'meshes': [{'mesh': 'm', 'bones': [dict(source_transform_id=1), dict(source_transform_id=2)]}]}
        def same(mod_weights, mod_ids):
            parts = SimpleNamespace(template={a['source_channel']: a for a in draw['attributes']}, vertex_count=3, mesh='m',
                                    elements={'BLENDWEIGHTS0': (array('f', mod_weights), 'R32G32B32A32_FLOAT'),
                                              'BLENDINDICES0': (array('I', mod_ids), 'R32G32B32A32_UINT')})
            bone = lambda g:palette['meshes'][0]['bones'][g]
            return efmi_geometry.same_skin(parts, palette, {1, 2}, bone, lambda ref: blobs[ref['file']])
        self.assertTrue(same(weights, bones))
        self.assertFalse(same([0.5, 0.5, 0, 0]+[1, 0, 0, 0]*2, [0, 1, 0, 0]+[0]*8))
        self.assertFalse(same(weights, [1, 0, 0, 0]+[0]*8))

    def test_a_shape_keyed_pool_slot_draws_the_positions_constants_copied_into_it_for_that_component(self):
        ini = '''[Constants]
global $component_id = 0
global $shapekey_id = 0
global $shapekey_value = 0
global $uid = 0
run = CommandListInitializeShapeKeys
run = CommandListShapes

[CommandListInitializeShapeKeys]
$component_id = 0
$uid = $component_id * $\\EFMIv1\\cfg_sk_max_lod_level_count
Pool_PositionsRW[$uid] = copy Resource_VB0

[CommandListSetShapeKey]
Resource\\EFMIv1\\Output_ShapeKeyValues = ref Pool_ValuesRW[$component_id]
run = CustomShader\\EFMIv1\\ShapeKeySetter

[CommandListShapes]
$shapekey_id = 0
$shapekey_value = 0
$component_id = 0
run = CommandListSetShapeKey
$component_id = 1
run = CommandListSetShapeKey

[Pool_PositionsRW]
pool_size = 2
type = RWBuffer
format = R32_FLOAT

[Resource_VB0]
type = Buffer
format = DXGI_FORMAT_R32G32B32_FLOAT
stride = 12
filename = Meshes/vb0.buf
''' + ''.join(component('vb0 = ref Pool_PositionsRW[$uid]\ndrawindexed = 3, 0, 0', cid, h, 3) for cid, h in ((0, '1111aaaa'), (1, '2222bbbb')))
        positions = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]
        (self.root/'mod/Meshes').mkdir(parents=True); (self.root/'mod/Meshes/vb0.buf').write_bytes(struct.pack('<9f', *positions))
        mod = self.mod(ini)
        warnings = []
        found, counts, _ = efmi_geometry.read_streams(mod, mod.components[0], warnings)
        self.assertEqual((list(found['POSITION0'][0]), counts, warnings), (positions, [3], ['shapekey_ignored']))
        # Component 1's slot of the pool was never copied into: what it draws is the shader's alone.
        with self.assertRaisesRegex(ValueError, r'^unsupported_geometry:custom_shader_output:Pool_PositionsRW$'):
            efmi_geometry.read_streams(mod, mod.components[1], [])

    def test_a_command_list_called_from_both_branches_draws_under_each(self):
        ini = '[Constants]\nglobal $x = 0\n'+component('if $x == 1\n    run = CommandListB\nelse\n    run = CommandListB\nendif')+'\n[CommandListB]\ndrawindexed = 30, 0, 0\n'
        draws = self.mod(ini).overrides[0].draws
        self.assertEqual([len(d.entry.conditions) for d in draws], [1, 1])

    def test_a_shape_key_set_under_a_branch_not_taken_is_not_set(self):
        ini = ('[Constants]\nglobal $component_id = 0\nglobal $shapekey_id = 0\nglobal $shapekey_value = 0\nif 0\n    run = CommandListShapes\nendif\n'
               '\n[CommandListSetShapeKey]\nrun = CustomShader\\EFMIv1\\ShapeKeySetter\n'
               '\n[CommandListShapes]\n$component_id = 0\n$shapekey_id = 0\n$shapekey_value = 1\nrun = CommandListSetShapeKey\n'
               + component('drawindexed = 3, 0, 0', count=3))
        self.assertEqual(self.mod(ini).components[0].shape_keys, {})
        taken = self.mod(ini.replace('if 0\n    run = CommandListShapes\nendif', 'run = CommandListShapes'), name='taken')
        self.assertEqual(taken.components[0].shape_keys, {0: 1.0})

    def test_a_draw_s_base_vertex_offsets_its_indices(self):
        mod = self.mod(component('drawindexed = 3, 0, 5\ndrawindexedinstanced = 3, 1, 0, 2, 0'))
        self.assertEqual([(d.first, d.count, d.base) for d in mod.overrides[0].draws], [(0, 3, 5), (0, 3, 2)])
        self.assertEqual([s.base for s in mod.components[0].segments], [5, 2])
        (self.root/'ib.buf').write_bytes(struct.pack('<3I', 0, 1, 2))
        shell = SimpleNamespace(files={'ib.buf': self.root/'ib.buf'}, custom_shaders={})
        part = SimpleNamespace(ib={'file': 'ib.buf', 'format': 'R32_UINT'}, section='TextureOverride_Component0', id=0,
                               segments=[efmi_mod.Segment(0, 3, (), {}, base=5)])
        _, drawn, _ = efmi_geometry.index_groups(shell, part, 8)
        self.assertEqual(list(drawn), [5, 6, 7])

    def test_a_negative_or_too_large_base_vertex_refuses_only_its_component(self):
        mod = self.mod(component('drawindexed = 3, 0, -1'))
        self.assertEqual([s.base for s in mod.components[0].segments], [-1])
        (self.root/'ib.buf').write_bytes(struct.pack('<3I', 0, 1, 2))
        shell = SimpleNamespace(files={'ib.buf': self.root/'ib.buf'}, custom_shaders={})
        def part(base):
            return SimpleNamespace(ib={'file': 'ib.buf', 'format': 'R32_UINT'}, section='TextureOverride_Component0', id=0,
                                   segments=[efmi_mod.Segment(0, 3, (), {}, base=base)])
        for base in (-1, -3, 2**32):
            with self.subTest(base=base), self.assertRaisesRegex(ValueError, r'^geometry_invalid:index_range:TextureOverride_Component0$'):
                efmi_geometry.index_groups(shell, part(base), 8)
        self.assertEqual(list(efmi_geometry.index_groups(shell, part(5), 8)[1]), [5, 6, 7])

    def reach_counted(self, sections, root, bound):
        """efmi_mod.reach of `root`'s lines over `sections`, failing once it has looked at more than `bound` lines."""
        by_name = {s.name.lower(): s for s in sections}
        looked = []
        def target(value):
            looked.append(value)
            if len(looked) > bound:raise AssertionError('reach looked at more lines than the lists hold')
            return real(value)
        real = efmi_mod.target
        with mock.patch.object(efmi_mod, 'target', target):
            return efmi_mod.reach(by_name[root].entries, by_name, {root})

    def test_command_lists_that_all_run_each_other_are_each_entered_once(self):
        names = [f'CommandList{n}' for n in range(25)]
        lists = [efmi_mod.Section(n, [efmi_mod.Entry('drawindexed', f'3, {i}, 0')]+[efmi_mod.Entry('run', m) for m in names if m != n])
                 for i, n in enumerate(names)]
        root = efmi_mod.Section('TextureOverrideRoot', [efmi_mod.Entry('run', names[0])])
        lines = self.reach_counted([root, *lists], 'textureoverrideroot', 4*25*25)
        self.assertEqual(sorted(e.value for e in lines if e.key == 'drawindexed'), sorted(f'3, {i}, 0' for i in range(25)))

    def test_a_command_list_that_runs_itself_through_another_stops_at_the_loop(self):
        sections = [efmi_mod.Section('TextureOverrideRoot', [efmi_mod.Entry('run', 'CommandListA')]),
                    efmi_mod.Section('CommandListA', [efmi_mod.Entry('$a', '1'), efmi_mod.Entry('run', 'CommandListB')]),
                    efmi_mod.Section('CommandListB', [efmi_mod.Entry('$b', '1'), efmi_mod.Entry('run', 'CommandListA'), efmi_mod.Entry('run', 'CommandListB')])]
        lines = self.reach_counted(sections, 'textureoverrideroot', 20)
        self.assertEqual([(e.key, e.value) for e in lines],
                         [('run', 'CommandListA'), ('$a', '1'), ('run', 'CommandListB'), ('$b', '1'), ('run', 'CommandListA'), ('run', 'CommandListB')])

    def test_a_list_that_runs_itself_is_spliced_under_each_branch_that_runs_it(self):
        sections = efmi_mod.parse_ini('[TextureOverrideRoot]\nif $x == 1\n    run = CommandListL\nelse\n    run = CommandListL\nendif\n'
                                      '[CommandListL]\ndrawindexed = 3, 0, 0\nrun = CommandListL\n')
        lines = self.reach_counted(sections, 'textureoverrideroot', 20)
        self.assertEqual([e.conditions for e in lines if e.key == 'drawindexed'], [(((), '$x == 1'),), ((('$x == 1',), None),)])

    def test_lists_that_run_the_next_twice_over_are_refused_and_a_deep_chain_stops(self):
        twice = [efmi_mod.Section('TextureOverrideRoot', [efmi_mod.Entry('run', 'CommandList0')])]
        twice += [efmi_mod.Section(f'CommandList{n}', [efmi_mod.Entry('run', f'CommandList{n+1}')]*2) for n in range(40)]
        with self.assertRaisesRegex(ValueError, '^mod_too_large$'):self.reach_counted(twice, 'textureoverrideroot', efmi_mod.MAX_STEPS+10)
        chain = [efmi_mod.Section('TextureOverrideRoot', [efmi_mod.Entry('run', 'CommandList0')])]
        chain += [efmi_mod.Section(f'CommandList{n}', [efmi_mod.Entry('run', f'CommandList{n+1}')]) for n in range(3000)]
        self.assertEqual(len(self.reach_counted(chain, 'textureoverrideroot', 3000)), efmi_mod.MAX_DEPTH)

    def test_a_command_list_run_from_several_places_without_a_loop_is_spliced_at_each(self):
        ini = ('[Constants]\nglobal $x = 0\n'
               + component('if $x == 1\n    run = CommandListA\nelse\n    run = CommandListB\nendif\nrun = CommandListC', count=3)
               + '\n[CommandListA]\n$a = 1\nrun = CommandListC\n\n[CommandListB]\nrun = CommandListC\nrun = CommandListA\n'
               + '\n[CommandListC]\nrun = CommandListD\n\n[CommandListD]\ndrawindexed = 3, 0, 0\n')
        override = self.mod(ini).overrides[0]
        self.assertEqual([(e.key, e.value, len(e.conditions)) for e in override.lines if e.key in ('run', '$a', 'drawindexed')],
                         [('run', 'CommandList_Draw0', 0),
                          ('run', 'CommandListA', 1), ('$a', '1', 1), ('run', 'CommandListC', 1), ('run', 'CommandListD', 1), ('drawindexed', '3, 0, 0', 1),
                          ('run', 'CommandListB', 1), ('run', 'CommandListC', 1), ('run', 'CommandListD', 1), ('drawindexed', '3, 0, 0', 1),
                          ('run', 'CommandListA', 1), ('$a', '1', 1), ('run', 'CommandListC', 1), ('run', 'CommandListD', 1), ('drawindexed', '3, 0, 0', 1),
                          ('run', 'CommandListC', 0), ('run', 'CommandListD', 0), ('drawindexed', '3, 0, 0', 0)])
        self.assertEqual(len(override.draws), 4)

    def test_a_local_variable_of_a_called_list_does_not_change_the_caller_s(self):
        ini = ('[Constants]\nglobal $x = 1\n'+component('run = CommandListL\nif $x == 1\n    drawindexed = 3, 0, 0\nendif', count=3)
               + '\n[CommandListL]\nlocal $x = 2\n')
        self.assertEqual(self.spans(self.mod(ini).components), [(0, 3)])

    def test_draws_of_one_component_over_different_vertex_buffers_are_refused(self):
        buffers = ''.join(f'\n[Resource{n}]\ntype = Buffer\nstride = 12\nfilename = {n.lower()}.buf\n' for n in 'AB')
        ini = component('vb0 = ResourceA\ndrawindexed = 3, 0, 0\nvb0 = ResourceB\ndrawindexed = 3, 3, 0', count=6)+buffers
        mod = self.mod(ini, extra=[('a.buf', ''), ('b.buf', '')])
        with self.assertRaisesRegex(ValueError, r'^unsupported_geometry:mixed_buffers:TextureOverride_Component0$'):
            efmi_geometry.read_streams(mod, mod.components[0], [])

    def test_a_malformed_explicit_layout_is_not_guessed_from_the_stride(self):
        ini = component('vb0 = Resource_VB0\ndrawindexed = 3, 0, 0', count=3)+'\n[Resource_VB0]\ntype = Buffer\nstride = 12\nfilename = Meshes/vb0.buf\n'
        for name, text, reason in (('broken', 'not json', 'layout_invalid:Components.buf'),
                                   ('entry', '{"VB0": {"semantics": [{"name": "POSITION"}]}}', 'layout_invalid:VB0')):
            with self.subTest(name):
                mod = self.mod(ini, name=name, extra=[('Meshes/vb0.buf', ''), ('Meshes/Components.buf', text)])
                self.assertEqual([s.layout for s in mod.components[0].streams], [[]])
                self.assertIn(reason, mod.warnings)

    def test_the_inis_past_the_total_size_are_refused_before_they_are_read(self):
        root = self.root/'inis'; root.mkdir()
        for n in range(3):(root/f'{n}.ini').write_text(f'[Notes{n}]\n' + 'line = 1\n'*20, encoding='utf-8')
        with mock.patch.object(efmi_mod, 'MAX_TOTAL_BYTES', (root/'0.ini').stat().st_size*2), \
                mock.patch.object(efmi_mod, 'parse_ini', wraps=efmi_mod.parse_ini) as parse:
            with self.assertRaisesRegex(ValueError, 'mod_too_large'):efmi_mod.load_mod(root)
        self.assertEqual(parse.call_count, 2)


if __name__ == '__main__':
    unittest.main()
