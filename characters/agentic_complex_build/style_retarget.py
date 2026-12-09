"""Reference-pose calibration and per-kind IK corrections for Kimodo SOMA-30 motion on a character's native rig.

The bone-direction calibration carries SOMA's neutral posture (forward spine and neck, flat feet) onto the rig. The
reference-pose calibration instead maps Kimodo's mean standing pose onto the character's own idle clip.

    python3 -m agentic_complex_build.style_retarget stand --skeleton skeleton.json --npz idle_s0.npz [...] --out stand.json
"""
import argparse
from importlib import resources
import json
from pathlib import Path

import numpy as np
from character_library import read_json, write_json
from .common import sha256_file
from . import import_generated, secondary_fit
from .import_vmd import package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, unit, units

STAND_SCHEMA = 'endfield-kimodo-stand-reference/v2'
STAND_FILE = 'kimodo_stand_reference.json'
# Metres; Kimodo services on different devices report neutral joints a few 1e-8 apart.
NEUTRAL_TOLERANCE = 1e-5
# A reference clip's median ankle spread over hip-joint distance; outside it the idle is a posed (feet together) stance.
REFERENCE_STANCE = (1.0, 2.0)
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
    """Kimodo's mean standing pose: every SOMA joint's heading-normalised global rotation and the body basis."""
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
    character_library Package."""
    rig_doc = package_rig(package)[0]
    humanoid = package_humanoid(package); rig = NativeRig(rig_doc, humanoid)
    archive = package.resolve(package.native_entry['actor_archive'])
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in rig_doc['nodes']], float)
    pack = package.resolve(package.native_entry['presentation'])
    # The package's declared idle bases; a package without motion-bindings.json (the importer's fixtures) has none.
    bindings_path = package.root/'animation/motion-bindings.json'
    bindings = read_json(bindings_path) if bindings_path.exists() else {}
    wanted = bindings.get('idle_bases') or [bindings[k] for k in ('overview',) if k in bindings]
    found = {c['name']: read_json(package.root/c['file']) for c in read_json(archive)['clips'] if c['name'] in wanted}
    # secondary_fit's body bones are Retarget's mapped bones with the pelvis in place of the hips.
    pelvis = secondary_fit.pack_pelvis(pack)
    nodes = [rig.hips]+[rig.ids[n] for n in secondary_fit.roles(rig_doc, humanoid, pelvis)[0]]
    lat_rest = rig.rest[rig.humanoid['rightUpperLeg'], :3, 3]-rig.rest[rig.humanoid['leftUpperLeg'], :3, 3]
    feet = [rig.humanoid[bone(side, 'Foot')] for side in 'LR']
    for name in (n for n in wanted if n in found):
        clip = found[name]
        times = np.linspace(0, clip['length'], max(2, int(round(clip['length']*import_generated.FPS))+1))
        pose = secondary_fit.sample_clip(package.root, clip, rest, times, list(range(rig.N)))
        # Unity -> RH is NativeRig's mirrorX boundary.
        world = rig.fk(pose[..., 3:7]*[1, -1, -1, 1], pose[..., :3]*[-1, 1, 1])
        lat, _, hipw = hip_frame(rig, world)
        stance = np.abs(np.sum((world[:, feet[1], :3, 3]-world[:, feet[0], :3, 3])*lat, -1))/hipw
        if not REFERENCE_STANCE[0] <= np.median(stance) <= REFERENCE_STANCE[1]: continue
        H = yaw_to(lat, lat_rest); R = world_rotations(world)
        return dict(clip=name, rotations={rig.nodes[j]['name']: mean_rot(H@R[:, j]).tolist() for j in nodes})
    return None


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


def _slerp(q0, q1, t):
    """Shortest-arc slerp between xyzw quaternions q0 and q1 at scalar t in [0, 1]."""
    dot = float(np.dot(q0, q1))
    if dot < 0.0:
        q1 = -q1
        dot = -dot
    if dot > 0.9995:
        out = q0 + t * (q1 - q0)
        return out / max(float(np.linalg.norm(out)), 1e-12)
    theta = np.arccos(np.clip(dot, -1.0, 1.0))
    s = np.sin(theta)
    return (np.sin((1.0 - t) * theta) * q0 + np.sin(t * theta) * q1) / s


def anime_upper_polish(rig, Q, *, exclude_side=None, smooth_alpha=0.22, accent=0.14):
    """Stylized pose-to-pose temporal polish on free upper-body joints (arms, hands, neck, head):
    suppresses high-frequency mocap micro-jitter during holds and subtly sharpens transitions toward key poses,
    leaving start/end frames, planted legs, and any excluded lean-grip arm untouched. Returns an edited copy of Q."""
    F = len(Q)
    if F < 5:
        return Q
    ids = rig.humanoid
    names = ['neck', 'head']
    for side in ('L', 'R'):
        if exclude_side and side.lower() == exclude_side[0].lower():
            continue
        names += [bone(side, part) for part in ('UpperArm', 'LowerArm', 'Hand')]
    joints = [ids[n] for n in names if n in ids]
    if not joints:
        return Q
    Q = Q.copy()
    for j in joints:
        seq = Q[:, j].copy()
        # Ensure hemisphere continuity across frames before temporal filtering.
        for f in range(1, F):
            if float(np.dot(seq[f - 1], seq[f])) < 0.0:
                seq[f] = -seq[f]
        # Per-frame angular speed (rad/frame) to adaptively smooth holds without dulling fast gesture peaks.
        dots = np.clip(np.abs(np.sum(seq[:-1] * seq[1:], axis=-1)), 0.0, 1.0)
        ang = 2.0 * np.arccos(dots)  # [F-1]
        speed = np.empty(F, float)
        speed[0], speed[-1] = ang[0], ang[-1]
        speed[1:-1] = 0.5 * (ang[:-1] + ang[1:])
        peak_speed = max(float(np.percentile(speed, 90)), 1e-4)

        out = seq.copy()
        for f in range(1, F - 1):
            # Velocity-adaptive smoothing: full smooth_alpha during holds, fading down at fast peaks.
            rel = min(speed[f] / peak_speed, 1.0)
            w = smooth_alpha * (1.0 - 0.7 * rel)
            mid = _slerp(seq[f - 1], seq[f + 1], 0.5)
            smoothed = _slerp(seq[f], mid, w)
            # Subtle pose-to-pose ease accentuation on transitions: pull slightly toward the lower-speed neighbor.
            if accent > 0.0 and 0.15 < rel < 0.85:
                bias = (speed[f - 1] - speed[f + 1]) / (speed[f - 1] + speed[f + 1] + 1e-6)
                target = seq[f + 1] if bias > 0 else seq[f - 1]
                smoothed = _slerp(smoothed, target, accent * abs(bias) * (1.0 - abs(2.0 * rel - 1.0)))
            out[f] = smoothed
        Q[:, j] = out
    return Q


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    stand = sub.add_parser('stand', help="write Kimodo's mean standing pose")
    stand.add_argument('--skeleton', type=Path, required=True)
    stand.add_argument('--npz', type=Path, nargs='+', required=True, help='standing samples, slot 0 of each')
    stand.add_argument('--out', type=Path, required=True)
    a = p.parse_args()
    write_json(a.out, stand_reference(read_json(a.skeleton), a.npz))


if __name__ == '__main__': main()
