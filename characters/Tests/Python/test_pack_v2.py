"""Synthetic fixtures only: a small v1 package built here, no character data."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
import unittest.mock
import zipfile

PACKAGING = Path(__file__).resolve().parents[2]/'packaging'
sys.path[:0] = [str(PACKAGING)]
import container  # noqa: E402
import native_bundle  # noqa: E402
import pack_v2  # noqa: E402
import package_format as pf  # noqa: E402

C = 'runtime/characters/t/'


def sha(data):return hashlib.sha256(data).hexdigest()


def ref(file, data):return dict(file=file, sha256=sha(data), byte_count=len(data))


def frame(blobs, version=5):
    """A vulkan/frame.bin of character `t` (version 5, or 6 of package version 1.0.0) whose records are one blob per (name, bytes),
    a target `color` and a string nothing names."""
    layout = pack_v2.LAYOUTS[version]
    strings = bytearray(b'\0t\0color\0unused\x001.0.0\0'); records = b''
    for name, data in blobs:
        digest = dict(sha256=bytes.fromhex(sha(data))) if version == 5 else {}
        records += layout['Blob'].pack(dict(digest, size=len(data), file=len(strings))); strings += name.encode()+b'\0'
    bodies = {t: b'' for t in pf.TABLES}; bodies.update(strings=bytes(strings), blobs=records, targets=pf.table_struct('targets').pack(dict(name=3)))
    package_version = dict(package_version=16) if version == 6 else {}
    return pack_v2.frame_bytes(dict(layout['Header'].defaults(), magic=pf.MAGIC, version=version, character=1, **package_version), bodies)


def presentation(rows, records=()):
    """{member: bytes} of a presentation.json whose rows name files beside their section (rows 'section', as a v1 package has them)
    or from the character directory (rows 'root', as a chain build writes them), and the files they name; records: interaction
    documents it lists besides."""
    def row(section, name):return dict(file=name if rows == 'section' else section+'/'+name)
    pack = dict(schema='endfield-character-pack/v1', id='t', render=dict(manifest=row('source', 'manifest.json'), config=row('render', 'render-config.json')),
                animation=dict(palette_contract=row('animation', 'palette-contract.json'), data=[row('animation', 'humanoid.json')]),
                interaction=dict(data=[row('interaction', n) for n in ('efmi-pass-table.json', *records)]))
    return {C+'presentation.json': json.dumps(pack, indent=2).encode(), C+'animation/palette-contract.json': b'{"clips": []}',
            C+'animation/humanoid.json': b'{"bones": {}}', C+'render/render-config.json': b'{"camera": {}}',
            **{C+'interaction/'+n: b'{"clips": ["A"]}' for n in records}}


# Build records no runtime reader opens.
RECORDS = ('source-motion-index.json', 'source-motion-provenance.json', 'original-ui-motion-material.json', 'source-ui-migration-receipt.json',
           'source-state-transitions.json', 'social-motion-families.json', 'source-cg-inspection.json', 'weapon-state-timing.json',
           'finite-step-provenance.json')
PROVENANCE = ('layout-rename.json', 'sit-reroot.json', 'weapon-graft.json')


def v1_package(path, frame_version=5, rows=None, records=False):
    """records: with the build records, provenance files, bundle files list and a program no draw names that a release leaves out."""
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
    physics = b'{"m_Name": "cloth"}'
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
        C+'interaction/bone-physics.json': json.dumps(dict(schema='metal-actor-bone-physics/v2', source_glb_sha256='cd'*32,
                                                         source_files=[ref('physics-source/cab-0123456789abcdef0123-42.json', physics)])).encode(),
        C+'interaction/physics-source/cab-0123456789abcdef0123-42.json': physics,
        C+'interaction/efmi-pass-table.json': json.dumps(dict(schema='endfield-efmi-pass-table/v1', programs={
            'Body/e1': {'pass': 'ForwardLit', 'source_spirv_sha256': ['ab'*32]}})).encode(),
        C+'vulkan/frame.bin': frame([('source/'+hashed['indices'], indices), ('actor/clips/SourceUI_A.keys', keys)], frame_version),
    }
    members.update({C+'source/'+hashed[k]: v for k, v in files.items()})
    if rows:members.update(presentation(rows, RECORDS if records else ()))
    if records:
        members.update({C+'provenance/'+n: b'{"tool": "x"}' for n in PROVENANCE})
        bundle = json.loads(members['runtime/bundle.json'])
        members['runtime/bundle.json'] = json.dumps(dict(bundle, files=[ref('characters/t/actor/rig.json', rig)])).encode()
        # The drawn program's shader and material: it would take that program's name.
        undrawn = b'MTLB'+b'\4'*12
        manifest = json.loads(members[C+'programs/manifest.json'])
        manifest['programs'].append(dict(program, source_sha256='cd'*32, library=ref('artifacts/%s.metallib' % sha(undrawn), undrawn)))
        members[C+'programs/manifest.json'] = json.dumps(manifest).encode(); members[C+'programs/artifacts/%s.metallib' % sha(undrawn)] = undrawn
        # A v1 character.json lists every entry, the undrawn program's artifact too.
        members['character.json'] = json.dumps(dict(json.loads(members['character.json']), inventory=[
            ref(C+'programs/artifacts/%s.metallib' % sha(data), data) for data in (library, undrawn)])).encode()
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
            'character.json', 'graph/frame-graph.json', 'interaction/bone-physics.json', 'interaction/efmi-pass-table.json', 'programs/Body.ForwardLit.vs.metallib', 'programs/manifest.json', 'scene/objects.json',
            'source/buffers/UnityPerMaterial.bin', 'source/manifest.json', 'source/meshes/Body_main/position.bin',
            'source/meshes/Body_main/submesh0.idx16', 'source/variants/coat.1.tex', 'vulkan/frame.bin']))
        self.assertFalse([n for n in self.package.names() if re.search('[0-9a-f]{16}', n)])

    def test_references_name_entries_from_the_root(self):
        draw = self.json['source/manifest.json']['draws'][0]
        self.assertEqual(draw['indices'], dict(file='source/meshes/Body_main/submesh0.idx16'))
        self.assertEqual(draw['attributes'][0]['file'], 'source/meshes/Body_main/position.bin')
        self.assertEqual(self.json['character.json']['components']['render']['native_bundle']['file'], 'bundle.json')
        self.assertEqual(self.json['bundle.json']['characters'][0]['source']['file'], 'source/manifest.json')
        self.assertEqual(self.json['actor/manifest.json']['clips'][1], dict(name='SourceUI_A', file='actor/clips/SourceUI_A.json'))
        self.assertEqual(self.json['actor/manifest.json']['rig'], dict(file='actor/rig.json'))
        files, keys = [], []

        def walk(v):
            if isinstance(v, dict):
                if 'file' in v: files.append(v['file'])
                keys.extend(k for k in v if 'sha256' in k)
                for c in v.values(): walk(c)
            elif isinstance(v, list):
                for c in v: walk(c)
        for doc in self.json.values(): walk(doc)
        self.assertTrue(files)
        self.assertEqual([f for f in files if f not in self.package], [])
        self.assertEqual(keys, [])

    def test_stage_names_its_program(self):
        self.assertEqual(self.json['source/manifest.json']['draws'][0]['stages'], [dict(stage=0, program='Body.ForwardLit.vs')])
        row = self.json['programs/manifest.json']['programs'][0]
        self.assertEqual((list(row)[0], row['program'], row['library']), ('program', 'Body.ForwardLit.vs', dict(file='programs/Body.ForwardLit.vs.metallib')))
        self.assertEqual(self.json['interaction/efmi-pass-table.json']['programs'], {'Body/e1': {'pass': 'ForwardLit', 'programs': ['Body.ForwardLit.vs']}})

    def test_index_block_named_by_entry(self):
        self.assertEqual(self.json['source/manifest.json']['texture_variants'], [dict(
            id='coat.1', mesh='Body:main', indices='source/meshes/Body_main/submesh0.idx16', resource_names=['_BaseMap'], file='source/variants/coat.1.tex',
            texture=dict(name='_BaseMap'))])
        self.assertEqual(self.report['replaced_keys'], {'source_spirv_sha256': 2, 'source_sha256': 1, 'indices_sha256': 1, 'sampler_overrides key': 2})

    def test_sampler_override_keys_name_programs(self):
        graph = self.json['graph/frame-graph.json']
        self.assertEqual(graph['sampler_overrides'], {'0:Body.ForwardLit.vs:1:0': 'clamp'})
        self.assertEqual(graph['passes'][0]['sampler_overrides'], {'draw:3:0:Body.ForwardLit.vs:1:2': 'repeat'})

    def test_frame_version_6(self):
        h, bodies, rows = pack_v2.frame_tables(self.package.read('vulkan/frame.bin'))
        self.assertEqual((h['version'], h['header_bytes']), (6, pf.STRUCTS['Header'].size))
        self.assertEqual([pack_v2.text(bodies['strings'], h[f]) for f in ('character', 'package_version')], ['t', '1.0.0'])
        self.assertEqual([(pack_v2.text(bodies['strings'], b['file']), b['size']) for b in rows['blobs']],
                         [('source/meshes/Body_main/submesh0.idx16', 6), ('actor/clips/A.keys', 16)])
        self.assertEqual([len(self.package.read(pack_v2.text(bodies['strings'], b['file']))) for b in rows['blobs']], [6, 16])
        self.assertEqual(pack_v2.text(bodies['strings'], rows['targets'][0]['name']), 'color')
        self.assertEqual(bodies['strings'], b'\0t\x001.0.0\0source/meshes/Body_main/submesh0.idx16\0actor/clips/A.keys\0color\0')

    def test_native_bundle_reads_the_frame_blob_names(self):
        self.assertEqual(list(native_bundle.vulkan_blobs(self.package.read('vulkan/frame.bin'))),
                         [('source/meshes/Body_main/submesh0.idx16', 6), ('actor/clips/A.keys', 16)])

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


class ContainerTest(unittest.TestCase):
    def test_a_package_has_the_same_bytes_whichever_platform_writes_it(self):
        with tempfile.TemporaryDirectory() as d:
            here, windows = Path(d)/'here.acchar', Path(d)/'windows.acchar'
            container.write(here, {'a.json': b'{}', 'b/c.bin': b'\0'*20})
            with unittest.mock.patch.object(zipfile.sys, 'platform', 'win32'):
                container.write(windows, {'a.json': b'{}', 'b/c.bin': b'\0'*20})
            self.assertEqual(windows.read_bytes(), here.read_bytes())


class LeftOutTest(unittest.TestCase):
    def test_records_provenance_files_list_and_undrawn_programs_are_left_out(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); v1 = root/('t-1.0.0'+pack_v2.V1_EXTENSION); v1_package(v1, rows='section', records=True); (root/'out').mkdir()
            package = container.Package(pack_v2.convert(v1, root/'out')[0])
            names = package.names()
            self.assertEqual([n for n in names if n.startswith('provenance/') or n.split('/')[-1] in RECORDS], [])
            self.assertEqual(json.loads(package.read('presentation.json'))['interaction']['data'], [dict(file='interaction/efmi-pass-table.json')])
            self.assertNotIn('files', json.loads(package.read('bundle.json')))
            self.assertEqual([p['program'] for p in json.loads(package.read('programs/manifest.json'))['programs']], ['Body.ForwardLit.vs'])
            self.assertEqual(package.names('programs/'), ['programs/Body.ForwardLit.vs.metallib', 'programs/manifest.json'])
            self.assertEqual(json.loads(package.read('character.json'))['inventory'], [dict(file='programs/Body.ForwardLit.vs.metallib')])


class TreeTest(unittest.TestCase):
    def test_a_package_tree_converts_as_its_zip(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); v1 = root/('t-1.0.0'+pack_v2.V1_EXTENSION); v1_package(v1)
            tree = root/'chain-out'
            with zipfile.ZipFile(v1) as z: z.extractall(tree)
            (tree/'chain-receipt.json').write_text('{}'); (tree/'_chain').mkdir(); (tree/'_chain/meshes.json').write_text('{}')
            (root/'zip').mkdir()
            self.assertEqual(pack_v2.main(['convert', str(tree), '--out', str(root/'tree')]), 0)
            by_zip, by_tree = container.Package(pack_v2.convert(v1, root/'zip')[0]), container.Package(root/'tree'/('t-1.0.0'+pack_v2.EXTENSION))
            self.assertEqual(by_tree.names(), by_zip.names())
            self.assertEqual([n for n in by_zip.names() if by_tree.read(n) != by_zip.read(n)], [])

    def test_a_tree_whose_frame_is_version_6_converts_as_one_of_version_5(self):
        """A chain build writes frame.bin version 6, its blob records naming the tree's entries."""
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); v5, v6 = root/('t-1.0.0'+pack_v2.V1_EXTENSION), root/'v6.zip'
            v1_package(v5); v1_package(v6, frame_version=6)
            with zipfile.ZipFile(v6) as z: z.extractall(root/'chain-out')
            (root/'zip').mkdir(); (root/'tree').mkdir()
            by_zip = container.Package(pack_v2.convert(v5, root/'zip')[0])
            by_tree = container.Package(pack_v2.convert(root/'chain-out', root/'tree')[0])
            self.assertEqual(by_tree.names(), by_zip.names())
            self.assertEqual([n for n in by_zip.names() if by_tree.read(n) != by_zip.read(n)], [])

    def test_a_tree_whose_rows_name_files_from_the_root_converts_as_one_whose_rows_do_not(self):
        """A chain build's presentation rows are <section>/<file> already: they are not prefixed again."""
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); v1 = root/('t-1.0.0'+pack_v2.V1_EXTENSION)
            v1_package(v1, rows='section'); v1_package(root/'chain.zip', rows='root')
            with zipfile.ZipFile(root/'chain.zip') as z: z.extractall(root/'chain-out')
            (root/'zip').mkdir(); (root/'tree').mkdir()
            by_zip = container.Package(pack_v2.convert(v1, root/'zip')[0])
            by_tree = container.Package(pack_v2.convert(root/'chain-out', root/'tree')[0])
            self.assertEqual(by_tree.names(), by_zip.names())
            self.assertEqual([n for n in by_zip.names() if by_tree.read(n) != by_zip.read(n)], [])
            pack = json.loads(by_tree.read('presentation.json'))
            self.assertEqual([pack['render']['manifest'], pack['render']['config'], pack['animation']['palette_contract'], *pack['animation']['data'], *pack['interaction']['data']],
                             [dict(file=n) for n in ('source/manifest.json', 'render/render-config.json', 'animation/palette-contract.json', 'animation/humanoid.json',
                                                     'interaction/efmi-pass-table.json')])


if __name__ == '__main__':
    unittest.main()
