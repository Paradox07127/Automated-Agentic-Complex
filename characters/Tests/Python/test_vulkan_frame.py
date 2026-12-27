"""VulkanBuilder keeps the draws of the meshes the actor draws: its palette, its weather particles and its composite entities."""
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest

sys.path[:0] = [str(Path(__file__).resolve().parents[2])]
import agentic_complex_build  # noqa: E402,F401  puts the packaging modules on sys.path
import vulkan_frame as vf  # noqa: E402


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


if __name__ == '__main__':
    unittest.main()
