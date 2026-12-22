"""The model's expressions, blinking and gaze on the base's face bones and controls.

The renderer adds each control's bone moves, times its weight, to the face's rest (private/renderer/core/src/face.cpp). So the base's face
bones are laid out anew over the vertices the model's shape keys move, each is fitted a move per expression, and the base's controls, whose
names its clips and moods use, get the moves of the expression that stands for them (face_map.json)."""
from itertools import combinations
import json
from pathlib import Path
import re

import numpy as np

from character_library import read_json
from ..motion_import.gltf import _quat_matrix
from .model import GAZE
from .skeleton import RIG, matrix

MAP = json.loads(Path(__file__).with_name('face_map.json').read_text(encoding='utf-8'))
CONTROLS, PROFILES = 'animation/original-face-controls.json', 'animation/emotion-profiles.json'
CONTROL = re.compile(r'(brow|eye|mouth)_(.+?)(?:_([LRM]))?_ctrl')
VOWELS = tuple(MAP['vowels'].values())
BLINKS = 'blinkLeft', 'blinkRight'
EYES = 'leftEye', 'rightEye'
MOODS = 'happy', 'angry', 'sad', 'relaxed', 'surprised'
NAMES = VOWELS+BLINKS+MOODS
# How far the player turns the eyes, in degrees, and the control's weight there (gaze.cpp, face_driver.cpp).
REACH = dict(lookLeft=(35, .65), lookRight=(35, .65), lookUp=(25, .25), lookDown=(30, .6))
# How far VRM turns the eyes, as Look has it, for a file that does not say: by the eye bones, by the expressions.
TURN = {True: (90., 10.), False: (90., 1.)}
# A move under this is none, in metres.
STILL = 5e-5
# An expression as far from the model's as this, in metres, is named in the report: 95 of 100 vertices, and the farthest of a blink or a vowel.
MOST, FARTHEST = 1.5e-3, 4e-3
# A mood that closes the eyes this far does not blink.
CLOSED = .5
# The controls that close both eyes, and the families of a vowel's.
LIDS = 'eye_thinkcloseeyes_a_L_ctrl', 'eye_thinkcloseeyes_a_R_ctrl'
VOWEL = re.compile('([aiueo])_(?:normal|happy|sad|surprised|angry)')
# The bones a vertex is fitted to before the best three are kept.
NEAR = 8
# The most vertices the bones are laid out over; the others are bound to them after.
MANY = 4000
# The most numbers the moves of a batch of vertices on every bone take at once.
BATCH = 1 << 21


def turns(angles):
    """(..., 3, 3) rotations of the renderer's Euler angles in degrees (maya_rotation, face.cpp)."""
    x, y, z = np.moveaxis(np.radians(angles)*(1, -1, -1), -1, 0); (a, b), (c, d), (e, f) = ((np.cos(v), np.sin(v)) for v in (x, y, z))
    return np.stack([np.stack(r, -1) for r in ((e*c, e*d*b-f*a, e*d*a+f*b), (f*c, f*d*b+e*a, f*d*a-e*b), (-d, c*b, c*a))], -2)


def angles(r):
    """turns() back."""
    return np.degrees(np.stack([np.arctan2(r[..., 2, 1], r[..., 2, 2]), np.arcsin(np.clip(r[..., 2, 0], -1, 1)), -np.arctan2(r[..., 1, 0], r[..., 0, 0])], -1))


def moved(p, centre, move):
    """(e, n, 3): how far each of the bone's e moves (positions, angles, scales less 1) at `centre` takes the points p."""
    t, a, s = move; y = p-centre; return y@(turns(a)*(1+s[:, None])).transpose(0, 2, 1)+t[:, None]-y


def solve(y, z, w):
    """The (positions, angles, scales less 1) that take the points y (n, 3) nearest to z (e, n, 3), each counted w (e, n)."""
    total = np.maximum(w.sum(1), 1e-30)[:, None]; ym, zm = w@y/total, np.einsum('en,eni->ei', w, z)/total; a, b = y-ym[:, None], z-zm[:, None]
    c, m = ((w[:, :, None]*v).transpose(0, 2, 1)@a for v in (a, b))
    # A flat patch says nothing of how it scales across, and one that shrinks to a point nothing of its turn: they do neither.
    hold = (np.trace(c, axis1=1, axis2=2)*3e-3+1e-22)[:, None, None]*np.eye(3); c, m = c+hold, m+hold; s = np.ones((len(z), 3)); calm = 7*hold+total[:, :, None]*1e-8*np.eye(3); size = np.einsum('eii->ei', c)
    for _ in range(12):
        u, _, v = np.linalg.svd(m*s[:, None]+calm); u[:, :, 2] *= np.sign(np.linalg.det(u@v))[:, None]; r = u@v
        s = np.maximum(np.einsum('eij,eij->ej', r, m)/size, 1e-4)
    return zm-np.einsum('eij,ej->ei', r, s*ym), angles(r), s-1


def shares(g, b, most):
    """(m, k) weights x, none under 0 and their sum at most `most`, that make x·g·x-2·b·x least, and that least value; g: (m, k, k), b: (m, k)."""
    m, k = b.shape; best, least = np.zeros((m, k)), np.zeros(m)
    # Two bones may move alike.
    g = g+np.eye(k)*(np.einsum('mkk->mk', g)*1e-8+1e-18)[:, None]
    for size in range(1, k+1):
        for on in map(list, combinations(range(k), size)):
            h, c = g[:, on][:, :, on], b[:, on]; *rest, last = range(size); full = h[:, rest, last]
            # The weights as they come, then with the head left out: the last is what the others leave.
            free = np.linalg.solve(h, c[:, :, None])[:, :, 0]; held = np.zeros((m, size)); held[:, last] = most
            if rest:
                left = h[:, rest][:, :, rest]-full[:, :, None]-full[:, None]+h[:, None, last:, last]; left += np.eye(size-1)*(np.einsum('mkk->mk', left)*1e-8+h[:, last, last:]*1e-12+1e-18)[:, None]
                held[:, rest] = np.linalg.solve(left, (c[:, rest]-c[:, last:]-most[:, None]*(full-h[:, last, last:]))[:, :, None])[:, :, 0]
                held[:, last] -= held[:, rest].sum(1)
            for x, fits in ((free, free.sum(1) <= most), (held, True)):
                value = np.einsum('mi,mij,mj->m', x, h, x)-2*(c*x).sum(1); better = (value < least)&(x >= 0).all(1)&fits; least[better] = value[better]; best[better] = 0; best[np.ix_(better, on)] = x[better]
    return best, least


class Pool:
    """The distinct vertices the expressions move, in the face bones' axes. p: places; d: (2 names, n, 3) moves, first of each expression whole,
    then of each half shown, where a bone that turns is off the straight way; most: the weight of each that the head holds; count: how many face
    bones it has room for."""

    def __init__(self, p, d, most, count, blinks):
        self.p, self.most, self.count, self.blinks, self.names = p, most, count, blinks, len(d); self.d = np.concatenate([d, d/2]); far = np.linalg.norm(d, axis=2)
        # The lids' edges close the eye.
        self.weight = np.ones((2*len(d), len(p)))
        for k in blinks:self.weight[k] += 4*(far[k]/max(far[k].max(), 1e-9))**2

    def only(self, at):
        """This pool of the vertices `at` alone, counted as this one is now."""
        part = object.__new__(Pool); part.__dict__.update(vars(self), p=self.p[at], d=self.d[:, at], weight=self.weight[:, at], most=self.most[at], count=self.count[at]); return part

    def batches(self, bones):
        """Slices of the vertices whose moves on `bones` bones take at most BATCH numbers."""
        size = max(1, BATCH//(len(self.d)*bones*3)); return [slice(a, a+size) for a in range(0, len(self.p), size)]

    def clusters(self, most):
        """Up to `most` groups of vertices, each moved nearly as one: the bones' first places and moves."""
        p, d, w = self.p, self.d, self.weight; label = np.zeros(len(p), int); count = 1; most_seen, least = 0, np.inf
        while True:
            for _ in range(4):
                centres, moves = self.bones(label, count); cost = self.cost(centres, moves); label = cost.argmin(1); used, label = np.unique(label, return_inverse=True); count = len(used)
            cost = cost[np.arange(len(p)), used[label]]; total = np.bincount(label, cost, count); wanted = min(count, most-count); split = np.argsort(-total)[:wanted]
            split = [k for k in split if total[k] > 1e-9 and (label == k).sum() > 3]
            # Groups that a split parts may fall together again.
            if not split or count <= most_seen and total.sum() > .999*least:return (*self.bones(label, count), label)
            most_seen, least = max(most_seen, count), min(least, total.sum())
            for k in split:
                mine = np.flatnonzero(label == k); seed = mine[cost[mine].argmax()]; feature = np.concatenate([p[mine]*.3, *d[:, mine]*np.sqrt(w[:, mine, None])], 1); far = ((feature-feature[mine == seed])**2).sum(1)
                other = far.argmax(); label[mine[((feature-feature[other])**2).sum(1) > far]] = count; count += 1

    def bones(self, label, count):
        centres = np.stack([np.bincount(label, self.p[:, k], count) for k in range(3)], 1)/np.maximum(np.bincount(label, minlength=count), 1)[:, None]; out = []
        for k in range(count):
            mine = label == k; out.append(self.bone(mine, centres[k], self.d[:, mine], np.ones(mine.sum())))
        return centres, tuple(np.stack(v, 1) for v in zip(*out))

    def bone(self, mine, centre, goal, share):
        """The moves of a bone at `centre` that take the vertices `mine`, on it by `share`, nearest to their moves `goal`."""
        y = self.p[mine]-centre; return solve(y, y+goal[:self.names]/share[:, None], self.weight[:self.names, mine]*share*share)

    def path(self, p, centre, move):
        """moved(), then moved() half shown."""
        return np.concatenate([moved(p, centre, move), moved(p, centre, [v/2 for v in move])])

    def paths(self, centres, moves):
        """(2 names, bones, n, 3): each vertex's move on each bone alone."""
        return np.stack([self.path(self.p, c, [m[:, k] for m in moves]) for k, c in enumerate(centres)], 1)

    def cost(self, centres, moves, path=None, part=False):
        """(n, bones): how far each bone alone leaves each vertex, near ones first; part: the vertex takes the best share of its move."""
        if path is None:return np.concatenate([(pool := self.only(at)).cost(centres, moves, pool.paths(centres, moves), part) for at in self.batches(len(centres))])
        a, goal = self.scaled(self.paths(centres, moves) if path is None else path); on, own = (a@goal[:, :, None])[:, :, 0], np.einsum('nkm,nkm->nk', a, a)
        share = np.clip(on/np.maximum(own, 1e-18), 0, self.most[:, None]) if part else 1
        return (goal*goal).sum(1)[:, None]+share*(share*own-2*on)+(.02*np.linalg.norm(self.p[:, None]-centres, axis=2))**2

    def scaled(self, path):
        """((n, bones, m), (n, m)): the bones' moves of each vertex and its own, every expression in one row and counted by its weight."""
        root = np.sqrt(self.weight)[:, :, None]; return (path*root[:, None]).transpose(2, 1, 0, 3).reshape(len(self.p), path.shape[1], -1), (self.d*root).transpose(1, 0, 2).reshape(len(self.p), -1)

    def bind(self, path, near, before):
        """Each vertex's best three of its bones `near`, one after another, or those it had before: ((n, 3) bones, (n, 3) weights)."""
        n = len(self.p); rows = np.arange(n)[:, None]; near = np.concatenate([near, before], 1); a, goal = self.scaled(path); a = a[rows, near]; g, b = a@a.transpose(0, 2, 1), (a@goal[:, :, None])[:, :, 0]
        def tried(sets):
            """The best of each vertex's sets of bones, (n, sets, size)."""
            count, size = sets.shape[1:]; at = rows[:, None]; x, value = shares(g[at[..., None], sets[..., None], sets[:, :, None]].reshape(-1, size, size), b[at, sets].reshape(-1, size), np.repeat(self.most, count))
            best = value.reshape(n, count).argmin(1); return sets[rows[:, 0], best], x.reshape(n, count, size)[rows[:, 0], best], value.reshape(n, count)[rows[:, 0], best]
        kinds = near.shape[1]-3; every = np.broadcast_to(np.arange(kinds)[None, :, None], (n, kinds, 1)); chosen, x, value = tried(every); out, w = np.repeat(chosen, 3, 1), np.pad(x, ((0, 0), (0, 2)))
        for size in (2, 3):
            chosen, x, new = tried(np.concatenate([np.repeat(chosen[:, None], kinds, 1), every], 2)); better = (new < value)&(self.count >= size); value = np.where(better, new, value)
            out[better] = np.pad(chosen, ((0, 0), (0, 3-size)), 'edge')[better]; w[better] = np.pad(x, ((0, 0), (0, 3-size)))[better]
        old, x, new = tried(np.broadcast_to(np.arange(kinds, kinds+3), (n, 1, 3))); better = (new < value)&(self.count >= 3); out[better], w[better] = old[better], x[better]
        return near[rows, out], w

    def move(self, centres, moves, weights):
        """Take the four bones that matter least to where the vertices are farthest off."""
        left = self.d.copy()
        for at in self.batches(len(centres)):left[:, at] -= np.einsum('nk,ekni->eni', weights[at], self.only(at).paths(centres, moves))
        off = (self.weight*(left**2).sum(2)).sum(0)
        lost = [(self.weight*((left+weights[:, k, None]*self.path(self.p, c, [m[:, k] for m in moves]))**2).sum(2)).sum()-off.sum() for k, c in enumerate(centres)]
        for k in np.argsort(lost)[:4]:
            worst = off.argmax(); near = np.argsort(np.linalg.norm(self.p-self.p[worst], axis=1)+.3*np.linalg.norm(self.d-self.d[:, worst, None], axis=2).max(0))[:12]
            if lost[k] > off[near].sum():break
            off[near] = 0; centres[k] = self.p[near].mean(0)
            for m, v in zip(moves, self.bone(near, centres[k], self.d[:, near], np.ones(len(near)))):m[:, k] = v

    def fit(self, most, rounds=20):
        """(bones' places, their moves per name, (n, bones) weights)."""
        step = -(-len(self.p)//MANY)
        if step > 1:centres, moves, _ = Pool(self.p[::step], self.d[:self.names, ::step], self.most[::step], self.count[::step], self.blinks).fit(most); rounds = 5
        else:centres, moves, _ = self.clusters(most)
        base = self.weight; rows = np.arange(len(self.p))[:, None]; held, x, left = np.zeros((len(rows), 3), int), np.zeros((len(rows), 3)), np.empty_like(self.d)
        for turn in range(rounds):
            if 2 <= turn < rounds-6:self.move(centres, moves, weights)
            for at in self.batches(len(centres)):
                pool = self.only(at); path = pool.paths(centres, moves); near = np.argsort(pool.cost(centres, moves, path, True), 1)[:, :NEAR]; held[at], x[at] = pool.bind(path, near, held[at])
                left[:, at] = pool.d-np.einsum('nj,enji->eni', x[at], path[:, held[at], rows[:len(pool.p)]])
            weights = np.zeros((len(rows), len(centres))); np.add.at(weights, (rows, held), x)
            if turn == rounds-1:break
            self.weight = base*np.clip(np.linalg.norm(left, axis=2)/8e-4, .5, 4)**2
            for k in range(len(centres)):
                mine = np.flatnonzero(weights[:, k] > .02)
                if len(mine) < 3:continue
                share, w = weights[mine, k], self.weight[:, mine]; goal = left[:, mine]+share[:, None]*self.path(self.p, centres[k], [m[:, k] for m in moves])[:, mine]; new = self.bone(mine, centres[k], goal, share)
                after = goal-share[:, None]*self.path(self.p[mine], centres[k], new); was, now = ((w*(v**2).sum(2)).sum(1).reshape(2, -1).sum(0) for v in (left[:, mine], after)); better = now < was; left[np.ix_(np.tile(better, 2), mine)] = after[np.tile(better, 2)]
                for m, v in zip(moves, new):m[better, k] = v[better]
        self.weight = base; return centres, moves, weights


class Face:
    """The model's vertices as one list and what moves them. frame: the axes of the face bones, in the rig's; every place and move here is in them."""

    def __init__(self, model, body, frame):
        self.model, self.body, self.frame = model, body, frame; self.first = np.cumsum([0, *(len(m.positions) for m in model.meshes)])
        rig = np.concatenate([body.placed(m) for m in model.meshes]); self.p = rig@frame; self.joints, self.weights = (np.concatenate([getattr(m, k) for m in model.meshes]) for k in ('joints', 'weights'))
        # What stays with the head: its own bone and the ones below it that nothing turns.
        carrier = body.carriers(); swung = {b for s in model.springs for b in s.bones}|{c.bone for c in model.constraints}; self.head = body.slots['head']; still = carrier == self.head
        for b, bone in enumerate(model.bones):still[b] |= b in body.own and b not in swung and bone.parent >= 0 and still[bone.parent]
        self.nodes = carrier[self.joints]; self.on_head = still[self.joints]&(self.weights > 0); self.most = (self.weights*self.on_head).sum(1)
        # Her left's share of each vertex: all or none but across the bridge of the nose.
        left = np.clip(.5+(body.at['head'][0]-rig[:, 0])/8e-3, 0, 1); self.sides = left, 1-left
        self.turned = model.look is None or model.look.bones; self.irises = [self.iris(k, slot) for k, slot in enumerate(EYES)]
        # A file may name the way that moves nothing.
        if not any(self.irises):self.turned = not self.turned; self.irises = [self.iris(k, slot) for k, slot in enumerate(EYES)]
        self.moves = self.expressions(); self.eyes = [self.eye(k, slot) for k, slot in enumerate(EYES)]

    def shown(self, name):
        """(n, 3): how far expression `name` moves each vertex, None when it moves none."""
        out = np.zeros_like(self.p); e = self.model.expressions.get(name)
        for i, key, weight in e.binds if e else ():
            at, moves = self.model.meshes[i].morphs[key]; out[self.first[i]+at] += moves@RIG@self.frame*weight
        out[np.linalg.norm(out, axis=1) < STILL] = 0; return out if out.any() else None

    def iris(self, k, slot):
        """(the vertices of the iris of eye k, the weight with which each vertex turns with the gaze), None when it has none."""
        if self.turned:
            at = (self.weights*(self.joints == self.model.humanoid[slot])).sum(1) if slot in self.model.humanoid else np.zeros(len(self.p)); mine = at > max(at.max()/2, .3)
        else:
            at = self.most; far = np.max([np.zeros(len(self.p)), *(np.linalg.norm(d, axis=1) for n in GAZE if (d := self.shown(n)) is not None)], 0)*(self.sides[k] > .5); mine = (far > max(far.max()/2, 5e-4))&(at > 0)
        return (np.flatnonzero(mine), np.where(mine | self.turned, np.minimum(at, self.most), 0)) if mine.any() else None

    def expressions(self):
        """Name -> (n, 3) moves, of the NAMES the model has."""
        out = {n: d for n in VOWELS+MOODS if (d := self.shown(n)) is not None}; both = self.shown('blink')
        for k, name in enumerate(BLINKS):
            # A file may give each eye the blink of both.
            d = both if (d := self.shown(name)) is None else d; d = None if d is None else d*self.sides[k][:, None]
            if d is not None and (np.linalg.norm(d, axis=1) > STILL).any():out[name] = d
        return out

    def eye(self, k, slot):
        """The place of eye k: the middle of its iris, else of what blinks, else its bone's."""
        if self.irises[k]:return self.p[self.irises[k][0]].mean(0)
        if BLINKS[k] in self.moves:far = np.linalg.norm(self.moves[BLINKS[k]], axis=1); return far@self.p/far.sum()
        return self.body.at[slot]@self.frame if slot in self.body.at else None

    def looks(self, k):
        """Direction -> the move of iris k at the player's control's full weight."""
        out, look, eye = {}, self.model.look, self.eyes[k]; told = look and look.bones == self.turned; mine = self.irises[k][0]
        for name in GAZE:
            reach, gain = REACH[name]; sideways = 'outer' if not self.turned or (name == 'lookLeft') == (k == 0) else 'inner'
            most, turn = getattr(look, dict(lookUp='up', lookDown='down').get(name, sideways)) if told else TURN[self.turned]; most, turn = (most, turn) if most > 0 else TURN[self.turned]; amount = min(reach/most, 1)*turn
            if self.turned:
                axis = dict(lookLeft=(0, -1, 0), lookRight=(0, 1, 0), lookUp=(-1, 0, 0), lookDown=(1, 0, 0))[name]; bone = self.body.heads[self.model.humanoid[EYES[k]]]@self.frame
                r = self.frame.T@swing(axis, np.radians(amount))@self.frame; out[name] = (r@(eye-bone)+bone-eye)/gain, angles(r)/gain, np.zeros(3)
            elif (d := self.shown(name)) is not None:
                y = self.p[mine]-eye; out[name] = tuple(v[0]*min(1, amount)/gain for v in solve(y, (y+d[mine])[None], np.ones((1, len(mine)))))
        return out

    def follow(self, k, d, nodes, places):
        """The expressions' moves of iris k on `nodes`, which hang from the bone the gaze moves: one for each part that moves apart, as the
        highlights do. Returns (node -> its moves, each vertex's node, d without what they do)."""
        core, share = self.irises[k]; at = np.full(len(self.p), nodes[0]); left = d.copy(); own = {}
        group = Pool(self.p[core], d[:, core], share[core], share[core], ()).clusters(len(nodes))[2] if len(d) else np.zeros(len(core), int); at[core] = np.array(nodes)[group]
        for i in np.unique(at[core]).tolist():
            mine = core[at[core] == i]; places[i] = centre = self.p[mine].mean(0); a = share[mine]; y = self.p[mine]-centre
            if len(d):own[i] = solve(y, y+d[:, mine]/a[:, None], np.tile(a*a, (len(d), 1))); on = np.flatnonzero((at == i)&(share > .02)); left[:, on] -= share[on, None]*moved(self.p[on], centre, own[i])
        return own, at, left


def swing(axis, angle):
    x, y, z = axis; k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0.]]); return np.eye(3)+np.sin(angle)*k+(1-np.cos(angle))*k@k


def regions(face, at, names, moves, weights):
    """Per bone the part of the face its vertices `at` lie in, as the renderer divides the controls: 'brow_L', 'brow_R', 'eye_L', 'eye_R' or 'mouth'."""
    far = np.linalg.norm(moves, axis=2); most = far.max(0); none = np.zeros(len(at)); blink, speech = (np.max([none, *(far[names.index(n)] for n in group if n in names)], 0) for group in (BLINKS, VOWELS))
    # A thing shown by one mood alone counts where it is shown.
    prop = (np.maximum(blink, speech) < .02*most)&(most > .03); shown = face.p[at]+np.where(prop, moves[far.argmax(0), np.arange(len(at))].T, 0).T; rig = shown@face.frame.T
    level = np.mean([(e@face.frame.T)[1] for e in face.eyes if e is not None]) if any(e is not None for e in face.eyes) else -np.inf; right = rig[:, 0] > face.body.at['head'][0]
    region = np.where(prop, 0, np.where((speech > blink)&(speech > .1*most), 4, np.where(blink > .3*most, 2, np.where(rig[:, 1] > level, 0, 4)))); region = np.where(region < 4, region+right, 4)
    votes = np.stack([(weights*(most*(region == r))[:, None]).sum(0) for r in range(5)]); return [('brow_L', 'brow_R', 'eye_L', 'eye_R', 'mouth')[r] for r in votes.argmax(0)]


def lay_out(work, body, nodes, places, frame):
    """Move the face nodes (source id -> node) to `places` (node -> place in `frame`), none turned or scaled at rest."""
    faces = set(nodes.values())
    for i, n in enumerate(body.nodes):
        if i in faces:
            place = frame@places[i] if i in places else body.bind[i][:3, 3]
            body.rest[i] = dict(body.rest[i], position=np.linalg.solve(body.bind[n['parent']], np.append(place, 1))[:3].tolist(), rotation=[0., 0, 0, 1], scale=[1., 1, 1])
        elif n['parent'] not in faces:continue
        # What hangs from a face node goes with it.
        faces.add(i); r = body.rest[i]; body.bind[i] = body.bind[n['parent']]@matrix(_quat_matrix(np.array(r['rotation'], float))*np.array(r['scale'], float), r['position'])
    for b in work.palette['face_base']:
        b.update(position=dict(zip('xyz', body.rest[nodes[b['source_transform_id']]]['position'])), rotation=dict(x=0., y=0., z=0.), scale=dict(x=1., y=1., z=1.))


def rows(moves, gain=1):
    """A control's bones: moves: [(source id, (position, angles, scale less 1))]."""
    return [dict(source_transform_id=i, **{k: dict(zip('xyz', np.round(v*gain, 7).tolist())) for k, v in zip(('position', 'rotation', 'scale'), move)}) for i, move in moves]


def control(name, bones, looks, still):
    """The bones of the base's control `name`. bones: [(source id, region, name of an expression -> its move)]; looks: per side (source id,
    direction -> move)."""
    found = CONTROL.fullmatch(name); part, family, side = found.groups() if found else ('', '', None); k = int(side != 'L')
    speech = MAP['vowels'][v[1]] if part == 'mouth' and (v := VOWEL.fullmatch(family)) else None
    if part == 'eye' and family.startswith('offset_'):
        direction = dict(l='lookLeft', r='lookRight', u='lookUp', d='lookDown')[family[-1]]; out = rows([(i, m[direction]) for i, m in looks[k:k+1] if direction in m])
    elif speech or (part, family) == ('eye', 'thinkcloseeyes_a'):out = rows([(i, m[n]) for n in [speech or BLINKS[k]] for i, _, m in bones if n in m])
    else:
        mood, gain = MAP['expressions'].get(family, (None, 0)); region = part if part == 'mouth' else part+'_'+'LR'[k]; out = rows([(i, m[mood]) for i, r, m in bones if r == region and mood in m], gain)
    # A control without bones is one the clips and moods that use it do not load with.
    return out or rows([(still, np.zeros((3, 3)))])


def paired(curves, names=LIDS):
    """Give the lids of `names` that curves leave out the other's: a base with one eye covered blinks with the other alone. Returns the lids it adds."""
    lid = next((c for c in curves if c['control'] in LIDS), None); added = [n for n in LIDS if lid and n in names and n not in {c['control'] for c in curves}]; curves += [dict(lid, control=n) for n in added]; return added


def document(work, bones, looks, still, closed):
    """Rewrite the base's face documents. closed: expression -> how far it closes the eyes, 1 for a blink."""
    doc = read_json(work.root/CONTROLS); poses = {p['name']: p for p in doc['poses']}; names = {c['name'] for c in doc['controls']}; shut = {}
    for c in doc['controls']:c.update(bones=control(c['name'], bones, looks, still), blend_shapes=[])
    for name, weights in MAP['poses'].items():
        if name in poses:poses[name]['weights'] = [dict(control=c, weight=w) for c, w in weights.items() if c in names]
    for group in doc['lipsync_groups']:
        for vowel, pose in group['vowels'].items():
            if (own := f"mouth_{vowel}_{group['label']}_ctrl") in names:poses[pose]['weights'] = [dict(control=own, weight=1.)]
    doc['boneless_controls'] = []; work.write(CONTROLS, doc)
    curves, copies = work.palette['blink']['curves'], work.palette['face_blink_controls']; paired(curves); have = {c['name'] for c in copies}
    copies += [dict(name=n) for n in LIDS if n not in have and n in {c['control'] for c in curves}]
    for c in copies:c['bones'] = control(c['name'], bones, looks, still)
    for name, pose in poses.items():
        total = 0.
        for w in pose['weights']:
            found = CONTROL.fullmatch(w['control'])
            if not found or found[1] != 'eye':continue
            mood, gain = ('blink', 1) if found[2] == 'thinkcloseeyes_a' else MAP['expressions'].get(found[2], (None, 0)); total += closed.get(mood, 0)*gain*w['weight']/2
        shut[name] = total >= CLOSED
    doc = read_json(work.root/PROFILES)
    clips = {a['name']: (a, read_json(work.root/a['animation']['file'])) for a in doc['animations'] if a['role'] == 'blink'}
    for a, clip in clips.values():
        if paired(clip['curves'], names):work.write(a['animation']['file'], clip)
    # A mood that keeps the eyes open keeps its own blink, or takes the base's fullest.
    blink = max(clips, key=lambda n: len({*LIDS} & {c['control'] for c in clips[n][1]['curves']}), default=None)
    for e in doc['emotions']:e['blink_anim'] = None if shut.get(e['name']) else e['blink_anim'] if e.get('blink_anim') in clips else blink
    work.write(PROFILES, doc)


def fit(work, model, body):
    """Fit the expressions to the face bones of the package copy `work` and rewrite its face documents; body: the skeleton.Fit. Returns mesh
    index -> (rig nodes, weights), four a vertex, of the meshes the face bones move."""
    ids = {n['source_id']: n['index'] for n in body.nodes if n.get('source_id')}; nodes = {b['source_transform_id']: ids[b['source_transform_id']] for b in work.palette['face_base']}
    source = {i: s for s, i in nodes.items()}; parent = [n['parent'] for n in body.nodes]
    def above(i):
        """The nodes from face node i up to the first that is none of the face."""
        out = [i]
        while out[-1] in source:out.append(parent[out[-1]])
        return out
    if not nodes:raise ValueError('unsupported_base:face')
    top = above(body.slots['leftEye'])[-1]; frame = body.bind[top][:3, :3]; frame = frame/np.linalg.norm(frame, axis=0); face = Face(model, body, frame)
    # An eye of the base without a node of its own under the eye bone has no gaze.
    eyes = [next((i for i in source if parent[i] == body.slots[slot]), None) for slot in EYES]; face.irises = [None if i is None else iris for i, iris in zip(eyes, face.irises)]
    # The renderer faces the gaze from the head to the eyes across: eyes straight above the head stand where the base has them.
    head, up = body.bind[body.slots['head']][:3, 3], body.bind[0][:3, 1]; shown = [frame@p for p in face.eyes if p is not None]; ahead = np.mean(shown or [head+up], 0)-head; flat = ahead-up*(ahead@up)/(up@up)
    stand = face.eyes if not shown or flat@flat > 1e-8 else [(head+body.scale*(body.old[body.slots[s]][:3, 3]-body.old[body.slots['head']][:3, 3]))@frame for s in EYES]
    places = {body.slots[s]: p for s, p in zip(EYES, stand) if p is not None}; places.update({i: p for i, p in zip(eyes, stand) if p is not None and i is not None})
    # A bone others hang from stays at rest, for a move of it moves them; the eyes' own nodes stand where the gaze is faced from.
    held = {eyes[k] for k in range(2) if face.irises[k]}; gaze = {*eyes, *(body.slots[s] for s in EYES)}
    free = [i for i in source if i not in parent and i not in gaze and not held.intersection(chain := above(i)) and chain[-1] == top]
    names = [n for n in NAMES if n in face.moves]; d = left = np.array([face.moves[n] for n in names]).reshape(len(names), len(face.p), 3); room = 3-((face.weights > 0)&~face.on_head).sum(1); most = face.most.copy()
    named = lambda moves: {n: tuple(m[j] for m in moves) for j, n in enumerate(names)}
    # Three fitted bones, then each eye's own.
    out, on, bones, looks = np.zeros((len(face.p), 5)), np.zeros((len(face.p), 5), int), [], []
    for k, iris in enumerate(face.irises):
        looks.append((source.get(eyes[k]), face.looks(k) if iris else {}))
        if not iris:continue
        under = [i for i in source if i not in parent and eyes[k] in above(i)]; own, node, left = face.follow(k, left, under, places); mine = iris[1] > .02
        out[mine, 3+k], on[mine, 3+k] = iris[1][mine], node[mine]; most[mine] -= iris[1][mine]; room[mine] -= 1; bones += [(source[i], 'eye_'+'LR'[k], named(m)) for i, m in own.items()]
    at = np.flatnonzero((np.linalg.norm(left, axis=2) > STILL).any(0)&(most > .01)&(room > 0))
    if len(at):
        if not free:raise ValueError('unsupported_base:face')
        # Vertices at one place that move alike get one set of weights, or the skin tears there.
        key = np.round(np.concatenate([face.p[at], *left[:, at], most[at, None], room[at, None]], 1), 5); _, first, same = np.unique(key, axis=0, return_index=True, return_inverse=True); same = same.reshape(-1); one = at[first]
        centres, moves, weights = Pool(face.p[one], left[:, one], most[one], room[one], [names.index(n) for n in BLINKS if n in names]).fit(len(free)); region = regions(face, one, names, d[:, one], weights)
        order = np.argsort(-weights, 1, kind='stable')[:, :3]; k = order.shape[1]; spots = np.array(free)
        out[at, :k], on[at, :k] = np.take_along_axis(weights, order, 1)[same], spots[order][same]; left[:, at] -= sum(weights[:, k, None]*moved(face.p[one], c, [m[:, k] for m in moves]) for k, c in enumerate(centres))[:, same]
        for k, centre in enumerate(centres):places[free[k]] = centre; bones.append((source[free[k]], region[k], named([m[:, k] for m in moves])))
    closed = {}
    if 'blinkLeft' in names or 'blinkRight' in names:
        blink = sum(face.moves[n] for n in BLINKS if n in names); closed = {n: float((face.moves[n]*blink).sum()/(blink*blink).sum()) for n in MOODS if n in names}; closed['blink'] = 1.
    closed.update({n: 1e9 for n in MOODS if n in names and model.expressions[n].blocks_blink})
    if not names:model.left_out.append('expressions')
    if not any(face.irises):model.left_out.append('gaze')
    for j, n in enumerate(names):
        # What the body carries is no part of the face; one whose vertices the face bones cannot take shows nothing.
        moving = np.linalg.norm(face.moves[n], axis=1) > 1e-4; far = np.linalg.norm(left[j], axis=1)[moving&(face.most > .5)]
        if moving.any() and not (moving&(most > .01)&(room > 0)).any() or len(far) and (np.percentile(far, 95) > MOST or n not in MOODS and far.max() > FARTHEST):model.left_out.append('approximate_expression:'+n)
    lay_out(work, body, nodes, places, frame); document(work, bones, looks, next(iter(nodes)), closed)
    weights = np.concatenate([out, (face.most-out.sum(1))[:, None], face.weights*~face.on_head], 1); on = np.concatenate([on, np.full((len(on), 1), face.head), face.nodes], 1)
    order = np.argsort(-weights, 1, kind='stable')[:, :4]; weights, on = np.take_along_axis(weights, order, 1), np.take_along_axis(on, order, 1); weights = np.maximum(weights, 0); weights /= weights.sum(1, keepdims=True)
    return {i: (on[a:b], weights[a:b]) for i, (a, b) in enumerate(zip(face.first, face.first[1:])) if (out[a:b] > 0).any()}
