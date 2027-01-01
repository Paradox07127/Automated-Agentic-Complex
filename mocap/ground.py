"""Stands the pose of one person on a level floor, whatever the camera does: its tilt taken out, the feet that carry them, and
legs for a body whose legs the picture lacks. Nothing here depends on where the person is in the picture."""
from collections import deque

import numpy as np

HIPS, KNEES, SHOULDERS, NECK = [9, 10], [11, 12], [5, 6], 69
LEFT, RIGHT = (13, [15, 16, 17]), (14, [18, 19, 20])  # each ankle, then its big toe, small toe and heel
HANDS = [41, 62]
BODY = [5, 6, 9, 10, 11, 12, 13, 14, 69]
LEGS = slice(9, 21)
# The body model's hips, knees, ankles, toes and heels as it stands at rest, from between its hips, in metres, x to its left.
STAND = np.array([[.082, 0, 0], [-.082, 0, 0], [.132, -.416, -.024], [-.132, -.416, -.024], [.181, -.830, -.066], [-.181, -.829, -.066],
                  [.178, -.888, .118], [.241, -.894, .074], [.185, -.879, -.099], [-.179, -.888, .119], [-.242, -.894, .074], [-.185, -.879, -.098]])
UP_SECONDS = 2.0  # over which the body's balance shows where up is
UPRIGHT, STRAIGHT = 0.6, 0.9  # least cosine of a tilt taken for the camera's, and least stretch of a leg that somebody stands on
UNSEEN_AFTER, SEEN_AFTER, LEGS_FADE = 0.15, 0.3, 0.35  # seconds
FEET = [4, 6, 7, 8], [5, 9, 10, 11]  # of STAND: each ankle with its sole
ASTRAY = 0.13  # metres from its place under the body at which a foot of made-up legs steps back there: a turn of 40 degrees
STRIDE, LIFT = 0.25, 0.03  # seconds that such a step takes, and metres that it lifts the foot
HURRY = 1.0  # radians that a foot is behind the body, past which the step takes as many times less
UPWARD = 0.2  # share of it at both ends in which the foot goes only up or down: the average over a clip's frames would drag one that still stands
APART_SECONDS = 0.03  # over which, at least, the speed between the feet is taken
STEP_SECONDS = 0.08  # over which a foot's speed in the picture is averaged
FLOOR_SECONDS = 0.2  # over which the floor's own speed over the background is
DOWN, OFF = (0.04, 0.5), (0.08, 0.7)  # metres over the lowest point and m/s, over the floor or between the feet: a foot comes down within the first pair, lifts past the second
RAISED = 0.15  # least sine of the slope, to the trunk, from a foot that stands to one held up
JUMP, TOP_SECONDS = 0.10, 0.12  # metres that both feet rise in a jump, and more than the time it hangs at its top
HANGS = 0.35  # m/s up or down under which feet hang there, or stand


def _turn_up(up):
    """The smallest rotation that takes the unit vector `up` to +Y."""
    x, y, z = up
    k = 1 / (1 + y)
    return np.array([[1 - x * x * k, -x, -x * z * k], [x, y, z], [-x * z * k, -z, 1 - z * z * k]])


def _turned(rows, yaw):
    """`rows` of STAND for a body that faces `yaw` radians from +Z, to -X."""
    c, s = np.cos(yaw), np.sin(yaw)
    return rows @ np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


class Steps:
    """How each foot moves over the background, in m/s to the right and down the picture."""

    def __init__(self):
        self._before = self._speed = None

    def __call__(self, flat, joints, camera, dt):
        """[left, right], or None while the background or the body does not tell. `flat` is where the joints are in the picture and `camera` the
        Backdrop's matrix since the frame before, both in heights of the whole picture; `joints` are theirs in metres."""
        feet = np.array([flat[[ankle, *sole]].mean(0) for ankle, sole in (LEFT, RIGHT)])
        shown, real = flat[BODY].std(axis=0).sum(), joints[BODY, :2].std(axis=0).sum()
        whole = min(shown, real) > 1e-3
        before, self._before = self._before, feet if whole else None
        if before is None or camera is None or not whole:
            self._speed = None
            return None
        speed = (feet - before @ camera[:, :2].T - camera[:, 2]) * real / (shown * dt)
        self._speed = speed if self._speed is None else self._speed + min(1, dt / STEP_SECONDS) * (speed - self._speed)
        return self._speed


class Ground:
    def __init__(self, up=None):
        self.up, self._known = np.array([0.0, 1.0, 0.0]) if up is None else up, 0.0 if up is None else UP_SECONDS
        self.legs = None  # how much of the picture's own legs is used, 0 to 1
        self._doubt = 0.0
        # Of the feet of made-up legs: the yaw each came down with, how far off it then was in x and z, which one steps and how much of its step is done.
        self._yaw, self._off, self._stepping, self._done = None, np.zeros((2, 3)), None, 0.0
        self._down = [True, True]
        self._floor = np.zeros(2)  # how fast the floor goes past the background, in m/s to the right and down the picture
        # Of each foot: the metres it rose since it last stood, the seconds since it last rose or fell, and whether a jump has it in the air.
        self._high, self._rest, self._air = np.zeros(2), np.zeros(2), np.zeros(2, bool)
        self._apart = deque()  # (seconds ago, from the right foot to the left one), the oldest first

    def __call__(self, joints, seen, dt, steps=None, moves=None):
        """(the 70 joints from between the hips with +Y up, whether the left and the right foot carry them) of `joints`, RH Y-up
        metres in the camera's axes; `seen` says which of them are in the picture and
        `steps` is that of Steps. `moves` are those of Steps that no call had yet, each with the seconds it is over: `steps` over `dt` unless given."""
        joints = joints - joints[HIPS].mean(0)
        there = bool(seen[13] or seen[14])
        if self.legs is None:
            self.legs, self._there = float(there), there
        self._doubt = 0.0 if there == self._there else self._doubt + dt
        if self._doubt > (SEEN_AFTER if there else UNSEEN_AFTER):
            self._there, self._doubt = there, 0.0
        self.legs = float(np.clip(self.legs + (dt if self._there else -dt) / LEGS_FADE, 0, 1))

        if self._there:
            self._balance(joints, dt)
        joints = joints @ _turn_up(self.up).T
        across, trunk = (v / max(np.linalg.norm(v), 1e-6) for v in
                         (joints[SHOULDERS[0]] - joints[SHOULDERS[1]] + joints[HIPS[0]] - joints[HIPS[1]], joints[NECK]))
        across = across - across[1] * trunk  # on the side the shoulders are one above the other, and the trunk tells
        yaw = np.arctan2(across[2], across[0])
        if self._yaw is None or self.legs == 1:
            self._yaw, self._stepping = np.full(2, yaw), None
        if self.legs == 1:
            self._off = (joints[[13, 14]] - _turned(STAND[[4, 5]], yaw)) * [1, 0, 1]
        else:
            share = self.legs * self.legs * (3 - 2 * self.legs)
            joints[LEGS] = share * joints[LEGS] + (1 - share) * self._made_up(yaw, dt)
        return joints, self._carrying(joints, dt, steps, [(steps, dt)] if moves is None else moves)

    def _made_up(self, yaw, dt):
        """Legs that stand. Each foot stays where it came down, and one after the other they step back under a body that turned."""
        legs = _turned(STAND, yaw)
        place = legs[[4, 5]]
        feet = [_turned(STAND[foot], way) + off for foot, way, off in zip(FEET, self._yaw, self._off)]
        astray = [np.linalg.norm(foot[0] - at) for foot, at in zip(feet, place)]
        if self._stepping is None and max(astray) > ASTRAY:
            self._stepping, self._done = int(np.argmax(astray)), 0.0
        k = self._stepping
        if k is not None:
            behind = (yaw - self._yaw + np.pi) % (2 * np.pi) - np.pi
            hurry = max(1.0, np.abs(behind).max() / HURRY)
            before, self._done = self._done, min(1.0, self._done + hurry * dt / STRIDE)
            left, still = (np.clip((1 - UPWARD - done) / (1 - 2 * UPWARD), 0, 1) for done in (before, self._done))  # of the way
            share = 1 - still / left if left else 1.0
            self._yaw[k] += share * behind[k]
            self._off[k] *= 1 - share
            feet[k] = _turned(STAND[FEET[k]], self._yaw[k]) + self._off[k] + [0, LIFT * np.sin(np.pi * self._done), 0]
            if self._done == 1:
                self._stepping = None
        for k in (0, 1):
            legs[2 + k] += (feet[k][0] - place[k]) / 2  # the knee
            legs[FEET[k]] = feet[k]
        return legs

    def _balance(self, joints, dt):
        """Whoever stands has their weight over the feet that carry them, on average: that line is up."""
        feet = np.array([joints[[ankle, *sole]].mean(0) for ankle, sole in (LEFT, RIGHT)])
        over = feet - feet[::-1]
        # Held up as the trunk shows it too: with a camera that tilts, one foot is over the other but not along the trunk.
        held = (over @ self.up > OFF[0]) & (over @ joints[NECK] > RAISED * np.linalg.norm(over[0]) * np.linalg.norm(joints[NECK]))
        feet = feet[~held & ~self._air]
        if not len(feet):
            return
        for hip, knee, ankle in ((9, 11, 13), (10, 12, 14)):
            length = np.linalg.norm(joints[knee] - joints[hip]) + np.linalg.norm(joints[ankle] - joints[knee])
            if np.linalg.norm(joints[ankle] - joints[hip]) < STRAIGHT * length:
                return
        weight = 0.45 * joints[NECK] + 0.10 * joints[KNEES].mean(0)  # the hips are at 0
        line = weight - feet.mean(0)
        length = np.linalg.norm(line)
        if not line[1] > UPRIGHT * length:
            return
        line /= length
        self._known = min(self._known + dt, UP_SECONDS)
        self.up = self.up + dt / self._known * (line - self.up)
        self.up /= np.linalg.norm(self.up)

    def _carrying(self, joints, dt, steps, moves):
        soles = [joints[sole] for _, sole in (LEFT, RIGHT)]
        height = np.array([sole[:, 1].min() for sole in soles])
        apart = soles[0].mean(0) - soles[1].mean(0)
        self._apart = deque((ago + dt, was) for ago, was in self._apart)
        while len(self._apart) > 1 and self._apart[1][0] >= APART_SECONDS:
            self._apart.popleft()
        speed = np.linalg.norm(apart - self._apart[0][1]) / max(self._apart[0][0], APART_SECONDS) if self._apart else 0.0
        self._apart.append((0.0, apart))
        over = height - min(height.min(), joints[HANDS, 1].min() + 0.05, joints[HIPS + KNEES, 1].min() - 0.05)
        steps = steps if self._there else None
        for move, seconds in moves:
            self._jump(move if self._there else None, seconds)
        if steps is not None:
            # Nearer than the background, the floor goes past it when the camera goes along with a walk: the one foot that stands shows how fast.
            # So do both while they go alike and do not rise.
            low = over < DOWN[0]
            alike = np.linalg.norm(steps[0] - steps[1]) < DOWN[1] and self._high.max() < DOWN[0]
            if low.any() and (not low.all() or alike) and not self._air.any():
                off = min(steps[low] - self._floor, key=np.linalg.norm)  # of two, the one that starts to move tells less
                self._floor += min(1, dt / FLOOR_SECONDS) * off
            steps = steps - self._floor
        # A foot lifted a little looks like one further back on the floor: which of them moves tells better than which is lower.
        still = height if steps is None else np.linalg.norm(steps, axis=1)
        speeds = np.full(2, speed) if steps is None else np.minimum(speed, still)
        for k in (0, 1):
            most, fastest = OFF if self._down[k] else DOWN
            stays = speeds[k] < fastest or still[k] <= still[1 - k] if self._there else k != self._stepping
            self._down[k] = bool(not self._air[k] and over[k] < most and stays)
        return list(self._down)

    def _jump(self, steps, dt):
        """Between the feet nothing tells a jump: both rise over the background."""
        rise = np.zeros(2) if steps is None else steps @ (self.up[:2] * [1, -1])
        self._rest = np.where(np.abs(rise) < HANGS, self._rest + dt, 0)
        self._high = np.where(self._rest > TOP_SECONDS, 0, np.maximum(self._high + dt * rise, 0))
        self._air = (self._high > DOWN[0]) & (self._air | (self._high.min() > JUMP))
