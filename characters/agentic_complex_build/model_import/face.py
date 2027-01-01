"""The model's expressions, blinking and gaze on the base's face bones and controls, as private/renderer/core/src/face.cpp adds them."""
from itertools import combinations
import json
from pathlib import Path
import re

import numpy as np

from character_library import read_json
from ..mmd.morph import morph_key
from ..mmd.rotation import as_matrix, from_rotvec
from .model import GAZE, below, shares as taken, turned, turning
from .skeleton import RIG, matrix

MAP = json.loads(Path(__file__).with_name('face_map.json').read_text(encoding='utf-8'))
CONTROLS, PROFILES = 'animation/original-face-controls.json', 'animation/emotion-profiles.json'
SHAPES, DELTAS, DANCES = 'animation/face-shapes.json', 'animation/face-shapes.bin', 'animation/mmd-morph-map.json'
# A row of DELTAS (face_shapes.h). The normal stays 0: a clone's normals are packed, which the renderer cannot add to.
DELTA = np.dtype([('vertex', '<u4'), ('position', '<f4', 3), ('normal', '<f4', 3)])
POSITIONS = 0, 9
CONTROL = re.compile(r'(brow|eye|mouth)_(.+?)(?:_([LRM]))?_ctrl')
VOWELS = tuple(MAP['vowels'].values())
# How far a mouth that only opens does so for each vowel, and the names that say it opens.
OPENS = dict(a=1., i=.35, u=.35, e=.55, o=.7)
OPEN = re.compile(r'(?i)mouth_?open|open_?mouth|jaw_?open|口開|口开|張嘴|张嘴')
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
    return np.degrees(np.stack([np.arctan2(r[..., 2, 1], r[..., 2, 2]), np.arcsin(np.clip(r[..., 2, 0], -1, 1)), -np.arctan2(r[..., 1, 0], r[..., 0, 0])], -1))


def moved(p, centre, move):
    """(e, n, 3): how far each of the bone's e moves (positions, angles, scales less 1) at `centre` takes the points p."""
    t, a, s = move; y = p-centre; return y@(turns(a)*(1+s[:, None])).transpose(0, 2, 1)+t[:, None]-y


def solve(y, z, w, counts):
    """Moves (names, bones, 3) fitting points y to z, counted by w. Each bone has counts[k] successive vertices."""
    bone = np.repeat(np.arange(len(counts)), counts); used = counts > 0; start = (np.cumsum(counts)-counts)[used]
    def sums(v):
        out = np.zeros((len(v), len(counts), *v.shape[2:]))
        out[:, used] = np.add.reduceat(v, start, axis=1)
        return out
    w = w[..., None]; total = np.maximum(sums(w), 1e-30); ym, zm = sums(w*y)/total, sums(w*z)/total
    a, b = y-ym[:, bone], z-zm[:, bone]
    c, m = (sums((w*v)[..., None]*a[..., None, :]) for v in (a, b))
    # A flat patch says nothing of how it scales across, and one that shrinks to a point nothing of its turn: they do neither.
    hold = (np.trace(c, axis1=-2, axis2=-1)*3e-3+1e-22)[..., None, None]*np.eye(3); c, m = c+hold, m+hold
    calm = 7*hold+total[..., None]*1e-8*np.eye(3); size = np.einsum('...ii->...i', c)
    # A patch that only translates has identical covariances. Its turn and scale are the identity.
    active = (m != c).any(axis=(-2, -1)); r = np.broadcast_to(np.eye(3), m.shape).copy(); s = np.ones_like(size)
    m, calm, size = m[active], calm[active], size[active]; scale = s[active]
    for _ in range(12):
        u, _, v = np.linalg.svd(m*scale[:, None]+calm); u[:, :, 2] *= np.sign(np.linalg.det(u@v))[:, None]; turn = u@v
        scale = np.maximum(np.einsum('eij,eij->ej', turn, m)/size, 1e-4)
    r[active], s[active] = turn, scale
    return zm-np.einsum('...ij,...j->...i', r, s*ym), angles(r), s-1


def matrices(moves):
    """Translations and scaled turns for all bones, at full and half expression."""
    t, a, s = (np.concatenate([m, m/2]) for m in moves)
    return t, turns(a)*(1+s[:, :, None])


def paths(p, centres, transforms, bones):
    """(vertices, choices, expressions, 3) moves on the requested bones. Group the points by bone for one batched product."""
    t, r = transforms; flat = bones.ravel(); order = flat.argsort(kind='stable'); count = np.bincount(flat, minlength=len(centres))
    # Pad the last block of each bone so every product has the same number of rows.
    width = 32; blocks = (count+width-1)//width; which = np.repeat(np.arange(len(count)), blocks)
    at = np.arange(len(order))+np.repeat(np.cumsum(np.r_[0, (blocks*width-count)[:-1]]), count)
    y = np.zeros((len(which)*width, 3)); y[at] = p[order//bones.shape[1]]-centres[flat[order]]
    out = y.reshape(-1, width, 3)@r.transpose(1, 3, 0, 2).reshape(len(centres), 3, -1)[which]
    out = out.reshape(-1, width, len(t), 3); out += t[:, which].swapaxes(0, 1)[:, None]; out = out.reshape(-1, len(t), 3); out -= y[:, None]
    index = np.empty_like(at); index[order] = at
    return out[index].reshape(*bones.shape, len(t), 3)


def linear(g, b):
    """Solve the positive definite systems of one to three weights by eliminating the last variable."""
    if b.shape[-1] == 1:return b*(1/g[..., 0])
    x = np.empty_like(b); a, c, d = g[..., 0, 0], g[..., 0, 1], g[..., 1, 1]; u, v = b[..., 0], b[..., 1]
    if b.shape[-1] == 3:
        p, q, r, w = g[..., 0, 2], g[..., 1, 2], 1/g[..., 2, 2], b[..., 2]
        a, c, d, u, v = a-p*r*p, c-p*r*q, d-q*r*q, u-p*r*w, v-q*r*w
    ratio = c/a; x[..., 1] = (v-ratio*u)/(d-ratio*c); x[..., 0] = (u-c*x[..., 1])/a
    if b.shape[-1] == 3:x[..., 2] = (w-p*x[..., 0]-q*x[..., 1])*r
    return x


def shares(g, b, most):
    """Best weights with every bone present. A negative weight leaves the choice to a smaller set."""
    size = b.shape[-1]; diag = np.einsum('...ii->...i', g); diag += diag*1e-8+1e-18
    free = linear(g, b)
    if size == 1:
        x = np.clip(free, 0, most[:, None, None])
        return x, (x*g[..., 0]*x-2*(b*x))[..., 0]
    # With the head left out the last weight is what the others leave.
    full, last = g[..., :-1, -1], g[..., -1, -1:]
    left = g[..., :-1, :-1]-full[..., None]-full[..., None, :]+last[..., None]
    diag = np.einsum('...ii->...i', left); diag += diag*1e-8+last*1e-12+1e-18
    rhs = b[..., :-1]-b[..., -1:]-most[:, None, None]*(full-last)
    held = np.empty_like(free); held[..., :-1] = linear(left, rhs)
    held[..., -1] = most[:, None]-held[..., :-1].sum(-1)
    def cost(x):
        return np.where((x >= 0).all(-1), np.einsum('...i,...ij,...j->...', x, g, x)-2*(b*x).sum(-1), np.inf)
    a, c = np.where(free.sum(-1) <= most[:, None], cost(free), np.inf), cost(held)
    return np.where((c < a)[..., None], held, free), np.minimum(a, c)


class Pool:
    """The distinct vertices the expressions move, in the face bones' axes. p: places; d: (2 names, n, 3) moves, first of each expression
    whole, then of each half shown; most: the weight of each that the head holds; count: how many face bones it has room for."""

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
        p, d, w = self.p, self.d, self.weight; label = np.zeros(len(p), int); count = 1; most_seen, least = 0, np.inf; terms = self.terms()
        while True:
            for _ in range(4):
                centres, moves = self.bones(label, count); cost = self.cost(centres, matrices(moves), terms)
                used, next_label = np.unique(cost.argmin(1), return_inverse=True)
                if count == len(used) and np.array_equal(label, next_label):break
                label, count = next_label, len(used)
            cost = cost[np.arange(len(p)), used[label]]; total = np.bincount(label, cost, count); wanted = min(count, most-count); split = np.argsort(-total)[:wanted]
            split = [k for k in split if total[k] > 1e-9 and (label == k).sum() > 3]
            # Groups that a split parts may fall together again.
            if not split or count <= most_seen and total.sum() > .999*least:return (*self.bones(label, count), label)
            most_seen, least = max(most_seen, count), min(least, total.sum())
            for k in split:
                mine = np.flatnonzero(label == k); seed = mine[cost[mine].argmax()]; feature = np.concatenate([p[mine]*.3, *d[:, mine]*np.sqrt(w[:, mine, None])], 1); far = ((feature-feature[mine == seed])**2).sum(1)
                other = far.argmax(); label[mine[((feature-feature[other])**2).sum(1) > far]] = count; count += 1

    def bones(self, label, count):
        counts = np.bincount(label, minlength=count)
        centres = np.stack([np.bincount(label, self.p[:, k], count) for k in range(3)], 1)/np.maximum(counts, 1)[:, None]
        mine = label.argsort(kind='stable'); y = self.p[mine]-centres[label[mine]]
        return centres, solve(y, y+self.d[:self.names, mine], self.weight[:self.names, mine], counts)

    def terms(self):
        """Weighted products of each vertex with its moves and itself, shared across the cluster iterations."""
        n = len(self.p); origin = self.p.mean(0); q = np.c_[self.p-origin, np.ones(n)]; w = self.weight.T
        goal = (self.d.swapaxes(0, 1)*w[..., None])[..., None]*q[:, None, None]
        square = w[..., None, None]*(q[:, :, None]*q[:, None])[:, None]
        return origin, goal.reshape(n, -1), square.reshape(n, -1), np.einsum('eni,eni,en->n', self.d, self.d, self.weight)

    def cost(self, centres, transforms, terms, part=False):
        """For q = (p-origin, 1) the move is A q and its squared length is q' A' A q."""
        t, r = transforms; origin, goal, square, length = terms
        a = r-np.eye(3); shift = t-np.einsum('ekij,kj->eki', a, centres-origin)
        a = np.concatenate([a, shift[..., None]], -1).swapaxes(0, 1)
        on = goal@a.reshape(len(centres), -1).T; own = square@(a.swapaxes(-1, -2)@a).reshape(len(centres), -1).T
        share = np.clip(on/np.maximum(own, 1e-18), 0, self.most[:, None]) if part else 1
        p, c = self.p-origin, centres-origin
        distance = (p*p).sum(1)[:, None]+(c*c).sum(1)-2*(p@c.T)
        return length[:, None]+share*(share*own-2*on)+.02**2*distance

    def bind(self, centres, transforms, before):
        """Best three bones, adding one at a time, or the previous three. Only the contenders need their full paths."""
        n = len(self.p); rows = np.arange(n); near = np.argsort(self.cost(centres, transforms, self.terms(), True), 1)[:, :NEAR]
        kinds = near.shape[1]; near = np.concatenate([near, before], 1); path = paths(self.p, centres, transforms, near)
        root = np.sqrt(self.weight.T)[..., None]; a = (path*root[:, None]).reshape(n, near.shape[1], -1); goal = (self.d.swapaxes(0, 1)*root).reshape(n, -1)
        g, b = a@a.transpose(0, 2, 1), (a@goal[..., None])[..., 0]
        def tried(sets):
            index = sets.transpose(2, 0, 1)
            h = g[rows[:, None], index[None], index[:, None]].transpose(2, 3, 1, 0)
            return shares(h, b[rows[:, None, None], sets], self.most)
        every = np.broadcast_to(np.arange(kinds)[None, :, None], (n, kinds, 1))
        out, w, value = np.zeros((n, 3), int), np.zeros((n, 3)), np.zeros(n)
        old = np.arange(kinds, kinds+3); previous = np.zeros(n); kept = np.zeros_like(w); chosen = out
        for size in (1, 2, 3):
            # Every singleton and every pair with the first winner has already competed by the third round.
            sets = every if size == 1 else np.concatenate([np.broadcast_to(chosen[:, None, :size-1], (n, kinds, size-1)), every], 2)
            subsets = np.array(list(combinations(range(3), size)))
            all_x, all_cost = tried(np.concatenate([sets, np.broadcast_to(old[subsets], (n, *subsets.shape))], 1))
            x, cost = all_x[:, :kinds], all_cost[:, :kinds]
            if size == 3:
                pair = sets[:, :, 1:]; two, less = tried(pair); take = less <= cost
                x = np.where(take[..., None], np.pad(two, ((0, 0), (0, 0), (1, 0))), x); cost = np.minimum(cost, less)
            best = cost.argmin(1); new = cost[rows, best]; better = (new < value)&(self.count >= size)
            chosen = sets[rows, np.where(better, best, 0)]
            out[better, :size] = chosen[better]; out[better, size:] = chosen[better, -1:]; w[better, :size] = x[rows, best][better]; value[better] = new[better]
            x, cost = all_x[:, kinds:], all_cost[:, kinds:]; best = cost.argmin(1); new = cost[rows, best]; better = new < previous
            previous[better] = new[better]; kept[better] = 0; kept[rows[better, None], subsets[best[better]]] = x[rows, best][better]
        better = (previous < value)&(self.count >= 3); out[better], w[better] = old, kept[better]
        return near[rows[:, None], out], w, path[rows[:, None], out]

    def move(self, centres, moves, weights):
        """Take the four bones that matter least to where the vertices are farthest off."""
        bone, mine = np.nonzero(weights.T)
        path = paths(self.p[mine], centres, matrices(moves), bone[:, None])[:, 0]*weights[mine, bone, None, None]
        made = np.zeros_like(self.d); np.add.at(made.swapaxes(0, 1), mine, path); left = self.d-made
        error = self.weight*(left**2).sum(2); off = error.sum(0)
        removed = self.weight[:, mine]*((left[:, mine]+path.swapaxes(0, 1))**2).sum(2)
        start = np.cumsum(np.r_[0, np.bincount(bone, minlength=len(centres))]); lost = np.empty(len(centres))
        # Sum the full error in vertex order so tied losses rank consistently.
        total = off.sum()
        for k, (a, b) in enumerate(zip(start, start[1:])):
            at = mine[a:b]; saved = error[:, at]; error[:, at] = removed[:, a:b]
            lost[k] = error.sum()-total; error[:, at] = saved
        chosen, patches = [], []
        for k in np.argsort(lost)[:4]:
            worst = off.argmax(); near = np.argsort(np.linalg.norm(self.p-self.p[worst], axis=1)+.3*np.linalg.norm(self.d-self.d[:, worst, None], axis=2).max(0))[:12]
            if lost[k] > off[near].sum():break
            off[near] = 0; centres[k] = self.p[near].mean(0); chosen.append(k); patches.append(near)
        if chosen:
            mine = np.concatenate(patches); counts = np.array([len(p) for p in patches]); y = self.p[mine]-np.repeat(centres[chosen], counts, axis=0)
            for m, v in zip(moves, solve(y, y+self.d[:self.names, mine], self.weight[:self.names, mine], counts)):m[:, chosen] = v

    def fit(self, most, rounds=20):
        """(bones' places, their moves per name, (n, bones) weights)."""
        step = -(-len(self.p)//MANY)
        if step > 1:centres, moves, _ = Pool(self.p[::step], self.d[:self.names, ::step], self.most[::step], self.count[::step], self.blinks).fit(most); rounds = 5
        else:centres, moves, _ = self.clusters(most)
        base = self.weight; rows = np.arange(len(self.p))[:, None]; held, x, left = np.zeros((len(rows), 3), int), np.zeros((len(rows), 3)), np.empty_like(self.d)
        for turn in range(rounds):
            if 2 <= turn < rounds-6:self.move(centres, moves, weights)
            transforms = matrices(moves)
            for at in self.batches(NEAR+3):
                pool = self.only(at); held[at], x[at], path = pool.bind(centres, transforms, held[at])
                left[:, at] = pool.d-np.einsum('nj,njei->eni', x[at], path)
            weights = np.zeros((len(rows), len(centres))); np.add.at(weights, (rows, held), x)
            if turn == rounds-1:break
            self.weight = base*np.clip(np.linalg.norm(left, axis=2)/8e-4, .5, 4)**2
            # Disjoint patches can be solved together. Each shared vertex waits for its last bone's residual.
            ready = np.zeros(len(rows), int); stages = []
            for k in range(len(centres)):
                mine = np.flatnonzero(weights[:, k] > .02)
                if len(mine) < 3:continue
                stage = ready[mine].max(); ready[mine] = stage+1
                if stage == len(stages):stages.append([])
                stages[stage].append((k, mine))
            for stage in stages:
                keys, patches = zip(*stage); keys = np.array(keys); counts = np.array([len(p) for p in patches])
                mine = np.concatenate(patches); group = np.repeat(np.arange(len(keys)), counts); bone = keys[group]
                p, share, w = self.p[mine], weights[mine, bone], self.weight[:, mine]
                y = p-centres[bone]; before = left[:, mine]
                goal = before+share[:, None]*paths(p, centres, transforms, bone[:, None])[:, 0].swapaxes(0, 1)
                new = solve(y, y+goal[:self.names]/share[:, None], w[:self.names]*share*share, counts)
                after = goal-share[:, None]*paths(p, centres[keys], matrices(new), group[:, None])[:, 0].swapaxes(0, 1)
                start = np.cumsum(counts)-counts
                was, now = (np.add.reduceat(w*(v**2).sum(2), start, 1).reshape(2, self.names, -1).sum(0) for v in (before, after))
                better = now < was; left[:, mine] = np.where(np.tile(better[:, group], (2, 1))[..., None], after, before)
                for m, v in zip(moves, new):m[:, keys] = np.where(better[..., None], v, m[:, keys])
        self.weight = base; return centres, moves, weights


def halves(body, rig):
    """Her left's and her right's share of each vertex: all or none but across the bridge of the nose."""
    left = np.clip(.5+(body.at['head'][0]-rig[:, 0])/8e-3, 0, 1); return left, 1-left


class Face:
    """The model's vertices as one list and what moves them. frame: the axes of the face bones, in the rig's; every place and move here
    is in them."""

    def __init__(self, model, body, frame):
        self.model, self.body, self.frame = model, body, frame; self.first = np.cumsum([0, *(len(m.positions) for m in model.meshes)])
        rig = np.concatenate([body.placed(m) for m in model.meshes]); self.p = rig@frame; self.joints, self.weights = (np.concatenate([getattr(m, k) for m in model.meshes]) for k in ('joints', 'weights'))
        # What stays with the head: its own bone and the ones below it that nothing turns.
        carrier = body.carriers(); loose = turning(model); self.head = body.slots['head']; still = carrier == self.head
        for b, bone in enumerate(model.bones):still[b] |= b in body.own and b not in body.follows and b not in body.copies and b not in loose and bone.parent >= 0 and still[bone.parent]
        self.nodes = carrier[self.joints]; self.on_head = still[self.joints]&(self.weights > 0); self.most = (self.weights*self.on_head).sum(1)
        self.sides = halves(body, rig); drawn = {id(m) for m in body.drawn}; self.drawn = np.concatenate([np.full(len(m.positions), id(m) in drawn) for m in model.meshes])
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
        """(the vertices of the iris of eye k that are drawn, the weight with which each vertex turns with the gaze), None when it has none."""
        if self.turned:
            at = (self.weights*(turned(self.model, slot)[self.joints] & self.on_head)).sum(1) if slot in self.model.humanoid else np.zeros(len(self.p)); far, least = at, .3
        else:
            at = self.most; far = np.max([np.zeros(len(self.p)), *(np.linalg.norm(d, axis=1) for n in GAZE if (d := self.shown(n)) is not None)], 0)*(self.sides[k] > .5)*(at > .02); least = 5e-4
        mine = far > max((far*self.drawn).max()/2, least); core = np.flatnonzero(mine & self.drawn); return (core, np.where(mine | self.turned, at, 0)) if len(core) else None

    def expressions(self):
        """Name -> (n, 3) moves, of the NAMES the model has."""
        out = {n: d for n in VOWELS+MOODS if (d := self.shown(n)) is not None}; both = self.shown('blink')
        for k, name in enumerate(BLINKS):
            # A file may give each eye the blink of both.
            d = both if (d := self.shown(name)) is None else d; d = None if d is None else d*self.sides[k][:, None]
            if d is not None and (np.linalg.norm(d, axis=1) > STILL).any():out[name] = d
        # Of a mouth with some of the vowels the widest stands for the others.
        wide = out[VOWELS[0]] if VOWELS[0] in out else next((d for n in self.model.expressions if OPEN.search(n) and (d := self.shown(n)) is not None), None)
        return out if wide is None else {**{name: wide*OPENS[v] for v, name in MAP['vowels'].items()}, **out}

    def eye(self, k, slot):
        """The place of eye k: the middle of its iris, else of what blinks, else its bone's."""
        if self.irises[k]:return self.p[self.irises[k][0]].mean(0)
        if BLINKS[k] in self.moves:far = np.linalg.norm(self.moves[BLINKS[k]], axis=1)*self.drawn; return far@self.p/far.sum()
        return self.body.at[slot]@self.frame if slot in self.body.at else None

    def turns(self, k):
        """Per bone that holds some of iris k: (how much of it, [(the place of a bone, its share of the eye's turn)] from that bone up to the head's)."""
        model = self.model; eye = model.humanoid[EYES[k]]; share = {eye: 1., **taken(model, {eye})}; core = self.irises[k][0]; joints = self.joints[core]; out = []
        held = np.bincount(joints.ravel(), (self.weights[core]*(turned(model, EYES[k])[joints] & self.on_head[core])).ravel()); held = held/held.sum()
        for b in np.flatnonzero(held).tolist():
            line, i = [], b
            while i >= 0:
                if i in share:line.append((self.body.heads[i]@self.frame, share[i]))
                i = model.bones[i].parent
            out.append((held[b], line))
        return out

    def looks(self, k, eye):
        """Direction -> the move of iris k at the player's control's full weight, of a node at `eye`."""
        out, look = {}, self.model.look; told = look and look.bones == self.turned; mine = self.irises[k][0]; a = self.irises[k][1][mine]; lines = self.turns(k) if self.turned else ()
        for name in GAZE:
            reach, gain = REACH[name]; sideways = 'outer' if not self.turned or (name == 'lookLeft') == (k == 0) else 'inner'
            most, turn = getattr(look, dict(lookUp='up', lookDown='down').get(name, sideways)) if told else TURN[self.turned]; most, turn = (most, turn) if most > 0 else TURN[self.turned]; amount = min(reach/most, 1)*turn
            if self.turned:
                axis = dict(lookLeft=(0, -1, 0), lookRight=(0, 1, 0), lookUp=(-1, 0, 0), lookDown=(1, 0, 0))[name]
                def part(share):return self.frame.T@as_matrix(from_rotvec(np.multiply(axis, np.radians(amount*share))))@self.frame
                way, whole = np.zeros(3), 0.
                for held, line in lines:
                    at = eye
                    for bone, share in line:at = part(share)@(at-bone)+bone
                    way += held*(at-eye); whole += held*sum(share for _, share in line)
                out[name] = way/gain, angles(part(whole))/gain, np.zeros(3)
            elif (d := self.shown(name)) is not None:
                y = self.p[mine]-eye; out[name] = tuple(v[0, 0]*min(1, amount)/gain for v in solve(y, (y+d[mine]/a[:, None])[None], (a*a)[None], np.array([len(y)])))
        return out

    def follow(self, k, d, nodes, places):
        """The expressions' moves of iris k on `nodes`, one for each part that moves apart, as the highlights do: (node -> its moves,
        each vertex's node, d without what they do)."""
        core, share = self.irises[k]; at = np.full(len(self.p), nodes[0]); left = d.copy(); own = {}
        group = Pool(self.p[core], d[:, core], share[core], share[core], ()).clusters(len(nodes))[2] if len(d) else np.zeros(len(core), int); at[core] = np.array(nodes)[group]
        for i in np.unique(at[core]).tolist():
            mine = core[at[core] == i]; places[i] = centre = self.p[mine].mean(0); a = share[mine]; y = self.p[mine]-centre
            if len(d):own[i] = tuple(v[:, 0] for v in solve(y, y+d[:, mine]/a[:, None], np.tile(a*a, (len(d), 1)), np.array([len(y)]))); on = np.flatnonzero((at == i)&(share > .02)); left[:, on] -= share[on, None]*moved(self.p[on], centre, own[i])
        return own, at, left


def regions(face, at, names, moves, weights):
    """Per bone the part of the face its vertices `at` lie in, as the renderer divides the controls."""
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
        faces.add(i); r = body.rest[i]; body.bind[i] = body.bind[n['parent']]@matrix(as_matrix(np.array(r['rotation'], float))*np.array(r['scale'], float), r['position'])
    for b in work.palette['face_base']:
        b.update(position=dict(zip('xyz', body.rest[nodes[b['source_transform_id']]]['position'])), rotation=dict(x=0., y=0., z=0.), scale=dict(x=1., y=1., z=1.))


def rows(moves, gain=1):
    """A control's bones: moves: [(source id, (position, angles, scale less 1))]."""
    return [dict(source_transform_id=i, **{k: dict(zip('xyz', np.round(v*gain, 7).tolist())) for k, v in zip(('position', 'rotation', 'scale'), move)}) for i, move in moves]


def mood_of(part, family, closed):
    """(the mood that a control shows, how much of it). Part of a smile that closes the eyes would be a squint: they stay open."""
    mood, gain = MAP['expressions'].get(family, (None, 0)); return (None, 0) if part == 'eye' and gain < 1 and closed.get(mood, 0) >= CLOSED else (mood, gain)


def control(name, bones, looks, still, closed):
    """The bones of the base's control `name`. bones: [(source id, region, name of an expression -> its move)]; looks: per side (source
    id, direction -> move)."""
    found = CONTROL.fullmatch(name); part, family, side = found.groups() if found else ('', '', None); k = int(side != 'L')
    speech = MAP['vowels'][v[1]] if part == 'mouth' and (v := VOWEL.fullmatch(family)) else None
    if part == 'eye' and family.startswith('offset_'):
        direction = dict(l='lookLeft', r='lookRight', u='lookUp', d='lookDown')[family[-1]]; out = rows([(i, m[direction]) for i, m in looks[k:k+1] if direction in m])
    elif speech or (part, family) == ('eye', 'thinkcloseeyes_a'):out = rows([(i, m[n]) for n in [speech or BLINKS[k]] for i, _, m in bones if n in m])
    else:
        mood, gain = mood_of(part, family, closed); region = part if part == 'mouth' else part+'_'+'LR'[k]; out = rows([(i, m[mood]) for i, r, m in bones if r == region and mood in m], gain)
    # A control without bones is one the clips and moods that use it do not load with.
    return out or rows([(still, np.zeros((3, 3)))])


def paired(curves, names=LIDS):
    """Give the lids of `names` that curves leave out the other's: a base with one eye covered blinks with the other alone."""
    lid = next((c for c in curves if c['control'] in LIDS), None); added = [n for n in LIDS if lid and n in names and n not in {c['control'] for c in curves}]; curves += [dict(lid, control=n) for n in added]; return added


def document(work, bones, looks, still, closed):
    """Rewrite the base's face documents. closed: expression -> how far it closes the eyes, 1 for a blink."""
    doc = read_json(work.root/CONTROLS); poses = {p['name']: p for p in doc['poses']}; names = {c['name'] for c in doc['controls']}; shut = {}
    for c in doc['controls']:c.update(bones=control(c['name'], bones, looks, still, closed), blend_shapes=[])
    for name, weights in MAP['poses'].items():
        if name in poses:poses[name]['weights'] = [dict(control=c, weight=w) for c, w in weights.items() if c in names]
    for group in doc['lipsync_groups']:
        for vowel, pose in group['vowels'].items():
            if (own := f"mouth_{vowel}_{group['label']}_ctrl") in names:poses[pose]['weights'] = [dict(control=own, weight=1.)]
    doc['boneless_controls'] = []; work.write(CONTROLS, doc)
    curves, copies = work.palette['blink']['curves'], work.palette['face_blink_controls']; paired(curves); have = {c['name'] for c in copies}
    copies += [dict(name=n) for n in LIDS if n not in have and n in {c['control'] for c in curves}]
    for c in copies:c['bones'] = control(c['name'], bones, looks, still, closed)
    for name, pose in poses.items():
        total = 0.
        for w in pose['weights']:
            found = CONTROL.fullmatch(w['control'])
            if not found or found[1] != 'eye':continue
            mood, gain = ('blink', 1) if found[2] == 'thinkcloseeyes_a' else mood_of('eye', found[2], closed); total += closed.get(mood, 0)*gain*w['weight']/2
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
    """Fit the expressions to the face bones of the package copy `work` and rewrite its face documents; body: the skeleton.Fit. Returns
    mesh index -> (rig nodes, weights), four a vertex, of the meshes the face bones move."""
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
        looks.append((source.get(eyes[k]), face.looks(k, stand[k]) if iris else {}))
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
        out[at, :k], on[at, :k] = np.take_along_axis(weights, order, 1)[same], spots[order][same]
        made = np.zeros((len(names), len(one), 3))
        for k, c in enumerate(centres):
            mine = np.flatnonzero(weights[:, k]); made[:, mine] += weights[mine, k, None]*moved(face.p[one[mine]], c, [m[:, k] for m in moves])
        left[:, at] -= made[:, same]
        for k, centre in enumerate(centres):places[free[k]] = centre; bones.append((source[free[k]], region[k], named([m[:, k] for m in moves])))
    closed = {}
    if 'blinkLeft' in names or 'blinkRight' in names:
        blink = sum(face.moves[n] for n in BLINKS if n in names); closed = {n: float((face.moves[n]*blink).sum()/max((blink*blink).sum(), 1e-12)) for n in MOODS if n in names}; closed['blink'] = 1.
    closed.update({n: 1e9 for n in MOODS if n in names and model.expressions[n].blocks_blink})
    if not names and not model.morphs:model.left_out.append('expressions')
    elif not any(n in names for n in VOWELS):model.left_out.append('lips')
    if not any(face.irises):model.left_out.append('gaze')
    for j, n in enumerate(names):
        # What the body carries is no part of the face; one whose vertices the face bones cannot take shows nothing.
        moving = np.linalg.norm(face.moves[n], axis=1) > 1e-4; far = np.linalg.norm(left[j], axis=1)[moving&(face.most > .5)]
        if moving.any() and not out[moving].any() or len(far) and (np.percentile(far, 95) > MOST or n not in MOODS and far.max() > FARTHEST):model.left_out.append('approximate_expression:'+n)
    lay_out(work, body, nodes, places, frame); document(work, bones, looks, next(iter(nodes)), closed)
    weights = np.concatenate([out, (face.most-out.sum(1))[:, None], face.weights*~face.on_head], 1); on = np.concatenate([on, np.full((len(on), 1), face.head), face.nodes], 1)
    order = np.argsort(-weights, 1, kind='stable')[:, :4]; weights, on = np.take_along_axis(weights, order, 1), np.take_along_axis(on, order, 1); weights = np.maximum(weights, 0); weights /= weights.sum(1, keepdims=True)
    def shared(i, at):
        """The mesh's binding: the face's where her head holds some of a vertex, else the body's own."""
        nodes, held = body.bound(model.meshes[i]); head = face.most[at, None] > 0; pad = ((0, 0), (0, 4-nodes.shape[1])); return np.where(head, on[at], np.pad(nodes, pad)), np.where(head, weights[at], np.pad(held, pad))
    return {i: shared(i, slice(a, b)) for i, (a, b) in enumerate(zip(face.first, face.first[1:])) if (out[a:b] > 0).any()}


class Shapes:
    """The shapes of a package's meshes. drawn: mesh of the package -> the model's vertex, counted through its meshes, at each of its own."""

    def __init__(self, drawn):self.drawn, self.meshes, self.rows, self.controls = drawn, {m: [] for m in drawn}, [], []

    def add(self, control, moved):
        """A shape that moves the model's vertices by `moved`, in a mesh's axes, with a face control of its name; returns whether a mesh has it."""
        found = False
        for mesh, vertices in self.drawn.items():
            here = moved[vertices]; at = np.flatnonzero(here.any(1))
            if not len(at):continue
            row = np.zeros(len(at), DELTA); row['vertex'], row['position'] = at, here[at]; self.meshes[mesh].append(dict(name=control, first=sum(map(len, self.rows)), count=len(at))); self.rows.append(row); found = True
        if found:self.controls.append(dict(name=control, bones=[], blend_shapes=[dict(name=control, max_weight=1.)]))
        return found

    def write(self, work):
        streams = {m: {a['source_channel']: a['file'] for d in work.source['draws'] if d['mesh'] == m for a in d['attributes']} for m in self.drawn}
        work.write(SHAPES, dict(schema='endfield-face-shapes/v1', clips={}, deltas=dict(file=DELTAS), meshes=[
            dict(mesh=mesh, vertex_count=len(self.drawn[mesh]), shapes=own, streams=[dict(channel=c, file=streams[mesh][c]) for c in POSITIONS if streams[mesh].get(c) == streams[mesh][0]])
            for mesh, own in self.meshes.items() if own]))
        work.place(DELTAS).write_bytes(np.concatenate(self.rows).tobytes()); work.pack['animation']['data'] += [dict(file=f) for f in (SHAPES, DELTAS)]


def morphs(model, body, axes, shapes):
    """Add to `shapes` every morph of a file for MMD that moves something on her head, exactly as the file has it; returns the names a dance calls them by.
    axes: from the rig's to a mesh's."""
    first = np.cumsum([0, *(len(m.positions) for m in model.meshes)]); rig = np.concatenate([body.placed(m) for m in model.meshes]); sides = halves(body, rig)
    head = below(model.bones, model.humanoid['head']); on_head = np.concatenate([(m.weights*head[m.joints]).sum(1) for m in model.meshes]) > .5
    moves, named, known = np.zeros_like(rig), {}, set()
    for k, (name, (key, part)) in enumerate(model.morphs.items()):
        # A dance names the first of those it cannot tell apart.
        if morph_key(name) in known:continue
        moves[:] = 0
        for i, m in enumerate(model.meshes):
            if key in m.morphs:at, way = m.morphs[key]; moves[first[i]+at] = way@RIG@axes
        if not (moves.any(1)&on_head).any():continue
        own = []
        for side, share in ((None, None),) if part == 'mouth' else zip('LR', sides):
            control = f'{part}_model_{k}_{side}_ctrl' if side else f'{part}_model_{k}_ctrl'
            if shapes.add(control, moves if share is None else moves*share[:, None]):own.append(dict(control=control, weight=1.))
        if own:named[name] = own; known.add(morph_key(name))
    return named


def shapes(work, model, body, drawn, axes):
    """Keep the morphs() of a file as shapes, with a control for each."""
    out = Shapes(drawn); named = morphs(model, body, axes, out)
    if not named:return
    doc = read_json(work.root/CONTROLS); doc['controls'] += out.controls; work.write(CONTROLS, doc); work.write(DANCES, dict(morphs=named)); out.write(work); work.pack['animation']['data'].append(dict(file=DANCES))
