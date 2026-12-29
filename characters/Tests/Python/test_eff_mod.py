"""Synthetic fixtures only: no byte of a user mod or of game data."""
import hashlib
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zlib

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import eff_mod

# Offsets of Unity's built-in common string table the fixture typetree uses; every other string is in its own buffer.
COMMON = {'AABB': 0, 'Array': 49, 'Base': 55, 'bool': 76, 'char': 81, 'data': 106, 'float': 161, 'int': 222, 'Matrix4x4f': 245,
          'm_Name': 427, 'size': 795, 'string': 840, 'TypelessData': 894, 'UInt64': 921, 'UInt8': 928, 'unsigned int': 934,
          'vector': 981, 'Vector3f': 997}
ALIGN = 0x4000
POSITIONS = [(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.5)]
TBN = [0x11223344, 0x55667788, 0x99aabbcc]
UVS = [(0.0, 0.0), (1.0, 0.0), (0.25, 0.75)]
WEIGHTS = [(65535, 0, 0, 0), (32768, 32767, 0, 0), (0, 65535, 0, 0)]
BONE_INDICES = [(0, 0, 0, 0), (0, 1, 0, 0), (1, 0, 0, 0)]
BONES = [zlib.crc32(b'Root/a'), zlib.crc32(b'Root/a/b')]
# Row-major e00..e33; the second carries a translation in e03 e13 e23.
BINDPOSES = [[1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0],
             [1.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0, -1.0, 0.0, 0.0, 1.0, 2.0, 0.0, 0.0, 0.0, 1.0]]
ROOT_HASH = zlib.crc32(b'Root')


def array_of(item, meta=ALIGN):
    return ('Array', 'Array', -1, meta, True, [('int', 'size', 4, 0, False, []), item])


def leaf(type_, name, size, meta=0):
    return (type_, name, size, meta, False, [])


def struct_of(type_, name, *children, meta=0):
    return (type_, name, -1, meta, False, list(children))


def string(name):
    return struct_of('string', name, array_of(leaf('char', 'data', 1)))


def vector(name, item):
    return struct_of('vector', name, array_of(item))


U32 = lambda name: leaf('unsigned int', name, 4)
MESH_TREE = struct_of('Mesh', 'Base',
    string('m_Name'),
    vector('m_SubMeshes', struct_of('SubMesh', 'data', *map(U32, ('firstByte', 'indexCount')), leaf('int', 'topology', 4),
                                    *map(U32, ('baseVertex', 'firstVertex', 'vertexCount')))),
    struct_of('BlendShapeData', 'm_Shapes', vector('shapes', struct_of('MeshBlendShape', 'data', U32('firstVertex'), U32('vertexCount')))),
    vector('m_BindPose', struct_of('Matrix4x4f', 'data', *(leaf('float', f'e{r}{c}', 4) for r in range(4) for c in range(4)))),
    vector('m_BoneNameHashes', U32('data')),
    U32('m_RootBoneNameHash'),
    leaf('bool', 'm_IsReadable', 1, ALIGN),
    leaf('int', 'm_IndexFormat', 4),
    vector('m_IndexBuffer', leaf('UInt8', 'data', 1)),
    struct_of('VertexData', 'm_VertexData', U32('m_VertexCount'),
              vector('m_Channels', struct_of('ChannelInfo', 'data', *(leaf('UInt8', n, 1) for n in ('stream', 'offset', 'format', 'dimension')))),
              ('TypelessData', 'm_DataSize', -1, ALIGN, True, [leaf('int', 'size', 4), leaf('UInt8', 'data', 1)])),
    struct_of('StreamingInfo', 'm_StreamData', leaf('UInt64', 'offset', 8), U32('size'), string('path')))
BUNDLE_TREE = struct_of('AssetBundle', 'Base', string('m_Name'))


def type_tree(tree):
    """(nodes, string buffer) of a typetree as Unity 2021 stores it: 32-byte rows by depth, names in a buffer or the common table."""
    rows, strings = [], bytearray()
    def offset(text):
        if text in COMMON:return 0x80000000 | COMMON[text]
        at = strings.find(text.encode()+b'\0')
        if at < 0:at = len(strings); strings.extend(text.encode()+b'\0')
        return at
    def walk(node, level):
        type_, name, size, meta, is_array, children = node
        rows.append(struct.pack('<HBBIIiiiQ', 1, level, int(is_array), offset(type_), offset(name), size, len(rows), meta, 0))
        for c in children:walk(c, level+1)
    walk(tree, 0)
    return b''.join(rows), bytes(strings)


def aligned(data):
    return data+bytes(-len(data) % 4)


def sized(data):
    return aligned(struct.pack('<i', len(data))+data)


def vertex_data():
    """Channels 0 and 1 in stream 0, 4 in stream 1, 12 and 13 in stream 2; each stream padded to 16 bytes."""
    streams = [b''.join(struct.pack('<3fI', *p, t) for p, t in zip(POSITIONS, TBN)), b''.join(struct.pack('<2f', *uv) for uv in UVS),
               b''.join(struct.pack('<4H4B', *w, *i) for w, i in zip(WEIGHTS, BONE_INDICES))]
    data = b''.join(s+bytes(-len(s) % 16) for s in streams)
    channels = [(0, 0, 0, 0)]*14
    channels[0], channels[1], channels[4], channels[12], channels[13] = (0, 0, 0, 3), (0, 12, 0, 0x31), (1, 0, 0, 2), (2, 0, 4, 4), (2, 8, 6, 4)
    return channels, data


def mesh_object(base_vertex=0):
    channels, data = vertex_data()
    out = sized(b'Cloth')
    out += struct.pack('<i6I', 1, 4, 3, 0, base_vertex, 0, len(POSITIONS))
    out += struct.pack('<i', 0)
    out += struct.pack('<i', len(BINDPOSES))+b''.join(struct.pack('<16f', *m) for m in BINDPOSES)
    out += struct.pack(f'<i{len(BONES)}I', len(BONES), *BONES)
    out += struct.pack('<I', ROOT_HASH)
    out += aligned(b'\1')
    out += struct.pack('<i', 0)
    out += sized(struct.pack('<5H', 7, 7, 0, 1, 2))
    out += struct.pack('<Ii', len(POSITIONS), len(channels))+b''.join(bytes(c) for c in channels)
    out += sized(data)
    out += struct.pack('<QI', 0, 0)+sized(b'')
    return out


def serialized_file(mesh):
    """A version-22 SerializedFile with an AssetBundle object and one Mesh object, little-endian metadata, typetrees on."""
    bundle = sized(b'bundle')
    meta = b'2021.3.34f5\0'+struct.pack('<iBi', 19, 1, 2)
    for class_id, tree in ((142, BUNDLE_TREE), (43, MESH_TREE)):
        nodes, strings = type_tree(tree)
        meta += struct.pack('<iBh', class_id, 0, -1)+bytes(16)+struct.pack('<ii', len(nodes)//32, len(strings))+nodes+strings
        meta += struct.pack('<i', 0)
    meta += struct.pack('<i', 2)
    for path_id, start, size, type_index in ((1, 0, len(bundle), 0), (2, len(bundle), len(mesh), 1)):
        meta += bytes(-(48+len(meta)) % 4)
        meta +=struct.pack('<qqIi', path_id, start, size, type_index)
    meta += struct.pack('<iii', 0, 0, 0)+b'\0'
    data_offset = 48+len(meta)+(-(48+len(meta)) % 16)
    file_size = data_offset+len(bundle)+len(mesh)
    header = struct.pack('>4IB3sIQQQ', 0, 0, 22, 0, 0, b'\0\0\0', len(meta), file_size, data_offset, 0)
    return (header+meta).ljust(data_offset, b'\0')+bundle+mesh


def effres(kind, meta=b'', payload=b''):
    return struct.pack('<16s2I2Q', b'EFF_AUTHOR_FILE3', 3, kind, len(meta), len(payload))+hashlib.sha256(meta).digest()+meta+payload


def mesh_effres(base_vertex=0):
    return effres(1, b'\x1e\0\0\0\0\0\0\0EFF_AUTHOR_RESOURCE_METADATA/3', bytes(128)+serialized_file(mesh_object(base_vertex))+b'EFFMESH\0tail')


def controls_effres(defaults, keys):
    """A controls .effres declaring the variables `defaults` (name -> default), one shape slider and `keys` ((section, variable,
    type, label, values) each), then part records this reader skips."""
    def text(s):
        raw = s.encode()
        return struct.pack('<Q', len(raw))+raw
    meta = text('EFF_AUTHOR_RESOURCE_METADATA/3')+struct.pack('<2Q', 6, 1)
    meta += struct.pack('<Q', len(defaults))+b''.join(text(n)+struct.pack('<d', v) for n, v in defaults.items())
    meta += struct.pack('<Q', len(defaults))+b''.join(text(n) for n in defaults)
    meta += struct.pack('<Q', 1)+text('$shape_open')+text('Open')+struct.pack('<2d', 0, 1)
    meta += struct.pack('<Q', len(keys))+b''.join(text(s)+text(v)+text(t)+struct.pack('<Q2d', 0x61, 0, 1)+text(label)+
                                                 struct.pack(f'<Q{len(values)}d', len(values), *values) for s, v, t, label, values in keys)
    return effres(6, meta+struct.pack('<Q', 1)+text('PartExtra'))


MOD_INI = """[Mod]
format=3
id=fixture_mod
key_switch_enabled=1

[Constants]

[TextureSkin]
path=textures/skin.effres
dds=textures/skin.dds

[TextureSkinNormal]
path=textures/skin_n.effres
dds=textures/skin_n.dds
linear=true

[MaterialBody]
path=materials/body.effres
source.path=assets/m_body.mat
source.asset=M_actor_test_body_01
texture._BaseMap=TextureSkin
texture._BumpMap=TextureSkinNormal

[Mesh_PartBody]
path=meshes/body.effres

[PartBody]
mesh=Mesh_PartBody
visible=true
material_slot=0
material=MaterialBody

[Mesh_PartExtra]
path=meshes/extra.effres

[PartExtra]
mesh=Mesh_PartExtra
visible=false
material_slot=1

[ReplaceBody]
target.path=assets/s_body_lod0.asset
target.asset=S_actor_test_body_01_lod0
target.bundle=bundles/windows/main/0.ab
parts=PartBody,PartExtra
lod.1.asset=S_actor_test_body_01_lod1

[ReplaceCloth]
target.asset=S_actor_test_cloth_01_lod0
handling=skip

[ResourceControls]
type=controls
path=controls.effres
"""


def mod_fixture(root, ini=MOD_INI):
    files = {'textures/skin.effres': effres(3), 'textures/skin.dds': b'DDS ', 'textures/skin_n.effres': effres(3),
             'textures/skin_n.dds': b'DDS ', 'materials/body.effres': effres(2, b'm', b'format=EFFMAT'),
             'meshes/body.effres': mesh_effres(), 'meshes/extra.effres': mesh_effres(), 'controls.effres': effres(6, b'c'),
             'mod.ini': ini.encode()}
    for name, data in files.items():
        (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_bytes(data)
    return root


class EffModTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name).resolve()
        self.root = mod_fixture(self.dir/'mod')

    def tearDown(self):
        self.tmp.cleanup()

    def test_switches_show_and_hide_only_the_affected_part(self):
        expression = '$Switch_A == false && !($switch_b != 1)'
        mod_fixture(self.root, MOD_INI.replace('visible=false', 'visible='+expression))
        (self.root/'controls.effres').write_bytes(controls_effres({'$Switch_A': 1.0, '$switch_b': 0.0, '$shape_open': 0.0},
                                                                  [('KeySwitch1', '$Switch_A', 'cycle', '上衣', [0, 1])]))
        mod = eff_mod.load_eff(self.root)
        part = mod.parts['PartExtra']
        self.assertFalse(eff_mod.visible(part, mod.defaults))
        self.assertTrue(eff_mod.visible(part, {'$switch_a': 0.0, '$switch_b': 1.0}))
        self.assertTrue(eff_mod.visible(mod.parts['PartBody'], mod.defaults))

    def test_a_material_file_s_changes_are_read_and_one_it_cannot_apply_is_kept_to_report(self):
        text = b'format=EFFMAT\nsource=assets/m.mat\nfloat._Glow=0.5\nkeyword._ALPHABLEND_ON=1\nkeyword._ALPHATEST_ON=0\nrender_queue=3000\ncolor._Tint=1,0,0,1\nfloat._Rough = 0.3\nfloat._Cull=nan\nfloat._Big=1e42\nkeyword._EMISSION\n'
        (self.root/'materials/body.effres').write_bytes(effres(2, b'm', text))
        mod = eff_mod.load_eff(self.root); material = mod.materials['MaterialBody']
        self.assertEqual((material.floats, material.keywords, material.unread),
                         ({'_Glow': 0.5, '_Rough': 0.3}, {'_ALPHABLEND_ON': True, '_ALPHATEST_ON': False}, ['color._Tint', 'float._Cull', 'float._Big', 'keyword._EMISSION']))
        self.assertEqual((mod.parts['PartExtra'].material, mod.parts['PartExtra'].slot), (None, 1))
        # A file that does not read changes nothing of the game's material, and the outfit loads.
        (self.root/'materials/body.effres').write_bytes(b'EFF_AUTH')
        material = eff_mod.load_eff(self.root).materials['MaterialBody']
        self.assertEqual((material.floats, material.keywords, material.unread), ({}, {}, ['body.effres']))

    def test_read_mesh(self):
        mesh = eff_mod.read_mesh(self.root/'meshes/body.effres')
        self.assertEqual(mesh.channels[0].data, b''.join(struct.pack('<3f', *p) for p in POSITIONS))
        self.assertEqual(mesh.channels[4].data, b''.join(struct.pack('<2f', *uv) for uv in UVS))
        self.assertEqual((mesh.channels[12].format, mesh.channels[12].data), (4, b''.join(struct.pack('<4H', *w) for w in WEIGHTS)))
        self.assertEqual((mesh.channels[13].format, mesh.channels[13].data), (6, b''.join(bytes(i) for i in BONE_INDICES)))
        self.assertEqual([list(s) for s in mesh.submeshes], [[0, 1, 2]])
        self.assertEqual(mesh.bone_hashes, BONES)
        self.assertEqual(mesh.bindposes, BINDPOSES)

    def test_rejects_an_index_past_the_vertices_by_its_base_vertex(self):
        for base in (3, 2**32-1):
            with self.subTest(base=base):
                (self.root/'meshes/body.effres').write_bytes(mesh_effres(base))
                with self.assertRaisesRegex(ValueError, r'^unsupported_mod:eff_mesh:body\.effres:index_range$'):
                    eff_mod.read_mesh(self.root/'meshes/body.effres')

    def test_rejects_path_escaping_the_mod(self):
        (self.dir/'x.effres').write_bytes(mesh_effres())
        mod_fixture(self.root, MOD_INI.replace('path=meshes/extra.effres', 'path=../x.effres'))
        with self.assertRaisesRegex(ValueError, r'^unsafe_path$'):eff_mod.load_eff(self.root)

if __name__ == '__main__':
    unittest.main()
