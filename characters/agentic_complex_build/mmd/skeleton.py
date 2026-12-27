"""MMD skeleton evaluation in right-handed space: FK, leg and toe IK.

From MMD (left-handed, Y up, faces -Z): position z -> -z, quaternion (x, y, z, w) -> (-x, -y, z, w); units stay MMD's."""
import numpy as np
from . import reference
from .io import sample_vmd, ik_enabled, wide_key
from .rotation import as_matrix, qconj, qmul

FLIP = np.array([1.0, 1.0, -1.0])
QFLIP = np.array([-1.0, -1.0, 1.0, 1.0])
KNEE_RANGE = (np.radians(0.5), np.pi)  # saba MMDIkSolver knee limits about +X in right-handed space


def qrot(q, v):
    u = q[..., :3]
    w = q[..., 3:]
    t = 2 * np.cross(u, v)
    return v + w * t + np.cross(u, t)


def qaxis(axis, angle):
    axis = np.asarray(axis, float)
    angle = np.asarray(angle, float)[..., None]
    return np.concatenate([axis * np.sin(angle / 2), np.cos(angle / 2)], -1)


def qpow(q, w):
    """Rotation scaled by weight w (slerp from identity)."""
    q = q * np.where(q[..., 3:] < 0, -1, 1)
    ang = 2 * np.arccos(np.clip(q[..., 3], -1, 1))
    s = np.sin(ang / 2)
    axis = np.where(s[..., None] > 1e-9, q[..., :3] / np.maximum(s, 1e-12)[..., None], [1.0, 0.0, 0.0])
    return qaxis(axis, ang * w)


class MmdSkeleton:
    """The bones of reference.py; rest heads in right-handed MMD units; local frames are world-aligned at rest."""

    def __init__(self):
        self.names, parents, rest = zip(*reference.bones())
        self.B = len(self.names)
        self.idx = {n: i for i, n in enumerate(self.names)}
        self.parent = [self.idx.get(p, -1) for p in parents]
        self.rest = np.array(rest)
        self.children = {i: [j for j, p in enumerate(self.parent) if p == i] for i in range(self.B)}
        self.subtree = {i: [] for i in range(self.B)}
        for i in range(self.B):
            p = i
            while p >= 0:
                self.subtree[p].append(i)
                p = self.parent[p]
        self.iks = [{'bone': self.idx[bone], 'target': self.idx[target], 'chain': [self.idx[link] for link in chain], 'turns': turns,
                     'limit': limit, 'name': bone} for bone, target, chain, turns, limit in reference.IKS]

    def fk(self, lq, lt, bones=None, wq=None, wp=None, mask=None):
        """World rotations (F,B,4) and positions (F,B,3). With `bones`, recompute only those (parents first)
        into existing wq/wp, for frames in `mask`."""
        F = lq.shape[0]
        if bones is None:
            wq = np.empty((self.B, F, 4)).swapaxes(0, 1)
            wp = np.empty((self.B, F, 3)).swapaxes(0, 1)
            bones = range(self.B)
            mask = slice(None)
        for b in bones:
            p = self.parent[b]
            if p < 0:
                wq[mask, b] = lq[mask, b]
                wp[mask, b] = self.rest[b] + lt[mask, b]
            else:
                wq[mask, b] = qmul(wq[mask, p], lq[mask, b])
                wp[mask, b] = wp[mask, p] + qrot(wq[mask, p], self.rest[b] - self.rest[p] + lt[mask, b])
        return wq, wp

    def _knee_from_reach(self, ik, lq, lt, wq, wp, on):
        """Set the knee hinge so that |hip -> ankle| equals |hip -> goal|, clamped to KNEE_RANGE. CCD from a
        near-straight knee gains under a degree per iteration and stops 2-3 cm short within 40 iterations; its
        knee step also undoes a correct bend while the hip is still off, so the hip gets no CCD loop after this."""
        knee, hip = ik['chain']
        eff = ik['target']
        a = self.rest[knee] - self.rest[hip] + lt[:, knee]  # thigh in the hip frame (the knee's parent)
        c = self.rest[eff] - self.rest[knee] + lt[:, eff]  # shin in the knee frame
        d2 = np.sum((wp[:, ik['bone']] - wp[:, hip]) ** 2, 1)
        # |a + Rx(t) c|^2 = |a|^2 + |c|^2 + 2 (a_x c_x + r cos(t + phi)), r and phi from the (y, z) parts
        r = np.hypot(a[:, 1], a[:, 2]) * np.hypot(c[:, 1], c[:, 2])
        phi = np.arctan2(a[:, 1] * c[:, 2] - a[:, 2] * c[:, 1], a[:, 1] * c[:, 1] + a[:, 2] * c[:, 2])
        cos_t = (d2 - np.sum(a * a, 1) - np.sum(c * c, 1) - 2 * a[:, 0] * c[:, 0]) / np.maximum(2 * r, 1e-12)
        base = np.arccos(np.clip(cos_t, -1, 1))
        lo, hi = KNEE_RANGE
        cand = np.stack([base - phi, -base - phi], 1)
        cand = (cand + np.pi) % (2 * np.pi) - np.pi
        inside = (cand >= lo) & (cand <= hi)
        t = np.where(inside[:, 0], cand[:, 0], np.where(inside[:, 1], cand[:, 1], np.clip(cand[:, 0], lo, hi)))
        t = np.where(inside.all(1), cand.min(1), t)
        lq[on, knee] = qaxis(np.array([1.0, 0.0, 0.0]), t[on])
        self.fk(lq, lt, self.subtree[knee], wq, wp, on)

    def solve_ik(self, lq, lt, wq, wp, enabled):
        """The IK entries in list order, in place on lq, wq and wp, every frame from its own VMD pose: a leg's knee in closed form
        (`_knee_from_reach`), its hip and the toe by CCD (three.js CCDIKSolver rules). enabled: ik_enabled's."""
        F = lq.shape[0]
        for ik in self.iks:
            on = enabled.get(wide_key(ik['name']), np.ones(F, bool))
            if not on.any():
                continue
            goal = wp[:, ik['bone']].copy()
            eff = ik['target']
            chain = ik['chain']
            if len(chain) == 2:
                # two-bone leg: knee from reach, then one shortest-arc turn of the hip lands the ankle on the goal
                self._knee_from_reach(ik, lq, lt, wq, wp, on)
                chain = chain[1:]
            for _ in range(ik['turns']):
                rotated = np.zeros(F, bool)
                for link in chain:
                    inv = qconj(wq[:, link])
                    ev = qrot(inv, wp[:, eff] - wp[:, link])
                    tv = qrot(inv, goal - wp[:, link])
                    ne = np.linalg.norm(ev, axis=1)
                    nt = np.linalg.norm(tv, axis=1)
                    ok = on & (ne > 1e-9) & (nt > 1e-9)
                    ev = ev / np.maximum(ne, 1e-12)[:, None]
                    tv = tv / np.maximum(nt, 1e-12)[:, None]
                    ang = np.arccos(np.clip(np.sum(ev * tv, 1), -1, 1))
                    ok &= ang > 1e-5
                    ang = np.minimum(ang, ik['limit'])
                    axis = np.cross(ev, tv)
                    na = np.linalg.norm(axis, axis=1)
                    ok &= na > 1e-9
                    if not ok.any():
                        continue
                    axis = axis / np.maximum(na, 1e-12)[:, None]
                    lq[ok, link] = qmul(lq[:, link], qaxis(axis, ang))[ok]
                    self.fk(lq, lt, self.subtree[link], wq, wp, ok)
                    rotated |= ok
                if not rotated.any():
                    break

    def evaluate_vmd(self, vmd, frame_times):
        """The pose at the source frames frame_times (F,): local rotations lq and world rotations wq (F,B,4), positions wp
        (F,B,3) and rotation matrices R (F,B,3,3), RH."""
        # FK, IK and retargeting visit one bone across all frames. Keep those rows contiguous.
        lq = np.zeros((self.B, len(frame_times), 4)).swapaxes(0, 1)
        lt = np.zeros((self.B, len(frame_times), 3)).swapaxes(0, 1)
        lq[..., 3] = 1
        tracks = sample_vmd(vmd, frame_times, {*self.idx, *reference.LEG_HELPERS})
        helpers = {reference.LEG_HELPERS[name]: tracks.pop(name)[1] * QFLIP for name in reference.LEG_HELPERS if name in tracks}
        for name, (pos, rot) in tracks.items():
            i = self.idx[name]
            lq[:, i], lt[:, i] = rot * QFLIP, pos * FLIP
        for name, source in reference.CANCELS.items():
            lq[:, self.idx[name]] = qmul(qconj(lq[:, self.idx[source]]), lq[:, self.idx[name]])
        wq, wp = self.fk(lq, lt)
        self.solve_ik(lq, lt, wq, wp, ik_enabled(vmd, frame_times))
        if helpers:
            for name, turn in helpers.items():
                lq[:, self.idx[name]] = qmul(turn, lq[:, self.idx[name]])
            wq, wp = self.fk(lq, lt)
        return {'lq': lq, 'wq': wq, 'wp': wp, 'R': as_matrix(wq.swapaxes(0, 1)).swapaxes(0, 1)}
