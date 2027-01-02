"""The garment tool on a body and clothes made here: what it takes as a garment, whether it may come off, and the files it writes."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
import unittest.mock
import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[2]), str(Path(__file__).resolve().parents[2]/'packaging'), str(Path(__file__).resolve().parent)]
from agentic_complex_build.garments import build, geometry, write as files  # noqa: E402
import garment_fixtures as fx  # noqa: E402
import package_format  # noqa: E402

SLEEVE = fx.tube(.13, .5, .055); SLEEVES = fx.both(SLEEVE); DRESS = fx.upright(fx.tube(-.1, .6, .11, cap=True))
PANEL = fx.upright(fx.flat((.0585, .25), (-.05, .05), lambda x, y:0*x), .4)  # hangs from the sleeve at x .4


def coat():
    """A trunk with an armhole on each side, and sleeves whose ends lie on it."""
    points, faces = fx.tube(0, .5, .055); root = points[:, 0] < 1e-6; points[root, 0] = np.sqrt(.13**2-points[root, 1]**2); points[~root, 0] += .13*(1-points[~root, 0]/.5)
    trunk, sides = fx.upright(fx.tube(-.09, .45, .13, around=32)); middle = trunk[sides].mean(1)
    return fx.joined((trunk, sides[np.hypot(middle[:, 1], middle[:, 2]) > .05]), fx.both((points, faces)))


class Garments(unittest.TestCase):
    def build(self, *cloth, skin=None, twist=None):
        """cloth: the levels of each mesh of cloth."""
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.root = Path(folder.name); self.levels = cloth
        fx.write(self.root, {'body': ('skin', [skin or fx.body()]), **{f'cloth{k}': ('cloth', levels) for k, levels in enumerate(cloth)}}, twist); before = self.contents()
        self.notes = '\n'.join(build(self.root, 'default')); after = self.contents()
        self.assertEqual({k: v for k, v in after.items() if 'garments' not in k}, before)
        if 'interaction/garments.json' not in after:return {}
        document = json.loads(after['interaction/garments.json']); self.data = after[document['data']['file']]
        return {g['id']: g for g in document['appearances']['default']['garments']}

    def test_a_character_that_is_not_in_the_list_gets_no_file(self):
        with unittest.mock.patch.object(fx, 'CHARACTER', 'someone'):self.assertEqual(self.build([SLEEVES]), {})
        self.assertIn('not in the list', self.notes)

    def contents(self):return {p.relative_to(self.root).as_posix(): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def array(self, kind, place):
        self.assertEqual(place[0] % 16, 0); return np.frombuffer(self.data, files.ARRAYS[kind], place[1], place[0])

    def bound(self, garment, level=1):
        """(vertex numbers, their binds, how far in metres each is from its place at rest)."""
        particles, triangles = self.array('particles', garment['particles']), self.array('triangles', garment['triangles'])
        piece, = [p for p in garment['pieces'] if p['level'] == level]; vertices, binds = self.array('vertices', piece['vertices']), self.array('binds', piece['binds'])
        corners = particles['rest'][triangles['particles'][binds['triangle']]].astype(float); frame = geometry.frames(corners)
        points = self.levels[int(piece['mesh'][5:])][level-1][0][vertices]
        return vertices, binds, np.linalg.norm(np.einsum('ij,ijk->ik', binds['bary'], corners)+np.einsum('ijk,ik->ij', frame, binds['offset'])-points, axis=1)

    def test_cloth_round_a_whole_arm_comes_off_at_every_level(self):
        low = fx.tube(.13, .5, .055, .06, 8); garments = self.build([SLEEVES, fx.both(low)])
        self.assertEqual({k: (g['mode'], g['first'], [p['level'] for p in g['pieces']]) for k, g in garments.items()}, {'left_arm_1': ('off', [], [1, 2]), 'right_arm_1': ('off', [], [1, 2])})
        for side, garment in enumerate(garments[k] for k in ('left_arm_1', 'right_arm_1')):
            self.assertEqual([(l['bones'][0], l['bones'][2]) for l in garment['limbs']], [(s+'UpperArm', s+'Hand') for s in [('left', 'right')[side]]])
            for level, (points, _) in ((1, SLEEVE), (2, low)):
                vertices, _, away = self.bound(garment, level)
                self.assertEqual(vertices.tolist(), list(range(side*len(points), (side+1)*len(points)))); self.assertLess(away.max(), 1e-6)

    def test_cloth_over_a_hole_in_the_arm_only_stretches(self):
        holes = {'a stretch': lambda m:.3 < m[0] < .34, 'the back only': lambda m:.3 < m[0] < .34 and m[1] < -.02, 'the finger': lambda m:m[0] > .7}
        for name, hole in holes.items():
            with self.subTest(name):
                garments = self.build([fx.joined(SLEEVES, fx.both(fx.tube(.505, .72, .05, cap=True))) if name == 'the finger' else SLEEVES], skin=fx.body(hole))
                garment = garments['left_arm_2' if name == 'the finger' else 'left_arm_1']; self.assertEqual(garment['mode'], 'pull')
                self.assertEqual(garments['right_arm_1']['mode'], 'off'); particles, rings = self.array('particles', garment['particles']), self.array('rings', garment['rings'])
                self.assertTrue((particles['flags'][rings['particle'][rings['ring'] == 0]] & files.KEEP).all())

    def test_cloth_over_bare_upper_legs_only_stretches(self):
        garments = self.build([fx.both(fx.upright(fx.tube(.6, .9, .07), .1))])
        self.assertEqual({k: g['mode'] for k, g in garments.items()}, {s+'_leg_1': 'pull' for s in ('left', 'right')})

    def test_a_coat_over_cloth_comes_off_and_over_bare_skin_does_not(self):
        for name, under, wanted in (('over a dress', [[DRESS]], 'off'), ('over skin', [], 'pull')):
            with self.subTest(name):
                garments = self.build([coat()], *under, skin=fx.body(trunk=not under)); self.assertEqual({k: g['mode'] for k, g in garments.items()}, {'left_arm_1': wanted}, self.notes)
                limbs, rings = garments['left_arm_1']['limbs'], self.array('rings', garments['left_arm_1']['rings'])
                self.assertEqual([l['bones'][0] for l in limbs], ['leftUpperArm', 'rightUpperArm']); self.assertEqual([l['rings'][0] for l in limbs], [0, limbs[0]['rings'][1]])
                self.assertEqual(sum(l['rings'][1] for l in limbs), rings['ring'].max()+1); self.assertLess(self.bound(garments['left_arm_1'])[2].max(), 1e-6)

    def test_what_lies_under_a_garment_comes_off_after_it(self):
        garments = self.build([SLEEVES], [fx.both(fx.tube(.15, .52, .075))]); left = [g for k, g in garments.items() if k.startswith('left')]
        outer, inner = sorted(left, key=lambda g:-self.array('particles', g['particles'])['area'].sum()); self.assertEqual([g['mode'] for g in left], ['off', 'off'])
        self.assertEqual((outer['first'], inner['first']), ([], [outer['id']]))

    def test_the_cloth_is_one_mesh_of_even_triangles_with_rings_to_the_hem(self):
        garment = self.build([SLEEVES])['left_arm_1']
        particles, triangles, rings, bends = (self.array(k, garment[k]) for k in ('particles', 'triangles', 'rings', 'bends')); faces = triangles['particles'].astype(int); rest = particles['rest'].astype(float)
        self.assertEqual(len(np.unique(geometry.components(len(rest), faces))), 1); self.assertGreater(geometry.thinness(rest, faces).min(), 1/6)
        edge = geometry.edges(faces)[0]; length = np.linalg.norm(rest[edge[:, 0]]-rest[edge[:, 1]], axis=1); self.assertTrue(.018 < np.median(length) < .027, np.median(length))
        self.assertAlmostEqual(float(particles['area'].sum()), 2*np.pi*.055*.37, delta=.004)
        place = [rings['along'][rings['ring'] == k].mean() for k in range(rings['ring'].max()+1)]
        self.assertEqual(place, sorted(place)); self.assertLess(place[0], .06); self.assertGreater(place[-1], .36)
        hem = rest[particles['flags'] & files.HEM > 0][:, 0]; self.assertEqual(sorted(set(hem.round(3))), [.13, .5]); self.assertGreater(bends['angle'].min(), -.1); self.assertGreater(np.percentile(bends['angle'], 80), .2)

    def test_each_vertex_follows_its_own_layer(self):
        outer = fx.tube(.2, .498, lambda x:.056+.01*min(1, (.498-x)/.06)); garment = self.build([fx.joined(SLEEVE, outer)])['left_arm_1']
        vertices, binds, away = self.bound(garment); rest = self.array('particles', garment['particles'])['rest']; faces = self.array('triangles', garment['triangles'])['particles']
        corners = rest[faces[binds['triangle']]]; radius = np.linalg.norm(corners[:, :, 1:], axis=2); self.assertLess(away.max(), 1e-6)
        inner = vertices < len(SLEEVE[0]); upper = corners[:, :, 0].max(1) < .42
        self.assertEqual(len(vertices), len(SLEEVE[0])+len(outer[0])); self.assertLess(radius[inner & upper].mean(), .057); self.assertGreater(radius[~inner & upper].mean(), .063)

    def test_a_buckle_keeps_its_shape(self):
        garment = self.build([fx.joined(SLEEVE, fx.box([.3, 0, .06], [.03, .02, .01]))])['left_arm_1']
        vertices, binds, away = self.bound(garment); mine = vertices >= len(SLEEVE[0]); self.assertEqual(mine.sum(), 8); self.assertLess(away.max(), 1e-6)
        self.assertEqual(len(np.unique(np.column_stack([binds['triangle'], binds['bary']])[mine], axis=0)), 1)
        self.assertGreater(len(np.unique(binds['triangle'][~mine])), 100)

    def test_what_hangs_on_a_sleeve_comes_off_with_it(self):
        chain = [fx.box([.3, 0, z], [.03, .03, .1]) for z in (-.11, -.215)]; garment = self.build([fx.joined(SLEEVE, *chain)])['left_arm_1']
        vertices, _, away = self.bound(garment); self.assertEqual(len(vertices), len(SLEEVE[0])+16); self.assertLess(away.max(), 1e-6)

    def corners_of(self, garment, mine):
        """Where the triangles that carry the vertices mine lie: n x 3 corners x 3."""
        vertices, binds, away = self.bound(garment); self.assertLess(away.max(), 1e-6)
        return self.array('particles', garment['particles'])['rest'][self.array('triangles', garment['triangles'])['particles'][binds['triangle'][np.isin(vertices, mine)]]]

    def test_a_band_on_a_sleeve_stays_on_it_where_a_panel_hangs_nearer(self):
        band = fx.flat((.3, .49), (-.01, .01), lambda x, y:-.0575); garment = self.build([fx.joined(SLEEVE, PANEL, band)])['left_arm_1']; base = len(SLEEVE[0])+len(PANEL[0])
        self.assertGreater(self.corners_of(garment, range(base, base+len(band[0])))[:, :, 2].min(), -.06)

    def test_a_chain_moves_as_one_where_a_panel_hangs_beside_it(self):
        chain = [fx.box([.31, 0, z], [.02, .02, .1]) for z in (-.11, -.215)]; garment = self.build([fx.joined(SLEEVE, PANEL, *chain)])['left_arm_1']; base = len(SLEEVE[0])+len(PANEL[0])
        self.assertEqual(len(np.unique(self.corners_of(garment, range(base, base+16)).reshape(16, -1), axis=0)), 1)

    def test_what_is_worn_on_the_next_bone_stays(self):
        bracelet = [fx.box([x, 0, .06], [.02, .02, .01]) for x in (.362, .39)]; garment = self.build([fx.joined(fx.tube(.13, .34, .055), *bracelet)])['left_arm_1']
        self.assertEqual(len(self.bound(garment)[0]), len(fx.tube(.13, .34, .055)[0]))

    def test_cloth_bends_with_the_limb_where_the_frame_mesh_has_only_a_bone_that_hangs_on_it(self):
        particles = self.array('particles', self.build([SLEEVES], twist='leftLowerArm')['left_arm_1']['particles']); lower = particles['rest'][:, 0] > .4
        self.assertEqual(set(particles['joints'][lower, 0]), {list(fx.BONES).index('leftLowerArm')}); self.assertEqual(set(particles['weights'][lower, 0]), {1})

    def test_a_lower_level_sewn_to_what_stays_gets_no_data(self):
        low = fx.tube(.0, .5, .055, .06, 8); vest = fx.tube(-.1, .1, .055)
        self.assertEqual(self.build([fx.joined(SLEEVE, vest), low]), {}); self.assertIn('level 2 of cloth0 joins it to what stays on her', self.notes)

    def test_a_package_keeps_the_files_no_document_names(self):
        self.build([SLEEVES]); self.assertLessEqual({'interaction/garments.json', 'interaction/garments.bin'}, package_format.package_files(self.root))


if __name__ == '__main__':
    unittest.main()
