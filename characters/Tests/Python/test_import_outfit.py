"""Synthetic fixtures only: no byte of a user mod or of game data."""
from array import array
from pathlib import Path
import struct
import sys
import tempfile
import unittest

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import efmi_geometry, efmi_mod, import_outfit, mod_settings, outfit_compose

# Component 0 drawing its list CommandList_Draw0.
COMPONENT = '''
[TextureOverride_Component0]
hash = 1111aaaa
match_index_count = 30
$\\EFMIv1\\component_id = 0
run = CommandList_Draw0
'''


def key(name, variable, kind='toggle', extra=''):
    return f'\n[Key{name}]\nkey = {name}\ntype = {kind}\n{extra}{variable} = 1\n'


def dds():
    header = bytearray(124)
    struct.pack_into('<7I', header, 0, 124, 0x1007, 4, 4, 0, 0, 1)
    struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
    return b'DDS '+bytes(header)+struct.pack('<5I', 98, 3, 0, 1, 0)+bytes(16)


class ImportOutfitTests(unittest.TestCase):

    def test_mod_folder_imported_once(self):
        pack = dict(appearances=[dict(id='mod_ink', source=dict(folder='Ink'))])
        with self.assertRaisesRegex(ValueError, 'duplicate_appearance'):import_outfit.new_appearance(pack, 'Ink', 'efmi', None, 'Ink')
        self.assertEqual(import_outfit.new_appearance(pack, 'Ink 2', 'efmi', None, 'ink')['id'], 'mod_ink-2')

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

    def test_a_variable_computed_from_two_switches_draws_under_both_of_their_values(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $both = 0\nglobal $differ = 0\n'+key('A', '$a')+key('B', '$b')+
               '\n[Present]\nrun = CommandListDerive\n\n[CommandListDerive]\n$both = ($a == 1 && $b == 1)\n$differ = ($a != $b)\n'+COMPONENT+
               '\n[CommandList_Draw0]\ndrawindexed = 3, 0, 0\nif $both\n    drawindexed = 3, 3, 0\nendif\nif $differ\n    drawindexed = 3, 6, 0\nendif\n')
        plan = self.plan(self.mod(ini))
        self.assertEqual({k: e[0] for k, e in plan.extras.items()}, {(0, (3, 3)): {'a': [1], 'b': [1]}})
        self.assertEqual(plan.used(), ['a', 'b'])
        # Drawn where exactly one of them is on: no condition of each switch's values apart.
        self.assertEqual(plan.warnings, ['condition_unsupported:TextureOverride_Component0'])

    def test_a_value_that_leaves_a_slot_unbound_switches_its_file_for_the_template_s(self):
        ini = ('[Constants]\nglobal persist $plain = 0\n'+key('P', '$plain')+COMPONENT+
               '\n[CommandList_Draw0]\nif $plain == 0\n    ps-t0 = ResourceA\nendif\ndrawindexed = 3, 0, 0\n\n[ResourceA]\nfilename = Textures/a.dds\n')
        plan = self.plan(self.mod(ini, {'Textures/a.dds': dds()}))
        self.assertEqual(plan.slots, {(0, 'ps-t0'): ('Textures/a.dds', [('plain', 1, None)])})
        self.assertEqual(plan.used(), ['plain'])

    def test_a_texture_only_two_switches_together_choose_is_warned(self):
        ini = ('[Constants]\nglobal persist $a = 0\nglobal persist $b = 0\nglobal $both = 0\n'+key('A', '$a')+key('B', '$b')+
               '\n[Present]\nrun = CommandListDerive\n\n[CommandListDerive]\n$both = ($a == 1 && $b == 1)\n'+COMPONENT+
               '\n[CommandList_Draw0]\nif $both\n    ps-t0 = ResourceA\nendif\ndrawindexed = 3, 0, 0\n\n[ResourceA]\nfilename = Textures/a.dds\n')
        plan = self.plan(self.mod(ini, {'Textures/a.dds': dds()}))
        self.assertEqual(plan.warnings, ['condition_unsupported:TextureOverride_Component0'])

    def test_a_menu_picture_of_one_byte_per_channel_pixels_is_downsampled_without_the_block_path(self):
        header = bytearray(124)
        struct.pack_into('<7I', header, 0, 124, 0x1007, 128, 128, 0, 0, 1)
        struct.pack_into('<2I4s', header, 72, 32, 0x4, b'DX10')
        (self.root/'menu.dds').write_bytes(b'DDS '+bytes(header)+struct.pack('<5I', 28, 3, 0, 1, 0)+bytes(128*128*4))
        self.assertTrue(mod_settings.picture(self.root/'menu.dds').startswith('data:image/png;base64,'))


if __name__ == '__main__':
    unittest.main()
