"""Retarget monocular mocap sequences (SOMA-77 + FAH 3D hands or MHR-70 + facial controls) onto an Endfield NativeRig.

This module implements the production V3 anime-stylized retargeting solver:
- Body coordinate normalization & proportional leg scaling;
- Idle-reference differential calibration (when available on the character package);
- Contact-driven high-heel dual-pivot 2-bone leg IK with horizontal contact anchoring;
- Torso and hand-to-hand capsule self-collision resolution;
- 1-DoF PIP/DIP finger hinge constraints with gentle anime rest curl fallback;
- EFKEY001 binary encoding and optional Native face-control track filtering.

Only stdlib, NumPy, character_library, resource_store and sibling agentic_complex_build modules are used so agentd runs
this inside the packaged runtime with zero ML framework dependencies.
"""
import io
import json
from pathlib import Path

import numpy as np

from character import pack_rows
from character_library import Package, read_json, write_json
from resource_store import digest
from . import secondary_fit, style_retarget
from .common import canonical_json, need, sha256_bytes
from .import_vmd import encode_clip, package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import DIGITS, basis, bone, swing, unit

SCHEMA = 'endfield-mocap-sequence/v1'
CLIP_KIND = 'mocap-retargeted-v3'
FPS = 30

# SOMA-77 indices -> NativeRig humanoid bones
SOMA77_BODY = {
    'hips': 0, 'spine': 1, 'chest': 2, 'upperChest': 3, 'neck': 4, 'head': 6,
    'leftShoulder': 11, 'leftUpperArm': 12, 'leftLowerArm': 13, 'leftHand': 14,
    'rightShoulder': 39, 'rightUpperArm': 40, 'rightLowerArm': 41, 'rightHand': 42,
    'leftUpperLeg': 67, 'leftLowerLeg': 68, 'leftFoot': 69, 'leftToes': 70, 'leftToeEnd': 71,
    'rightUpperLeg': 72, 'rightLowerLeg': 73, 'rightFoot': 74, 'rightToes': 75, 'rightToeEnd': 76,
}

SOMA77_FINGERS = {
    'L': {
        'Thumb': (15, 16, 17, 18),
        'Index': (20, 21, 22, 23),
        'Middle': (25, 26, 27, 28),
        'Ring': (30, 31, 32, 33),
        'Little': (35, 36, 37, 38),
    },
    'R': {
        'Thumb': (43, 44, 45, 46),
        'Index': (48, 49, 50, 51),
        'Middle': (53, 54, 55, 56),
        'Ring': (58, 59, 60, 61),
        'Little': (63, 64, 65, 66),
    },
}

# MHR-70 indices -> joint semantics
MHR70_BODY = {
    'nose': 0, 'ls': 5, 'rs': 6, 'le': 7, 're': 8, 'lh': 9, 'rh': 10,
    'lk': 11, 'rk': 12, 'la': 13, 'ra': 14,
    'lbig': 15, 'lsmall': 16, 'lheel': 17, 'rbig': 18, 'rsmall': 19, 'rheel': 20,
    'rw': 41, 'lw': 62,
}

# FAH / MANO-style 21-joint hand (0: wrist, then 4 joints per digit: MCP, PIP, DIP, Tip)
HAND21_DIGITS = {
    'Thumb': (1, 2, 3, 4),
    'Index': (5, 6, 7, 8),
    'Middle': (9, 10, 11, 12),
    'Ring': (13, 14, 15, 16),
    'Little': (17, 18, 19, 20),
}

# GEM-X EgoHand 25-joint SOMA hand
HAND25_DIGITS = {
    'Thumb': (1, 2, 3, 4),
    'Index': (6, 7, 8, 9),
    'Middle': (11, 12, 13, 14),
    'Ring': (16, 17, 18, 19),
    'Little': (21, 22, 23, 24),
}

_MHR70_DIGIT_NAMES = ('Thumb', 'Index', 'Middle', 'Ring', 'Little')


def _mhr70_finger_indices(side):
    base = 42 if side == 'L' else 21
    # MHR70 stores [tip, dip, pip, mcp] at base + fi*4 + 0..3 -> return proximal-to-tip
    out = {}
    for fi, dname in enumerate(_MHR70_DIGIT_NAMES):
        off = base + fi * 4
        out[dname] = (off + 3, off + 2, off + 1, off + 0)
    return out


MHR70_FINGERS = {'L': _mhr70_finger_indices('L'), 'R': _mhr70_finger_indices('R')}


def _safe_basis(right, up):
    r_n = float(np.linalg.norm(right))
    u_n = float(np.linalg.norm(up))
    if r_n < 1e-6 or u_n < 1e-6:
        return None
    x = np.asarray(right, dtype=float) / r_n
    proj = np.asarray(up, dtype=float) / u_n
    ortho = proj - x * float(np.dot(proj, x))
    o_n = float(np.linalg.norm(ortho))
    if o_n < 1e-4:
        return None
    y = ortho / o_n
    return np.stack([x, y, np.cross(x, y)], axis=1)


def _quat_to_rotvec(q):
    q = np.asarray(q, dtype=float)
    if q[3] < 0:
        q = -q
    s = float(np.linalg.norm(q[:3]))
    if s < 1e-8:
        return np.zeros(3, dtype=float)
    ang = 2.0 * np.arctan2(s, q[3])
    return (q[:3] / s) * ang


def _normalize_frame_rh(pts, head_idx, hips_idx):
    """Ensure Y is up in a copy of pts; flip camera-space Y-down/Z-forward frames into RH Y-up."""
    out = np.asarray(pts, dtype=float).copy()
    if out[head_idx, 1] - out[hips_idx, 1] < 0:
        out[..., 1] *= -1.0
        out[..., 2] *= -1.0
    return out


def _torso_dy(joints, fmt):
    if fmt == 'soma77':
        return float(joints[6, 1] - joints[0, 1])
    hip_y = 0.5 * (float(joints[9, 1]) + float(joints[10, 1]))
    return float(joints[0, 1] - hip_y)


def _body_points(joints_f, fmt):
    """Normalize SOMA-77 or MHR-70 frame joints into canonical semantic 3D points (RH Y-up)."""
    j = np.asarray(joints_f, dtype=float).copy()
    if _torso_dy(j, fmt) < 0:
        j[:, 1] *= -1.0
        j[:, 2] *= -1.0

    if fmt == 'soma77':
        p = {
            'hips': j[0], 'spine': j[1], 'chest': j[2], 'upperChest': j[3], 'neck': j[4], 'head': j[6],
            'leftShoulder': j[11], 'leftUpperArm': j[12], 'leftLowerArm': j[13], 'leftHand': j[14],
            'rightShoulder': j[39], 'rightUpperArm': j[40], 'rightLowerArm': j[41], 'rightHand': j[42],
            'leftUpperLeg': j[67], 'leftLowerLeg': j[68], 'leftFoot': j[69], 'leftToes': j[71],
            'rightUpperLeg': j[72], 'rightLowerLeg': j[73], 'rightFoot': j[74], 'rightToes': j[76],
            'leftIndexMcp': j[20], 'leftLittleMcp': j[35],
            'rightIndexMcp': j[48], 'rightLittleMcp': j[63],
        }
        return p, j

    # mhr70
    lh, rh = j[9], j[10]
    hips = 0.5 * (lh + rh)
    ls, rs = j[5], j[6]
    neck = j[69] if len(j) > 69 and np.linalg.norm(j[69] - 0.5 * (ls + rs)) < 0.35 else 0.5 * (ls + rs)
    spine = hips + 0.30 * (neck - hips)
    chest = hips + 0.58 * (neck - hips)
    upper_chest = hips + 0.80 * (neck - hips)
    l_toe = 0.5 * (j[15] + j[16]) if np.isfinite(j[16]).all() else j[15]
    r_toe = 0.5 * (j[18] + j[19]) if np.isfinite(j[19]).all() else j[18]
    p = {
        'hips': hips, 'spine': spine, 'chest': chest, 'upperChest': upper_chest, 'neck': neck, 'head': j[0],
        'leftShoulder': neck + 0.35 * (ls - neck), 'leftUpperArm': ls, 'leftLowerArm': j[7], 'leftHand': j[62],
        'rightShoulder': neck + 0.35 * (rs - neck), 'rightUpperArm': rs, 'rightLowerArm': j[8], 'rightHand': j[41],
        'leftUpperLeg': lh, 'leftLowerLeg': j[11], 'leftFoot': j[13], 'leftToes': l_toe,
        'rightUpperLeg': rh, 'rightLowerLeg': j[12], 'rightFoot': j[14], 'rightToes': r_toe,
        'leftIndexMcp': j[49], 'leftLittleMcp': j[61],
        'rightIndexMcp': j[28], 'rightLittleMcp': j[40],
    }
    return p, j


def _hand_digit_points(hand_obs, dname, flip_yz):
    if hand_obs.shape[0] == 21:
        idxs = HAND21_DIGITS[dname]
    elif hand_obs.shape[0] == 25:
        idxs = HAND25_DIGITS[dname]
    else:
        raise ValueError(f'unsupported_hand_joints:{hand_obs.shape[0]}')
    pts = np.asarray(hand_obs[list(idxs)], dtype=float).copy()
    if flip_yz:
        pts[:, 1] *= -1.0
        pts[:, 2] *= -1.0
    return pts


def _package_face_profile(package):
    """Return (controls_set, poses_dict, vowels_dict) from original-face-controls.json if present, else None."""
    try:
        native = read_json(package.root / package.native_ref['file'])
        pres = Path(native['characters'][0]['presentation']['file'])
        pack_dir = package.root / Path(package.native_ref['file']).parent / pres.parent
        pack_doc = read_json(package.root / Path(package.native_ref['file']).parent / pres)
        ctrl_path = pack_rows.find(pack_dir, pack_doc, 'animation', 'original-face-controls.json')
        if ctrl_path is None:
            anim_ctrl = pack_dir / 'animation' / 'original-face-controls.json'
            ctrl_path = anim_ctrl if anim_ctrl.is_file() else None
        if ctrl_path is None:
            return None
        doc = read_json(ctrl_path)
        controls = {c['name'] for c in doc.get('controls', []) if c.get('bones')}
        poses = {p['name']: p.get('weights', []) for p in doc.get('poses', [])}
        groups = {g['label']: g for g in doc.get('lipsync_groups', [])}
        vowels = groups.get('normal', next(iter(groups.values()), {})).get('vowels', {})
        return controls, poses, vowels
    except Exception:
        return None


def _build_bone_meta(rig):
    child_of = {}
    for target, child in (
        ('hips', 'spine'), ('spine', 'chest'), ('chest', 'upperChest'), ('upperChest', 'neck'), ('neck', 'head'),
        ('leftShoulder', 'leftUpperArm'), ('leftUpperArm', 'leftLowerArm'), ('leftLowerArm', 'leftHand'),
        ('rightShoulder', 'rightUpperArm'), ('rightUpperArm', 'rightLowerArm'), ('rightLowerArm', 'rightHand'),
        ('leftUpperLeg', 'leftLowerLeg'), ('leftLowerLeg', 'leftFoot'), ('leftFoot', 'leftToes'),
        ('rightUpperLeg', 'rightLowerLeg'), ('rightLowerLeg', 'rightFoot'), ('rightFoot', 'rightToes'),
    ):
        if target in rig.humanoid and child in rig.humanoid:
            child_of[rig.humanoid[target]] = rig.humanoid[child]

    finger_chains = {}
    finger_nodes = []
    for side in ('L', 'R'):
        hand_idx = rig.humanoid[bone(side, 'Hand')]
        hand_R = rig.restR[hand_idx]
        try:
            palm_fwd, palm_basis = rig.palm(side)
            palm_normal = palm_basis[:, 2]
        except KeyError:
            palm_fwd = np.array([0.0, 0.0, 1.0])
            palm_normal = np.array([0.0, -1.0, 0.0])

        for fi, (dname, _) in enumerate(DIGITS):
            nodes = rig.finger(side, fi)
            chains = []
            for k in range(3):
                j_idx, next_idx = nodes[k], nodes[k + 1]
                if j_idx is None or next_idx is None:
                    continue
                finger_nodes.append(j_idx)
                rest_dir_world = unit(rig.rest[next_idx, :3, 3] - rig.rest[j_idx, :3, 3])
                palm_n_world = hand_R @ palm_normal
                if dname == 'Thumb':
                    hinge_world = unit(np.cross(rest_dir_world, hand_R @ unit(palm_fwd)))
                else:
                    hinge_world = unit(np.cross(palm_n_world, rest_dir_world))
                par_R = rig.restR[rig.parent[j_idx]]
                hinge_local = unit(par_R.T @ hinge_world)
                chains.append((j_idx, next_idx, rest_dir_world, hinge_local))
            finger_chains[(side, dname)] = chains

    l_toe_id = rig.humanoid.get('leftToes')
    r_toe_id = rig.humanoid.get('rightToes')
    l_foot_id = rig.humanoid['leftFoot']
    r_foot_id = rig.humanoid['rightFoot']
    if l_toe_id is not None and r_toe_id is not None:
        rest_toe_y = 0.5 * float(rig.rest[l_toe_id, 1, 3] + rig.rest[r_toe_id, 1, 3])
        fwd_vec = (rig.rest[l_toe_id, :3, 3] - rig.rest[l_foot_id, :3, 3]) + (rig.rest[r_toe_id, :3, 3] - rig.rest[r_foot_id, :3, 3])
        foot_fwd_len = 0.5 * float(np.linalg.norm(fwd_vec[[0, 2]]))
        fwd_xz = np.array([fwd_vec[0], 0.0, fwd_vec[2]], dtype=float)
        rig_fwd = unit(fwd_xz) if float(np.linalg.norm(fwd_xz)) > 1e-4 else np.array([0.0, 0.0, 1.0])
    else:
        rest_toe_y = 0.0
        foot_fwd_len = 0.10
        rig_fwd = np.array([0.0, 0.0, 1.0])
    rest_ankle_y = 0.5 * float(rig.rest[l_foot_id, 1, 3] + rig.rest[r_foot_id, 1, 3])
    rest_heel_pitch = float(np.arctan2(rest_ankle_y - rest_toe_y, max(foot_fwd_len, 1e-4)))

    return child_of, finger_chains, sorted(set(finger_nodes)), rest_toe_y, rest_ankle_y, rest_heel_pitch, rig_fwd


def _smooth_gaussian_1d(arr, passes=1):
    """Zero-phase edge-padded 5-tap Gaussian filter along axis 0."""
    out = np.asarray(arr, dtype=float).copy()
    if len(out) < 3 or passes <= 0:
        return out
    w = np.array([0.10, 0.22, 0.36, 0.22, 0.10], dtype=float)
    extra = (1,) * (out.ndim - 1)
    pad_spec = ((2, 2),) + ((0, 0),) * (out.ndim - 1)
    for _ in range(passes):
        p = np.pad(out, pad_spec, mode='edge')
        out = (
            w[0].reshape((1,) + extra) * p[:-4]
            + w[1].reshape((1,) + extra) * p[1:-3]
            + w[2].reshape((1,) + extra) * p[2:-2]
            + w[3].reshape((1,) + extra) * p[3:-1]
            + w[4].reshape((1,) + extra) * p[4:]
        )
    return out


def _clean_contacts(mask, min_on=4, min_off=3):
    """Remove isolated contact chatter (< min_on frames) and short swing dropouts (< min_off frames)."""
    out = np.asarray(mask, dtype=bool).copy()
    F = len(out)
    if F < 3:
        return out
    for val, min_len in ((False, min_off), (True, min_on)):
        i = 0
        while i < F:
            if out[i] == val:
                j = i + 1
                while j < F and out[j] == val:
                    j += 1
                if (j - i) < min_len and (val or (i > 0 and j < F)):
                    out[i:j] = not val
                i = j
            else:
                i += 1
    return out


def _contact_weights(clean_mask, ramp=5):
    """Smooth continuous [0, 1] contact weight from boolean contact runs to avoid 1-frame snap teleports."""
    m = np.asarray(clean_mask, dtype=float)
    F = len(m)
    if F < 3 or ramp <= 1:
        return m
    half = ramp // 2
    padded = np.pad(m, (half, half), mode='edge')
    kernel = np.ones(ramp, dtype=float) / float(ramp)
    return np.clip(np.convolve(padded, kernel, mode='valid')[:F], 0.0, 1.0)


def _smooth_quats(Q_seq, node_indices, passes=1):
    """Hemisphere-aligned zero-phase Gaussian quaternion smoothing on selected nodes."""
    out = Q_seq.copy()
    F = len(out)
    if F < 3 or passes <= 0:
        return out
    w = np.array([0.10, 0.22, 0.36, 0.22, 0.10], dtype=float)
    for nidx in node_indices:
        q_arr = out[:, nidx, :].copy()
        for f in range(1, F):
            if float(np.dot(q_arr[f - 1], q_arr[f])) < 0.0:
                q_arr[f] *= -1.0
        for _ in range(passes):
            p = np.pad(q_arr, ((2, 2), (0, 0)), mode='edge')
            blended = (
                w[0] * p[:-4]
                + w[1] * p[1:-3]
                + w[2] * p[2:-2]
                + w[3] * p[3:-1]
                + w[4] * p[4:]
            )
            norms = np.linalg.norm(blended, axis=-1, keepdims=True)
            q_arr = np.where(norms > 1e-8, blended / np.maximum(norms, 1e-8), q_arr)
        out[:, nidx, :] = q_arr
    return out


class MocapRetarget:
    """Runtime monocular mocap-to-Endfield NativeRig V3 anime retargeter."""

    def __init__(self, package_root, cache_dir):
        package = Package(package_root)
        self.rig_doc, self.rig_sha256 = package_rig(package)
        self.rig = NativeRig(self.rig_doc, package_humanoid(package))
        self.meta = _build_bone_meta(self.rig)

        cache_path = Path(cache_dir)
        cache_path.mkdir(parents=True, exist_ok=True)
        self.secondary = None
        self.secondary_sha256 = None
        sec_path = cache_path / (package.sha256 + '.secondary.json')
        try:
            if not sec_path.exists():
                write_json(sec_path, secondary_fit.fit(package.root))
            self.secondary = read_json(sec_path)
            self.secondary_sha256 = digest(sec_path)
        except Exception:
            self.secondary = None
            self.secondary_sha256 = None

        ref_path = cache_path / (package.sha256 + '.reference.json')
        try:
            if not ref_path.exists():
                write_json(ref_path, style_retarget.rig_reference(package.root))
            self.reference = read_json(ref_path)
        except Exception:
            self.reference = None

        self.idle_ref = None
        if isinstance(self.reference, dict) and isinstance(self.reference.get('rotations'), dict):
            # rig_reference stores Unity-mirrored or RH world 3x3 rotations keyed by node name
            self.idle_ref = {k: np.asarray(v, dtype=float) for k, v in self.reference['rotations'].items()}
        self.face_profile = _package_face_profile(package)
        self.allowed_face_controls = self.face_profile[0] if self.face_profile is not None else None

    def _solve_frame(self, pts, raw_j, fmt, hand_left, hand_right, contact_weights_lr, anime_style, flip_yz, ankle_anchor, scale, hip_height):
        rig = self.rig
        child_of, finger_chains, _, rest_toe_y, rest_ankle_y, rest_heel_pitch, rig_fwd = self.meta

        q = rig.q0.copy()
        t = rig.t0.copy()

        hip_lat = unit(pts['rightUpperLeg'] - pts['leftUpperLeg'])
        torso_up = unit(pts['neck'] - pts['hips'])
        src_hip_R = basis(hip_lat, torso_up)
        rig_hip_lat = unit(rig.rest[rig.humanoid['rightUpperLeg'], :3, 3] - rig.rest[rig.humanoid['leftUpperLeg'], :3, 3])
        neck_id = rig.humanoid.get('neck', rig.humanoid['head'])
        rig_torso_up = unit(rig.rest[neck_id, :3, 3] - rig.rest[rig.hips, :3, 3])
        rig_hip_R = basis(rig_hip_lat, rig_torso_up)
        hip_delta = src_hip_R @ rig_hip_R.T
        if anime_style and self.idle_ref is not None:
            idle_hip = self.idle_ref.get(rig.nodes[rig.hips]['name'], rig.restR[rig.hips])
            target_hip_R = hip_delta @ idle_hip
        else:
            target_hip_R = hip_delta @ rig.restR[rig.hips]
        rig.set_world_rotation(q, t, rig.hips, target_hip_R)

        # Pelvis horizontal XZ motion (root centered at frame 0) + smoothed continuous floor-supported hip height
        t[rig.hips, 0] = float(np.clip(pts['hips'][0] * scale, -1.5, 1.5))
        t[rig.hips, 2] = float(np.clip(pts['hips'][2] * scale, -1.5, 1.5))
        t[rig.hips, 1] = float(np.clip(hip_height, 0.35, 1.35))

        for hname, child_key in (('spine', 'chest'), ('chest', 'upperChest'), ('upperChest', 'neck'), ('neck', 'head')):
            if hname not in rig.humanoid or hname not in pts or child_key not in pts:
                continue
            node = rig.humanoid[hname]
            child = child_of.get(node)
            if child is None:
                continue
            w = rig.fk(q, t, [node])
            node_r = rig.rotations(w[node])
            cur_dir = unit(node_r @ rig.restR[node].T @ (rig.rest[child, :3, 3] - rig.rest[node, :3, 3]))
            des_dir = unit(pts[child_key] - pts[hname])
            rig.set_world_rotation(q, t, node, swing(cur_dir, des_dir) @ node_r)

        for pname, cname in (
            ('leftUpperArm', 'leftLowerArm'),
            ('leftLowerArm', 'leftHand'),
            ('rightUpperArm', 'rightLowerArm'),
            ('rightLowerArm', 'rightHand'),
            ('leftUpperLeg', 'leftLowerLeg'),
            ('leftLowerLeg', 'leftFoot'),
            ('rightUpperLeg', 'rightLowerLeg'),
            ('rightLowerLeg', 'rightFoot'),
        ):
            if pname not in rig.humanoid or cname not in rig.humanoid:
                continue
            pnode, cnode = rig.humanoid[pname], rig.humanoid[cname]
            w = rig.fk(q, t, [pnode, cnode])
            cur_R = rig.rotations(w[pnode])
            cur_dir = unit(w[cnode, :3, 3] - w[pnode, :3, 3])
            des_dir = unit(pts[cname] - pts[pname])
            rig.set_world_rotation(q, t, pnode, swing(cur_dir, des_dir) @ cur_R)

        # Hands wrist orientation
        for side, prefix in (('L', 'left'), ('R', 'right')):
            hand = rig.humanoid[bone(side, 'Hand')]
            ix_key, pk_key = bone(side, 'IndexProximal'), bone(side, 'LittleProximal')
            if ix_key in rig.humanoid and pk_key in rig.humanoid:
                ix_node, pk_node = rig.humanoid[ix_key], rig.humanoid[pk_key]
                rest_f = unit(rig.rest[ix_node, :3, 3] - rig.rest[hand, :3, 3])
                rest_p = unit(rig.rest[pk_node, :3, 3] - rig.rest[hand, :3, 3])
                hand_obs = hand_left if side == 'L' else hand_right
                if hand_obs is not None and np.isfinite(hand_obs).all():
                    idx_i = 5 if hand_obs.shape[0] == 21 else 6
                    idx_p = 17 if hand_obs.shape[0] == 21 else 21
                    vec_f = hand_obs[idx_i] - hand_obs[0]
                    vec_p = hand_obs[idx_p] - hand_obs[0]
                    if flip_yz:
                        vec_f = vec_f * [1.0, -1.0, -1.0]
                        vec_p = vec_p * [1.0, -1.0, -1.0]
                else:
                    w_pt = pts[prefix + 'Hand']
                    vec_f = pts[prefix + 'IndexMcp'] - w_pt
                    vec_p = pts[prefix + 'LittleMcp'] - w_pt
                rest_b = _safe_basis(rest_f, rest_p)
                obs_b = _safe_basis(vec_f, vec_p)
                if rest_b is not None and obs_b is not None:
                    rig.set_world_rotation(q, t, hand, obs_b @ rest_b.T @ rig.restR[hand])

        # Base foot orientation
        for side, fkey, tkey in (('L', 'leftFoot', 'leftToes'), ('R', 'rightFoot', 'rightToes')):
            if tkey not in rig.humanoid:
                continue
            foot, toe = rig.humanoid[fkey], rig.humanoid[tkey]
            w = rig.fk(q, t, [foot, toe])
            cur_dir = unit(w[toe, :3, 3] - w[foot, :3, 3])
            des_dir = unit(pts[tkey] - pts[fkey])
            rig.set_world_rotation(q, t, foot, swing(cur_dir, des_dir) @ rig.rotations(w[foot]))

        # V2/V3: Contact-driven high-heel dual-pivot leg IK + anatomical knee pole + world XZ contact anchor
        if anime_style:
            world_now = rig.fk(q, t)
            knee_fwd_raw = hip_delta @ rig_fwd
            knee_fwd = unit(np.array([knee_fwd_raw[0], 0.0, knee_fwd_raw[2]], dtype=float))
            if float(np.linalg.norm(knee_fwd)) < 1e-4:
                knee_fwd = rig_fwd

            def _leg_hint(th_pos, ca_pos, desired_pos):
                d = unit(desired_pos - th_pos)
                k_vec = ca_pos - th_pos
                k_perp = k_vec - float(np.dot(k_vec, d)) * d
                if float(np.dot(k_perp, knee_fwd)) < 0.0:
                    k_perp = k_perp - float(np.dot(k_perp, knee_fwd)) * knee_fwd
                comb = k_perp + 0.35 * knee_fwd
                return unit(comb) if float(np.linalg.norm(comb)) > 1e-4 else knee_fwd

            leg_targets = {}
            max_overshoot = 0.0
            for side, fkey, tkey, w_c in (('L', 'leftFoot', 'leftToes', float(contact_weights_lr[0])), ('R', 'rightFoot', 'rightToes', float(contact_weights_lr[1]))):
                th = rig.humanoid[bone(side, 'UpperLeg')]
                ca = rig.humanoid[bone(side, 'LowerLeg')]
                fo = rig.humanoid[bone(side, 'Foot')]
                to = rig.humanoid.get(bone(side, 'Toes'))
                ankle_pos = world_now[fo, :3, 3].copy()
                toe_pos = world_now[to, :3, 3].copy() if to is not None else ankle_pos.copy()

                if w_c > 0.02:
                    if ankle_anchor[side] is None:
                        ankle_anchor[side] = ankle_pos[[0, 2]].copy()
                    else:
                        # Tighter hold when firmly planted; gently relax during transition ramp
                        hold = 0.90 if w_c > 0.8 else 0.70
                        ankle_anchor[side] = hold * ankle_anchor[side] + (1.0 - hold) * ankle_pos[[0, 2]]
                    src_fwd = pts[tkey] - pts[fkey]
                    src_pitch = float(np.arctan2(pts[fkey][1] - pts[tkey][1], max(np.linalg.norm(src_fwd[[0, 2]]), 1e-4)))
                    toe_target = toe_pos.copy()
                    toe_target[1] = rest_toe_y
                    alpha_tip = float(np.clip((src_pitch - (rest_heel_pitch + 0.06)) / 0.16, 0.0, 1.0)) if to is not None else 0.0
                    flat_ankle = np.array([ankle_anchor[side][0], rest_ankle_y, ankle_anchor[side][1]])
                    if alpha_tip > 1e-3 and to is not None:
                        fwd_xz = unit(np.array([toe_pos[0] - ankle_pos[0], 0.0, toe_pos[2] - ankle_pos[2]]))
                        foot_len = float(np.linalg.norm(rig.rest[to, :3, 3] - rig.rest[fo, :3, 3]))
                        tip_ankle = toe_target - fwd_xz * (foot_len * np.cos(src_pitch))
                        tip_ankle[1] = rest_toe_y + foot_len * np.sin(src_pitch)
                        stance_ankle = (1.0 - alpha_tip) * flat_ankle + alpha_tip * tip_ankle
                    else:
                        stance_ankle = flat_ankle
                    fk_safe = ankle_pos.copy()
                    fk_safe[1] = max(fk_safe[1], rest_ankle_y)
                    desired_ankle = (1.0 - w_c) * fk_safe + w_c * stance_ankle
                    clamp_toe = True
                else:
                    ankle_anchor[side] = None
                    desired_ankle = ankle_pos.copy()
                    if toe_pos[1] < rest_toe_y:
                        desired_ankle[1] += rest_toe_y - toe_pos[1]
                    desired_ankle[1] = max(desired_ankle[1], rest_ankle_y)
                    clamp_toe = False

                hint = _leg_hint(world_now[th, :3, 3], world_now[ca, :3, 3], desired_ankle)
                overshoot = rig.solve_limb(q, t, (th, ca, fo), desired_ankle, hint=hint)
                max_overshoot = max(max_overshoot, float(overshoot))
                leg_targets[side] = (th, ca, fo, to, desired_ankle, clamp_toe)

            if max_overshoot > 0.002:
                t[rig.hips, 1] = max(0.30, t[rig.hips, 1] - max_overshoot - 0.002)
            world_adj = rig.fk(q, t)
            for side in ('L', 'R'):
                th, ca, fo, to, desired_ankle, clamp_toe = leg_targets[side]
                hint = _leg_hint(world_adj[th, :3, 3], world_adj[ca, :3, 3], desired_ankle)
                rig.solve_limb(q, t, (th, ca, fo), desired_ankle, hint=hint)
                if clamp_toe and to is not None:
                    w_ft = rig.fk(q, t, [fo, to])
                    t_fwd = w_ft[to, :3, 3] - w_ft[fo, :3, 3]
                    flat_fwd = np.array([t_fwd[0], 0.0, t_fwd[2]])
                    if np.linalg.norm(flat_fwd) > 1e-4:
                        rig.set_world_rotation(q, t, to, swing(unit(t_fwd), unit(flat_fwd)) @ rig.rotations(w_ft[to]))

            # V3 Self-collision capsules: torso vs forearms/hands + left vs right hand
            world_v3 = rig.fk(q, t)
            spine_a = world_v3[rig.hips, :3, 3]
            spine_b = world_v3[neck_id, :3, 3]
            seg = spine_b - spine_a
            seg_len2 = max(float(np.dot(seg, seg)), 1e-6)
            min_clear = 0.115 + 0.047
            for side in ('L', 'R'):
                sh = rig.humanoid[bone(side, 'UpperArm')]
                el = rig.humanoid[bone(side, 'LowerArm')]
                ha = rig.humanoid[bone(side, 'Hand')]
                hpos = world_v3[ha, :3, 3].copy()
                u = float(np.clip(np.dot(hpos - spine_a, seg) / seg_len2, 0.0, 1.0))
                closest = spine_a + u * seg
                diff = hpos - closest
                dist = float(np.linalg.norm(diff))
                if dist < min_clear:
                    push = unit(diff) * (min_clear - dist) if dist > 1e-4 else np.array([0.0, 0.0, 0.05])
                    rig.solve_limb(q, t, (sh, el, ha), hpos + push, hint=world_v3[el, :3, 3] - world_v3[sh, :3, 3])

            world_v3 = rig.fk(q, t)
            lh_n, rh_n = rig.humanoid['leftHand'], rig.humanoid['rightHand']
            lh_p, rh_p = world_v3[lh_n, :3, 3], world_v3[rh_n, :3, 3]
            h_diff = lh_p - rh_p
            h_dist = float(np.linalg.norm(h_diff))
            if h_dist < 0.068:
                sep = unit(h_diff if h_dist > 1e-4 else np.array([1.0, 0.0, 0.0])) * (0.068 - h_dist) * 0.5
                rig.solve_limb(q, t, (rig.humanoid['leftUpperArm'], rig.humanoid['leftLowerArm'], lh_n), lh_p + sep)
                rig.solve_limb(q, t, (rig.humanoid['rightUpperArm'], rig.humanoid['rightLowerArm'], rh_n), rh_p - sep)

        # Finger retargeting + V3 1-DoF PIP/DIP hinge & resting micro-curl
        body_fingers = SOMA77_FINGERS if fmt == 'soma77' else MHR70_FINGERS
        for side, hand_obs in (('L', hand_left), ('R', hand_right)):
            has_obs = hand_obs is not None and np.isfinite(hand_obs).all()
            if not has_obs and fmt == 'mhr70' and anime_style:
                # Full-body MHR70 hands can be noisy at distance: blend toward clean curl if finger span is degenerate
                idx_idxs = body_fingers[side]['Index']
                span = float(np.linalg.norm(raw_j[idx_idxs[-1]] - raw_j[idx_idxs[0]]))
                use_body_fingers = 0.02 < span < 0.25
            elif not has_obs and fmt == 'soma77':
                idx_idxs = body_fingers[side]['Index']
                span = float(np.linalg.norm(raw_j[idx_idxs[-1]] - raw_j[idx_idxs[0]]))
                use_body_fingers = span > 0.02
            else:
                use_body_fingers = has_obs

            if not has_obs and not use_body_fingers:
                if anime_style:
                    for dname, _ in DIGITS:
                        for k, (j_idx, _, _, hinge_local) in enumerate(finger_chains[(side, dname)]):
                            ang = np.radians(6.0 if k == 0 else (12.0 if k == 1 else 8.0))
                            q[j_idx] = rotation.compose(rig.q0[j_idx], rotation.from_rotvec(hinge_local * ang))
                continue

            for dname, _ in DIGITS:
                if has_obs:
                    fpts = _hand_digit_points(hand_obs, dname, flip_yz)
                else:
                    fpts = raw_j[list(body_fingers[side][dname])]
                chains = finger_chains[(side, dname)]
                for k, (j_idx, next_idx, _, hinge_local) in enumerate(chains):
                    if k + 1 >= len(fpts):
                        break
                    seg_vec = fpts[k + 1] - fpts[k]
                    if np.linalg.norm(seg_vec) < 1e-6:
                        continue
                    obs_dir = unit(seg_vec)
                    w_now = rig.fk(q, t, [j_idx, next_idx])
                    par_R = rig.rotations(w_now[rig.parent[j_idx]])
                    cur_R = rig.rotations(w_now[j_idx])
                    cur_dir = unit(w_now[next_idx, :3, 3] - w_now[j_idx, :3, 3])
                    wanted_world = swing(cur_dir, obs_dir) @ cur_R
                    wanted_local = rotation.from_matrix(par_R.T @ wanted_world)
                    if not anime_style:
                        q[j_idx] = wanted_local
                        continue
                    delta = rotation.compose(rotation.inv(rig.q0[j_idx]), wanted_local)
                    rv = _quat_to_rotvec(delta)
                    if k >= 1 and dname != 'Thumb':
                        theta = float(np.clip(np.dot(rv, hinge_local), np.radians(-5.0), np.radians(105.0)))
                        delta_clean = rotation.from_rotvec(hinge_local * theta)
                    else:
                        theta_flex = float(np.clip(np.dot(rv, hinge_local), np.radians(-15.0), np.radians(95.0)))
                        lat_vec = rv - np.dot(rv, hinge_local) * hinge_local
                        lat_ang = float(np.linalg.norm(lat_vec))
                        if lat_ang > np.radians(18.0):
                            lat_vec = lat_vec * (np.radians(18.0) / lat_ang)
                        delta_clean = rotation.from_rotvec(hinge_local * theta_flex + lat_vec)
                    q[j_idx] = rotation.compose(rig.q0[j_idx], delta_clean)

        return q, t

    def _compute_quality(self, Q, T, contacts_used):
        rig = self.rig
        _, finger_chains, _, rest_toe_y, _, _, _ = self.meta
        F = len(Q)
        world = rig.fk(Q, T)

        slides_mm = []
        hover_mm = []
        l_toes = rig.humanoid.get('leftToes', rig.humanoid['leftFoot'])
        r_toes = rig.humanoid.get('rightToes', rig.humanoid['rightFoot'])
        for s_i, ti in enumerate((l_toes, r_toes)):
            pos = world[:, ti, :3, 3]
            mask = contacts_used[:, s_i]
            if mask.any():
                hover_mm.extend((np.abs(pos[mask, 1] - rest_toe_y) * 1000.0).tolist())
            both = mask[:-1] & mask[1:]
            if both.any():
                dxz = np.linalg.norm(pos[1:, [0, 2]] - pos[:-1, [0, 2]], axis=-1) * 1000.0
                slides_mm.extend(dxz[both].tolist())

        leg_step_degs = []
        if F > 1:
            for lname in ('leftUpperLeg', 'leftLowerLeg', 'rightUpperLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot'):
                if lname in rig.humanoid:
                    nidx = rig.humanoid[lname]
                    dots = np.clip(np.abs(np.sum(Q[1:, nidx] * Q[:-1, nidx], axis=-1)), 0.0, 1.0)
                    angs = np.degrees(2.0 * np.arccos(dots))
                    leg_step_degs.append(float(np.max(angs)))

        transitions = int(np.sum(np.abs(np.diff(contacts_used.astype(int), axis=0)))) if F > 1 else 0

        lat_angles = []
        for side in ('L', 'R'):
            for dname, _ in DIGITS:
                if dname == 'Thumb':
                    continue
                for k, (j_idx, _, _, hinge_local) in enumerate(finger_chains[(side, dname)]):
                    if k < 1:
                        continue
                    for f in range(F):
                        delta = rotation.compose(rotation.inv(rig.q0[j_idx]), Q[f, j_idx])
                        rv = _quat_to_rotvec(delta)
                        lat = rv - np.dot(rv, hinge_local) * hinge_local
                        lat_angles.append(float(np.degrees(np.linalg.norm(lat))))

        neck_id = rig.humanoid.get('neck', rig.humanoid['head'])
        col_frames = 0
        for f in range(F):
            sa = world[f, rig.hips, :3, 3]
            sb = world[f, neck_id, :3, 3]
            seg = sb - sa
            seg_len2 = max(float(np.dot(seg, seg)), 1e-6)
            hit = False
            for h_k in ('leftHand', 'rightHand'):
                hp = world[f, rig.humanoid[h_k], :3, 3]
                u = float(np.clip(np.dot(hp - sa, seg) / seg_len2, 0.0, 1.0))
                if float(np.linalg.norm(hp - (sa + u * seg))) < 0.16:
                    hit = True
            if float(np.linalg.norm(world[f, rig.humanoid['leftHand'], :3, 3] - world[f, rig.humanoid['rightHand'], :3, 3])) < 0.065:
                hit = True
            col_frames += int(hit)

        return {
            'frames': int(F),
            'fps': FPS,
            'finger_lateral_max_deg': round(float(max(lat_angles)), 2) if lat_angles else 0.0,
            'self_collision_frames': int(col_frames),
            'stance_hover_mm': round(float(np.mean(hover_mm)), 2) if hover_mm else None,
            'foot_slide_mm_per_step': round(float(np.mean(slides_mm)), 2) if slides_mm else None,
            'contact_transitions': transitions,
            'leg_max_step_deg': round(float(max(leg_step_degs)), 2) if leg_step_degs else 0.0,
            'finite': bool(np.isfinite(Q).all() and np.isfinite(T).all()),
        }

    def retarget_npz(self, npz_bytes, motion_id, *, anime_style=True):
        """Retarget an endfield-mocap-sequence/v1 NPZ payload to (meta_dict, keys_bytes, face_doc_or_None, quality_dict)."""
        with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data:
            need('fps' in data and 'format' in data and 'joints3d' in data, 'invalid_mocap_npz')
            fps = int(np.asarray(data['fps']).item())
            need(fps == FPS, 'unsupported_motion_fps')
            fmt = str(np.asarray(data['format']).item())
            need(fmt in ('soma77', 'mhr70'), 'unsupported_mocap_format')
            joints3d = np.asarray(data['joints3d'], dtype=float)
            need(joints3d.ndim == 3 and joints3d.shape[0] >= 2, 'invalid_mocap_shape')
            if fmt == 'soma77':
                need(joints3d.shape[1:] == (77, 3), 'invalid_soma77_shape')
            else:
                need(joints3d.shape[1] >= 65 and joints3d.shape[2] == 3, 'invalid_mhr70_shape')
            need(joints3d.shape[0] <= 180 * FPS + 1, 'motion_range_limit_180_seconds')
            need(np.isfinite(joints3d).all(), 'nonfinite_motion')

            F = joints3d.shape[0]
            foot_contacts = np.asarray(data['foot_contacts'], dtype=float) if 'foot_contacts' in data else None
            hands_left = np.asarray(data['hands_left'], dtype=float) if 'hands_left' in data else None
            hands_right = np.asarray(data['hands_right'], dtype=float) if 'hands_right' in data else None
            hands_valid = np.asarray(data['hands_valid'], dtype=bool) if 'hands_valid' in data else None
            face_doc = None
            if 'face_controls_json' in data:
                raw_face = bytes(np.asarray(data['face_controls_json']).tobytes()).decode('utf-8')
                parsed_face = json.loads(raw_face)
                if isinstance(parsed_face, dict) and isinstance(parsed_face.get('frames'), list):
                    face_doc = self._filter_face_doc(parsed_face, motion_id)

        flip_yz = _torso_dy(joints3d[0], fmt) < 0
        # Center root horizontal offset relative to frame 0
        body_seq = [_body_points(joints3d[f], fmt) for f in range(F)]
        root0_xz = body_seq[0][0]['hips'][[0, 2]].copy()
        for p, _ in body_seq:
            p['hips'] = p['hips'].copy()
            p['hips'][0] -= root0_xz[0]
            p['hips'][2] -= root0_xz[1]

        # Sequence-constant median leg scale and zero-phase pre-smoothing of lower-body landmarks
        rig = self.rig
        rig_leg = float(
            np.linalg.norm(rig.rest[rig.humanoid['leftLowerLeg'], :3, 3] - rig.rest[rig.humanoid['leftUpperLeg'], :3, 3])
            + np.linalg.norm(rig.rest[rig.humanoid['leftFoot'], :3, 3] - rig.rest[rig.humanoid['leftLowerLeg'], :3, 3])
        )
        src_legs = np.array([
            0.5 * (
                float(np.linalg.norm(p['leftLowerLeg'] - p['leftUpperLeg']) + np.linalg.norm(p['leftFoot'] - p['leftLowerLeg']))
                + float(np.linalg.norm(p['rightLowerLeg'] - p['rightUpperLeg']) + np.linalg.norm(p['rightFoot'] - p['rightLowerLeg']))
            )
            for p, _ in body_seq
        ], dtype=float)
        scale = rig_leg / max(float(np.median(src_legs)), 0.2)

        for key in ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes'):
            smoothed = _smooth_gaussian_1d(np.array([p[key] for p, _ in body_seq], dtype=float), passes=1)
            for f in range(F):
                body_seq[f][0][key] = smoothed[f]

        # Smooth pelvis height via softmin across L/R hip-to-ankle extension instead of hard left<=right switches
        _, _, finger_nodes, _, rest_ankle_y, _, _ = self.meta
        rig_hip_y_off = 0.5 * float(
            (rig.rest[rig.hips, 1, 3] - rig.rest[rig.humanoid['leftUpperLeg'], 1, 3])
            + (rig.rest[rig.hips, 1, 3] - rig.rest[rig.humanoid['rightUpperLeg'], 1, 3])
        )
        raw_heights = np.empty(F, dtype=float)
        for f, (p, _) in enumerate(body_seq):
            d_l = float(np.linalg.norm(p['leftUpperLeg'] - p['leftFoot']))
            d_r = float(np.linalg.norm(p['rightUpperLeg'] - p['rightFoot']))
            y_diff = (p['leftFoot'][1] - p['rightFoot'][1]) / 0.04
            w_l = 1.0 / (1.0 + float(np.exp(np.clip(y_diff, -20.0, 20.0))))
            src_hip_ankle = w_l * d_l + (1.0 - w_l) * d_r
            raw_heights[f] = src_hip_ankle * scale + rest_ankle_y + rig_hip_y_off * 0.1
        hip_heights = _smooth_gaussian_1d(raw_heights, passes=2)

        # Derive clean de-glitched L/R stance contacts + smooth continuous blend weights
        if foot_contacts is not None and foot_contacts.shape == (F, 4):
            raw_l = (foot_contacts[:, 0] > 0.5) | (foot_contacts[:, 1] > 0.5)
            raw_r = (foot_contacts[:, 2] > 0.5) | (foot_contacts[:, 3] > 0.5)
        else:
            la = np.array([p['leftFoot'] for p, _ in body_seq])
            ra = np.array([p['rightFoot'] for p, _ in body_seq])
            vl = np.linalg.norm(np.diff(la, axis=0, prepend=la[:1]), axis=-1) * FPS
            vr = np.linalg.norm(np.diff(ra, axis=0, prepend=ra[:1]), axis=-1) * FPS
            raw_l = vl < 0.28
            raw_r = vr < 0.28
        contacts_used = np.column_stack([_clean_contacts(raw_l), _clean_contacts(raw_r)])
        weights_lr = np.column_stack([_contact_weights(contacts_used[:, 0]), _contact_weights(contacts_used[:, 1])])

        Q = np.zeros((F, self.rig.N, 4), dtype=float)
        T = np.zeros((F, self.rig.N, 3), dtype=float)
        ankle_anchor = {'L': None, 'R': None}
        for f in range(F):
            hl = hands_left[f] if hands_left is not None and (hands_valid is None or bool(hands_valid[f, 0])) else None
            hr = hands_right[f] if hands_right is not None and (hands_valid is None or bool(hands_valid[f, 1])) else None
            c_pair = (float(weights_lr[f, 0]), float(weights_lr[f, 1])) if anime_style else (0.0, 0.0)
            Q[f], T[f] = self._solve_frame(
                body_seq[f][0], body_seq[f][1], fmt, hl, hr,
                c_pair, anime_style, flip_yz, ankle_anchor, scale, float(hip_heights[f]),
            )

        if anime_style:
            leg_nodes = [
                rig.humanoid[k]
                for k in ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes')
                if k in rig.humanoid
            ]
            Q = _smooth_quats(Q, leg_nodes, passes=1)
            T[:, rig.hips, :] = _smooth_gaussian_1d(T[:, rig.hips, :], passes=1)

        quality = self._compute_quality(Q, T, contacts_used)
        q, t = self.rig.unity_pose(Q, T)
        if self.secondary is not None:
            saved_fingers = q[:, finger_nodes].copy() if finger_nodes else None
            q, t = secondary_fit.apply(self.secondary, self.rig_doc, q, t)
            if saved_fingers is not None:
                q[:, finger_nodes] = saved_fingers

        # Remove net straight-line drift on non-root motion so characters stay near stage anchor like Performer.clip
        hips = self.rig.hips
        net = t[-1, hips, [0, 2]] - t[0, hips, [0, 2]]
        if float(np.hypot(*net)) > 0.25:
            t[:, hips, [0, 2]] -= np.linspace(0, 1, F)[:, None] * net

        provenance = dict(
            kind=CLIP_KIND,
            npz_sha256=sha256_bytes(npz_bytes),
            source_format=fmt,
            anime_style=bool(anime_style),
            rig_sha256=self.rig_sha256,
            secondary_sha256=self.secondary_sha256,
            coordinate_boundary=f'Mocap {fmt} -> V3 NativeRig RH -> Unity mirrorX',
            quality=quality,
        )
        meta, keys = encode_clip(self.rig_doc, motion_id, q, t, FPS, provenance)
        sha = sha256_bytes(keys)
        return dict(meta, keys=dict(file=sha + '.keys', sha256=sha, byte_count=len(keys))), keys, face_doc, quality

    def _semantic_to_controls(self, sem):
        if self.face_profile is None or not isinstance(sem, dict):
            return {}
        controls, poses, vowels = self.face_profile
        out = {}

        def add_pose(pose_name, scale, prefix=None):
            if scale <= 1e-4 or pose_name not in poses:
                return
            for item in poses[pose_name]:
                ctrl = item.get('control')
                if not ctrl or (prefix is not None and not ctrl.startswith(prefix)):
                    continue
                if ctrl in controls:
                    out[ctrl] = out.get(ctrl, 0.0) + float(item['weight']) * scale

        gx = float(sem.get('gaze_x', 0.0))
        gy = float(sem.get('gaze_y', 0.0))
        for side in ('L', 'R'):
            if gx > 0.03 and f'eye_offset_r_{side}_ctrl' in controls:
                out[f'eye_offset_r_{side}_ctrl'] = gx
            elif gx < -0.03 and f'eye_offset_l_{side}_ctrl' in controls:
                out[f'eye_offset_l_{side}_ctrl'] = -gx
            if gy > 0.03 and f'eye_offset_u_{side}_ctrl' in controls:
                out[f'eye_offset_u_{side}_ctrl'] = gy
            elif gy < -0.03 and f'eye_offset_d_{side}_ctrl' in controls:
                out[f'eye_offset_d_{side}_ctrl'] = -gy

        for side, key in (('L', 'blink_l'), ('R', 'blink_r')):
            val = float(sem.get(key, 0.0))
            if val > 0.02 and f'eye_thinkcloseeyes_a_{side}_ctrl' in controls:
                out[f'eye_thinkcloseeyes_a_{side}_ctrl'] = val

        for vname in ('a', 'o', 'u', 'i', 'e'):
            vw = float(sem.get(f'vowel_{vname}', 0.0))
            if vw > 0.05 and vname in vowels:
                add_pose(vowels[vname], min(1.0, vw), prefix='mouth_')

        happy = float(sem.get('happy', 0.0))
        surprised = float(sem.get('surprised', 0.0))
        angry = float(sem.get('angry', 0.0))
        sad = float(sem.get('sad', 0.0))
        relax = float(sem.get('relax', 0.0))
        if happy > 0.55:
            add_pose('data_facialmorph_emotion_happyl', happy, prefix='eye_')
            add_pose('data_facialmorph_emotion_happyl', happy, prefix='brow_')
        elif happy > 0.20:
            add_pose('data_facialmorph_emotion_happym', happy, prefix='eye_')
            add_pose('data_facialmorph_emotion_happym', happy, prefix='brow_')
        if surprised > 0.25:
            add_pose('data_facialmorph_emotion_surprisedsa', surprised, prefix='eye_')
            add_pose('data_facialmorph_emotion_surprisedsa', surprised, prefix='brow_')
        if angry > 0.25:
            add_pose('data_facialmorph_emotion_angrym', angry, prefix='eye_')
            add_pose('data_facialmorph_emotion_angrym', angry, prefix='brow_')
        if sad > 0.25:
            add_pose('data_facialmorph_emotion_sads', sad, prefix='eye_')
            add_pose('data_facialmorph_emotion_sads', sad, prefix='brow_')
        if relax > 0.05:
            add_pose('data_facialmorph_emotion_relaxa', relax)
        return out

    def _filter_face_doc(self, parsed_face, motion_id):
        allowed = self.allowed_face_controls
        frames_out = []
        detected_count = 0
        for row in parsed_face['frames']:
            if not isinstance(row, dict):
                continue
            raw_ctrl = row.get('controls') if isinstance(row.get('controls'), dict) else {}
            if not raw_ctrl and isinstance(row.get('semantic'), dict):
                raw_ctrl = self._semantic_to_controls(row['semantic'])
            ctrl = {}
            for k, v in raw_ctrl.items():
                if allowed is not None and k not in allowed:
                    continue
                if isinstance(v, (int, float)) and np.isfinite(v):
                    ctrl[str(k)] = round(float(np.clip(v, 0.0, 1.0)), 4)
            det = bool(row.get('detected', False))
            detected_count += int(det)
            frames_out.append({'t': float(row.get('t', 0.0)), 'detected': det, 'controls': ctrl})
        return {
            'schema': 'endfield-mocap-face/v1',
            'motion_id': motion_id,
            'fps': int(parsed_face.get('fps', FPS)),
            'detected_frames': detected_count,
            'frames': frames_out,
        }

    def step_live(self, frame_doc, state, *, anime_style=True, include_hands=True, include_face=True):
        """Causally retarget one streamed frame_doc to a compact Unity-space live pose dict."""
        fmt = frame_doc.get('format')
        need(fmt in ('soma77', 'mhr70'), 'unsupported_mocap_format')
        raw_j = np.asarray(frame_doc.get('joints3d'), dtype=float)
        if fmt == 'soma77':
            need(raw_j.shape == (77, 3), 'invalid_soma77_shape')
        else:
            need(raw_j.ndim == 2 and raw_j.shape[0] >= 65 and raw_j.shape[1] == 3, 'invalid_mhr70_shape')
        need(bool(np.isfinite(raw_j).all()), 'nonfinite_motion')

        if state.flip_yz is None:
            state.flip_yz = bool(_torso_dy(raw_j, fmt) < 0)
        p, norm_j = _body_points(raw_j, fmt)
        if state.root0_xz is None:
            state.root0_xz = p['hips'][[0, 2]].copy()
        p['hips'] = p['hips'].copy()
        p['hips'][0] -= state.root0_xz[0]
        p['hips'][2] -= state.root0_xz[1]

        # Running causal leg scale: adapt fast over first 15 frames, then very slow EMA
        src_leg = 0.5 * (
            float(np.linalg.norm(p['leftLowerLeg'] - p['leftUpperLeg']) + np.linalg.norm(p['leftFoot'] - p['leftLowerLeg']))
            + float(np.linalg.norm(p['rightLowerLeg'] - p['rightUpperLeg']) + np.linalg.norm(p['rightFoot'] - p['rightLowerLeg']))
        )
        state.src_leg_samples.append(max(src_leg, 0.2))
        if len(state.src_leg_samples) > 15:
            state.src_leg_samples.pop(0)
        med_leg = float(np.median(state.src_leg_samples))
        rig = self.rig
        rig_leg = float(
            np.linalg.norm(rig.rest[rig.humanoid['leftLowerLeg'], :3, 3] - rig.rest[rig.humanoid['leftUpperLeg'], :3, 3])
            + np.linalg.norm(rig.rest[rig.humanoid['leftFoot'], :3, 3] - rig.rest[rig.humanoid['leftLowerLeg'], :3, 3])
        )
        scale_obs = rig_leg / max(med_leg, 0.2)
        if state.scale is None:
            state.scale = scale_obs
        elif state.frame_idx < 15:
            state.scale = 0.25 * scale_obs + 0.75 * state.scale
        else:
            state.scale = 0.02 * scale_obs + 0.98 * state.scale
        scale = state.scale

        # Causal EMA on lower-body landmarks
        for key in ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes'):
            if key in state.lower_pts:
                p[key] = 0.55 * p[key] + 0.45 * state.lower_pts[key]
            state.lower_pts[key] = p[key].copy()

        # Softmin hip height + causal EMA
        _, _, finger_nodes, _, rest_ankle_y, _, _ = self.meta
        rig_hip_y_off = 0.5 * float(
            (rig.rest[rig.hips, 1, 3] - rig.rest[rig.humanoid['leftUpperLeg'], 1, 3])
            + (rig.rest[rig.hips, 1, 3] - rig.rest[rig.humanoid['rightUpperLeg'], 1, 3])
        )
        d_l = float(np.linalg.norm(p['leftUpperLeg'] - p['leftFoot']))
        d_r = float(np.linalg.norm(p['rightUpperLeg'] - p['rightFoot']))
        y_diff = (p['leftFoot'][1] - p['rightFoot'][1]) / 0.04
        w_l = 1.0 / (1.0 + float(np.exp(np.clip(y_diff, -20.0, 20.0))))
        raw_h = (w_l * d_l + (1.0 - w_l) * d_r) * scale + rest_ankle_y + rig_hip_y_off * 0.1
        if state.hip_height is None:
            state.hip_height = raw_h
        else:
            state.hip_height = 0.35 * raw_h + 0.65 * state.hip_height

        # Causal contact ramp (+-0.22 per frame)
        fc = frame_doc.get('foot_contacts') or [0.0, 0.0, 0.0, 0.0]
        tgt_l = 1.0 if (fc[0] > 0.5 or fc[1] > 0.5) else 0.0
        tgt_r = 1.0 if (fc[2] > 0.5 or fc[3] > 0.5) else 0.0
        for idx, tgt in ((0, tgt_l), (1, tgt_r)):
            diff = tgt - state.contact_w[idx]
            step = min(0.22, max(-0.22, diff))
            state.contact_w[idx] = float(np.clip(state.contact_w[idx] + step, 0.0, 1.0))
        c_pair = (state.contact_w[0], state.contact_w[1]) if anime_style else (0.0, 0.0)

        hl = None
        hr = None
        if include_hands and isinstance(frame_doc.get('hands_left'), list):
            arr = np.asarray(frame_doc['hands_left'], dtype=float)
            if arr.ndim == 2 and arr.shape[0] in (21, 25) and arr.shape[1] == 3:
                hl = arr
        if include_hands and isinstance(frame_doc.get('hands_right'), list):
            arr = np.asarray(frame_doc['hands_right'], dtype=float)
            if arr.ndim == 2 and arr.shape[0] in (21, 25) and arr.shape[1] == 3:
                hr = arr

        q_raw, t_raw = self._solve_frame(
            p, norm_j, fmt, hl, hr, c_pair,
            bool(anime_style), state.flip_yz, state.ankle_anchor, scale, state.hip_height,
        )

        # Causal hemisphere-aligned SLERP smoothing across consecutive frames
        driven_nodes = getattr(self, '_live_nodes', None)
        if driven_nodes is None:
            driven_nodes = sorted(set(rig.humanoid.values()) | set(finger_nodes))
            self._live_nodes = driven_nodes
            self._live_lower_set = {
                rig.humanoid[k]
                for k in ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes')
                if k in rig.humanoid
            }
        if state.prev_q is not None:
            lower_set = self._live_lower_set
            for nidx in driven_nodes:
                alpha = 0.55 if nidx in lower_set else 0.70
                prev_q = state.prev_q[nidx]
                cur_q = q_raw[nidx]
                if float(np.dot(prev_q, cur_q)) < 0.0:
                    cur_q = -cur_q
                blended = (1.0 - alpha) * prev_q + alpha * cur_q
                nm = float(np.linalg.norm(blended))
                if nm > 1e-8:
                    q_raw[nidx] = blended / nm
            t_raw[rig.hips] = 0.50 * t_raw[rig.hips] + 0.50 * state.prev_hips_t
        state.prev_q = q_raw.copy()
        state.prev_hips_t = t_raw[rig.hips].copy()
        state.frame_idx += 1

        q_u, t_u = self.rig.unity_pose(q_raw, t_raw)
        face_items = []
        if include_face and isinstance(frame_doc.get('face_semantic'), dict):
            mapped = self._semantic_to_controls(frame_doc['face_semantic'])
            allowed = self.allowed_face_controls
            for name, val in mapped.items():
                if allowed is not None and name not in allowed:
                    continue
                if isinstance(val, (int, float)) and np.isfinite(val):
                    w = float(np.clip(val, 0.0, 1.0))
                    if w > 0.01:
                        face_items.append([str(name), round(w, 3)])

        return {
            'active': True,
            'hips_node': int(rig.hips),
            'hips_pos': [round(float(x), 4) for x in t_u[rig.hips]],
            'bones': [
                [int(nidx), round(float(q_u[nidx, 0]), 4), round(float(q_u[nidx, 1]), 4), round(float(q_u[nidx, 2]), 4), round(float(q_u[nidx, 3]), 4)]
                for nidx in driven_nodes
            ],
            'face': face_items,
        }


class LiveRetargetState:
    """Mutable per-stream causal state for MocapRetarget.step_live."""

    def __init__(self):
        self.frame_idx = 0
        self.flip_yz = None
        self.root0_xz = None
        self.src_leg_samples = []
        self.scale = None
        self.lower_pts = {}
        self.hip_height = None
        self.contact_w = [1.0, 1.0]
        self.ankle_anchor = {'L': None, 'R': None}
        self.prev_q = None
        self.prev_hips_t = None
