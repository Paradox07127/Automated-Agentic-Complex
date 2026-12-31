"""Retarget generated SOMA-30 motions onto an existing character's native rig; fingers and face keep their rest pose."""
import numpy as np
from character_library import need
from . import style_retarget
from .mmd import rotation
from .mmd.retarget import SIDES
from .mmd.rig_math import Retarget, bone, contact_intervals, spread_twists, swings, twists, units

KIND = 'generated-soma-retargeted-linear-samples'
DEFAULT_MODEL = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
BLEND_FRAMES = 3  # frames before and after a lock blended with the free trajectory
FPS = 30
HOVER_S = 1.2  # a jump keeps her off the ground for less
HOVER_BLUR_S = .2
BODY_M = .1  # a joint of her trunk or arms this near the ground lies on it
STAND_M, STAND_SPEED = .02, .5  # m over her lowest foot, m/s: a foot under both stands, as foot_lock.cpp's kPlanted and kSlow
SWING_SPEED = 1.  # m/s: no foot this fast stands
AIR_M = .06  # with her lowest foot higher than this, or rising or falling faster than STAND_SPEED, she is in the air
STEP_S = .2  # a step keeps a foot off the ground for longer
MEET_M = .12  # the most a foot is moved to stand where it does in her idle pose as a motion begins or ends
LEG_SHARE = .99  # of a leg's length: the farthest from her hip a foot stands
BLUR_S = .07  # sigma of what a correction of her feet moves her body, and lifts or lowers a foot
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
    """(xyz F×J×3, global rotations F×J×3×3) of one batch slot."""
    with np.load(path, allow_pickle=False) as data:
        need(int(data['fps']) == FPS, 'unsupported_motion_fps')
        xyz, rot = data['posed_joints'], data['global_rot_mats']
    need(xyz.ndim == 4 and xyz.shape[2:] == (joints, 3) and rot.shape == xyz.shape[:3]+(3, 3), 'invalid_motion_shape')
    need(0 <= slot < xyz.shape[0], 'motion_slot_out_of_range')
    need(2 <= xyz.shape[1] <= 180*FPS+1, 'motion_range_limit_180_seconds')
    xyz, rot = xyz[slot].astype(float), rot[slot].astype(float)
    need(np.isfinite(xyz).all() and np.isfinite(rot).all(), 'nonfinite_motion')
    return xyz, rot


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
    """Solve each leg in place so its ankle holds its `worlds` position at the first frame of each contact interval, keeping the
    foot's world rotation; returns the largest overshoot. legs: side -> (thigh, calf, foot, toe) nodes."""
    overshoot = 0.0
    for side, (th, ca, fo, to) in legs.items():
        schedule = lock_schedule(intervals[side], len(Q)); free = worlds[:, fo, :3, 3]
        weight = np.array([x for x, _ in schedule]); frames = np.flatnonzero(weight); first = [schedule[f][1][0] for f in frames]
        w = worlds[frames]; fwd = w[:, to, :3, 3]-w[:, fo, :3, 3]; fwd[:, 1] = 0
        goal = (1-weight[frames, None])*free[frames]+weight[frames, None]*free[first]
        # The free pose's bend off its own hip-ankle line: a goal far from the free ankle keeps the knee's side.
        knee = w[:, ca, :3, 3]-w[:, th, :3, 3]; line = units(free[frames]-w[:, th, :3, 3])
        hint = knee-np.sum(knee*line, -1, keepdims=True)*line+.05*units(fwd)
        overshoot = max(overshoot, rig.solve_limb_frames(Q, T, (th, ca, fo), goal, endR=rig.rotations(w[:, fo]), hints=hint, frames=frames).max(initial=0))
    return overshoot


def hover(xyz, feet, stand):
    """How far a motion stands above its ground per frame, metres, 0 where she is up for less than HOVER_S, as in a jump.
    feet: the foot joints, stand: their heights as she stands."""
    height = xyz[..., 1]-BODY_M; height[:, feet] = xyz[:, feet, 1]-stand
    up = np.maximum(height.min(1), 0); n = min(round(HOVER_S*FPS), len(up))
    # Outside the clip she stands: a run at either end is as long as it is within the clip.
    windows = lambda v: np.lib.stride_tricks.sliding_window_view(v, n)
    up = windows(np.pad(windows(up).min(1), n-1)).max(1)
    k = round(HOVER_BLUR_S*FPS/2)
    return np.minimum(np.convolve(np.pad(up, k, mode='edge'), np.full(2*k+1, 1/(2*k+1)), 'valid'), up)


def pivot_steps(ankle, toe):
    """The moves over the floor (F-1, ..., 3) of the point between ankle and toe (F, ..., 3) that moves least: a foot turns on it."""
    a, b = (np.diff(p, axis=0)*[1, 0, 1] for p in (ankle, toe)); d = b-a
    return a+np.clip(-np.sum(a*d, -1)/np.maximum(np.sum(d*d, -1), 1e-12), 0, 1)[..., None]*d


def spans(flags, gap):
    """[first, last] frames of the runs of flags (F,), those at most gap frames apart as one."""
    out = []
    for f in map(int, np.flatnonzero(flags)):
        if out and f-out[-1][1] <= gap: out[-1][1] = f
        else: out.append([f, f])
    return out


def stances(soles, stand):
    """Per foot the inclusive (first, last) frames of each time it stands. soles (F, 2, 2, 3): the ankle and toe of the left and the
    right foot, stand: their heights as she stands. While she is not in the air a foot stands, the slower of the low ones at least."""
    height = (soles[..., 1]-stand).min(2); floor = height.min(1); gap = round(STEP_S*FPS)
    faster = lambda v: FPS*np.maximum(np.concatenate([v[:1], v]), np.concatenate([v, v[-1:]]))  # of a frame's two steps
    air = (floor > AIR_M) | (faster(abs(np.diff(floor))) > STAND_SPEED)
    for first, last in spans(air, gap): air[first:last+1] = True
    speed = faster(np.linalg.norm(pivot_steps(soles[:, :, 0], soles[:, :, 1]), axis=-1))
    speed[(height > floor[:, None]+STAND_M) | air[:, None]] = np.inf
    stands = (speed < STAND_SPEED) | (speed == speed.min(1, keepdims=True)) & (speed < SWING_SPEED)
    return [[(first, last) for first, last in spans(column, gap) if last-first >= 2] for column in stands.T]


def held(ankle, toe, sole, runs, idle):
    """How far a foot goes from its free place (F, 3) to stand still on the floor through each of runs, and in between from one to
    the next: as far to one side of that place as to the other, but where she begins or ends at most MEET_M toward where it stands in
    her idle pose then. sole (F,): how high the free foot is over the floor; idle: those two places of its ankle or ()."""
    off = np.zeros((len(ankle), 3)); step = pivot_steps(ankle, toe); before = None
    for first, last in runs:
        way = np.concatenate([np.zeros((1, 3)), -np.cumsum(step[first:last], 0)]); gap = round(STEP_S*FPS)
        meets = [spot-ankle[f]-way[f-first] for f, spot, at_edge in zip((first, last), idle, (first <= gap, last >= len(ankle)-1-gap)) if at_edge]
        way += np.mean([d*min(1, MEET_M/max(np.hypot(d[0], d[2]), 1e-9)) for d in meets], 0) if meets else -(way.max(0)+way.min(0))/2
        way[:, 1] = -sole[first:last+1]; off[first:last+1] = way
        if before is None: off[:first] = way[0]
        else: off[before+1:first] = off[before]+style_retarget.smoothstep(np.arange(1, first-before)/(first-before))[:, None]*(way[0]-off[before])
        before = last; off[last+1:] = way[-1]
    off[:, 1] = style_retarget.gaussian(off[:, 1:2], BLUR_S*FPS)[:, 0]
    return off


def plant(rig, Q, T, worlds, legs, runs, idle):
    """Q and T in place: each foot stands still through its runs (stances) and keeps its world rotation; her body goes the mean way of
    both over the floor, and down where a leg would not reach; the legs give the rest. worlds: her free pose; idle: per foot held's; returns the largest overshoot."""
    at = lambda j: worlds[:, j, :3, 3]
    off = [held(at(fo), at(to), np.minimum(at(fo)[:, 1]-rig.rest[fo, 1, 3], at(to)[:, 1]-rig.rest[to, 1, 3]), r, spots)
           for (_, _, fo, to), r, spots in zip(legs.values(), runs, idle)]
    body = style_retarget.gaussian((off[0]+off[1])/2, BLUR_S*FPS)*[1, 0, 1]; down = np.zeros((len(Q), 1))
    for (th, ca, fo, _), way, r in zip(legs.values(), off, runs):
        length = LEG_SHARE*sum(np.linalg.norm(rig.rest[a, :3, 3]-rig.rest[b, :3, 3]) for a, b in ((th, ca), (ca, fo)))
        gap = at(th)+body-at(fo)-way; reach = np.sqrt(np.maximum(length**2-gap[:, 0]**2-gap[:, 2]**2, 0))
        for first, last in r: down[first:last+1] = np.maximum(down[first:last+1], (gap[:, 1]-reach)[first:last+1, None])
    body[:, 1] = -style_retarget.gaussian(down, BLUR_S*FPS)[:, 0]; T[:, rig.hips] += body
    overshoot = 0.0; lat = style_retarget.hip_frame(rig, worlds)[0]
    for (th, ca, fo, _), way in zip(legs.values(), off):
        overshoot = max(overshoot, rig.solve_limb_frames(Q, T, (th, ca, fo), at(fo)+way, endR=rig.rotations(worlds[:, fo]),
                                                         hints=style_retarget.knee_side(at(th), at(ca), at(fo), lat), frames=np.arange(len(Q))).max())
    return overshoot


def ground_toes(rig, Q, T, legs):
    """Lift each toe that stands below the floor to it, the ankle moving straight up; returns the largest overshoot."""
    overshoot = 0.0
    worlds = rig.fk(Q, T, sum(legs.values(), ()))
    for th, ca, fo, to in legs.values():
        lift = rig.rest[to, 1, 3]-worlds[:, to, 1, 3]; frames = np.flatnonzero(lift > 0); w = worlds[frames]
        goal = w[:, fo, :3, 3].copy(); goal[:, 1] += lift[frames]
        overshoot = max(overshoot, rig.solve_limb_frames(Q, T, (th, ca, fo), goal, endR=rig.rotations(w[:, fo]), frames=frames).max(initial=0))
    return overshoot


def hinge(rig, chain, forward, back):
    """(axis, rest bend, (c0, c1)) of the middle joint of chain (upper, lower, end nodes): the axis in the lower node's rest frame
    about which a positive turn swings the lower bone toward forward (back: away from it); the cos of the angle between the bones
    after a turn by x is c0 + c1 cos(rest bend + x)."""
    a, b, c = chain; u = units(rig.rest[b, :3, 3]-rig.rest[a, :3, 3]); w = units(rig.rest[c, :3, 3]-rig.rest[b, :3, 3])
    local = rig.restR[b].T@units(np.cross(forward, u) if back else np.cross(u, forward)); k = int(np.argmax(abs(local)))
    if abs(local[k]) >= np.cos(np.radians(HINGE_SNAP_DEG)): local = np.sign(local[k])*np.eye(3)[k]
    h = rig.restR[b]@local; uh, wh = u@h, w@h
    return local, float(np.arctan2(np.cross(u, w)@h, u@w-uh*wh)), (uh*wh, float(np.sqrt((1-uh*uh)*(1-wh*wh))))


def limb_hinges(rig):
    """hinge_limbs' (chain, hinge) of the left elbow and knee, then the right ones."""
    ids = rig.humanoid
    chain = lambda side, parts: tuple(ids[bone(side, x)] for x in parts)
    forward = sum(rig.rest[ids.get(bone(side, 'Toes'), ids[bone(side, 'Foot')]), :3, 3]-rig.rest[ids[bone(side, 'Foot')], :3, 3] for side in 'LR')
    forward = forward*[1, 0, 1] if np.linalg.norm(forward[[0, 2]]) > 1e-6 else np.array([0., 0, 1])
    return [(nodes, hinge(rig, nodes, forward, back)) for side in 'LR' for nodes, back in
            ((chain(side, ['UpperArm', 'LowerArm', 'Hand']), False), (chain(side, ['UpperLeg', 'LowerLeg', 'Foot']), True))]


def swivel_back(bend, swivel):
    """The swivel back (F, ...) radians of a limb bent by bend (F, ...) degrees, its joint off its place before by swivel (F, ...) radians."""
    target = style_retarget.smoothstep((HINGE_BACK_DEG[1]-np.degrees(abs(swivel)))/(HINGE_BACK_DEG[1]-HINGE_BACK_DEG[0]))
    step = np.radians(HINGE_SWIVEL_SPEED_DEG_S/FPS)/np.maximum(np.maximum(abs(swivel[1:]), abs(swivel[:-1])), 1e-9)
    forward, backward = target.copy(), target.copy()
    for f in range(1, len(target)): forward[f] = np.clip(target[f], forward[f-1]-step[f-1], forward[f-1]+step[f-1])
    for f in range(len(target)-2, -1, -1): backward[f] = np.clip(target[f], backward[f+1]-step[f], backward[f+1]+step[f])
    share = style_retarget.smoothstep((bend-HINGE_BEND_DEG[0])/(HINGE_BEND_DEG[1]-HINGE_BEND_DEG[0]))*np.minimum(forward, backward)
    swivel = swivel.copy()
    for f in range(1, len(swivel)):
        near = swivel[f-1]+(swivel[f]-swivel[f-1]+np.pi) % (2*np.pi)-np.pi
        swivel[f] = np.where((share[f-1] > 0) & (share[f] > 0), near, swivel[f])
    return share*swivel


def steady_turns(turn, step):
    runs = []
    for seq in (rotation.from_matrix(turn), rotation.from_matrix(turn[::-1])):
        for f in range(1, len(seq)):
            change = rotation.as_rotvec(rotation.compose(seq[f], rotation.inv(seq[f-1]))); size = np.linalg.norm(change)
            if size > step: seq[f] = rotation.compose(rotation.from_rotvec(change*step/size), seq[f-1])
        runs.append(seq)
    return rotation.as_matrix(rotation.slerp_quat(runs[0], runs[1][::-1], .5))


def hinge_angle(S, E, W, rest_bend, c0, c1):
    """(the turn about its hinge that gives a joint at E, between S and W (F, ..., 3), the bend it has there, the cos of that bend)."""
    l1, l2 = np.linalg.norm(E-S, axis=-1), np.linalg.norm(W-E, axis=-1)
    cos_bend = np.clip((np.sum((W-S)**2, -1)-l1*l1-l2*l2)/(2*l1*l2), -1, 1)
    return np.arccos(np.clip((cos_bend-c0)/c1, -1, 1))-rest_bend, cos_bend


def hinge_turn(S, E, W, end, cos_bend):
    """The turn (F, ..., 3, 3) about S that takes the limb's end from `end`, where its hinge has left it, back to W."""
    turn = swings(end-S, W-S); v = units(W-S)
    now, was = (p-np.sum(p*v, -1, keepdims=True)*v for p in (np.matvec(turn, E-S), E-S))
    swivel = np.arctan2(np.sum(rotation.cross(now, was)*v, -1), np.sum(now*was, -1))
    return rotation.as_matrix(rotation.from_rotvec(v*swivel_back(np.degrees(np.arccos(cos_bend)), swivel)[..., None]))@turn


def hinge_limbs(rig, Q, T, hinges, steady=False):
    """Per (chain, hinge(...)), Q in place: the lower node turns from rest only about its axis by the angle that keeps the bend; the
    upper node turns so the end node keeps its world position; the end node keeps its world rotation. steady caps the upper turn's
    change, the end node leaving its place where it would change faster."""
    for (a, b, c), (axis, rest_bend, (c0, c1)) in hinges:
        w = rig.fk(Q, T, [c]); S, E, W = (w[:, j, :3, 3] for j in (a, b, c)); upper, end = rig.rotations(w[:, [a, c]]).swapaxes(0, 1)
        angle, cos_bend = hinge_angle(S, E, W, rest_bend, c0, c1)
        Q[:, b] = rotation.compose(np.broadcast_to(rig.q0[b], Q[:, b].shape), rotation.from_rotvec(axis*angle[:, None]))
        turn = hinge_turn(S, E, W, rig.fk(Q, T, [c])[:, c, :3, 3], cos_bend)
        if steady: turn = steady_turns(turn, np.radians(HINGE_SWIVEL_SPEED_DEG_S/FPS))
        par = rig.parent[a]; Q[:, a] = rotation.from_matrix(np.linalg.inv(w[:, par, :3, :3])@turn@upper)
        par = rig.parent[c]; Q[:, c] = rotation.from_matrix(np.linalg.inv(rig.fk(Q, T, [par])[:, par, :3, :3])@end)


def despike(rot, parents):
    """(global rotations with each cluster of flip steps replaced by a slerp across it, the number of frames changed)."""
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


class SomaToRig:
    def __init__(self, rig, sk, stand=None, reference=None):
        self.rig = r = rig; self.ret = ret = Retarget(rig, sk); si = ret.si; ids = r.humanoid
        for side, _, word in SIDES:
            # SOMA's first hand child is the thumb tip; aim the hand at the middle fingertip, as the rig's hand aims at its middle finger.
            h = ids[bone(side, 'Hand')]
            ret.cal[h] = swings(r.rest[ids[bone(side, 'MiddleProximal')], :3, 3]-r.rest[h, :3, 3],
                               ret.C@(ret.neutral[si[word+'HandMiddleEnd']]-ret.neutral[si[word+'Hand']]))@r.restR[h]
        self.twist = twists(r)
        self.twist_nodes = sum(len(nodes) for _, _, nodes, _ in self.twist)
        self.leg = {side: tuple(ids[bone(side, x)] for x in ['UpperLeg', 'LowerLeg', 'Foot', 'Toes']) for side in 'LR'}
        self.hinges = limb_hinges(r)
        self.hips = si['Hips']; self.parents = sk['parents']
        self.stand_hips_y = ret.neutral[self.hips, 1]-ret.neutral[sk['foot_indices'], 1].min()
        self.soles = np.array([[si[word+'Foot'], si[word+'ToeBase']] for _, _, word in SIDES])
        self.soles_y = ret.neutral[self.soles, 1]-ret.neutral[self.soles, 1].min()
        self.calibration, self.reference_clip, self.hips_height = 'bone-direction', None, 1.  # of the source's
        if stand and reference and style_retarget.same_skeleton(stand, sk):
            style_retarget.calibrate(self, stand, reference)
            self.calibration, self.reference_clip = 'reference-pose', reference['clip']
            ret.hips_from_rotation = True
            self.hips_height += (reference['hips']-r.rest[r.hips, 1, 3])/(ret.scale*self.stand_hips_y)

    def bake(self, xyz, rot, strip_hips_drift=False, idle=((), ())):
        """Q (F,N,4), T (F,N,3) in the rig's RH frame and what was done: her feet's stances() among it. The rig's rest hips height
        stands for the source's standing hips height over its ground y=0. idle: plant's."""
        r, ret = self.rig, self.ret
        rot, despiked = despike(rot, self.parents)
        xyz = xyz.copy(); xyz[..., 1] -= hover(xyz, self.soles.ravel(), self.soles_y.ravel())[:, None]
        root = xyz[0, self.hips].copy(); root[1] = self.stand_hips_y
        xyz[:, self.hips, 1] *= self.hips_height
        F = len(xyz); Q, T, worlds = ret.frames(xyz, rot, root)
        removed = 0.0
        if strip_hips_drift and F > 1:
            net = T[-1, r.hips, [0, 2]]-T[0, r.hips, [0, 2]]
            T[:, r.hips, [0, 2]] -= np.linspace(0, 1, F)[:, None]*net; removed = float(np.hypot(*net))
            worlds = r.fk(Q, T, self.leg['L']+self.leg['R'])
        runs = stances(xyz[:, self.soles], self.soles_y)
        overshoot = plant(r, Q, T, worlds, self.leg, runs, idle)
        elbows, knees = self.hinges[::2], self.hinges[1::2]
        hinge_limbs(r, Q, T, knees)
        hinge_limbs(r, Q, T, elbows, steady=True)
        # After the hinge pass: its swivel share follows the knee bend, which a lift changes. The second pass turns the
        # lifted knees back onto their hinges and leaves the hinged ones as they are.
        overshoot = max(overshoot, ground_toes(r, Q, T, self.leg))
        hinge_limbs(r, Q, T, knees)
        spread_twists(r, self.twist, Q)
        return Q, T, dict(frames=F, stances=runs, solve_limb_overshoot_max_m=float(overshoot), twist_nodes=self.twist_nodes,
                          despiked_frames=despiked, removed_travel_m=removed, finite=bool(np.isfinite(Q).all() and np.isfinite(T).all()))
