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
        np.testing.assert_array_equal(shade.sky(points, np.tile((0., 1, 0), (len(points), 1)), roof[roof_t], .01, lambda at, w: np.zeros((len(at), len(w)), bool)), 1)
        texel, at, w, surface = shade.texels(uv[floor_t], np.ones(2), 64); made = shade.picture(texel, np.einsum('mc,mc->m', w, uv[floor_t][at][..., 0]), surface, 64)
        np.testing.assert_allclose(made, np.tile((np.arange(64)+.5)/64, (64, 1)), atol=.02)

    def test_far_and_tiled_surfaces_stay_within_bounds(self):
        corners, t, uv = sheet(0, 0, 0, .01); walls = np.concatenate([corners[t], corners[t]+(300, 0, 200)]); full = np.full
        def small(size, *rest):self.assertLess(np.prod(size), 2**25); return full(size, *rest)
        with mock.patch.object(np, 'full', small):np.testing.assert_allclose(shade.sky(corners, np.tile((0., 1, 0), (4, 1)), walls, .004), 1, atol=.1)
        # A picture tiled over a surface so often that every texel is met a thousand times.
        texel, at, _, surface = shade.texels(np.tile(uv[t]*40, (2, 1, 1)), np.ones(4), 64); self.assertLess(len(texel), 2**24); np.testing.assert_allclose(np.bincount(at, surface), 1, rtol=1e-3)

    def test_surfaces_too_large_to_measure_are_left_unshaded(self):
        corners, t, uv = sheet(0, 0, 0); calls = []; grids = shade.grids
        def counted(*args):
            calls.append(1)
            if len(calls) > 200:raise AssertionError('coarse() keeps widening its step')
            return grids(*args)
        with mock.patch.object(shade, 'grids', counted):
            self.assertIsNone(shade.texels(np.tile(uv[t], (3, 1, 1))*1e155, np.ones(6), 64))
            np.testing.assert_array_equal(shade.sky(corners, np.tile((0., 1, 0), (4, 1)), np.tile(corners[t], (3, 1, 1))*1e155, .01), 1)
            self.assertIsNotNone(shade.texels(uv[t], np.ones(2), 64))

    def test_a_hole_casts_no_shade(self):
        def shut(alpha):
            model = fixture.ModelImport().model(); body = model.meshes[1]; body.positions = body.positions.copy(); hips = body.positions[:8]; hips[:] = hips.mean(0)+(hips-hips.mean(0))*5
            model.materials.append(parts.replace(model.materials[1], alpha='mask', color=np.dstack([np.full((4, 4, 3), 90, np.uint8), np.uint8(alpha)]))); model.meshes.append(parts.replace(body, material=len(model.materials)-1, triangles=body.triangles[:12])); body.triangles = body.triangles[12:]
            decisions = parts.decide(model); made = shade.Shade(model, skeleton.Fit(*fixture.base_rig(), model), decisions); return made.open[made.first[1]+8:made.first[1]+16].mean()
        # The boxes' texture coordinates all lie in the middle of the picture.
        holes = np.zeros((4, 4)); holes[0, 0] = 255; self.assertLess(shut(255-holes), .3); self.assertGreater(shut(holes), .5)


if __name__ == '__main__':unittest.main()
