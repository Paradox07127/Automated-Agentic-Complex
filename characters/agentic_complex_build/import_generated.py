"""Retarget generated SOMA-30 motions onto an existing character's native rig.

Body joints follow the SOMA global rotations, arm twist nodes take shares of the segment roll, contact intervals lock
the ankles, and fingers and face keep their rest pose.
"""
import numpy as np
from character_library import need
from . import style_retarget
from .mmd import rotation
from .mmd.retarget import SIDES
from .mmd.rig_math import Retarget, bone, spread_twists, swing, swings, twists, unit, units

KIND = 'generated-soma-retargeted-linear-samples'
DEFAULT_MODEL = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
LOCK_FRAMES = 3   # shortest contact run that locks an ankle
BLEND_FRAMES = 3  # frames before and after a lock blended with the free trajectory
FPS = 30
HOVER_S = 1.2  # a jump keeps her off the ground for less
HOVER_M = (.02, .04)  # up to the first a source still stands, its toes being that uneven; from the second it hovers
HOVER_BLUR_S = .2
BODY_M = .1  # a joint of her trunk or arms this near the ground lies on it
SPIKE_DEG, SPIKE_RATIO = 30.0, 3.0  # a flip step: over 30 deg/frame and 3x the median of the steps within 5 frames
SPIKE_GAP = 6  # flip steps this many frames apart or closer are one cluster
# A hinged elbow or knee swivels back to its source place by a share rising from 0 to 1 over these bends (degrees), where
# its swivel is defined, and falling from 1 to 0 over these swivels (degrees), where the source bends it backward.
HINGE_BEND_DEG = (20.0, 60.0)
HINGE_BACK_DEG = (120.0, 160.0)
# A lower node's local axis this close to the geometric hinge (degrees) is the hinge: game rigs turn the joint about it.
HINGE_SNAP_DEG = 5.0
# Fastest a change of the HINGE_BACK_DEG share turns a hinged limb about its start-end axis, and fastest a steady hinge
# turn changes (deg/s): two thirds of style_retarget.ARM_SPEED_CAP_DEG_S, leaving the rest of that cap to the source's own turn.
HINGE_SWIVEL_SPEED_DEG_S = 360.0


def check_skeleton(sk):
    count = len(sk['names'])
    need(count == len(set(sk['names'])) == len(sk['parents']) == len(sk['neutral_joints']), 'invalid_soma_skeleton')
    need(len(sk['foot_indices']) == 4 and all(0 <= i < count for i in sk['foot_indices']), 'invalid_soma_foot_indices')
    return sk


def read_motion(path, slot, joints):
    """(xyz F×J×3, global rotations F×J×3×3, contacts F×4 bool) of one batch slot."""
    with np.load(path, allow_pickle=False) as data:
        need(int(data['fps']) == FPS, 'unsupported_motion_fps')
        xyz, rot, contacts = (data[k] for k in ['posed_joints', 'global_rot_mats', 'foot_contacts'])
    need(xyz.ndim == 4 and xyz.shape[2:] == (joints, 3) and rot.shape == xyz.shape[:3]+(3, 3)
         and contacts.shape == xyz.shape[:2]+(4,), 'invalid_motion_shape')
    need(0 <= slot < xyz.shape[0], 'motion_slot_out_of_range')
    need(2 <= xyz.shape[1] <= 180*FPS+1, 'motion_range_limit_180_seconds')
    xyz, rot = xyz[slot].astype(float), rot[slot].astype(float)
    need(np.isfinite(xyz).all() and np.isfinite(rot).all(), 'nonfinite_motion')
    return xyz, rot, contacts[slot] > .5


def contact_intervals(column):
    """Inclusive (first, last) frames of each contact run at least LOCK_FRAMES long."""
    runs, start = [], None
    for f, down in enumerate(list(column)+[False]):
        if down and start is None: start = f
        if not down and start is not None:
            if f-start >= LOCK_FRAMES: runs.append((start, f-1))
            start = None
    return runs


def lock_schedule(intervals, frames):
    """Per frame (weight, interval): 1 inside an interval, ramping to 0 over BLEND_FRAMES on either side."""
    schedule = [(0.0, None)]*frames
    for interval in intervals:
        first, last = interval
        for f in range(max(0, first-BLEND_FRAMES), min(frames, last+BLEND_FRAMES+1)):
            outside = max(first-f, f-last, 0)
            weight = 1-outside/(BLEND_FRAMES+1)
            if weight > schedule[f][0]: schedule[f] = (weight, interval)
    return schedule


def lock_ankles(rig, Q, T, worlds, legs, intervals):
    """Solve each leg of Q, T (F,N,4/3) in place so its ankle holds its worlds position at the first frame of each of its
    contact intervals, blended per lock_schedule, keeping the foot's world rotation; returns the largest overshoot.
    legs: side -> (thigh, calf, foot, toe) nodes; intervals: side -> contact_intervals."""
    overshoot = 0.0
    for side, (th, ca, fo, to) in legs.items():
        schedule = lock_schedule(intervals[side], len(Q)); free = worlds[:, fo, :3, 3]
        weight = np.array([x for x, _ in schedule]); frames = np.flatnonzero(weight); first = [schedule[f][1][0] for f in frames]
        w = worlds[frames]; fwd = w[:, to, :3, 3]-w[:, fo, :3, 3]; fwd[:, 1] = 0
        goal = (1-weight[frames, None])*free[frames]+weight[frames, None]*free[first]
        # The free pose's bend off its own hip-ankle line: a goal far from the free ankle keeps the knee's side.
        knee = w[:, ca, :3, 3]-w[:, th, :3, 3]; line = units(free[frames]-w[:, th, :3, 3])
        hint = knee-np.sum(knee*line, -1, keepdims=True)*line+.05*units(fwd)
        overshoot = max(overshoot, rig.solve_limb_frames(Q, T, (th, ca, fo), goal, endR=rig.rotations(w[:, fo]), hints=hint, frames=frames))
    return overshoot


def hover(xyz, feet, stand):
    """How far a motion stands above its ground per frame (F,), metres, 0 where she is up for less than HOVER_S, as in a
    jump. xyz (F, J, 3): the source's joints; feet: its foot joints, stand: their heights as she stands. Whatever else of
    her lies within BODY_M of the ground, as she sits, keeps her there."""
    height = xyz[..., 1]-BODY_M; height[:, feet] = xyz[:, feet, 1]-stand
    up = np.maximum(height.min(1), 0); n = round(HOVER_S*FPS)
    # Outside the clip she stands: a run at either end is as long as it is within the clip.
    windows = lambda v: np.lib.stride_tricks.sliding_window_view(v, n)
    up = windows(np.pad(windows(up).min(1), n-1)).max(1) if len(up) >= n else 0*up
    up = up*np.clip((up-HOVER_M[0])/(HOVER_M[1]-HOVER_M[0]), 0, 1)
    k = round(HOVER_BLUR_S*FPS/2)
    return np.minimum(np.convolve(np.pad(up, k, mode='edge'), np.full(2*k+1, 1/(2*k+1)), 'valid'), up)


def ground_toes(rig, Q, T, legs, heights):
    """Solve each leg of Q, T (F,N,4/3) in place, in the frames where its toe node stands below heights[side] (F,), so the
    toe stands at that height, moving the ankle straight up and keeping the foot's world rotation; returns the largest
    overshoot. A toe above it is left: her limbs, not the floor, put it there. The knee takes the point of its circle
    nearest where it stood, so a lift near 0 leaves the leg near its pose."""
    overshoot = 0.0
    worlds = rig.fk(Q, T, sum(legs.values(), ()))
    for side, leg in legs.items():
        th, ca, fo, to = leg
        lift = heights[side]-worlds[:, to, 1, 3]; frames = np.flatnonzero(lift > 0); w = worlds[frames]
        goal = w[:, fo, :3, 3].copy(); goal[:, 1] += lift[frames]
        overshoot = max(overshoot, rig.solve_limb_frames(Q, T, (th, ca, fo), goal, endR=rig.rotations(w[:, fo]), frames=frames))
    return overshoot


def hinge(rig, chain, forward, back):
    """(axis, rest bend, (c0, c1)) of the middle joint of chain (upper, lower, end nodes): the axis in the lower node's rest
    frame about which a positive turn swings the lower bone toward forward (back: away from it), at right angles to the rest
    upper bone and to forward or the local axis within HINGE_SNAP_DEG of that; the signed angle between the rest bones about
    it, seen along it; the cos of the angle between the bones after a turn by x is c0 + c1 cos(rest bend + x)."""
    a, b, c = chain; u = unit(rig.rest[b, :3, 3]-rig.rest[a, :3, 3]); w = unit(rig.rest[c, :3, 3]-rig.rest[b, :3, 3])
    local = rig.restR[b].T@unit(np.cross(forward, u) if back else np.cross(u, forward)); k = int(np.argmax(abs(local)))
    if abs(local[k]) >= np.cos(np.radians(HINGE_SNAP_DEG)): local = np.sign(local[k])*np.eye(3)[k]
    h = rig.restR[b]@local; uh, wh = u@h, w@h
    return local, float(np.arctan2(np.cross(u, w)@h, u@w-uh*wh)), (uh*wh, float(np.sqrt((1-uh*uh)*(1-wh*wh))))


def swivel_back(bend, swivel):
    """The swivel back (F,) radians of a limb bent by bend (F,) degrees, its joint off its place before by swivel (F,)
    radians: the HINGE_BEND_DEG share times the HINGE_BACK_DEG share, the latter changed by at most
    HINGE_SWIVEL_SPEED_DEG_S of swivel per frame, the lesser of that limit run forward and backward, so it rises late and
    falls early and stays off where the joint is nearly opposite; the swivel unwrapped over each run of frames whose share
    is above 0."""
    target = style_retarget.smoothstep((HINGE_BACK_DEG[1]-np.degrees(abs(swivel)))/(HINGE_BACK_DEG[1]-HINGE_BACK_DEG[0]))
    step = np.radians(HINGE_SWIVEL_SPEED_DEG_S/FPS)/np.maximum(np.maximum(abs(swivel[1:]), abs(swivel[:-1])), 1e-9)
    forward, backward = target.copy(), target.copy()
    for f in range(1, len(target)): forward[f] = np.clip(target[f], forward[f-1]-step[f-1], forward[f-1]+step[f-1])
    for f in range(len(target)-2, -1, -1): backward[f] = np.clip(target[f], backward[f+1]-step[f], backward[f+1]+step[f])
    share = style_retarget.smoothstep((bend-HINGE_BEND_DEG[0])/(HINGE_BEND_DEG[1]-HINGE_BEND_DEG[0]))*np.minimum(forward, backward)
    swivel = swivel.copy()
    for f in range(1, len(swivel)):
        if share[f-1] > 0 and share[f] > 0: swivel[f] = swivel[f-1]+(swivel[f]-swivel[f-1]+np.pi) % (2*np.pi)-np.pi
    return share*swivel


def steady_turns(turn, step):
    """turn (F,3,3) with each frame's change from the frame before at most step radians: halfway between that limit run
    forward and run backward."""
    runs = []
    for seq in (rotation.from_matrix(turn), rotation.from_matrix(turn[::-1])):
        for f in range(1, len(seq)):
            change = rotation.as_rotvec(rotation.compose(seq[f], rotation.inv(seq[f-1]))); size = np.linalg.norm(change)
            if size > step: seq[f] = rotation.compose(rotation.from_rotvec(change*step/size), seq[f-1])
        runs.append(seq)
    return rotation.as_matrix(rotation.slerp_quat(runs[0], runs[1][::-1], .5))


def hinge_limbs(rig, Q, T, hinges, steady=False):
    """Q (F,N,4) in place, per hinges entry (chain, hinge(...)): the lower node turns from rest only about its axis, forward,
    by the angle that keeps the joint's bend; the upper node turns about the limb's start so the end node keeps its world
    position, swivelling the joint toward its place before by swivel_back; the end node keeps its world rotation. steady:
    that turn of the upper node changes by at most HINGE_SWIVEL_SPEED_DEG_S, the end node leaving its place where it
    would change faster; near a full fold, where a small move of the end swings the start-end axis far, it moves little."""
    for (a, b, c), (axis, rest_bend, (c0, c1)) in hinges:
        w = rig.fk(Q, T, [c]); S, E, W = (w[:, j, :3, 3] for j in (a, b, c)); upper, end = rig.rotations(w[:, [a, c]]).swapaxes(0, 1)
        l1, l2 = np.linalg.norm(E-S, axis=-1), np.linalg.norm(W-E, axis=-1)
        cos_bend = np.clip((np.sum((W-S)**2, -1)-l1*l1-l2*l2)/(2*l1*l2), -1, 1)
        angle = np.arccos(np.clip((cos_bend-c0)/c1, -1, 1))-rest_bend
        Q[:, b] = rotation.compose(np.broadcast_to(rig.q0[b], Q[:, b].shape), rotation.from_rotvec(axis*angle[:, None]))
        turn = swings(rig.fk(Q, T, [c])[:, c, :3, 3]-S, W-S); v = units(W-S)
        now, was = (p-np.sum(p*v, -1, keepdims=True)*v for p in (np.einsum('fij,fj->fi', turn, E-S), E-S))
        swivel = np.arctan2(np.sum(np.cross(now, was)*v, -1), np.sum(now*was, -1))
        turn = rotation.as_matrix(rotation.from_rotvec(v*swivel_back(np.degrees(np.arccos(cos_bend)), swivel)[:, None]))@turn
        if steady: turn = steady_turns(turn, np.radians(HINGE_SWIVEL_SPEED_DEG_S/FPS))
        par = rig.parent[a]; Q[:, a] = rotation.from_matrix(np.linalg.inv(w[:, par, :3, :3])@turn@upper)
        par = rig.parent[c]; Q[:, c] = rotation.from_matrix(np.linalg.inv(rig.fk(Q, T, [par])[:, par, :3, :3])@end)


def ankle_speeds(positions, intervals):
    """Horizontal ankle speeds (cm/s) between consecutive frames inside the intervals."""
    steps = [positions[f]-positions[f-1] for first, last in intervals for f in range(first+1, last+1)]
    return np.array([np.hypot(d[0], d[2])*FPS*100 for d in steps])


def despike(rot, parents):
    """Global rotations (F, J, 3, 3) with each cluster of flip steps in a joint's local rotation replaced by a slerp
    between the frame before its first step and the second frame after its last, and the number of frames changed."""
    F = len(rot); local = rot.copy()
    for j, p in enumerate(parents):
        if p >= 0: local[:, j] = np.swapaxes(rot[:, p], -1, -2)@rot[:, j]
    rel = np.swapaxes(local[:-1], -1, -2)@local[1:]
    step = np.degrees(np.arccos(np.clip((np.trace(rel, axis1=-2, axis2=-1)-1)/2, -1, 1)))
    median = np.array([np.median(step[max(0, i-5):i+6], 0) for i in range(len(step))])
    flip = (step > SPIKE_DEG) & (step > SPIKE_RATIO*np.maximum(median, 1))
    changed = np.zeros(F, bool)
    for j in np.flatnonzero(flip.any(0)):
        clusters = []
        for s in np.flatnonzero(flip[:, j]):
            if clusters and s-clusters[-1][-1] <= SPIKE_GAP: clusters[-1].append(s)
            else: clusters.append([s])
        for c in clusters:
            a0, a1 = max(0, c[0]-1), min(F-1, c[-1]+2)
            for f in range(a0+1, a1):
                local[f, j] = rotation.slerp(local[a0, j], local[a1, j], (f-a0)/(a1-a0)); changed[f] = True
    if not changed.any(): return rot, 0
    rot = rot.copy()
    # Parents precede their children in SOMA, so one pass rebuilds the changed frames.
    for j, p in enumerate(parents):
        rot[changed, j] = local[changed, j] if p < 0 else rot[changed, p]@local[changed, j]
    return rot, int(changed.sum())


def summary(speeds):
    if not len(speeds): return None
    return dict(median=round(float(np.median(speeds)), 3), p95=round(float(np.percentile(speeds, 95)), 3))


class SomaToRig:
    def __init__(self, rig, sk, stand=None, reference=None):
        self.rig = r = rig; self.ret = ret = Retarget(rig, sk); si = ret.si; ids = r.humanoid
        for side, _, word in SIDES:
            # SOMA's first hand child is the thumb tip; aim the hand at the middle fingertip, as the rig's hand aims at its middle finger.
            h = ids[bone(side, 'Hand')]
            ret.cal[h] = swing(r.rest[ids[bone(side, 'MiddleProximal')], :3, 3]-r.rest[h, :3, 3],
                               ret.C@(ret.neutral[si[word+'HandMiddleEnd']]-ret.neutral[si[word+'Hand']]))@r.restR[h]
        self.twist = twists(r)
        self.twist_nodes = sum(len(nodes) for _, _, nodes, _ in self.twist)
        self.leg = {side: tuple(ids[bone(side, x)] for x in ['UpperLeg', 'LowerLeg', 'Foot', 'Toes']) for side in 'LR'}
        self.ankle_column = {side: sk['foot_indices'].index(si[word+'Foot']) for side, _, word in SIDES}
        # Elbows bend the forearm forward and knees the shin back, the forward of the rest toes.
        forward = sum(r.rest[to, :3, 3]-r.rest[fo, :3, 3] for _, _, fo, to in self.leg.values()); forward[1] = 0
        self.hinges = [(chain, hinge(r, chain, forward, back)) for side in 'LR' for chain, back in
                       ((tuple(ids[bone(side, x)] for x in ['UpperArm', 'LowerArm', 'Hand']), False), (self.leg[side][:3], True))]
        self.hips = si['Hips']; self.parents = sk['parents']
        self.stand_hips_y = ret.neutral[self.hips, 1]-ret.neutral[sk['foot_indices'], 1].min()
        self.feet = sk['foot_indices']; self.feet_y = ret.neutral[self.feet, 1]-ret.neutral[self.feet, 1].min()
        # Per side (source toe joint, its neutral height over that ground): on the ground the rig's rest toe height stands
        # for it, as the rest hips height stands for stand_hips_y, so each foot keeps its own height from ankle to sole.
        self.toe = {side: (si[word+'ToeBase'], ret.neutral[si[word+'ToeBase'], 1]-ret.neutral[sk['foot_indices'], 1].min())
                    for side, _, word in SIDES}
        self.calibration, self.reference_clip = 'bone-direction', None
        if stand and reference and style_retarget.same_skeleton(stand, sk):
            style_retarget.calibrate(self, stand, reference)
            self.calibration, self.reference_clip = 'reference-pose', reference['clip']
            ret.hips_from_rotation = True

    def bake(self, xyz, rot, contacts, foot_lock=True, strip_hips_drift=False, ground=False):
        """Returns Q (F,N,4), T (F,N,3) in the rig's RH frame and the per-clip report fields. ground: the rig's rest
        hips height stands for the source's standing hips height over its ground y=0, not for its frame-0 hips height."""
        r, ret = self.rig, self.ret
        rot, despiked = despike(rot, self.parents)
        if ground:
            xyz = xyz.copy(); xyz[..., 1] -= hover(xyz, self.feet, self.feet_y)[:, None]
        root = xyz[0, self.hips].copy()
        if ground: root[1] = self.stand_hips_y
        F = len(xyz); Q, T, worlds = ret.frames(xyz, rot, root)
        removed = 0.0
        if strip_hips_drift and F > 1:
            net = T[-1, r.hips, [0, 2]]-T[0, r.hips, [0, 2]]
            T[:, r.hips, [0, 2]] -= np.linspace(0, 1, F)[:, None]*net; removed = float(np.hypot(*net))
            worlds = r.fk(Q, T, self.leg['L']+self.leg['R'])
        intervals = {side: contact_intervals(contacts[:, self.ankle_column[side]]) for side in 'LR'}
        free = {side: worlds[:, self.leg[side][2], :3, 3] for side in 'LR'}
        overshoot = lock_ankles(r, Q, T, worlds, self.leg, intervals) if foot_lock else 0.0
        # The ankles hold their contacts and the floor; a wrist may leave the source's path where its arm swings too fast.
        legs = (self.leg['L'][:3], self.leg['R'][:3])
        hinge_limbs(r, Q, T, [h for h in self.hinges if h[0] in legs])
        hinge_limbs(r, Q, T, [h for h in self.hinges if h[0] not in legs], steady=True)
        if ground:
            # After the hinge pass: its swivel share follows the knee bend, which a lift changes. The second pass turns the
            # lifted knees back onto their hinges and leaves the hinged ones as they are.
            heights = {side: r.rest[self.leg[side][3], 1, 3]+ret.scale*(xyz[:, k, 1]-stand) for side, (k, stand) in self.toe.items()}
            overshoot = max(overshoot, ground_toes(r, Q, T, self.leg, heights))
            hinge_limbs(r, Q, T, [h for h in self.hinges if h[0] in (self.leg['L'][:3], self.leg['R'][:3])])
        spread_twists(r, self.twist, Q)
        feet = [self.leg[side][2] for side in 'LR']; ankles = r.fk(Q, T, feet)[:, feet][..., :3, 3]
        locked = dict(L=ankles[:, 0], R=ankles[:, 1])
        before = np.concatenate([ankle_speeds(free[side], intervals[side]) for side in 'LR'])
        after = np.concatenate([ankle_speeds(locked[side], intervals[side]) for side in 'LR'])
        return Q, T, dict(frames=F, contact_intervals={side: len(intervals[side]) for side in 'LR'},
            contact_ankle_speed_cm_s=dict(before_lock=summary(before), after_lock=summary(after)),
            solve_limb_overshoot_max_m=float(overshoot), twist_nodes=self.twist_nodes, despiked_frames=despiked,
            removed_travel_m=removed, finite=bool(np.isfinite(Q).all() and np.isfinite(T).all()))

