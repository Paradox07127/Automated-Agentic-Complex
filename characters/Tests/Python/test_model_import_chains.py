"""Chains for the hair and cloth of a model that has none."""
from dataclasses import replace
import unittest

import numpy as np

import test_model_import as box
from test_model_import_cloth import Work
from agentic_complex_build.model_import import chains, cloth, skeleton
from agentic_complex_build.model_import.model import Bone, Mesh, Spring, check


def sheet(rows, closed=True):
    """(places, triangles) of a grid of points (rows, columns, 3), its columns joined round."""
    h, w, _ = rows.shape; quads = [(r*w+c, r*w+(c+1) % w, r*w+w+c, r*w+w+(c+1) % w) for r in range(h-1) for c in range(w if closed else w-1)]
    return rows.reshape(-1, 3), np.array([t for a, b, c, d in quads for t in ((a, c, b), (b, c, d))])


def tube(line, start=0, end=360, columns=24, middle=0.):
    """A sheet round an upright axis: line: its (radius, height) from the top down."""
    a = np.radians(np.linspace(start, end, columns, endpoint=end-start < 360)); return sheet(np.array([[(middle+r*np.sin(t), y, r*np.cos(t)) for t in a] for r, y in line]), end-start == 360)


def together(*pieces, linked=False):
    """Pieces as one mesh; linked: a triangle joins each to the first."""
    points, triangles, count = [], [], 0
    for p, t in pieces:points.append(p); triangles.append(t+count); count += len(p)
    first = np.cumsum([0]+[len(p) for p in points])[1:-1]
    return np.concatenate(points), np.concatenate(triangles+([np.array([[0, k, k+1] for k in first])] if linked else []))


SKIRT = [(np.interp(y, (.45, .85), (.24, .12)), y) for y in np.linspace(.85, .45, 9)]
BALL = [(.08*np.sin(a), 1.27+.08*np.cos(a)) for a in np.linspace(.05, np.pi-.05, 13)]
CAP = [(.1*np.sin(a), 1.27+.1*np.cos(a)) for a in np.linspace(.05, np.pi/2, 7)]


class ModelImportChains(unittest.TestCase):
    def setUp(self):self.model = box.ModelImport().model()

    def add(self, piece, name, *slots):
        """A mesh of the material `name`, each vertex carried by the nearest of the slots' bones; returns it."""
        points, triangles = piece; model = self.model; bones = np.array([model.humanoid[s] for s in slots]); n = len(points)
        model.materials.append(replace(model.materials[0 if name == 'Face' else 1], name=name)); joints = np.zeros((n, 4), int); joints[:, 0] = bones[np.argmin([np.linalg.norm(points-model.bones[b].head, axis=1) for b in bones], 0)]
        model.meshes.append(Mesh(name, len(model.materials)-1, points, np.tile((0., 0, 1), (n, 1)), np.full((n, 2), .5), joints, np.tile((1., 0, 0, 0), (n, 1)), triangles)); check(model); return model.meshes[-1]

    def grown(self):
        """The springs grow() adds."""
        had = len(self.model.springs); chains.grow(self.model); check(self.model); return self.model.springs[had:]

    def teams(self):
        work = Work(); cloth.write(work, self.model, skeleton.Fit(*box.base_rig(), self.model)); return [(t['name'], t.get('overrides', {}).get('connectionMode')) for t in work.files[cloth.FILE]['teams']]

    def test_a_skirt_that_follows_the_legs_hangs_on_a_ring_from_the_hips(self):
        for start, end, joined in ((0, 360, 'SequentialLoopMesh'), (40, 320, 'SequentialNonLoopMesh')):
            self.setUp(); mesh = self.add(tube(SKIRT, start, end), 'Suit2', 'hips', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg'); springs = self.grown()
            self.assertTrue(12 <= len(springs) <= 16 and all(5 <= len(s.bones) <= 6 for s in springs)); self.assertEqual({s.ring for s in springs}, {0}); self.assertEqual(self.teams(), [('VRM_Skirt_1', joined)])
            hips = self.model.humanoid['hips']; self.assertTrue(all(self.model.bones[s.bones[0]].parent == hips for s in springs)); own = {b for s in springs for b in s.bones}; carriers = [{int(b) for b, w in zip(*row) if w > 0} for row in zip(mesh.joints, mesh.weights)]
            self.assertTrue(all(c <= own | {hips} for c in carriers)); self.assertTrue(all(c <= own for c, p in zip(carriers, mesh.positions) if p[1] < .6)); self.assertEqual(carriers[0], {hips})

    def test_a_vertex_at_a_bones_place_follows_that_bone(self):
        mesh = self.add(tube(SKIRT), 'Suit2', 'hips'); springs = self.grown(); at = np.array([self.model.bones[s.bones[2]].head for s in springs])
        near = np.linalg.norm(mesh.positions[:, None]-at, axis=2); vertex, chain = np.unravel_index(near.argmin(), near.shape)
        self.assertGreater(mesh.weights[vertex][mesh.joints[vertex] == springs[chain].bones[2]].sum(), .5)

    def test_the_middle_of_a_skirts_underside_stays_with_the_hips(self):
        mesh = self.add(tube([*SKIRT, (.12, .45), (.001, .45)]), 'Suit2', 'hips'); self.grown(); middle = np.linalg.norm(mesh.positions[:, [0, 2]], axis=1) < .01
        self.assertGreater((mesh.weights*(mesh.joints == self.model.humanoid['hips'])).sum(1)[middle].min(), .9)

    def test_what_is_no_skirt_gets_no_chain(self):
        legs = [tube([(.065, y) for y in np.linspace(.76, .1, 14)], middle=x) for x in (.07, -.07)]; hip = tube([(.14, .85), (.14, .8), (.135, .76)]); plates = [tube([(.16, .82), (.18, .7), (.2, .58)], a-25, a+25, 4) for a in (0, 90, 180, 270)]
        for piece, left in ((together(hip, *legs, linked=True), []), (together(*plates), []), (together(tube(SKIRT), *legs, linked=True), ['stiff_cloth']), (together(*(tube(SKIRT, a, a+130) for a in (25, 205)), tube(SKIRT[:2])), None)):
            self.setUp(); mesh = self.add(piece, 'Suit2', 'hips', 'leftUpperLeg', 'rightUpperLeg'); joints = mesh.joints.copy(); self.assertEqual(self.grown(), []); np.testing.assert_array_equal(mesh.joints, joints)
            if left is not None:self.assertEqual(self.model.left_out, left)

    def test_a_gap_in_a_skirt_hangs_as_the_cloth_beside_it(self):
        self.add(together(tube(SKIRT[:2]), tube(SKIRT[1:], 20, 340)), 'Suit2', 'hips'); springs = self.grown(); self.assertGreaterEqual(len(springs), 12); self.assertEqual(self.model.left_out, [])
        out = np.array([np.linalg.norm(self.model.bones[s.bones[-2]].head[[0, 2]]) for s in springs]); self.assertLess(np.ptp(out), .01)

    def test_a_skirt_too_little_of_which_can_be_measured_is_reported(self):
        # Nearly all of its points lie in the lace of its hem.
        self.add(tube([(.12, .85), *((.24, y) for y in np.linspace(.455, .45, 300))]), 'Suit2', 'hips'); self.assertEqual(self.grown(), []); self.assertEqual(self.model.left_out, ['stiff_cloth'])

    def test_a_skirts_top_keeps_all_that_carries_it(self):
        mesh = self.add(tube([(.12, .85), (.121, .845), *SKIRT[1:]]), 'Suit2', 'hips'); arms = [self.model.humanoid[s+'UpperArm'] for s in skeleton.SIDES]
        mesh.joints[:] = [self.model.humanoid['hips'], self.model.humanoid['spine'], *arms]; mesh.weights = np.tile((.4, .3, .15, .15), (len(mesh.joints), 1)); self.assertTrue(self.grown())
        near = mesh.positions[:, 1] > .84; self.assertGreater((mesh.weights*np.isin(mesh.joints, arms)).sum(1)[near].min(), .25)

    def test_long_locks_get_chains_and_short_hair_none(self):
        def lock(a, length):
            """A strip from the edge of the cap of hair down her back."""
            t = np.radians([a-8, a, a+8]); down = np.linspace(0, length, 12); return sheet(np.array([[((.1+.25*d)*np.sin(s), 1.27-d, (.1+.25*d)*np.cos(s)) for s in t] for d in down]), False)
        for length, count in ((.35, 5), (.06, 0)):
            self.setUp(); self.add(tube(BALL), 'Face', 'head'); mesh = self.add(together(tube(CAP), *(lock(a, length) for a in (120, 150, 180, 210, 240)), linked=True), 'Hair', 'head'); springs = self.grown(); self.assertEqual(len(springs), count); self.assertEqual(self.model.left_out, [] if count else ['stiff_hair'])
            # The import and the build both grow a model: the second time adds and reports nothing.
            joints = mesh.joints.copy(); self.assertEqual(self.grown(), []); self.assertEqual(self.model.left_out, [] if count else ['stiff_hair']); np.testing.assert_array_equal(mesh.joints, joints)
            head = self.model.humanoid['head']; top = mesh.positions[:, 1] > 1.28; self.assertTrue((mesh.joints[top][mesh.weights[top] > 0] == head).all())
            if count:self.assertTrue((mesh.joints[mesh.positions[:, 1] < 1][:, 0] != head).all()); self.assertEqual({t for t, _ in self.teams()}, {'VRM_Hair_1'})

    def test_a_lone_bone_is_no_row_with_one_elsewhere(self):
        model = self.model; first = len(model.bones); head = model.humanoid['head']; rows = ('holder', head, (0, 1.3, 0)), ('HairRoot', first, (0, 1.3, -.05)), ('EarRoot', first, (0, 1.3, .05)), ('hair_a', first+1, (.05, 1.25, -.1)), ('pin1', first+1, (-.05, 1.25, -.1)), ('ear_a', first+2, (.05, 1.25, .1)), ('pin2', first+2, (-.05, 1.25, .1))
        model.bones += [Bone(n, a, np.array(p)) for n, a, p in rows]; mesh = model.meshes[1]
        for k in range(3, 7):mesh.joints[8*k:8*k+8] = first+k; mesh.positions[8*k:8*k+8] += rows[k][2]+np.array((0, -.08, 0))-mesh.positions[8*k:8*k+8].mean(0)
        self.assertEqual({s.bones[-2] for s in self.grown()}, {first+3, first+5})

    def test_an_earring_that_swings_does_not_keep_the_hair_stiff(self):
        strip = np.array([[((.1+.25*d)*np.sin(s), 1.27-d, (.1+.25*d)*np.cos(s)) for s in np.radians([172, 180, 188])] for d in np.linspace(0, .35, 12)])
        for of_hair, count in ((False, 1), (True, 0)):
            self.setUp(); model = self.model; head, first = model.humanoid['head'], len(model.bones); self.add(tube(BALL), 'Face', 'head'); mesh = self.add(together(tube(CAP), sheet(strip, False), linked=True), 'Hair', 'head')
            model.bones += [Bone('ring', head, np.array([.09, 1.2, 0])), Bone('ring_end', first, np.array([.09, 1.15, 0]))]; model.springs.append(Spring('ring', [first, first+1], np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), []))
            if of_hair:mesh.joints[-3:, 1], mesh.weights[-3:, :2] = first, (.6, .4)
            joints = mesh.joints.copy(); self.assertEqual(len(self.grown()), count)
            if of_hair:np.testing.assert_array_equal(mesh.joints, joints)

    def test_a_lock_that_a_spring_moves_leaves_the_others_their_chains(self):
        def lock(a):s = np.radians([a-8, a, a+8]); return sheet(np.array([[((.1+.25*d)*np.sin(x), 1.27-d, (.1+.25*d)*np.cos(x)) for x in s] for d in np.linspace(0, .35, 12)]), False)
        # The spring carries the tip of one lock by less or by more than half.
        for share in (.4, .9):
            self.setUp(); model = self.model; head, first = model.humanoid['head'], len(model.bones); self.add(tube(BALL), 'Face', 'head'); mesh = self.add(together(tube(CAP), lock(120), lock(240), linked=True), 'Hair', 'head')
            model.bones += [Bone('ring', head, np.array([.09, 1.2, 0])), Bone('ring_end', first, np.array([.09, 1.15, 0]))]; model.springs.append(Spring('ring', [first, first+1], np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), []))
            mesh.joints[-3:, 1], mesh.weights[-3:, :2] = first, (1-share, share); joints = mesh.joints.copy(); self.assertEqual(len(self.grown()), 1)
            np.testing.assert_array_equal(mesh.joints[-36:], joints[-36:]); self.assertTrue((mesh.joints[-40:-36, 0] != head).any())

    def test_more_locks_than_a_character_may_have_share_chains(self):
        # Thin ones, and ones as wide as several chains.
        for count, wide in ((90, .02), (20, 2.)):
            self.setUp(); self.add(tube(BALL), 'Face', 'head'); strip = np.linspace(0, .4, 8); locks = [sheet(np.array([[((.12+.3*d)*np.sin(s), 1.26-d, (.12+.3*d)*np.cos(s)) for s in np.linspace(a, a+wide, 2 if wide < 1 else 13)] for d in strip]), False) for a in np.linspace(.6, 5.6, count)]
            mesh = self.add(together(tube(CAP), *locks), 'Hair', 'head'); springs = self.grown(); self.assertTrue(10 < len(springs) <= chains.LOCKS); self.assertTrue((mesh.joints[mesh.positions[:, 1] < 1][:, 0] != self.model.humanoid['head']).all())

    def test_bones_of_its_own_get_springs_and_keep_their_weights(self):
        model = self.model; first = len(model.bones); hips, head = model.humanoid['hips'], model.humanoid['head']
        model.bones += [Bone('tail_0', hips, np.array([0, .8, -.1])), Bone('tail_1', first, np.array([0, .7, -.2])), Bone('jaw', head, np.array([0, 1.2, .03]))]; mesh = model.meshes[1]
        for k in range(3):mesh.joints[8*k:8*k+8] = first+k; mesh.positions[8*k:8*k+8] += model.bones[first+k].head+(0, -.05, -.05)-mesh.positions[8*k:8*k+8].mean(0)
        joints = mesh.joints.copy(); (tail,) = self.grown(); self.assertEqual(tail.bones, [first, first+1, first+3]); np.testing.assert_array_equal(mesh.joints, joints); self.assertEqual(self.teams(), [('VRM_Tail_1', None)])

    def test_what_hangs_from_one_bone_is_told_apart(self):
        model = self.model; first = len(model.bones); names = 'holder', 'hair_0', 'hair_1', 'glasses', 'ear'; above = model.humanoid['head'], first, first+1, first, first; places = (0, 1.3, 0), (0, 1.3, -.1), (0, 1.2, -.12), (0, 1.25, .1), (.08, 1.3, 0)
        model.bones += [Bone(n, a, np.array(p, float)) for n, a, p in zip(names, above, places)]; mesh = model.meshes[1]
        for k in range(1, 5):mesh.joints[8*k:8*k+8] = first+k; mesh.positions[8*k:8*k+8] += places[k]+np.array((0, -.08, 0))-mesh.positions[8*k:8*k+8].mean(0)
        springs = self.grown(); self.assertEqual([s.bones[:-1] for s in springs], [[first+1, first+2], [first+4]]); self.assertEqual({t for t, _ in self.teams()}, {'VRM_Hair_1', 'VRM_Ear_1'})

    def test_numbered_bones_under_a_named_one_hang_as_it_says_and_a_lone_other_is_still(self):
        model = self.model; first = len(model.bones); places = (0, 1.3, 0), (.05, 1.25, -.1), (-.05, 1.25, -.1), (0, 1.35, .1)
        model.bones += [Bone(n, a, np.array(p, float)) for n, a, p in zip(('HairRoot', 'bone1', 'bone2', 'pin'), (model.humanoid['head'], first, first, first), places)]; mesh = model.meshes[1]
        for k in range(1, 4):mesh.joints[8*k:8*k+8] = first+k; mesh.positions[8*k:8*k+8] += places[k]+np.array((0, -.08, 0))-mesh.positions[8*k:8*k+8].mean(0)
        springs = self.grown(); self.assertEqual([s.bones[:-1] for s in springs], [[first+1], [first+2]]); self.assertEqual({t for t, _ in self.teams()}, {'VRM_Hair_1'})

    def test_a_skirt_that_swings_already_stays_as_it_is(self):
        mesh = self.add(tube(SKIRT), 'Suit2', 'hips'); model = self.model; first = len(model.bones); model.bones += [Bone('skirt_0', model.humanoid['hips'], np.array([0, .8, .1])), Bone('skirt_1', first, np.array([0, .5, .2]))]
        model.springs = [Spring('skirt', [first, first+1], np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), [])]; mesh.joints[mesh.positions[:, 1] < .8] = first; joints = mesh.joints.copy(); self.assertEqual(self.grown(), []); np.testing.assert_array_equal(mesh.joints, joints)
        # A spring that moves a few of its vertices keeps them; the rest still hangs on a ring.
        self.setUp(); mesh = self.add(tube(SKIRT), 'Suit2', 'hips'); model = self.model; first = len(model.bones); model.bones += [Bone('bow_0', model.humanoid['hips'], np.array([0, .6, .2])), Bone('bow_1', first, np.array([0, .5, .25]))]
        model.springs = [Spring('bow', [first, first+1], np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), [])]; bow = np.arange(len(mesh.positions)) % 24 == 0; bow &= (mesh.positions[:, 1] < .7) & (mesh.positions[:, 1] > .5)
        mesh.joints[bow, 0] = first; joints = mesh.joints.copy(); weights = mesh.weights.copy(); self.assertTrue(self.grown())
        np.testing.assert_array_equal(mesh.joints[bow], joints[bow]); np.testing.assert_array_equal(mesh.weights[bow], weights[bow])


if __name__ == '__main__':unittest.main()
