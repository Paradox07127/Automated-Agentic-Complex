"""The fit at the end of the body network, done again on a picture and its mirror image together and with what the pictures before showed."""
from pathlib import Path

import numpy as np

from .smoothing import ROOT, _angle, _from_euler

BODY = 65  # angles of the MHR parameters, from the turn of the whole body on: those the fit moves
ANGLES = slice(ROOT.start, ROOT.start + BODY)
# What the network's fit worked from: the pose it began with, the angles and the body's place, and the slopes and the residuals there of
# its 2D joints, both in sixteenths.
INNER = ('/head/fit/Concat_output_0', '/head/fit/Reshape_3_output_0', '/head/fit/Flatten_output_0')
FIRST = np.r_[np.full(BODY, 30.0), np.full(3, 0.01)]  # how surely it kept that pose: 1 / rad^2 and 1 / m^2
DAMPING = 1e-3
WANDER = 1.5  # rad^2 a second: how fast an angle leaves the course it was on
COURSE = 0.7  # share of its speed that an angle is taken to keep
SPEED_SECONDS = 0.048  # in which the speed covers all but 1/e of the way to the last step's
APART = 1.0  # radians from that course beyond which an angle has wrapped round or the body was misread before
MIRROR_GAP = 0.025  # seconds between two pictures whose mirror image is read: twice the network is too much for 60 of them a second
OTHER_WAY = 0.8  # radians between the ways the body faces in a picture and in its mirror image beyond which one of them took front for back

# In a mirror a parameter takes the place of its other side's, and a turn to the left or to the side changes its sign.
PLACES, SIGNS = np.arange(204), np.ones(204, np.float32)
SIGNS[[0, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15, 18, 19, 21, 22, 24, 25, 27, 28]] = -1
for _right, _left, _many in ((30, 40, 10), (50, 59, 9), (68, 95, 27), (122, 126, 4), (144, 145, 1), (154, 179, 25)):
    PLACES[_right:_right + _many], PLACES[_left:_left + _many] = PLACES[_left:_left + _many].copy(), PLACES[_right:_right + _many].copy()
# And each of the 70 joints that of the other side's.
SIDES = np.arange(70)
for _left, _right in ((1, 2), (3, 4), (5, 6), (7, 8), (9, 10), (11, 12), (13, 14), (15, 18), (16, 19), (17, 20), (62, 41), (63, 64), (65, 66),
                      (67, 68), *((42 + k, 21 + k) for k in range(20))):
    SIDES[[_left, _right]] = _right, _left


def with_outputs(path, names):
    """The ONNX file `path` that gives out the tensors `names` of its graph too: what is appended to a protobuf message is merged into it."""
    def field(number, data):
        size, length = len(data), b''
        while size > 127:
            length, size = length + bytes([size & 127 | 128]), size >> 7
        return bytes([number << 3 | 2]) + length + bytes([size]) + data
    return Path(path).read_bytes() + field(7, b''.join(field(12, field(1, name.encode())) for name in names))


def _told(view):
    """(sure, angles): what one answer of the network says of the angles, wherever the body is, and how surely."""
    start, slopes, off = (view[name][0].astype(float) for name in INNER)
    sure = 256 * slopes.T @ slopes
    sure += np.diag(FIRST + DAMPING * np.diag(sure))
    angles = start[:BODY] - np.linalg.solve(sure, 256 * slopes.T @ off)[:BODY]
    return sure[:BODY, :BODY] - sure[:BODY, BODY:] @ np.linalg.solve(sure[BODY:, BODY:], sure[BODY:, :BODY]), angles


def _written_as(angles, sure, near):
    """(angles, sure) of the same pose with the turn of the body in that one of the two ways to write it as Euler angles that is closer to `near`."""
    other = np.array([angles[0] + np.pi, np.pi - angles[1], angles[2] + np.pi])
    off, other_off = (np.remainder(way - near[:3] + np.pi, 2 * np.pi) - np.pi for way in (angles[:3], other))
    if np.abs(off).sum() <= np.abs(other_off).sum():
        return angles, sure
    signs = np.ones(BODY)
    signs[1] = -1
    return np.r_[near[:3] + other_off, angles[3:]], sure * np.outer(signs, signs)


class TimedFit:
    """The pose of one person from picture to picture. The network errs otherwise in a picture than in its mirror image, so what both say is
    nearer the truth. Neither says much of how far a limb is from the camera, which the network guesses anew each time: the pose is held to the
    course of the one before as well, the more the less the 2D joints tell of an angle."""

    def __init__(self):
        self._pose = self._mirror_t = self._beside = None

    def wants_mirror(self, t):
        """Whether the mirror image of the picture at t seconds is to be read too."""
        return self._mirror_t is None or t - self._mirror_t >= MIRROR_GAP

    def __call__(self, t, straight, mirrored):
        """(MHR parameters, shape, places of the joints) at t seconds, by the network's answers to the picture and to its mirror image, both with
        the joints where they are in the picture. Without `mirrored` it differs from the picture as it did last."""
        (sure, angles), rest = _told(straight), [straight[name][0] for name in ('mhr_params', 'shape_params', 'joints_2d')]
        if self._pose is not None:
            angles, sure = _written_as(angles, sure, self._pose)
        if mirrored is not None:
            other_sure, other = _told(mirrored)
            signs, places = SIGNS[ANGLES], PLACES[ANGLES] - ANGLES.start
            other_sure, other = (other_sure * np.outer(signs, signs))[np.ix_(places, places)], (other * signs)[places]
            other, other_sure = _written_as(other, other_sure, angles)
            other_rest = [(mirrored['mhr_params'][0] * SIGNS)[PLACES], mirrored['shape_params'][0], mirrored['joints_2d'][0][SIDES]]
            ways = [_from_euler(way[:3]) for way in (angles, other)]
            if _angle(*ways) <= OTHER_WAY:
                self._mirror_t = t
                off = np.remainder(other - angles + np.pi, 2 * np.pi) - np.pi
                self._beside = other_sure, off, [b - a for a, b in zip(rest, other_rest)]
            else:
                self._mirror_t = self._beside = None
                last = ways[0] if self._pose is None else _from_euler(self._pose[:3])
                if _angle(ways[1], last) < _angle(ways[0], last):
                    sure, angles, rest = other_sure, other, other_rest
        if self._beside is not None:
            other_sure, off, apart = self._beside
            sure = (sure + other_sure) / 2
            angles = angles + np.linalg.solve(sure, other_sure @ off) / 2
            rest = [a + b / 2 for a, b in zip(rest, apart)]
        if self._pose is None:
            self._speed = np.zeros(BODY)
        else:
            since = max(t - self._t, 1e-3)
            way = self._pose + COURSE * self._speed * since - angles
            near = np.abs(way) < APART
            before = np.linalg.inv(self._spread + WANDER * since * np.eye(BODY)) * np.outer(near, near)
            sure = sure + before
            angles = angles + np.linalg.solve(sure, before @ way)
            step = np.where(near, angles - self._pose, 0) / since
            self._speed += (1 - np.exp(-since / SPEED_SECONDS)) * (step - self._speed)
        self._t, self._pose, self._spread = t, angles, np.linalg.inv(sure)
        params, shape, flat = rest
        params = params.copy()
        params[ANGLES] = angles
        return params, shape, flat
