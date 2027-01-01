"""The base's rig in the model's proportions; nodes and rest rotations stay, so every clip and table that names a node still holds."""
import functools
import re

import numpy as np

from ..common import need
from ..mmd.rig_math import units
from ..mmd.rotation import as_matrix, from_matrix
from . import parts
from .model import REQUIRED, bad_model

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
# The names of the other bones a clip poses that the body needs: the biped's own with its twist bones, the foot helpers of the leg
# solver and the roots.
HELPERS = re.compile(r'Bip001(?:[ _].*)?|.*_ty_(?:plus|minus)|(?:.*_)?Root')
# The bones that spread a limb's twist, the game's and a file's.
TWIST = re.compile('twist|捩|捻|扭', re.I)
# How far along the forearm its skin turns with the forearm and with the game's two twist bones, which hold a third and two thirds of the
# wrist's twist.
TWISTS = np.array([0., .5, 1.])
# Bones of the base's names are its own where the middle one leads on within this many degrees of the base's.
ALIKE = 3.
# A chain of other names is one of the base's cut finer where it starts this near it, in metres of the base, and its middle bone lies this share
# of its way from the start off it.
ALONG = .005, .12
# The share of the bones a file's bodies move that must be the base's, for its cloth to take their place: springs for the rest hang worse than the bodies.
COPIED = .5
# The source id of the model's bone 0; the game's own are random 64-bit numbers.
OWN_IDS = 1000


def swing(a, b):
    """The smallest rotation that turns direction a to b. Not rig_math's: near half a turn the two take different axes."""
    a, b = units(a), units(b); v, c = np.cross(a, b), a@b
    if c < -.9999:axis = units(np.cross(a, np.eye(3)[np.argmin(abs(a))])); return 2*np.outer(axis, axis)-np.eye(3)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]]); return np.eye(3)+k+k@k/(1+c)


def matrix(rotation, position):
    out = np.eye(4); out[:3, :3], out[:3, 3] = rotation, position; return out


def summed(nodes, weights):
    """Rows of (nodes, weights) with each node once: its first place holds the whole, the others nothing."""
    same = nodes[:, :, None] == nodes[:, None]; first = same.argmax(2) == np.arange(nodes.shape[1])
    return nodes, np.where(first, (same*weights[:, None]).sum(2), 0).astype(weights.dtype)


def world(nodes):
    """Each node's rest matrix, nodes with a parent before its children."""
    out = []
    for n in nodes:
        local = matrix(as_matrix(np.array(n['rotation'], float))*np.array(n['scale'], float), n['position'])
        out.append(local if n['parent'] < 0 else out[n['parent']]@local)
    return np.array(out)


class Fit:
    """slots: humanoid slot -> node index. scale: the model's legs over the base's. origin: the place in the model, in rig axes, that comes to
    the rig's. heads: each model bone's place in rig axes. rest: the new node records. bind: each node's matrix as the model's mesh is bound to
    it, in rig axes. own: model bone -> its own node, after the base's in rest and bind. hold: the first own bone of a spring that starts at a
    body bone -> the node at the body bone's place it hangs from, for the solver turns the node that holds a chain. twists: for each forearm of
    a model with twist bones there, (them, its place, its way over its length squared, the nodes at TWISTS, the hand's). game: model bone -> the
    base's node it is, for clothes and hair made on the base's own skeleton; they follow its clips and its cloth. follows: `game` and
    the chains cut finer than the base's, each bone with the node that turns the stretch it lies on. blends: a bone of a chain cut finer -> the
    neighbour of its node and the share of it that turns with that, for the base's own skin goes half with each at a joint. copies: `follows` of a model with a Rigid, which has none, where it has enough of the base's: its bones keep nodes of their own for
    its bodies to move, and take these nodes' places where the bodies rest. face: the nodes that move
    the face, which none is."""

    def __init__(self, nodes, slots, model, face=()):
        self.nodes, self.slots, self.model = nodes, slots, model
        self.old = world(nodes); self.heads = np.array([b.head for b in model.bones])@RIG
        self.at = {slot: self.heads[i] for slot, i in model.humanoid.items() if slot in slots}
        legs = [self.at[s+'UpperLeg'][1] for s in SIDES], [self.old[slots[s+'UpperLeg']][1, 3] for s in SIDES]
        floor = self.floor(); self.scale = (np.mean(legs[0])-floor)/np.mean(legs[1])
        # A figure or a giant: a file whose unit was read wrong.
        if not .15 <= self.scale <= 4:raise bad_model('proportions', round(float(self.scale), 3))
        # A file may hold her away from its origin; the rig turns about it.
        thighs = [np.mean(t, 0) for t in ([self.at[s+'UpperLeg'] for s in SIDES], [self.old[slots[s+'UpperLeg']][:3, 3] for s in SIDES])]
        self.origin = thighs[0]-self.scale*thighs[1]; self.origin[1] = floor; self.heads -= self.origin
        for slot in self.at:self.at[slot] = self.heads[model.humanoid[slot]]
        for a, b in POINTS_AT.items():
            if a in self.at and b in self.at and np.linalg.norm(self.at[b]-self.at[a]) < 1e-3:
                if b in REQUIRED:raise bad_model('proportions', a)
                # A finger without a length has no way to point.
                del self.at[b]; del model.humanoid[b]; model.left_out.append('damaged:'+b)
        self.game = self.follows = self.copies = {}; self.blends = {}; self.eyes(); self.place(); still = self.kept(); still[[*face]] = True; self.game = self.alike(still)
        if self.game:
            self.place(); led = {**self.along(still), **self.game}
            if not model.rigid:self.follows = led
            elif np.mean([b in led for b in {r['bone'] for r in model.rigid.bodies if r['mode'] and r['bone'] >= 0}-{*model.humanoid.values()}] or [0]) >= COPIED:self.copies = led
            else:self.game, self.blends = {}, {}; self.place()
        self.twists = [*self.twisting()]; self.append()

    @functools.cached_property
    def stood(self):
        """world() of `rest` once every node is appended."""
        return world(self.rest)

    @functools.cached_property
    def wardrobe(self):
        """The meshes she is ever drawn with, by a switch of the file too."""
        return [self.model.meshes[d.mesh] for d in parts.decide(self.model)]

    @functools.cached_property
    def drawn(self):
        """The meshes she stands in: without what only a switch of the file shows, which is off at first."""
        off = {m for s in self.model.switches for m in s.shows}; return [m for m in self.wardrobe if m.material not in off]

    def floor(self):
        """The height the model stands at: its feet's lowest point that is seen, for a train or a tail may hang lower."""
        feet = {self.model.humanoid[s+f] for s in SIDES for f in ('Foot', 'Toes') if s+f in self.model.humanoid}
        for b, bone in enumerate(self.model.bones):
            if bone.parent in feet:feet.add(b)
        feet = [*feet]; held = [m.positions[(m.weights*np.isin(m.joints, feet)).sum(1) > .5, 1] for m in self.drawn]
        return float(np.concatenate(held).min()) if sum(map(len, held)) else min(float(m.positions[:, 1].min()) for m in self.drawn)

    def placed(self, mesh):
        """A model mesh's vertices in rig axes, standing at the rig's origin."""
        return mesh.positions@RIG-self.origin

    def eyes(self):
        """The eyes' places, from which the player tells where the face looks: the middle of the model's irises, for some rigs turn the eyes about
        the middle of the skull."""
        seen = [self.placed(m)[m.gaze > 5e-4] for m in self.drawn if (m.gaze > 5e-4).any()]; points = np.concatenate([np.empty((0, 3)), *seen])
        for side, slot in zip((-1, 1), ('leftEye', 'rightEye')):
            if slot not in self.slots:continue
            mine = points[(points[:, 0]-self.at['head'][0])*side > 0]
            if len(mine):self.at[slot] = mine.mean(0)
            elif slot not in self.at:self.at[slot] = self.at['head']+self.scale*(self.old[self.slots[slot]][:3, 3]-self.old[self.slots['head']][:3, 3])

    def place(self):
        slot_of = {i: s for s, i in self.slots.items() if s in self.at}; mine = {n: b for b, n in self.game.items()}
        middle = np.mean([self.old[self.slots[s+'UpperLeg']][:3, 3] for s in SIDES], 0)
        # Any place serves as the hips' node: the base's own, above the middle of the thighs, keeps how a hip turn carries the legs.
        hips = self.slots['hips']; thighs = (self.at['leftUpperLeg']+self.at['rightUpperLeg'])/2
        self.at['hips'] = thighs+self.scale*(self.old[hips][:3, 3]-middle)
        self.bind, self.rest, stretch = np.empty_like(self.old), [], {}
        for i, n in enumerate(self.nodes):
            slot, p = slot_of.get(i), n['parent']; local = np.array(n['position'], float)
            parent = self.bind[p] if p >= 0 else np.eye(4)
            rotation = parent[:3, :3]@as_matrix(np.array(n['rotation'], float))*np.array(n['scale'], float)
            if slot is not None:
                position = self.at[slot]; local = np.linalg.solve(parent[:3, :3], position-parent[:3, 3])
                if slot in UPRIGHT:rotation = self.old[i][:3, :3]
                elif (child := POINTS_AT.get(slot)) in self.at and child in self.slots:
                    ahead = np.linalg.solve(self.old[i], self.old[self.slots[child]][:, 3])[:3]; wanted = self.at[child]-position
                    rotation = swing(rotation@ahead, wanted)@rotation; stretch[i] = np.linalg.norm(wanted)/max(np.linalg.norm(rotation@ahead), 1e-6)
            elif i in mine:position = self.heads[mine[i]]; local = np.linalg.solve(parent[:3, :3], position-parent[:3, 3])
            else:
                # A twist bone lies along its limb.
                local = local*stretch.get(p, self.scale); position = parent[:3, :3]@local+parent[:3, 3]
                if p in stretch:stretch[i] = stretch[p]
            self.bind[i] = matrix(rotation, position); self.rest.append(dict(n, position=[float(v) for v in local]))

    def alike(self, still):
        """`game`, empty for a model that was not made on the base's skeleton. still: the nodes of the body and the face."""
        def once(names):
            held = {}
            for i, name in names:held.setdefault(name, []).append(i)
            return {name: i[0] for name, i in held.items() if len(i) == 1}
        body = set(self.model.humanoid.values()); nodes = once((n['index'], n['path'].rsplit('/', 1)[-1]) for n in self.nodes)
        out = {b: nodes[name] for name, b in once((b, bone.name) for b, bone in enumerate(self.model.bones)).items() if name in nodes and b not in body and not still[nodes[name]]}
        bone = {n: b for b, n in out.items()}; off = []
        for b, n in out.items():
            if (above := bone.get(self.nodes[n]['parent'])) is None:continue
            u, v = self.heads[b]-self.heads[above], self.bind[n][:3, 3]-self.bind[self.nodes[n]['parent']][:3, 3]
            if min(size := (np.linalg.norm(u), np.linalg.norm(v))) > 1e-3:off.append(np.degrees(np.arccos(np.clip(u@v/size[0]/size[1], -1, 1))))
        return out if off and np.median(off) < ALIKE else {}

    def along(self, still):
        """The bones of `follows` that are not in `game`; fills `blends`."""
        ends = np.array([(n['parent'], n['index']) for n in self.nodes if n['parent'] >= 0 and not still[n['index']] and not still[n['parent']]]); out = {}
        above = {end: node for node, end in ends.tolist()}; start = self.bind[ends[:, 0], :3, 3]; way = self.bind[ends[:, 1], :3, 3]-start; body = set(self.model.humanoid.values())
        for s in self.model.springs:
            bones = [b for b in s.bones if b not in body]
            if len(bones) < 2 or self.game.keys() >= {*bones}:continue
            p = self.heads[bones][:, None]-start; share = ((p*way).sum(2)/np.maximum((way**2).sum(1), 1e-12)).clip(0, 1); off = np.linalg.norm(p-share[..., None]*way, axis=2)
            far = np.linalg.norm(self.heads[bones]-self.heads[bones[0]], axis=1); near = off.min(1)
            if near[0] < ALONG[0]*self.scale and np.median(near[1:]/np.maximum(far[1:], 1e-3)) < ALONG[1]:
                stretch = off.argmin(1); share = share[np.arange(len(bones)), stretch]
                # A tip past the last joint does not cut a stretch.
                if not any(b not in self.game and .05 < v < .95 for b, v in zip(bones, share)):continue
                for b, (node, end), v in zip(bones, ends[stretch].tolist(), share.tolist()):
                    if b in self.game and self.game[b] != node:node, v = self.game[b], 0.
                    out[b] = node; beside = above.get(node) if v < .5 else end if end in above.values() else None
                    if beside is not None:self.blends[b] = beside, abs(v-.5)
        return out

    def twisting(self):
        """The rows of `twists`."""
        model = self.model; body = set(model.humanoid.values()); swung = {b for s in model.springs for b in s.bones}; own = {}
        for b, bone in enumerate(model.bones):
            limb = b
            while limb >= 0 and limb not in body:limb = model.bones[limb].parent
            if limb != b and b not in swung and TWIST.search(bone.name):own.setdefault(limb, []).append(b)
        for side in SIDES:
            bone, root, line = model.humanoid[side+'LowerArm'], self.slots[side+'LowerArm'], []
            for i, n in enumerate(self.nodes):
                if n['parent'] in {root, *line} and TWIST.search(name := n['path'].rsplit('/', 1)[-1]) and HELPERS.fullmatch(name):line.append(i)
            if bone not in own or len(line) < 2:continue
            start = self.at[side+'LowerArm']; way = self.at[side+'Hand']-start; way = way/(way@way)
            yield own[bone], start, way, np.array([root, *sorted(line, key=lambda i: (self.bind[i][:3, 3]-start)@way)[-2:]]), self.slots[side+'Hand']

    def beside(self, b, start, way, nodes):
        """The one of a forearm's nodes whose place on it is nearest to the model's bone."""
        return int(nodes[abs(TWISTS-(self.heads[b]-start)@way).argmin()])

    def loose(self, spring):
        """[(k, bone k of the spring, the next)] of its own stretch: what lies after the last bone that follows the base, unless that is but the tip."""
        bones = spring.bones; held = [k for k, b in enumerate(bones) if b in self.follows or b in self.copies]; first = held[-1] if held else 0
        return [] if held and first >= len(bones)-2 else [*zip(range(first, len(bones)), bones[first:], bones[first+1:])]

    def append(self):
        """Give a node to each bone that is no body bone, moves vertices, leads to one that does or swings with one, and hangs from the body."""
        model = self.model; body = set(model.humanoid.values()); needed = np.zeros(len(model.bones), bool); above = {b for bones, *_ in self.twists for b in bones}; carrier = self.carriers({}); self.own, self.hold = {}, {}
        for b in model.humanoid.values():
            while b >= 0:above.add(b); b = model.bones[b].parent
        for m in model.meshes:needed[np.unique(m.joints[m.weights > 0])] = True
        while True:
            for b in range(len(model.bones)-1, -1, -1):
                if needed[b] and model.bones[b].parent >= 0:needed[model.bones[b].parent] = True
            short = [s for s in model.springs if needed[s.bones[:-1]].any() and not needed[s.bones].all()]
            # A constrained bone turns by its source's node.
            sources = [c.source for c in model.constraints if needed[c.bone] and not needed[c.source]]
            if not short and not sources:break
            for s in short:needed[s.bones] = True
            needed[sources] = True
        swinging = {(a, b) for s in model.springs if needed[s.bones[:-1]].any() for _, a, b in self.loose(s)}
        for b, bone in enumerate(model.bones):
            if not needed[b] or b in body or b in above:continue
            if b in self.follows:self.own[b] = self.follows[b]; continue
            parent = self.own.get(bone.parent, int(carrier[bone.parent]) if bone.parent >= 0 else self.slots['hips'])
            for bones, *beside, _ in self.twists:
                if bone.parent in bones:parent = self.beside(b, *beside)
            if (bone.parent not in self.own or bone.parent in self.follows or bone.parent in self.copies) and (bone.parent, b) in swinging:
                parent = self.hold[b] = self.node(parent, 'model_hold_%d' % b, OWN_IDS+len(model.bones)+b, self.heads[bone.parent])
            # The cloth solver finds a node by the last part of its path.
            self.own[b] = self.node(parent, 'model_%d_%s' % (b, bone.name.replace('/', '_')), OWN_IDS+b, self.heads[b])

    def node(self, parent, name, source, place):
        """Append a node at `place` in rig axes, unturned in the bind pose; returns its index."""
        at = matrix(np.eye(3), place); local = np.linalg.inv(self.bind[parent])@at; i = len(self.rest)
        # A mirrored parent leaves a mirror, which the scale's sign holds.
        size = np.linalg.norm(local[:3, :3], axis=0)*np.sign(np.linalg.det(local[:3, :3])); turn = local[:3, :3]/size
        need(np.allclose(turn.T@turn, np.eye(3), atol=1e-4), 'unsupported_base:shear:'+self.rest[parent]['path'].rsplit('/', 1)[-1])
        self.rest.append(dict(index=i, parent=parent, path=self.rest[parent]['path']+'/'+name, source_id=str(source), gltf_node_index=i, position=local[:3, 3].tolist(),
                              rotation=from_matrix(turn).tolist(), scale=size.tolist()))
        self.bind = np.concatenate([self.bind, at[None]]); return i

    def carriers(self, own=None):
        """Each model bone's rig node: a body bone's slot, another's own node or its nearest ancestor's. The eyes stay with the head."""
        node = {**{b: self.slots[s] for s, b in self.model.humanoid.items() if s in self.slots and not s.endswith('Eye')},
                **{b: self.slots['head'] for s, b in self.model.humanoid.items() if s.endswith('Eye')}, **(self.own if own is None else own)}; out = []
        for bones, start, way, nodes, _ in self.twists:node.update((b, self.beside(b, start, way, nodes)) for b in bones)
        for i, bone in enumerate(self.model.bones):out.append(node.get(i, out[bone.parent] if bone.parent >= 0 else self.slots['hips']))
        return np.array(out)

    def bound(self, mesh):
        """(rig nodes, weights) of the mesh's vertices. What a twist bone holds goes to the base's forearm and its twist bones by where the vertex lies."""
        nodes, weights = self.carriers()[mesh.joints], np.where(np.isin(mesh.joints, [b for bones, *_ in self.twists for b in bones]), 0, mesh.weights); blends = {b: v for b, v in self.blends.items() if b in self.own and b in self.follows}
        if blends:
            other, share = np.arange(len(self.model.bones)), np.zeros(len(self.model.bones), np.float32)
            for b, (node, v) in blends.items():other[b], share[b] = node, v
            part = weights*share[mesh.joints]; nodes, weights = summed(np.concatenate([nodes, other[mesh.joints]], 1), np.concatenate([weights-part, part], 1))
        for bones, start, way, ends, _ in self.twists:
            mine = np.isin(mesh.joints, bones); total = np.where(mine, mesh.weights, 0).sum(1)
            if not total.any():continue
            along = ((self.placed(mesh)-start)@way).clip(0, 1); k = (along >= TWISTS[1]).astype(int); share = (along-TWISTS[k])/(TWISTS[k+1]-TWISTS[k])
            nodes, weights = summed(np.column_stack([nodes, ends[k], ends[k+1]]), np.column_stack([weights, total*(1-share), total*share]))
        if weights.shape[1] > 4:
            most = np.argsort(-weights, axis=1, kind='stable')[:, :4]; nodes, weights = np.take_along_axis(nodes, most, 1), np.take_along_axis(weights, most, 1); weights = weights/weights.sum(1, keepdims=True)
        return nodes, weights

    def kept(self, copied=True):
        """The nodes whose curves a clip keeps: the body's, those of `follows` and, but where `copied` is false, `copies`, and their ancestors."""
        led = {**self.follows, **(self.copies if copied else {})}; keep = np.zeros(len(self.nodes), bool); body = {*self.slots.values(), *led.values(), *(n for b, (n, _) in self.blends.items() if b in led)}
        for i, n in enumerate(self.nodes):
            if i in body or HELPERS.fullmatch(n['path'].rsplit('/', 1)[-1]):
                while i >= 0 and not keep[i]:keep[i] = True; i = self.nodes[i]['parent']
        return keep
