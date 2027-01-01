"""Which texture a draw of an EFMI mod sees, by the XXMI runtime's rules; synthetic inis only: no byte of a user mod or of game data."""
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
from agentic_complex_build import efmi_geometry, efmi_mod

CHECK = 'run = CommandList\\EFMIv1\\OverrideTextures'


def dds(mips=1, width=4):
    """A DDS header with a DX10 header naming BC7_UNORM, enough for its format to be read."""
    header = bytearray(124)
    struct.pack_into('<7I', header, 0, 124, 0x1007, 4, width, 0, 0, mips)
    struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
    return b'DDS '+bytes(header)+struct.pack('<5I', 98, 3, 0, 1, 0)+bytes(16)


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

    def textures(self, mod, cid=0):
        return [s.textures for s in mod.components[cid].segments]

    def spans(self, components, cid=0):
        return [(s.first, s.count) for s in components[cid].segments]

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

    def test_an_ini_of_another_encoding_than_utf_8_loads(self):
        root = self.root/'gbk'; root.mkdir()
        (root/'mod.ini').write_bytes(('; 衣服开关\n'+component('drawindexed = 30, 0, 0')).encode('gbk'))
        self.assertEqual(sorted(efmi_mod.load_mod(root).components), [0])

    def test_each_ini_s_shape_keys_start_from_its_own_buffer_when_both_declare_the_same_variables(self):
        def body(file, h, value):
            return ('[Constants]\nglobal $component_id = 0\nglobal $shapekey_id = 0\nglobal $shapekey_value = 0\nrun = CommandListStart\n'
                    f'[CommandListStart]\n$component_id = 1\n$shapekey_id = 3\n$shapekey_value = {value}\nPoolPositions[1] = copy ResourceBody\n'
                    'run = CustomShader\\EFMIv1\\ShapeKeySetter\n[PoolPositions]\ntype = RWBuffer\n'
                    f'[ResourceBody]\nstride = 12\nfilename = {file}\n'+component('vb0 = ref PoolPositions[1]\ndrawindexed = 30, 0, 0', 1, h))
        mod = self.mod(body('a.buf', '1111aaaa', 0), ['a.buf', 'b.buf'], extra=[('other.ini', body('b.buf', '2222bbbb', 1))])
        self.assertEqual({c.hash: (c.streams[0].base_file, c.shape_keys) for c in mod.components.values()},
                         {'1111aaaa': ('a.buf', {3: 0.0}), '2222bbbb': ('b.buf', {3: 1.0})})

    def test_a_buffer_bound_only_for_one_pass_does_not_replace_the_part_s_own(self):
        ini = component('ib = ResourceOwn\nvb0 = ResourceOwn\nif ps-t8->Format == DXGI_FORMAT_R10G10B10A2_UNORM\n    ib = ResourceOutline\n    vb0 = ResourceOutline\n'
                        'endif\ndrawindexed = 30, 0, 0')
        ini += '[ResourceOwn]\nstride = 12\nfilename = own.buf\n[ResourceOutline]\nstride = 12\nfilename = outline.buf\n'
        part = self.mod(ini, ['own.buf', 'outline.buf']).components[0]
        self.assertEqual((part.ib['file'], part.streams[0].file, part.mixed_buffers), ('own.buf', 'own.buf', False))

    def test_a_layout_given_only_for_one_pass_goes_with_that_pass_s_buffer(self):
        other = 'if ps-t8->Format == DXGI_FORMAT_R10G10B10A2_UNORM\n    vb0 = ResourceOutline\n    vb0->ElementFormat(POSITION, 0) = DXGI_FORMAT_R32G32_FLOAT\n{}endif\n{}'
        buffers = '[ResourceOwn]\nstride = 12\nfilename = own.buf\n[ResourceOutline]\nstride = 12\nfilename = outline.buf\n'
        draw = 'drawindexed = 30, 0, 0\n'
        for name, body, drawn in (('own', 'vb0 = ResourceOwn\n'+other.format('', draw), ('own.buf', 'R32G32B32_FLOAT')), ('pass', other.format(draw, ''), ('outline.buf', 'R32G32_FLOAT')),
                                  ('only', other.format('', draw), ('outline.buf', 'R32G32_FLOAT'))):
            with self.subTest(name):
                stream = self.mod(component(body)+buffers, ['own.buf', 'outline.buf'], name).components[0].streams[0]
                self.assertEqual((stream.file, stream.layout[0][1]), drawn)

    def test_a_format_s_name_in_a_condition_is_its_number(self):
        text, files = resources('A', 'B', 'C')
        ini = component('if ps-t0->Format == DXGI_FORMAT_R10G10B10A2_UNORM\n    ps-t1 = ResourceA\nelse if ps-t0->Format == DXGI_FORMAT_BC7_UNORM\n    ps-t1 = ResourceB\n'
                        'else if ps-t0->Format == DXGI_FORMAT_BC7_UNORM_SRGB\n    ps-t1 = ResourceC\nendif\ndrawindexed = 30, 0, 0')+text
        mod = self.mod(ini, files)
        self.assertEqual([efmi_mod.components(mod, slot_formats={'ps-t0': code})[0].segments[0].textures.get('ps-t1') for code in (98, 99, 83, 24)],
                         [(('Textures/b.dds', ()),), (('Textures/c.dds', ()),), None, (('Textures/a.dds', ()),)])
        self.assertEqual({n: efmi_mod.DXGI_CONSTANTS[n] for n in efmi_mod.DXGI_NAMES}, {n: efmi_mod.DXGI_CODES[f] for n, f in efmi_mod.DXGI_NAMES.items()})
        self.assertEqual([efmi_mod.DXGI_CONSTANTS[n] for n in ('R32_FLOAT', 'B8G8R8A8_UNORM_SRGB', 'BC7_UNORM_SRGB', 'B4G4R4A4_UNORM')], [41, 91, 99, 115])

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

    def test_triangles_drawn_twice_are_two_groups_of_different_bytes(self):
        # A draw of an outfit is known by its index buffer.
        shell = SimpleNamespace(files={'body.ib': Path(__file__)}, uncapped=set())
        part = SimpleNamespace(id=0, section='S', ib=dict(file='body.ib', format='R16_UINT'),
                               segments=[efmi_mod.Segment(0, 6, (), {'ps-t0': ((f, ()),)}) for f in 'abcde'])
        with mock.patch.object(Path, 'read_bytes', lambda _: struct.pack('<6H', *range(6))):groups, drawn, _ = efmi_geometry.index_groups(shell, part, 6)
        self.assertEqual((len({g.tobytes() for g, _ in groups}), drawn.tolist()), (5, [*range(6)]*5))
        for g, _ in groups:
            # The same triangles, each from one of its corners round the same way.
            self.assertEqual([np.roll(t, -int(t.argmin())).tolist() for t in g.reshape(-1, 3)], [[0, 1, 2], [3, 4, 5]])

    def test_rabbitfx_settextures_binds_the_maps_set_since_its_last_run_to_the_next_draws(self):
        text, files = resources('A', 'B', 'C')
        ini = component('Resource\\RabbitFx\\Diffuse = ref ResourceA\nResource\\RabbitFx\\LightMap = ref ResourceB\nrun = CommandList\\RabbitFx\\SetTextures\n'
                        'drawindexed = 3, 0, 0\nResource\\RabbitFX\\NormalMap = ref ResourceC\nrun = CommandList\\RabbitFX\\SetTextures\ndrawindexed = 3, 3, 0')
        first, second = self.textures(self.mod(ini+text, files))
        self.assertEqual(first, {'ps-t70': ((files[0], ()),), 'ps-t71': ((files[1], ()),)})
        self.assertEqual(second, {'ps-t72': ((files[2], ()),)})

    def test_rabbitfx_run_hands_its_cutout_and_glow_maps_to_the_draws_up_to_its_next_run(self):
        text, files = resources('A', 'B')
        run, draw = 'run = CommandList\\RabbitFX\\Run\n', 'drawindexed = 3, {}, 0\n'
        glow = '$\\RabbitFX\\Brightness = 5\nResource\\RabbitFX\\GlowMap = ref ResourceB\n'
        ini = component('Resource\\RabbitFX\\FXMap = ref ResourceA\n'+glow+run+draw.format(0)+draw.format(3)+glow+run+draw.format(6)+
                        glow+'$\\RabbitFX\\H = 40\n'+run+draw.format(9)+'Resource\\RabbitFX\\GlowMap = ref ResourceB\n'+run+draw.format(12))
        both, still, lit, hued, plain = self.textures(self.mod(ini+text, files))
        self.assertEqual(both, {'rabbitfx:cutout': ((files[0], ()),), 'rabbitfx:glow:5': ((files[1], ()),)})
        # A shifted hue is left out, for its colour would be wrong.
        self.assertEqual((still, lit, hued), (both, {'rabbitfx:glow:5': ((files[1], ()),)}, {}))
        # Each run sets them back.
        self.assertEqual(plain, {'rabbitfx:glow:1': ((files[1], ()),)})
        # So is one, or a brightness, that changes with the time.
        for moving in ('H = (time * 50) % 360', 'Brightness = 3 + time % 2'):
            with self.subTest(moving):
                self.assertEqual(self.textures(self.mod(component('$\\RabbitFX\\'+moving+'\nResource\\RabbitFX\\GlowMap = ref ResourceB\n'+run+draw.format(0))+text, files)), [{}])
        # Such a value is unknown wherever it is read.
        self.assertEqual(self.spans(self.mod(component('$\\RabbitFX\\Brightness = 3 + time % 2\ndrawindexed = $\\RabbitFX\\Brightness, 0, 0')).components), [(0, None)])

    def test_a_condition_of_a_thousand_terms_is_read(self):
        mod = self.mod(component('if '+' + '.join(['$x']*1500)+' == 3000\ndrawindexed = 30, 0, 0\nendif')+'\n[Constants]\nglobal $x = 2\n')
        self.assertEqual(self.spans(mod.components), [(0, 30)])

    def test_command_lists_that_double_at_each_step_are_refused_and_one_that_runs_itself_ends(self):
        twice = ''.join(f'\n[CommandList{n}]\nrun = CommandList{n+1}\nrun = CommandList{n+1}\n' for n in range(40))
        with self.assertRaisesRegex(ValueError, '^mod_too_large$'):self.mod(component('run = CommandList0')+twice)
        loop = self.mod(component('run = CommandListL')+'\n[CommandListL]\ndrawindexed = 30, 0, 0\nrun = CommandListL\n', name='loop')
        self.assertEqual(set(self.spans(loop.components)), {(0, 30)})
        # So does a list that is its own callback, and one that runs itself more than once is refused as its steps run out.
        custom = 'CommandList\\EFMIv1\\Callback_Component_DrawCustom = ref CommandList\\EFMIv1\\Component_DrawInstances\n'
        self.mod(component(custom+'run = CommandList\\EFMIv1\\Component_DrawInstances'), name='callback').components
        with mock.patch.object(efmi_mod, 'MAX_STEPS', 2000), self.assertRaisesRegex(ValueError, '^mod_too_large$'):
            efmi_mod.components(self.mod(component('run = CommandListL')+'\n[CommandListL]\nrun = CommandListL\nrun = CommandListL\n', name='fork'))

    def test_a_list_cut_off_by_the_depth_limit_is_read_where_a_shorter_way_reaches_it(self):
        text, files = resources('A')
        n = efmi_mod.MAX_DEPTH
        chain = ''.join(f'\n[CommandList{i}]\n'+(f'run = CommandList{i+1}\n' if i < n-1 else 'ps-t0 = ResourceA\n') for i in range(n))
        # The chain holds as many lists as an evaluation runs.
        self.assertEqual(self.mod('[TextureOverride_Component0]\nhash = 1111aaaa\nrun = CommandList0\n'+chain+text, files).slot_textures, [('ps-t0', files[0])])
        again = component('run = CommandList0\nrun = CommandList5')+chain+text
        self.assertEqual(self.mod(again, files, 'again').slot_textures, [('ps-t0', files[0])])

    def test_a_slot_with_open_candidates_has_no_known_format(self):
        text, files = resources('A')
        mod = self.mod(component('if ps-t1->format == 1\nps-t0 = ResourceA\nendif\nif ps-t0->format == 71\ndrawindexed = 3, 0, 0\nelse\ndrawindexed = 6, 0, 0\nendif')+text, files)
        formats = {'ps-t0': 71, 'ps-t1': None}
        self.assertEqual(self.spans(efmi_mod.components(mod, slot_formats=formats)), [(0, 3), (0, 6)])

    def test_a_draw_of_no_instances_draws_nothing(self):
        mod = self.mod(component('global $n = 0\ndrawindexedinstanced = 3, $n, 0, 0, 0\ndrawindexedinstanced = 3, 1, 3, 0, 0\ndrawindexedinstanced = 3, INSTANCE_COUNT, 6, 0, FIRST_INSTANCE'))
        self.assertEqual(self.spans(mod.components), [(3, 3), (6, 3)])

    def test_a_copied_resource_counts_as_the_resource(self):
        text, files = resources('A')
        self.assertEqual(self.mod(component('ps-t0 = copy ResourceA\ndrawindexed = 3, 0, 0')+text, files).slot_textures, [('ps-t0', files[0])])

    def test_a_shader_writing_one_buffer_of_a_pool_is_told_by_the_streams_that_draw_it(self):
        mod = self.mod(component('vb0 = ResourcePool[1]\ndrawindexed = 3, 0, 0')+'\n[ResourcePool]\n[CustomShaderMove]\ncs = move.hlsl\ncs-u0 = ResourcePool[0]\ndispatch = 1, 1, 1\n')
        self.assertEqual(mod.custom_shaders, {'CustomShaderMove': 'geometry'})

    def test_two_patches_in_inis_of_one_name_stay_two(self):
        patch = '\n[ShaderRegexCut.Pattern]\ntext = t{}\n'
        mod = self.mod('', extra=[('a/part.ini', patch.format(20)), ('b/part.ini', patch.format(21))], name='patches')
        self.assertEqual(mod.shader_patches, {'a/part.ini': {20}, 'b/part.ini': {21}})

    def test_bytes_after_the_last_mip_of_a_dds_are_not_read(self):
        path = self.root/'padded.dds'
        path.write_bytes(dds()+bytes(5))
        self.assertEqual(len(efmi_mod.read_dds(path).data), 16)
        path.write_bytes(dds()[:-1])
        with self.assertRaisesRegex(ValueError, 'texture_size'):efmi_mod.read_dds(path)

    def test_an_element_that_reads_before_the_one_ahead_of_it_is_no_layout(self):
        entry = lambda stride: dict(semantics=[dict(name='POSITION', format='R32G32B32_FLOAT', stride=stride), dict(name='NORMAL', format='R32G32B32_FLOAT', stride=12)])
        self.assertEqual(efmi_mod.json_layout(entry(12))[1][2], 12)
        self.assertIsNone(efmi_mod.json_layout(entry(-12)))


if __name__ == '__main__':
    unittest.main()
