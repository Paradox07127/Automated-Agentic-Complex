"""Steadies the pose of one person by the pictures before and after each."""
from collections import deque
from itertools import takewhile

import numpy as np

ROOT = slice(3, 6)  # of the MHR parameters: the turn of the whole body as Euler angles
HIPS = [9, 10]
SPREAD = 0.065  # seconds: the sigma of the Gaussian by which the pictures around one count
AROUND = 0.35  # seconds from a picture beyond which others say nothing about it
# A joint goes along a parabola through its places around a picture. The parabola pays to leave their mean: STILL while the joint is still, LEAST
# while it is quick, and at QUICK m/s all but 1/e of the way from the one to the other.
STILL, LEAST, QUICK = 10.0, 0.1, 0.33
SPIKE = 0.3, 1.0  # metres, and shares of the way between the pictures around it: a limb further off for one picture was not there
SUDDEN = 0.8, 12.0  # radians and radians a second: a turn beyond their sum is front taken for back, not a turn
AGAIN = 0.5  # radians from where the body was, or would be had it gone on turning, within which it is taken to be back
LATELY = 0.15  # seconds before such a turn that tell how fast the body turned
LONE = 0.5, 1.5  # radians, and shares of the turn between the pictures around it: a body turned further off for one picture was not
BELIEVED, BELIEVED_WHOLE = 0.12, 0.30  # seconds of pictures that agree on such a turn until it is true, live and in a video that is all there
TURNING = 12.0  # radians a second in which the body then turns there
LEAP = 0.3, 10.0  # metres and m/s: an ankle that goes further than their sum from one picture to the next may be that of the other leg
LEAPT = 0.35  # seconds after which it is there all the same; if it leapt within BELIEVED of the first picture, once it is there for longer than it was elsewhere
UNSEEN_LEG, UNSEEN_ARM = 0.3, 0.1  # cutoff in Hz of a limb outside the picture, which is a guess that changes with every picture
SEEN = 1000.0  # and of one inside, which PoseSmoother has steadied already
LET_GO = 12.0  # how fast the first grows to the second, as an exponent a second
FASTEST = 20.0  # radians a second: a limb whose place in the pictures leaps turns there no faster
# Of the left and right leg, upper arm, and forearm with its hand: the joint it hangs from, its own, those of which one in the
# picture shows it, and its cutoff while none is.
LIMBS = ((9, [11, 13, 15, 16, 17], [11, 13], UNSEEN_LEG), (10, [12, 14, 18, 19, 20], [12, 14], UNSEEN_LEG),
         (5, [7], [7, 62], UNSEEN_ARM), (6, [8], [8, 41], UNSEEN_ARM),
         (7, [62, *range(42, 62)], [62], UNSEEN_ARM), (8, [41, *range(21, 41)], [41], UNSEEN_ARM))
ENDS = ((62, slice(42, 62)), (41, slice(21, 41)), (13, slice(15, 18)), (14, slice(18, 21)))  # each wrist with its fingers, each ankle with its sole
# Whole legs and arms: the middle joint and the end one, then what hangs from the end.
WHOLE_LIMBS = [LIMBS[0][1], LIMBS[1][1], LIMBS[2][1] + LIMBS[4][1], LIMBS[3][1] + LIMBS[5][1]]
ANKLES, BOTH_LEGS = [13, 14], LIMBS[0][1] + LIMBS[1][1]


def _share(cutoff, dt):
    return 1 / (1 + 1 / (2 * np.pi * cutoff * dt))


def _matrix(vector):
    """The rotation by |vector| radians about it."""
    angle = np.linalg.norm(vector)
    if angle < 1e-9:
        return np.eye(3)
    x, y, z = vector / angle
    k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return np.eye(3) + np.sin(angle) * k + (1 - np.cos(angle)) * k @ k


def _vector(m):
    """The inverse of _matrix, up to half a turn."""
    w = np.array([m[2, 1] - m[1, 2], m[0, 2] - m[2, 0], m[1, 0] - m[0, 1]])
    sine, cosine = np.linalg.norm(w) / 2, (np.trace(m) - 1) / 2
    if sine > 1e-6:
        return w / (2 * sine) * np.arctan2(sine, cosine)
    if cosine > 0:
        return np.zeros(3)
    axis = np.sqrt(np.clip((np.diag(m) + 1) / 2, 0, None))
    i = axis.argmax()
    return np.pi * m[i] / (2 * axis[i]) + np.pi * np.eye(3)[i] / (2 * axis[i])


def _from_euler(angles):
    (cx, cy, cz), (sx, sy, sz) = np.cos(angles), np.sin(angles)
    return np.array([[cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
                     [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
                     [-sy, cy * sx, cy * cx]])


class _Picture:
    def __init__(self, t, turn, joints):
        self.t, self.turn, self.joints = t, turn, joints
        self.facing = 0  # which of the ways the body faced, counted: it changes with a doubted turn that was believed
        self.believed = True
        self.held = np.ones(70, bool)  # the joints that did not leave for this picture alone


class PoseSmoother:
    """Takes the pictures of one person in turn with add and gives the steady joints of each with tell, best once the next was added."""

    def __init__(self, believed=BELIEVED):
        self._believed = believed
        self._pictures, self._untold = [], deque()  # those that others still need, and those not told yet
        self._last = None  # the last picture whose turn was believed
        self._since = 0.0  # when the pictures doubted since then began to agree on a turn
        self._legs = None  # the last picture whose legs had not leapt
        self._began = None  # when the first picture was
        self._told = None  # (its time, the way it faced, its joints, the turn of the whole body in them)
        # The last sudden turn: the way back to before it, what else differed there, as the joints lie now, and the share of both still to go.
        self._back, self._change, self._left = np.zeros(3), 0.0, 0.0

    def add(self, t, params, joints):
        """The pose in the picture at t seconds: its MHR parameters and the 70 joints in metres."""
        new = _Picture(t, _from_euler(np.asarray(params[ROOT], float)), _apart(joints - joints[HIPS].mean(0)))
        if self._last is None:
            self._began = t
        else:
            self._find_lone(new)
            before, off = self._pictures[-1], _angle(new.turn, self._last.turn)
            most = SUDDEN[0] + SUDDEN[1] * (t - before.t)
            new.facing = self._last.facing
            new.believed = off <= most if before.believed else min(off, _angle(new.turn, self._led_to(t))) <= AGAIN
            if not new.believed:
                if before.believed or _angle(new.turn, before.turn) > most:
                    self._since = t
                # While it still turns there it may be back where it was.
                if t - self._since > self._believed or self._left and _angle(new.turn, self._told[3]) <= most:
                    new.facing += 1
                    for picture in (new, *takewhile(lambda p: p.t >= self._since, reversed(self._pictures))):
                        picture.facing, picture.believed = new.facing, True
        if new.believed:
            self._keep_legs(new)
            self._find_spike(new)
            self._last = new
        self._pictures.append(new)
        self._untold.append(new)

    def _led_to(self, t):
        """The turn at t seconds of a body that goes on as it did in the LATELY before its last believed one."""
        last = self._last
        first = next(p for p in self._pictures if p.t >= last.t - LATELY and p.believed and p.facing == last.facing)
        return _matrix((t - last.t) / max(last.t - first.t, 1e-6) * _vector(last.turn @ first.turn.T)) @ last.turn

    def _find_lone(self, after):
        """Whether the whole body was turned elsewhere in the one picture before `after`."""
        lone = self._pictures[-1]
        before = next((p for p in reversed(self._pictures) if p is not lone and p.believed), None)
        if lone.believed and before is not None and before.facing == lone.facing:
            way = _vector(after.turn @ before.turn.T)
            middle = _matrix((lone.t - before.t) / (after.t - before.t) * way) @ before.turn
            if _angle(lone.turn, middle) > LONE[0] + LONE[1] * np.linalg.norm(way):
                lone.believed, self._last, self._since = False, before, lone.t

    def _keep_legs(self, new):
        """A leg that leaps to about where the other one was is taken for that one: until it is back both stay where they were."""
        legs = self._legs
        seen = 0.0 if legs is None else legs.t - self._began
        if legs is not None and legs.facing == new.facing and new.t - legs.t < (LEAPT if seen >= BELIEVED else seen):
            now, before = new.joints[ANKLES], legs.joints[ANKLES]
            way, other = (np.linalg.norm(now - at, axis=1) for at in (before, before[::-1]))
            if (way > np.maximum(LEAP[0] + LEAP[1] * (new.t - self._pictures[-1].t), other)).any():
                new.joints[BOTH_LEGS] = legs.joints[BOTH_LEGS]
                return
        self._legs = new

    def _find_spike(self, after):
        """Whether a limb was elsewhere in the one picture before `after`."""
        lately = takewhile(lambda p: p.t > after.t - AROUND, reversed(self._pictures))
        near = [p for p in lately if p.believed and p.facing == after.facing]
        for limb in WHOLE_LIMBS:
            before = next((p for p in near[1:] if p.held[limb[0]]), None)
            if before is None:
                continue
            a, b, c = (p.joints[limb[:2]] for p in (before, near[0], after))
            middle = a + (near[0].t - before.t) / (after.t - before.t) * (c - a)
            if (np.linalg.norm(b - middle, axis=1) > SPIKE[0] + SPIKE[1] * np.linalg.norm(c - a, axis=1)).any():
                near[0].held[limb] = False

    def tell(self):
        """The steady joints of the oldest picture added and not yet told, from between the hips."""
        picture = self._untold.popleft()
        t, facing = picture.t, picture.facing
        reached = list(takewhile(lambda p: p.t <= t, self._pictures))
        last = next(p for p in reversed(reached) if p.believed)
        self._pictures[:len(reached)] = [p for p in reached if p.t >= t - AROUND or p.believed and p.t >= last.t - AROUND]
        around = takewhile(lambda p: p.t <= t + AROUND, self._pictures)
        near = [p for p in around if p.believed and p.facing == facing]
        now = min(t, near[-1].t)  # while a turn is doubted the pose stays: past its places a parabola runs away
        joints = _together(_place(np.array([p.t - now for p in near]), np.array([p.joints for p in near]), np.array([p.held for p in near])))
        if self._told is not None:
            at, faced, before, turned = self._told
            if faced != facing:
                self._back, self._left = _vector(turned @ last.turn.T), 1.0
                self._change = before @ _matrix(self._back) - joints
            self._left = max(0.0, self._left - TURNING * (t - at) / max(np.linalg.norm(self._back), 1e-6))
        back = _matrix(self._left * self._back)
        joints = (joints + self._left * self._change) @ back.T
        self._told = t, facing, joints, back @ last.turn
        return joints


def _angle(a, b):
    """The radians between two rotations."""
    return np.arccos(np.clip((np.vdot(a, b) - 1) / 2, -1, 1))


def _apart(joints):
    """The joints with fingers and soles from their wrist and ankle, whose own shaking and speed they do not have."""
    out = joints.copy()
    for end, hung in ENDS:
        out[hung] -= joints[end]
    return out


def _together(joints):
    """The inverse of _apart, in place."""
    for end, hung in ENDS:
        joints[hung] += joints[end]
    return joints


def _place(ago, joints, held):
    """Where each joint was, by its places in the pictures `ago` seconds from then."""
    ago = ago / SPREAD
    weight = np.where(held, 1, 1e-9) * np.exp(-0.5 * ago ** 2)[:, None]  # not 0: at times none is held
    weight /= weight.sum(axis=0)
    powers = np.stack([np.ones_like(ago), ago, ago ** 2], axis=1)
    normal = np.einsum('nj,na,nb->jab', weight, powers, powers)
    moments = np.einsum('nj,na,njk->jak', weight, powers, joints)
    middle = normal[:, 0, 1]
    slope = (moments[:, 1] - middle[:, None] * moments[:, 0]) / np.maximum(normal[:, 1, 1] - middle ** 2, 1e-6)[:, None]
    normal[:, [1, 2], [1, 2]] += LEAST + STILL * np.exp(-np.linalg.norm(slope, axis=1, keepdims=True) / (SPREAD * QUICK))
    return np.linalg.solve(normal, moments)[:, 0]


def steady_whole(poses, dt):
    """The steady joints of the poses [(params, joints)] of a finished video."""
    smoother = PoseSmoother(BELIEVED_WHOLE)
    for k, pose in enumerate(poses):
        smoother.add(k * dt, *pose)
    return [smoother.tell() for _ in poses]


def _between(a, b):
    """The smallest turn, as _matrix takes it, from the way of `a` to that of `b`."""
    axis = np.cross(a, b)
    sine = np.linalg.norm(axis)
    if sine < 1e-9:
        if a @ b >= 0:
            return np.zeros(3)
        axis = np.cross(a, np.eye(3)[np.abs(a).argmin()])
    return axis / np.linalg.norm(axis) * np.arctan2(sine, a @ b)


class _Limb:
    """Of the joints of a limb, from the one it hangs from. It turns with its first joint: a straight way there would shorten it."""

    def __init__(self):
        self.cutoff, self.x = SEEN, None

    def __call__(self, x, dt):
        if self.x is None:
            self.x = x
        turn = _between(self.x[0], x[0])
        share = min(_share(self.cutoff, dt), FASTEST * dt / max(np.linalg.norm(turn), 1e-9))
        self.x = (self.x + share * (x @ _matrix(turn) - self.x)) @ _matrix(share * turn).T
        return self.x


class LimbSmoother:
    """Keeps a leg, arm or hand that is outside the picture from thrashing about."""

    def __init__(self):
        self._limbs = [_Limb() for _ in LIMBS]

    def __call__(self, joints, seen, dt, still=False):
        """The 70 joints in metres; `seen` says which of them are in the picture, and `still` that it is the one before."""
        out = joints.copy()
        for limb, (parent, below, shows, unseen) in zip(self._limbs, LIMBS):
            # Back in the picture it is let go over a moment, not at once.
            shown = seen[shows].any()
            limb.cutoff = min(SEEN, limb.cutoff * np.exp(LET_GO * dt)) if shown else unseen
            out[below] = out[parent] + (limb.x if still and not shown else limb(joints[below] - joints[parent], dt))
        return out
