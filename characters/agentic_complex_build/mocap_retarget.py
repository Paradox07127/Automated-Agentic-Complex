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
from .import_generated import contact_intervals, hinge_limbs, limb_hinges, lock_ankles
from .import_vmd import encode_clip, package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, spread_twists, swings, twists, unit, units

CLIP_KIND = 'mocap-retargeted-v3'
FPS = 30
SPINE = ('spine', 'chest', 'upperChest')
LOWER = ('hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes')
HOLD_STEP = 0.25  # of a live foot's hold, per frame
ROOM = 0.45  # metres from her place that steps carry her before they turn into steps on the spot
CLAVICLE = 0.7  # share of the source's shoulder turn that her collar bone takes; the skin of the rest is her upper arm's
TOUCH = (0.16, 0.34)  # metres from a wrist to the middle of the head: within the first the hand keeps its place on her head
# The body model at rest, RH Y-up metres, x to its left: what the turns of the trunk, head and feet are measured from.
REST = {0: (0, 1.588, .155), 3: (.075, 1.597, .027), 4: (-.075, 1.597, .027), 5: (.176, 1.419, -.032), 6: (-.176, 1.419, -.032),
        9: (.082, .906, .005), 10: (-.082, .906, .005), 15: (.178, .018, .123), 16: (.241, .012, .079), 17: (.185, .027, -.094),
        18: (-.179, .018, .124), 19: (-.242, .012, .079), 20: (-.185, .027, -.093), 69: (0, 1.466, .014)}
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
    need(joints.ndim == ndim and joints.shape[-1] == 3 and joints.shape[-2] == 70, 'invalid_mocap_shape')
    need(np.isfinite(joints).all(), 'nonfinite_motion')


def _wrist_basis(index, little):
    """rig_math.basis of each frame's directions (F, 3) to the index and the little finger, and whether they span a plane."""
    x, up = units(index), units(little)
    across = np.linalg.norm(up - x * np.sum(up * x, -1, keepdims=True), axis=-1)
    return basis(x, up), (np.linalg.norm(index, axis=-1) >= 1e-6) & (np.linalg.norm(little, axis=-1) >= 1e-6) & (across >= 1e-4)


def _frames(j):
    """The frames (F, 3, 3) of the hips, chest, head and each foot of the joints j (F, J, 3), columns right, up and back."""
    facing = lambda right, forward: basis(right, np.cross(right, forward))
    up = j[:, 69] - 0.5 * (j[:, 9] + j[:, 10])
    return dict(hips=basis(j[:, 10] - j[:, 9], up), chest=basis(j[:, 6] - j[:, 5], up),
                head=facing(j[:, 4] - j[:, 3], j[:, 0] - 0.5 * (j[:, 3] + j[:, 4])),
                L=facing(j[:, 15] - j[:, 16], 0.5 * (j[:, 15] + j[:, 16]) - j[:, 17]),
                R=facing(j[:, 19] - j[:, 18], 0.5 * (j[:, 18] + j[:, 19]) - j[:, 20]))


_AT_REST = np.zeros((1, 70, 3))
for _k, _v in REST.items():
    _AT_REST[0, _k] = _v
REST_FRAMES = {k: v[0] for k, v in _frames(_AT_REST).items()}
REST_COLLAR = {'L': units(_AT_REST[0, 5] - _AT_REST[0, 69]), 'R': units(_AT_REST[0, 6] - _AT_REST[0, 69])}


def _body_points(j):
    """The semantic 3D points, (F, 3) by name, of the joints j (F, J, 3), which are RH Y-up."""
    j = np.moveaxis(j, 1, 0)
    return {
        'hips': 0.5 * (j[9] + j[10]), 'neck': j[69], 'head': 0.5 * (j[3] + j[4]),
        'leftUpperArm': j[5], 'leftLowerArm': j[7], 'leftHand': j[62],
        'rightUpperArm': j[6], 'rightLowerArm': j[8], 'rightHand': j[41],
        'leftUpperLeg': j[9], 'leftLowerLeg': j[11], 'leftFoot': j[13],
        'rightUpperLeg': j[10], 'rightLowerLeg': j[12], 'rightFoot': j[14],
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
        self.helpers = secondary_fit.Live(self.secondary, self.rig_doc)
        self.twist, self.hinges = twists(rig), limb_hinges(rig)
        self.shared = [j for _, _, nodes, _ in self.twist for j, _ in nodes]
        self.moved = sorted(set(self.helpers.nodes) - set(self.shared))
        ids, rest = rig.humanoid, rig.rest[:, :3, 3]
        reference = style_retarget.rig_reference(package)
        # Her trunk stands as in her idle.
        idle = {rig.ids[n]: np.array(m, float) for n, m in reference['rotations'].items() if n in rig.ids} if reference else {}
        self.idle_R = {name: idle.get(ids[name], rig.restR[ids[name]]) for name in ('hips', *SPINE) if name in ids}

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

        self.legs = {side: tuple(ids[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')) for side in 'LR'}
        self.toes = {side: ids.get(bone(side, 'Toes')) for side in 'LR'}
        # What of each sole meets the floor, from the ankle at rest: under the toe joint and under the heel.
        self.sole = {}
        for side, (_, _, foot) in self.legs.items():
            ankle, toe = rest[foot], rest[foot] + [0, 0, 0.10] if self.toes[side] is None else rest[self.toes[side]]
            ahead = units((toe - ankle) * [1, 0, 1])
            self.sole[side] = np.array([[toe[0] - ankle[0], -ankle[1], toe[2] - ankle[2]], [0, -ankle[1], 0] - 0.03 * ahead])
        self.rest_ankle_y = 0.5 * sum(float(rest[leg[2], 1]) for leg in self.legs.values())
        self.rig_forward = unit(sum(sole[0] - sole[1] for sole in self.sole.values()) * [1, 0, 1])

        self.rig_leg = _leg_length({name: rest[i] for name, i in ids.items()}, 'L')
        self.neck = ids.get('neck', ids['head'])
        # Per side the rest basis of the index's and the little finger's directions, None where the rig lacks either.
        self.wrist_rest = {}
        for side in 'LR':
            hand, index, little = (ids.get(bone(side, x)) for x in ('Hand', 'IndexProximal', 'LittleProximal'))
            seen, flat = (None, [False]) if index is None or little is None else \
                _wrist_basis((rest[index] - rest[hand])[None], (rest[little] - rest[hand])[None])
            self.wrist_rest[side] = seen[0] if flat[0] else None
        limbs = [bone(side, x) for side in 'LR' for x in ('UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot')]
        self.limb_nodes = [rig.hips, self.neck, ids['head']] + [ids[k] for k in limbs]
        self.lower_nodes = [ids[k] for k in LOWER if k in ids]
        self.live_nodes = sorted({*ids.values(), *self.finger_nodes, *self.helpers.nodes})

    def _feet(self, frames):
        """{side: (the turn of the foot from rest (F, 3, 3), how high the ankle stands over the floor with it (F,))}."""
        out = {}
        for side, sole in self.sole.items():
            turn = frames[side] @ REST_FRAMES[side].T
            out[side] = turn, -np.min(np.einsum('fij,kj->fki', turn, sole)[..., 1], axis=1)
        return out

    def _path(self, p, feet, contacts, scale, state):
        """(where her hips are (F, 3), where each foot's ankle holds, x and z (F, 2, 2)). The feet that carry her stay where they came down and the hips move over them, so
        neither the camera nor the person's place in the picture moves her; what touches lowest stands on the floor."""
        out, held = np.empty_like(p['hips']), np.zeros((len(p['hips']), 2, 2))
        lowest = [(p['hips'] - p[bone(side, 'Foot')])[:, 1] * scale + feet[side][1] for side in 'LR']
        # Hands and knees that somebody rests on, by how far their bones lie from the floor.
        lowest += [(p['hips'] - p[bone(side, part)])[:, 1] * scale + over for side in 'LR' for part, over in (('Hand', 0.02), ('LowerLeg', 0.05))]
        out[:, 1] = np.maximum(np.max(lowest, axis=0), 0.12)
        level = [((p['hips'] - p[bone(side, 'Foot')]) * scale)[:, [0, 2]] for side in 'LR']
        for f in range(len(out)):
            stands = [k for k in (0, 1) if contacts[f, k]]
            old = [state.anchor[k] + level[k][f] for k in stands if state.anchor[k] is not None]
            here = np.mean(old, axis=0) if old else state.at
            # Steps that lead out of her room move the floor under her back.
            away = np.linalg.norm(here)
            step = np.linalg.norm(here - state.at)
            back = np.zeros(2) if away < 1e-6 or len(stands) == 2 else here / away * min(step * min(away / ROOM, 1.5), away)
            state.at = here - back
            for k in (0, 1):
                if k not in stands:
                    state.anchor[k] = None
                elif state.anchor[k] is None:
                    state.anchor[k] = state.at - level[k][f]
                else:
                    state.anchor[k] = state.anchor[k] - back
                held[f, k] = state.anchor[k] if k in stands else state.at - level[k][f]
            out[f, [0, 2]] = state.at
        return out, held

    def _solve_frames(self, joints, contacts, weights, scale, state, include_hands):
        """(local rotations (F, N, 4), local positions (F, N, 3), whether any finger followed the source (F,)) of the consecutive
        frames joints (F, 70, 3). contacts (F, 2): whether each foot carries the body; weights (F, 2): how firmly it holds its place."""
        rig, ids, F = self.rig, self.rig.humanoid, len(joints)
        q, t = np.repeat(rig.q0[None], F, 0), np.repeat(rig.t0[None], F, 0)
        pts, frames = _body_points(joints), _frames(joints)
        turn = {name: frames[name] @ REST_FRAMES[name].T for name in ('hips', 'chest', 'head')}
        feet = self._feet(frames)

        def put(name, r):
            if name in ids:
                rig.set_world_rotation(q, rig.fk(q, t, [ids[name]]), ids[name], r)

        def aim(node, child, wanted):
            """Swings node so that child lies in the direction wanted from it."""
            w = rig.fk(q, t, [node, child])
            rig.set_world_rotation(q, w, node, swings(w[:, child, :3, 3] - w[:, node, :3, 3], wanted) @ rig.rotations(w[:, node]))

        rig.set_world_rotation(q, rig.rest[None], rig.hips, turn['hips'] @ self.idle_R['hips'])
        t[:, rig.hips], held = self._path(pts, feet, contacts, scale, state)
        between = lambda a, b, share: rotation.as_matrix(rotation.slerp_quat(rotation.from_matrix(a), rotation.from_matrix(b), share))
        for k, name in enumerate(SPINE, 1):
            if name in ids:
                put(name, between(turn['hips'], turn['chest'], k / len(SPINE)) @ self.idle_R[name])
        if 'neck' in ids:
            put('neck', between(turn['chest'], turn['head'], 0.5) @ rig.restR[ids['neck']])
        put('head', turn['head'] @ rig.restR[ids['head']])
        for side in 'LR':
            name = bone(side, 'Shoulder')
            if name in ids:
                collar = np.einsum('fji,fj->fi', turn['chest'], units(pts[bone(side, 'UpperArm')] - pts['neck']))
                lift = rotation.as_rotvec(rotation.from_matrix(swings(np.broadcast_to(REST_COLLAR[side], collar.shape), collar)))
                put(name, turn['chest'] @ rotation.as_matrix(rotation.from_rotvec(CLAVICLE * lift)) @ rig.restR[ids[name]])
        for limb in (('UpperArm', 'LowerArm', 'Hand'), ('UpperLeg', 'LowerLeg', 'Foot')):
            for side in 'LR':
                for name, child in zip(limb, limb[1:]):
                    name, child = bone(side, name), bone(side, child)
                    aim(ids[name], ids[child], pts[child] - pts[name])

        for side in 'LR':
            put(bone(side, 'Foot'), feet[side][0] @ rig.restR[self.legs[side][2]])
            if self.wrist_rest[side] is None:
                continue
            node = ids[bone(side, 'Hand')]
            seen, flat = _wrist_basis(*(pts[bone(side, x)] - pts[bone(side, 'Hand')] for x in ('IndexMcp', 'LittleMcp')))
            if flat.any():
                rig.set_world_rotation(q, rig.fk(q, t, [node]), node, seen @ self.wrist_rest[side].T @ rig.restR[node], on=flat)

        self._plant_feet(q, t, feet, weights, held)
        self._place_hands(q, t, pts, turn['head'], scale)
        self._clear_hands(q, t)
        # The same last steps as a generated motion's: elbows and knees turn about their hinges alone, the forearm shares the wrist's roll.
        hinge_limbs(rig, q, t, self.hinges)
        spread_twists(rig, self.twist, q)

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

    def _plant_feet(self, q, t, feet, weights, held):
        """Leg IK that holds each carrying foot where it came down, standing on its sole, heel or toes as its turn has it, and keeps the others over the floor."""
        rig = self.rig
        world = rig.fk(q, t, self.limb_nodes)
        knee_forward = rig.rotations(world[:, rig.hips]) @ self.idle_R['hips'].T @ self.rig_forward
        goals, overshoot = {}, np.zeros(len(q))
        for k, side in enumerate('LR'):
            hip, _, foot = self.legs[side]
            goal = world[:, foot, :3, 3].copy()
            over = feet[side][1]
            goal[:, 1] = np.where(weights[:, k] > 0, (1 - weights[:, k]) * np.maximum(goal[:, 1], over) + weights[:, k] * over, np.maximum(goal[:, 1], over))
            goal[:, [0, 2]] += weights[:, k, None] * (held[:, k] - goal[:, [0, 2]])
            goals[side] = goal
            # How far the hips have to come down for the leg to reach.
            flat = np.linalg.norm((goal - world[:, hip, :3, 3])[:, [0, 2]], axis=-1)
            reach = np.sqrt(np.maximum((0.999 * self.rig_leg) ** 2 - flat ** 2, 0.0))
            overshoot = np.maximum(overshoot, np.where(weights[:, k] > 0, world[:, hip, 1, 3] - goal[:, 1] - reach, 0.0))
        t[:, rig.hips, 1] -= overshoot
        world[:, :, 1, 3] -= overshoot[:, None]
        for side, goal in goals.items():
            hip, knee, foot = self.legs[side]
            line = units(world[:, foot, :3, 3] - world[:, hip, :3, 3])
            bend = world[:, knee, :3, 3] - world[:, hip, :3, 3]
            bend = bend - np.sum(bend * line, -1, keepdims=True) * line
            # A straight knee has no side of its own.
            rig.solve_limb_frames(q, t, (hip, knee, foot), goal, endR=rig.rotations(world[:, foot]), hints=bend + 0.02 * knee_forward)

    def _place_hands(self, q, t, pts, head_turn, scale):
        """A hand at the head keeps its place on it: her arms and head have other proportions than the person's."""
        rig, ids = self.rig, self.rig.humanoid
        world = rig.fk(q, t, self.limb_nodes)
        ears = self._ears(world, head_turn)
        for side in 'LR':
            shoulder, elbow, hand = (ids[bone(side, x)] for x in ('UpperArm', 'LowerArm', 'Hand'))
            off = pts[bone(side, 'Hand')] - pts['head']
            share = np.clip((TOUCH[1] - np.linalg.norm(off, axis=-1)) / (TOUCH[1] - TOUCH[0]), 0.0, 1.0)
            on = np.flatnonzero(share > 0)
            if len(on):
                now = world[on, hand, :3, 3]
                rig.solve_limb_frames(q, t, (shoulder, elbow, hand), now + share[on, None] * (ears[on] + off[on] * scale - now),
                                      endR=rig.rotations(world[on, hand]), hints=world[on, elbow, :3, 3] - world[on, shoulder, :3, 3], frames=on)

    def _ears(self, world, head_turn):
        """The middle between her ears (F, 3), as far over her neck as the person's: her head is no larger to the hands than theirs."""
        over = _AT_REST[0, [3, 4]].mean(0) - _AT_REST[0, 69]
        rest = self.rig.rest[:, :3, 3]
        lift = rest[self.rig.humanoid['head']] - rest[self.neck]
        return world[:, self.rig.humanoid['head'], :3, 3] + head_turn @ (over - lift * min(1.0, over[1] / max(lift[1], 1e-6)))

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
        scale = self.rig_leg / max(float(np.median(_source_leg(_body_points(joints)))), 0.2)
        lower = [*range(9, 21)]
        joints[:, lower] = _smooth(joints[:, lower])

        # The left heel and toe, then the right.
        contacts = np.column_stack([_clean_contacts(touching[:, k] | touching[:, k + 1]) for k in (0, 2)])
        # The averaged contacts ramp a foot in and out of its hold.
        weights = np.column_stack([np.clip(_average(x, 5), 0.0, 1.0) for x in contacts.T])
        Q, T, _ = self._solve_frames(joints, contacts, weights, scale, LiveRetargetState(), include_hands)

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
        solved = [*self.finger_nodes, *self.shared]
        kept = q[:, solved]
        q, t = secondary_fit.apply(self.secondary, self.rig_doc, q, t)
        q[:, solved] = kept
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
        state.legs.append(max(float(_source_leg(_body_points(joints[None]))[0]), 0.2))
        scale = self.rig_leg / float(np.median(state.legs))
        if state.scale is not None:
            scale = state.scale + (0.25 if state.frames < 15 else 0.02) * (scale - state.scale)
        state.scale = scale
        state.frames += 1

        touching = frame_doc.get('foot_contacts') or [0.0] * 4
        down = np.array([[max(touching[:2]) > 0.5, max(touching[2:]) > 0.5]])
        state.hold = down[0].astype(float) if state.hold is None else np.clip(down[0], state.hold - HOLD_STEP, state.hold + HOLD_STEP)
        q, t, hands = self._solve_frames(joints[None], down, state.hold[None], scale, state, include_hands)
        q, t, state.has_hands = q[0], t[0], bool(hands[0])

        q, t = rig.unity_pose(q, t)
        kept = q[self.shared]
        self.helpers(q, t)
        q[self.shared] = kept
        pose = {
            'active': True,
            'hips_node': int(rig.hips),
            'hips_pos': [round(float(x), 4) for x in t[rig.hips]],
            'bones': [[int(j), *(round(float(x), 4) for x in q[j])] for j in self.live_nodes],
            'offsets': [[int(j), *(round(float(x), 4) for x in t[j])] for j in self.moved],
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
        self.legs = deque(maxlen=15)
        self.scale = None
        self.hold = None  # how firmly each foot holds its place, 0 to 1
        self.at = np.zeros(2)  # the hips' x and z
        self.anchor = [None, None]  # where each carrying foot's ankle came down, x and z
