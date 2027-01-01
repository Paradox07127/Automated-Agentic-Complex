"""Motions of a synthetic 3ds Max Biped on the rigs of synthetic models."""
from pathlib import Path
import tempfile
import unittest

import numpy as np

import test_model_import as box
from test_model_import_own_rig import shaped
from agentic_complex_build.model_import import formats, own_motion, own_rig
from agentic_complex_build.model_import.clips import matrices, posed

UP, DOWN, AHEAD, BACK, LEFT, RIGHT = map(np.array, ([0., 1, 0], [0., -1, 0], [0., 0, 1], [0., 0, -1], [1., 0, 0], [-1., 0, 0]))
FINGERS = [f'Finger{i}{k}' for i in range(5) for k in ('', '1', '2')]


def bone(place, along, bends, frames):
    """(frames, 4, 4) of a Biped's bone: its x runs along it, its y the way it bends."""
    out = np.tile(np.eye(4), (frames, 1, 1)); out[:, :3, 0], out[:, :3, 1], out[:, :3, 2], out[:, :3, 3] = along, bends, np.cross(along, bends), place; return out


def standing(frames=2, body=0., feet=0., lift=0., up=0.):
    """A Biped facing +Z, its left at +X, in centimetres: the left arm hangs, the right one is held out level with the palm down. body and feet: how far each is
    ahead; lift: how far both heels are up, in radians about the balls; up: how far the feet are off the ground."""
    body, feet, lift, up = (np.broadcast_to(v, frames)[:, None] for v in (body, feet, lift, up)); out = {}
    def put(name, place, *axes):out[name] = bone(place, *axes, frames)
    for name, height in dict(Pelvis=90, Spine=100, Spine1=112, Spine2=124, Neck=140, Head=147).items():put(name, UP*height+AHEAD*body, UP, AHEAD)
    for side, out_, along, palm in (('L', LEFT, DOWN, RIGHT), ('R', RIGHT, RIGHT, DOWN)):
        shoulder = UP*138+out_*16+AHEAD*body; hand = shoulder+along*49
        put(side+' Clavicle', shoulder-out_*10, out_, BACK); put(side+' UpperArm', shoulder, along, BACK); put(side+' Forearm', shoulder+along*25, along, BACK); put(side+' Hand', hand, along, palm)
        for f in FINGERS:put(f'{side} {f}', hand+along*9, along, palm)
        ball = UP*(.5+up)+out_*9+AHEAD*(13+feet); down, ahead = DOWN*np.cos(lift)+BACK*np.sin(lift), AHEAD*np.cos(lift)+DOWN*np.sin(lift); ankle = ball-down*9.5-ahead*13
        hip = UP*90+out_*9+AHEAD*body; put(side+' Thigh', hip, DOWN, AHEAD); put(side+' Calf', (hip+ankle)/2, DOWN, AHEAD); put(side+' Foot', ankle, down, ahead)
        put(side+' Toe0', ball, AHEAD, UP); put(side+' Toe0Nub', ball+AHEAD*8, AHEAD, UP)
    return own_motion.biped(out)

def worlds(clip, rig):
    """Every node's matrix in each frame: (nodes, frames, 4, 4)."""
    frames = len(clip.hips); pose = np.array([n['position']+n['rotation']+n['scale'] for n in rig.rest], float)[:, None].repeat(frames, 1)
    for i, q in clip.turns.items():pose[i, :, 3:7] = q
    pose[rig.slots['hips'], :, :3] = clip.hips; return np.array([*posed(matrices(pose, range(len(rig.rest))), rig.rest).values()])


class OwnMotionTest(unittest.TestCase):
    def rig(self):
        with tempfile.TemporaryDirectory() as folder:return own_rig.OwnRig(formats.read(box.write_vrm(Path(folder)/'box.vrm', False)))

    def test_her_limbs_point_where_the_biped_s_do(self):
        rig = self.rig(); at = worlds(own_motion.fitted(standing(), rig), rig)[:, 0]
        def way(a, b):v = at[rig.slots[b], :3, 3]-at[rig.slots[a], :3, 3]; return v/np.linalg.norm(v)
        # In rig axes her left is at -X. A few degrees go to keep the hand off a body of another width.
        self.assertGreater(way('leftUpperArm', 'leftHand')@[0, -1, 0], .97); self.assertGreater(way('rightUpperArm', 'rightHand')@[1, 0, 0], .97)
        for side, palm in (('left', [1, 0, 0]), ('right', [0, -1, 0])):np.testing.assert_allclose(at[rig.slots[side+'Hand'], :3, :3]@[0, -1, 0], palm, atol=1e-6)
        for side in ('left', 'right'):
            self.assertGreater(way(side+'UpperLeg', side+'Foot')@[0, -1, 0], .97); np.testing.assert_allclose(at[rig.slots[side+'Foot'], :3, :3], np.eye(3), atol=1e-6)

    def test_she_goes_as_far_as_her_legs_are_long(self):
        ahead = np.linspace(0, 80, 40); legs = []
        for size in (1, 1.5):
            with shaped(lambda slot, place: place*size):rig = self.rig()
            hips = own_motion.fitted(standing(40, ahead, ahead), rig).hips; legs.append(rig.leg)
            # The Biped's leg is 80 cm.
            np.testing.assert_allclose(hips[-1]-hips[0], (0, 0, rig.leg), atol=.01); self.assertAlmostEqual(hips[0, 1], rig.stood[rig.slots['hips'], 1, 3], delta=.03*rig.leg)
        self.assertAlmostEqual(legs[1]/legs[0], 1.5, places=5)

    def test_a_standing_foot_neither_slides_nor_sinks(self):
        # They creep while they stand flat and while the heels come up, then leave the ground.
        rig = self.rig(); creep = np.linspace(0, 8, 60); lift = np.interp(np.arange(60), [20, 45], [0, .6]); up = np.interp(np.arange(60), [47, 52], [0, 6])
        at = worlds(own_motion.fitted(standing(60, creep, creep, lift, up), rig), rig)[:, :46]
        for side in ('left', 'right'):
            foot = rig.slots[side+'Foot']; skin = rig.held(side+'Foot'); sole = np.einsum('fij,nj->fni', at[foot][:, :3, :3], skin-rig.bind[foot, :3, 3])+at[foot][:, None, :3, 3]
            self.assertGreater(sole[..., 1].min(), -1e-3); self.assertLess(sole[..., 1].min(1).max(), .012); self.assertLess(np.ptp(sole[:, skin[:, 2].argmax(), 2]), 5e-3)

    def test_a_foot_that_rolls_over_a_raised_toe_does_not_slide(self):
        # A sole that rises 4 cm to its toe tilts forward about the ground below the tip; the Biped's foot stands still but for the first and the last frame.
        tilt = np.linspace(0, .8, 25); z = np.linspace(-.2, 0, 81); sole = np.stack([0*z, .04*(z/.1+1).clip(0)**2, z], 1); c, n = np.cos(tilt)[:, None], np.sin(tilt)[:, None]
        at = np.stack([0*c*z, c*sole[:, 1]-n*z, n*sole[:, 1]+c*z], 2).swapaxes(0, 1); at[..., 1] -= at[..., 1].min(0); source = np.zeros((2, 25, 3)); source[:, [0, -1], 1] = .1
        way = np.diff((at+own_motion.stood(at, source))[..., 2], axis=1)[at[..., 1].argmin(0)[:-1], np.arange(24)]; self.assertLess(abs(way[1:-1]).sum(), .005)


if __name__ == '__main__':unittest.main()
