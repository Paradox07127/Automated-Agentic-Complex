"""Which texture a draw of an EFMI mod sees, by the XXMI runtime's rules; synthetic inis only: no byte of a user mod or of game data."""
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import efmi_geometry, efmi_mod, import_outfit, mesh_codec, mod_settings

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

    def test_a_missing_file_only_a_mod_shader_register_reads_gives_no_warning(self):
        ini = resources('A')[0]+'\n[ResourceIcon]\nfilename = .\\res\\icon.dds\n\n[CommandListMenu]\nps-t100 = ResourceIcon\n' + \
            component(f'ps-t0 = ResourceA\n{CHECK}')
        self.assertEqual([w for w in self.mod(ini, ['Textures/a.dds']).warnings if w.startswith('file_missing')], [])

    # 1. Texture overrides fire only at a texture check.

    def test_the_override_last_in_match_priority_then_section_name_order_decides_a_hash(self):
        text, files = resources('A', 'B', 'C', 'D')
        ini = component('ResourceSelA = ref ResourceA\nResourceSelB = ref ResourceB\nResourceSelC = ref ResourceC\n'
                        'ResourceSelD = ref ResourceD\n'+CHECK+'\ndrawindexed = 30, 0, 0') + text + '''
[ResourceSelA]
[ResourceSelB]
[ResourceSelC]
[ResourceSelD]

[TextureOverrideHigh]
hash = 2222bbbb
match_priority = 1
this = ref ResourceSelA

[TextureOverrideLow]
hash = 2222bbbb
this = ref ResourceSelB

[TextureOverrideZ]
hash = 3333cccc
this = ref ResourceSelC

[TextureOverrideY]
hash = 3333cccc
this = ref ResourceSelD
'''
        [textures] = self.textures(self.mod(ini, files))
        self.assertEqual(textures['hash:2222bbbb'], (('Textures/a.dds', ()),))
        self.assertEqual(textures['hash:3333cccc'], (('Textures/c.dds', ()),))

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

    def test_a_draw_after_no_texture_check_gets_no_hash_texture(self):
        text, files = resources('A')
        override = '\n[ResourceSel]\n\n[TextureOverrideTex]\nhash = 2222bbbb\nthis = ref ResourceSel\n'
        unchecked = self.mod(component('ResourceSel = ref ResourceA\ndrawindexed = 30, 0, 0') + text + override, files, 'unchecked')
        self.assertEqual(self.textures(unchecked), [{}])
        own = self.mod(component('ResourceSel = ref ResourceA\ncheckTextureOverride = ps-t3\ndrawindexed = 30, 0, 0') + text + override, files, 'own')
        self.assertEqual(self.textures(own), [{'hash:2222bbbb': (('Textures/a.dds', ()),)}])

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

    # 2. Hash text.

    def test_a_hash_is_read_as_the_runtime_reads_it_and_a_section_of_no_hex_hash_is_skipped(self):
        ini = component('drawindexed = 30, 0, 0', 0, '0x0000ABCD') + component('drawindexed = 6, 0, 0', 1, 'abc', 6) + \
            component('drawindexed = 9, 0, 0', 2, '12g4', 9)
        mod = self.mod(ini)
        self.assertEqual([(o.section, o.hash) for o in mod.overrides], [('TextureOverride_Component0', '0000abcd'), ('TextureOverride_Component1', '00000abc')])
        self.assertEqual(sorted(mod.components), [0, 1])

    # 3. Filter slots.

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
        zero, one = 'filter:8cb4796369a42c84:BC7_UNORM_SRGB:16', 'filter:00000000000000ff::6'
        self.assertEqual(self.textures(mod), [{zero: (('Textures/texture0.dds', ()),), one: (('Textures/texture1.dds', ()),)}])
        self.assertEqual([(t.slot, t.filename) for t in mod.slot_textures], [(zero, 'Textures/texture0.dds'), (one, 'Textures/texture1.dds')])

    # 4. Toggles.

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

    # 5. Recursive inis.

    def test_the_inis_of_every_subfolder_load_in_the_runtime_s_order_but_disabled_ones(self):
        ini = component('ps-t0 = ResourceSub\ndrawindexed = 30, 0, 0')
        extra = [('b.ini', '[ResourceB]\nfilename = b.dds\n'), ('Sub/sub.ini', '[ResourceSub]\nfilename = Tex/sub.dds\n'),
                 ('a/a.ini', '[ResourceLower]\nfilename = ../b.dds\n'), ('DISABLED_Old/old.ini', component('drawindexed = 3, 0, 0', 1, '2222bbbb', 3)),
                 ('disabled.ini', '[ResourceGone]\n'), ('desktop.ini', '[ResourceDesk]\n'), ('Upper.INI', '[ResourceUpper]\n')]
        (self.root/'mod/Sub/Tex').mkdir(parents=True); (self.root/'mod/Sub/Tex/sub.dds').write_bytes(dds())
        mod = self.mod(ini, ['b.dds'], extra=extra)
        root = (self.root/'mod').resolve()
        self.assertEqual([p.relative_to(root).as_posix() for p in efmi_mod.ini_files(root)], ['b.ini', 'mod.ini', 'a/a.ini', 'Sub/sub.ini'])
        self.assertEqual(sorted(mod.components), [0])
        self.assertEqual(self.textures(mod), [{'ps-t0': (('Sub/Tex/sub.dds', ()),)}])
        self.assertEqual(sorted(mod.files), ['Sub/Tex/sub.dds', 'a/../b.dds', 'b.dds'])

    def test_a_section_name_in_two_inis_is_one_per_file_and_each_file_reads_its_own(self):
        ini = ('[Constants]\nglobal $top = 1\n\n[Present]\n$top_present = 1\n\n[ResourceTex]\nfilename = mod.dds\n'
               + component('ps-t0 = ResourceTex\ndrawindexed = 30, 0, 0'))
        sub = ('[Constants]\nglobal $sub = 1\n\n[Present]\n$sub_present = 1\n\n[ResourceTex]\nfilename = sub.dds\n'
               + component('ps-t0 = ResourceTex\ndrawindexed = 3, 0, 0', 1, '2222bbbb', 3))
        mod = self.mod(ini, ['mod.dds', 'Sub/sub.dds'], extra=[('Sub/sub.ini', sub)])
        self.assertEqual(self.textures(mod, 0), [{'ps-t0': (('mod.dds', ()),)}])
        self.assertEqual(self.textures(mod, 1), [{'ps-t0': (('Sub/sub.dds', ()),)}])
        self.assertEqual([mod.defaults[v] for v in ('$top', '$sub', '$top_present', '$sub_present')], [1.0]*4)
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

    def test_a_variable_two_inis_declare_is_each_file_s_own_and_another_file_names_it_by_namespace(self):
        def part(value, cid, h, more=''):
            return (f'[Constants]\nglobal $count = {value}\nglobal $object_detected = 0\n'
                    + component(f'if $count == {value}\n    drawindexed = 3, 0, 0\nelse\n    drawindexed = 3, 3, 0\nendif\n{more}', cid, h, 9))
        ini = part(1, 0, '1111aaaa', 'if $\\Part\\count == 2\n    drawindexed = 3, 6, 0\nendif')
        mod = self.mod(ini, extra=[('Sub/sub.ini', 'namespace = Part\n\n'+part(2, 1, '2222bbbb'))])
        self.assertEqual((self.spans(mod.components, 0), self.spans(mod.components, 1)), ([(0, 3), (6, 3)], [(0, 3)]))
        self.assertEqual({k: v for k, v in mod.defaults.items() if k.startswith(('$\\mod.ini\\', '$\\part\\'))},
                         {'$\\mod.ini\\count': 1.0, '$\\part\\count': 2.0, '$\\mod.ini\\object_detected': 1.0, '$\\part\\object_detected': 1.0})

    def test_a_variable_two_inis_declare_is_read_in_an_ini_whose_name_has_a_dash_or_a_space(self):
        body = '[Constants]\nglobal $show = 0\n'+component('if $show == 1\n    drawindexed = 3, 0, 0\nelse\n    drawindexed = 6, 3, 0\nendif')
        for i, name in enumerate(('part-a.ini', 'part a.ini')):
            with self.subTest(name=name):
                mod = self.mod('[Constants]\nglobal $show = 0\n', name=f'mod{i}', extra=[(name, body)])
                self.assertEqual(self.spans(mod.components), [(3, 6)])

    def test_a_plain_name_sets_the_variable_of_that_name_each_ini_declares(self):
        def part(n, h):
            return (f'namespace = ns_{n}\n[Constants]\nglobal $lod_level = 1\n[TextureOverride{n}IB]\nhash = {h}\n'
                    f'if $lod_level == 0\n  ib = Resource{n}IB\nendif\n[Resource{n}IB]\ntype = Buffer\nformat = DXGI_FORMAT_R32_UINT\nfilename = {n}.ib\n')
        root = self.root/'lod'
        for n, h in (('a', '00000001'), ('b', '00000002')):
            (root/n).mkdir(parents=True); (root/n/f'{n}.ini').write_text(part(n, h), encoding='utf-8'); (root/n/f'{n}.ib').write_bytes(bytes(12))
        (root/'mod.ini').write_text('', encoding='utf-8')
        mod = efmi_mod.load_mod(root)
        values = efmi_mod.with_values(mod.defaults, import_outfit.LOD0)
        self.assertEqual([import_outfit.bound_buffer(mod, o, values, 'ib') for o in mod.overrides], ['aIB', 'bIB'])

    def test_a_this_follows_the_values_under_every_test_the_run_reads(self):
        tests = {'Ne': '$x != 0', 'Bare': '$x', 'And': '$x && $y', 'Both': '$x == $y'}
        text, files = resources('A', 'B')
        ini = '[Constants]\nglobal $x = 0\nglobal $y = 1\n'+text+''.join(
            f'\n[TextureOverride{n}]\nhash = {i+1:08x}\nif {t}\n  this = ResourceA\nelse\n  this = ResourceB\nendif\n' for i, (n, t) in enumerate(tests.items()))
        mod = self.mod(ini, files)
        for x, y, want in ((0, 1, 'BBBB'), (1, 1, 'AAAA'), (1, 0, 'AABB')):
            with self.subTest(x=x, y=y):
                found = mod_settings.this_files(mod, dict(mod.defaults, **{'$x': float(x), '$y': float(y)}))
                self.assertEqual(''.join(found['TextureOverride'+n][1][-5].upper() for n in tests), want)

    def test_a_this_of_a_file_the_mod_does_not_ship_binds_none(self):
        text, files = resources('A', 'B')
        ini = '[Constants]\nglobal $x = 0\n'+text+'\n[TextureOverrideBody]\nhash = 1234abcd\nif $x == 0\n  this = ResourceA\nelse\n  this = ResourceB\nendif\n'
        mod = self.mod(ini, files[:1])
        self.assertEqual(mod_settings.this_files(mod, dict(mod.defaults, **{'$x': 1.0})), {'TextureOverrideBody': ('Textures/a.dds', None)})

    def test_an_ini_of_another_encoding_than_utf_8_loads(self):
        root = self.root/'gbk'; root.mkdir()
        (root/'mod.ini').write_bytes(('; 衣服开关\n'+component('drawindexed = 30, 0, 0')).encode('gbk'))
        self.assertEqual(sorted(efmi_mod.load_mod(root).components), [0])

    # 6. Comments.

    def test_only_a_line_starting_with_a_semicolon_is_a_comment(self):
        ini = component('; [mesh:Hat] [vertex_count:3]\ndrawindexed = 30, 0, 0') + \
            component('drawindexed = 6, 0, 0', 1, '2222bbbb ; hat', 6) + '\n; The hat colour\n[KeyHat] ; F1\nkey = VK_F1 ; the key\n'
        mod = self.mod(ini)
        self.assertEqual([o.hash for o in mod.overrides], ['1111aaaa'])
        [key] = mod.keys
        self.assertEqual((key['section'], key['key']), ('KeyHat', 'VK_F1 ; the key'))
        self.assertEqual(next(s.comment for s in mod.sections if s.name == 'KeyHat'), 'The hat colour')
        self.assertEqual([d.entry.part for d in mod.overrides[0].draws], ['Hat'])

    # 7. Slot format.

    def test_an_unbound_slot_s_format_is_minus_two(self):
        ini = component('ps-t5 = null\nif ps-t5->format == -2\n    drawindexed = 3, 0, 0\nendif\n'
                        'if ps-t7->format == -2\n    drawindexed = 3, 3, 0\nendif\nif ps-t0->format == 98\n    drawindexed = 3, 6, 0\nendif')
        mod = self.mod(ini)
        self.assertEqual(self.spans(mod.components), [(0, 3), (3, 3), (6, 3)])
        self.assertEqual(self.spans(efmi_mod.components(mod, None, {'ps-t0': 98})), [(0, 3), (3, 3), (6, 3)])
        self.assertEqual(self.spans(efmi_mod.components(mod, None, {'ps-t7': 98})), [(0, 3)])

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
        self.assertEqual(efmi_mod.calculate('ps->cb_size(6) == 17', lambda name: None), (None, False))

    def test_with_the_pass_s_programs_a_slot_bound_after_a_custom_shader_ran_keeps_its_earlier_file(self):
        sections, files = resources('Atlas', 'Quad', 'Gloss', 'Next')
        body = ('ps-t17 = ResourceAtlas\nrun = CustomShaderUV\nps-t17 = ResourceQuad\nps-t18 = ResourceGloss\ndrawindexed = 3, 0, 0\n'
                'ps-t17 = ResourceNext\ndrawindexed = 3, 3, 0')
        mod = self.mod(component(body)+sections+'\n[CustomShaderUV]\ncs = uv.hlsl\ndispatch = 1, 1, 1\n', files)
        facts = ({'ps-t17': 99, 'ps-t18': 98}, {'ps': {6: 17}, 'vs': {3: 11}})
        segments = efmi_mod.components(mod, None, *facts)[0].segments
        self.assertEqual([efmi_geometry.slot_files(s.textures) for s in segments],
                         [{'ps-t17': 'Textures/atlas.dds', 'ps-t18': 'Textures/gloss.dds'}, {'ps-t17': 'Textures/next.dds', 'ps-t18': 'Textures/gloss.dds'}])
        self.assertEqual([efmi_geometry.slot_files(t)['ps-t17'] for t in self.textures(mod)], ['Textures/quad.dds', 'Textures/next.dds'])

    # 8. Color space.

    def test_a_resource_s_color_space_is_kept_by_its_file(self):
        ini = component('drawindexed = 30, 0, 0') + '''
[ResourceA]
filename = Textures\\a.dds
color_space = sRGB

[ResourceB]
filename = Textures/b.dds
color_space = LINEAR

[ResourceC]
filename = Textures/c.dds
'''
        mod = self.mod(ini, ['Textures/a.dds', 'Textures/b.dds', 'Textures/c.dds'])
        self.assertEqual(mod.color_spaces, {'Textures/a.dds': 'srgb', 'Textures/b.dds': 'linear'})

    def test_a_slot_holding_a_texture_of_a_color_space_has_that_variant_s_format(self):
        ini = component('ps-t0 = ResourceA\nif ps-t0->format == 99\n    drawindexed = 3, 0, 0\nendif') + \
            '\n[ResourceA]\nfilename = Textures/a.dds\ncolor_space = sRGB\n'
        self.assertEqual(self.spans(self.mod(ini, ['Textures/a.dds']).components), [(0, 3)])

    def test_an_if_chain_is_decided_once_though_its_body_changes_the_test(self):
        ini = '[Constants]\nglobal $x = 1\n' + component(
            'if $x == 1\n    $x = 0\n    drawindexed = 3, 0, 0\nelse\n    drawindexed = 3, 3, 0\nendif', count=6)
        self.assertEqual(self.spans(self.mod(ini).components), [(0, 3)])

    # 9. Untrusted sizes are refused before what they would allocate.

    def test_a_custom_shader_s_state_is_read_from_its_blend_and_depth_keys_and_its_pixel_shader(self):
        shaders = {'Veil': BLEND, 'Solid': 'blend = ADD ONE ZERO\ndepth_write_mask = ZERO\n', 'Deep': 'blend = ADD ONE ONE\n',
                   'Off': 'blend = disable\ndepth_write_mask = ZERO\n', 'Cut': 'ps = hlsl\\cut.hlsl\ncull = none\n',
                   'Paint': 'ps = hlsl/paint.hlsl\n', 'Gone': 'ps = hlsl/gone.hlsl\n'}
        ini = ''.join(f'\n[CustomShader{n}]\n{body}drawindexed = 3, 0, 0\n' for n, body in shaders.items())
        paint = CLIP_HLSL.replace('void main(float2 uv : TEXCOORD0)', 'float4 main(float2 uv : TEXCOORD0) : SV_Target')
        mod = self.mod(ini, extra=[('hlsl/cut.hlsl', CLIP_HLSL), ('hlsl/paint.hlsl', paint)])
        self.assertEqual(mod.shader_states, {'CustomShaderVeil': 'blend', 'CustomShaderCut': 'clip'})
        self.assertEqual(mod.clip_masks, {'CustomShaderCut': (110, 3, 0.5)})

    def test_a_clip_reads_as_a_cutout_only_at_the_texel_of_frac_uv_below_a_constant(self):
        self.assertEqual(efmi_mod.hlsl_cutout(CLIP_HLSL.replace('.a - 0.5', '.r - 0.25')), (110, 0, 0.25))
        self.assertIsNone(efmi_mod.hlsl_cutout(CLIP_HLSL.replace('frac(uv)', 'uv')))
        self.assertIsNone(efmi_mod.hlsl_cutout(CLIP_HLSL.replace('.a - 0.5', '.a * 0.5')))

    def test_a_draw_under_a_custom_shader_of_a_state_names_it(self):
        ini = (f'\n[CustomShaderVeil]\n{BLEND}run = CommandListVeil\n\n[CommandListVeil]\ndrawindexed = 3, 3, 0\n'
               '\n[CustomShaderCut]\nps = hlsl/cut.hlsl\ndrawindexed = 3, 6, 0\n'
               + component('drawindexed = 3, 0, 0\nrun = CustomShaderVeil\nrun = CustomShaderCut'))
        mod = self.mod(ini, extra=[('hlsl/cut.hlsl', CLIP_HLSL)])
        self.assertEqual([(s.first, s.state) for s in mod.components[0].segments], [(0, None), (3, 'CustomShaderVeil'), (6, 'CustomShaderCut')])

    def test_a_variable_a_shader_override_sets_is_the_game_shader_s_so_the_draws_it_guards_are_drawn(self):
        ini = ('\n[Present]\n$route = 0\n\n[ShaderOverrideRoute]\nhash = 0123456789abcdef\n$route = 1\npost $route = 0\n'
               + component('if $route == 1\n    drawindexed = 3, 3, 0\nendif\ndrawindexed = 3, 0, 0'))
        self.assertEqual(self.spans(self.mod(ini).components), [(3, 3), (0, 3)])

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

    def test_a_shape_keyed_pool_slot_draws_the_positions_constants_copied_into_it_for_that_component(self):
        ini = '''[Constants]
global $component_id = 0
global $shapekey_id = 0
global $shapekey_value = 0
global $uid = 0
run = CommandListInitializeShapeKeys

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

    def test_the_inis_past_the_total_size_are_refused_before_they_are_read(self):
        root = self.root/'inis'; root.mkdir()
        for n in range(3):(root/f'{n}.ini').write_text(f'[Notes{n}]\n' + 'line = 1\n'*20, encoding='utf-8')
        with mock.patch.object(efmi_mod, 'MAX_TOTAL_BYTES', (root/'0.ini').stat().st_size*2), \
                mock.patch.object(efmi_mod, 'parse_ini', wraps=efmi_mod.parse_ini) as parse:
            with self.assertRaisesRegex(ValueError, 'mod_too_large'):efmi_mod.load_mod(root)
        self.assertEqual(parse.call_count, 2)


if __name__ == '__main__':
    unittest.main()
