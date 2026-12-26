"""Retarget monocular mocap (MHR-70 joints, facial semantics) onto a character's NativeRig, as a clip
or frame by frame. Ships in the app's content: no ML framework."""
from collections import deque
import io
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
from .mmd.rig_math import basis, bone, swings, unit, units

CLIP_KIND = 'mocap-retargeted-v3'
FPS = 30
SPINE = ('spine', 'chest', 'upperChest', 'neck', 'head')
LOWER = ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes')
LIVE_LOWER = 0.70  # share of the newest pose in a live lower body
TRAVEL_WINDOW = 31  # frames of the moving average that tells the hips' travel from their sway
MAX_NPZ_MEMBERS = 64
MAX_NPZ_UNCOMPRESSED_BYTES = 128 * 1024**2
# Each digit's four joints from the hand out, the thumb first; MHR-70 lists a digit from its tip in.
BODY_DIGITS = {side: [list(range(first + 4 * k, first + 4 * k + 4))[::-1] for k in range(5)] for side, first in (('L', 42), ('R', 21))}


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


def _check_joints(joints, ndim):
    need(joints.ndim == ndim and joints.shape[-1] == 3 and joints.shape[-2] >= 65, 'invalid_mocap_shape')
    need(np.isfinite(joints).all(), 'nonfinite_motion')


def _wrist_basis(index, little):
    """rig_math.basis of each frame's directions (F, 3) to the index and the little finger, and whether they span a plane."""
    x, up = units(index), units(little)
    across = np.linalg.norm(up - x * np.sum(up * x, -1, keepdims=True), axis=-1)
    return basis(x, up), (np.linalg.norm(index, axis=-1) >= 1e-6) & (np.linalg.norm(little, axis=-1) >= 1e-6) & (across >= 1e-4)


def _body_points(j):
    """The semantic 3D points, (F, 3) by name, of the joints j (F, J, 3), which are RH Y-up."""
    j = np.moveaxis(j, 1, 0)
    hips, shoulders = 0.5 * (j[9] + j[10]), 0.5 * (j[5] + j[6])
    neck = np.where(np.linalg.norm(j[69] - shoulders, axis=-1, keepdims=True) < 0.35, j[69], shoulders) if len(j) > 69 else shoulders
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
    """Thigh plus shin of the points p (..., 3) by humanoid name."""
    hip, knee, foot = (p[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot'))
    return np.linalg.norm(knee - hip, axis=-1) + np.linalg.norm(foot - knee, axis=-1)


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
        reference = style_retarget.rig_reference(package)
        self.idle_hip_R = np.array(reference['rotations'][rig.nodes[rig.hips]['name']], float) if reference else rig.restR[rig.hips]

        pack = read_json(package.resolve(package.native_entry['presentation']))
        face = read_json(pack_rows.need(package.root, pack, 'animation', 'original-face-controls.json'))
        self.face_controls = {c['name'] for c in face['controls'] if c['bones']}
        self.face_poses = {p['name']: p['weights'] for p in face['poses']}
        self.vowels = {g['label']: g['vowels'] for g in face['lipsync_groups']}['normal']

        # Finger segments run out from the palm. Each hinge and resting curl is in its joint's local frame.
        self.finger_joints = {}
        for side in 'LR':
            chains = []
            hand_R = rig.restR[ids[bone(side, 'Hand')]]
            palm_forward, palm = rig.palm(side)
            for digit in range(5):
                nodes = rig.finger(side, digit)
                chain = []
                for k, joint in enumerate(nodes[:3]):
                    # Without a node after it, on along the finger: at rest it turns with the segment before it.
                    start, end = (joint, nodes[k + 1]) if nodes[k + 1] is not None else (nodes[k - 1] if k else None, joint)
                    if start is None or end is None:
                        continue
                    along = unit(rest[end] - rest[start])
                    hinge = np.cross(along, hand_R @ unit(palm_forward)) if digit == 0 else np.cross(hand_R @ palm[:, 2], along)
                    chain.append((digit, joint, start, end, unit(rig.restR[joint].T @ unit(hinge))))
                chains.append(chain)
            self.finger_joints[side] = []
            for k in range(max(map(len, chains))):
                digits, joints, start, end, hinge = map(np.array, zip(*(chain[k] for chain in chains if len(chain) > k)))
                curl = rotation.compose(rig.q0[joints], rotation.from_rotvec(hinge * np.radians((6.0, 12.0, 8.0)[k])))
                self.finger_joints[side].append((digits, joints, start, end, hinge, curl))
        self.finger_nodes = sorted({int(joint) for rows in self.finger_joints.values() for _, joints, *_ in rows for joint in joints})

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
        self.neck = ids.get('neck', ids['head'])
        self.rig_hip_R = basis(unit(rest[right] - rest[left]), unit(rest[self.neck] - rest[rig.hips]))
        # Per side the rest basis of the index's and the little finger's directions, None where the rig lacks either.
        self.wrist_rest = {}
        for side in 'LR':
            hand, index, little = (ids.get(bone(side, x)) for x in ('Hand', 'IndexProximal', 'LittleProximal'))
            seen, flat = (None, [False]) if index is None or little is None else \
                _wrist_basis((rest[index] - rest[hand])[None], (rest[little] - rest[hand])[None])
            self.wrist_rest[side] = seen[0] if flat[0] else None
        limbs = [bone(side, x) for side in 'LR' for x in ('UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes')]
        self.limb_nodes = [rig.hips, self.neck] + [ids[k] for k in limbs if k in ids]
        self.lower_nodes = [ids[k] for k in LOWER if k in ids]
        self.live_nodes = sorted({*ids.values(), *self.finger_nodes})

    def _hip_height(self, p, scale):
        """The hips' height over the floor per frame: the hip-to-ankle extension on the rig, blended toward the lower foot's leg."""
        left, right = (np.linalg.norm(p[bone(side, 'UpperLeg')] - p[bone(side, 'Foot')], axis=-1) for side in 'LR')
        w = 1.0 / (1.0 + np.exp(np.clip((p['leftFoot'][:, 1] - p['rightFoot'][:, 1]) / 0.04, -20.0, 20.0)))
        return (w * left + (1.0 - w) * right) * scale + self.rest_ankle_y

    def _solve_frames(self, pts, joints, contacts, ankle_anchor, scale, hip_height, root0, include_hands):
        """(local rotations (F, N, 4), local positions (F, N, 3), whether any finger followed the source (F,)) of consecutive
        frames. contacts (F, 2): each foot's contact weight; ankle_anchor: {side: where the planted ankle holds, None in the
        air}, read for the first frame and left as the last one's."""
        rig, ids, F = self.rig, self.rig.humanoid, len(joints)
        q, t = np.repeat(rig.q0[None], F, 0), np.repeat(rig.t0[None], F, 0)

        def aim(node, child, wanted):
            """Swings node so that child lies in the direction wanted from it."""
            w = rig.fk(q, t, [node, child])
            rig.set_world_rotation(q, w, node, swings(w[:, child, :3, 3] - w[:, node, :3, 3], wanted) @ rig.rotations(w[:, node]))

        hip_delta = basis(pts['rightUpperLeg'] - pts['leftUpperLeg'], units(pts['neck'] - pts['hips'])) @ self.rig_hip_R.T
        rig.set_world_rotation(q, rig.rest[None], rig.hips, hip_delta @ self.idle_hip_R)
        t[:, rig.hips] = np.clip(np.column_stack([(pts['hips'][:, 0] - root0[0]) * scale, hip_height, (pts['hips'][:, 2] - root0[1]) * scale]),
                                 [-1.5, 0.35, -1.5], [1.5, 1.35, 1.5])

        for name, child in zip(SPINE, SPINE[1:]):
            if name in ids and child in ids:
                node = ids[name]
                w = rig.fk(q, t, [node])
                now = rig.rotations(w[:, node])
                along = now @ rig.restR[node].T @ (rig.rest[ids[child], :3, 3] - rig.rest[node, :3, 3])
                rig.set_world_rotation(q, w, node, swings(along, pts[child] - pts[name]) @ now)
        for limb in (('UpperArm', 'LowerArm', 'Hand'), ('UpperLeg', 'LowerLeg', 'Foot')):
            for side in 'LR':
                for name, child in zip(limb, limb[1:]):
                    name, child = bone(side, name), bone(side, child)
                    aim(ids[name], ids[child], pts[child] - pts[name])

        for side in 'LR':
            if self.wrist_rest[side] is None:
                continue
            node = ids[bone(side, 'Hand')]
            seen, flat = _wrist_basis(*(pts[bone(side, x)] - pts[bone(side, 'Hand')] for x in ('IndexMcp', 'LittleMcp')))
            if flat.any():
                rig.set_world_rotation(q, rig.fk(q, t, [node]), node, seen @ self.wrist_rest[side].T @ rig.restR[node], on=flat)

        for side in 'LR':
            foot, toes = bone(side, 'Foot'), bone(side, 'Toes')
            if toes in ids:
                aim(ids[foot], ids[toes], pts[toes] - pts[foot])

        self._plant_feet(q, t, pts, hip_delta, contacts, ankle_anchor)
        self._clear_hands(q, t)

        tracked = np.zeros(F, bool)
        for side in 'LR':
            points = joints[:, BODY_DIGITS[side]]
            # A distant body's fingers collapse to a point or scatter: then the light curl looks better.
            index = np.linalg.norm(points[:, 1, -1] - points[:, 1, 0], axis=-1)
            seen = include_hands & (0.02 < index) & (index < 0.25)
            node = ids[bone(side, 'Hand')]
            hand_world = rig.fk(q, t, [node]) if seen.any() else None
            for k, (digits, joints_k, start, end, hinge, curl) in enumerate(self.finger_joints[side]):
                q[:, joints_k] = np.where(seen[:, None, None], q[:, joints_k], curl)
                if hand_world is None:
                    continue
                segment = points[:, digits, k + 1] - points[:, digits, k]
                on = seen[:, None] & (np.linalg.norm(segment, axis=-1) >= 1e-6)
                tracked |= on.any(1)
                w = rig.fk(q, t, [*joints_k, *start, *end], on=(node, hand_world))
                wanted = swings((w[:, end] - w[:, start])[..., :3, 3], segment) @ rig.rotations(w[:, joints_k])
                local = rotation.from_matrix(np.swapaxes(rig.rotations(w[:, rig.parent[joints_k]]), -1, -2) @ wanted)
                turn = rotation.as_rotvec(rotation.compose(rotation.inv(rig.q0[joints_k]), local))
                flexion = np.sum(turn * hinge, -1, keepdims=True)
                sideways = turn - flexion * hinge
                sideways = sideways * np.minimum(1.0, np.radians(18.0) / np.maximum(np.linalg.norm(sideways, axis=-1, keepdims=True), 1e-12))
                turn = np.where((digits > 0)[:, None] & (k > 0), hinge * np.clip(flexion, np.radians(-5.0), np.radians(105.0)),
                                hinge * np.clip(flexion, np.radians(-15.0), np.radians(95.0)) + sideways)
                q[:, joints_k] = np.where(on[..., None], rotation.compose(rig.q0[joints_k], rotation.from_rotvec(turn)), q[:, joints_k])
        return q, t, tracked

    def _plant_feet(self, q, t, pts, hip_delta, contacts, ankle_anchor):
        """Leg IK that holds a planted foot, tips it over the toes as the source's heel rises, and keeps the others over the floor."""
        rig, ids, level = self.rig, self.rig.humanoid, np.array([1.0, 0.0, 1.0])
        world = rig.fk(q, t, self.limb_nodes)
        knee_forward = units((hip_delta @ self.rig_forward) * level)

        def solve(chain, target, world):
            hip, knee = world[:, chain[0], :3, 3], world[:, chain[1], :3, 3]
            d = units(target - hip)
            bend = (knee - hip) - np.sum((knee - hip) * d, -1, keepdims=True) * d
            bend = bend - np.minimum(np.sum(bend * knee_forward, -1, keepdims=True), 0.0) * knee_forward
            return rig.solve_limb_frames(q, t, chain, target, endR=rig.rotations(world[:, chain[2]]), hints=units(bend + 0.35 * knee_forward))

        legs, overshoot = [], np.zeros(len(q))
        for side, weight in zip('LR', contacts.T):
            chain = [ids[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')]
            toes = ids.get(bone(side, 'Toes'))
            ankle = world[:, chain[2], :3, 3]
            toe = ankle if toes is None else world[:, toes, :3, 3]
            planted = weight > 0.02
            # A firm contact holds tighter than one that ramps in or out.
            stance, anchor = np.full_like(ankle, self.rest_ankle_y), ankle_anchor[side]
            for f, hold in enumerate(np.where(weight > 0.8, 0.90, 0.70)):
                here = ankle[f, [0, 2]]
                anchor = None if not planted[f] else here if anchor is None else hold * anchor + (1.0 - hold) * here
                if planted[f]:
                    stance[f, [0, 2]] = anchor
            ankle_anchor[side] = anchor
            if toes is not None:
                source = pts[bone(side, 'Toes')] - pts[bone(side, 'Foot')]
                pitch = np.arctan2(-source[:, 1], np.maximum(np.linalg.norm(source[:, [0, 2]], axis=-1), 1e-4))
                tip = np.clip((pitch - (self.rest_heel_pitch + 0.06)) / 0.16, 0.0, 1.0)[:, None]
                length = float(np.linalg.norm(rig.rest[toes, :3, 3] - rig.rest[chain[2], :3, 3]))
                tipped = toe - units((toe - ankle) * level) * (length * np.cos(pitch))[:, None]
                tipped[:, 1] = self.rest_toe_y + length * np.sin(pitch)
                stance = (1.0 - tip) * stance + tip * tipped
            # A foot in the air also keeps its toe over the floor.
            free = ankle.copy()
            free[:, 1] = np.maximum(ankle[:, 1] + np.where(planted, 0.0, np.maximum(self.rest_toe_y - toe[:, 1], 0.0)), self.rest_ankle_y)
            target = free + np.where(planted, weight, 0.0)[:, None] * (stance - free)
            overshoot = np.maximum(overshoot, solve(chain, target, world))
            legs.append((chain, toes, target, planted))
        t[:, rig.hips, 1] = np.where(overshoot > 0.002, np.maximum(0.30, t[:, rig.hips, 1] - overshoot - 0.002), t[:, rig.hips, 1])
        world = rig.fk(q, t, self.limb_nodes)
        for chain, toes, target, planted in legs:
            solve(chain, target, world)
            if toes is not None:
                w = rig.fk(q, t, [chain[2], toes])
                forward = w[:, toes, :3, 3] - w[:, chain[2], :3, 3]
                rig.set_world_rotation(q, w, toes, swings(forward, forward * level) @ rig.rotations(w[:, toes]),
                                       on=planted & (np.linalg.norm(forward * level, axis=-1) > 1e-4))

    def _clear_hands(self, q, t):
        """Arm IK that moves the hands out of the torso capsule, then apart."""
        rig, ids = self.rig, self.rig.humanoid
        arms = [[ids[bone(side, x)] for x in ('UpperArm', 'LowerArm', 'Hand')] for side in 'LR']
        world = rig.fk(q, t, self.limb_nodes)
        at = world[:, :, :3, 3]
        clearance = 0.115 + 0.047
        moved = False
        for shoulder, elbow, hand in arms:
            out = at[:, hand] - style_retarget.segment_closest(at[:, hand], at[:, rig.hips], at[:, self.neck])
            distance = np.linalg.norm(out, axis=-1)
            on = np.flatnonzero(distance < clearance)
            if not len(on):
                continue
            moved = True
            rig.solve_limb_frames(q, t, (shoulder, elbow, hand), at[on, hand] + units(out[on]) * (clearance - distance[on])[:, None],
                                  endR=rig.rotations(world[on, hand]), hints=at[on, elbow] - at[on, shoulder], frames=on)
        if moved:
            world = rig.fk(q, t, self.limb_nodes)
            at = world[:, :, :3, 3]
        between = at[:, arms[0][2]] - at[:, arms[1][2]]
        distance = np.linalg.norm(between, axis=-1)
        on = np.flatnonzero(distance < 0.068)
        if not len(on):
            return
        for sign, arm in zip((1, -1), arms):
            rig.solve_limb_frames(q, t, arm, at[on, arm[2]] + sign * units(between[on]) * (0.068 - distance[on])[:, None] * 0.5,
                                  endR=rig.rotations(world[on, arm[2]]), frames=on)

    def retarget_npz(self, npz_bytes, motion_id, *, include_hands):
        """(clip document, keys bytes) of an endfield-mocap-sequence/v1 NPZ."""
        _check_npz_bytes(npz_bytes)
        with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data:
            need({'fps', 'joints3d', 'foot_contacts'} <= set(data), 'invalid_mocap_npz')
            need(int(data['fps']) == FPS, 'unsupported_motion_fps')
            joints = np.asarray(data['joints3d'], dtype=float)
            _check_joints(joints, 3)
            F = len(joints)
            need(F >= 2, 'invalid_mocap_shape')
            need(F <= 180 * FPS + 1, 'motion_range_limit_180_seconds')
            touching = data['foot_contacts'] > 0.5
            need(touching.shape == (F, 4), 'invalid_mocap_npz')

        rig = self.rig
        body = _body_points(joints)
        root0 = body['hips'][0, [0, 2]]
        scale = self.rig_leg / max(float(np.median(_source_leg(body))), 0.2)
        body.update({key: _smooth(body[key]) for key in LOWER})
        heights = _smooth(self._hip_height(body, scale), passes=2)

        # The left heel and toe, then the right.
        contacts = np.column_stack([_clean_contacts(touching[:, k] | touching[:, k + 1]) for k in (0, 2)])
        # The averaged contacts ramp a foot in and out of its hold.
        weights = np.column_stack([np.clip(_average(x, 5), 0.0, 1.0) for x in contacts.T])

        Q, T, _ = self._solve_frames(body, joints, weights, {'L': None, 'R': None}, scale, heights, root0, include_hands)

        for j in self.lower_nodes:
            Q[1:, j] *= np.cumprod(np.where(np.sum(Q[:-1, j] * Q[1:, j], -1) < 0.0, -1.0, 1.0))[:, None]
            Q[:, j] = units(_smooth(Q[:, j]))
        T[:, rig.hips] = _smooth(T[:, rig.hips])

        # Keep her near the stage anchor: the hips lose their travel and each foot holds where it touched down.
        hips = rig.hips
        if np.hypot(*(T[-1, hips, [0, 2]] - T[0, hips, [0, 2]])) > 0.25:
            T[:, hips, [0, 2]] -= _travel(T[:, hips, [0, 2]])
            # A rig without toes gives its foot for them: the ankle still locks, without the knee's forward nudge.
            legs = {side: (*(rig.humanoid[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')),
                           rig.humanoid.get(bone(side, 'Toes'), rig.humanoid[bone(side, 'Foot')])) for side in 'LR'}
            intervals = {side: contact_intervals(x) for side, x in zip('LR', contacts.T)}
            lock_ankles(rig, Q, T, rig.fk(Q, T, sum(legs.values(), ())), legs, intervals)
        q, t = rig.unity_pose(Q, T)
        fingers = q[:, self.finger_nodes]
        q, t = secondary_fit.apply(self.secondary, self.rig_doc, q, t)
        q[:, self.finger_nodes] = fingers
        meta, keys = encode_clip(self.rig_doc, motion_id, q, t, FPS, dict(kind=CLIP_KIND, rig_package=self.rig_package))
        return dict(meta, keys=dict(file=motion_id + '.keys')), keys

    def _controls(self, semantic):
        """{original face control: weight in 0..1} of one frame's facial semantics."""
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
        return {name: float(np.clip(weight, 0.0, 1.0)) for name, weight in out.items() if np.isfinite(weight)}

    def step_live(self, frame_doc, state, *, include_hands=True, include_face=True):
        """The Unity-space live pose of one streamed frame, from it and the frames state has seen."""
        rig = self.rig
        joints = np.asarray(frame_doc.get('joints3d'), dtype=float)
        _check_joints(joints, 2)
        p = _body_points(joints[None])
        if state.root0 is None:
            state.root0 = p['hips'][0, [0, 2]]

        state.legs.append(max(float(_source_leg(p)[0]), 0.2))
        scale = self.rig_leg / float(np.median(state.legs))
        if state.scale is not None:
            share = 0.25 if state.frames < 15 else 0.02
            scale = share * scale + (1.0 - share) * state.scale
        state.scale = scale

        touching = frame_doc.get('foot_contacts') or [0.0] * 4
        for k, side in enumerate((touching[:2], touching[2:])):
            state.contacts[k] = float(np.clip(max(side) > 0.5, state.contacts[k] - 0.22, state.contacts[k] + 0.22))

        q, t, hands = self._solve_frames(p, joints[None], np.array([state.contacts]), state.ankle_anchor, scale, self._hip_height(p, scale),
                                         state.root0, include_hands)
        q, t, state.has_hands = q[0], t[0], bool(hands[0])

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
        pose = {
            'active': True,
            'hips_node': int(rig.hips),
            'hips_pos': [round(float(x), 4) for x in t[rig.hips]],
            'bones': [[int(j), *(round(float(x), 4) for x in q[j])] for j in self.live_nodes],
        }
        # Without a face in the picture she keeps her own.
        if include_face and frame_doc['detected_face']:
            pose['face'] = [[name, round(weight, 3)] for name, weight in self._controls(frame_doc['face_semantic']).items() if weight > 0.01]
        return pose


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
