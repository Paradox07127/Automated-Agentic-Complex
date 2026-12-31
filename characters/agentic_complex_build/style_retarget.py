"""Reference-pose calibration and per-kind IK corrections for generated SOMA-30 motion on a character's native rig: the motion
model's mean standing pose maps onto the character's own idle clip.

    python3 -m agentic_complex_build.style_retarget stand --skeleton skeleton.json --npz idle_s0.npz [...] --out stand.json
"""
import argparse
from importlib import resources
import json
from pathlib import Path
import re

import numpy as np
from character_library import read_json, write_json
from . import import_generated, secondary_fit
from .import_vmd import package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, spread_roll, twist_angle, units

STAND_SCHEMA = 'endfield-soma-stand-reference/v2'
STAND_FILE = 'stand_reference.json'
NEUTRAL_TOLERANCE = 1e-5  # metres; motion services on different devices report neutral joints a few 1e-8 apart
REFERENCE_STANCE = (1.0, 2.0)  # a reference clip's median ankle spread over hip-joint distance; outside it the idle is posed
# Tried when every idle base is outside REFERENCE_STANCE.
DIALOG_IDLE = re.compile(r'_dialog_state_idle(_loop)?$')
# Its first frame only: it starts in the dialog idle's pose (within 4.5 deg) and gestures after.
TALKHANDS_IDLE = re.compile(r'_dialog_virtual_single_idle_talkhands$')
NECK_PITCH_MAX_DEG = 14.0  # of a neck over an upright torso
UPRIGHT_TORSO_DEG = (12.0, 25.0)  # torso pitch over which the neck guard fades out, so a bow keeps its head tilt
NECK_GUARD_SHARE = 0.70  # of the excess the guard takes back
NECK_GUARD_MAX_CORR_DEG = 24.0
ARM_SPEED_CAP_DEG_S = 540.0  # faster swings throw the sleeve cloth out
ARM_FOLLOW_OMEGA = 25.0  # rad/s of the critically damped follower: it tracks motion under about 4 Hz
ARM_SUBSTEPS = 2  # per frame, keeping omega*dt well inside the explicit step's stable range
ARM_EXCURSION_KEEP = 0.85  # least share of a joint's excursion from its mean; under it the joint's cap is raised
ARM_CAP_RAISE = 1.25
ARM_CAP_RAISES = 5  # up to 3x, so a sharp short flick keeps most of its reach
# The follower replaces frames within ARM_SPEED_REACH_S of a joint turning faster than this share of its cap.
ARM_FAST_FRACTION = 0.8
ARM_SPEED_REACH_S = 0.2
# Collision capsule radii over the rig's own lengths: hip-joint distance, upper-arm joint distance, neck->head, forearm and
# hand->middle proximal.
WAIST_RADIUS_HIPW = 0.55
THIGH_RADIUS_HIPW = 0.45
CHEST_RADIUS_SHW = 0.55
HEAD_RADIUS = 1.0
FOREARM_RADIUS = 0.15
PALM_RADIUS = 0.35
CHEST_FORWARD_SHW = 0.15  # of the chest capsule's axis in front of the spine, over the upper-arm joint distance: the bust
CHEST_TOP = 0.35  # the chest capsule's end from the upper chest to the neck
# The head sphere's centre above and behind the head joint, in neck->head lengths.
HEAD_CENTRE = 0.9
HEAD_BACK = 0.25
CLEARANCE_MARGIN = 1.1  # push-out depth over the measured one, so the smoothed shoulder turn still clears the contact
CLEARANCE_SMOOTH_S = 0.15  # a push-out turn is held and smoothed over, either side of a contact
PUSH_ITERATIONS = 4  # turning one arm segment out can bring another sample into a capsule


def mean_rot(R):
    """Rotation nearest the mean of R (..., 3, 3) over axis 0."""
    u, _, vt = np.linalg.svd(R.mean(0)); m = u@vt
    if np.linalg.det(m) < 0: u[:, -1] *= -1; m = u@vt
    return m


def yaw_to(lat_now, lat_ref):
    """Rotations about +y taking each frame's horizontal lateral vector onto lat_ref's."""
    a = np.arctan2(lat_now[:, 2], lat_now[:, 0])-np.arctan2(lat_ref[2], lat_ref[0])
    c, s = np.cos(a), np.sin(a); H = np.zeros((len(a), 3, 3)); H[:, 1, 1] = 1
    H[:, 0, 0] = H[:, 2, 2] = c; H[:, 0, 2] = s; H[:, 2, 0] = -s
    return H


def smoothstep(x):
    x = np.clip(x, 0, 1)
    return x*x*(3-2*x)


def hip_frame(rig, world):
    """Per frame: the horizontal unit L->R Thigh axis, the hip centre and the hip-joint distance."""
    hl, hr = world[:, rig.humanoid['leftUpperLeg'], :3, 3], world[:, rig.humanoid['rightUpperLeg'], :3, 3]
    lat = hr-hl; lat[:, 1] = 0; lat /= np.linalg.norm(lat, axis=-1, keepdims=True)
    return lat, (hl+hr)/2, np.linalg.norm(hr-hl, axis=-1)


def stand_reference(skeleton_doc, npz_paths):
    """The motion model's mean standing pose: every SOMA joint's heading-normalised global rotation and the body basis."""
    sk = import_generated.check_skeleton(skeleton_doc); si = {n: i for i, n in enumerate(sk['names'])}
    neutral = np.array(sk['neutral_joints'], float); lat = neutral[si['RightLeg']]-neutral[si['LeftLeg']]; lat[1] = 0
    xs, Rs = [], []
    for path in npz_paths:
        x, R = import_generated.read_motion(path, 0, len(sk['names']))
        H = yaw_to(x[:, si['RightLeg']]-x[:, si['LeftLeg']], lat)
        xs.append(np.einsum('fij,fkj->fki', H, x)); Rs.append(H[:, None]@R)
    xs, Rs = np.concatenate(xs), np.concatenate(Rs)
    body = mean_rot(np.array([basis(x[si['RightLeg']]-x[si['LeftLeg']], x[si['Neck1']]-x[si['Hips']]) for x in xs]))
    return dict(schema=STAND_SCHEMA, model=import_generated.DEFAULT_MODEL,
                skeleton={k: sk[k] for k in ('names', 'parents', 'neutral_joints')},
                sources=[dict(file=Path(p).name) for p in npz_paths],
                rotations={name: mean_rot(Rs[:, k]).tolist() for k, name in enumerate(sk['names'])},
                body_basis=body.tolist())


def same_skeleton(stand, sk):
    """Whether sk has the stand reference's joints, parents and neutral joints within NEUTRAL_TOLERANCE."""
    ref = stand['skeleton']
    if ref['names'] != sk['names'] or ref['parents'] != sk['parents']: return False
    a, b = np.array(ref['neutral_joints'], float), np.array(sk['neutral_joints'], float)
    return a.shape == b.shape and np.abs(a-b).max() <= NEUTRAL_TOLERANCE


def load_stand():
    return json.loads(resources.files(__package__).joinpath(STAND_FILE).read_text(encoding='utf-8'))


def rig_reference(package):
    """package's mean idle pose in the rig's RH frame: dict(clip, rotations: node name -> 3x3, heading-normalised to the rest L->R
    Thigh axis, ankles: where the left and the right one stand, hips: how high hers are), or None without an idle clip of an ordinary stance."""
    rig_doc = package_rig(package)[0]
    humanoid = package_humanoid(package); rig = NativeRig(rig_doc, humanoid)
    archive = package.resolve(package.native_entry['actor_archive'])
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in rig_doc['nodes']], float)
    pack = package.resolve(package.native_entry['presentation'])
    bindings_path = package.root/'animation/motion-bindings.json'
    bindings = read_json(bindings_path) if bindings_path.exists() else {}
    wanted = bindings.get('idle_bases') or [bindings[k] for k in ('overview',) if k in bindings]
    clips = read_json(archive)['clips']; files = {c['name']: c['file'] for c in clips}
    # (clip name, first frame only) in the order tried.
    tries = ([(n, False) for n in wanted if n in files]+[(c['name'], False) for c in clips if DIALOG_IDLE.search(c['name'])]
             +[(c['name'], True) for c in clips if TALKHANDS_IDLE.search(c['name'])])
    # secondary_fit's body bones are Retarget's mapped bones with the pelvis in place of the hips.
    pelvis = secondary_fit.pack_pelvis(pack)
    nodes = [rig.hips]+[rig.ids[n] for n in secondary_fit.roles(rig_doc, humanoid, pelvis)[0]]
    lat_rest = rig.rest[rig.humanoid['rightUpperLeg'], :3, 3]-rig.rest[rig.humanoid['leftUpperLeg'], :3, 3]
    feet = [rig.humanoid[bone(side, 'Foot')] for side in 'LR']
    for name, first in tries:
        clip = read_json(package.root/files[name])
        times = np.linspace(0, clip['length'], max(2, int(round(clip['length']*import_generated.FPS))+1))
        if first: times = times[:1]
        pose = secondary_fit.sample_clip(package.root, clip, rest, times, list(range(rig.N)))
        world = rig.fk(*rig.unity_pose(pose[..., 3:7], pose[..., :3]))
        lat, _, hipw = hip_frame(rig, world)
        stance = np.abs(np.sum((world[:, feet[1], :3, 3]-world[:, feet[0], :3, 3])*lat, -1))/hipw
        if not REFERENCE_STANCE[0] <= np.median(stance) <= REFERENCE_STANCE[1]: continue
        H = yaw_to(lat, lat_rest); R = rig.rotations(world)
        return dict(clip=name, rotations={rig.nodes[j]['name']: mean_rot(H@R[:, j]).tolist() for j in nodes},
                    ankles=np.median(world[:, feet][..., :3, 3], 0).tolist(), hips=float(np.median(world[:, rig.hips, 1, 3])))
    return None


def calibrate(convert, stand, reference):
    """Point a SomaToRig's calibration at the reference poses: the stand pose retargets to the rig's idle pose."""
    ret, rig = convert.ret, convert.rig; C = ret.C
    Rs = {ret.si[n]: np.array(m, float) for n, m in stand['rotations'].items()}
    Rr = {rig.ids[n]: np.array(m, float) for n, m in reference['rotations'].items() if n in rig.ids}
    for j, k in ret.mapping.items(): ret.cal[j] = (C@Rs[k]@C.T).T@Rr[j]
    ret.root_cal = (C@np.array(stand['body_basis'], float)@ret.sb.T@C.T).T@Rr[rig.hips]


def knee_side(hip, knee, ankle, lat):
    """The way (F, 3) a knee bends off its own hip-ankle line, forward for a straight leg: a hint for a goal far from the ankle.
    lat: hip_frame's; the toes of a foot off the floor may point back."""
    bend = knee-hip; line = units(ankle-hip)
    return bend-np.sum(bend*line, -1, keepdims=True)*line+.05*np.cross([0., 1, 0], lat)


def narrow_stance(rig, Q, T, stances, target, max_shift):
    """A copy of Q with each planted foot moved toward the midline so its ankle sits at most target/2 hip widths from the hip
    centre: one shift of at most max_shift metres per stance, eased between them. stances: import_generated.stances'."""
    Q = Q.copy(); ids = rig.humanoid; F = len(Q)
    world = rig.fk(Q, T, [ids[bone(side, n)] for side in 'LR' for n in ('UpperLeg', 'LowerLeg', 'Foot')])
    lat, centre, hipw = hip_frame(rig, world)
    for side, runs in zip('LR', stances):
        th, ca, fo = (ids[bone(side, n)] for n in ('UpperLeg', 'LowerLeg', 'Foot'))
        keys = []
        for first, last in runs:
            m = (first+last)//2; d = (world[m, fo, :3, 3]-centre[m])@lat[m]
            keys.append((first, last, -np.sign(d)*min(max(abs(d)-target/2*hipw[m], 0), max_shift)*lat[m]))
        if not keys: continue
        shift = np.repeat(keys[0][2][None], F, 0)
        for (_, last, a), (first, _, b) in zip(keys, keys[1:]):
            shift += smoothstep((np.arange(F)-last)/(first-last))[:, None]*(b-a)
        frames = np.flatnonzero(shift.any(-1)); w = world[frames]
        rig.solve_limb_frames(Q, T, (th, ca, fo), w[:, fo, :3, 3]+shift[frames], endR=rig.rotations(w[:, fo]),
                              hints=knee_side(*(w[:, j, :3, 3] for j in (th, ca, fo)), lat[frames]), frames=frames)
    return Q


def upright_neck_guard(rig, Q, T):
    """Q with the neck of an upright torso turned back where it slouches forward past NECK_PITCH_MAX_DEG."""
    ids = rig.humanoid
    chest, neck, head = ids['upperChest'], ids['neck'], ids['head']
    world = rig.fk(Q, T)
    lat, _, _ = hip_frame(rig, world)
    fwd = np.cross([0.0, 1.0, 0.0], lat)
    pitch = lambda v: np.degrees(np.arctan2((v * fwd).sum(-1), v[:, 1]))
    torso_pitch = pitch(world[:, neck, :3, 3] - world[:, chest, :3, 3])
    neck_pitch = pitch(world[:, head, :3, 3] - world[:, neck, :3, 3])
    upright = 1.0 - smoothstep((torso_pitch - UPRIGHT_TORSO_DEG[0]) / (UPRIGHT_TORSO_DEG[1] - UPRIGHT_TORSO_DEG[0]))
    back = np.minimum(np.maximum(neck_pitch - NECK_PITCH_MAX_DEG, 0.0) * NECK_GUARD_SHARE * upright, NECK_GUARD_MAX_CORR_DEG)
    if back.max() < 0.25:
        return Q
    pad = np.pad(back, 1, mode='edge')
    back = 0.25 * pad[:-2] + 0.5 * pad[1:-1] + 0.25 * pad[2:]
    Q = Q.copy()
    for f in np.flatnonzero(back >= 0.1):
        # In RH with lat = L->R, rotating +up about +lat tilts it back.
        delta = rotation.as_matrix(rotation.from_rotvec(lat[f] * np.radians(back[f])))
        P = rig.rotations(world[f, rig.parent[neck]])
        Q[f, neck] = rotation.from_matrix(P.T @ delta @ P @ rotation.as_matrix(Q[f, neck]))
    return Q


def _turn(P, rotvec, q):
    """Local quaternions q (F, 4) whose world rotation, under parent world rotations P (F, 3, 3), is turned by the world
    rotation vectors rotvec (F, 3)."""
    return rotation.compose(rotation.from_rotvec(np.einsum('fji,fj->fi', P, rotvec)), q)


def _windows(x, radius):
    """x (F, ...) shifted by each of -radius..radius frames, edges held."""
    pad = np.pad(x, ((radius, radius),)+((0, 0),)*(x.ndim-1), mode='edge')
    return [pad[i:i+len(x)] for i in range(2*radius+1)]


def gaussian(x, sigma):
    """x (F, ...) smoothed over frames by a gaussian of sigma frames, edges held."""
    r = int(np.ceil(3*sigma)); k = np.exp(-.5*(np.arange(-r, r+1)/sigma)**2); k /= k.sum()
    return sum(w*part for w, part in zip(k, _windows(x, r)))


class _Body:
    """The rig's upper body ids and the capsules of its trunk, thighs, head and arms."""
    def __init__(self, rig):
        ids = rig.humanoid; self.rig = rig
        self.hips, self.chest, self.top, self.neck, self.head = (ids[n] for n in ('hips', 'chest', 'upperChest', 'neck', 'head'))
        self.arms = {side: [ids[bone(side, n)] for n in ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'MiddleProximal')]
                     for side in 'LR'}
        self.thighs = [[ids[bone(side, n)] for n in ('UpperLeg', 'LowerLeg')] for side in 'LR']
        self.nodes = [self.hips, self.chest, self.top, self.neck, self.head]+sum(self.arms.values(), [])+sum(self.thighs, [])
        self.filled = list(dict.fromkeys(k for j in self.nodes for k in rig.chain(j)))
        rest = rig.rest[:, :3, 3]; length = lambda a, b: float(np.linalg.norm(rest[a]-rest[b]))
        L, R = self.arms['L'], self.arms['R']
        hipw = length(*[thigh[0] for thigh in self.thighs]); shw = length(L[1], R[1])
        self.r_waist, self.r_thigh, self.r_chest = WAIST_RADIUS_HIPW*hipw, THIGH_RADIUS_HIPW*hipw, CHEST_RADIUS_SHW*shw
        self.chest_forward = CHEST_FORWARD_SHW*shw
        self.head_len = length(self.neck, self.head); self.r_head = HEAD_RADIUS*self.head_len
        self.r_fore, self.r_palm = FOREARM_RADIUS*length(L[2], L[3]), PALM_RADIUS*length(L[3], L[4])

    def world(self, Q, T):
        """World transforms and unscaled world rotations of self.nodes and their ancestors; other rows are zero."""
        W = self.rig.fk(Q, T, self.nodes); R = np.zeros(W.shape[:-2]+(3, 3))
        R[..., self.filled, :, :] = self.rig.rotations(W[..., self.filled, :, :])
        return W, R


def _arm_speed_limit(body, Q, fps):
    """Hold each arm joint's rotation under ARM_SPEED_CAP_DEG_S: a faster joint follows its own motion through a speed-capped
    critically damped follower run forward and backward."""
    joints = [j for side in 'LR' for j in body.arms[side][:4]]
    q = Q[:, joints].copy()
    for f in range(1, len(q)):
        q[f] *= np.where(np.sum(q[f]*q[f-1], -1) < 0, -1, 1)[:, None]
    ref = q.sum(0); ref /= np.linalg.norm(ref, axis=-1, keepdims=True)
    x = secondary_fit.unwrap(rotation.as_rotvec(rotation.compose(rotation.inv(ref)[None], q)))
    speed = np.degrees(np.linalg.norm(np.diff(x, axis=0), axis=-1))*fps
    caps = np.full(len(joints), ARM_SPEED_CAP_DEG_S)
    fast = speed.max(0) > caps
    if not fast.any() or len(q) < 3: return Q
    x, speed, caps, joints = x[:, fast], speed[:, fast], caps[fast], [j for j, k in zip(joints, fast) if k]
    excursion = np.linalg.norm(x-x.mean(0), axis=-1).max(0)
    dt = 1/fps/ARM_SUBSTEPS; w = ARM_FOLLOW_OMEGA
    for _ in range(ARM_CAP_RAISES):
        limit = np.radians(caps)[:, None]
        # Forward and backward runs side by side: (F, 2, J, 3).
        seq = np.stack([x, x[::-1]], 1); p, v = seq[0].copy(), np.zeros_like(seq[0]); out = [p]
        for goal in seq[1:]:
            for _ in range(ARM_SUBSTEPS):
                v = v+(w*w*(goal-p)-2*w*v)*dt
                v *= np.minimum(1, limit/np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)); p = p+v*dt
            out.append(p)
        out = np.stack(out); y = (out[:, 0]+out[::-1, 1])/2
        kept = np.linalg.norm(y-y.mean(0), axis=-1).max(0)/np.maximum(excursion, 1e-9)
        if (kept >= ARM_EXCURSION_KEEP).all(): break
        caps = np.where(kept < ARM_EXCURSION_KEEP, caps*ARM_CAP_RAISE, caps)
    over = np.concatenate([speed, speed[-1:]]) > ARM_FAST_FRACTION*caps
    mask = np.clip(gaussian(np.max(_windows(over.astype(float), int(round(ARM_SPEED_REACH_S*fps))), 0), ARM_SPEED_REACH_S*fps/3), 0, 1)
    y = x+mask[..., None]*(y-x); Q = Q.copy()
    for k, (j, r) in enumerate(zip(joints, ref[fast])):
        rows = mask[:, k] > 0; Q[rows, j] = rotation.compose(r, rotation.from_rotvec(y[rows, k]))
    return Q


def segment_closest(p, a, b):
    """The closest points to p (..., 3) on segments a->b (..., 3)."""
    ab = b-a; u = np.clip(np.sum((p-a)*ab, -1)/np.maximum(np.sum(ab*ab, -1), 1e-12), 0, 1)
    return a+u[..., None]*ab


def _arm_push_out(body, Q, T, fps):
    """Turn each upper arm about its shoulder so the forearm and palm leave the waist, chest, thigh and head capsules; the
    turn is held and smoothed over CLEARANCE_SMOOTH_S so a contact does not pop."""
    rig = body.rig
    for _ in range(PUSH_ITERATIONS):
        W, R = body.world(Q, T); fwd = np.cross([0., 1, 0], hip_frame(rig, W)[0])
        pos = lambda j: W[:, j, :3, 3]
        hips, chest = pos(body.hips), pos(body.chest)
        top = pos(body.top)+CHEST_TOP*(pos(body.neck)-pos(body.top))
        ahead = body.chest_forward*fwd; head = pos(body.head)+HEAD_CENTRE*(pos(body.head)-pos(body.neck))-HEAD_BACK*body.head_len*fwd
        moved = False
        for side in 'LR':
            _, ua, la, ha, mid = body.arms[side]; s = pos(ua); palm = pos(ha)+.5*(pos(mid)-pos(ha))
            push = np.zeros((len(Q), 3)); lever = np.zeros((len(Q), 3))
            samples = [(pos(la)+k*(pos(ha)-pos(la)), body.r_fore, False) for k in np.linspace(0, 1, 5)]+[(palm, body.r_palm, True)]
            for p, r, is_palm in samples:
                near = [(segment_closest(p, hips, chest), body.r_waist), (segment_closest(p, chest+ahead, top+ahead), body.r_chest)]
                near += [(segment_closest(p, pos(hip), pos(knee)), body.r_thigh) for hip, knee in body.thighs]
                for c, radius in near+([(head, body.r_head)] if is_palm else []):
                    d = p-c; dist = np.linalg.norm(d, axis=-1); depth = radius+r-dist
                    deeper = depth*CLEARANCE_MARGIN > np.linalg.norm(push, axis=-1)
                    push = np.where(deeper[:, None], units(d)*(depth*CLEARANCE_MARGIN)[:, None], push)
                    lever = np.where(deeper[:, None], p-s, lever)
            hit = np.linalg.norm(push, axis=-1) > 1e-4
            if not hit.any(): continue
            # The shoulder turn that carries the deepest sample out along its push.
            turn = np.zeros((len(Q), 3)); a, b = lever[hit], lever[hit]+push[hit]
            axis = np.cross(a, b); ang = np.arctan2(np.linalg.norm(axis, axis=-1), np.sum(a*b, -1))
            turn[hit] = units(axis)*ang[:, None]
            # Each frame holds the largest turn within CLEARANCE_SMOOTH_S, direction and all: a held size laid on the smoothed
            # direction flips with it where that turn passes near zero.
            n = int(round(CLEARANCE_SMOOTH_S*fps)); size = np.linalg.norm(turn, axis=-1)
            held = np.clip(np.argmax(_windows(size, n), 0)+np.arange(len(Q))-n, 0, len(Q)-1)
            turn = gaussian(turn[held], CLEARANCE_SMOOTH_S*fps/3); size = np.linalg.norm(turn, axis=-1)
            frames = np.flatnonzero(size > 1e-4)
            Q[frames, ua] = _turn(R[frames, rig.parent[ua]], turn[frames], Q[frames, ua]); moved = True
        if not moved: break
    return Q


def respread_twists(before, Q, rig, twist):
    """Turn each twist node by its share of the change of its segment's roll between before and Q, in place."""
    for u, E, nodes, shares in twist:
        roll = lambda q: twist_angle(rotation.compose(q[:, E], rotation.inv(rig.q0[E])), u)
        spread_roll(nodes, shares, np.unwrap(np.angle(np.exp(1j*(roll(Q)-roll(before))))), Q)


def free_arms(rig, Q, T, fps, twist):
    """The copy of a perform clip's Q whose arms stay out of her body and under ARM_SPEED_CAP_DEG_S; twist: SomaToRig.twist,
    whose nodes follow the arms' roll."""
    body = _Body(rig); before = Q
    Q = _arm_speed_limit(body, Q, fps)
    Q = _arm_push_out(body, Q.copy(), T, fps)
    # The push-out's turns are not speed-capped; capping again keeps the speed limit the last change to the arms.
    Q = _arm_speed_limit(body, Q, fps)
    respread_twists(before, Q, rig, twist)
    return Q


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    stand = sub.add_parser('stand', help="write the motion model's mean standing pose")
    stand.add_argument('--skeleton', type=Path, required=True)
    stand.add_argument('--npz', type=Path, nargs='+', required=True, help='standing samples, slot 0 of each')
    stand.add_argument('--out', type=Path, required=True)
    a = p.parse_args()
    write_json(a.out, stand_reference(read_json(a.skeleton), a.npz))


if __name__ == '__main__': main()
