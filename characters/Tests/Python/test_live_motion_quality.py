"""Unit tests for live_motion and the twist spread on synthetic rigs: no model or game assets."""
import io
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS / 'Tests/Python'), str(CHARACTERS.parent / 'agent/agentd'), str(CHARACTERS.parent / 'agent/agentd/tests')]

from agentic_complex_build.live_motion import FPS, LiveRetarget, footing, path_of  # noqa: E402
from agentic_complex_build.mmd import rotation  # noqa: E402
from agentic_complex_build.mmd.rig_math import spread_twists  # noqa: E402
from test_import_generated import PARENTS, SOMA, rotvec_matrix, soma_skeleton  # noqa: E402
from test_mocap_retarget import mocap_package, seed_secondary  # noqa: E402


def steps_deg(q):
    q = q/np.linalg.norm(q, axis=-1, keepdims=True)
    return np.degrees(2*np.arccos(np.abs(np.sum(q[1:]*q[:-1], -1)).clip(0, 1)))


class PathTest(unittest.TestCase):
    def test_a_path_keeps_the_turn_and_leaves_the_pelvis_its_sway(self):
        t = np.arange(4*FPS)/FPS; sway = np.radians(8)*np.sin(2*np.pi*2*t)  # two steps a second
        walk = np.zeros((len(t), 3)); walk[:, 2] = t; turn = np.radians(90)*np.clip(t-1, 0, 1)
        path, yaw = path_of(walk, sway+turn, *self.feet(walk, turn))
        np.testing.assert_allclose(path, walk[:, [0, 2]], atol=1e-6)
        self.assertAlmostEqual(np.degrees(yaw[-1]), 90, places=4)
        self.assertLess(np.degrees(np.ptp(yaw[3*FPS:-FPS//2])), 3)

    def test_a_twist_and_a_lean_over_feet_that_stay_is_neither_a_turn_nor_a_way(self):
        # Waving, she ends with her hips 25 degrees and 8 cm off over feet that have not moved.
        share = np.linspace(0, 1, 2*FPS); twist = np.radians(25)*share; lean = np.outer(share, [.08, 0, 0]); still = np.zeros_like(lean)
        ankles, facing, stands = self.feet(still, 0*twist)
        self.assertIsNone(path_of(lean, twist, ankles, facing, stands))
        # With a step on the way she goes, and ends where her feet stand and face.
        ankles[20:30, 0] += [.1, .2]
        path, yaw = path_of(lean, twist, ankles, facing, stands)
        np.testing.assert_allclose((*path[-1], yaw[-1]), 0, atol=1e-6)
        self.assertLess(np.degrees(np.abs(np.diff(yaw))).max(), 2)

    def test_she_ends_where_the_foot_she_stands_on_is_and_faces(self):
        # Fails when a foot in the air behind her turns her end heading and place.
        share = np.linspace(0, 1, 2*FPS); way = np.outer(share, [.2, 0, .3]); ankles, facing, _ = self.feet(way, np.radians(40)*share)
        ankles[-1, 1] -= [0, .3]; facing[-1, 1] += 2
        path, yaw = path_of(way, np.radians(30)*share, ankles, facing, np.array([True, False]))
        np.testing.assert_allclose((*path[-1], np.degrees(yaw[-1])), (.2, .3, 40), atol=1e-6)

    def test_a_foot_whose_toes_point_down_or_back_faces_as_it_did(self):
        # Fails when a kneel, the backs of both feet on the floor, reads as a turn to the back.
        soles, stand = np.array([[0, 1], [2, 3]]), np.array([[.08, .015]]*2)
        pitch = np.radians([[0, 0], [170, 170], [120, 0]]); c, s, one = np.cos(pitch), np.sin(pitch), np.ones((3, 2))
        turn = np.stack([one, 0*c, 0*c, 0*c, c, -s, 0*c, s, c], -1).reshape(3, 2, 3, 3); toe = turn@[0, -.065, .13]
        xyz = np.zeros((3, 4, 3)); xyz[:, [0, 2], 1] = [[.08, .08], [.05, .05], [.4, .08]]; xyz[:, [1, 3]] = xyz[:, [0, 2]]+toe
        xyz, turn = np.insert(xyz, 4, [0, .8, 0], 1), np.insert(turn.repeat(2, 1), 4, np.eye(3), 1)  # her hips
        for frames, stands in ((2, [True, True]), (3, [False, True])):
            _, facing, on = footing(xyz[:frames], turn[:frames], 4, soles, stand)
            np.testing.assert_allclose(facing, 0, atol=1e-9); self.assertEqual(on.tolist(), stands)

    @staticmethod
    def feet(root, theta):
        """footing's of feet flat under root (F, 3) that face theta (F,), positive to her left, -x."""
        side = .1*np.stack([np.cos(theta), np.sin(theta)], -1)
        return root[:, None, [0, 2]]+np.stack([-side, side], 1), np.repeat(theta[:, None], 2, 1), np.array([True, True])


class ClipTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup); package = mocap_package(Path(tmp.name)/'pkg'); seed_secondary(package, Path(tmp.name)/'cache')
        self.live = LiveRetarget(package, Path(tmp.name)/'cache'); sk = soma_skeleton(self.live.rig); self.live.skeleton(sk)
        self.neutral = np.array(sk['neutral_joints']); self.neutral -= [0, self.neutral[sk['foot_indices'], 1].min(), 0]

    def tracks(self, rot, way):
        """The tracks of her pose turned by rot (F, 30, 3, 3), her hips going way (F, 3) from where she stands."""
        xyz = np.zeros(rot.shape[:3]); xyz[:, 0] = self.neutral[0]+way
        for j in range(1, len(SOMA)): xyz[:, j] = xyz[:, PARENTS[j]]+rot[:, PARENTS[j]]@(self.neutral[j]-self.neutral[PARENTS[j]])
        out = io.BytesIO(); np.savez(out, fps=FPS, posed_joints=xyz[None], global_rot_mats=rot[None], smooth_root_pos=xyz[None, :, 0])
        return self.live.clip(out.getvalue(), 'x', model=None)[2]

    def test_a_body_that_drifts_over_feet_that_stand_goes_nowhere(self):
        frames = 2*FPS; still = np.broadcast_to(np.eye(3), (frames, 30, 3, 3)); share = np.linspace(0, 1, frames)[:, None]
        self.assertIsNone(self.tracks(still, share*[0, 0, .1]))

    def test_feet_thrown_forward_in_a_jump_at_the_end_are_no_way_gone(self):
        frames, up = 2*FPS, 12; rot = np.broadcast_to(np.eye(3), (frames, 30, 3, 3)).copy(); share = np.clip((np.arange(frames)-frames+up)/(up-1), 0, 1)[:, None]
        rot[:, [SOMA.index(side+part) for side in ('Left', 'Right') for part in ('Leg', 'Shin', 'Foot', 'ToeBase')]] = rotvec_matrix(share*[-.6, 0, 0])[:, None]
        tracks = self.tracks(rot, share*[0, .5, 0])
        self.assertLess(np.abs(tracks['path']).max(), .02)

    def test_a_foot_is_held_only_while_it_does_not_turn(self):
        frames = 5*FPS; turn = np.radians(90)*np.clip((np.arange(frames)/FPS-1)/2, 0, 1)  # one second still, two in which she turns, two still
        tracks = self.tracks(np.broadcast_to(rotvec_matrix(turn[:, None]*[0, 1, 0])[:, None], (frames, 30, 3, 3)), np.zeros((frames, 3)))
        for side in 'LR':
            (first, before), (after, last) = tracks['contacts'][side]
            self.assertEqual((first, last), (0, (frames-1)/FPS)); self.assertAlmostEqual(before, 1, delta=.3); self.assertAlmostEqual(after, 3, delta=.3)


class SpreadTwistsTest(unittest.TestCase):
    def test_roll_crossing_180_degrees_turns_twist_nodes_smoothly(self):
        # Nodes: 0 upper arm, 1 its twist node, 2 the twist node's child, 3 the forearm whose roll the twists share.
        x = np.array([1.0, 0, 0]); rig = SimpleNamespace(q0=np.tile([0.0, 0, 0, 1], (4, 1)))
        twist = [(x, 3, [(1, x), (2, x)], (.25, .75))]
        roll = np.radians(np.linspace(170, 190, 21)); Q = np.tile([0.0, 0, 0, 1], (len(roll), 4, 1))
        Q[:, 3] = rotation.from_rotvec(roll[:, None]*x)
        alone, rolls = Q.copy(), None
        spread_twists(rig, twist, Q)
        self.assertLess(steps_deg(Q[:, 1]).max(), 5)
        self.assertLess(steps_deg(Q[:, 2]).max(), 5)
        # Of the 20 degrees the forearm rolls, the first node takes a quarter and, with its child, three quarters.
        first, both = Q[[0, -1], 1], rotation.compose(Q[[0, -1], 1], Q[[0, -1], 2])
        self.assertAlmostEqual(steps_deg(first)[0], 5, places=3)
        self.assertAlmostEqual(steps_deg(both)[0], 15, places=3)
        # Frame by frame, as live, the same.
        for f in range(len(roll)):
            rolls = spread_twists(rig, twist, alone[f:f+1], rolls)
        np.testing.assert_allclose(alone, Q, atol=1e-9)


if __name__ == '__main__':
    unittest.main()
