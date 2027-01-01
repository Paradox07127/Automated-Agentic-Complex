"""A small flat figure of each of a character's motions, from the motion's own clips: the pose that tells it best, seen from the side that
shows it best, as the page draws it."""
import json
import logging

import numpy as np

from .mmd.rig_math import humanoid_ids, pack_humanoid
from .mmd.rotation import as_matrix, compose
from .secondary_fit import sample_clip

LOG = logging.getLogger(__name__)
JOINTS = ['hips', 'head'] + [side+part for side in ('left', 'right') for part in
                             ('UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot')]
AT = {name: i for i, name in enumerate(JOINTS)}
FRAMES, CLIPS = 24, 6
# Degrees she may be turned to be seen, and what a degree costs against joints that lie apart.
TURNS, TURN_COST, APART = (0, -35, 35, -65, 65), .009, .27
# The figure's proportions against hers: shoulders and hips drawn in, short legs, limbs ending past wrist and ankle.
SHOULDERS, HIPS, LEGS, PAST = .78, .62, .8, 1.12


class Rig:
    def __init__(self, root):
        nodes = json.loads((root/'actor/rig.json').read_text(encoding='utf-8'))['nodes']
        ids = humanoid_ids(pack_humanoid(root/'presentation.json'), [n['path'] for n in nodes])
        self.root, self.parent = root, [n['parent'] for n in nodes]
        self.rest = np.array([n['position']+n['rotation']+n['scale'] for n in nodes], float)
        line = set()
        for joint in JOINTS:
            at = ids[joint]
            while at >= 0:
                line.add(at)
                at = self.parent[at]
        self.nodes = sorted(line)
        self.column = {n: k for k, n in enumerate(self.nodes)}
        self.joints = [self.column[ids[joint]] for joint in JOINTS]
        toe = ids.get('leftToes')
        rest = self.places(self.rest[None, self.nodes])[0]
        self.height = rest[AT['head'], 1]-rest[AT['leftFoot'], 1]
        self.front = 1.
        if toe is not None:
            side = rest[AT['leftUpperLeg']]-rest[AT['rightUpperLeg']]
            offset = as_matrix(self.world_rotation(self.parent[toe]))@self.rest[toe, :3]
            self.front = 1. if np.cross(side, [0, 1, 0])@offset >= 0 else -1.
        stand = self.facing(rest[None])[0]
        for side in ('left', 'right'):
            shoulder, elbow, hand = (AT[side+part] for part in ('UpperArm', 'LowerArm', 'Hand'))
            upper, lower = (np.linalg.norm(stand[a]-stand[b]) for a, b in ((shoulder, elbow), (elbow, hand)))
            stand[elbow], stand[hand] = stand[shoulder]-[0, upper, 0], stand[shoulder]-[0, upper+lower, 0]
        self.stand = stand

    def world_rotation(self, node):
        q = np.array([0., 0, 0, 1])
        while node >= 0:
            q = compose(self.rest[node, 3:7], q)
            node = self.parent[node]
        return q

    def places(self, pose):
        """The joints' places (F, JOINTS, 3) of local TRS at self.nodes."""
        at, turn = np.zeros((*pose.shape[:2], 3)), as_matrix(pose[..., 3:7])*pose[..., None, 7:10]
        for k, node in enumerate(self.nodes):
            up = self.column.get(self.parent[node])
            if up is None:
                at[:, k] = pose[:, k, :3]
            else:
                at[:, k] = at[:, up]+np.einsum('fij,fj->fi', turn[:, up], pose[:, k, :3])
                turn[:, k] = turn[:, up]@turn[:, k]
        return at[:, self.joints]

    def facing(self, places):
        """places in heights of hers: to her left, up, and to her front, from under her hips."""
        side = places[:, AT['leftUpperArm']]-places[:, AT['rightUpperArm']]+places[:, AT['leftUpperLeg']]-places[:, AT['rightUpperLeg']]
        side[:, 1] = 0
        side /= np.maximum(np.linalg.norm(side, axis=1, keepdims=True), 1e-9)
        front = np.cross(side, [0, 1, 0])*self.front
        from_hips = places-places[:, [AT['hips']]]*[1, 0, 1]
        return np.stack([np.einsum('fji,fi->fj', from_hips, side), from_hips[..., 1], np.einsum('fji,fi->fj', from_hips, front)], -1)/self.height

    def sample(self, name):
        read = lambda clip: json.loads((self.root/'actor/clips'/(clip+'.json')).read_text(encoding='utf-8'))
        clip = read(name)
        times = np.linspace(0, clip['length'], FRAMES)
        if clip.get('source_time_range'):
            times, clip = times+clip['source_time_range'][0], read(clip['source_clip_name'])
        return self.facing(self.places(sample_clip(self.root, clip, self.rest, times, self.nodes).astype(float)))

    def telling(self, clips):
        """The pose of clips farthest from standing, one she stays near rather than passes; None when no clip can be read."""
        best, read = None, 0
        for name in clips:
            try:
                places = self.sample(name)
            except ValueError:  # a clip of keys that this sampler does not read
                continue
            except FileNotFoundError as error:
                LOG.warning('no figure from the clip %s: %s', name, error)
                continue
            read += 1
            limbs = (places-places[:, [0]]).reshape(FRAMES, -1)
            far = np.linalg.norm(limbs-(self.stand-self.stand[0]).ravel(), axis=1)
            passing = np.linalg.norm(limbs[:, None]-limbs[None], axis=2).mean(1)
            raised = np.maximum(places[:, [AT['leftHand'], AT['rightHand']], 1].max(1)-places[:, AT['head'], 1]+.1, 0)
            score = far-.6*passing+raised
            frame = int(np.argmax(score))
            if best is None or score[frame] > best[0]:
                best = score[frame], places[frame]
            if read == CLIPS:
                break
        return None if best is None else best[1]


def turned(pose, degrees):
    a = np.deg2rad(degrees)
    x, y, z = pose.T
    return np.stack([x*np.cos(a)+z*np.sin(a), y, z*np.cos(a)-x*np.sin(a)], 1)


def seen(pose):
    """pose from the turn at which her joints lie farthest apart."""
    def apart(degrees):
        flat = turned(pose, degrees)[:, :2]
        return np.minimum(np.linalg.norm(flat[:, None]-flat[None], axis=2), APART).sum()-abs(degrees)*TURN_COST
    return turned(pose, max(TURNS, key=apart))


def parts(pose):
    """[[kind, x, y, x, y, ...]] back to front, in thousandths of her height, y up; a limb starts at the trunk."""
    at = lambda name: pose[AT[name]]
    neck, hips = (at('leftUpperArm')+at('rightUpperArm'))/2, (at('leftUpperLeg')+at('rightUpperLeg'))/2
    middle, found, trunk = (neck+hips)[2]/2, [], {}
    for side in ('left', 'right'):
        shoulder = trunk[side+'Arm'] = neck+(at(side+'UpperArm')-neck)*SHOULDERS
        elbow = shoulder+at(side+'LowerArm')-at(side+'UpperArm')
        hand = elbow+(at(side+'Hand')-at(side+'LowerArm'))*PAST
        found.append(((elbow[2]+2*hand[2])/3-middle, 'arm', [shoulder, elbow, hand]))
        hip = trunk[side+'Leg'] = hips+(at(side+'UpperLeg')-hips)*HIPS
        knee = hip+(at(side+'LowerLeg')-at(side+'UpperLeg'))*LEGS
        foot = knee+(at(side+'Foot')-at(side+'LowerLeg'))*LEGS*PAST
        # A raised knee is in front of the trunk.
        found.append(((2*knee[2]+foot[2])/3-hips[2]-.02+(.09 if knee[1] > hips[1]-.09 else 0), 'leg', [hip, knee, foot]))
    found.append((0, 'trunk', [trunk[k] for k in ('leftArm', 'rightArm', 'rightLeg', 'leftLeg')]))
    found.append((.03, 'head', [neck+(at('head')-neck)*.95+[0, .085, 0]]))
    return [[kind, *(round(float(v)*1000) for point in points for v in point[:2])] for _, kind, points in sorted(found, key=lambda e: e[0])]


def seated(root):
    """{argument of a seat action, None for just sitting: the clip she sits in}."""
    file = root/'interaction/affordance-uses.json'
    uses = json.loads(file.read_text(encoding='utf-8'))['uses'] if file.is_file() else []
    return {name: clip for use in uses if use['surface'] == 'seat'
            for name, clip in [(None, use['loop']), *((v['id'], v['clip']) for v in use.get('variants', []))]}


def figures(root, actions):
    """{action id: its parts} of the actions with a clip that can be read."""
    rig, seats, out = Rig(root), seated(root), {}
    for action in actions:
        if action.get('command') == 'seat':
            clips = [seats[action.get('argument')]] if action.get('argument') in seats else []
        else:
            clips = [*(action.get('clips') or []), *(action.get('required_clips') or [])]
        pose = rig.telling(clips)
        if pose is not None:
            out[action['id']] = parts(seen(pose))
    return out
