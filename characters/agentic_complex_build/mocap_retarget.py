"""Retarget monocular mocap (SOMA-77 or MHR-70 body joints, 3D hands, facial semantics) onto a character's NativeRig, as a clip
or frame by frame. Ships in the app's content: no ML framework."""
from collections import deque
import io
import json
import zipfile

import numpy as np

from character import pack_rows
from character_library import read_json
from . import secondary_fit, style_retarget
from .common import need
from .import_generated import contact_intervals, lock_ankles
from .import_vmd import encode_clip, package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, swing, unit, units

CLIP_KIND = 'mocap-retargeted-v3'
FPS = 30
SPINE = ('spine', 'chest', 'upperChest', 'neck', 'head')
LOWER = ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes')
LIVE_LOWER = 0.70  # share of the newest pose in a live lower body
TRAVEL_WINDOW = 31  # frames of the moving average that tells the hips' travel from their sway
MAX_NPZ_MEMBERS = 64
MAX_NPZ_UNCOMPRESSED_BYTES = 128 * 1024**2


def _digits(first, step):
    """Each digit's four joints from the hand out, the thumb first."""
    return [list(range(first + step * k, first + step * k + 4)) for k in range(5)]


# By joint count: FAH / MANO-style and GEM-X EgoHand hands, joint 0 the wrist.
HAND_DIGITS = {21: _digits(1, 4), 25: _digits(1, 5)}
# MHR-70 lists a digit from its tip in.
BODY_DIGITS = {'soma77': {'L': _digits(15, 5), 'R': _digits(43, 5)},
               'mhr70': {'L': [d[::-1] for d in _digits(42, 4)], 'R': [d[::-1] for d in _digits(21, 4)]}}


def _check_npz_bytes(npz_bytes):
    """Reject ZIP bombs before numpy decompresses any .npy entry."""
    need(len(npz_bytes) <= MAX_NPZ_UNCOMPRESSED_BYTES, 'mocap_npz_too_large')
    try:
        with zipfile.ZipFile(io.BytesIO(npz_bytes)) as zf:
            infos = zf.infolist()
    except zipfile.BadZipFile as error:
        raise ValueError('invalid_mocap_npz') from error
    need(len(infos) <= MAX_NPZ_MEMBERS, 'invalid_mocap_npz_members')
    need(sum(info.file_size for info in infos) <= MAX_NPZ_UNCOMPRESSED_BYTES, 'mocap_npz_too_large')


def _check_joints(joints, fmt, ndim):
    need(fmt in BODY_DIGITS, 'unsupported_mocap_format')
    need(joints.ndim == ndim and joints.shape[-1] == 3 and (joints.shape[-2] == 77 if fmt == 'soma77' else joints.shape[-2] >= 65),
         f'invalid_{fmt}_shape')
    need(np.isfinite(joints).all(), 'nonfinite_motion')


def _safe_basis(right, up):
    """rig_math.basis, None where the two hardly span a plane."""
    if min(np.linalg.norm(right), np.linalg.norm(up)) < 1e-6:
        return None
    x, up = unit(right), unit(up)
    y = up - x * np.dot(up, x)
    if np.linalg.norm(y) < 1e-4:
        return None
    y = unit(y)
    return np.stack([x, y, np.cross(x, y)], axis=1)


def _body_points(j, fmt):
    """The semantic 3D points of one frame's joints, which are RH Y-up as every engine gives them."""
    if fmt == 'soma77':
        return {
            'hips': j[0], 'spine': j[1], 'chest': j[2], 'upperChest': j[3], 'neck': j[4], 'head': j[6],
            'leftUpperArm': j[12], 'leftLowerArm': j[13], 'leftHand': j[14],
            'rightUpperArm': j[40], 'rightLowerArm': j[41], 'rightHand': j[42],
            'leftUpperLeg': j[67], 'leftLowerLeg': j[68], 'leftFoot': j[69], 'leftToes': j[71],
            'rightUpperLeg': j[72], 'rightLowerLeg': j[73], 'rightFoot': j[74], 'rightToes': j[76],
            'leftIndexMcp': j[20], 'leftLittleMcp': j[35],
            'rightIndexMcp': j[48], 'rightLittleMcp': j[63],
        }
    hips, shoulders = 0.5 * (j[9] + j[10]), 0.5 * (j[5] + j[6])
    neck = j[69] if len(j) > 69 and np.linalg.norm(j[69] - shoulders) < 0.35 else shoulders
    return {
        'hips': hips, 'spine': hips + 0.30 * (neck - hips), 'chest': hips + 0.58 * (neck - hips), 'upperChest': hips + 0.80 * (neck - hips),
        'neck': neck, 'head': j[0],
        'leftUpperArm': j[5], 'leftLowerArm': j[7], 'leftHand': j[62],
        'rightUpperArm': j[6], 'rightLowerArm': j[8], 'rightHand': j[41],
        'leftUpperLeg': j[9], 'leftLowerLeg': j[11], 'leftFoot': j[13], 'leftToes': 0.5 * (j[15] + j[16]),
        'rightUpperLeg': j[10], 'rightLowerLeg': j[12], 'rightFoot': j[14], 'rightToes': 0.5 * (j[18] + j[19]),
        'leftIndexMcp': j[49], 'leftLittleMcp': j[61],
        'rightIndexMcp': j[28], 'rightLittleMcp': j[40],
    }


def _leg_length(p, side):
    """Thigh plus shin of the points p by humanoid name."""
    hip, knee, foot = (p[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot'))
    return float(np.linalg.norm(knee - hip) + np.linalg.norm(foot - knee))


def _source_leg(p):
    return 0.5 * (_leg_length(p, 'L') + _leg_length(p, 'R'))


def _smooth(arr, passes=1):
    """Zero-phase edge-padded 5-tap Gaussian filter along axis 0."""
    for _ in range(passes):
        p = np.pad(arr, ((2, 2),) + ((0, 0),) * (arr.ndim - 1), mode='edge')
        arr = sum(w * p[k:k + len(arr)] for k, w in enumerate((0.10, 0.22, 0.36, 0.22, 0.10)))
    return arr


def _average(x, frames):
    return np.convolve(np.pad(x, frames // 2, mode='edge'), np.ones(frames) / frames, mode='valid')


def _clean_contacts(mask):
    """mask without the gaps under 3 frames within it, then without the contacts under 4 frames."""
    out = mask.copy()
    for value, least in ((False, 3), (True, 4)):
        edges = np.flatnonzero(np.diff(out)) + 1
        for i, j in zip([0, *edges], [*edges, len(out)]):
            if out[i] == value and j - i < least and (value or (i > 0 and j < len(out))):
                out[i:j] = not value
    return out


def _travel(path):
    """The travel (F, 2) from frame 0 of a horizontal hips path (F, 2): its TRAVEL_WINDOW moving average, plus what is
    left of the path's net shared out by how far that average has moved, so it ends at the net and holds while she stands."""
    mean = np.column_stack([_average(path[:, k], TRAVEL_WINDOW) for k in range(2)])
    travel = mean - mean[0]
    moved = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(mean, axis=0), axis=1))])
    return travel + np.outer(moved / moved[-1], path[-1] - path[0] - travel[-1])


class MocapRetarget:
    def __init__(self, package, cache_dir):
        """package: the character_library Package of the target character."""
        self.rig_doc, self.rig_package = package_rig(package)
        self.rig = rig = NativeRig(self.rig_doc, package_humanoid(package))
        self.secondary = secondary_fit.load(package, cache_dir)
        ids, rest = rig.humanoid, rig.rest[:, :3, 3]
        reference = style_retarget.load_reference(package, cache_dir)
        self.idle_hip_R = np.array(reference['rotations'][rig.nodes[rig.hips]['name']], float) if reference else rig.restR[rig.hips]

        pack = read_json(package.resolve(package.native_entry['presentation']))
        face = read_json(pack_rows.need(package.root, pack, 'animation', 'original-face-controls.json'))
        self.face_controls = {c['name'] for c in face['controls'] if c['bones']}
        self.face_poses = {p['name']: p['weights'] for p in face['poses']}
        self.vowels = {g['label']: g['vowels'] for g in face['lipsync_groups']}['normal']

        # (side, digit) -> each segment's joint, next joint and flexion axis in the joint's own rest frame.
        self.finger_chains = {}
        for side in 'LR':
            hand_R = rig.restR[ids[bone(side, 'Hand')]]
            palm_forward, palm = rig.palm(side)
            for digit in range(5):
                nodes = rig.finger(side, digit)
                chain = self.finger_chains[side, digit] = []
                for joint, after in zip(nodes, nodes[1:]):
                    if joint is None or after is None:
                        continue
                    along = unit(rest[after] - rest[joint])
                    hinge = np.cross(along, hand_R @ unit(palm_forward)) if digit == 0 else np.cross(hand_R @ palm[:, 2], along)
                    chain.append((joint, after, unit(rig.restR[joint].T @ unit(hinge))))
        self.finger_nodes = sorted({joint for chain in self.finger_chains.values() for joint, _, _ in chain})

        feet, toes = ([ids.get(bone(side, x)) for side in 'LR'] for x in ('Foot', 'Toes'))
        if None in toes:
            self.rest_toe_y, foot_length, self.rig_forward = 0.0, 0.10, np.array([0.0, 0.0, 1.0])
        else:
            self.rest_toe_y = 0.5 * float(rest[toes[0], 1] + rest[toes[1], 1])
            forward = (rest[toes[0]] - rest[feet[0]]) + (rest[toes[1]] - rest[feet[1]])
            foot_length, self.rig_forward = 0.5 * float(np.linalg.norm(forward[[0, 2]])), unit(forward * [1, 0, 1])
        self.rest_ankle_y = 0.5 * float(rest[feet[0], 1] + rest[feet[1], 1])
        self.rest_heel_pitch = float(np.arctan2(self.rest_ankle_y - self.rest_toe_y, foot_length))

        left, right = ids['leftUpperLeg'], ids['rightUpperLeg']
        self.rig_leg = _leg_length({name: rest[i] for name, i in ids.items()}, 'L')
        self.hip_above_legs = 0.5 * float((rest[rig.hips, 1] - rest[left, 1]) + (rest[rig.hips, 1] - rest[right, 1]))
        self.neck = ids.get('neck', ids['head'])
        self.rig_hip_R = basis(unit(rest[right] - rest[left]), unit(rest[self.neck] - rest[rig.hips]))
        # Per side the rest basis of the index's and the little finger's directions, None where the rig lacks either.
        self.wrist_rest = {}
        for side in 'LR':
            hand, index, little = (ids.get(bone(side, x)) for x in ('Hand', 'IndexProximal', 'LittleProximal'))
            self.wrist_rest[side] = None if index is None or little is None else \
                _safe_basis(unit(rest[index] - rest[hand]), unit(rest[little] - rest[hand]))
        limbs = [bone(side, x) for side in 'LR' for x in ('UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes')]
        self.limb_nodes = [rig.hips, self.neck] + [ids[k] for k in limbs if k in ids]
        self.lower_nodes = [ids[k] for k in LOWER if k in ids]
        self.live_nodes = sorted({*ids.values(), *self.finger_nodes})

    def _hip_height(self, p, scale):
        """The hips' height over the floor: the hip-to-ankle extension on the rig, blended toward the lower foot's leg."""
        left, right = (float(np.linalg.norm(p[bone(side, 'UpperLeg')] - p[bone(side, 'Foot')])) for side in 'LR')
        lift = (p['leftFoot'][1] - p['rightFoot'][1]) / 0.04
        w = 1.0 / (1.0 + float(np.exp(np.clip(lift, -20.0, 20.0))))
        return (w * left + (1.0 - w) * right) * scale + self.rest_ankle_y + self.hip_above_legs * 0.1

    def _solve_frame(self, pts, joints, fmt, hands, contacts, ankle_anchor, scale, hip_height, root0, *, anime_style, include_hands):
        """(local rotations, local positions, whether any finger followed the source) of one frame. contacts: each foot's contact
        weight; ankle_anchor: {side: where the planted ankle holds, None in the air}, updated in place."""
        rig, ids = self.rig, self.rig.humanoid
        q, t = rig.q0.copy(), rig.t0.copy()

        def world_R(node):
            return rig.rotations(rig.fk(q, t, [node])[node])

        def aim(node, child, wanted):
            """Swings node so that child lies in the direction wanted from it."""
            w = rig.fk(q, t, [node, child])
            rig.set_world_rotation(q, t, node, swing(unit(w[child, :3, 3] - w[node, :3, 3]), unit(wanted)) @ rig.rotations(w[node]))

        hip_delta = basis(unit(pts['rightUpperLeg'] - pts['leftUpperLeg']), unit(pts['neck'] - pts['hips'])) @ self.rig_hip_R.T
        rig.set_world_rotation(q, t, rig.hips, hip_delta @ (self.idle_hip_R if anime_style else rig.restR[rig.hips]))
        t[rig.hips] = [np.clip((pts['hips'][0] - root0[0]) * scale, -1.5, 1.5), np.clip(hip_height, 0.35, 1.35),
                       np.clip((pts['hips'][2] - root0[1]) * scale, -1.5, 1.5)]

        for name, child in zip(SPINE, SPINE[1:]):
            if name in ids and child in ids:
                node, now = ids[name], world_R(ids[name])
                along = now @ rig.restR[node].T @ (rig.rest[ids[child], :3, 3] - rig.rest[node, :3, 3])
                rig.set_world_rotation(q, t, node, swing(unit(along), unit(pts[child] - pts[name])) @ now)
        for limb in (('UpperArm', 'LowerArm', 'Hand'), ('UpperLeg', 'LowerLeg', 'Foot')):
            for side in 'LR':
                for name, child in zip(limb, limb[1:]):
                    name, child = bone(side, name), bone(side, child)
                    aim(ids[name], ids[child], pts[child] - pts[name])

        for side, hand in zip('LR', hands):
            if self.wrist_rest[side] is None:
                continue
            if hand is not None and np.isfinite(hand).all():
                digits = HAND_DIGITS[len(hand)]
                index, little = hand[digits[1][0]] - hand[0], hand[digits[4][0]] - hand[0]
            else:
                index, little = (pts[bone(side, x)] - pts[bone(side, 'Hand')] for x in ('IndexMcp', 'LittleMcp'))
            seen = _safe_basis(index, little)
            if seen is not None:
                node = ids[bone(side, 'Hand')]
                rig.set_world_rotation(q, t, node, seen @ self.wrist_rest[side].T @ rig.restR[node])

        for side in 'LR':
            foot, toes = bone(side, 'Foot'), bone(side, 'Toes')
            if toes in ids:
                aim(ids[foot], ids[toes], pts[toes] - pts[foot])

        if anime_style:
            self._plant_feet(q, t, pts, hip_delta, contacts, ankle_anchor, world_R)
            self._clear_hands(q, t, world_R)

        tracked = False
        for side, hand in zip('LR', hands):
            points = None
            if hand is not None and np.isfinite(hand).all():
                points = [hand[d] for d in HAND_DIGITS[len(hand)]]
            elif include_hands:
                # A distant body's fingers collapse to a point or scatter: then the light curl looks better.
                index = BODY_DIGITS[fmt][side][1]
                if 0.02 < np.linalg.norm(joints[index[-1]] - joints[index[0]]) < (0.25 if fmt == 'mhr70' else np.inf):
                    points = [joints[d] for d in BODY_DIGITS[fmt][side]]
            node = ids[bone(side, 'Hand')]
            hand_world = rig.fk(q, t, [node])
            for digit in range(5):
                for k, (joint, after, hinge) in enumerate(self.finger_chains[side, digit]):
                    if points is None:
                        if anime_style:
                            q[joint] = rotation.compose(rig.q0[joint], rotation.from_rotvec(hinge * np.radians((6.0, 12.0, 8.0)[k])))
                        continue
                    segment = points[digit][k + 1] - points[digit][k]
                    if np.linalg.norm(segment) < 1e-6:
                        continue
                    tracked = True
                    w = rig.fk(q, t, [joint, after], on=(node, hand_world))
                    wanted = swing(unit(w[after, :3, 3] - w[joint, :3, 3]), unit(segment)) @ rig.rotations(w[joint])
                    local = rotation.from_matrix(rig.rotations(w[rig.parent[joint]]).T @ wanted)
                    if anime_style:
                        turn = rotation.as_rotvec(rotation.compose(rotation.inv(rig.q0[joint]), local))
                        flexion = np.dot(turn, hinge)
                        if k and digit:
                            turn = hinge * np.clip(flexion, np.radians(-5.0), np.radians(105.0))
                        else:
                            sideways = turn - flexion * hinge
                            angle = np.linalg.norm(sideways)
                            if angle > np.radians(18.0):
                                sideways = sideways * (np.radians(18.0) / angle)
                            turn = hinge * np.clip(flexion, np.radians(-15.0), np.radians(95.0)) + sideways
                        local = rotation.compose(rig.q0[joint], rotation.from_rotvec(turn))
                    q[joint] = local
        return q, t, tracked

    def _plant_feet(self, q, t, pts, hip_delta, contacts, ankle_anchor, world_R):
        """Leg IK that holds a planted foot, tips it over the toes as the source's heel rises, and keeps the others over the floor."""
        rig, ids = self.rig, self.rig.humanoid
        world = rig.fk(q, t, self.limb_nodes)
        knee_forward = unit((hip_delta @ self.rig_forward) * [1, 0, 1])

        def solve(chain, target, world):
            hip, knee = world[chain[0], :3, 3], world[chain[1], :3, 3]
            d = unit(target - hip)
            bend = (knee - hip) - float(np.dot(knee - hip, d)) * d
            if np.dot(bend, knee_forward) < 0.0:
                bend = bend - np.dot(bend, knee_forward) * knee_forward
            return rig.solve_limb(q, t, chain, target, endR=world_R(chain[2]), hint=unit(bend + 0.35 * knee_forward))

        legs, overshoot = [], 0.0
        for side, weight in zip('LR', contacts):
            chain = [ids[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')]
            toes = ids.get(bone(side, 'Toes'))
            ankle = world[chain[2], :3, 3]
            toe = ankle if toes is None else world[toes, :3, 3]
            planted = weight > 0.02
            if planted:
                here, anchor = ankle[[0, 2]], ankle_anchor[side]
                # A firm contact holds tighter than one that ramps in or out.
                hold = 0.90 if weight > 0.8 else 0.70
                anchor = ankle_anchor[side] = here if anchor is None else hold * anchor + (1.0 - hold) * here
                source = pts[bone(side, 'Toes')] - pts[bone(side, 'Foot')]
                pitch = float(np.arctan2(-source[1], max(np.linalg.norm(source[[0, 2]]), 1e-4)))
                tip = 0.0 if toes is None else float(np.clip((pitch - (self.rest_heel_pitch + 0.06)) / 0.16, 0.0, 1.0))
                stance = np.array([anchor[0], self.rest_ankle_y, anchor[1]])
                if tip > 1e-3:
                    length = float(np.linalg.norm(rig.rest[toes, :3, 3] - rig.rest[chain[2], :3, 3]))
                    tipped = toe - unit((toe - ankle) * [1, 0, 1]) * (length * np.cos(pitch))
                    tipped[1] = self.rest_toe_y + length * np.sin(pitch)
                    stance = (1.0 - tip) * stance + tip * tipped
                free = np.array([ankle[0], max(ankle[1], self.rest_ankle_y), ankle[2]])
                target = (1.0 - weight) * free + weight * stance
            else:
                ankle_anchor[side] = None
                target = np.array([ankle[0], max(ankle[1] + max(self.rest_toe_y - toe[1], 0.0), self.rest_ankle_y), ankle[2]])
            overshoot = max(overshoot, solve(chain, target, world))
            legs.append((chain, toes, target, planted))
        if overshoot > 0.002:
            t[rig.hips, 1] = max(0.30, t[rig.hips, 1] - overshoot - 0.002)
        world = rig.fk(q, t, self.limb_nodes)
        for chain, toes, target, planted in legs:
            solve(chain, target, world)
            if planted and toes is not None:
                w = rig.fk(q, t, [chain[2], toes])
                forward = w[toes, :3, 3] - w[chain[2], :3, 3]
                flat = forward * [1, 0, 1]
                if np.linalg.norm(flat) > 1e-4:
                    rig.set_world_rotation(q, t, toes, swing(unit(forward), unit(flat)) @ rig.rotations(w[toes]))

    def _clear_hands(self, q, t, world_R):
        """Arm IK that moves the hands out of the torso capsule, then apart."""
        rig, ids = self.rig, self.rig.humanoid
        arms = [[ids[bone(side, x)] for x in ('UpperArm', 'LowerArm', 'Hand')] for side in 'LR']
        at = rig.fk(q, t, self.limb_nodes)[:, :3, 3]
        clearance = 0.115 + 0.047
        for shoulder, elbow, hand in arms:
            out = at[hand] - style_retarget.segment_closest(at[[hand]], at[[rig.hips]], at[[self.neck]])[0]
            distance = float(np.linalg.norm(out))
            if distance < clearance:
                rig.solve_limb(q, t, (shoulder, elbow, hand), at[hand] + unit(out) * (clearance - distance), endR=world_R(hand),
                               hint=at[elbow] - at[shoulder])
        at = rig.fk(q, t, self.limb_nodes)[:, :3, 3]
        between = at[arms[0][2]] - at[arms[1][2]]
        distance = float(np.linalg.norm(between))
        if distance < 0.068:
            for sign, arm in zip((1, -1), arms):
                rig.solve_limb(q, t, arm, at[arm[2]] + sign * (unit(between) * (0.068 - distance) * 0.5), endR=world_R(arm[2]))

    def _compute_quality(self, Q, T, contacts):
        rig, ids = self.rig, self.rig.humanoid
        world = rig.fk(Q, T)
        slides, hovers = [], []
        for side, mask in zip('LR', contacts.T):
            toe = world[:, ids.get(bone(side, 'Toes'), ids[bone(side, 'Foot')]), :3, 3]
            hovers.append(np.abs(toe[mask, 1] - self.rest_toe_y) * 1000.0)
            slides.append((np.linalg.norm(np.diff(toe[:, [0, 2]], axis=0), axis=-1) * 1000.0)[mask[:-1] & mask[1:]])
        slides, hovers = np.concatenate(slides), np.concatenate(hovers)
        legs = [ids[bone(side, x)] for side in 'LR' for x in ('UpperLeg', 'LowerLeg', 'Foot')]
        steps = np.degrees(2.0 * np.arccos(np.clip(np.abs(np.sum(Q[1:, legs] * Q[:-1, legs], axis=-1)), 0.0, 1.0)))
        sideways = [0.0]
        for (_, digit), chain in self.finger_chains.items():
            for joint, _, hinge in chain[1:] if digit else ():
                turn = rotation.as_rotvec(rotation.compose(rotation.inv(rig.q0[joint]), Q[:, joint]))
                sideways.append(np.degrees(np.linalg.norm(turn - (turn @ hinge)[:, None] * hinge, axis=-1)).max())
        left, right, hips, neck = (world[:, i, :3, 3] for i in (ids['leftHand'], ids['rightHand'], rig.hips, self.neck))
        hit = np.linalg.norm(left - right, axis=-1) < 0.065
        for hand in (left, right):
            hit |= np.linalg.norm(hand - style_retarget.segment_closest(hand, hips, neck), axis=-1) < 0.16
        return {
            'frames': len(Q),
            'fps': FPS,
            'finger_lateral_max_deg': round(float(max(sideways)), 2),
            'self_collision_frames': int(hit.sum()),
            'stance_hover_mm': round(float(hovers.mean()), 2) if len(hovers) else None,
            'foot_slide_mm_per_step': round(float(slides.mean()), 2) if len(slides) else None,
            'contact_transitions': int(np.sum(np.diff(contacts, axis=0))),
            'leg_max_step_deg': round(float(steps.max()), 2),
            'finite': bool(np.isfinite(Q).all() and np.isfinite(T).all()),
        }

    def retarget_npz(self, npz_bytes, motion_id, *, anime_style=True, include_hands=True):
        """(clip document, keys bytes, face document or None, quality) of an endfield-mocap-sequence/v1 NPZ."""
        _check_npz_bytes(npz_bytes)
        with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data:
            need({'fps', 'format', 'joints3d', 'foot_contacts'} <= set(data), 'invalid_mocap_npz')
            need(int(data['fps']) == FPS, 'unsupported_motion_fps')
            fmt, joints = str(data['format']), np.asarray(data['joints3d'], dtype=float)
            _check_joints(joints, fmt, 3)
            F = len(joints)
            need(F >= 2, 'invalid_mocap_shape')
            need(F <= 180 * FPS + 1, 'motion_range_limit_180_seconds')
            touching = data['foot_contacts'] > 0.5
            need(touching.shape == (F, 4), 'invalid_mocap_npz')
            hands = [np.asarray(data[k], dtype=float) if include_hands and k in data else None for k in ('hands_left', 'hands_right')]
            need(all(h is None or h.shape[1] in HAND_DIGITS for h in hands), 'unsupported_hand_joints')
            valid = data['hands_valid'].astype(bool) if 'hands_valid' in data else np.ones((F, 2), bool)
            face = json.loads(data['face_controls_json'].tobytes()) if 'face_controls_json' in data else None

        rig = self.rig
        body = [_body_points(j, fmt) for j in joints]
        root0 = body[0]['hips'][[0, 2]]
        scale = self.rig_leg / max(float(np.median([_source_leg(p) for p in body])), 0.2)
        for key in LOWER:
            for p, point in zip(body, _smooth(np.array([p[key] for p in body]))):
                p[key] = point
        heights = _smooth(np.array([self._hip_height(p, scale) for p in body]), passes=2)

        # The left heel and toe, then the right.
        contacts = np.column_stack([_clean_contacts(touching[:, k] | touching[:, k + 1]) for k in (0, 2)])
        # The averaged contacts ramp a foot in and out of its hold.
        weights = np.column_stack([np.clip(_average(x, 5), 0.0, 1.0) for x in contacts.T])

        Q, T = np.zeros((F, rig.N, 4)), np.zeros((F, rig.N, 3))
        ankle_anchor, hand_frames = {'L': None, 'R': None}, 0
        for f in range(F):
            Q[f], T[f], tracked = self._solve_frame(
                body[f], joints[f], fmt, [h[f] if h is not None and ok else None for h, ok in zip(hands, valid[f])], weights[f].tolist(),
                ankle_anchor, scale, heights[f], root0, anime_style=anime_style, include_hands=include_hands)
            hand_frames += tracked

        if anime_style:
            for j in self.lower_nodes:
                for f in range(1, F):
                    if np.dot(Q[f - 1, j], Q[f, j]) < 0.0:
                        Q[f, j] *= -1.0
                Q[:, j] = units(_smooth(Q[:, j]))
            T[:, rig.hips] = _smooth(T[:, rig.hips])

        # Keep her near the stage anchor: the hips lose their travel and each foot holds where it touched down.
        hips = rig.hips
        removed = float(np.hypot(*(T[-1, hips, [0, 2]] - T[0, hips, [0, 2]])))
        if removed > 0.25:
            T[:, hips, [0, 2]] -= _travel(T[:, hips, [0, 2]])
            # A rig without toes gives its foot for them: the ankle still locks, without the knee's forward nudge.
            legs = {side: (*(rig.humanoid[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')),
                           rig.humanoid.get(bone(side, 'Toes'), rig.humanoid[bone(side, 'Foot')])) for side in 'LR'}
            intervals = {side: contact_intervals(x) for side, x in zip('LR', contacts.T)}
            lock_ankles(rig, Q, T, rig.fk(Q, T, sum(legs.values(), ())), legs, intervals)
        else:
            removed = 0.0
        quality = dict(self._compute_quality(Q, T, contacts), removed_travel_m=removed, hand_frames=hand_frames)
        q, t = rig.unity_pose(Q, T)
        fingers = q[:, self.finger_nodes]
        q, t = secondary_fit.apply(self.secondary, self.rig_doc, q, t)
        q[:, self.finger_nodes] = fingers
        provenance = dict(
            kind=CLIP_KIND,
            source_format=fmt,
            anime_style=bool(anime_style),
            rig_package=self.rig_package,
            coordinate_boundary=f'Mocap {fmt} -> V3 NativeRig RH -> Unity mirrorX',
            quality=quality,
        )
        meta, keys = encode_clip(self.rig_doc, motion_id, q, t, FPS, provenance)
        return dict(meta, keys=dict(file=motion_id + '.keys')), keys, self._face_document(face, motion_id), quality

    def _controls(self, semantic):
        """{original face control: weight in 0..1} of one frame's facial semantics."""
        if not isinstance(semantic, dict):
            return {}
        value = lambda key: float(semantic.get(key, 0.0))
        out = {}

        def put(name, weight):
            if name in self.face_controls:
                out[name] = weight

        def pose(name, scale, prefix=''):
            for item in self.face_poses.get(name, ()):
                control = item['control']
                if control.startswith(prefix):
                    put(control, out.get(control, 0.0) + float(item['weight']) * scale)

        for side in 'LR':
            for turn, more, less in ((value('gaze_x'), 'r', 'l'), (value('gaze_y'), 'u', 'd')):
                if abs(turn) > 0.03:
                    put(f'eye_offset_{more if turn > 0 else less}_{side}_ctrl', abs(turn))
        for side, key in (('L', 'blink_l'), ('R', 'blink_r')):
            if value(key) > 0.02:
                put(f'eye_thinkcloseeyes_a_{side}_ctrl', value(key))
        for vowel in 'aouie':
            if value('vowel_' + vowel) > 0.05 and vowel in self.vowels:
                pose(self.vowels[vowel], min(1.0, value('vowel_' + vowel)), 'mouth_')
        happy = 'happyl' if value('happy') > 0.55 else 'happym'
        for key, name, least in (('happy', happy, 0.20), ('surprised', 'surprisedsa', 0.25), ('angry', 'angrym', 0.25), ('sad', 'sads', 0.25)):
            if value(key) > least:
                for prefix in ('eye_', 'brow_'):
                    pose('data_facialmorph_emotion_' + name, value(key), prefix)
        if value('relax') > 0.05:
            pose('data_facialmorph_emotion_relaxa', value('relax'))
        return {name: float(np.clip(weight, 0.0, 1.0)) for name, weight in out.items() if np.isfinite(weight)}

    def _face_document(self, face, motion_id):
        if not isinstance(face, dict) or not isinstance(face.get('frames'), list):
            return None
        frames = [{'t': float(row.get('t', 0.0)), 'detected': bool(row.get('detected', False)),
                   'controls': {name: round(weight, 4) for name, weight in self._controls(row.get('semantic')).items()}}
                  for row in face['frames'] if isinstance(row, dict)]
        return {
            'schema': 'endfield-mocap-face/v1',
            'motion_id': motion_id,
            'fps': int(face.get('fps', FPS)),
            'detected_frames': sum(row['detected'] for row in frames),
            'frames': frames,
        }

    def step_live(self, frame_doc, state, *, anime_style=True, include_hands=True, include_face=True):
        """The Unity-space live pose of one streamed frame, from it and the frames state has seen."""
        rig, fmt = self.rig, frame_doc.get('format')
        joints = np.asarray(frame_doc.get('joints3d'), dtype=float)
        _check_joints(joints, fmt, 2)
        p = _body_points(joints, fmt)
        if state.root0 is None:
            state.root0 = p['hips'][[0, 2]]

        state.legs.append(max(_source_leg(p), 0.2))
        scale = self.rig_leg / float(np.median(state.legs))
        if state.scale is not None:
            share = 0.25 if state.frames < 15 else 0.02
            scale = share * scale + (1.0 - share) * state.scale
        state.scale = scale

        touching = frame_doc.get('foot_contacts') or [0.0] * 4
        for k, side in enumerate((touching[:2], touching[2:])):
            state.contacts[k] = float(np.clip(max(side) > 0.5, state.contacts[k] - 0.22, state.contacts[k] + 0.22))

        hands = [None, None]
        for k, key in enumerate(('hands_left', 'hands_right')):
            if include_hands and isinstance(frame_doc.get(key), list):
                hand = np.asarray(frame_doc[key], dtype=float)
                if hand.ndim == 2 and len(hand) in HAND_DIGITS and hand.shape[1] == 3:
                    hands[k] = hand

        q, t, state.has_hands = self._solve_frame(
            p, joints, fmt, hands, state.contacts, state.ankle_anchor, scale, self._hip_height(p, scale), state.root0,
            anime_style=anime_style, include_hands=include_hands)

        # The feet and hips are the noisiest and get one light pass; the renderer eases every bone after it.
        if state.last is not None:
            last_q, last_hips = state.last
            for j in self.lower_nodes:
                now = -q[j] if np.dot(last_q[j], q[j]) < 0.0 else q[j]
                q[j] = unit((1.0 - LIVE_LOWER) * last_q[j] + LIVE_LOWER * now)
            t[rig.hips] = LIVE_LOWER * t[rig.hips] + (1.0 - LIVE_LOWER) * last_hips
        state.last = q, t[rig.hips]
        state.frames += 1

        q, t = rig.unity_pose(q, t)
        face = self._controls(frame_doc.get('face_semantic')) if include_face else {}
        return {
            'active': True,
            'hips_node': int(rig.hips),
            'hips_pos': [round(float(x), 4) for x in t[rig.hips]],
            'bones': [[int(j), *(round(float(x), 4) for x in q[j])] for j in self.live_nodes],
            'face': [[name, round(weight, 3)] for name, weight in face.items() if weight > 0.01],
        }


class LiveRetargetState:
    """One stream's state for MocapRetarget.step_live."""

    def __init__(self):
        self.frames = 0
        self.has_hands = False
        self.root0 = None
        self.legs = deque(maxlen=15)
        self.scale = None
        self.contacts = [1.0, 1.0]
        self.ankle_anchor = {'L': None, 'R': None}
        self.last = None
