"""The garment tool on a body and clothes made here: what it takes as a garment, whether it may come off, and the files it writes."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import unittest.mock
import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[2]), str(Path(__file__).resolve().parents[2]/'packaging'), str(Path(__file__).resolve().parent)]
from agentic_complex_build.garments import body, build, geometry, write as files  # noqa: E402
import garment_fixtures as fx  # noqa: E402
import package_format  # noqa: E402

SLEEVE = fx.tube(.13, .5, .055); SLEEVES = fx.both(SLEEVE); DRESS = fx.upright(fx.tube(-.1, .6, .11, cap=True))
PANEL = fx.upright(fx.flat((.0585, .25), (-.05, .05), lambda x, y:0*x), .4)  # hangs from the sleeve at x .4


def coat(sleeves=fx.both):
    """A trunk with an armhole on each side, and sleeves whose ends lie on it: both, or the one the argument makes."""
    points, faces = fx.tube(0, .5, .055); root = points[:, 0] < 1e-6; points[root, 0] = np.sqrt(.13**2-points[root, 1]**2); points[~root, 0] += .13*(1-points[~root, 0]/.5)
    trunk, sides = fx.upright(fx.tube(-.09, .45, .13, around=32)); middle = trunk[sides].mean(1)
    return fx.joined((trunk, sides[np.hypot(middle[:, 1], middle[:, 2]) > .05]), sleeves((points, faces)))


class Garments(unittest.TestCase):
    def build(self, *cloth, skin=None, twist=None, switches=None, confirmed=True, plain=False, names=()):
        """cloth: the levels of each mesh of cloth. switches makes it an imported model: [(mesh, first face, how many, {switch: the
        states it is drawn in})], each switch 0 at first. plain: garment_fixtures.write's; names: the materials of the cloth."""
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.root = Path(folder.name); self.levels = [[(points@fx.PLAIN.T, faces) for points, faces in levels] for levels in cloth] if plain else cloth
        fx.write(self.root, {'body': ('skin', [skin or fx.body()]), **{f'cloth{k}': (names[k] if names else 'cloth', levels) for k, levels in enumerate(cloth)}}, twist, plain)
        if switches is not None:
            (self.root/'character.json').write_text(json.dumps({'id': 'someone', 'origin': {'kind': 'model'}}), encoding='utf-8')
            table = {'settings': [{'id': name, 'default': 0, 'name': name, 'values': [{'value': 0}, {'value': 1}]} for name in sorted({k for *_, when in switches for k in when})],
                     'segments': [{'mesh': mesh, 'indices': f'source/{mesh}_1_i.u16', 'first': 3*first, 'count': 3*count, 'visible_when': when} for mesh, first, count, when in switches]}
            (self.root/'interaction').mkdir(); (self.root/'interaction/mod-settings.json').write_text(json.dumps({'appearances': {'default': table}}), encoding='utf-8')
        before = self.contents()
        self.notes = '\n'.join(build(self.root, 'default', **({} if switches is None else {'confirmed_adult': confirmed}))); after = self.contents()
        kept = {'interaction/mod-settings.json'}; self.assertEqual({k: v for k, v in after.items() if 'garments' not in k and k not in kept}, {k: v for k, v in before.items() if k not in kept})
        self.settings = json.loads(after['interaction/mod-settings.json'])['appearances']['default']['settings'] if kept <= {*after} else None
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

    def test_a_coat_over_cloth_comes_off_and_over_bare_skin_gets_no_data(self):
        garments = self.build([coat()], [DRESS], skin=fx.body(trunk=False)); self.assertEqual({k: g['mode'] for k, g in garments.items()}, {'left_arm_1': 'off'}, self.notes)
        limbs, rings = garments['left_arm_1']['limbs'], self.array('rings', garments['left_arm_1']['rings'])
        self.assertEqual([l['bones'][0] for l in limbs], ['leftUpperArm', 'rightUpperArm']); self.assertEqual([l['rings'][0] for l in limbs], [0, limbs[0]['rings'][1]])
        self.assertEqual(sum(l['rings'][1] for l in limbs), rings['ring'].max()+1); self.assertLess(self.bound(garments['left_arm_1'])[2].max(), 1e-6)
        for name, switches in (('without a switch', None), ('with one sleeve and a switch', [('cloth0', 0, 10**5, {'coat': [0]})])):
            with self.subTest(name):
                self.assertEqual(self.build([coat(lambda sleeve:sleeve) if switches else coat()], switches=switches), {}); self.assertIn('bare skin of the trunk', self.notes)

    def test_a_switched_sleeve_takes_only_what_its_switch_draws(self):
        vest, buckle = fx.tube(-.1, .13, .055), fx.box([.3, 0, .06], [.03, .02, .01])  # the vest ends in the points the left sleeve starts with
        garments = self.build([fx.joined(SLEEVES, vest, buckle)], switches=[('cloth0', 0, len(SLEEVES[1]), {'sleeves': [0]})])
        self.assertEqual({k: (g['mode'], g['switch']) for k, g in garments.items()}, {k: ('off', {'id': 'sleeves', 'worn': 0}) for k in ('left_arm_1', 'right_arm_1')})
        for side, garment in enumerate(garments[k] for k in ('left_arm_1', 'right_arm_1')):
            vertices, _, away = self.bound(garment); self.assertEqual(vertices.tolist(), list(range(side*len(SLEEVE[0]), (side+1)*len(SLEEVE[0])))); self.assertLess(away.max(), 1e-6)

    def test_a_switched_sleeve_comes_off_whatever_is_under_it(self):
        sleeve = ('cloth0', 0, len(SLEEVE[1]), {'sleeve': [0]}); garments = self.build([SLEEVE], skin=fx.body(lambda m:.3 < m[0] < .34), switches=[sleeve]); self.assertEqual(garments['left_arm_1']['mode'], 'off', self.notes)

    def test_a_switch_that_changes_the_shape_takes_nothing_off(self):
        """Both shapes of the sleeve are tied to one cloth, whichever is drawn."""
        other = (SLEEVE[0]*[1, 1.1, 1.1], SLEEVE[1])
        for name, more in (('the sleeve has a switch too', {'sleeve': [0]}), ('the shape alone', {})):
            with self.subTest(name):
                garments = self.build([SLEEVE], [other], switches=[(f'cloth{k}', 0, len(SLEEVE[1]), {'shape': [k], **more}) for k in (0, 1)])
                self.assertEqual([g['switch']['id'] for g in garments.values()], list(more), self.notes)
                for garment in garments.values():
                    self.assertEqual(sorted(p['mesh'] for p in garment['pieces']), ['cloth0', 'cloth1'])
                    for piece in garment['pieces']:self.assertEqual(piece['vertices'][1], len(SLEEVE[0]))

    def test_what_a_switch_puts_in_its_place_leaves_it_a_garment(self):
        arm = fx.tube(.14, .5, .05, .01); garments = self.build([SLEEVE], [arm], switches=[(f'cloth{k}', 0, len(mesh[1]), {'sleeve': [k]}) for k, mesh in enumerate((SLEEVE, arm))])
        self.assertEqual([(g['mode'], g['switch'], [p['mesh'] for p in g['pieces']]) for g in garments.values()], [('off', {'id': 'sleeve', 'worn': 0}, ['cloth0'])], self.notes)

    def test_a_switched_finger_ring_is_too_small_for_cloth(self):
        ring = fx.tube(.702, .706, .009, .004, around=32); garments = self.build([SLEEVE], [ring], switches=[('cloth0', 0, len(SLEEVE[1]), {'sleeve': [0]}), ('cloth1', 0, len(ring[1]), {'ring': [0]})])
        self.assertEqual([g['switch']['id'] for g in garments.values()], ['sleeve'], self.notes)

    def test_cloth_that_cannot_be_made_leaves_the_other_garments(self):
        from agentic_complex_build.garments import cloth as cloths
        def sew(pieces, up, spacing, made=cloths.sew):
            if pieces[0].points[:, 0].mean() > 0:raise cloths.Unmade('its cloth goes round no limb')
            return made(pieces, up, spacing)
        with unittest.mock.patch.object(cloths, 'sew', sew):self.assertEqual(list(self.build([SLEEVES])), ['right_arm_1'])
        self.assertIn('left_arm_1: no data, its cloth goes round no limb', self.notes)

    def test_the_user_has_a_setting_for_each_garment_whether_it_can_be_pulled(self):
        ring = fx.joined(SLEEVES, fx.upright(fx.tube(.65, .95, .07), .1)); garments = self.build([ring], switches=[('cloth0', 0, len(SLEEVES[1]), {'sleeves': [0]})])
        self.assertEqual([(s['id'], s['name'], s.get('of'), s.get('place'), s['default'], s['values']) for s in self.settings if s.get('category') == 'pull'],
                         [(key, name, of, place, 0, [{'value': 0}, {'value': 1, 'hidden': True}]) for key, name, of, place in (('pull_left_leg_1', 'left_leg_1', None, 'left_leg'), ('pull_sleeves', 'sleeves', 'sleeves', None))])
        self.assertEqual({k: g['pull'] for k, g in garments.items()}, {'left_arm_1': 'pull_sleeves', 'right_arm_1': 'pull_sleeves', 'left_leg_1': 'pull_left_leg_1'}); made = self.contents()
        build(self.root, 'default', confirmed_adult=True); self.assertEqual(self.contents(), made)

    def test_a_table_that_is_full_gets_no_more_settings(self):
        full = [('cloth0', k, 1, {f's{k}': [0]}) for k in range(63)]; garments = self.build([SLEEVES], switches=[*full, ('cloth0', 63, len(SLEEVES[1])-63, {'sleeves': [0]})])
        self.assertEqual(len(self.settings), 64); self.assertTrue(all('pull' not in g for g in garments.values()))

    def test_garments_made_by_several_processes_are_the_same_as_by_one(self):
        from agentic_complex_build.garments import workers
        self.build([SLEEVES]); one = self.contents(); told = []
        with mock.patch.object(workers, 'WORTH_IT', 0):build(self.root, 'default', confirmed_adult=True, tell=told.append)
        self.assertEqual((self.contents() == one, told == sorted(told), len(told)), (True, True, 4))

    def test_the_nearest_triangle_is_the_same_as_when_every_one_is_measured(self):
        dice = np.random.default_rng(7); corners = dice.random((300, 1, 3))+dice.normal(0, .05, (300, 3, 3)); points = dice.random((400, 3))*1.4-.2; may = dice.random((400, 300)) < .1
        every = geometry.nearest_pairs(np.repeat(points, 300, 0), np.tile(corners, (400, 1, 1)))[0].reshape(400, 300)
        for allowed, far in ((None, every), (lambda rows:may[rows], np.where(may, every, np.inf))):
            found, _, distance = geometry.nearest(points, corners, allowed); self.assertEqual((found.tolist(), distance.tolist()), (far.argmin(1).tolist(), np.sqrt(far.min(1)).tolist()))
        point, triangle, _ = geometry.within(points, corners, .1); self.assertEqual({*zip(point.tolist(), triangle.tolist())}, {*zip(*(k.tolist() for k in np.nonzero(np.sqrt(every) <= .1)))})

    def test_a_switch_for_all_she_wears_is_none_of_a_sleeve(self):
        vest = fx.tube(-.1, .13, .055); garments = self.build([fx.joined(SLEEVES, vest)], switches=[('cloth0', 0, len(SLEEVES[1]), {'sleeves': [0], 'all': [0]}), ('cloth0', len(SLEEVES[1]), len(vest[1]), {'vest': [0], 'all': [0]})])
        self.assertEqual([g['switch']['id'] for g in garments.values()], ['sleeves', 'sleeves'], self.notes)

    def test_a_switched_band_of_pieces_comes_off_as_one_that_keeps_its_shape(self):
        points, faces = fx.tube(.3, .34, .044, around=32); middle = points[faces].mean(1); pieces = []
        for side in (1, -1):used, mine = np.unique(faces[middle[:, 1]*side > .006], return_inverse=True); pieces.append((points[used], mine.reshape(-1, 3)))
        band = fx.joined(*pieces); wound = fx.joined(*((points+[x, 0, 0], faces) for x in (-.15, 0, .15) for points, faces in pieces))
        with self.subTest('no switch'):self.assertEqual(self.build([band]), {})
        with self.subTest('wound along the arm'):self.assertEqual(self.build([wound], switches=[('cloth0', 0, len(wound[1]), {'band': [0]})]), {})
        garment, = self.build([band], switches=[('cloth0', 0, len(band[1]), {'band': [0]})]).values()
        self.assertEqual((garment['mode'], garment['material'], garment['switch']['id']), ('off', 'sole', 'band'), self.notes); self.assertGreater(garment['limbs'][0]['rings'][1], 0)
        vertices, _, away = self.bound(garment); self.assertEqual(len(vertices), len(band[0])); self.assertLess(away.max(), 1e-6)

    def test_a_switched_shoe_of_pieces_comes_off_as_one(self):
        """The sole lies before the strap over it, and neither goes round the foot."""
        foot, toes = (fx.BONES['left'+slot][1] for slot in ('Foot', 'Toes')); way = (toes-foot)/np.linalg.norm(toes-foot); axes = np.array([way, [1, 0, 0], np.cross(way, [1, 0, 0])])
        def half(start, end, side):
            points, faces = fx.tube(start, end, .05); used, mine = np.unique(faces[points[faces].mean(1)[:, 2]*side > 0], return_inverse=True); return foot+points[used]@axes, mine.reshape(-1, 3)
        for name, strap, wanted in (('touching', (.05, .13), ['sole']), ('apart', (.1, .18), [])):
            with self.subTest(name):
                shoe = fx.joined(half(-.02, .06, -1), half(*strap, 1)); garments = self.build([shoe], switches=[('cloth0', 0, len(shoe[1]), {'shoe': [0]})]); self.assertEqual([g['material'] for g in garments.values()], wanted, self.notes)
                for garment in garments.values():
                    vertices, _, away = self.bound(garment); self.assertEqual((garment['mode'], len(vertices)), ('off', len(shoe[0]))); self.assertLess(away.max(), 1e-6)
                    self.assertGreater(self.array('particles', garment['particles'])['rest'][:, 2].min(), shoe[0][:, 2].min()-1e-6)

    def test_what_cannot_be_sewn_to_a_sleeve_goes_along_stiff(self):
        """A closed piece inside it has no edge to sew it by."""
        loose = fx.box([.3, 0, -.015], [.14, .03, .03]); garment = self.build([fx.joined(SLEEVE, loose)], switches=[('cloth0', 0, len(SLEEVE[1])+12, {'sleeve': [0]})])['left_arm_1']
        vertices, binds, away = self.bound(garment); mine = vertices >= len(SLEEVE[0]); self.assertEqual(mine.sum(), 8); self.assertLess(away.max(), 1e-6)
        self.assertEqual(len(np.unique(np.column_stack([binds['triangle'], binds['bary']])[mine], axis=0)), 1)

    def test_what_lies_under_a_sleeve_waits_for_the_sleeve_and_not_for_its_coat(self):
        whole = coat(lambda sleeve:fx.both((sleeve[0]*[1, 1.5, 1.5], sleeve[1]))); trunk = len(whole[1])-len(fx.both(fx.tube(0, .5, .055))[1]); glove = fx.tube(.34, .52, .045)
        garments = self.build([whole], [glove], switches=[('cloth0', 0, trunk, {'coat': [0]}), ('cloth0', trunk, len(whole[1])-trunk, {'coat': [0], 'sleeves': [0]})])
        glove, = [g for g in garments.values() if 'switch' not in g]; self.assertEqual((glove['mode'], [garments[k]['switch']['id'] for k in glove['first']]), ('off', ['sleeves']), self.notes)

    def test_skin_seen_from_both_sides_and_cloth_that_reaches_into_her_leave_no_hole(self):
        points, faces = fx.body(); insole = fx.flat((.3, .42), (-.05, .05), lambda x, y:.012)
        for name, sleeve, skin in (('both sides', SLEEVE, (np.concatenate([points, points]), np.concatenate([faces, faces[:, ::-1]+len(points)]))), ('reaches in', fx.joined(SLEEVE, insole), None)):
            with self.subTest(name):self.assertEqual({k: g['mode'] for k, g in self.build([sleeve], skin=skin).items()}, {'left_arm_1': 'off'})

    def test_an_imported_model_nobody_confirmed_as_an_adult_gets_no_file(self):
        self.assertEqual(self.build([SLEEVES], switches=[], confirmed=False), {}); self.assertIn('nobody confirmed', self.notes)

    def test_a_model_on_a_base_who_looks_young_has_no_garments_and_loses_those_it_had(self):
        self.assertEqual(len(self.build([SLEEVES], switches=[('cloth0', 0, len(SLEEVES[1]), {'sleeves': [0]})])), 2); kept = [s for s in self.settings if s.get('category') != 'pull']; self.assertLess(len(kept), len(self.settings))
        for base in ('kay', 'tangtang', 'rossi'):
            with self.subTest(base):
                build(self.root, 'default', confirmed_adult=True); self.assertIn('interaction/garments.json', self.contents()); document = json.loads((self.root/'character.json').read_text(encoding='utf-8'))
                (self.root/'character.json').write_text(json.dumps({**document, 'origin': {'kind': 'model', 'base': base}}), encoding='utf-8')
                self.assertIn('looks young', '\n'.join(build(self.root, 'default', confirmed_adult=True))); left = self.contents()
                self.assertFalse({'interaction/garments.json', 'interaction/garments.bin'} & {*left}); self.assertEqual(json.loads(left['interaction/mod-settings.json'])['appearances']['default']['settings'], kept)
                (self.root/'character.json').write_text(json.dumps(document), encoding='utf-8')

    def test_a_model_with_a_look_of_its_own_has_garments_too(self):
        garments = self.build([fx.joined(SLEEVES, fx.both(PANEL))], switches=[], plain=True); self.assertEqual({k: g['mode'] for k, g in garments.items()}, {'left_arm_1': 'off', 'right_arm_1': 'off'}, self.notes)
        for garment in garments.values():self.assertEqual(garment['limbs'][0]['bones'][1][-8:], 'LowerArm'); self.assertLess(self.bound(garment)[2].max(), 1e-6)

    def test_a_shoe_its_author_named_comes_off_alone_where_it_is_sewn_to_trousers(self):
        legs = [fx.both(fx.upright(fx.tube(*ends, .075), .1)) for ends in ((.55, 1.), (1., 1.3))]
        for shoe, wanted in (('靴子', [['cloth0'], ['cloth1']]), ('part 2', [['cloth0', 'cloth1']])):
            with self.subTest(shoe):
                garments = self.build(*([leg] for leg in legs), switches=[], plain=True, names=('长裤', shoe)); left = {tuple(p['mesh'] for p in g['pieces']): g['mode'] for k, g in garments.items() if k.startswith('left')}
                self.assertEqual(sorted(map(list, left)), wanted, self.notes); self.assertEqual(left.get(('cloth1',), 'off'), 'off')
                self.assertEqual({g['material'] for k, g in garments.items() if [p['mesh'] for p in g['pieces']] == ['cloth1']}, {'sole'} if len(wanted) == 2 else set())

    def test_a_sock_is_knit_in_a_finer_net(self):
        for name, sock, names, switch in (('by its material', (1.1, 1.32), ('袜子',), None), ('by its switch', (1.1, 1.32), (), '襪子'), ('a long one', (.7, 1.32), ('袜子',), None)):
            with self.subTest(name):
                mesh = fx.both(fx.upright(fx.tube(*sock, .063), .1)); garments = self.build([mesh], switches=[('cloth0', 0, len(mesh[1]), {switch: [0]})] if switch else [], plain=bool(names), names=names)
                self.assertEqual([g['material'] for g in garments.values()], ['sock', 'sock'], self.notes); self.assertEqual(json.loads(self.contents()['interaction/garments.json'])['materials']['sock']['tight'], .14)
                garment = garments['left_leg_1']; rest = self.array('particles', garment['particles'])['rest']; edge = geometry.edges(self.array('triangles', garment['triangles'])['particles'].astype(int))[0]
                length = np.median(np.linalg.norm(rest[edge[:, 0]]-rest[edge[:, 1]], axis=1)); self.assertTrue(500 < len(rest) <= 900, len(rest))
                self.assertTrue(.012 < length < .022 if name == 'a long one' else .009 < length < .013, length)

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

    def test_the_net_of_her_body_is_closed_but_for_the_places_without_skin(self):
        """An edge with one face is marked, or it lies inside another part of her: the arms begin in the trunk, and the legs by half."""
        for name, gone, trunk, marked in (('all of her', lambda m:False, True, ('neck', 'thigh')), ('a stretch of an arm is missing', lambda m:.3 < m[0] < .34, True, ('neck', 'thigh', 'hole')), ('no trunk', lambda m:False, False, ('arm', 'thigh'))):
            with self.subTest(name):
                skin = fx.body(gone, trunk); self.build([SLEEVES], skin=skin); net = json.loads(self.contents()['interaction/garments.json'])['appearances']['default']['body']
                corners, faces = self.array('corners', net['corners']), self.array('faces', net['faces']); rest = corners['rest'].astype(float); self.assertEqual(net['mesh'], 'body'); self.assertLessEqual(len(faces), 2500)
                seen = skin[0][np.unique(skin[1])]; seen = seen[(np.abs(seen[:, 0]) > .12) | (seen[:, 2] < -.7)]
                self.assertLess(geometry.nearest(rest, skin[0][skin[1]])[2].max(), .0025); self.assertLess(geometry.nearest(seen, rest[faces['particles']])[2].max(), .0025)
                tip = rest[:, 0] > .65; self.assertEqual({list(fx.BONES)[k] for k in corners['joints'][tip, 0]} | {'leftHand'}, {'left'+slot for slot in ('Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal')}); found = set()
                def place(at):
                    x, y, z = abs(at[0]), at[1], at[2]
                    if z > .095 or min(abs(at[0]-.3), abs(at[0]-.34)) < .006:return 'neck' if z > .095 else 'hole'
                    if trunk and np.hypot(x, y) < .1005 and (z < .05 and np.hypot(y, z) < .0405 or np.hypot(x-.1, y) < .0605 and z < -.5):return 'inside'
                    return 'arm' if z > -.1 else 'thigh'
                edges = {}
                for one, face in enumerate(faces['particles'].tolist()):
                    for k in range(3):edges.setdefault(tuple(sorted((face[(k+1) % 3], face[(k+2) % 3]))), []).append((one, k))
                for (a, b), sides in edges.items():
                    self.assertLessEqual(len(sides), 2); here = [bool(faces['flags'][one] >> k & 1) for one, k in sides]
                    if len(sides) == 2:self.assertEqual(here, [False, False]);continue
                    at = place((rest[a]+rest[b])/2); self.assertEqual(here, [at != 'inside'], (rest[a], rest[b]))
                    if here[0]:found.add(at)
                self.assertEqual(found, {*marked})

    def test_four_fingers_get_one_closed_mitten(self):
        fingers = fx.joined(*((points+[0, y, 0], faces) for y in (-.03, -.01, .01, .03) for points, faces in [fx.tube(0, .07, .008, .01, cap=True)])); points, faces = body.mitten(fingers[0], np.array([-.08, 0, 0]))
        self.assertEqual(len(geometry.open_edges(faces)), 0); self.assertLess(len(faces), 200); far = geometry.nearest(fingers[0], points[faces])[2]; zeros = np.zeros(len(far), int)
        self.assertTrue((body.within(fingers[0], zeros-1, points[faces], np.zeros(len(faces), int)) | (far < .0035)).all()); self.assertLess(geometry.nearest(points, fingers[0][fingers[1]])[2].max(), .013)

    def test_a_package_keeps_the_files_no_document_names(self):
        self.build([SLEEVES]); self.assertLessEqual({'interaction/garments.json', 'interaction/garments.bin'}, package_format.package_files(self.root))


if __name__ == '__main__':
    unittest.main()
