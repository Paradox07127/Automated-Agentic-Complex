"""Reference-pose calibration and per-kind IK corrections for generated SOMA-30 motion on a character's native rig.

The bone-direction calibration carries SOMA's neutral posture (forward spine and neck, flat feet) onto the rig. The
reference-pose calibration instead maps the motion model's mean standing pose onto the character's own idle clip.

    python3 -m agentic_complex_build.style_retarget stand --skeleton skeleton.json --npz idle_s0.npz [...] --out stand.json
"""
import argparse
from importlib import resources
import json
from pathlib import Path
import re

import numpy as np
from character_library import read_json, write_json
from .common import sha256_file
from . import import_generated, secondary_fit
from .import_vmd import package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, twist_angle, unit, units

STAND_SCHEMA = 'endfield-soma-stand-reference/v2'
STAND_FILE = 'stand_reference.json'
# Metres; motion services on different devices report neutral joints a few 1e-8 apart.
NEUTRAL_TOLERANCE = 1e-5
# A reference clip's median ankle spread over hip-joint distance; outside it the idle is a posed (feet together) stance.
REFERENCE_STANCE = (1.0, 2.0)
# Tried in archive order when every idle base is outside REFERENCE_STANCE: the dialog idle stands in an ordinary stance.
DIALOG_IDLE = re.compile(r'_dialog_state_idle(_loop)?$')
# Last, its first frame only: the talking-hands idle starts in the dialog idle's pose (within 4.5 deg) and gestures after.
TALKHANDS_IDLE = re.compile(r'_dialog_virtual_single_idle_talkhands$')
# rig_reference's cache file suffix; a new rule takes a new one so an older rule's null is not read.
REFERENCE_CACHE = '.reference-v2.json'
# Seated knee gap over hip width: the authored seated clips' medians are 0.51-0.62.
SIT_KNEE = 0.6
# Turning ankle spread over hip width: the authored turn clips' medians are 1.41-1.45.
TURN_STANCE = 1.45
# Walking and standing ankle spread targets over hip width for stylized anime female proportions.
WALK_STANCE = 1.40
STAND_STANCE = 1.55
# Upright neck forward-pitch guard (degrees): keeps walk/sit/stand from slouching forward while preserving intentional bows.
NECK_PITCH_MAX_DEG = 14.0
UPRIGHT_TORSO_MAX_DEG = 25.0
NECK_GUARD_MAX_CORR_DEG = 24.0
SWIVEL_MAX_DEG = 40.0
# Thigh angle from straight down (degrees) over which knee_swivel's weight ramps from 0 to 1.
SEATED_THIGH_DEG = (20.0, 50.0)
# anime_shape. Degrees of hips->neck forward pitch over the stand pose's a bow's peak approaches: a polite anime bow.
TORSO_PITCH_LIMIT_DEG = 38.0
# Degrees of torso pitch kept as generated; a larger peak scales its whole bow down toward the limit.
TORSO_PITCH_KNEE_DEG = 25.0
# Seconds either side of a frame whose largest pitch sets its scale, so one bow scales as a whole.
TORSO_PEAK_WINDOW_S = 0.75
# Passes of the torso turn: the spine joints pivot above the hips, so one pass undershoots.
TORSO_ITERATIONS = 3
# Upper-arm elevation from hanging (degrees) over which the elbow rule ramps from off to full.
ELBOW_RAISE_DEG = (35.0, 55.0)
# Least elbow flexion (degrees) of a fully raised arm: an anime wave's bent elbow.
ELBOW_MIN_FLEX_DEG = 75.0
# Degrees of elbow flexion the added bend never passes: the forearm would fold onto the upper arm.
ELBOW_MAX_FLEX_DEG = 140.0
# Seconds either side over which a flexion deficit is held, so the added bend is an envelope under a wave's swing.
ELBOW_HOLD_S = 0.3
# Backward and outward over downward shares of a straight raised arm's elbow hint: down and back, where a raised arm never points.
ELBOW_HINT_BACK = 0.6
ELBOW_HINT_OUT = 0.3
# Elbow flexion (degrees) over which the arm's own bend plane takes over from that hint.
ELBOW_OWN_PLANE_DEG = (10.0, 40.0)
# Degrees a frame the added bend's plane may turn about the reach (240 deg/s at 30 fps), and the length of the wish's
# part across the reach under which that turn shrinks in proportion (the wish then says little about the plane).
ELBOW_PLANE_TURN_DEG = 8.0
ELBOW_PLANE_SURE = 0.3
# Fraction of the hand's sideways offset from the upper chest removed at the full elbow rule.
ELBOW_CENTRE_PULL = 0.3
# Seconds of each end's ease to the stand pose, extended for a far end at ENDS_RETURN_DEG_S up to ENDS_MAX_FRACTION of the clip.
ENDS_EASE_S = 0.25
ENDS_MAX_FRACTION = 0.15
# Degrees per second the farthest upper-body joint travels on average over a stretched ease; a held gesture lowers without a snap.
ENDS_RETURN_DEG_S = 160.0
# Pelvis height above the lower ankle, over the stand pose's, under which an end is a held low pose (sit, kneel, lie).
LOW_POSE_PELVIS = 0.8
# Degrees per second an arm joint's local rotation may turn; faster swings throw the sleeve cloth out.
ARM_SPEED_CAP_DEG_S = 540.0
# rad/s of the critically damped follower: it tracks motion under about 4 Hz within a few frames.
ARM_FOLLOW_OMEGA = 25.0
# Follower steps per frame, keeping omega*dt well inside the explicit step's stable range.
ARM_SUBSTEPS = 2
# Least fraction of each arm joint's excursion from its mean the speed limit keeps; under it the joint's cap is raised.
ARM_EXCURSION_KEEP = 0.85
# Factor and most times a joint's cap is raised: up to 3x, so a sharp short flick keeps most of its reach.
ARM_CAP_RAISE = 1.25
ARM_CAP_RAISES = 5
# The follower replaces frames within ARM_SPEED_REACH_S seconds of a joint turning faster than this fraction of its cap.
ARM_FAST_FRACTION = 0.8
ARM_SPEED_REACH_S = 0.2
# Collision capsule radii as fractions of the rig's own lengths: waist of the hip-joint distance, chest of the upper-arm
# joint distance, head of the neck->head length, forearm of its length, palm of the hand->middle proximal length.
WAIST_RADIUS_HIPW = 0.55
CHEST_RADIUS_SHW = 0.55
HEAD_RADIUS = 1.0
FOREARM_RADIUS = 0.15
PALM_RADIUS = 0.35
# The chest capsule's axis lies this fraction of the upper-arm joint distance in front of the spine: the bust.
CHEST_FORWARD_SHW = 0.15
# The chest capsule ends this fraction of the way from the upper chest to the neck, leaving the collar and chin to the hands.
CHEST_TOP = 0.35
# The head sphere's centre: this many neck->head lengths above the head joint and HEAD_BACK of one behind it (the face is flatter than the hair).
HEAD_CENTRE = 0.9
HEAD_BACK = 0.25
# Push-out depth over the measured one, so the smoothed shoulder turn still clears the contact.
CLEARANCE_MARGIN = 1.1
# Seconds a push-out turn is held and smoothed either side of a contact.
CLEARANCE_SMOOTH_S = 0.15
# Push-out passes: turning one arm segment out can bring another sample into a capsule.
PUSH_ITERATIONS = 2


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


def world_rotations(world):
    return world[..., :3, :3]/np.linalg.norm(world[..., :3, :3], axis=-2, keepdims=True)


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
        x, R, _ = import_generated.read_motion(path, 0, len(sk['names']))
        H = yaw_to(x[:, si['RightLeg']]-x[:, si['LeftLeg']], lat)
        xs.append(np.einsum('fij,fkj->fki', H, x)); Rs.append(H[:, None]@R)
    xs, Rs = np.concatenate(xs), np.concatenate(Rs)
    body = mean_rot(np.array([basis(x[si['RightLeg']]-x[si['LeftLeg']], x[si['Neck1']]-x[si['Hips']]) for x in xs]))
    return dict(schema=STAND_SCHEMA, model=import_generated.DEFAULT_MODEL,
                skeleton={k: sk[k] for k in ('names', 'parents', 'neutral_joints')},
                sources=[dict(file=Path(p).name, sha256=sha256_file(p)) for p in npz_paths],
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
    """The character's mean idle pose in the rig's RH frame, heading-normalised to the rest L->R Thigh axis:
    dict(clip, rotations: node name -> 3x3), or None without an idle clip of an ordinary stance. package: a
    character_library Package. The declared idle bases come first, then DIALOG_IDLE and TALKHANDS_IDLE's first frame."""
    rig_doc = package_rig(package)[0]
    humanoid = package_humanoid(package); rig = NativeRig(rig_doc, humanoid)
    archive = package.resolve(package.native_entry['actor_archive'])
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in rig_doc['nodes']], float)
    pack = package.resolve(package.native_entry['presentation'])
    # The package's declared idle bases; a package without motion-bindings.json (the importer's fixtures) has none.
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
        # Unity -> RH is NativeRig's mirrorX boundary.
        world = rig.fk(pose[..., 3:7]*[1, -1, -1, 1], pose[..., :3]*[-1, 1, 1])
        lat, _, hipw = hip_frame(rig, world)
        stance = np.abs(np.sum((world[:, feet[1], :3, 3]-world[:, feet[0], :3, 3])*lat, -1))/hipw
        if not REFERENCE_STANCE[0] <= np.median(stance) <= REFERENCE_STANCE[1]: continue
        H = yaw_to(lat, lat_rest); R = world_rotations(world)
        return dict(clip=name, rotations={rig.nodes[j]['name']: mean_rot(H@R[:, j]).tolist() for j in nodes})
    return None


def load_reference(package, cache_dir):
    """rig_reference of package (None without one), cached in cache_dir; writing it removes the character's other
    reference caches."""
    cache = Path(cache_dir)
    path = cache/(secondary_fit.cache_stem(package)+REFERENCE_CACHE)
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        write_json(path, rig_reference(package))
        for old in [*cache.glob(package.id+'@*.reference.json'), *cache.glob(package.id+'@*'+REFERENCE_CACHE)]:
            if old != path:
                old.unlink(missing_ok=True)
    return read_json(path)


def calibrate(convert, stand, reference):
    """Point a SomaToRig's calibration at the reference poses: the stand pose retargets to the rig's idle pose."""
    ret, rig = convert.ret, convert.rig; C = ret.C
    Rs = {ret.si[n]: np.array(m, float) for n, m in stand['rotations'].items()}
    Rr = {rig.ids[n]: np.array(m, float) for n, m in reference['rotations'].items() if n in rig.ids}
    for j, k in ret.mapping.items(): ret.cal[j] = (C@Rs[k]@C.T).T@Rr[j]
    ret.root_cal = (C@np.array(stand['body_basis'], float)@ret.sb.T@C.T).T@Rr[rig.hips]


def knee_swivel(rig, Q, T, target):
    """Rotate each seated leg about its hip->ankle axis so the knees' lateral gap narrows toward target hip widths.
    The weight follows the thigh's angle from straight down, so standing frames stay unchanged. Ankle positions and
    foot world rotations are kept. Q, T: (F, N, 4/3) RH local; returns the edited copy of Q."""
    Q = Q.copy(); ids = rig.humanoid; limit = np.radians(SWIVEL_MAX_DEG)
    world = rig.fk(Q, T); lat, centre, hipw = hip_frame(rig, world)
    for side, sign in (('L', -1), ('R', 1)):
        th, ca, fo = (ids[bone(side, n)] for n in ('UpperLeg', 'LowerLeg', 'Foot')); prev = 0.0
        for f in range(len(Q)):
            h, k, a = (world[f, j, :3, 3] for j in (th, ca, fo))
            down = np.degrees(np.arccos(np.clip(-unit(k-h)[1], -1, 1)))
            weight = smoothstep((down-SEATED_THIGH_DEG[0])/(SEATED_THIGH_DEG[1]-SEATED_THIGH_DEG[0]))
            u = unit(a-h); o = (k-h)-((k-h)@u)*u; v = np.cross(u, o)
            # The knee's outward lateral offset after a turn by theta about u: c0 + A cos(theta) + B sin(theta).
            c0 = sign*((h+((k-h)@u)*u-centre[f])@lat[f]); A, B = sign*(o@lat[f]), sign*(v@lat[f])
            now, radius = c0+A, np.hypot(A, B)
            if weight == 0 or now <= target/2*hipw[f] or radius < 1e-9: prev = 0.0; continue
            goal = now-weight*(now-target/2*hipw[f])
            base = np.arctan2(B, A); d = np.arccos(np.clip((goal-c0)/radius, -1, 1))
            theta = min((base+d, base-d), key=lambda x: abs(np.angle(np.exp(1j*(x-prev)))))
            theta = float(np.clip(np.angle(np.exp(1j*theta)), -limit, limit)); prev = theta
            turn = rotation.as_matrix(rotation.from_rotvec(u*theta))
            P = world_rotations(world[f, rig.parent[th]]); thigh = P.T@turn@P@rotation.as_matrix(Q[f, th])
            Q[f, th] = rotation.from_matrix(thigh)
            Q[f, fo] = rotation.from_matrix((P@thigh@rotation.as_matrix(Q[f, ca])).T@world_rotations(world[f, fo]))
    return Q


def narrow_stance(rig, Q, T, contacts, ankle_column, target, max_shift=0.10):
    """Move each planted foot toward the midline so its ankle sits at most target/2 hip widths from the hip centre.
    One horizontal shift per contact interval, measured at its middle frame and capped at max_shift metres;
    smoothstep between intervals, held before the first and after the last. Q, T: (F, N, 4/3) RH local; returns the
    edited copy of Q."""
    Q = Q.copy(); ids = rig.humanoid; F = len(Q)
    world = rig.fk(Q, T, [ids[bone(side, n)] for side in 'LR' for n in ('UpperLeg', 'LowerLeg', 'Foot', 'Toes')])
    lat, centre, hipw = hip_frame(rig, world)
    for side in 'LR':
        th, ca, fo, to = (ids[bone(side, n)] for n in ('UpperLeg', 'LowerLeg', 'Foot', 'Toes'))
        keys = []
        for first, last in import_generated.contact_intervals(contacts[:, ankle_column[side]]):
            m = (first+last)//2; d = (world[m, fo, :3, 3]-centre[m])@lat[m]
            keys.append((first, last, -np.sign(d)*min(max(abs(d)-target/2*hipw[m], 0), max_shift)*lat[m]))
        if not keys: continue
        shift = np.repeat(keys[0][2][None], F, 0)
        for (_, last, a), (first, _, b) in zip(keys, keys[1:]):
            shift += smoothstep((np.arange(F)-last)/(first-last))[:, None]*(b-a)
        frames = np.flatnonzero(shift.any(-1)); w = world[frames]; fwd = w[:, to, :3, 3]-w[:, fo, :3, 3]; fwd[:, 1] = 0
        rig.solve_limb_frames(Q, T, (th, ca, fo), w[:, fo, :3, 3]+shift[frames], endR=rig.rotations(w[:, fo]),
                              hints=(w[:, ca, :3, 3]-w[:, th, :3, 3])+.05*units(fwd), frames=frames)
    return Q


def upright_neck_guard(rig, Q, T, max_neck_deg=NECK_PITCH_MAX_DEG, blend=0.70):
    """Reduce excessive forward neck slouch during upright/seated motions while leaving intentional bows intact.
    Rotates the neck (and softly the head) back about the hip lateral axis whenever upper-back pitch stays under
    UPRIGHT_TORSO_MAX_DEG and neck forward pitch exceeds max_neck_deg. Returns an edited copy of Q."""
    ids = rig.humanoid
    if not ({'neck', 'head'} <= set(ids)) or not (('upperChest' in ids) or ('chest' in ids)):
        return Q
    chest_j = ids['upperChest'] if 'upperChest' in ids else ids['chest']
    neck_j, head_j = ids['neck'], ids['head']
    Q = Q.copy()
    world = rig.fk(Q, T)
    lat, _, _ = hip_frame(rig, world)
    fwd = np.cross(np.array([0.0, 1.0, 0.0]), lat)
    fwd /= np.linalg.norm(fwd, axis=-1, keepdims=True).clip(min=1e-8)

    v_up = world[:, neck_j, :3, 3] - world[:, chest_j, :3, 3]
    v_nk = world[:, head_j, :3, 3] - world[:, neck_j, :3, 3]
    upper_pitch = np.degrees(np.arctan2((v_up * fwd).sum(-1), v_up[:, 1]))
    neck_pitch = np.degrees(np.arctan2((v_nk * fwd).sum(-1), v_nk[:, 1]))

    # Smoothly fade out correction as torso bends forward (so bows/crouches keep their natural head tilt).
    upright_w = 1.0 - smoothstep((upper_pitch - 12.0) / max(UPRIGHT_TORSO_MAX_DEG - 12.0, 1e-6))
    excess = np.maximum(neck_pitch - max_neck_deg, 0.0)
    corr_deg = np.minimum(excess * blend * upright_w, NECK_GUARD_MAX_CORR_DEG)
    if float(corr_deg.max()) < 0.25:
        return Q

    # Temporally smooth the correction curve (3-frame moving average) to avoid sudden neck snaps.
    if len(corr_deg) >= 3:
        pad = np.pad(corr_deg, 1, mode='edge')
        corr_deg = 0.25 * pad[:-2] + 0.5 * pad[1:-1] + 0.25 * pad[2:]

    parent_n = rig.parent[neck_j]
    for f in np.flatnonzero(corr_deg >= 0.1):
        # In RH with lat = L->R and fwd = up x lat, rotating +up about +lat tilts it toward -fwd (upright/back).
        delta = rotation.as_matrix(rotation.from_rotvec(lat[f] * np.radians(corr_deg[f])))
        P = world_rotations(world[f, parent_n]) if parent_n >= 0 else np.eye(3)
        R_new = P.T @ delta @ P @ rotation.as_matrix(Q[f, neck_j])
        Q[f, neck_j] = rotation.from_matrix(R_new)
    return Q


def _turn(P, rotvec, q):
    """Local quaternions q (F, 4) whose world rotation, under parent world rotations P (F, 3, 3), is turned by the world
    rotation vectors rotvec (F, 3)."""
    return rotation.compose(rotation.from_rotvec(np.einsum('fji,fj->fi', P, rotvec)), q)


def _rotvecs(D):
    """Rotation vectors of rotation matrices D (..., 3, 3) under 180 degrees."""
    v = np.stack([D[..., 2, 1]-D[..., 1, 2], D[..., 0, 2]-D[..., 2, 0], D[..., 1, 0]-D[..., 0, 1]], -1)/2
    s = np.linalg.norm(v, axis=-1, keepdims=True); c = (np.trace(D, axis1=-2, axis2=-1)[..., None]-1)/2
    return v*np.arctan2(s, c)/np.maximum(s, 1e-12)


def _gaussian(x, sigma):
    """x (F, ...) smoothed over frames by a gaussian of sigma frames, edges held."""
    if sigma <= 0: return x
    r = int(np.ceil(3*sigma)); k = np.exp(-.5*(np.arange(-r, r+1)/sigma)**2); k /= k.sum()
    pad = np.concatenate([np.repeat(x[:1], r, 0), x, np.repeat(x[-1:], r, 0)])
    return sum(k[i]*pad[i:i+len(x)] for i in range(2*r+1))


def _running_max(x, radius):
    """x (F,) maximised over radius frames either side."""
    pad = np.pad(x, radius, mode='edge')
    return np.max(np.stack([pad[i:i+len(x)] for i in range(2*radius+1)]), 0)


class _Shape:
    """Per-clip geometry of anime_shape: the rig's upper body ids, the stand pose's world rotations and the capsules."""
    def __init__(self, rig, stand):
        ids = rig.humanoid; self.rig = rig
        self.torso = [ids[n] for n in ('hips', 'spine', 'chest', 'upperChest') if n in ids]
        self.chest = ids['chest']; self.top = ids['upperChest'] if 'upperChest' in ids else self.chest
        self.neck, self.head = ids['neck'], ids['head']
        self.arms = {side: [ids[bone(side, n)] for n in ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'MiddleProximal')]
                     for side in 'LR'}
        self.legs = {side: [ids[bone(side, n)] for n in ('UpperLeg', 'LowerLeg', 'Foot')] for side in 'LR'}
        self.upper = self.torso[1:]+[self.neck, self.head]+[j for side in 'LR' for j in self.arms[side][:4]]
        self.nodes = self.torso+[self.neck, self.head]+sum(self.arms.values(), [])+sum(self.legs.values(), [])
        self.filled = list(dict.fromkeys(k for j in self.nodes for k in rig.chain(j)))
        Qs, Ts = stand; Ws, Rs = self.world(Qs, Ts)
        self.stand_q = Qs[0]; self.stand_R = Rs[0]
        self.stand_lat = self.axes(Ws)[0][0]
        self.stand_pitch = self.pitch(Ws)[0]
        self.stand_pelvis = self.pelvis(Ws)[0]
        rest = rig.rest[:, :3, 3]; length = lambda a, b: float(np.linalg.norm(rest[a]-rest[b]))
        L, R = self.arms['L'], self.arms['R']
        hipw = length(*[self.legs[side][0] for side in 'LR']); shw = length(L[1], R[1])
        self.r_waist, self.r_chest = WAIST_RADIUS_HIPW*hipw, CHEST_RADIUS_SHW*shw
        self.chest_forward = CHEST_FORWARD_SHW*shw
        self.head_len = length(self.neck, self.head); self.r_head = HEAD_RADIUS*self.head_len
        self.r_fore, self.r_palm = FOREARM_RADIUS*length(L[2], L[3]), PALM_RADIUS*length(L[3], L[4])

    def world(self, Q, T):
        """World transforms and unscaled world rotations of the shaped nodes and their ancestors; other rows are zero."""
        W = self.rig.fk(Q, T, self.nodes); R = np.zeros(W.shape[:-2]+(3, 3))
        R[..., self.filled, :, :] = world_rotations(W[..., self.filled, :, :])
        return W, R

    def axes(self, W):
        """Per frame: the hips' horizontal L->R axis and forward (up x lateral)."""
        lat = hip_frame(self.rig, W)[0]
        return lat, np.cross([0., 1, 0], lat)

    def pitch(self, W):
        """Forward pitch in degrees of the hips->neck line."""
        _, fwd = self.axes(W); v = W[:, self.neck, :3, 3]-W[:, self.torso[0], :3, 3]
        return np.degrees(np.arctan2((v*fwd).sum(-1), v[:, 1]))

    def pelvis(self, W):
        """Pelvis height above the lower ankle, metres."""
        return W[:, self.torso[0], 1, 3]-np.minimum(*[W[:, self.legs[side][2], 1, 3] for side in 'LR'])

    def stand_world(self, lat, joints):
        """The stand pose's world rotations (F, J, 3, 3) of joints turned to the headings of the hip axes lat (F, 3)."""
        return np.swapaxes(yaw_to(lat, self.stand_lat), -1, -2)[:, None]@self.stand_R[joints][None]


def _torso_limit(shape, Q, T, fps):
    """Soft-limit the forward bend of the hips->neck line over the stand pose's toward TORSO_PITCH_LIMIT_DEG. Each bow's
    excursion is scaled by the factor its peak needs and the reduction is shared over the hips and spine joints in
    proportion to their own forward bend; the neck and head keep their pose on the chest and the feet stay where they were."""
    rig = shape.rig; W, R = shape.world(Q, T); pitch = shape.pitch(W)-shape.stand_pitch
    knee, limit = TORSO_PITCH_KNEE_DEG, TORSO_PITCH_LIMIT_DEG
    if pitch.max() <= knee: return Q
    peak = _gaussian(_running_max(np.maximum(pitch, knee), int(round(TORSO_PEAK_WINDOW_S*fps))), TORSO_PEAK_WINDOW_S*fps/3)
    soft = knee+(limit-knee)*np.tanh((peak-knee)/(limit-knee))
    target = np.where(pitch > 0, pitch*soft/peak, pitch)
    lat, _ = shape.axes(W)
    # Each torso joint's own forward bend: its pitch over the stand pose's less its parent's (forward is about -lat).
    D = R[:, shape.torso]@np.swapaxes(shape.stand_world(lat, shape.torso), -1, -2)
    bend = -np.degrees(np.sum(_rotvecs(D)*lat[:, None], -1))
    own = np.maximum(np.diff(bend, axis=1, prepend=0), 0); total = own.sum(1, keepdims=True)
    share = np.where(total > 1e-3, own/np.maximum(total, 1e-3), 1/len(shape.torso))
    hips = shape.torso[0]; legs = [shape.legs[side] for side in 'LR']
    ankles = [W[:, leg[2], :3, 3] for leg in legs]; feet = [R[:, leg[2]] for leg in legs]
    knees = [W[:, leg[1], :3, 3]-W[:, leg[0], :3, 3] for leg in legs]
    given = Q; Q = Q.copy()
    for _ in range(TORSO_ITERATIONS):
        excess = np.maximum(pitch-target, 0)
        if excess.max() < .1: break
        for k, j in enumerate(shape.torso):
            P = np.broadcast_to(np.eye(3), R[:, j].shape) if rig.parent[j] < 0 else R[:, rig.parent[j]]
            # Rotating up about +lat tilts it back (see upright_neck_guard); ancestors' turns about the same axis commute.
            Q[:, j] = _turn(P, lat*np.radians(excess*share[:, k])[:, None], Q[:, j])
        W, R = shape.world(Q, T); pitch = shape.pitch(W)-shape.stand_pitch
    frames = np.flatnonzero(np.abs(np.sum(given[:, hips]*Q[:, hips], -1)) < 1-1e-12)
    for leg, ankle, foot, kn in zip(legs, ankles, feet, knees):
        rig.solve_limb_frames(Q, T, leg, ankle[frames], endR=foot[frames], hints=kn[frames], frames=frames)
    return Q


def _raised_elbows(shape, Q, T, fps):
    """Bend the elbow of an arm raised over ELBOW_RAISE_DEG to at least ELBOW_MIN_FLEX_DEG and pull its hand toward the
    body's mid-plane. The added bend is an envelope over the clip, so a wave's own elbow and hand swing rides on top."""
    rig = shape.rig; W, _ = shape.world(Q, T); lat, fwd = shape.axes(W); up = np.array([0., 1, 0])
    centre = W[:, shape.top, :3, 3]
    for sign, side in ((-1, 'L'), (1, 'R')):
        _, ua, la, ha, _ = shape.arms[side]
        s, e, h = (W[:, j, :3, 3] for j in (ua, la, ha))
        l1, l2 = np.linalg.norm(e-s, axis=-1), np.linalg.norm(h-e, axis=-1)
        a, b = units(e-s), units(h-e)
        elev = np.degrees(np.arccos(np.clip(-a[:, 1], -1, 1))); flex = np.degrees(np.arccos(np.clip((a*b).sum(-1), -1, 1)))
        need = ELBOW_MIN_FLEX_DEG*smoothstep((elev-ELBOW_RAISE_DEG[0])/(ELBOW_RAISE_DEG[1]-ELBOW_RAISE_DEG[0]))
        hold = int(round(ELBOW_HOLD_S*fps))
        add = _gaussian(_running_max(np.maximum(need-flex, 0), hold), hold/3)
        frames = np.flatnonzero(add > .5)
        if not len(frames): continue
        bend = np.radians(np.minimum(flex+add, ELBOW_MAX_FLEX_DEG))[frames]; l1f, l2f = l1[frames], l2[frames]
        reach = np.sqrt(l1f**2+l2f**2+2*l1f*l2f*np.cos(bend))
        sf, hf = s[frames], h[frames]; d = units(hf-sf); goal = sf+d*reach[:, None]
        weight = np.minimum(add[frames]/ELBOW_MIN_FLEX_DEG, 1)
        side_off = np.sum((goal-centre[frames])*lat[frames], -1)
        # The pull turns the reach toward the mid-plane and keeps its length, so it adds no bend of its own.
        goal = sf+units(goal-(ELBOW_CENTRE_PULL*weight*side_off)[:, None]*lat[frames]-sf)*reach[:, None]
        # A straight arm has no bend plane of its own: its elbow drops, as when waving.
        out = units(-up-ELBOW_HINT_BACK*fwd+ELBOW_HINT_OUT*sign*lat)
        perp = lambda v, f: v-d[f]*np.dot(v, d[f])
        own = smoothstep((flex-ELBOW_OWN_PLANE_DEG[0])/(ELBOW_OWN_PLANE_DEG[1]-ELBOW_OWN_PLANE_DEG[0]))[frames]
        wish = own[:, None]*units((e-s)[frames])+(1-own[:, None])*out[frames]
        # The bend plane turns about the reach at most ELBOW_PLANE_TURN_DEG a frame, less where the wish is near the
        # reach, so an arm passing straight or along the hint in the source does not flip its added bend.
        hints = np.empty_like(wish)
        for k in range(len(frames)):
            want = perp(wish[k], k); sure = min(1, np.linalg.norm(want)/ELBOW_PLANE_SURE); want = unit(want)
            if k and frames[k-1] == frames[k]-1:
                prev = unit(perp(hints[k-1], k)); across = np.cross(d[k], prev)
                turn = sure*np.radians(ELBOW_PLANE_TURN_DEG)
                a = np.clip(np.arctan2(np.dot(want, across), np.dot(want, prev)), -turn, turn)
                want = prev*np.cos(a)+across*np.sin(a)
            hints[k] = want
        rig.solve_limb_frames(Q, T, (ua, la, ha), goal, hints=hints, frames=frames)
    return Q


def _ends_at_rest(shape, Q, T, fps):
    """Ease the upper body to the stand pose over each end of the clip, ENDS_EASE_S or longer for an end far from it,
    at most ENDS_MAX_FRACTION of the clip. An end in a held low pose (sitting, kneeling, lying) keeps its pose."""
    F = len(Q); W, R = shape.world(Q, T); lat, _ = shape.axes(W); spine = shape.upper[0]; parent = shape.rig.parent[spine]
    low = shape.pelvis(W) < LOW_POSE_PELVIS*shape.stand_pelvis
    Q = Q.copy()
    for f in (0, F-1):
        if low[f]: continue
        Rs = shape.stand_world(lat[f:f+1], shape.upper)[0]
        dist = np.degrees(np.arccos(np.clip((np.einsum('jab,jab->j', R[f, shape.upper], Rs)-1)/2, -1, 1))).max()
        n = int(round(min(max(ENDS_EASE_S, dist/ENDS_RETURN_DEG_S)*fps, ENDS_MAX_FRACTION*F)))
        if n < 1: continue
        span = np.arange(n+1) if f == 0 else np.arange(F-1-n, F)
        w = smoothstep(1-np.abs(span-f)/n)[:, None]
        goal = np.broadcast_to(shape.stand_q[shape.upper], (len(span), len(shape.upper), 4)).copy()
        # The spine takes the stand pose's world rotation, so a pelvis still tipped at an end leaves the torso upright.
        goal[:, 0] = rotation.from_matrix(np.swapaxes(R[span, parent], -1, -2)@shape.stand_world(lat[span], [spine])[:, 0])
        Q[span[:, None], shape.upper] = rotation.slerp_quat(Q[span[:, None], shape.upper], goal, w[..., None])
    return Q


def _arm_speed_limit(shape, Q, fps, cap=None):
    """Hold each shoulder, upper arm, forearm and hand rotation under ARM_SPEED_CAP_DEG_S: where a joint turns faster,
    it follows its own motion through a speed-capped critically damped follower run forward and backward. A joint
    whose excursion from its mean would fall under ARM_EXCURSION_KEEP gets a higher cap."""
    joints = [j for side in 'LR' for j in shape.arms[side][:4]]
    q = Q[:, joints].copy()
    for f in range(1, len(q)):
        q[f] *= np.where(np.sum(q[f]*q[f-1], -1) < 0, -1, 1)[:, None]
    ref = q.sum(0); ref /= np.linalg.norm(ref, axis=-1, keepdims=True)
    x = secondary_fit.unwrap(rotation.as_rotvec(rotation.compose(rotation.inv(ref)[None], q)))
    speed = np.degrees(np.linalg.norm(np.diff(x, axis=0), axis=-1))*fps
    caps = np.full(len(joints), ARM_SPEED_CAP_DEG_S if cap is None else cap)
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
    mask = np.clip(_gaussian(_running_max_cols(over.astype(float), int(round(ARM_SPEED_REACH_S*fps))), ARM_SPEED_REACH_S*fps/3), 0, 1)
    y = x+mask[..., None]*(y-x); Q = Q.copy()
    for k, (j, r) in enumerate(zip(joints, ref[fast])):
        rows = mask[:, k] > 0; Q[rows, j] = rotation.compose(r, rotation.from_rotvec(y[rows, k]))
    return Q


def _running_max_cols(x, radius):
    """x (F, J) maximised over radius frames either side, per column."""
    return np.stack([_running_max(x[:, k], radius) for k in range(x.shape[1])], 1)


def _segment_closest(p, a, b):
    """The closest points to p (F, 3) on segments a->b (F, 3)."""
    ab = b-a; u = np.clip(np.sum((p-a)*ab, -1)/np.maximum(np.sum(ab*ab, -1), 1e-12), 0, 1)
    return a+u[:, None]*ab


def _arm_push_out(shape, Q, T, fps):
    """Turn each upper arm about its shoulder so the forearm and palm leave the waist, chest and head capsules; the
    turn is held and smoothed over CLEARANCE_SMOOTH_S so a contact does not pop."""
    rig = shape.rig
    for _ in range(PUSH_ITERATIONS):
        W, R = shape.world(Q, T); _, fwd = shape.axes(W)
        pos = lambda j: W[:, j, :3, 3]
        hips, chest = pos(shape.torso[0]), pos(shape.chest)
        top = pos(shape.top)+CHEST_TOP*(pos(shape.neck)-pos(shape.top))
        ahead = shape.chest_forward*fwd; head = pos(shape.head)+HEAD_CENTRE*(pos(shape.head)-pos(shape.neck))-HEAD_BACK*shape.head_len*fwd
        moved = False
        for side in 'LR':
            _, ua, la, ha, mid = shape.arms[side]; s = pos(ua); palm = pos(ha)+.5*(pos(mid)-pos(ha))
            push = np.zeros((len(Q), 3)); lever = np.zeros((len(Q), 3))
            samples = [(pos(la)+k*(pos(ha)-pos(la)), shape.r_fore, False) for k in np.linspace(0, 1, 5)]+[(palm, shape.r_palm, True)]
            for p, r, is_palm in samples:
                bodies = [(_segment_closest(p, hips, chest), shape.r_waist), (_segment_closest(p, chest+ahead, top+ahead), shape.r_chest)]
                for c, radius in bodies+([(head, shape.r_head)] if is_palm else []):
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
            # Each frame holds the largest turn within CLEARANCE_SMOOTH_S, direction and all: a held size laid on the
            # smoothed direction flips with it where the push swings round and the smoothed turn passes near zero.
            n = int(round(CLEARANCE_SMOOTH_S*fps)); size = np.pad(np.linalg.norm(turn, axis=-1), n, mode='edge')
            held = np.clip(np.argmax(np.stack([size[i:i+len(Q)] for i in range(2*n+1)]), 0)+np.arange(len(Q))-n, 0, len(Q)-1)
            turn = _gaussian(turn[held], CLEARANCE_SMOOTH_S*fps/3); size = np.linalg.norm(turn, axis=-1)
            frames = np.flatnonzero(size > 1e-4)
            Q[frames, ua] = _turn(R[frames, rig.parent[ua]], turn[frames], Q[frames, ua]); moved = True
        if not moved: break
    return Q


def _respread_twists(Q_before, Q, rig, twist):
    """Turn each twist node by its share of the change of its segment's roll between Q_before and Q, in place."""
    for u, E, nodes, shares in twist:
        roll = lambda q: twist_angle(rotation.compose(q[:, E], rotation.inv(rig.q0[E])), u)
        change = np.unwrap(np.angle(np.exp(1j*(roll(Q)-roll(Q_before)))))
        prev = 0.0
        for (j, axis), share in zip(nodes, shares):
            Q[:, j] = rotation.compose(rotation.from_rotvec(axis*((share-prev)*change)[:, None]), Q[:, j]); prev = share


def anime_shape(rig, Q, T, stand, fps, twist=()):
    """A perform clip shaped for an anime girl: the torso's forward bend soft-limited, raised arms bent at the elbow,
    both ends eased to the stand pose, arm joint speeds capped and forearms and palms pushed out of the torso and head.
    Q, T: (F, N, 4/3) RH local at fps frames per second; stand: the stand pose's (Q, T), each (1, N, 4/3); twist:
    SomaToRig.twist, whose nodes follow the arms' roll. Returns the edited copy of Q."""
    shape = _Shape(rig, stand); before = Q
    Q = _torso_limit(shape, Q, T, fps)
    Q = _raised_elbows(shape, Q.copy(), T, fps)
    Q = _ends_at_rest(shape, Q, T, fps)
    Q = _arm_speed_limit(shape, Q, fps)
    Q = _arm_push_out(shape, Q.copy(), T, fps)
    # The push-out's turns are not speed-capped; capping again keeps the speed limit the last change to the arms.
    Q = _arm_speed_limit(shape, Q, fps)
    _respread_twists(before, Q, rig, twist)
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
