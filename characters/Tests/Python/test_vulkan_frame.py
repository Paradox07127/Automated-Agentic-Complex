"""The Windows frame table: VulkanBuilder keeps the draws of the meshes the actor draws, its palette, its weather particles and its composite entities;
a package drawn by the renderer's own programs gets a table too."""
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest

sys.path[:0] = [str(Path(__file__).resolve().parents[2])]
import agentic_complex_build  # noqa: E402,F401  puts the packaging modules on sys.path
import package_format as fmt  # noqa: E402
import test_model_import as box  # noqa: E402
import vulkan_frame as vf  # noqa: E402
from agentic_complex_build.model_import import formats, kit, own_rig, parts, plain_look  # noqa: E402


INDICES = struct.pack('<3H', 0, 1, 2)


def spirv(stage, digest):
    return b'\x03\x02\x23\x07', dict(bindings={}, inputs={}, name='Shader/Pass', entry='main', stage=stage)


def source_draw(mesh):
    stages = [dict(stage=0, program='vs', bindings=[]), dict(stage=1, program='ps', bindings=[])]
    return dict(mesh=mesh, stages=stages, resources=[], native_state=vf.simple_state(1), attributes=[], vertex_count=3, index_count=3,
                index_component_bytes=2, indices=dict(file='indices'))


class EntityDraws(unittest.TestCase):
    def test_draws_sharing_a_texture_read_it_once(self):
        reads = []
        def read(ref):reads.append(ref['file']); return bytes(4)
        builder = vf.VulkanBuilder({}, {}, spirv, read, 'vs', None, lambda data, file, made: file)
        ref = dict(file='a.tex', texture=dict(width=1, height=1, mip_count=1, rd_format_name='R8G8B8A8_UNORM'))
        self.assertEqual(builder.texture(ref), builder.texture(ref))
        self.assertEqual(reads, ['a.tex'])

    def test_entity_draws_are_in_the_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            presentation = Path(tmp).resolve()
            palette = presentation/'interaction/entities/prop/palette.json'; palette.parent.mkdir(parents=True)
            palette.write_text(json.dumps(dict(schema='endfield-runtime-original-palette-v1', meshes=[dict(mesh='entity:prop/body', bones=[])])))
            (presentation/'interaction/composites.json').write_text(json.dumps(dict(
                schema='endfield-runtime-composites/v1', ownerMesh='owner', bindings=[],
                entities=[dict(id='prop', palette=dict(file='interaction/entities/prop/palette.json'))])))
            (presentation/'interaction/weather-particles.json').write_text(json.dumps(dict(layers=[dict(mesh='rain')])))
            (presentation/'contract.json').write_text(json.dumps(dict(meshes=[dict(mesh='owner')])))
            pack = dict(animation=dict(palette_contract=dict(file='contract.json')),
                        interaction=dict(data=[dict(file='interaction/composites.json'), dict(file='interaction/weather-particles.json')]))
            meshes = vf.drawn_meshes(presentation, pack)
        manifest = dict(draws=[source_draw(m) for m in ('owner', 'entity:prop/body', 'rain', 'weapon')])
        graph = dict(targets=[dict(id='color', format='rgba8Unorm', width=4, height=4)], textures=[], semantic_textures={}, sampler_overrides={},
                     passes=[dict(id='scene', phase='scene', kind='render', colors=[dict(target='color', load='clear', store='store')], reads=[],
                                  draws=[0, 1, 2, 3], front_facing='clockwise')])
        builder = vf.VulkanBuilder(graph, manifest, spirv, lambda r: INDICES, 'vs', meshes, lambda data, file, made: file or 'vulkan/made')
        pkg = builder.build()
        drawn = [pkg.text(d['mesh']) for d in pkg.tables['draws']]
        self.assertEqual(drawn, ['owner', 'entity:prop/body', 'rain'])


class Work:
    """What plain_look.write needs of a package copy, in a folder."""
    def __init__(self, root):self.root, self.pack, self.palette = root, dict(id='box', animation=dict(palette_contract=dict(file='palette.json'))), {}

    def put(self, raw, name):
        path = self.root/name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(raw); return dict(file=name)

    def write(self, name, doc):return self.put(json.dumps(doc).encode(), name)


class PlainLook(unittest.TestCase):
    def test_a_package_without_a_lut_or_light_bins_gets_a_table(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); root = Path(folder.name)
        model = formats.read(box.write_vrm(root/'box.vrm', False)); rig = own_rig.OwnRig(model); chosen, _ = kit.parts(model, parts.decide(model)); work = Work(root/'package')
        record = plain_look.write(work, model, rig, chosen, {}, {})
        for name, doc in (('palette.json', work.palette), ('presentation.json', work.pack), ('actor.json', dict(rig=dict(file='rig.json'))), ('rig.json', dict(nodes=rig.rest))):work.write(name, doc)
        record.update(presentation=dict(file='presentation.json'), actor_archive=dict(file='actor.json'), vulkan_frame=dict(file=fmt.VULKAN[1]))
        table = vf.rebuild(work.root, record, work.put, plain_look.spirv); _, t = fmt.read_table(table)
        self.assertEqual([fmt.text(t['strings'], p['phase']) for p in t['passes']], ['character-atlas', 'atlas-depth-copy', 'pre-gbuffer', 'depth-copy', 'forward', 'straight', 'uber-post', 'l1', 'l1'])
        self.assertEqual({p['spirv_blob'] for p in t['programs']}, {fmt.NONE}); self.assertNotIn(fmt.ENUMS['ProducerKind']['bins'], [p['kind'] for p in t['producers']])
        # The last: depth 1 at the light, as the Mac's receiver has it.
        self.assertEqual([p['values'][:4] for p in t['producers'] if p['kind'] == fmt.ENUMS['ProducerKind']['shadow']], [[1.0, 1.0, 0.0, 1.0]])
        # As when an outfit is put on her later.
        work.put(table, fmt.VULKAN[1]); self.assertEqual(vf.rebuild(work.root, record, work.put), table)


if __name__ == '__main__':
    unittest.main()
