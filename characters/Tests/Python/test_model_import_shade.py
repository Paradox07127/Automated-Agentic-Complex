"""The shade a model's surface gets from its own shape, in the channels the shaders read."""
import unittest
from unittest import mock

import numpy as np

import test_model_import as fixture
from agentic_complex_build.model_import import kit, parts, shade, skeleton


def sheet(x, y, z, size=1.):
    """(corners, triangles, coordinates) of a level square around (x, y, z), its picture the unit square."""
    uv = np.array([[0, 0], [1, 0], [1, 1], [0, 1.]]); return np.stack([x+(uv[:, 0]-.5)*size, np.full(4, y), z+(uv[:, 1]-.5)*size], 1), np.array([[0, 1, 2], [0, 2, 3]]), uv


class Shade(unittest.TestCase):
    def test_a_plain_part_is_shaded_vertex_by_vertex_in_the_channel_the_shader_reads(self):
        # The pictures as they are handed over, not as they are packed.
        patch = mock.patch.object(kit, 'texture', lambda pixels, color, holes=None: np.asarray(pixels, np.float32)); patch.start(); self.addCleanup(patch.stop)
        model = fixture.ModelImport().model(); mesh = model.meshes[1]; material = model.materials[1]
        # A box around the hips that the next, the spine's, is shut in.
        mesh.positions = mesh.positions.copy(); mesh.positions[:8] = mesh.positions[:8].mean(0)+(mesh.positions[:8]-mesh.positions[:8].mean(0))*5
        material.color = None; material.factor = np.array([*parts.linear(np.array(fixture.CLOTH)/255), 1]); decisions = parts.decide(model)
        chosen = {p.kind: p for p in kit.parts(model, decisions, shade.Shade(model, skeleton.Fit(*fixture.base_rig(), model), decisions))}
        made = chosen['cloth'].textures['_MetallicGlossMap']; bare = kit.surface(material, parts.base_color(material))
        np.testing.assert_array_equal(np.unique(made[..., [0, 1, 3]].reshape(-1, 3), axis=0), np.unique(bare[..., [0, 1, 3]].reshape(-1, 3), axis=0))
        seen = made[0, (mesh.uvs[:, 0]*made.shape[1]).astype(int), 2]; self.assertLess(seen[8:16].max(), 60); self.assertGreater(seen[mesh.positions[:, 1] < .06].mean(), 180)

    def test_a_roof_shades_the_floor_under_it_in_the_floors_own_picture(self):
        floor, floor_t, uv = sheet(0, 0, 0); grid = np.linspace(-.5, .5, 21); points = np.stack(np.meshgrid(grid, [0.], grid), -1).reshape(-1, 3); roof, roof_t, _ = sheet(-.5, .1, 0)
        sky = shade.sky(points, np.tile((0., 1, 0), (len(points), 1)), np.concatenate([floor[floor_t], roof[roof_t]]), .01).reshape(21, 21)
        self.assertLess(sky[1:4, 8:13].max(), .3); self.assertGreater(sky[-3:, 8:13].min(), .85)
        texel, at, w, surface = shade.texels(uv[floor_t], np.ones(2), 64); made = shade.picture(texel, np.einsum('mc,mc->m', w, uv[floor_t][at][..., 0]), surface, 64)
        np.testing.assert_allclose(made, np.tile((np.arange(64)+.5)/64, (64, 1)), atol=.02)


if __name__ == '__main__':unittest.main()
