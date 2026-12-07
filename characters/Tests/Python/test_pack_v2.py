"""Synthetic fixtures only: a small v1 package built here, no character data."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
import zipfile

PACKAGING = Path(__file__).resolve().parents[2]/'packaging'
sys.path[:0] = [str(PACKAGING)]
import container  # noqa: E402
import pack_v2  # noqa: E402
import package_format as pf  # noqa: E402

C = 'runtime/characters/t/'


def sha(data):return hashlib.sha256(data).hexdigest()


def ref(file, data):return dict(file=file, sha256=sha(data), byte_count=len(data))


def frame(names):
    """A vulkan/frame.bin whose only records are one blob per name."""
    strings = bytearray(b'\0'); blobs = b''
    for name in names:
        blobs += pf.table_struct('blobs').pack(dict(sha256=bytes(32), size=0, file=len(strings))); strings += name.encode()+b'\0'
    bodies = {t: b'' for t in pf.TABLES}; bodies.update(strings=bytes(strings), blobs=blobs)
    return pack_v2.frame_bytes(dict(pf.STRUCTS['Header'].defaults(), magic=pf.MAGIC, version=pf.VERSION, header_bytes=pf.STRUCTS['Header'].size), bodies)


def v1_package(path):
    indices, position, material, keys = b'\1\0\2\0\3\0', b'\0'*36, b'\7'*16, b'EFKEY002'+b'\5'*8
    files = {name: data for name, data in [('indices', indices), ('position', position), ('material', material)]}
    hashed = {k: 'Files/%s.bytes' % sha(v) for k, v in files.items()}
    draw = dict(mesh='Body:main', material='M_body', pass_name='ForwardLit', index_component_bytes=2, indices=ref(hashed['indices'], indices),
                attributes=[dict(location=0, source_channel=0, **ref(hashed['position'], position))],
                resources=[dict(set=1, binding=0, names=['UnityPerMaterial'], **ref(hashed['material'], material))],
                stages=[dict(stage=0, source_spirv_sha256='ab'*32)])
    clip = lambda name: json.dumps(dict(schema='metal-actor-clip-v1', keys=ref('clips/%s.keys' % name, keys), oracle=ref('clips/%s.oracle' % name, b'x'))).encode()
    rig = b'{"nodes": []}'
    physics = b'{"m_Name": "cloth"}'
    members = {
        'character.json': json.dumps(dict(id='t', version='1.0.0', components=dict(render=dict(native_bundle=dict(file='runtime/bundle.json'))))).encode(),
        'runtime/bundle.json': json.dumps(dict(schema='metal-native-character-bundle/v1', scene=dict(objects=dict(file='scene/objects.json')), characters=[dict(
            id='t', source=dict(file='characters/t/source/manifest.json'), actor_archive=dict(file='characters/t/actor/manifest.json'),
            vulkan_frame=dict(file='characters/t/vulkan/frame.bin'))])).encode(),
        'runtime/scene/objects.json': b'{"schema": "endfield-scene-objects-v1"}',
        C+'source/manifest.json': json.dumps(dict(schema='endfield-native-character-manifest-v1', draws=[draw]), indent=2).encode(),
        C+'actor/manifest.json': json.dumps(dict(schema='metal-actor-source-export-v1', rig=ref('rig.json', rig), clips=[
            dict(name='A', **ref('clips/A.json', clip('A'))), dict(name='SourceUI_A', **ref('clips/SourceUI_A.json', clip('SourceUI_A')))])).encode(),
        C+'actor/rig.json': rig, C+'actor/clips/A.json': clip('A'), C+'actor/clips/SourceUI_A.json': clip('SourceUI_A'),
        C+'actor/clips/A.keys': keys, C+'actor/clips/SourceUI_A.keys': keys,
        C+'interaction/bone-physics.json': json.dumps(dict(schema='metal-actor-bone-physics/v2', source_glb_sha256='cd'*32,
                                                         source_files=[ref('physics-source/cab-0123456789abcdef0123-42.json', physics)])).encode(),
        C+'interaction/physics-source/cab-0123456789abcdef0123-42.json': physics,
        C+'vulkan/frame.bin': frame(['source/'+hashed['indices'], 'actor/clips/SourceUI_A.keys']),
    }
    members.update({C+'source/'+hashed[k]: v for k, v in files.items()})
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_STORED) as z:
        for name, data in members.items(): z.writestr(name, data)


class ConvertTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(); root = Path(self.dir.name)
        v1 = root/('t-1.0.0'+pack_v2.V1_EXTENSION); v1_package(v1); (root/'out').mkdir()
        self.path, self.report = pack_v2.convert(v1, root/'out')
        self.package = container.Package(self.path)
        self.json = {n: json.loads(self.package.read(n)) for n in self.package.names() if n.endswith('.json')}

    def tearDown(self):self.dir.cleanup()

    def test_names(self):
        self.assertEqual(self.path.name, 't-1.0.0'+pack_v2.EXTENSION)
        self.assertEqual(self.package.names(), sorted([
            'actor/clips/A.json', 'actor/clips/A.keys', 'actor/clips/SourceUI_A.json', 'actor/manifest.json', 'actor/rig.json', 'bundle.json',
            'character.json', 'interaction/bone-physics.json', 'scene/objects.json', 'source/buffers/UnityPerMaterial.bin', 'source/manifest.json',
            'source/meshes/Body_main/position.bin', 'source/meshes/Body_main/submesh0.idx16', 'vulkan/frame.bin']))
        self.assertFalse([n for n in self.package.names() if re.search('[0-9a-f]{16}', n)])

    def test_references_name_entries_from_the_root(self):
        draw = self.json['source/manifest.json']['draws'][0]
        self.assertEqual(draw['indices'], dict(file='source/meshes/Body_main/submesh0.idx16'))
        self.assertEqual(draw['attributes'][0]['file'], 'source/meshes/Body_main/position.bin')
        self.assertEqual(draw['stages'][0]['source_spirv_sha256'], 'ab'*32)
        self.assertEqual(self.json['character.json']['components']['render']['native_bundle']['file'], 'bundle.json')
        self.assertEqual(self.json['bundle.json']['characters'][0]['source']['file'], 'source/manifest.json')
        self.assertEqual(self.json['actor/manifest.json']['clips'][1], dict(name='SourceUI_A', file='actor/clips/SourceUI_A.json'))
        self.assertEqual(set(self.json['actor/manifest.json']['rig']), {'file', 'sha256'})
        files = []

        def walk(v):
            if isinstance(v, dict):
                if 'file' in v: files.append(v['file'])
                for c in v.values(): walk(c)
            elif isinstance(v, list):
                for c in v: walk(c)
        for doc in self.json.values(): walk(doc)
        self.assertTrue(files)
        self.assertEqual([f for f in files if f not in self.package], [])

    def test_shared_payload_stored_once(self):
        for clip in ('A', 'SourceUI_A'):
            self.assertEqual(self.json['actor/clips/%s.json' % clip], dict(schema='metal-actor-clip-v1', keys=dict(file='actor/clips/A.keys')))
        h, bodies, rows = pack_v2.frame_tables(self.package.read('vulkan/frame.bin'))
        self.assertEqual([pack_v2.text(bodies['strings'], b['file']) for b in rows['blobs']], ['source/meshes/Body_main/submesh0.idx16', 'actor/clips/A.keys'])

    def test_dropped_family_and_its_references(self):
        self.assertFalse(self.package.names('interaction/physics-source/'))
        self.assertEqual(self.json['interaction/bone-physics.json'], dict(schema='metal-actor-bone-physics/v2'))
        self.assertEqual(self.report['dropped_refs']['physics-source'], 1)
        self.assertEqual(self.report['removed_keys']['source_glb_sha256'], 1)

    def test_entries_stored_and_aligned(self):
        with zipfile.ZipFile(self.path) as z:
            self.assertEqual({i.compress_type for i in z.infolist()}, {zipfile.ZIP_STORED})
        self.assertEqual([n for n, (start, _) in self.package.entries.items() if start % container.ALIGN], [])
        self.assertEqual(self.package.read('actor/clips/A.keys'), b'EFKEY002'+b'\5'*8)


if __name__ == '__main__':
    unittest.main()
