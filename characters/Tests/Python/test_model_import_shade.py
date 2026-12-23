"""The shade a model's surface gets from its own shape, in the channels the shaders read."""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[2])]
from agentic_complex_build.model_import import shade


def sheet(x, y, z, size=1.):
    """(corners, triangles, coordinates) of a level square around (x, y, z), its picture the unit square."""
    uv = np.array([[0, 0], [1, 0], [1, 1], [0, 1.]]); return np.stack([x+(uv[:, 0]-.5)*size, np.full(4, y), z+(uv[:, 1]-.5)*size], 1), np.array([[0, 1, 2], [0, 2, 3]]), uv


class Shade(unittest.TestCase):
    def test_a_roof_shades_the_floor_under_it_in_the_floors_own_picture(self):
        floor, floor_t, uv = sheet(0, 0, 0); grid = np.linspace(-.5, .5, 21); points = np.stack(np.meshgrid(grid, [0.], grid), -1).reshape(-1, 3); roof, roof_t, _ = sheet(-.5, .1, 0)
        sky = shade.sky(points, np.tile((0., 1, 0), (len(points), 1)), np.concatenate([floor[floor_t], roof[roof_t]]), .01, lambda at, w: np.ones((len(at), len(w)), bool)).reshape(21, 21)
        self.assertLess(sky[1:4, 8:13].max(), .3); self.assertGreater(sky[-3:, 8:13].min(), .85)
        np.testing.assert_array_equal(shade.sky(points, np.tile((0., 1, 0), (len(points), 1)), roof[roof_t], .01, lambda at, w: np.zeros((len(at), len(w)), bool)), 1)
        texel, at, w, surface = shade.texels(uv[floor_t], np.ones(2), 64); made = shade.picture(texel, np.einsum('mc,mc->m', w, uv[floor_t][at][..., 0]), surface, 64)
        np.testing.assert_allclose(made, np.tile((np.arange(64)+.5)/64, (64, 1)), atol=.02)


if __name__ == '__main__':unittest.main()
