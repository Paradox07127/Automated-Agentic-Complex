"""Motions of a 3ds Max Biped as poses of a model that borrows no character's (own_rig): the same turns, moves by the length of her legs, feet on her ground."""
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..mmd.rig_math import basis, contact_intervals, twist_angle, units
from ..mmd.rotation import as_matrix, from_matrix, from_rotvec
from ..motion_import import fbx
from ..motion_import.take import FPS
from .bone_names import ABOVE, FINGERS
from .clips import matrices, posed, reached
from .skeleton import RIG, SIDES

CENTRE = dict(hips='Pelvis', spine='Spine', chest='Spine1', upperChest='Spine2', neck='Neck', head='Head')
SIDED = dict(Shoulder='Clavicle', UpperArm='UpperArm', LowerArm='Forearm', Hand='Hand', UpperLeg='Thigh', LowerLeg='Calf', Foot='Foot', Toes='Toe0',
             **{f: 'Finger%d%s' % (i//3, ('', '1', '2')[i % 3]) for i, f in enumerate(FINGERS)})
BONES = {**CENTRE, **{side+s: side[0].upper()+' '+b for side in SIDES for s, b in SIDED.items()}}
# How a Biped that stands at ease holds what a T-pose holds level or upright, in degrees: its neck and head ahead, its collarbones down and back.
NECK, HEAD, DOWN, BACK = np.radians([17, 8.6, 19, 8])
# How high a Biped's ankle stands and how far ahead of it its heel ends, in lengths of its leg.
ANKLE, HEEL = .121, -.06
# A foot stands on what is lower than this, in metres, and slower than this, in metres a second.
LOW, SLOW = .015, .35
# What of its sole is this much higher than the lowest, in metres, bears a third as much.
TOUCH = .004
# The motions the importer comes with, and the steps their turns and places are stored in: shares of a quaternion's part, lengths of a leg.
STORED = Path(__file__).with_name('own_motions')/'motions.npz'
TURN, PLACE = 1/32767, 1e-5
TILTS = np.array([(x, -1, z) for x in np.linspace(-1, 1, 5) for z in np.linspace(-1.5, 1.5, 7)]).T


def axes(slot):
    """The turn of a Biped's bone in figure()'s T-pose, in a model's axes: its x runs along the bone, its y the way it bends."""
    out = np.array([-1. if slot.startswith('right') else 1, 0, 0]); up, ahead = np.array([[0, 1., 0], [0, 0, 1]]); part = slot.removeprefix('left').removeprefix('right')
    if slot in CENTRE:lean = dict(neck=NECK, head=HEAD).get(slot, 0); return basis(up*np.cos(lean)+ahead*np.sin(lean), ahead)
    if part == 'Shoulder':return basis(np.cos(DOWN)*(out*np.cos(BACK)-ahead*np.sin(BACK))-up*np.sin(DOWN), -ahead)
    if part.startswith('Thumb'):return basis(out+ahead, out-ahead)
    if part in ('UpperArm', 'LowerArm'):return basis(out, -ahead)
    if part == 'Toes':return basis(ahead, up)
    return basis(-up, ahead) if part in ('UpperLeg', 'LowerLeg', 'Foot') else basis(out, -up)


@dataclass
class Motion:
    """A Biped's motion in rig axes, a row a frame at FPS; places in lengths of its leg, the ground at 0."""
    # Slot -> its bone's turn from the T-pose, in the world.
    turns: dict[str, np.ndarray]
    # Left and right hip joints, and shoulders: (2, frames, 3).
    joints: np.ndarray
    shoulders: np.ndarray
    # Left and right, heel and tip of the toes: (2, 2, frames, 3).
    soles: np.ndarray


@dataclass
class Clip:
    """Poses of a rig at FPS."""
    # Node of the rig -> its turn in its parent, (frames, 4), without a jump of sign.
    turns: dict[int, np.ndarray]
    # The place of the hips' node, which hangs from the root; the whole way she goes is in it.
    hips: np.ndarray


def read(path, take=0):
    """The Motion of an FBX file."""
    _, names, _, world = fbx.sample(path, take); at = {name[6:]: i for i, name in enumerate(names) if name.startswith('Bip01 ')}; bones = (*BONES.values(), 'L Toe0Nub', 'R Toe0Nub')
    if missing := [b for b in bones if b not in at]:raise ValueError('unmapped_skeleton: '+','.join(missing))
    return biped({b: world[1:, at[b]] for b in bones})


def part(motion, first=0, last=-1):
    """The frames first to last of a motion."""
    at = np.arange(motion.joints.shape[1])[first:][:None if last == -1 else last-first+1]
    return Motion({slot: turn[at] for slot, turn in motion.turns.items()}, motion.joints[:, at], motion.shoulders[:, at], motion.soles[:, :, at])


def save(path, motions):
    """Write named Motions as differences from frame to frame, which pack small."""
    out = {}
    for name, m in motions.items():
        q = np.array([from_matrix(m.turns[slot]) for slot in BONES]); q[:, 1:] *= np.cumprod(np.where((q[:, 1:]*q[:, :-1]).sum(2) < 0, -1, 1), 1)[..., None]
        places = np.concatenate([m.joints, m.shoulders, *m.soles])
        out[name+'.turns'] = np.diff(np.rint(q/TURN).astype('<i4'), axis=1, prepend=0).astype('<i2'); out[name+'.places'] = np.diff(np.rint(places/PLACE).astype('<i4'), axis=1, prepend=0)
    np.savez_compressed(path, **out)


def stored(path=STORED):
    """Name -> the Motion of save()."""
    with np.load(path) as file:rows = {k: np.cumsum(file[k], 1, dtype=np.int32) for k in file.files}
    out = {}
    for name in dict.fromkeys(k.rpartition('.')[0] for k in rows):
        q, places = rows[name+'.turns']*TURN, rows[name+'.places']*PLACE; q /= np.linalg.norm(q, axis=2, keepdims=True)
        out[name] = Motion(dict(zip(BONES, as_matrix(q))), places[:2], places[2:4], places[4:].reshape(2, 2, -1, 3))
    return out


def biped(world):
    """The Motion of a Biped's bones: name without its prefix -> (frames, 4, 4), facing +Z with its left at +X."""
    def place(b):return world[b][:, :3, 3]@RIG
    def length(a, b):return float(np.linalg.norm(place(a)-place(b), axis=1).mean())
    turns = {slot: RIG@units(world[b][:, :3, :3].swapaxes(1, 2)).swapaxes(1, 2)@axes(slot).T@RIG for slot, b in BONES.items()}
    leg = np.mean([length(s+' Thigh', s+' Calf')+length(s+' Calf', s+' Foot') for s in 'LR'])
    soles = [(place(s+' Foot')/leg+turns[side+'Foot']@[0, -ANKLE, HEEL], place(s+' Toe0Nub')/leg) for s, side in zip('LR', SIDES)]
    return Motion(turns, *(np.array([place(s+b)/leg for s in 'LR']) for b in (' Thigh', ' UpperArm')), np.array(soles))


def soled(rig, side):
    """Of her sole: the points that touch a floor at any tilt, then the ground under her heel and her tip of the toes; each as (0 for one that turns with the foot,
    1 with the toes; its place from that joint)."""
    joints = [rig.bind[rig.slots[side+s], :3, 3] for s in ('Foot', 'Toes')]; found = []
    for k, slot in enumerate((side+'Foot', side+'Toes')):
        points = rig.held(slot) if slot in rig.model.humanoid else np.empty((0, 3)); points = points[points[:, 1] < joints[0][1]]
        if not k:points = np.vstack([points, joints[0]*(1, 0, 1)])
        if len(points):found += [(k, p) for p in points[np.unique((points@TILTS).argmax(0))]]
    ends = [(k, np.array([joints[k][0], 0, p[2]])) for k, p in (min(found, key=lambda f: (f[0], f[1][2])), max(found, key=lambda f: f[1][2]))]
    return [(k, p-joints[k]) for k, p in found+ends]


def mirrored(motion):
    """The same with her left for her right."""
    aside = np.diag([-1., 1, 1]); other = lambda slot: slot.replace('left', 'right') if slot.startswith('left') else slot.replace('right', 'left')
    return Motion({slot: aside@motion.turns[other(slot)]@aside for slot in motion.turns}, *((places[::-1]@aside for places in (motion.joints, motion.shoulders, motion.soles))))


def returned(motion, along=(1, 0, 1)):
    """The same without the way it goes in all along the axes `along`; each foot loses it as it steps, so that one that stands stays."""
    hips = motion.joints.mean(0); gone = (hips[-1]-hips[0])*along; feet = motion.soles.mean(1); steps = np.linalg.norm(np.diff(feet, axis=1, prepend=feet[:, :1])*(1, 0, 1), axis=2)
    share = np.cumsum(steps, 1)/steps.sum(1, keepdims=True); body = share.mean(0)[:, None]*gone
    return Motion(motion.turns, motion.joints-body, motion.shoulders-body, motion.soles-(share[..., None]*gone)[:, None])


def headed(clip, rig):
    """(the clip as it is to one that turns with her hips, how far these have turned to her right since its start, in degrees)."""
    hips = rig.slots['hips']; turn = as_matrix(clip.turns[hips]); yaw = np.unwrap(np.arctan2(turn[:, 0, 2], turn[:, 2, 2])); yaw = yaw-yaw[0]; back = as_matrix(from_rotvec(np.outer(-yaw, [0., 1, 0])))
    q = from_matrix(back@turn); q[1:] *= np.cumprod(np.where((q[1:]*q[:-1]).sum(1) < 0, -1, 1))[:, None]
    return Clip({**clip.turns, hips: q}, np.einsum('fij,fj->fi', back, clip.hips)), np.degrees(yaw)


def standing(source):
    """(whether each end of a foot is on the ground from one frame to the next, how fast it goes, whether the foot stands). source: a Biped's heel and tip of the toes."""
    speed = np.linalg.norm(np.diff(source, axis=1)*(1, 0, 1), axis=2)*FPS; low = np.maximum(source[:, 1:, 1], source[:, :-1, 1]) < LOW
    return low, speed, (low & (speed < SLOW)).any(0)


def contacts(motion):
    """Side -> the seconds it stands from and to, a pair a time."""
    return {name: [[a/FPS, (b+1)/FPS] for a, b in contact_intervals(standing(source)[2])] for name, source in zip('LR', motion.soles)}


def stood(points, source):
    """How far to move a foot in each frame, (frames, 3), for it not to slide while it stands. points: those of its sole that can touch a floor, source: the Biped's heel
    and tip of the toes, which tell when it stands. It stands on those that touch and move less, for a foot may roll and pivot."""
    flat = np.array([1, 0, 1]); stands = standing(source)[2]; way = np.diff(points, axis=1)*flat; high = points[..., 1]-points[..., 1].min(0); high = np.maximum(high[:, 1:], high[:, :-1])
    share = np.exp(-high/TOUCH)/((way**2).sum(2)*FPS**2+1e-4)*stands; share /= np.maximum(share.sum(0), 1e-9); runs = []
    slid = np.concatenate([np.zeros((1, 3)), np.cumsum((share[..., None]*way).sum(0), 0)]); end = len(slid)-1; at, moves = [0, end], [np.zeros(3)]*2
    for first, last in contact_intervals(stands):
        # A foot that scrapes on for a moment has not left the ground.
        if runs and first-runs[-1][1] <= FPS//6:first = runs.pop()[0]
        runs.append((first, last))
    for first, last in runs:
        # What a motion starts or ends with is left in its place, for others to follow on.
        run = slid[first:last+2]; a, b = first == 0, last+1 == end; middle = run.mean(0)
        at += range(first, last+2); moves += [*(np.linspace(run[0] if a else run[-1] if b else middle, run[-1] if b else run[0] if a else middle, len(run))-run)]
    order = np.argsort(at, kind='stable'); at = np.array(at)[order]; moves = np.array(moves)[order]
    return np.stack([np.interp(np.arange(end+1), at, moves[:, k]) for k in range(3)], 1)


def fitted(motion, rig):
    """The Clip of a motion on an OwnRig."""
    turns = {**motion.turns}; rest = {s: rig.stood[i, :3, 3] for s, i in rig.slots.items()}
    def hung(slot):return turns[ABOVE[slot]]@(rest[slot]-rest[ABOVE[slot]])
    def apart(pair):return np.linalg.norm(pair[0]-pair[1], axis=1).mean()/2
    def bent(upper, lower, end, start, goal, hinge):
        """Turn the two bones of a limb so that it ends at goal(where it ends now)."""
        middle = start+hung(lower); at = middle+hung(end)
        for slot, turn in zip((upper, lower), reached(start, middle, at, goal(at), turns[upper]@hinge)):turns[slot] = turn@turns[slot]
    joints = [hung(s+'UpperLeg') for s in SIDES]; hips = rig.leg*(motion.joints.mean(0)-[0, ANKLE, 0])+[0, rig.ankle, 0]-(joints[0]+joints[1])/2
    # Her feet stand as much farther apart than the Biped's as her hips are wider.
    wide = apart(joints)-rig.leg*apart(motion.joints); goals = []; low = np.zeros(len(hips))
    for side, joint, sign, (heel, tip) in zip(SIDES, joints, (-1, 1), rig.leg*motion.soles):
        points = soled(rig, side); at, turned = (0, hung(side+'Toes')), (turns[side+'Foot'], turns[side+'Toes'])
        def off(k, point):return at[k]+turned[k]@point
        on = np.clip((heel[:, 1]-tip[:, 1])/.04+1.25, 0, 1)[:, None]; mine = [off(*p) for p in points[-2:]]
        # What stands on the ground stays there: the toes, or the heel while they are up.
        goal = (heel-mine[0])*(1-on)+(tip-mine[1])*on+turned[0]@[sign*wide, 0, 0]*np.array([1, 0, 1])
        goal[:, 1] = np.minimum(heel, tip)[:, 1].clip(0)-np.min([off(*p)[:, 1] for p in points[:-2]], 0)
        goal += stood(np.array([goal+off(*p) for p in points[:-2]]), np.array([heel, tip])); goals.append(goal)
        # A stretched leg that does not come down to its foot lowers her.
        way = hips+joint-goal; low = np.maximum(low, way[:, 1]-np.sqrt((.9995*rig.leg)**2-(way[:, [0, 2]]**2).sum(1).clip(0, rig.leg**2*.9)))
    # Smoothly, but as they are at both ends, where another motion follows on.
    for how in (np.max, np.mean):low = np.array([how(low[f-k:f+k+1]) for f in range(len(low)) for k in [min(f, len(low)-1-f, FPS//10)]])
    hips[:, 1] -= low
    for side, joint, goal in zip(SIDES, joints, goals):bent(side+'UpperLeg', side+'LowerLeg', side+'Foot', hips+joint, lambda ankle: goal, [1., 0, 0])
    chest = hips+sum(hung(s) for s in ('spine', 'chest', 'upperChest')); shoulders = [chest+hung(s+'Shoulder')+hung(s+'UpperArm') for s in SIDES]; narrow = rig.leg*apart(motion.shoulders)-apart(shoulders)
    for side, shoulder, sign in zip(SIDES, shoulders, (-1, 1)):
        def beside(wrist):
            """As far from her middle as the Biped's, unless her arm is held out."""
            out = turns['upperChest']@[sign, 0., 0]; return wrist+out*narrow*(1-(units(wrist-shoulder)*out).sum(1).clip(0))[:, None]
        bent(side+'UpperArm', side+'LowerArm', side+'Hand', shoulder, beside, [0, -sign, 0])
        # A Biped's forearm never rolls; without a share of the hand's roll her wrist would be wrung.
        fore = turns[side+'LowerArm']; along = np.array([sign, 0., 0]); roll = twist_angle(from_matrix(fore.swapaxes(1, 2)@turns[side+'Hand']), along)
        turns[side+'LowerArm'] = fore@as_matrix(from_rotvec(along*roll[:, None]/2))
    out = {}
    for slot, turn in turns.items():
        q = from_matrix(turn if ABOVE[slot] is None else turns[ABOVE[slot]].swapaxes(1, 2)@turn); q[1:] *= np.cumprod(np.where((q[1:]*q[:-1]).sum(1) < 0, -1, 1))[:, None]; out[rig.slots[slot]] = q
    return Clip(out, hips)


def worlds(clip, rig):
    """Every node's matrix in each frame: (nodes, frames, 4, 4)."""
    frames = len(clip.hips); pose = np.array([n['position']+n['rotation']+n['scale'] for n in rig.rest], float)[:, None].repeat(frames, 1)
    for i, q in clip.turns.items():pose[i, :, 3:7] = q
    pose[rig.slots['hips'], :, :3] = clip.hips; return np.array([*posed(matrices(pose, range(len(rig.rest))), rig.rest).values()])
