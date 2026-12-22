"""Bones and springs for hair and cloth that the file gives none.

Bones the file has for hair, cloth, a tail or ears only get springs. Hair that is stiff on the head gets a chain a lock, and a skirt or a long
coat a ring of chains round the hips. What springs already move stays as it is, and so does what cannot be told from the body."""
from collections import Counter
import heapq
import re

import numpy as np

from . import cloth, parts
from .model import Bone, Spring

# What a chain is -> (how much of its angle the solver gives back at its root and tip, the radius of its bones there in metres, the share of its speed it loses in a frame).
SWINGS = dict(Hair=((.35, .2), (.008, .012), .12), Tail=((.4, .3), (.03, .02), .12), Ear=((.8, .7), (.01, .01), .2), Ribbon=((.3, .2), (.01, .01), .12), Skirt=((.3, .15), (.03, .05), .12), Coat=((.3, .15), (.03, .05), .12))
# The most chains of hair.
LOCKS = 40
# Directions a level round her is looked at in.
WAYS = 72
# How far apart the levels are, in thighs, and how many of them are the hips'.
STEP, HIPS = .075, 6


def joined(count, edges):
    """Each of `count` things' group, by the pairs of them that belong together."""
    root = np.arange(count)
    while True:
        low = np.minimum(root[edges[:, 0]], root[edges[:, 1]]); new = root.copy()
        np.minimum.at(new, edges[:, 0], low); np.minimum.at(new, edges[:, 1], low); new = new[new]
        if (new == root).all():return np.unique(root, return_inverse=True)[1].reshape(-1)
        root = new


def far(places, edges, start):
    """How far each place is from the nearest of `start` (a mask) along the edges."""
    length = np.tile(np.linalg.norm(places[edges[:, 0]]-places[edges[:, 1]], axis=1), 2); both = np.concatenate([edges, edges[:, ::-1]]); order = np.argsort(both[:, 0], kind='stable')
    begin = np.searchsorted(both[order, 0], np.arange(len(places)+1)).tolist(); to, length = both[order, 1].tolist(), length[order].tolist(); out = np.where(start, 0, np.inf).tolist(); queue = [(0., int(i)) for i in np.flatnonzero(start)]
    while queue:
        d, i = heapq.heappop(queue)
        if d > out[i]:continue
        for k in range(begin[i], begin[i+1]):
            if (new := d+length[k]) < out[to[k]]:out[to[k]] = new; heapq.heappush(queue, (new, to[k]))
    return np.array(out)


def alike(groups):
    """[(a group, the places in `groups` that hold it)]."""
    order = np.argsort(groups, kind='stable'); names, first = np.unique(groups[order], return_index=True); return list(zip(names.tolist(), np.split(order, first[1:])))


def hang(model, name, kind, parent, places, swings, ring=None):
    """Add bones at `places`, each the child of the one before, below the bone `parent`, and their spring; returns them."""
    first = len(model.bones); model.bones += [Bone('%s_%d' % (name, k), parent if not k else first+k-1, np.array(p, float)) for k, p in enumerate(places)]
    bones = list(range(first, len(model.bones))); spring(model, name, kind, bones, swings, ring); return bones


def spring(model, name, kind, bones, swings, ring=None):
    """Add the spring of a chain whose numbers come out of cloth.numbers() as `swings`."""
    restore, radius, drag = swings; at = np.array([model.bones[b].head for b in bones]); length = np.maximum(np.linalg.norm(np.diff(at, axis=0), axis=1), 1e-4); depth = np.append(0, np.cumsum(length))/length.sum()
    kept = (1-.2*(restore[0]+(restore[1]-restore[0])*depth[1:]))**4.5; pull = 60*length*(1-kept)/kept
    model.springs.append(Spring(kind+':'+name, bones, np.append(pull, pull[-1]), np.zeros((len(bones), 3)), np.full(len(bones), drag), radius[0]+(radius[1]-radius[0])*depth, [], ring))


class Shape:
    """The model's triangles in one list. piece: each vertex's connected piece.  kind: each triangle's, an index into parts.KINDS.  under: each bone's humanoid slot, its
    own or the nearest above it.  region: that slot's part of the body, as cloth.region().  own: the bones that are no body bones.  swings: those a spring moves."""

    def __init__(self, model):
        self.model = model; self.start = np.cumsum([0]+[len(m.positions) for m in model.meshes]); self.points = np.concatenate([m.positions for m in model.meshes]); self.triangles, self.kind = [np.empty((0, 3), int)], [np.empty(0, int)]
        self.piece = np.full(len(self.points), -1); self.pieces = 0
        for d in parts.decide(model):
            m = model.meshes[d.mesh]; piece, _ = parts.components(m); t = m.triangles+self.start[d.mesh]; self.triangles.append(t); self.kind.append(d.kinds); self.piece[t] = self.pieces+piece[:, None]; self.pieces += int(piece.max())+1
        self.triangles, self.kind = np.concatenate(self.triangles), np.concatenate(self.kind); self.tell()

    def tell(self):
        """Read the bones again, which a new chain adds to."""
        model = self.model; slot = {b: s for s, b in model.humanoid.items()}; self.under = []
        for b, bone in enumerate(model.bones):self.under.append(slot.get(b) or (self.under[bone.parent] if bone.parent >= 0 else 'hips'))
        self.region = np.array([cloth.region(s) for s in self.under]); self.own = np.array([b not in slot for b in range(len(model.bones))]); self.swings = np.zeros(len(model.bones), bool)
        for s in model.springs:self.swings[s.bones] = True
        for b, bone in enumerate(model.bones):self.swings[b] |= self.own[b] and bone.parent >= 0 and self.swings[bone.parent]

    def at(self, slot):return self.model.bones[self.model.humanoid[slot]].head

    def carried(self, bones):
        """Each vertex's weight on the bones a mask picks."""
        return np.concatenate([(m.weights*bones[m.joints]).sum(1) for m in self.model.meshes])

    def of(self, *kinds):return np.isin(self.kind, [parts.KINDS.index(k) for k in kinds])

    def share(self, mask):
        """Per piece the share of its vertices a mask picks."""
        on = self.piece >= 0; return np.bincount(self.piece[on], mask[on], self.pieces)/np.maximum(np.bincount(self.piece[on], minlength=self.pieces), 1)

    def bind(self, at, bones, weights):
        """Give the vertices `at` the four bones and weights a row."""
        weights = weights/weights.sum(1, keepdims=True)
        for i, m in enumerate(self.model.meshes):
            mine = (at >= self.start[i]) & (at < self.start[i+1])
            if mine.any():m.joints, m.weights = m.joints.astype(int), m.weights.copy(); k = at[mine]-self.start[i]; m.joints[k], m.weights[k] = bones[mine], weights[mine]

    def bound(self, at):
        """(bones, weights) of the vertices `at`, the heaviest first."""
        joints, weights = (np.concatenate([getattr(m, a) for m in self.model.meshes])[at] for a in ('joints', 'weights')); order = np.argsort(-weights, 1, kind='stable'); return np.take_along_axis(joints, order, 1).astype(int), np.take_along_axis(weights, order, 1)


def hung(shape, at, grid, column, level, closed=False, stays=None):
    """Bind the vertices `at` to the chains of `grid` (chain, bone from the held one down): each by its place between two chains (column) and two bones (level). Above the first
    bone's place it stays with what carries it, or with what `stays` names for that bone."""
    n, count = grid.shape; row = np.clip(np.floor(level), 0, count-2).astype(int); f = np.clip(level-row, 0, 1)
    left = np.floor(column).astype(int); g = column-left; right = (left+1) % n if closed else np.minimum(left+1, n-1); left = left % n if closed else np.clip(left, 0, n-1)
    joints, weights = shape.bound(at); joints = joints if stays is None else stays[joints]; top = (row == 0)[:, None]; none = np.zeros(len(at)); upper, lower = (np.stack([grid[left, r], grid[right, r]], 1) for r in (row, row+1))
    bones = np.concatenate([np.where(top, joints, np.tile(upper, 2)), lower], 1); shares = np.concatenate([(1-f)[:, None]*np.where(top, weights, np.stack([1-g, g, none, none], 1)), np.stack([f*(1-g), f*g], 1)], 1)
    most = np.argsort(-shares, 1, kind='stable')[:, :4]; shape.bind(at, np.take_along_axis(bones, most, 1), np.take_along_axis(shares, most, 1))


def named(shape):
    """Springs for the model's own bones that hang as hair, cloth, a tail or ears by their names, or a chain of them by what it carries."""
    model = shape.model; count = len(model.bones); held, holds, top, lines, rings = {}, np.zeros(count, bool), np.arange(count), {}, {}
    for m in model.meshes:
        most = np.take_along_axis(m.joints, m.weights.argmax(1)[:, None], 1)[:, 0]
        for b, on in alike(most):held.setdefault(b, []).append((m, on)); holds[b] = True
    parent = np.array([b.parent for b in model.bones])
    for b in range(count):
        if shape.own[b] and parent[b] >= 0 and shape.own[parent[b]]:top[b] = top[parent[b]]
    ends = holds & shape.own
    for b in range(count-1, -1, -1):
        if holds[b] and parent[b] >= 0 and shape.own[b]:holds[parent[b]] = True; ends[parent[b]] = False
    for b in np.flatnonzero(ends):
        line = [int(b)]
        while line[0] != top[b]:line.insert(0, int(parent[line[0]]))
        lines.setdefault(int(top[b]), []).append(line)
    def first(names):return next((k for name in names for k, words in cloth.KINDS if words.search(name)), None)
    for mine in lines.values():
        uses = Counter(b for line in mine for b in line); kinds, parts_at = [], {}
        owned = [[b for b in line if uses[b] == 1] for line in mine]; stem = [(parent[own[0]], re.sub(r'[\d\W_]+|(?<=[\d\W_])[lrLR]$', '', model.bones[own[0]].name)) for own in owned]
        for line, own, name in zip(mine, owned, stem):
            # A bone that branches share names a chain of them and the numbered ones of a row, not a lone bone, which may be stiff.
            kind = first(model.bones[b].name for b in own) or (first(model.bones[b].name for b in line) if len(own) > 1 or stem.count(name) > 1 else None)
            if kind is None and len(line) > 1:
                size = Counter()
                for b in line:
                    for m, on in held.get(b, ()):size[first((model.materials[m.material].name, m.name))] += len(on)
                kind = max(size, key=size.get)
            kinds.append(kind)
            for b in line:parts_at.setdefault(b, set()).add(kind)
        for line, kind in zip(mine, kinds):
            if kind not in SWINGS:continue
            # What branches of several kinds share is still.
            line = [b for b in line if len(parts_at[b]) == 1]; p = np.concatenate([m.positions[on] for m, on in held[line[-1]]]); at = model.bones[line[-1]].head; way = p.mean(0)-at; size = np.linalg.norm(way)
            # What lies all round its bone does not hang from it.
            if size < .4*np.linalg.norm(p-p.mean(0), axis=1).mean() or size < 1e-4:continue
            model.bones.append(Bone(model.bones[line[-1]].name+'_tip', line[-1], at+way/size*float(np.percentile((p-at)@way/size, 95))))
            spring(model, model.bones[line[0]].name, kind, [*line, len(model.bones)-1], SWINGS[kind], rings.setdefault(kind, len(rings)) if kind in cloth.ROUND else None)


def skull(shape, hair):
    """(the middle of her head, how far from it the hair on it reaches), from the skin of her face and the vertices `hair`; None without a face."""
    points = shape.points[np.unique(shape.triangles[shape.of('face', 'skin')])]; low = shape.at('head')[1]; near = points[points[:, 1] > low]; eyes = [s for s in ('leftEye', 'rightEye') if s in shape.model.humanoid]
    if not len(near):return None
    height = np.mean([shape.at(s)[1] for s in eyes]) if eyes else (low+near[:, 1].max())/2; band = near[abs(near[:, 1]-height) < .25*(height-low)]; x = shape.at('head')[0]
    if len(band) < 8:return None
    radius = float(np.percentile(abs(band[:, 0]-x), 85)); middle = np.array([x, height+.2*radius, np.percentile(band[:, 2], 99)-radius]); above = hair[hair[:, 1] > middle[1]]
    return (middle, max(radius, float(np.percentile(np.linalg.norm(above-middle, axis=1), 80)))) if len(above) else None


def line_place(lines, points):
    """Per polyline of `lines` (n, places, 3), (how far along it the nearest place to each point is, how far away)."""
    way = np.diff(lines, axis=1); size = np.maximum(np.linalg.norm(way, axis=2), 1e-6)[..., None]; d = points-lines[:, :-1, None]; t = np.clip((d*way[:, :, None]).sum(3)/size**2, 0, 1); away = np.linalg.norm(d-t[..., None]*way[:, :, None], axis=3)
    best = away.argmin(1)[:, None]; return tuple(np.take_along_axis(a, best, 1)[:, 0] for a in (np.cumsum(size, 1)-size+t*size, away))


def hair(shape):
    """A chain a lock for the hair that the head carries: what hangs free of the hair that lies on the head."""
    model = shape.model; triangles = shape.triangles[shape.of('hair')]; head = shape.region == 'head'
    # Locks that bones of their own move, or that hang from the body, are as the file means them.
    stiff = shape.share(shape.carried(head & ~shape.own) > .9) > .98; mine = triangles[stiff[shape.piece[triangles[:, 0]]]]
    if not len(triangles):return
    def left():
        """Report hair that nothing swings."""
        if shape.carried(shape.swings)[np.unique(triangles)].max() < .5:model.left_out.append('stiff_hair')
    if not len(mine):return left()
    used, t = np.unique(mine, return_inverse=True); points, at = np.unique(np.round(shape.points[used], 4), axis=0, return_inverse=True); at = at.reshape(-1); t = at[t.reshape(-1, 3)]
    if (found := skull(shape, points)) is None:return left()
    middle, cap = found; edges = np.unique(np.sort(np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]), 1), axis=0); edges = edges[edges[:, 0] != edges[:, 1]]
    away = np.linalg.norm(points-middle, axis=1); free = away > 1.15*cap; piece = joined(len(points), edges); held = np.bincount(piece, ~free) > 0; loose = ~held[piece]
    # A lock that begins off the head hangs from its nearest end.
    first = np.full(piece.max()+1, np.inf); np.minimum.at(first, piece, away); start = ~free | loose & (away < first[piece]+.05*cap)
    down = far(points, edges, start); lock = joined(len(points), edges[(~start[edges]).all(1)]); lock[start] = -1; lines, floats = [], []; swung = np.bincount(at, shape.carried(shape.swings)[used]) > 0
    for k, mine in alike(lock):
        if k < 0 or swung[mine].any():continue
        d = down[mine]; length = float(d.max())
        # Shorter ones, and the rim of a cap of hair, are stiff in themselves.
        if length < .75*cap or away[mine].max() < 1.4*cap:
            if loose[mine[0]]:floats.append(mine)
            continue
        lines.append((length, mine))
    if not lines:return left()
    def laid(mine, level, across, n, rows):
        """A lock with n chains side by side: (its points, their levels, how far across it each lies, how many bones long, the chains' places)."""
        p = points[mine]; column = across*(n-1); grid = np.empty((n, rows+1, 3))
        for c in range(n):
            for r in range(rows+1):
                near = np.exp(-((level-r)/.35)**2-((column-c)/.4)**2)+1e-9; grid[c, r] = near@p/near.sum()
        return mine, level, across, rows, grid
    made = []
    for length, mine in sorted(lines, key=lambda r: -r[0]):
        d = down[mine]; p = points[mine]; rows = int(np.clip(round(length/(.6*cap)), 3, 5)); level = d/length*rows; angle = np.arctan2(p[:, 0]-middle[0], p[:, 2]-middle[2]); turned = np.sort(angle); gap = np.diff(turned, append=turned[0]+2*np.pi); i = int(gap.argmax())
        angle = (angle-turned[(i+1) % len(turned)]) % (2*np.pi); low, high = np.percentile(angle, (5, 95)); wide = (high-low)*float(np.median(np.linalg.norm((p-middle)[:, [0, 2]], axis=1))); n = int(np.clip(round(wide/(1.2*cap)), 1, 6))
        made.append(laid(mine, level, np.clip((angle-low)/max(high-low, 1e-6), 0, 1), n, rows))
    # Locks that lie close together share a chain, closer than `room` metres at first.
    room = .25*cap
    def ends(grid):return grid[:, np.minimum(np.arange(6), grid.shape[1]-1)]
    def nearest(points, lines):away = line_place(lines, points)[1].mean(1) if len(lines) else np.array([np.inf]); k = int(away.argmin()); return float(away[k]), k
    while True:
        hosts, guests, chain, lines = [], [], [], np.empty((0, 6, 3))
        for one in made:
            grid = one[4]; away, k = nearest(grid[0], lines) if len(grid) == 1 else (np.inf, 0)
            if away < room:guests.append((one[0], k)); continue
            chain += [(len(hosts), c) for c in range(len(grid))]; hosts.append(one); lines = np.concatenate([lines, ends(grid)])
            if len(lines) > LOCKS:break
        else:break
        # Rather than one lock take a far one's chain, the widest have fewer.
        if room > cap and (most := max(len(one[4]) for one in made)) > 1:made = [laid(*one[:3], most-1, one[3]) if len(one[4]) == most else one for one in made]; room = .25*cap
        else:room *= 1.25
    guests += [(mine, k) for mine in floats for away, k in [nearest(points[mine], lines)] if away < .5*cap]; expand = np.argsort(at, kind='stable'); begin = np.searchsorted(at[expand], np.arange(len(points)+1)); bones = []
    def vertices(mine):
        """(the vertices at the places `mine`, which of `mine` each is at)."""
        rows = [expand[begin[i]:begin[i+1]] for i in mine]; return used[np.concatenate(rows)], np.repeat(np.arange(len(mine)), [len(r) for r in rows])
    for h, (mine, level, across, _, grid) in enumerate(hosts):
        # A tuft that stands up is stiff enough to.
        size = float(np.linalg.norm(np.diff(grid[0], axis=0), axis=1).sum()); restore, radius, drag = SWINGS['Hair']; swings = (.8, .5) if grid[0, -1, 1] > grid[0, 0, 1]-.2*size else restore, tuple(r*cap/.14 for r in radius), drag
        bones.append(np.array([hang(model, 'hair_%d_%d' % (h, c), 'Hair', model.humanoid['head'], line, swings) for c, line in enumerate(grid)])); v, i = vertices(mine); hung(shape, v, bones[h], across[i]*(len(grid)-1), level[i])
    taken = {}
    for mine, k in guests:taken.setdefault(k, []).append(mine)
    for k, locks in taken.items():
        h, c = chain[k]; line = hosts[h][4][c]; step = np.append(0, np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))); at = []
        for mine in locks:d = down[mine]; at.append(line_place(line[None], points[mine[d <= d.min()+.02*cap]])[0].mean()+d)
        v, i = vertices(np.concatenate(locks)); hung(shape, v, bones[h][c:c+1], np.zeros(len(v)), np.interp(np.concatenate(at), step, np.arange(len(line)))[i])


def cut(points, triangles, height):
    """(the triangles that cross the level plane at height, the two ends (x, z) of each one's cut)."""
    c = points[triangles]; above = c[..., 1] > height; on = above.any(1) & ~above.all(1); c, above = c[on], above[on]; lone = np.where(above.sum(1) == 1, above.argmax(1), above.argmin(1)); i = np.arange(len(c)); a = c[i, lone]
    def end(k):b = c[i, (lone+k) % 3]; return (a+((height-a[:, 1])/(b[:, 1]-a[:, 1]))[:, None]*(b-a))[:, [0, 2]]
    return np.flatnonzero(on), np.stack([end(1), end(2)], 1)


def around(points, middle):
    """Which of WAYS directions from the middle a level's points (n, 2) lie in, and how far out."""
    d = points-middle; return ((np.arctan2(d[:, 0], d[:, 1])/(2*np.pi) % 1)*WAYS).astype(int) % WAYS, np.linalg.norm(d, axis=1)


def gaps(filled):
    """[(the first, how many)] of each run of empty places round a circle."""
    if not filled.any():return [(0, len(filled))]
    turn = int(filled.argmax()); edge = np.flatnonzero(np.diff(np.concatenate([[1], np.roll(filled, -turn).astype(int), [1]]))); return [((a+turn) % len(filled), b-a) for a, b in zip(edge[::2].tolist(), edge[1::2].tolist())]


class Legs:
    """Where her legs are at a height."""
    def __init__(self, shape):
        self.lines = [np.array([shape.at(s+b) for b in ('UpperLeg', 'LowerLeg', 'Foot')]) for s in ('left', 'right')]; self.top = np.mean([l[0] for l in self.lines], 0); self.thigh = float(np.mean([np.linalg.norm(l[1]-l[0]) for l in self.lines])); self.floor = float(shape.points[:, 1].min())
    def at(self, height):return np.array([[np.interp(height, l[::-1, 1], l[::-1, k]) for k in (0, 2)] for l in self.lines])


def skirt(shape, sprung):
    """A ring of chains for a skirt or a long coat that hangs stiff from the hips."""
    model = shape.model; legs = Legs(shape); thigh = legs.thigh; triangles = shape.triangles[shape.of('cloth', 'glass', 'emit')]; piece = shape.piece[triangles[:, 0]]
    heights = legs.top[1]+thigh*(.35-STEP*np.arange(66)); heights = heights[heights > legs.floor]
    if thigh < 1e-3 or len(heights) < HIPS+6 or not len(triangles):return
    middles = np.array([legs.at(y).mean(0) for y in heights]); seen, worn, whole = (np.zeros((len(heights), shape.pieces), bool) for _ in range(3)); rows = []
    for r, y in enumerate(heights):
        p, k = sampled(shape.points, triangles, y); k = piece[k]; at = legs.at(y); way, out = around(p, middles[r]); rows.append((k, way, out)); seen[r, k] = True; whole[r] = np.bincount(np.unique(k*WAYS+way)//WAYS, minlength=shape.pieces) >= .6*WAYS
        for leg, other in (at, at[::-1]):
            # Cloth between a leg and the middle goes round that leg alone.
            to = (other-leg)/2; size = max(to@to, 1e-9); along = (p-leg)@to/size; side = abs((p-leg)@np.array([-to[1], to[0]]))/size; worn[r, k[(along > 0) & (along < 1.05) & (side < .5*along)]] = True
    low = shape.points[:, 1] < heights[0]; other = shape.carried(np.isin(shape.region, ('arm', 'head')) | shape.swings) > .5; hangs = np.isin(np.arange(shape.pieces), piece) & (shape.share(low & other) < .1*np.maximum(shape.share(low), 1e-9)); seen, worn = seen[HIPS:], worn[HIPS:]; count = seen.sum(0)
    # The pieces that go round both legs, from the hips to a good way down the thighs.
    whole = whole[HIPS:] & ~worn; last = np.where(whole.any(0), len(whole)-1-whole[::-1].argmax(0), 0); tube = hangs & whole[:2].any(0) & (worn.sum(0) <= .25*count) & (last > 1)
    if not tube.any():
        if not sprung and fused(shape, triangles[hangs[piece]], piece[hangs[piece]], heights[HIPS:], legs):model.left_out.append('stiff_cloth')
        return
    last = HIPS+last[tube].max(); reach = np.zeros((len(heights), WAYS))
    for r, (k, way, out) in enumerate(rows):
        on = tube[k]
        if r <= last:np.maximum.at(reach[r], way[on], out[on]); known = np.flatnonzero(reach[r]); reach[r] = np.interp(np.arange(WAYS), known, reach[r, known], period=WAYS) if len(known) else reach[r-1]
        # A frill hangs below the hem it is sewn to.
        elif r <= last+4:reach[r] = reach[r-1]
    # What is sewn to them, lies on them or hangs under them goes with them.
    drawn = shape.piece >= 0; below, close = np.zeros((2, len(shape.points)), bool); at = np.flatnonzero(drawn & (shape.points[:, 1] < heights[0])); p = shape.points[at]; r = np.clip(np.rint((heights[0]-p[:, 1])/(STEP*thigh)), 0, len(heights)-1).astype(int)
    way, out = around(p[:, [0, 2]], middles[r]); size = reach[r, way]; below[at], close[at] = True, (out > np.where(r < HIPS, .85, .55)*size) & (out < 1.35*size+.03*thigh); mine = tube | hangs & (worn.sum(0) <= .5*count) & (shape.share(below) > 0) & (shape.share(close) > .7*shape.share(below))
    # Slits up both sides part it into flaps.
    def flaps(k, way):filled = np.zeros(WAYS, bool); filled[way[mine[k]]] = True; return sum(n > WAYS/36 for _, n in gaps(filled))
    if np.mean([flaps(k, way) > 1 for k, way, _ in rows[HIPS:last+1]]) >= .5:model.left_out.append('stiff_cloth'); return
    top = min(float(np.percentile(shape.points[drawn & tube[shape.piece], 1], 99)), heights[0]); at = np.flatnonzero(drawn & mine[shape.piece]); swung = shape.carried(shape.swings)[at]
    # Vertices a spring already moves keep it.
    if swung[shape.points[at, 1] < top].mean() < .05 and not ((free := at[swung == 0]).size and ring(shape, triangles[mine[piece]], free, top, legs)):model.left_out.append('stiff_cloth')


def fused(shape, triangles, piece, heights, legs):
    """Whether the largest piece holds the legs and a skirt or robe over them: far below the hips it lies as far before and behind the gap between the legs as before and behind each."""
    t = triangles[piece == np.bincount(piece).argmax()] if len(triangles) else triangles
    for y in heights[:6]:
        p, _ = sampled(shape.points, t, y); at = legs.at(y); middle = at.mean(0); half = abs(at[0, 0]-at[1, 0])/2; x, z = abs(p[:, 0]-middle[0]), p[:, 1]-middle[1]; between, over = z[x < .15*half], z[abs(x-half) < .15*half]
        if not len(between) or not len(over) or not between.max() > .6*over.max() > 0 or not between.min() < .6*over.min() < 0:return False
    return True


def sampled(points, triangles, height):
    """(places (x, z) along the cuts of the level plane at height, the triangle each is on)."""
    i, ends = cut(points, triangles, height); t = np.linspace(0, 1, 5); return (ends[:, None, 0]+t[None, :, None]*(ends[:, 1]-ends[:, 0])[:, None]).reshape(-1, 2), np.repeat(i, len(t))


def ring(shape, triangles, at, top, legs):
    """Hang the cloth `triangles`, whose vertices are `at`, below the height top on chains round the hips; returns whether there is enough of it to."""
    model = shape.model; points = shape.points; thigh = legs.thigh; p, _ = sampled(points, triangles, min(top-.05*thigh, legs.top[1]))
    if not len(p):return False
    middle = (p.min(0)+p.max(0))/2; v = points[at]; low = float(np.percentile(v[:, 1], .5))
    levels = np.linspace(top-.01*thigh, low+.01*thigh, 24); found = []
    for y in levels:p, _ = sampled(points, triangles, y); d = p-middle; found.append((np.arctan2(d[:, 0], d[:, 1]) % (2*np.pi), np.linalg.norm(d, axis=1)))
    if not sum(len(out) for _, out in found[-8:]):return False
    filled = np.zeros(WAYS, bool); filled[(np.concatenate([a for a, _ in found[4:]])/(2*np.pi)*WAYS).astype(int) % WAYS] = True; first, wide = max(gaps(filled), key=lambda g: g[1], default=(0, 0)); closed = wide < WAYS/8
    n = 2*int(np.clip(round(np.pi*float(np.median(np.concatenate([out for _, out in found[-8:]])))/(.35*thigh)), 6, 8)); count = 6 if top-low > .8*thigh else 5
    begin, step = (0., 2*np.pi/n) if closed else ((first+wide+.5)/WAYS*2*np.pi, (WAYS-wide-1)/WAYS*2*np.pi/(n-1))
    def column(angle):
        c = ((angle-begin) % (2*np.pi))/step
        return c if closed else np.where(c > (n-1+2*np.pi/step)/2, 0, np.minimum(c, n-1))
    def apart(c, k):d = abs(c-k); return np.minimum(d, n-d) if closed else d
    angle = np.arctan2(v[:, 0]-middle[0], v[:, 2]-middle[1]) % (2*np.pi); mine = column(angle); hem = np.array([np.percentile(y, 2) if len(y := v[(apart(mine, k) < .6) & (v[:, 1] < top), 1]) else np.nan for k in range(n)])
    radius = np.full((n, len(levels)), np.nan)
    for l, (a, out) in enumerate(found):
        c = column(a)
        for k in range(n):
            if len(r := out[apart(c, k) < .5]):radius[k, l] = np.percentile(r, 75)
    for r in radius:
        if (ok := np.isfinite(r)).any():r[:] = np.interp(-levels, -levels[ok], r[ok])
    if min(np.isfinite(hem).sum(), np.isfinite(radius[:, 0]).sum()) < n/2:return False
    # A gap in the cloth hangs as what lies beside it.
    def whole(v):known = np.flatnonzero(np.isfinite(v)); return np.interp(np.arange(n), known, v[known], **(dict(period=n) if closed else {}))
    hem = whole(hem); radius = np.stack([whole(r) for r in radius.T], 1); grid = np.empty((n, count, 3))
    for k in range(n):
        y = np.linspace(top, hem[k], count); r = np.interp(-y, -levels, radius[k]); a = begin+k*step; grid[k] = np.stack([middle[0]+r*np.sin(a), y, middle[1]+r*np.cos(a)], 1)
    number = 1+max((s.ring for s in model.springs if s.ring is not None), default=-1); restore, size, drag = SWINGS['Skirt']; size = tuple(s*thigh/.38 for s in size)
    bones = np.array([hang(model, 'skirt_%d' % k, 'Skirt', model.humanoid['hips'], line, (restore, size, drag), number) for k, line in enumerate(grid)])
    # What hangs from the hips does not follow a thigh.
    stays = np.arange(len(shape.own)); stays[np.isin(shape.region, ('leg', 'foot')) & ~shape.swings] = model.humanoid['hips']; on = v[:, 1] < top; bottom = np.interp(mine, np.arange(n+1), np.append(hem, hem[0])) if closed else np.interp(mine, np.arange(n), hem)
    joints, weights = shape.bound(at[~on]); shape.bind(at[~on], stays[joints], weights); level = np.clip((top-v[on, 1])/(top-bottom[on])*(count-1), 0, count-1)
    # A skirt's underside, far inside the ring, belongs to no side of it.
    size = np.linalg.norm(grid[..., [0, 2]]-middle, axis=2)[np.rint(mine[on]).astype(int) % n, np.rint(level).astype(int)]; hung(shape, at[on], bones, mine[on], level*np.clip(np.linalg.norm(v[on][:, [0, 2]]-middle, axis=1)/(.55*size), 0, 1), closed, stays); return True


def grow(model):
    """Add chains of bones, their vertex weights and their springs to a Model whose hair or cloth has none."""
    if getattr(model, 'grown', False):return
    model.grown = True; shape = Shape(model); sprung = bool(model.springs)
    if not sprung:named(shape); shape.tell()
    hair(shape); shape.tell(); skirt(shape, sprung)
