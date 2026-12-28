"""Evaluated MMD skeleton -> the supplied native rig's body/finger tracks, its bones by NativeRig.humanoid.

Mapping (MMD -> SOMA name -> humanoid bone):
  センター/グルーブ/全ての親 (FK ancestors) + 下半身 -> Hips -> hips (translation from the 足 midpoint,
      rotation = world 下半身; replaces Retarget's leg-line/neck basis so upper-body lean does not tilt the pelvis)
  上半身 -> Spine1, Spine2, Chest -> spine/chest/upperChest; Spine2 takes the half-way slerp to 上半身2 and Chest 上半身2.
  首 -> Neck1, 頭 -> Head, 肩/腕/ひじ/手首 -> Shoulder/UpperArm/LowerArm/Hand, 足/ひざ/足首/つま先 -> UpperLeg/LowerLeg/Foot/Toes.
  腕捩/手捩 sit between 腕-ひじ and ひじ-手首, so FK folds them into the forearm/hand world rotation. Twist nodes
      (TWISTS): upper arm takes the 腕捩 roll, forearm the Hand's roll relative to the Forearm (手捩 + 手首); segment and
      child bones keep theirs.
  Fingers: 親指０/１/２ -> Finger0/01/02; 人指/中指/薬指/小指 １/２/３ -> Finger1..4 joints 0/1/2.
Calibration: Retarget's swing calibration for the arm/leg chain; feet use no swing (both rest feet stand flat);
hand and finger joints use a full frame (segment direction + index-to-little axis), so palm roll is preserved.
"""
import numpy as np
from . import rotation
from .rig_math import TWIST_SHARES, basis, bone, contact_intervals, spread_roll, twist_angle, units
from .rotation import qconj, qmul
from .skeleton import qpow, qrot

SIDES = [('L', '左', 'Left'), ('R', '右', 'Right')]
MMD_FINGERS = {0: ['親指０', '親指１', '親指２'], 1: ['人指１', '人指２', '人指３'], 2: ['中指１', '中指２', '中指３'],
               3: ['薬指１', '薬指２', '薬指３'], 4: ['小指１', '小指２', '小指３']}
ARM = [('Shoulder', '肩'), ('Arm', '腕'), ('ForeArm', 'ひじ'), ('Hand', '手首')]
LEG = [('Leg', '足'), ('Shin', 'ひざ'), ('Foot', '足首'), ('ToeBase', 'つま先')]
# Roll source (MMD twist bone, or None = the VoiceA segment child's roll relative to the segment, from bind) and the MMD bone
# its roll axis points to, then the rig_math.TWIST_SHARES row.
TWISTS = [('腕捩', 'ひじ') + TWIST_SHARES[0], (None, '手首') + TWIST_SHARES[1]]

FPS = 30
# A foot stands while its ankle moves slower than this (m/s) with the ankle or the toes nearer the floor than this (m) in her size.
STANDS_SPEED, STANDS_HEIGHT = .25, .04
LET_GO_FRAMES = 6  # frames a lifted foot takes back to the free pose


class MmdSource:
    """SOMA-style joints that Retarget expects, each a point attached rigidly to one MMD bone."""

    def __init__(self, sk, rig):
        self.sk = sk
        b = sk.idx
        upper2 = b['上半身2']
        ids = rig.humanoid
        sp, s1, s2, nk = (rig.rest[ids[n], :3, 3] for n in ['spine', 'chest', 'upperChest', 'neck'])
        L = np.linalg.norm(nk - sp)
        self.fractions = (float(np.linalg.norm(s1 - sp) / L), float(np.linalg.norm(s2 - sp) / L))
        u0, n0 = sk.rest[b['上半身']], sk.rest[b['首']]
        names, parents, attach = [], [], []

        def add(name, parent, bone, point, rot):
            names.append(name)
            parents.append(names.index(parent) if parent else -1)
            attach.append((bone, np.asarray(point, float), rot))
        add('Hips', None, None, None, ('bone', b['下半身']))
        add('Spine1', 'Hips', b['上半身'], u0, ('bone', b['上半身']))
        for name, parent, f in [('Spine2', 'Spine1', self.fractions[0]), ('Chest', 'Spine2', self.fractions[1])]:
            p = u0 + f * (n0 - u0)
            rot = ('half', b['上半身'], upper2) if name == 'Spine2' else ('bone', upper2)
            add(name, parent, upper2 if sk.rest[upper2][1] <= p[1] else b['上半身'], p, rot)
        add('Neck1', 'Chest', b['首'], n0, ('bone', b['首']))
        add('Head', 'Neck1', b['頭'], sk.rest[b['頭']], ('bone', b['頭']))
        for _, s, w in SIDES:
            parent = 'Chest'
            for soma, m in ARM:
                add(w + soma, parent, b[s + m], sk.rest[b[s + m]], ('bone', b[s + m]))
                parent = w + soma
            add(w + 'HandTip', w + 'Hand', b[s + '手首'], sk.rest[b[s + '中指１']], ('bone', b[s + '手首']))
        for _, s, w in SIDES:
            parent = 'Hips'
            for soma, m in LEG:
                add(w + soma, parent, b[s + m], sk.rest[b[s + m]], ('bone', b[s + m]))
                parent = w + soma
        self.names, self.parents, self.attach = names, parents, attach
        self.legs = (b['左足'], b['右足'])
        self.neutral = self.positions(sk.rest[None], np.tile([0, 0, 0, 1.0], (1, sk.B, 1)))[0]

    def positions(self, wp, wq):
        out = np.zeros((wp.shape[0], len(self.names), 3))
        for j, (bone, point, _) in enumerate(self.attach):
            if bone is None:
                out[:, j] = (wp[:, self.legs[0]] + wp[:, self.legs[1]]) / 2
            else:
                out[:, j] = wp[:, bone] + qrot(wq[:, bone], point - self.sk.rest[bone])
        return out

    def rotations(self, ev):
        """Source joint matrices, sharing the evaluated bones except for the halfway spine turn."""
        out = []
        for _, _, rot in self.attach:
            if rot[0] == 'bone':
                out.append(ev['R'][:, rot[1]])
            else:
                a, c = ev['wq'][:, rot[1]], ev['wq'][:, rot[2]]
                out.append(rotation.as_matrix(qmul(a, qpow(qmul(qconj(a), c), .5))))
        return out

    def skeleton(self):
        return {'names': self.names, 'neutral_joints': self.neutral.tolist(), 'parents': self.parents}


def mmd_child_dir(sk, m):
    kids = sk.children[m]
    return sk.rest[kids[0]] - sk.rest[m] if kids else sk.rest[m] - sk.rest[sk.parent[m]]


def held_offsets(drift, stands):
    """(frames, offsets): how far each held frame's ankle goes from its place in the free pose. drift (F,3): from there to the
    source's. In a stand it goes from where it is at the first frame as the source's does; lifted, it is back in the free pose after
    LET_GO_FRAMES."""
    off, held = np.zeros_like(drift), np.zeros(len(drift), bool)
    for first, last in stands:
        # A stand that begins before the last one let go starts from there.
        off[first:last+1] = off[first] + drift[first:last+1] - drift[first]
        after = slice(last+1, last+1+LET_GO_FRAMES)
        u = np.arange(1, len(drift[after])+1)[:, None] / LET_GO_FRAMES
        off[after] = off[last] * (1 - u*u*(3-2*u))
        held[first:after.stop] = True
    frames = np.flatnonzero(held)
    return frames, off[frames]


class VmdToNative:
    def __init__(self, rig, Retarget, sk):
        self.rig = rig
        self.src = MmdSource(sk, rig)
        self.ret = Retarget(rig, self.src.skeleton())
        r, C, b = rig, self.ret.C, sk.idx
        # C takes the source's torso line to hers, which can lean; what moves over the floor takes only its heading.
        ahead = units(C[:, 2] * [1, 0, 1]); up = np.array([0., 1., 0.])
        self.level = np.stack([np.cross(up, ahead), up, ahead], 1)
        self.ret.cal[r.hips] = r.restR[r.hips]
        self.fingers = []  # (VoiceA node, MMD bone, cal)
        ids = r.humanoid
        for side, s, _ in SIDES:
            foot = ids[bone(side, 'Foot')]
            self.ret.cal[foot] = r.restR[foot]
            h = ids[bone(side, 'Hand')]
            p_across = r.rest[ids[bone(side, 'IndexProximal')], :3, 3] - r.rest[ids[bone(side, 'LittleProximal')], :3, 3]
            s_across = sk.rest[b[s + '人指１']] - sk.rest[b[s + '小指１']]
            p_fwd = r.rest[ids[bone(side, 'MiddleProximal')], :3, 3] - r.rest[h, :3, 3]
            s_fwd = sk.rest[b[s + '中指１']] - sk.rest[b[s + '手首']]
            self.ret.cal[h] = basis(C @ s_fwd, C @ s_across) @ basis(p_fwd, p_across).T @ r.restR[h]
            for n, mnames in MMD_FINGERS.items():
                chain = r.finger(side, n)
                if None in chain[:3]:
                    raise ValueError('rig lacks finger %d joints on side %s' % (n, side))
                for k, mname in enumerate(mnames):
                    p = chain[k]
                    m = b[s + mname]
                    a, c = (p, chain[k + 1]) if chain[k + 1] is not None else (chain[k - 1], p)  # without a tip, on along the finger
                    pd = r.rest[c, :3, 3] - r.rest[a, :3, 3]
                    G = basis(C @ mmd_child_dir(sk, m), C @ s_across) @ basis(pd, p_across).T
                    self.fingers.append((p, m, G @ r.restR[p]))
        self.leg = {side: tuple(ids[bone(side, x)] for x in ['UpperLeg', 'LowerLeg', 'Foot', 'Toes']) for side in 'LR'}
        self.src_ankle = {'L': b['左足首'], 'R': b['右足首']}
        self.src_toe = {'L': b['左つま先'], 'R': b['右つま先']}
        # (MMD twist bone or None, roll axis (MMD rest frame, or the VoiceA segment's frame for None), VoiceA segment
        # child, [(VoiceA node, roll axis in its parent's frame)], shares)
        self.twist = []
        for side, s, _ in SIDES:
            for mmd, nxt, seg, end, nodes, shares in TWISTS:
                S, E = ids[bone(side, seg)], ids[bone(side, end)]
                axis = units(r.rest[E, :3, 3] - r.rest[S, :3, 3])
                u = r.restR[S].T @ axis if mmd is None else units(sk.rest[b[s + nxt]] - sk.rest[b[s + mmd]])
                js = [ids[bone(side, n)] for n in nodes if bone(side, n) in ids]
                self.twist.append((None if mmd is None else b[s + mmd], u, E,
                                   [(j, r.restR[r.parent[j]].T @ axis) for j in js], shares))

    def standing(self, wp, side):
        """The source ankle's path in her size (F,3), and the frames (first, last) of each stand of the foot."""
        joints = [self.src_ankle[side], self.src_toe[side]]
        path = wp[:, joints[0]] @ (self.ret.scale * self.level).T
        step = np.linalg.norm(np.diff(path, axis=0), axis=1) * FPS
        slow = np.maximum(np.r_[0, step], np.r_[step, 0]) < STANDS_SPEED
        height = ((wp[:, joints, 1] - self.src.sk.rest[joints, 1]) * self.ret.scale).min(1)
        return path, contact_intervals(slow & (height < STANDS_HEIGHT))

    @property
    def twist_nodes(self):
        """The nodes that take the VMD's own twist."""
        return [j for _, _, _, nodes, _ in self.twist for j, _ in nodes]

    def spread_twists(self, q, lq):
        """Roll each twist node by its share of the segment roll, unwrapped over the whole dance."""
        for m, u, E, nodes, shares in self.twist:
            d = lq[:, m] if m is not None else rotation.compose(q[:, E], rotation.inv(self.rig.q0[E]))
            spread_roll(nodes, shares, np.unwrap(twist_angle(d, u)), q)

    def origin(self, first):
        """The source point that maps to her rest hips: over the floor point of frame 0's hips `first`, at the height hips stand at."""
        hips = self.src.neutral[self.ret.si['Hips']]
        return np.array([first[0], hips[1], first[2]])

    def bake(self, ev, foot_ik=False, progress=None):
        """{'Q': (F,N,4), 'T': (F,N,3)} of MmdSkeleton.evaluate_vmd's output. Progress advances by joint, ending at 1."""
        r, ret, C = self.rig, self.ret, self.ret.C
        wp, Rm = ev['wp'], ev['R']
        hips = (wp[:, self.src.legs[0]] + wp[:, self.src.legs[1]]) / 2
        srcR = self.src.rotations(ev)
        sources = {j: (srcR[k], ret.cal[j]) for j, k in ret.mapping.items()}
        sources.update({p: (Rm[:, m], cal) for p, m, cal in self.fingers})
        order = r.above(tuple(sources))
        total = len(order) + (2 if foot_ik else 0) + 1

        def joints():
            for i, j in enumerate(order, 1):
                if j in sources:
                    source, cal = sources[j]
                    yield j, C @ source @ (C.T @ cal)
                else:
                    yield j, None
                if progress is not None:
                    progress(i / total)

        world = {}
        origin = self.origin(hips[0])
        q, t = ret.pose(origin + (hips - origin) @ self.level.T @ C, origin, joints(), world)
        if foot_ik:
            for i, side in enumerate('LR', 1):
                th, ca, fo, to = self.leg[side]
                ankle = world[fo][:, :3, 3]
                path, stands = self.standing(wp, side)
                frames, off = held_offsets(path - ankle, stands)
                w = {j: world[j][frames] for j in (r.parent[th], th, ca, fo)}
                hip = w[th][:, :3, 3]
                line, knee = units(ankle[frames] - hip), w[ca][:, :3, 3] - hip
                fwd = world[to][frames, :3, 3] - ankle[frames]
                fwd[:, 1] = 0
                # The free pose's bend off its own hip-ankle line: a goal beside the free ankle keeps the knee's side. Only a leg
                # too straight to tell its side bends towards the toes, by as much as its ankle is moved.
                bend = knee - np.sum(knee * line, 1, keepdims=True) * line
                u = np.clip((np.linalg.norm(bend, axis=1, keepdims=True) - .01) / .09, 0, 1)
                moved = np.minimum(np.linalg.norm(off, axis=1, keepdims=True) / .005, 1)
                hint = bend + .05 * units(fwd) * (1 - u*u*(3-2*u)) * moved
                r.solve_limb(q, frames, (th, ca, fo), w, ankle[frames] + off, r.rotations(w[fo]), hint)
                if progress is not None:
                    progress((len(order) + i) / total)
        self.spread_twists(q, ev['lq'])
        if progress is not None:
            progress(1.0)
        return {'Q': q, 'T': t}
