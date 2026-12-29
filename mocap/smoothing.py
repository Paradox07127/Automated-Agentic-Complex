"""Steadies the pose of one person from picture to picture."""
import numpy as np

ROOT, BODY = slice(3, 6), slice(6, 68)  # of the MHR parameters: the turn of the whole body as Euler angles, then the joints'
# (cutoff in Hz of somebody who stands still, how much it grows with speed): radians, except the last.
TURN, JOINTS, REST, SHAPE = (2.0, 0.7), (3.0, 1.2), (2.4, 1.0), (0.2, 0.0)
UNSEEN_LEG, UNSEEN_ARM = 0.3, 0.1  # cutoff in Hz of a limb outside the picture, which is a guess that changes with every picture
SEEN = 1000.0  # and of one inside, which PoseSmoother has steadied already
LET_GO = 12.0  # how fast the first grows to the second, as an exponent a second
SPEED_CUTOFF = 1.0
# Of the left and right leg, upper arm, and forearm with its hand: the joint it hangs from, its own, those of which one in the
# picture shows it, and its cutoff while none is.
LIMBS = ((9, [11, 13, 15, 16, 17], [11, 13], UNSEEN_LEG), (10, [12, 14, 18, 19, 20], [12, 14], UNSEEN_LEG),
         (5, [7], [7, 62], UNSEEN_ARM), (6, [8], [8, 41], UNSEEN_ARM),
         (7, [62, *range(42, 62)], [62], UNSEEN_ARM), (8, [41, *range(21, 41)], [41], UNSEEN_ARM))
SUDDEN = 0.8, 12.0  # radians and radians a second: a turn beyond their sum is front taken for back, not a turn
BELIEVED = 0.12  # seconds after which such a turn is taken for true


def _share(cutoff, dt):
    return 1 / (1 + 1 / (2 * np.pi * cutoff * dt))


class _OneEuro:
    """The 1 Euro filter (Casiez, Roussel and Vogel, CHI 2012): steady while slow, quick while fast."""

    def __init__(self, setting):
        self.cutoff, self.growth = setting
        self.x = None

    def __call__(self, x, dt):
        x = np.asarray(x, float)
        if self.x is None:
            self.x, self.speed = x, np.zeros_like(x)
        step = self.step(x)
        self.speed = self.speed + _share(SPEED_CUTOFF, dt) * (step / dt - self.speed)
        self.x = self._moved(_share(self.cutoff + self.growth * self._size(self.speed), dt) * step)
        return self.x

    def step(self, x):
        return x - self.x

    def _moved(self, step):
        return self.x + step

    @staticmethod
    def _size(speed):
        return np.abs(speed)


class _Angles(_OneEuro):
    def step(self, x):
        return (x - self.x + np.pi) % (2 * np.pi) - np.pi


class _Turn(_OneEuro):
    """Of rotations, as 3x3 matrices. Euler angles jump while a body turns evenly, and a filter of them passes through wrong poses."""

    def __init__(self, setting):
        super().__init__(setting)
        self.speed = np.zeros(3)

    def __call__(self, x, dt):
        if self.x is None:
            self.x = x
            return x
        return super().__call__(x, dt)

    def step(self, x):
        return _vector(x @ self.x.T)

    def _moved(self, step):
        return _matrix(step) @ self.x

    @staticmethod
    def _size(speed):
        return np.linalg.norm(speed)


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


def _to_euler(m):
    return np.array([np.arctan2(m[2, 1], m[2, 2]), np.arcsin(np.clip(-m[2, 0], -1, 1)), np.arctan2(m[1, 0], m[0, 0])])


class PoseSmoother:
    def __init__(self):
        self._shape = _OneEuro(SHAPE)
        self._start()

    def _start(self):
        self._turn, self._joints, self._rest = _Turn(TURN), _Angles(JOINTS), _OneEuro(REST)
        self._waited = 0.0

    def __call__(self, params, shape, dt):
        """The MHR parameters and the shape, each steadied; dt is in seconds since the call before."""
        turn = _from_euler(np.asarray(params[ROOT], float))
        self._waited += dt
        if self._turn.x is not None and np.linalg.norm(self._turn.step(turn)) > SUDDEN[0] + SUDDEN[1] * dt:
            if self._waited > BELIEVED:
                self._start()
        else:
            self._waited = 0.0
        if self._waited == 0:
            self._params = np.array(params, float)
            self._params[ROOT] = _to_euler(self._turn(turn, dt))
            self._params[BODY] = self._joints(params[BODY], dt)
            self._params[BODY.stop:] = self._rest(params[BODY.stop:], dt)
        return self._params.astype(np.float32), self._shape(shape, dt).astype(np.float32)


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
        share, turn = _share(self.cutoff, dt), _between(self.x[0], x[0])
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


def steady_whole(poses, dt):
    """The poses [(params, shape)] of a finished video, steadied forwards and then backwards, which leaves no lag."""
    for _ in range(2):
        smoother = PoseSmoother()
        poses = [smoother(*pose, dt) for pose in poses][::-1]
    return poses
