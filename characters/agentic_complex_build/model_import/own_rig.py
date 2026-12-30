"""The rig of a model that borrows no character's: VRM's humanoid bones at the model's own joints, in the form skeleton.Fit gives a borrowed one."""
import functools

import numpy as np

from .bone_names import ABOVE, CENTRE, FINGERS
from .model import turned
from .skeleton import SIDES, Fit

# A plain figure in VRM 1.0's T-pose, in metres: Y up, facing +Z, x outward to either side. Motions are made for it; a model gives it her
# proportions, and it gives a model the places of the bones her file leaves out.
MIDDLE = {'hips': (0, .94, 0), 'spine': (0, 1.02, 0), 'chest': (0, 1.12, 0), 'upperChest': (0, 1.23, 0), 'neck': (0, 1.37, 0), 'head': (0, 1.45, 0), 'jaw': (0, 1.47, .03)}
SIDE = {'Shoulder': (.02, 1.365, 0), 'UpperArm': (.15, 1.34, 0), 'LowerArm': (.41, 1.34, 0), 'Hand': (.65, 1.34, 0), 'UpperLeg': (.09, .88, 0), 'LowerLeg': (.09, .48, 0),
        'Foot': (.09, .08, 0), 'Toes': (.09, .02, .1), 'Eye': (.03, 1.53, .08),
        'ThumbMetacarpal': (.68, 1.33, .02), 'ThumbProximal': (.71, 1.33, .05), 'ThumbDistal': (.735, 1.33, .075)}
for _finger, _z, *_reach in (('Index', .025, .745, .785, .81), ('Middle', 0, .75, .795, .82), ('Ring', -.02, .745, .785, .81), ('Little', -.04, .735, .765, .785)):
    SIDE.update({_finger+joint: (x, 1.34, _z) for joint, x in zip(('Proximal', 'Intermediate', 'Distal'), _reach)})
CROWN, TOE_TIP = 1.65, .17


def figure():
    """(nodes, slots) of the plain figure in rig axes, as skeleton.Fit takes a base's: every bone unturned."""
    places = {s: np.array(p, float) for s, p in MIDDLE.items()}
    for side, x in zip(SIDES, (-1, 1)):places.update({side+s: np.array(p, float)*(x, 1, 1) for s, p in SIDE.items()})
    nodes = [dict(index=0, parent=-1, path='rig/Root', source_id='0', position=[0., 0, 0], rotation=[0., 0, 0, 1], scale=[1., 1, 1])]; slots = {}
    for slot, above in {**ABOVE, 'jaw': 'head'}.items():
        i = slots[slot] = len(nodes); parent = nodes[slots[above] if above else 0]; local = places[slot]-(places[above] if above else 0)
        nodes.append(dict(index=i, parent=parent['index'], path=parent['path']+'/'+slot, source_id=str(i), position=local.tolist(), rotation=[0., 0, 0, 1], scale=[1., 1, 1]))
    return nodes, slots


class OwnRig(Fit):
    """height: the top of what her head carries, over the ground. leg: from the hip joint along the bones to the ankle, and ankle: its height, the
    mean of both sides; all in metres. The ground lies at origin[1] in the model. lacks: what her file has nothing for: 'gaze', 'fingers', 'toes'."""

    def __init__(self, model):
        has = model.humanoid.keys()
        self.lacks = [name for name, there in (('gaze', any(m.gaze.any() for m in model.meshes)), ('fingers', all(any(s+f in has for f in FINGERS) for s in SIDES)),
                                               ('toes', all(s+'Toes' in has for s in SIDES))) if not there]
        super().__init__(*figure(), model)
        def length(a, b):return np.mean([np.linalg.norm(self.at[s+a]-self.at[s+b]) for s in SIDES])
        self.leg = float(length('UpperLeg', 'LowerLeg')+length('LowerLeg', 'Foot')); self.ankle = float(np.mean([self.at[s+'Foot'][1] for s in SIDES]))

    @functools.cached_property
    def drawn(self):
        """Without what only a switch of the file shows, for the plain look has none."""
        off = {m for s in self.model.switches for m in s.shows}; return [m for m in super().drawn if m.material not in off]

    def held(self, slot):
        """The vertices she shows, in rig axes, that mostly turn with the bone of a slot."""
        mine = turned(self.model, slot); return np.concatenate([self.placed(m)[(m.weights*mine[m.joints]).sum(1) > .5] for m in self.drawn])

    def eyes(self):
        """The places of the eyes and of every other bone the file leaves out, but fingers, which keep the figure's."""
        at, plain = self.at, {s: self.old[i][:3, 3] for s, i in self.slots.items()}
        def between(slot, a, b):way = plain[b]-plain[a]; at[slot] = at[a]+(plain[slot]-plain[a])@way/(way@way)*(at[b]-at[a])
        for i, slot in enumerate(CENTRE):
            if slot not in at:between(slot, CENTRE[i-1], next(s for s in CENTRE[i:] if s in at))
        skull = self.held('head'); self.height = float(skull[:, 1].max() if len(skull) else at['head'][1]+self.scale*(CROWN-plain['head'][1]))
        # By the size of the head, for a small figure's is large.
        size = (self.height-at['head'][1])/(CROWN-plain['head'][1])
        for slot in ('jaw', 'leftEye', 'rightEye'):
            if slot not in at:at[slot] = at['head']+size*(plain[slot]-plain['head'])
        for side in SIDES:
            if side+'Shoulder' not in at:between(side+'Shoulder', 'neck', side+'UpperArm')
            if side+'Toes' in at or not len(foot := self.held(side+'Foot')):continue
            ankle = at[side+'Foot']; front = foot[:, 2].max(); tip = foot[foot[:, 2] >= front-.1*(front-ankle[2])].mean(0); ball = plain[side+'Toes']
            at[side+'Toes'] = ankle+(tip-ankle)*ball[2]/TOE_TIP; at[side+'Toes'][1] = self.scale*ball[1]
        super().eyes()
