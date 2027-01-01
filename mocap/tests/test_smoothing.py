"""Steadying a pose: made-up angles and joints, no models."""
from pathlib import Path
import sys
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import smoothing  # noqa: E402
from mocap.backend_instant import InstantHmrBackend  # noqa: E402
from mocap.tests.mock_service import _pose  # noqa: E402

DT = 1 / 30
SHOULDER, ELBOW, WRIST, ARM = 5, 7, 62, [7, *range(42, 63)]  # the left ones


def degrees(a, b):
    return np.degrees(np.arccos(np.clip(a @ b, -1, 1)))


def body(turn, arm):
    """The 70 joints of a standing body turned by these Euler angles, its left arm raised sideways by `arm` radians."""
    joints = _pose(0).astype(float)
    joints[ARM] = (joints[ARM] - joints[SHOULDER]) @ smoothing._matrix(np.array([0, 0, arm])).T + joints[SHOULDER]
    return joints @ smoothing._from_euler(turn).T


def parameters(turn, arm):
    params = np.zeros(204, np.float32)
    params[smoothing.ROOT], params[6] = turn, arm
    return params


def live(poses, joints, rate=30, flat=None, camera=None, times=None):
    """The answers of a live follow to these going in, a picture each: the parameters and the joints they give, and where those are in the picture."""
    times = (np.arange(len(poses)) + 1) / rate if times is None else times
    backend, them = InstantHmrBackend(weights_dir=ROOT / 'none'), iter(joints)
    backend._joints = lambda params, shape: next(them)
    stream, answers = backend.new_stream(), []
    for k, params in enumerate(poses):
        answers += backend.pose(stream, dict(
            t=times[k], dt=times[k] - times[k - 1] if k else 1 / rate, box=np.array([0, 0, 1, 1]), new=k == 0, still=False, camera=camera, aspect=1.0, face=None,
            flat=np.zeros((70, 2)) if flat is None else flat[k], seen=np.ones(70, bool), pose=(params, np.zeros(45, np.float32))))
    return answers + backend.pose(stream, None)


def follow(turns, arms, rate=30, times=None):
    """The joints that a live follow answers for a body with these going in, a picture each."""
    poses = [parameters(*pose) for pose in zip(turns, arms)]
    return np.array([a['joints3d'] for a in live(poses, [body(p[smoothing.ROOT].astype(float), float(p[6])) for p in poses], rate, times=times)])


def facing(joints):
    """Where the front of the body points, by its hips and shoulders."""
    across = joints[..., 5, :] - joints[..., 6, :] + joints[..., 9, :] - joints[..., 10, :]
    front = np.cross(across, [0, 1, 0])
    return front / np.linalg.norm(front, axis=-1, keepdims=True)


def turned(joints):
    """The degrees the body turned from each picture to the next."""
    front = facing(joints)
    return np.array([degrees(a, b) for a, b in zip(front, front[1:])])


STANDS, HANGS = [[0, 0, 0]], [0.0]
REACH = np.linalg.norm(body([0, 0, 0], 0)[WRIST] - body([0, 0, 0], 0)[SHOULDER])


class SmoothingTests(unittest.TestCase):
    def test_an_arm_that_leaves_for_one_picture_was_never_there(self):
        """The picture before it is told while it may still have gone for good."""
        way = np.linalg.norm(body([0, 0, 0], 2.0)[WRIST] - body([0, 0, 0], 0)[WRIST])
        for rate in (24, 30, 60):
            out = follow(STANDS * 30, HANGS * 15 + [2.0] + HANGS * 14, rate)
            off = np.linalg.norm(out[:, WRIST] - out[0, WRIST], axis=-1)
            self.assertLess(off[14], .4 * way, rate)
            self.assertLess(off[15:].max(), .01, rate)

    def test_a_quick_move_keeps_most_of_its_way(self):
        """An arm thrown up and down again four times a second."""
        for rate in (24, 30, 60):
            swing = .4 * np.sin(8 * np.pi * np.arange(2 * rate) / rate)
            real = np.array([body([0, 0, 0], a) for a in swing])
            out = follow(STANDS * len(swing), swing, rate)
            went, goes = (np.ptp(j[rate // 2:-rate // 4, WRIST, 0]) for j in (out, real))
            self.assertGreater(went, .6 * goes, rate)

    def test_an_even_turn_stays_even_where_its_euler_angles_jump(self):
        leaning = smoothing._from_euler(np.array([.1, 0, 0]))
        turns = []
        for m in (smoothing._matrix(np.array([0, a, 0])) @ leaning for a in np.arange(0, 6 * np.pi, .4)):  # nearly two rounds a second
            turns.append([np.arctan2(m[2, 1], m[2, 2]), np.arcsin(-m[2, 0]), np.arctan2(m[1, 0], m[0, 0])])
        self.assertGreater(np.abs(np.diff(turns, axis=0)).max(), 1)  # they do jump
        real, out = (facing(j)[5:-5] for j in (np.array([body(turn, 0) for turn in turns]), follow(turns, HANGS * len(turns))))
        self.assertLess(max(map(degrees, real, out)), 15)

    def test_front_taken_for_back_for_a_moment_does_not_turn_the_body(self):
        for pictures in (1, 3):
            out = follow(STANDS * 10 + [[0, 3, 0]] * pictures + STANDS * 10, HANGS * (20 + pictures))
            self.assertLess(turned(out).max(), 1, pictures)

    def test_a_body_is_not_turned_by_half_a_mistake_on_the_way_back_whatever_pictures_are_left_out(self):
        """The service takes a video of 24 a second at a display's 60 and skips the pictures it has no time for."""
        shown = np.ceil(np.arange(48) / 24 * 60) / 60
        for mistake, most in (([3, 2.9, 1.0], 1), ([3, 1.4, 3, 1.0], 1), ([-1.75, -.54], 25), ([1.0], 25)):
            turns = np.zeros((48, 3))
            turns[20:20 + len(mistake), 1] = mistake
            for left_out in ([], [19], [21], [23], [18, 19], [19, 24], range(1, 48, 4)):
                kept = np.setdiff1d(np.arange(48), left_out)
                out = follow(turns[kept], HANGS * len(kept), times=shown[kept])
                off = max(degrees(facing(out[0]), front) for front in facing(out))
                self.assertLess(off, most, (mistake, left_out))

    def test_a_spin_goes_on_after_pictures_that_show_it_wrongly(self):
        """The body is found where its turn has led it meanwhile, not doubted a second time."""
        for rate in (24, 30, 60):
            turns = np.zeros((2 * rate, 3))
            turns[:, 1] = 6 * np.clip(np.arange(2 * rate) / rate - .4, 0, 1)
            real, wrong = facing(np.array([body(turn, 0) for turn in turns])), round(.8 * rate)
            turns[wrong:wrong + 3, 1] += 3
            out = facing(follow(turns, HANGS * len(turns), rate))
            self.assertLess(max(map(degrees, real[wrong + 3:], out[wrong + 3:])), 10, rate)

    def test_a_turn_no_two_pictures_agree_on_leaves_the_pose_as_it_was(self):
        for doubted in (16, 22, 900):
            turns = STANDS * 10 + [[0, a, 0] for a in [3, -1.5] * (doubted // 2)] + STANDS * 20
            out = follow(turns, HANGS * len(turns))
            self.assertLess(turned(out).max(), 1, doubted)
            steady = smoothing.steady_whole([(parameters(turn, 0), body(turn, 0)) for turn in turns], DT)
            self.assertLess(turned(np.array(steady)).max(), 1, doubted)

    def test_a_long_doubt_keeps_no_more_pictures_than_a_short_one(self):
        smoother, kept = smoothing.PoseSmoother(), []
        for k in range(900):
            turn = [0, 0 if k < 10 else (3, -1.5)[k % 2], 0]
            smoother.add(k * DT, parameters(turn, 0), body(turn, 0))
            smoother.tell()
            kept.append(len(smoother._pictures))
        self.assertEqual(kept[-1], kept[60])

    def test_a_raised_leg_taken_for_the_other_one_stays_up(self):
        """For a third of a second at the most, as in a dark picture: she crouched, for both feet came to the middle."""
        stands = body([0, 0, 0], 0) - body([0, 0, 0], 0)[[9, 10]].mean(axis=0)
        left, right = [11, 13, 15, 16, 17], [12, 14, 18, 19, 20]
        stands[left] = stands[9] + (stands[left] - stands[9]) @ smoothing._matrix(np.array([0, 0, 2.2])).T
        other = stands.copy()
        other[left], other[right] = stands[right], stands[left]
        for rate in (24, 30, 60):
            pictures = [stands] * rate + [other] * (rate // 4) + [stands] * rate
            smoother, out = smoothing.PoseSmoother(), []
            for k, joints in enumerate(pictures):
                smoother.add(k / rate, parameters([0, 0, 0], 0), joints)
                out.append(smoother.tell())
            self.assertLess(np.abs(np.array(out) - stands).max(), .02, rate)

    def test_legs_taken_for_each_other_at_first_do_not_stay_crossed(self):
        """They are held where they were for no longer than they had been there."""
        stands = body([0, 0, 0], 0) - body([0, 0, 0], 0)[[9, 10]].mean(axis=0)
        left, right = [11, 13, 15, 16, 17], [12, 14, 18, 19, 20]
        stands[left] += [.2, 0, 0]
        stands[right] -= [.2, 0, 0]
        crossed = stands.copy()
        crossed[left], crossed[right] = stands[right], stands[left]
        for rate in (24, 30, 60):
            for wrong in (1, 3):
                smoother, out = smoothing.PoseSmoother(), []
                for k in range(rate):
                    smoother.add(k / rate, parameters([0, 0, 0], 0), crossed if k < wrong else stands)
                    if k:
                        out.append(smoother.tell())
                self.assertLess(np.abs(np.array(out[2 * wrong:]) - stands).max(), .1, (rate, wrong))

    def test_a_leg_up_does_not_come_down_for_one_misread_picture(self):
        """The leg is told beside the other one, and the body turned away in the next two pictures, which then say nothing about it."""
        stands = body([0, 0, 0], 0) - body([0, 0, 0], 0)[[9, 10]].mean(axis=0)
        up, left = stands.copy(), [11, 13, 15, 16, 17]
        up[left] = stands[9] + (stands[left] - stands[9]) @ smoothing._matrix(np.array([0, 0, 2.2])).T
        for rate in (24, 30):
            smoother, out = smoothing.PoseSmoother(), []
            for k in range(rate):
                smoother.add(k / rate, parameters([0, 0, 2.5 if k in (13, 14) else 0], 0), stands if k == 12 else up)
                out.append(smoother.tell())
            self.assertLess(np.abs(out[12] - up)[13].max(), .1, rate)

    def test_a_leg_thrown_up_is_not_held_down(self):
        """As in a cartwheel: it leaps further than legs do, but not to where the other one was."""
        stands = body([0, 0, 0], 0) - body([0, 0, 0], 0)[[9, 10]].mean(axis=0)
        left = [11, 13, 15, 16, 17]
        up = stands.copy()
        up[left] = stands[9] + (stands[left] - stands[9]) @ smoothing._matrix(np.array([0, 0, 2.2])).T
        for rate in (24, 30, 60):
            smoother, out = smoothing.PoseSmoother(), []
            for k in range(2 * rate):
                smoother.add(k / rate, parameters([0, 0, 0], 0), stands if k < rate else up)
                out.append(smoother.tell())
            self.assertLess(np.abs(out[rate + rate // 8] - up).max(), .05, rate)

    def test_an_arm_seen_elsewhere_for_good_goes_there_and_does_not_leap(self):
        for rate in (24, 30, 60):
            out = follow(STANDS * 2 * rate, HANGS * rate + [2.6] * rate, rate)
            way = out[:, ELBOW] - out[:, SHOULDER]
            way /= np.linalg.norm(way, axis=-1, keepdims=True)
            steps = np.radians([degrees(a, b) for a, b in zip(way, way[1:])])
            self.assertLess(steps.max(), 1.01 * smoothing.FASTEST / rate, rate)
            there = body([0, 0, 0], 2.6)[ELBOW] - body([0, 0, 0], 2.6)[SHOULDER]
            self.assertLess(degrees(way[-1], there / np.linalg.norm(there)), 4, rate)

    def test_a_sudden_turn_that_is_true_does_not_cross_the_legs(self):
        """Each foot of a wide stance rightly changes sides with it, as far as if it were taken for the other one."""
        wide = body([0, 0, 0], 0)
        wide[[11, 13, 15, 16, 17]] += [.3, 0, 0]
        wide[[12, 14, 18, 19, 20]] -= [.3, 0, 0]
        for rate in (24, 30, 60):
            smoother, apart = smoothing.PoseSmoother(), []
            for k in range(rate):
                turn = np.array([0, 3.05 * (k >= rate // 3), 0])
                smoother.add(k / rate, parameters(turn, 0), wide @ smoothing._from_euler(turn).T)
                out = smoother.tell()
                across = out[9] - out[10]
                apart.append((out[13] - out[14]) @ across / np.linalg.norm(across))
            np.testing.assert_allclose(apart, .78, atol=.01, err_msg=str(rate))

    def test_front_taken_for_back_for_a_moment_throws_no_arm_about(self):
        swing = .8 * np.sin(4 * np.pi * np.arange(40) / 30)
        for at in range(10, 25):
            out = follow(STANDS * at + [[0, 3, 0]] * 3 + STANDS * (37 - at), swing)
            self.assertLess(np.linalg.norm(out[:, WRIST] - out[:, SHOULDER], axis=1).max(), 1.05 * REACH, at)

    def test_front_taken_for_back_for_good_turns_the_body_and_its_arms_there_without_a_jump(self):
        out = follow(STANDS * 10 + [[0, 3, 0]] * 20, HANGS * 10 + [1.0] * 20)
        steps = turned(out)
        self.assertLess(steps.max(), 1.2 * np.degrees(smoothing.TURNING * DT))
        self.assertEqual(steps[:12].max(), 0)  # not before it is believed
        there = body([0, 3, 0], 1.0)
        there -= there[[9, 10]].mean(axis=0)
        self.assertLess(np.abs(out[-5:] - there).max(), .02)
        self.assertLess(np.linalg.norm(np.diff(out[:, WRIST], axis=0), axis=1).max(), .35)  # of the 1.2 m there

    def test_the_foot_that_carries_changes_with_the_step(self):
        """A camera goes along with a walk of two steps a second, 1.2 m/s."""
        for rate in (24, 30, 60):
            phase = np.arange(4 * rate) / rate * 2 % 2  # the left foot stands in the first half and swings in the second
            joints = np.array([body([0, 0, 0], 0) for _ in phase])
            for foot, p in (([13, 15, 16, 17], phase), ([14, 18, 19, 20], (phase + 1) % 2)):
                joints[:, foot, 0] += np.where(p < 1, .3 - .6 * p, .6 * p - .9)[:, None]
                joints[:, foot, 1] += .03 * np.sin(np.pi * np.maximum(p - 1, 0))[:, None]
            answers = live([parameters([0, 0, 0], 0)] * len(phase), joints, rate, joints[:, :, :2] * [.4, -.4] + [.8, .5], np.array([[1, 0, -.4 * 1.2 / rate], [0, 1, 0]]))
            carries = np.array([a['foot_contacts'] for a in answers])[:, [0, 2]] > .5
            late = (carries[rate:, 0] != (phase < 1)[rate:]).sum() / 6 / rate  # seconds a step, of the last six
            self.assertLess(late, .045, rate)

    def test_a_leg_outside_the_picture_keeps_still_and_one_inside_moves(self):
        limbs, seen = smoothing.LimbSmoother(), np.ones(70, bool)
        seen[[11, 13]] = False  # the left knee and ankle
        noise = np.random.default_rng(0).normal(0, .1, (60, 70, 3))
        out = np.array([limbs(joints, seen, DT) - joints[[9]] for joints in noise])
        moved = np.linalg.norm(np.diff(out, axis=0), axis=-1).mean(axis=0)
        self.assertLess(moved[13], .05)
        self.assertGreater(moved[14], .15)

    def test_an_arm_or_hand_outside_the_picture_keeps_still_and_what_shows_of_it_moves(self):
        noise = np.random.default_rng(0).normal(0, .1, (60, 70, 3))
        moved = {}
        for unseen in ((7, 62), (62,)):
            limbs, seen = smoothing.LimbSmoother(), np.ones(70, bool)
            seen[list(unseen)] = False
            out = np.array([limbs(joints, seen, DT) for joints in noise])
            for name, joint, parent in (('elbow', 7, 5), ('wrist', 62, 7), ('finger', 49, 7), ('other wrist', 41, 8)):
                moved[unseen, name] = np.linalg.norm(np.diff(out[:, joint] - out[:, parent], axis=0), axis=-1).mean()
        self.assertLess(max(moved[(7, 62), part] for part in ('elbow', 'wrist', 'finger')), .02)
        self.assertLess(max(moved[(62,), part] for part in ('wrist', 'finger')), .02)
        self.assertGreater(min(moved[(62,), 'elbow'], moved[(62,), 'other wrist']), .15)
        # Nor does it go on to the guess of a still picture.
        still = limbs(noise[0], seen, DT, still=True)
        np.testing.assert_allclose(still[62] - still[7], out[-1, 62] - out[-1, 7])

    def test_a_leg_back_in_the_picture_is_let_go_as_soon_at_any_frame_rate(self):
        places = []
        for rate in (30, 60):
            limbs, seen, joints = smoothing.LimbSmoother(), np.ones(70, bool), np.zeros((70, 3))
            seen[[11, 13]] = False
            for _ in range(rate):
                limbs(joints, seen, 1 / rate)
            joints[13] = [0, 1, 0]
            seen[:] = True
            places.append([limbs(joints, seen, 1 / rate)[13, 1] for _ in range(rate // 2)][rate // 5 - 1])
        self.assertGreater(min(places), .1)
        self.assertLess(max(places), .9)
        self.assertAlmostEqual(*places, delta=.08)

    def test_a_hidden_forearm_that_comes_back_turned_round_keeps_its_length(self):
        limbs, seen, joints, out = smoothing.LimbSmoother(), np.ones(70, bool), np.zeros((70, 3)), []
        for k in range(45):
            seen[62] = k >= 15
            joints[range(42, 63)] = [0.01, -0.25 if k < 10 else 0.25, 0]
            out.append(limbs(joints, seen, DT)[62])
        lengths = np.linalg.norm(out, axis=1)
        self.assertGreater(lengths.min(), 0.24)
        ways = np.array(out) / lengths[:, None]
        self.assertLess(max(map(degrees, ways[1:], ways)), 40)
        self.assertLess(degrees(ways[-1], np.array([0.04, 1, 0])), 2)

    def test_a_finished_clip_has_no_lag_and_neither_a_lone_arm_nor_a_short_turn_of_its_body(self):
        arm = np.linspace(0, 1.0, 60)
        turns, seen = [np.zeros(3)] * 60, arm.copy()
        turns[20:27], seen[40] = [np.array([0, 3, 0])] * 7, -1
        steady = smoothing.steady_whole([(parameters(*pose), body(*pose)) for pose in zip(turns, seen)], DT)
        real = np.array([body([0, 0, 0], a) for a in arm])
        real -= real[:, [9, 10]].mean(axis=1, keepdims=True)
        self.assertLess(np.abs(np.array(steady) - real)[5:-5].max(), .03)


if __name__ == '__main__':
    unittest.main()
