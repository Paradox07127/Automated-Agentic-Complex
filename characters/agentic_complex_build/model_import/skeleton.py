"""The base character's rig in the model's proportions.

The rig keeps its nodes and their rest rotations, so every clip's rotations, light, sphere and table that names a node still
hold; only the places of its bones move to the model's. A clip poses it as it poses the base character, and the model's mesh is bound
to where its own limbs point (`bind`). What a clip moves (the hips, a few helpers) moves by the ratio of the legs."""
import numpy as np

from ..motion_import.gltf import _quat_matrix
from .model import bad_model

# Model axes -> the rig's: Y up, facing +Z, her left at -X. A mirror.
RIG = np.diag([-1., 1, 1])
SIDES = ('left', 'right')
FINGERS = ('Index', 'Middle', 'Ring', 'Little')
# The bone each limb bone points at: it is bound along the model's own limb. The torso, the feet and the head keep the rig's
# upright rest, so the model stands the way it was made.
POINTS_AT = {}
for _s in SIDES:
    POINTS_AT.update({_s+'UpperArm': _s+'LowerArm', _s+'LowerArm': _s+'Hand', _s+'Hand': _s+'MiddleProximal', _s+'UpperLeg': _s+'LowerLeg',
                      _s+'LowerLeg': _s+'Foot', _s+'ThumbMetacarpal': _s+'ThumbProximal', _s+'ThumbProximal': _s+'ThumbDistal'})
    for _f in FINGERS:POINTS_AT.update({_s+_f+'Proximal': _s+_f+'Intermediate', _s+_f+'Intermediate': _s+_f+'Distal'})
UPRIGHT = ('hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftFoot', 'rightFoot', 'leftToes', 'rightToes')
# The other bones a clip poses that the body needs: the twist bones and the foot helpers of the leg solver.
HELPERS = ('Twist', '_ty_', 'Bip001', 'Root')


def unit(v):
    return v/max(np.linalg.norm(v), 1e-9)


def swing(a, b):
    """The smallest rotation that turns direction a to b."""
    a, b = unit(a), unit(b); v, c = np.cross(a, b), a@b
    if c < -.9999:axis = unit(np.cross(a, np.eye(3)[np.argmin(abs(a))])); return 2*np.outer(axis, axis)-np.eye(3)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]]); return np.eye(3)+k+k@k/(1+c)


def matrix(rotation, position):
    out = np.eye(4); out[:3, :3], out[:3, 3] = rotation, position; return out


def world(nodes):
    """Each node's rest matrix, nodes with a parent before its children."""
    out = []
    for n in nodes:
        local = matrix(_quat_matrix(np.array(n['rotation'], float))*np.array(n['scale'], float), n['position'])
        out.append(local if n['parent'] < 0 else out[n['parent']]@local)
    return np.array(out)


class Fit:
    """`nodes`: the rig's node records (rig.json); `slots`: humanoid slot -> node index; `model`: the Model.

    scale: the model's legs over the base's.  origin: the place in the model, in rig axes, that comes to the rig's.  heads: each model bone's place in rig axes.  rest: the new node records.
    bind: each node's matrix as the model's mesh is bound to it, in rig axes."""

    def __init__(self, nodes, slots, model):
        self.nodes, self.slots, self.model = nodes, slots, model
        self.old = world(nodes); self.heads = np.array([b.head for b in model.bones])@RIG
        self.at = {slot: self.heads[i] for slot, i in model.humanoid.items() if slot in slots}
        legs = [self.at[s+'UpperLeg'][1] for s in SIDES], [self.old[slots[s+'UpperLeg']][1, 3] for s in SIDES]
        floor = min(float(m.positions[:, 1].min()) for m in model.meshes); self.scale = (np.mean(legs[0])-floor)/np.mean(legs[1])
        # The interaction retarget refuses more too (interaction_motion.retarget).
        if not .4 <= self.scale <= 2.5:raise bad_model('proportions', round(float(self.scale), 3))
        # A file may hold her away from its origin; the rig turns about it.
        thighs = [np.mean(t, 0) for t in ([self.at[s+'UpperLeg'] for s in SIDES], [self.old[slots[s+'UpperLeg']][:3, 3] for s in SIDES])]
        self.origin = thighs[0]-self.scale*thighs[1]; self.origin[1] = floor; self.heads -= self.origin
        for slot in self.at:self.at[slot] = self.heads[model.humanoid[slot]]
        self.eyes(); self.place()

    def placed(self, mesh):
        """A model mesh's vertices in rig axes, standing at the rig's origin."""
        return mesh.positions@RIG-self.origin

    def eyes(self):
        """The eyes' places, from which the player tells where the face looks: the middle of the model's irises, for some rigs turn the eyes
        about the middle of the skull; else its eye bones, else the base's own scaled with the head."""
        seen = [self.placed(m)[m.gaze > 5e-4] for m in self.model.meshes if (m.gaze > 5e-4).any()]; points = np.concatenate([np.empty((0, 3)), *seen])
        for side, slot in zip((-1, 1), ('leftEye', 'rightEye')):
            if slot not in self.slots:continue
            mine = points[points[:, 0]*side > 0]
            if len(mine):self.at[slot] = mine.mean(0)
            elif slot not in self.at:self.at[slot] = self.at['head']+self.scale*(self.old[self.slots[slot]][:3, 3]-self.old[self.slots['head']][:3, 3])

    def place(self):
        slot_of = {i: s for s, i in self.slots.items() if s in self.at}
        middle = np.mean([self.old[self.slots[s+'UpperLeg']][:3, 3] for s in SIDES], 0)
        # Any place serves as the hips' node: the base's own, above the middle of the thighs, keeps how a hip turn carries the legs.
        hips = self.slots['hips']; thighs = (self.at['leftUpperLeg']+self.at['rightUpperLeg'])/2
        self.at['hips'] = thighs+self.scale*(self.old[hips][:3, 3]-middle)
        self.bind, self.rest, stretch = np.empty_like(self.old), [], {}
        for i, n in enumerate(self.nodes):
            slot, p = slot_of.get(i), n['parent']; local = np.array(n['position'], float)
            parent = self.bind[p] if p >= 0 else np.eye(4)
            rotation = parent[:3, :3]@_quat_matrix(np.array(n['rotation'], float))*np.array(n['scale'], float)
            if slot is not None:
                position = self.at[slot]; local = np.linalg.solve(parent[:3, :3], position-parent[:3, 3])
                if slot in UPRIGHT:rotation = self.old[i][:3, :3]
                elif (child := POINTS_AT.get(slot)) in self.at and child in self.slots:
                    ahead = np.linalg.solve(self.old[i], self.old[self.slots[child]][:, 3])[:3]; wanted = self.at[child]-position
                    rotation = swing(rotation@ahead, wanted)@rotation; stretch[i] = np.linalg.norm(wanted)/max(np.linalg.norm(ahead), 1e-6)
            else:
                # A twist bone lies along its limb.
                local = local*stretch.get(p, self.scale); position = parent[:3, :3]@local+parent[:3, 3]
                if p in stretch:stretch[i] = stretch[p]
            self.bind[i] = matrix(rotation, position); self.rest.append(dict(n, position=[float(v) for v in local]))

    def carriers(self):
        """Each model bone's rig node: its own when it is humanoid, else its nearest humanoid ancestor's; the hips' for a bone above them.
        The eyes stay with the head."""
        node = {b: self.slots[s] for s, b in self.model.humanoid.items() if s in self.slots and not s.endswith('Eye')}; out = []
        for i, bone in enumerate(self.model.bones):out.append(node.get(i, out[bone.parent] if bone.parent >= 0 else self.slots['hips']))
        return np.array(out)

    def kept(self):
        """The nodes whose curves a clip keeps: the body's and their ancestors, not the base's own hair, cloth, face and props."""
        keep = np.zeros(len(self.nodes), bool); body = set(self.slots.values())
        for i, n in enumerate(self.nodes):
            if i in body or any(h in n['path'].rsplit('/', 1)[-1] for h in HELPERS):
                while i >= 0 and not keep[i]:keep[i] = True; i = self.nodes[i]['parent']
        return keep
