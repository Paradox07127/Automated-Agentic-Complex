"""Synthetic fixtures only: a small package tree built here, no character data."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

PACKAGING = Path(__file__).resolve().parents[2]/'packaging'
sys.path[:0] = [str(PACKAGING)]
import container  # noqa: E402
import pack_v2  # noqa: E402
import package_format as pf  # noqa: E402

C = 'runtime/characters/t/'


def sha(data):return hashlib.sha256(data).hexdigest()


def ref(file, data):return dict(file=file, sha256=sha(data), byte_count=len(data))


def frame(blobs):
    """A vulkan/frame.bin of character `t` of package version 1.0.0 whose records are one blob per (name, bytes) and a target
    `color`."""
    strings = bytearray(b'\0t\0color\x001.0.0\0'); records = []
    for name, data in blobs:
        records.append(dict(size=len(data), file=len(strings))); strings += name.encode()+b'\0'
    tables = {t: [] for t in pf.TABLES}; tables.update(strings=strings, blobs=records, targets=[dict(name=3)])
    return pf.write_table(dict(character=1, package_version=16), tables)


def presentation():
    """{member: bytes} of a presentation.json whose rows name files from the character directory, and the files they name."""
    row = lambda name: dict(file=name)
    pack = dict(schema='endfield-character-pack/v1', id='t', render=dict(manifest=row('source/manifest.json')),
                animation=dict(palette_contract=row('animation/palette-contract.json'), data=[row('animation/humanoid.json')]),
                interaction=dict(data=[row('interaction/efmi-pass-table.json')]))
    return {C+'presentation.json': json.dumps(pack, indent=2).encode(), C+'animation/palette-contract.json': b'{"clips": []}',
            C+'animation/humanoid.json': b'{"bones": {}}'}


def package_tree(root):
    """A chain build's package tree at root."""
    indices, position, material, keys = b'\1\0\2\0\3\0', b'\0'*36, b'\7'*16, b'EFKEY002'+b'\5'*8
    variant, library = b'\x09'*32, b'MTLB'+b'\3'*12
    files = {name: data for name, data in [('indices', indices), ('position', position), ('material', material), ('variant', variant)]}
    hashed = {k: 'Files/%s.bytes' % sha(v) for k, v in files.items()}
    draw = dict(mesh='Body:main', material='M_body', pass_name='ForwardLit', index_component_bytes=2, indices=ref(hashed['indices'], indices),
                attributes=[dict(location=0, source_channel=0, **ref(hashed['position'], position))],
                resources=[dict(set=1, binding=0, names=['UnityPerMaterial'], **ref(hashed['material'], material))],
                stages=[dict(stage=0, source_spirv_sha256='ab'*32)])
    texture_variant = dict(id='coat.1', mesh='Body:main', indices_sha256=sha(indices), resource_names=['_BaseMap'], **ref(hashed['variant'], variant),
                           texture=dict(name='_BaseMap'))
    program = dict(source_sha256='ab'*32, stage=0, references=[{'shader': 'HGRP/Body', 'pass': 'ForwardLit', 'material': 'M_body'}],
                   library=ref('artifacts/%s.metallib' % sha(library), library))
    clip = lambda name: json.dumps(dict(schema='metal-actor-clip-v1', keys=ref('clips/%s.keys' % name, keys), oracle=ref('clips/%s.oracle' % name, b'x'))).encode()
    rig = b'{"nodes": []}'
    members = {
        'character.json': json.dumps(dict(id='t', version='1.0.0', components=dict(render=dict(native_bundle=dict(file='runtime/bundle.json'))))).encode(),
        'runtime/bundle.json': json.dumps(dict(schema='metal-native-character-bundle/v1', scene=dict(objects=dict(file='scene/objects.json')), characters=[dict(
            id='t', source=dict(file='characters/t/source/manifest.json'), actor_archive=dict(file='characters/t/actor/manifest.json'),
            vulkan_frame=dict(file='characters/t/vulkan/frame.bin'), graph=dict(file='characters/t/graph/frame-graph.json'))])).encode(),
        'runtime/scene/objects.json': b'{"schema": "endfield-scene-objects-v1"}',
        C+'source/manifest.json': json.dumps(dict(schema='endfield-native-character-manifest-v1', draws=[draw], texture_variants=[texture_variant]),
                                             indent=2).encode(),
        C+'graph/frame-graph.json': json.dumps(dict(schema='metal-frame-graph-v1', sampler_overrides={'0:%s:1:0' % ('ab'*32): 'clamp', '0:%s:1:0' % ('ef'*32): 'clamp'},
                                                passes=[dict(name='Forward', sampler_overrides={'draw:3:0:%s:1:2' % ('ab'*32): 'repeat'})])).encode(),
        C+'programs/manifest.json': json.dumps(dict(schema='metal-program-manifest-v1', programs=[program])).encode(),
        C+'programs/artifacts/%s.metallib' % sha(library): library,
        C+'actor/manifest.json': json.dumps(dict(schema='metal-actor-source-export-v1', rig=ref('rig.json', rig), clips=[
            dict(name='A', **ref('clips/A.json', clip('A'))), dict(name='SourceUI_A', **ref('clips/SourceUI_A.json', clip('SourceUI_A')))])).encode(),
        C+'actor/rig.json': rig, C+'actor/clips/A.json': clip('A'), C+'actor/clips/SourceUI_A.json': clip('SourceUI_A'),
        C+'actor/clips/A.keys': keys, C+'actor/clips/SourceUI_A.keys': keys,
        C+'interaction/efmi-pass-table.json': json.dumps(dict(schema='endfield-efmi-pass-table/v1', programs={
            'Body/e1': {'pass': 'ForwardLit', 'source_spirv_sha256': ['ab'*32]}})).encode(),
        C+'vulkan/frame.bin': frame([('source/'+hashed['indices'], indices), ('actor/clips/SourceUI_A.keys', keys)]),
    }
    members.update({C+'source/'+hashed[k]: v for k, v in files.items()})
    members.update(presentation())
    for name, data in members.items():
        (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_bytes(data)


class ConvertTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(); root = Path(self.dir.name)
        package_tree(root/'tree'); (root/'out').mkdir()
        path, _ = pack_v2.convert(root/'tree', root/'out')
        self.package = container.Package(path)
        self.json = {n: json.loads(self.package.read(n)) for n in self.package.names() if n.endswith('.json')}

    def tearDown(self):self.dir.cleanup()

    def test_references_name_entries_from_the_root(self):
        files = []

        def walk(v):
            if isinstance(v, dict):
                if 'file' in v: files.append(v['file'])
                for c in v.values(): walk(c)
            elif isinstance(v, list):
                for c in v: walk(c)
        for doc in self.json.values(): walk(doc)
        self.assertTrue(files)
        for name in files:
            with self.subTest(name=name):
                self.package.read(name)

    def test_frame_blobs_resolve_to_the_original_mesh_and_animation_data(self):
        blobs = pf.blob_names(self.package.read('vulkan/frame.bin'))
        self.assertCountEqual([self.package.read(name) for name in blobs],
                              [b'\1\0\2\0\3\0', b'EFKEY002'+b'\5'*8])

    def test_programs_and_index_blocks_are_named_where_the_draws_look_them_up(self):
        graph, source = self.json['graph/frame-graph.json'], self.json['source/manifest.json']
        [draw], [variant] = source['draws'], source['texture_variants']
        program = draw['stages'][0]['program']
        self.assertEqual(program, self.json['programs/manifest.json']['programs'][0]['program'])
        self.assertEqual(graph['sampler_overrides'], {'0:%s:1:0' % program: 'clamp'})
        self.assertEqual(graph['passes'][0]['sampler_overrides'], {'draw:3:0:%s:1:2' % program: 'repeat'})
        self.assertEqual(variant['indices'], draw['indices']['file'])


if __name__ == '__main__':
    unittest.main()
