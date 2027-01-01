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
from .import_generated import contact_intervals, hinge_angle, hinge_turn, limb_hinges, lock_ankles
from .import_vmd import encode_clip, package_rig
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import basis, bone, limb_turns, spread_twists, swings, twists, units

CLIP_KIND = 'mocap-retargeted-v3'
FPS = 30
SPINE = ('spine', 'chest', 'upperChest')
LIMBS = [[bone(side, x) for x in limb] for limb in (('UpperArm', 'LowerArm', 'Hand'), ('UpperLeg', 'LowerLeg', 'Foot')) for side in 'LR']
LIMB_JOINTS = np.array([[5, 7, 62], [6, 8, 41], [9, 11, 13], [10, 12, 14]])  # of the source, for LIMBS
ARMS, LEGS = [0, 1], [2, 3]  # of LIMBS
HOLD_SECONDS = 0.13  # in which a live foot goes from free to held, and a hand from its place on her head to free
SIZE_SECONDS = 0.5  # of a live person's leg lengths, whose median is their size
SIZE_FIRST, SIZE_LATER = 0.12, 1.65  # seconds in which she covers all but 1/e of the way to it: for the first SIZE_SECONDS, then
ROOM = 0.45  # metres from her place that steps carry her before they turn into steps on the spot
CLAVICLE = 0.7  # share of the source's shoulder turn that her collar bone takes; the skin of the rest is her upper arm's
# Metres from a joint to the floor that the body lies on there.
THICK = dict(hips=0.09, spine=0.09, chest=0.09, upperChest=0.09, neck=0.05, head=0.10, leftLowerLeg=0.05, rightLowerLeg=0.05, leftLowerArm=0.04, rightLowerArm=0.04)
HAND = 0.015  # metres from a finger's joints to the floor
LOWEST = 0.30  # metres: no foot out of reach brings her hips lower
PRESS = 0.025  # metres: farthest a foot that carries her is brought down to the floor; one that is higher swings, and its contact is wrong
SLACK = 0.03  # metres that a foot holds its place away from where the person has theirs; past it, it goes along
GIVE = 0.02  # metres that the hips come down for a foot to keep her knee as bent as the person's; its hold gives way for the rest
STEADY, BRISK = 0.10, 0.5  # seconds over which hips that stand are steadied, and m/s at which over half as long; else they run on past a sudden stop
SWING = 4.0  # m/s: fastest a foot that lifts leaves its place; a leg taken for the other jumps faster
RUNS = 0.40  # m/s, slower than a walk: where the floor of a clip runs faster under a foot, the foot goes with it
# Metres from the person's wrist to the middle of the head, to the line from hips to neck, to the other wrist and to a knee:
# within the first of a pair the hand keeps its place there on her, past the second it only points the same way.
TOUCH, AT_TRUNK, TOGETHER, AT_KNEE = (0.16, 0.34), (0.18, 0.30), (0.16, 0.40), (0.14, 0.28)
# The body model at rest, RH Y-up metres, x to its left: what the turns of the trunk, head and feet are measured from.
REST = {0: (0, 1.588, .155), 3: (.075, 1.597, .027), 4: (-.075, 1.597, .027), 5: (.176, 1.419, -.032), 6: (-.176, 1.419, -.032),
        9: (.082, .906, .005), 10: (-.082, .906, .005), 15: (.178, .018, .123), 16: (.241, .012, .079), 17: (.185, .027, -.094),
        18: (-.179, .018, .124), 19: (-.242, .012, .079), 20: (-.185, .027, -.093), 69: (0, 1.466, .014)}
TRAVEL_WINDOW = 31  # frames of the moving average that tells the hips' travel from their sway
JOIN_FRAMES = 9  # in which she goes over to somebody else in a clip, from how she was
MAX_NPZ_MEMBERS = 64
MAX_NPZ_UNCOMPRESSED_BYTES = 128 * 1024**2
# Each digit's four joints from the hand out, the thumb first; MHR-70 lists a digit from its tip in.
BODY_DIGITS = {side: [list(range(first + 4 * k, first + 4 * k + 4))[::-1] for k in range(5)] for side, first in (('L', 42), ('R', 21))}

FINGER_POINTS = np.array([BODY_DIGITS['L'], BODY_DIGITS['R']])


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
    """rig_math.basis of the directions (..., 3) to the index and the little finger, and whether they span a plane."""
    x, up = units(index), units(little)
    across = np.linalg.norm(up - x * np.vecdot(up, x)[..., None], axis=-1)
    return basis(x, up), (np.linalg.norm(index, axis=-1) >= 1e-6) & (np.linalg.norm(little, axis=-1) >= 1e-6) & (across >= 1e-4)


def _frames(j):
    """The frames (F, 5, 3, 3) of the hips, chest, head, left and right foot of the joints j (F, J, 3), columns right, up and back."""
    trunk = j[:, 69] - 0.5 * (j[:, 9] + j[:, 10])
    right = np.stack([j[:, 10] - j[:, 9], j[:, 6] - j[:, 5], j[:, 4] - j[:, 3], j[:, 15] - j[:, 16], j[:, 19] - j[:, 18]], 1)
    forward = np.stack([j[:, 0] - 0.5 * (j[:, 3] + j[:, 4]), 0.5 * (j[:, 15] + j[:, 16]) - j[:, 17], 0.5 * (j[:, 18] + j[:, 19]) - j[:, 20]], 1)
    return basis(right, np.concatenate([np.stack([trunk, trunk], 1), rotation.cross(right[:, 2:], forward)], 1))


_AT_REST = np.zeros((1, 70, 3))
for _k, _v in REST.items():
    _AT_REST[0, _k] = _v
REST_FRAMES = _frames(_AT_REST)[0]
REST_COLLAR = units(_AT_REST[0, [5, 6]] - _AT_REST[0, 69])


def _body_points(j):
    """The semantic 3D points, (F, 3) by name, of the joints j (F, J, 3), which are RH Y-up."""
    j = np.moveaxis(j, 1, 0)
    return {
        'hips': 0.5 * (j[9] + j[10]), 'neck': j[69], 'head': 0.5 * (j[3] + j[4]),
        'leftUpperArm': j[5], 'leftLowerArm': j[7], 'leftHand': j[62],
        'rightUpperArm': j[6], 'rightLowerArm': j[8], 'rightHand': j[41],
        'leftUpperLeg': j[9], 'leftLowerLeg': j[11], 'leftFoot': j[13],
        'rightUpperLeg': j[10], 'rightLowerLeg': j[12], 'rightFoot': j[14],
    }


def _leg_length(p, side):
    """Thigh plus shin of the points p (..., 3) by humanoid name."""
    hip, knee, foot = (p[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot'))
    return np.linalg.norm(knee - hip, axis=-1) + np.linalg.norm(foot - knee, axis=-1)


def _source_leg(p):
    return 0.5 * (_leg_length(p, 'L') + _leg_length(p, 'R'))


def _smooth(arr):
    """Zero-phase edge-padded 5-tap Gaussian filter along axis 0."""
    p = np.pad(arr, ((2, 2),) + ((0, 0),) * (arr.ndim - 1), mode='edge')
    return sum(w * p[k:k + len(arr)] for k, w in enumerate((0.10, 0.22, 0.36, 0.22, 0.10)))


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


class _Body:
    """The joints that carry a pose, by world rotation W (F, J, 3, 3) and place X (F, J, 3): what lies between two of them stays as at rest."""

    def __init__(self, rig):
        self.names = [name for name in ('hips', *SPINE, 'neck', 'head', 'leftShoulder', 'rightShoulder', *(name for limb in LIMBS for name in limb))
                      if name in rig.humanoid]
        self.at = {name: k for k, name in enumerate(self.names)}
        self.nodes = [rig.humanoid[name] for name in self.names]
        self.limbs = np.array([[self.at[name] for name in limb] for limb in LIMBS])  # the upper, middle and end joint of each
        rest, order = rig.rest[:, :3, 3], {node: k for k, node in enumerate(self.nodes)}
        self.over = [next((order[i] for i in rig.chain(node)[-2::-1] if i in order), 0) for node in self.nodes]
        over = rig.restR[[self.nodes[k] for k in self.over]].swapaxes(-1, -2)
        # From the joint over it, at rest: the way to it, its own turn and that of the node it hangs from.
        self.way = np.matvec(over, rest[self.nodes] - rest[[self.nodes[k] for k in self.over]])
        self.turn = over @ rig.restR[self.nodes]
        self.frame = over @ rig.restR[[rig.parent[node] for node in self.nodes]]
        self.root = rig.rest[rig.parent[rig.hips]] if rig.parent[rig.hips] >= 0 else np.eye(4)
        self.root_turn = rig.rotations(self.root)
        depth = [0] * len(self.nodes)
        for k in range(1, len(depth)):
            depth[k] = depth[self.over[k]] + 1
        self.levels = [([k for k, d in enumerate(depth) if d == n], [self.over[k] for k, d in enumerate(depth) if d == n]) for n in range(1, max(depth) + 1)]

    def unturned(self, W, joints):
        """The rotations of joints that keep their rest under the joint over them."""
        return W[:, [self.over[k] for k in joints]] @ self.turn[joints]

    def places(self, W, hips):
        X = np.empty(W.shape[:-1])
        X[:, 0] = np.matvec(self.root[:3, :3], hips) + self.root[:3, 3]
        for joints, over in self.levels:
            X[:, joints] = X[:, over] + np.matvec(W[:, over], self.way[joints])
        return X

    def reach(self, W, X, frames, limbs, goals, hints=None):
        """Bends limbs (indices of LIMBS, one for each of frames) in place so that their ends, which keep their turn, come to goals."""
        a, b, c = self.limbs[limbs].T
        p, e = X[frames, a], X[frames, b]
        upper, lower, X[frames, b], X[frames, c], _ = limb_turns(p, e, X[frames, c], goals, e - p if hints is None else hints)
        W[frames, a], W[frames, b] = upper @ W[frames, a], lower @ W[frames, b]

    def local(self, W):
        """The joints' rotations (F, J, 4) in the frames of the nodes they hang from."""
        frame = W[:, self.over] @ self.frame
        frame[:, 0] = self.root_turn
        return rotation.from_matrix(frame.swapaxes(-1, -2) @ W)


class MocapRetarget:
    def __init__(self, package, cache_dir):
        """package: the character_library Package of the target character."""
        self.rig_doc, self.rig_package = package_rig(package)
        self.rig = rig = NativeRig(self.rig_doc, package_humanoid(package))
        self.secondary = secondary_fit.load(package, cache_dir)
        self.helpers = secondary_fit.Live(self.secondary, self.rig_doc)
        ids, rest = rig.humanoid, rig.rest[:, :3, 3]
        self.body = _Body(rig)
        self.twist = twists(rig)
        hinges = {nodes[0]: hinge for nodes, hinge in limb_hinges(rig)}
        self.hinges = [np.array(x) for x in zip(*((axis, bend, *cos) for axis, bend, cos in (hinges[ids[limb[0]]] for limb in LIMBS)))]
        self.shared = [j for _, _, nodes, _ in self.twist for j, _ in nodes]
        self.moved = sorted(set(self.helpers.nodes) - set(self.shared))
        reference = style_retarget.rig_reference(package)
        # Her trunk stands as in her idle.
        idle = {rig.ids[n]: np.array(m, float) for n, m in reference['rotations'].items() if n in rig.ids} if reference else {}
        self.idle_R = {name: idle.get(ids[name], rig.restR[ids[name]]) for name in ('hips', *SPINE) if name in ids}
        # Between the hips and the chest, then the chest and the head: (joint, from, to, share, its turn when they are at rest).
        spine = [name for name in SPINE if name in ids]
        trunk = [(name, 0, 1, (k + 1) / len(spine), self.idle_R[name]) for k, name in enumerate(spine)]
        trunk += [('neck', 1, 2, 0.5, rig.restR[ids['neck']])] if 'neck' in ids else []
        self.trunk = [[self.body.at[row[0]] for row in trunk], [row[1] for row in trunk], [row[2] for row in trunk],
                      np.array([[row[3]] for row in trunk]), np.array([row[4] for row in trunk]).reshape(-1, 3, 3)]
        self.collars = [k for k, side in enumerate('LR') if bone(side, 'Shoulder') in ids]

        pack = read_json(package.resolve(package.native_entry['presentation']))
        face = read_json(pack_rows.need(package.root, pack, 'animation', 'original-face-controls.json'))
        self.face_controls = {c['name'] for c in face['controls'] if c['bones'] or c.get('blend_shapes')}
        self.face_poses = {p['name']: p['weights'] for p in face['poses']}
        self.vowels = {g['label']: g['vowels'] for g in face['lipsync_groups']}['normal']

        # Finger segments run out from the palm. Each hinge and resting curl is in its joint's local frame.
        chains, slots = [], {ids[bone(side, 'Hand')]: k for k, side in enumerate('LR')}
        for k_side, side in enumerate('LR'):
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
                    along = units(rest[end] - rest[start])
                    hinge = np.cross(along, hand_R @ units(palm_forward)) if digit == 0 else np.cross(hand_R @ palm[:, 2], along)
                    chain.append((k_side, digit, joint, along, units(rig.restR[joint].T @ units(hinge))))
                chains.append(chain)
        # The hands, then every finger joint, have a slot for their world rotation. By segment from the hand out, of both hands:
        # (hand, digit, joint, slot, slot of the joint over it, and from that one at rest the way along the finger, the joint's
        # turn and that of the node it hangs from, hinge, curl).
        self.finger_joints = []
        for k in range(max(map(len, chains))):
            rows = []
            for chain in chains:
                if len(chain) > k:
                    side, digit, joint, along, hinge = chain[k]
                    over = next(i for i in rig.chain(joint)[-2::-1] if i in slots)
                    back = rig.restR[over].T
                    curl = rotation.compose(rig.q0[joint], rotation.from_rotvec(hinge * np.radians((6.0, 12.0, 8.0)[k])))
                    rows.append((side, digit, joint, len(slots) + len(rows), slots[over], back @ along, back @ rig.restR[joint],
                                 back @ rig.restR[rig.parent[joint]], hinge, curl))
            slots.update({row[2]: row[3] for row in rows})
            self.finger_joints.append([np.array(x) for x in zip(*rows)])
        self.finger_nodes = sorted(node for node, slot in slots.items() if slot > 1)

        self.legs = {side: tuple(ids[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')) for side in 'LR'}
        self.toes = {side: ids.get(bone(side, 'Toes')) for side in 'LR'}
        # What of each sole meets the floor, from the ankle at rest: under the toe joint and under the heel.
        soles = []
        for side, (_, _, foot) in self.legs.items():
            ankle, toe = rest[foot], rest[foot] + [0, 0, 0.10] if self.toes[side] is None else rest[self.toes[side]]
            ahead = units((toe - ankle) * [1, 0, 1])
            soles.append([[toe[0] - ankle[0], -ankle[1], toe[2] - ankle[2]], [0, -ankle[1], 0] - 0.03 * ahead])
        self.sole = np.array(soles)
        self.lying = [self.body.at[name] for name in THICK if name in self.body.at]
        self.thick = np.array([THICK[self.body.names[k]] for k in self.lying])
        # In each hand's local frame, from the wrist to the middle joints of its fingers held straight.
        self.palms = np.array([[rig.restR[hand].T @ (rest[hand if joint is None else joint] - rest[hand]) for joint in (rig.finger(side, digit)[1] for digit in range(1, 5))]
                               for side, hand in (('L', ids['leftHand']), ('R', ids['rightHand']))])
        self.rig_forward = units((self.sole[:, 0] - self.sole[:, 1]).sum(0) * [1, 0, 1])

        self.rig_legs = np.array([_leg_length({name: rest[i] for name, i in ids.items()}, side) for side in 'LR'])
        self.rig_leg = self.rig_legs[0]
        self.rig_arm = sum(float(np.linalg.norm(rest[ids['left' + b]] - rest[ids['left' + a]])) for a, b in (('UpperArm', 'LowerArm'), ('LowerArm', 'Hand')))
        self.neck = self.body.at.get('neck', self.body.at['head'])
        self.ends = rig.restR[[ids[limb[2]] for limb in LIMBS]]
        # Per side the hand's turn from the basis of the index's and the little finger's directions; those sides that lack either are left out.
        self.wrists, wrist_turns = [], []
        for k, side in enumerate('LR'):
            hand, index, little = (ids.get(bone(side, x)) for x in ('Hand', 'IndexProximal', 'LittleProximal'))
            if index is not None and little is not None:
                seen, flat = _wrist_basis(rest[index] - rest[hand], rest[little] - rest[hand])
                if flat:
                    self.wrists.append(k)
                    wrist_turns.append(seen.T @ rig.restR[hand])
        self.wrist_turns = np.array(wrist_turns)
        # The middle between her ears from her head joint, as far over her neck as the person's: her head is no larger to the hands than theirs.
        over = _AT_REST[0, [3, 4]].mean(0) - _AT_REST[0, 69]
        lift = rest[ids['head']] - rest[ids.get('neck', ids['head'])]
        self.ears = over - lift * min(1.0, over[1] / max(lift[1], 1e-6))
        self.live_nodes = sorted({*ids.values(), *self.finger_nodes, *self.helpers.nodes, *self.helpers.cloth})

    def _feet(self, turns):
        """How high each ankle stands over the floor (F, 2) with the feet turned from rest by turns (F, 2, 3, 3)."""
        return -(turns @ self.sole.swapaxes(-1, -2))[:, :, 1].min(-1)

    def _path(self, p, high, rise, contacts, weights, scale, state, dt):
        """(where her hips are (F, 3), where each foot holds (F, 2, 3): its ankle's x and z, and between them its sole's height over the floor).
        high (F,): her hips over the floor that the lowest part of her lies on; rise (F, 2): each sole over it. The feet that carry her stay where they
        came down and the hips move over them, so neither the camera nor the person's place in the picture moves her."""
        out, held = np.empty_like(p['hips']), np.zeros((len(p['hips']), 2, 3))
        out[:, 1] = high
        level = np.stack([((p['hips'] - p[bone(side, 'Foot')]) * scale)[:, [0, 2]] for side in 'LR'], 1)
        between = (p[bone('L', 'Foot')] - p[bone('R', 'Foot')])[:, [0, 2]]
        for f in range(len(out)):
            stands = [k for k in (0, 1) if contacts[f, k]]
            carried = lambda feet: np.mean([state.anchor[k] + level[f, k] for k in feet], axis=0) if feet else state.at
            kept = [k for k in stands if state.anchor[k] is not None]
            stood = [k for k in kept if state.stood[k]]
            here = carried(stood)
            for k in kept:
                if not state.stood[k]:
                    # It comes down where the person's does, but no more than twice as far off as that one went in the air:
                    # a contact that only blinked moves nothing, and a step's first part looks like a slide.
                    way = here - level[f, k] - state.anchor[k]
                    state.anchor[k] = state.anchor[k] + way * min(1.0, 2 * scale * np.linalg.norm(between[f] - state.apart[k]) / max(np.linalg.norm(way), 1e-9))
            here = carried(kept)
            # Steps that lead out of her room move the floor under her back.
            away = np.linalg.norm(here)
            step = np.linalg.norm(here - state.at)
            back = np.zeros(2) if away < 1e-6 or len(stands) == 2 else here / away * min(step * min(away / ROOM, 1.5), away)
            state.at = here - back
            moved = level[f] - (level[f] if state.level is None else state.level)
            for k in (0, 1):
                free = state.at - level[f, k]
                if k not in stands and not weights[f, k]:
                    state.anchor[k] = None
                elif state.anchor[k] is not None:
                    state.anchor[k] = state.anchor[k] - back
                elif k in stands:
                    state.anchor[k] = free
                if k in stands or state.anchor[k] is None:
                    state.high[k] = max(rise[f, k] - PRESS, 0.0)
                else:
                    # One that lifts goes on from its place as the person's does, until its hold is gone.
                    x, z = moved[stood].sum(0) / max(len(stood), 1) - moved[k]
                    way = np.array([x, rise[f, k] - state.rise[k], z])
                    way *= min(1.0, SWING * dt / max(np.linalg.norm(way), 1e-9))
                    state.anchor[k] = state.anchor[k] + way[[0, 2]]
                    state.high[k] = max(state.high[k] + way[1], 0.0)
                if state.anchor[k] is not None:
                    off = state.anchor[k] - free
                    state.anchor[k] = free + off * min(1.0, SLACK / max(np.linalg.norm(off), 1e-9))
                x, z = free if state.anchor[k] is None else state.anchor[k]
                held[f, k] = x, state.high[k], z
                if k in stands:
                    state.apart[k] = between[f]
            state.stood, state.level, state.rise = contacts[f], level[f], rise[f]
            out[f, [0, 2]] = state.at
        return out, held

    def _solve_frames(self, joints, contacts, weights, touch, scale, state, dt, include_hands):
        """(local rotations (F, N, 4), local positions (F, N, 3), whether any finger followed the source (F,)) of the consecutive
        frames joints (F, 70, 3), dt seconds apart. contacts (F, 2): whether each foot carries the body; weights (F, 2): how firmly it holds its place;
        touch (F, 2): how firmly a hand at the head does."""
        rig, body, F = self.rig, self.body, len(joints)
        q, t = np.repeat(rig.q0[None], F, 0), np.repeat(rig.t0[None], F, 0)
        pts = _body_points(joints)
        turns = _frames(joints) @ REST_FRAMES.swapaxes(-1, -2)  # of the hips, chest, head and feet from rest
        over = self._feet(turns[:, 3:])
        chest, head_turn = turns[:, 1], turns[:, 2]

        W = np.empty((F, len(body.nodes), 3, 3))
        W[:, 0] = turns[:, 0] @ self.idle_R['hips']
        W[:, body.at['head']] = head_turn @ rig.restR[rig.humanoid['head']]
        joint, start, end, share, rest = self.trunk
        if joint:
            trunk = rotation.from_matrix(turns[:, :3])
            W[:, joint] = rotation.as_matrix(rotation.slerp_quat(trunk[:, start], trunk[:, end], share)) @ rest
        if self.collars:
            collar = np.matvec(chest.swapaxes(-1, -2)[:, None], units(joints[:, [5, 6]] - joints[:, 69, None]))[:, self.collars]
            lift = rotation.as_rotvec(rotation.from_matrix(swings(np.broadcast_to(REST_COLLAR[self.collars], collar.shape), collar)))
            nodes = [body.at[bone('LR'[k], 'Shoulder')] for k in self.collars]
            W[:, nodes] = chest[:, None] @ rotation.as_matrix(rotation.from_rotvec(CLAVICLE * lift)) @ rig.restR[[body.nodes[k] for k in nodes]]
        limbs = joints[:, LIMB_JOINTS]
        for k in (0, 1):
            nodes, below = body.limbs[:, k], body.limbs[:, k + 1]
            still = body.unturned(W, nodes)
            W[:, nodes] = swings(np.matvec(still, body.way[below]), limbs[:, :, k + 1] - limbs[:, :, k]) @ still
        hands, soles = body.limbs[ARMS, 2], body.limbs[LEGS, 2]
        W[:, soles] = turns[:, 3:] @ self.ends[LEGS]
        W[:, hands] = body.unturned(W, hands)
        if self.wrists:
            fingers = joints[:, [[49, 61], [28, 40]]] - limbs[:, ARMS, 2, None]
            seen, flat = _wrist_basis(fingers[:, self.wrists, 0], fingers[:, self.wrists, 1])
            nodes = hands[self.wrists]
            W[:, nodes] = np.where(flat[..., None, None], seen @ self.wrist_turns, W[:, nodes])

        X = body.places(W, np.zeros((F, 3)))
        # How high each wrist stands with its hand on the floor.
        palms = -np.minimum((W[:, hands] @ self.palms.swapaxes(-1, -2))[:, :, 1].min(-1), 0.0) + HAND
        under = X[:, soles, 1] - over
        others = np.concatenate([X[:, self.lying, 1] - self.thick, X[:, hands, 1] - palms], 1).min(1)
        low = np.minimum(under.min(1), others)
        t[:, rig.hips], held = self._path(pts, X[:, 0, 1] - low, under - low[:, None], contacts, weights, scale, state, dt)
        X += np.matvec(body.root[:3, :3], t[:, rig.hips])[:, None]
        t[:, rig.hips] += np.matvec(np.linalg.inv(body.root[:3, :3]), self._plant_feet(W, X, over, others - low, weights, held, state, dt))
        self._place_hands(W, X, pts, head_turn, touch, scale, palms)
        self._clear_hands(W, X)
        self._bend_on_hinges(W, X)
        q[:, body.nodes] = body.local(W)
        for k, toes in enumerate(self.toes.values()):
            if toes is not None:
                # A held foot raised on its ball leaves its toes flat on the floor.
                turn = turns[:, 3 + k]
                ahead = turn @ units(self.sole[k, 0] - self.sole[k, 1])
                flat = ahead - weights[:, k, None] * np.minimum(ahead, 0.0) * [0, 1, 0]
                q[:, toes] = rotation.from_matrix((turn @ rig.restR[rig.parent[toes]]).swapaxes(-1, -2) @ swings(ahead, flat) @ turn @ rig.restR[toes])
        # As a generated motion's: the forearm shares the wrist's roll.
        state.roll = spread_twists(rig, self.twist, q, state.roll)
        return q, t, self._bend_fingers(q, W[:, hands], joints, include_hands)

    def _bend_on_hinges(self, W, X):
        """The same last step as a generated motion's (hinge_limbs): elbows and knees turn about their hinges alone, the ends stay."""
        upper, lower, ends = self.body.limbs.T
        axis, *hinge = self.hinges
        S, E, end = X[:, upper], X[:, lower], X[:, ends]
        angle, cos_bend = hinge_angle(S, E, end, *hinge)
        bent = self.body.unturned(W, lower) @ rotation.as_matrix(rotation.from_rotvec(axis * angle[..., None]))
        turn = hinge_turn(S, E, end, E + np.matvec(bent, self.body.way[ends]), cos_bend)
        W[:, upper], W[:, lower] = turn @ W[:, upper], turn @ bent

    def _bend_fingers(self, q, hands, joints, include_hands):
        """Sets the finger joints of q from the source's fingers, in a light curl where it has none; hands (F, 2, 3, 3) are the hands'
        rotations. Whether any finger followed the source (F,)."""
        q0, points = self.rig.q0, joints[:, FINGER_POINTS]
        # A distant body's fingers collapse to a point or scatter: then the light curl looks better.
        index = np.linalg.norm(points[:, :, 1, -1] - points[:, :, 1, 0], axis=-1)
        seen = include_hands & (0.02 < index) & (index < 0.25)
        tracked = np.zeros(len(q), bool)
        world = np.empty((len(q), 2 + len(self.finger_nodes), 3, 3))
        world[:, :2] = hands
        for k, (side, digits, nodes, slot, over, along, turned, frame, hinge, curl) in enumerate(self.finger_joints):
            if not seen.any():
                q[:, nodes] = curl
                continue
            segment = points[:, side, digits, k + 1] - points[:, side, digits, k]
            on = seen[:, side] & (np.linalg.norm(segment, axis=-1) >= 1e-6)
            tracked |= on.any(1)
            over = world[:, over]
            still = over @ turned
            turn = rotation.as_rotvec(rotation.from_matrix(still.swapaxes(-1, -2) @ swings(np.matvec(over, along), segment) @ still))
            flexion = np.vecdot(turn, hinge)[..., None]
            sideways = turn - flexion * hinge
            sideways = sideways * np.minimum(1.0, np.radians(18.0) / np.maximum(np.linalg.norm(sideways, axis=-1, keepdims=True), 1e-12))
            turn = np.where((digits > 0)[:, None] & (k > 0), hinge * np.clip(flexion, np.radians(-5.0), np.radians(105.0)),
                            hinge * np.clip(flexion, np.radians(-15.0), np.radians(95.0)) + sideways)
            local = np.where(on[..., None], rotation.compose(q0[nodes], rotation.from_rotvec(turn)), np.where(seen[:, side, None], q0[nodes], curl))
            q[:, nodes] = local
            world[:, slot] = over @ frame @ rotation.as_matrix(local)
        return tracked

    def _plant_feet(self, W, X, over, clear, weights, held, state, dt):
        """Leg IK that brings each foot to where _path holds it, as firmly as weights say, standing on its sole, heel or toes as its turn has it,
        and keeps the others over the floor; the hips come down for it as far as her legs need, but no more than
        clear (F,), what lies between the floor and the lowest of her but the feet. How far the hips went (F, 3)."""
        hip, knee, foot = self.body.limbs[LEGS].T
        knee_forward = W[:, 0] @ self.idle_R['hips'].T @ self.rig_forward
        goal, firm = X[:, foot].copy(), weights > 0
        goal[..., 1] = np.maximum(goal[..., 1], over)
        goal += weights[..., None] * (held + over[..., None] * [0, 1, 0] - goal)
        way = np.array([state.steady(at, dt) for at in X[:, 0]]) - X[:, 0]
        from_goal = X[:, hip] + way[:, None] - goal
        flat = np.linalg.norm(from_goal[..., [0, 2]], axis=-1)
        most = 0.999 * self.rig_legs
        own = np.minimum(np.linalg.norm(X[:, foot] - X[:, hip], axis=-1), most)
        # How far the hips have to come down for legs of that length to reach. They give a little rather than straighten a knee that the person bends.
        far, bent = (np.where(firm, from_goal[..., 1] - np.sqrt(np.maximum(leg ** 2 - flat ** 2, 0.0)), 0.0).max(1).clip(0) for leg in (most, own))
        way[:, 1] -= np.maximum(far, np.minimum(bent, GIVE)).clip(0, np.maximum(X[:, 0, 1] + way[:, 1] - LOWEST, 0.0))
        way[:, 1] = np.maximum(way[:, 1], -clear)
        X += way[:, None]
        goal += (1 - weights[..., None]) * way[:, None]
        goal[..., 1] = np.maximum(goal[..., 1], over)
        line = units(X[:, foot] - X[:, hip])
        bend = X[:, knee] - X[:, hip]
        bend = bend - np.vecdot(bend, line)[..., None] * line
        # A straight knee has no side of its own.
        self.body.reach(W, X, np.arange(len(W))[:, None], LEGS, goal, bend + 0.02 * knee_forward[:, None])
        return way

    def _place_hands(self, W, X, pts, head_turn, touch, scale, palms):
        """A hand at the head, the trunk, a knee or the other hand keeps its place there: her arms, trunk and head have other proportions than
        the person's, and hands that only point the same way would miss each other or cross."""
        shoulders, elbows, hands, knees = (np.stack([pts[bone(side, part)] for side in 'LR'], 1) for part in ('UpperArm', 'LowerArm', 'Hand', 'LowerLeg'))
        upper, _, ends = self.body.limbs[ARMS].T
        now = X[:, ends]
        size = self.rig_arm / np.maximum((np.linalg.norm(elbows - shoulders, axis=-1) + np.linalg.norm(hands - elbows, axis=-1)).mean(1), 0.2)[:, None, None]
        trunk = np.linalg.norm(hands - style_retarget.segment_closest(hands, pts['hips'][:, None], pts['neck'][:, None]), axis=-1)
        apart = np.linalg.norm(hands[:, :1] - hands[:, 1:], axis=-1)
        near = lambda far, reach: np.clip((reach[1] - far) / (reach[1] - reach[0]), 0.0, 1.0)
        ears = X[:, None, self.body.at['head']] + np.matvec(head_turn, self.ears)[:, None]
        # Of each: how firmly, where on her, and from where on the person at what size.
        spots = [(near(np.linalg.norm(hands - pts['head'][:, None], axis=-1), TOUCH), ears, pts['head'][:, None], scale),
                 (np.maximum(near(trunk, AT_TRUNK), near(apart, TOGETHER)), X[:, upper].mean(1, keepdims=True), shoulders.mean(1, keepdims=True), size)]
        spots += [(near(np.linalg.norm(hands - knees[:, k, None], axis=-1), AT_KNEE), X[:, self.body.limbs[LEGS[k], 1], None], knees[:, k, None], scale) for k in (0, 1)]
        shares = np.array([share for share, *_ in spots])
        off = sum(share[..., None] * (hers + (hands - his) * by - now) for share, hers, his, by in spots) / np.maximum(shares.sum(0), 1.0)[..., None]
        goal = now + touch[..., None] * off
        goal[..., 1] = np.maximum(goal[..., 1], palms)
        frames, arms = np.nonzero((goal != now).any(-1))
        if len(frames):
            self.body.reach(W, X, frames, arms, goal[frames, arms])

    def _clear_hands(self, W, X):
        """Arm IK that moves the hands out of the torso capsule, then apart."""
        hands = self.body.limbs[ARMS, 2]
        clearance = 0.115 + 0.047
        out = X[:, hands] - style_retarget.segment_closest(X[:, hands], X[:, None, 0], X[:, None, self.neck])
        distance = np.linalg.norm(out, axis=-1)
        frames, arms = np.nonzero(distance < clearance)
        if len(frames):
            out, distance = out[frames, arms], distance[frames, arms]
            self.body.reach(W, X, frames, arms, X[frames, hands[arms]] + units(out) * (clearance - distance)[:, None])
        between = X[:, hands[0]] - X[:, hands[1]]
        distance = np.linalg.norm(between, axis=-1)
        frames = np.flatnonzero(distance < 0.068)
        if len(frames):
            apart = units(between[frames]) * (0.068 - distance[frames])[:, None] * 0.5
            self.body.reach(W, X, frames[:, None], ARMS, X[frames[:, None], hands] + np.stack([apart, -apart], 1))

    def _solve_shot(self, joints, touching, include_hands):
        """(local rotations (F, N, 4), local positions (F, N, 3)) of one person without a cut, who starts at her place; joints (F, 70, 3) are
        smoothed in place, touching (F, 4) are the left heel and toe and the right ones that touch the floor."""
        rig = self.rig
        scale = self.rig_leg / max(float(np.median(_source_leg(_body_points(joints)))), 0.2)
        lower = [*range(9, 21)]
        joints[:, lower] = _smooth(joints[:, lower])

        contacts = np.column_stack([_clean_contacts(touching[:, k] | touching[:, k + 1]) for k in (0, 2)])
        # The averaged contacts ramp a foot in and out of its hold.
        weights = np.column_stack([np.clip(_average(x, 5), 0.0, 1.0) for x in contacts.T])
        Q, T, _ = self._solve_frames(joints, contacts, weights, np.ones((len(joints), 2)), scale, LiveRetargetState(), 1 / FPS, include_hands)

        # Keep her near the stage anchor: the hips lose their travel and each foot holds where it touched down.
        hips = rig.hips
        if np.hypot(*(T[-1, hips, [0, 2]] - T[0, hips, [0, 2]])) > 0.25:
            T[:, hips, [0, 2]] -= _travel(T[:, hips, [0, 2]])
            # A rig without toes gives its foot for them: the ankle still locks, without the knee's forward nudge.
            legs = {side: (*(rig.humanoid[bone(side, x)] for x in ('UpperLeg', 'LowerLeg', 'Foot')),
                           rig.humanoid.get(bone(side, 'Toes'), rig.humanoid[bone(side, 'Foot')])) for side in 'LR'}
            worlds, intervals = rig.fk(Q, T, sum(legs.values(), ())), {}
            for side, x in zip('LR', contacts.T):
                ankle = worlds[:, legs[side][2], :3, 3][:, [0, 2]]
                intervals[side] = [(a, b) for a, b in contact_intervals(x) if np.linalg.norm(ankle[b] - ankle[a]) * FPS < RUNS * (b - a)]
            lock_ankles(rig, Q, T, worlds, legs, intervals)
        return Q, T

    def retarget_npz(self, npz_bytes, motion_id, *, include_hands):
        """(clip document, keys bytes) of an endfield-mocap-sequence/v1 NPZ."""
        _check_npz_bytes(npz_bytes)
        with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data:
            need({'fps', 'joints3d', 'foot_contacts', 'cuts'} <= set(data), 'invalid_mocap_npz')
            need(int(data['fps']) == FPS, 'unsupported_motion_fps')
            joints = np.asarray(data['joints3d'], dtype=float)
            _check_joints(joints, 3)
            F = len(joints)
            need(F >= 2, 'invalid_mocap_shape')
            need(F <= 180 * FPS + 1, 'motion_range_limit_180_seconds')
            touching = data['foot_contacts'] > 0.5
            need(touching.shape == (F, 4), 'invalid_mocap_npz')
            cuts = data['cuts'].tolist()
            need(all(0 <= f < F for f in cuts), 'invalid_mocap_npz')

        shots = sorted({0, *cuts})
        Q, T = map(np.concatenate, zip(*(self._solve_shot(joints[a:b], touching[a:b], include_hands) for a, b in zip(shots, [*shots[1:], F]))))
        for f in shots[1:]:
            before = 1 - style_retarget.smoothstep(np.arange(1, JOIN_FRAMES + 1) / (JOIN_FRAMES + 1))[:F - f]
            after = slice(f, f + len(before))
            Q[after] = rotation.slerp_quat(Q[after], Q[f - 1], before[:, None, None])
            T[after] += before[:, None, None] * (T[f - 1] - T[after])
        q, t = self.rig.unity_pose(Q, T)
        names = secondary_fit.node_names(self.rig_doc)
        q, t = secondary_fit.follow(self.secondary, self.rig_doc, q, t, {names[j] for j in self.shared})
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
        # Each comes in over a range, for a face that shakes about a limit would switch it on and off; the smile goes over into the laugh.
        comes = lambda key, start, end: min(max((value(key) - start) / (end - start), 0.0), 1.0)
        laugh = comes('happy', 0.45, 0.65)
        for key, name, start, end, share in (('happy', 'happym', 0.10, 0.30, 1 - laugh), ('happy', 'happyl', 0.10, 0.30, laugh),
                                             ('surprised', 'surprisedsa', 0.15, 0.35, 1), ('angry', 'angrym', 0.15, 0.35, 1), ('sad', 'sads', 0.15, 0.35, 1)):
            for prefix in ('eye_', 'brow_', 'face_'):
                pose('data_facialmorph_emotion_' + name, value(key) * comes(key, start, end) * share, prefix)
        return {name: float(np.clip(weight, 0.0, 1.0)) for name, weight in out.items() if np.isfinite(weight)}

    def step_live(self, frame_doc, state, *, include_hands=True, include_face=True):
        """The Unity-space live pose of one streamed frame, from it and the frames state has seen."""
        rig = self.rig
        joints = np.asarray(frame_doc.get('joints3d'), dtype=float)
        _check_joints(joints, 2)
        dt = frame_doc['dt']
        state.at_s += dt
        state.legs.append((state.at_s, max(float(_source_leg(_body_points(joints[None]))[0]), 0.2)))
        while state.at_s - state.legs[0][0] >= SIZE_SECONDS:
            state.legs.popleft()
        scale = self.rig_leg / float(np.median([leg for _, leg in state.legs]))
        if state.scale is not None:
            settle = SIZE_FIRST if state.at_s < SIZE_SECONDS else SIZE_LATER
            scale += np.exp(-dt / settle) * (state.scale - scale)
        state.scale = scale

        touching = frame_doc.get('foot_contacts') or [0.0] * 4
        down = np.array([[max(touching[:2]) > 0.5, max(touching[2:]) > 0.5]])
        state.hold = down[0].astype(float) if state.hold is None else np.clip(down[0], state.hold - dt / HOLD_SECONDS, state.hold + dt / HOLD_SECONDS)
        # A hand outside the picture is a guess, which often lies at the face.
        shown = np.array([frame_doc['joints2d'][wrist][2] for wrist in LIMB_JOINTS[ARMS, 2]], float)
        state.touch = shown if state.touch is None else np.clip(shown, state.touch - dt / HOLD_SECONDS, state.touch + dt / HOLD_SECONDS)
        q, t, hands = self._solve_frames(joints[None], down, state.hold[None], state.touch[None], scale, state, dt, include_hands)
        q, t, state.has_hands = q[0], t[0], bool(hands[0])

        q, t = rig.unity_pose(q, t)
        kept = q[self.shared]
        self.helpers(q, t)
        q[self.shared] = kept
        pose = {
            'active': True,
            'hips_node': int(rig.hips),
            'hips_pos': np.round(t[rig.hips], 4).tolist(),
            'bones': [[j, *x] for j, x in zip(self.live_nodes, np.round(q[self.live_nodes], 4).tolist())],
            'offsets': [[j, *x] for j, x in zip(self.moved, np.round(t[self.moved], 4).tolist())],
        }
        # Without a face in the picture she keeps her own.
        if include_face and frame_doc['detected_face']:
            pose['face'] = [[name, round(weight, 3)] for name, weight in self._controls(frame_doc['face_semantic']).items() if weight > 0.01]
        return pose


class LiveRetargetState:
    """One stream's state for MocapRetarget.step_live."""

    def __init__(self):
        self.at_s = 0.0
        self.has_hands = False
        self.legs = deque()  # (at_s, length)
        self.scale = None
        self.hold = None  # how firmly each foot holds its place, 0 to 1
        self.touch = None  # how firmly each hand at her head holds its place there, 0 to 1
        self.roll = None  # of each of MocapRetarget.twist in the frame before
        self.at = np.zeros(2)  # the hips' x and z
        self.anchor = [None, None]  # where each foot's ankle holds, x and z: where it came down, and from there where it went since it lifts
        self.high = [0.0, 0.0]  # how high its sole does, metres over the floor
        self.level = self.rise = None  # in the frame before, from each of the person's ankles to the hips, x and z, and their soles' heights over the floor
        self.stood = [False, False]  # whether each foot carried her in the frame before
        self.apart = [None, None]  # from the source's right ankle to its left when each foot last carried it, x and z
        self.hips = None  # where they were drawn in the frame before, and how fast they went

    def steady(self, at, dt):
        """The hips at `at` (3,), metres, without the shaking of the feet they are placed over: what moves evenly is not held back."""
        if self.hips is None:
            self.hips = at, np.zeros(3)
            return at
        before, speed = self.hips
        kept = np.exp(-dt / STEADY * (1 + np.abs(speed) / BRISK))
        ahead = before + speed * dt
        off = at - ahead
        self.hips = ahead + (1 - kept * kept) * off, speed + (1 - kept) ** 2 / dt * off
        return self.hips[0]
