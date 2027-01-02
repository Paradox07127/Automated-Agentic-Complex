"""The net of her body that cloth lies on: her skin as few triangles, never drawn. Where the model has no skin it is open."""
from types import SimpleNamespace
import numpy as np
from . import geometry as g
from .cloth import skinning
from .parts import HEAD

MOST = 2500       # triangles
LONGEST = .07     # metres of an edge, so that the net bends where she does
SEAM = .005       # metres between two parts that are one skin
SMALL = .08       # metres round a hole that is closed: a finger's stump, no wrist
FINGERS = ('Index', 'Middle', 'Ring', 'Little')
OPEN = 1          # a flag of a face, shifted by k: she goes on over the edge across from corner k, but the model has no skin there


def skin(package, scene):
    """Her skin as drawn at first, and of the other states of the switches what lies where that has none."""
    found = [p for p in scene if p.skin and p.drawn(package.state)]
    for p in scene:
        if p.skin and p not in found and not any(len(near := p.near(q)) and (g.nearest(p.points, near)[2] < .015).mean() > .5 for q in found):found.append(p)
    return found


def joined(parts):
    """(points, faces, the name of each human bone, its share in each point) of parts as one mesh, joined over seams."""
    slots = sorted({slot for p in parts for slot in p.slots}); points, faces, shares = [], [], []; base = 0
    for p in parts:
        first = np.zeros(len(p.points), int); first[p.of] = np.arange(len(p.of)); own = np.zeros((len(p.points), len(slots)))
        for k, slot in enumerate(p.slots):own[:, slots.index(slot)] += p.shares[first, k]
        points.append(p.points); faces.append(p.faces+base); shares.append(own); base += len(p.points)
    points, of = g.weld(np.concatenate(points)); own = np.zeros((len(points), len(slots))); own[of] = np.concatenate(shares); faces = of[np.concatenate(faces)]
    faces = faces[(faces != faces[:, [1, 2, 0]]).all(1)]
    return points, faces[np.sort(np.unique(np.sort(faces, 1), axis=0, return_index=True)[1])], np.array(slots), own


def used(points, faces, *more):
    """The points that faces use, and the faces and the rows of more by their new numbers."""
    which, faces = np.unique(faces, return_inverse=True); return points[which], faces.reshape(-1, 3), *(one[which] for one in more)


def parted(points, faces, shares):
    """The same with a point of its own for each of two parts that share points and no edge."""
    edge, owner = g.edges(faces); same = (edge[1:] == edge[:-1]).all(1); part = g.components(len(faces), np.column_stack([owner[:-1], owner[1:]])[same])
    which, new = np.unique(part[:, None]*len(points)+faces, return_inverse=True); which %= len(points); return points[which], new.reshape(-1, 3), shares[which]


def mitten(points, inner, rows=5, ways=16):
    """(points, faces) of a closed tube round the fingers, whose points these are, from inside the palm to their tips. inner is the place of the wrist."""
    way = points.mean(0)-inner; way /= np.linalg.norm(way); s = points@way; at = np.linspace(s.min()-.012, s.max()-.003, rows); flat = points-s[:, None]*way
    side = np.linalg.svd(flat-flat.mean(0), full_matrices=False)[2][0]; axes = np.array([side, np.cross(way, side)]); rings = []
    turn = np.arange(2*ways)*np.pi/ways; look = np.column_stack([np.cos(turn), np.sin(turn)]); slope = look@look.T
    for k in at:
        near = points[np.abs(s-max(k, s.min()+.004)) < max(.008, (at[1]-at[0])*.75)]@axes.T; middle, half = (near.min(0)+near.max(0))/2, np.ptp(near, 0)/2+.001
        # The hull of the fingers there, as far as it reaches each way; a hand is flat, so as wide as it is thick while it is measured.
        reach = ((near-middle)/half@look.T).max(0); far = np.where(slope > .1, reach/np.maximum(slope, .1), np.inf).min(1)[::2]
        rings.append(np.concatenate([(middle+far[:, None]*look[::2]*half)@axes, middle[None]@axes])+way*k)
    count = ways+1; faces = [f for r in range(rows-1) for j in range(ways) for a, b in [(r*count+j, r*count+(j+1) % ways)] for f in ((a, b, a+count), (b, b+count, a+count))]
    last = (rows-1)*count; faces += [f for j in range(ways) for k in [(j+1) % ways] for f in ((k, j, ways), (last+j, last+k, last+ways))]; rings[-1][-1] += way*.003
    return np.concatenate(rings), np.array(faces)


def loops(faces):
    """The rings of points that the open edges make, each in the order of its faces."""
    after = {}; edge = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]); _, of, count = np.unique(np.sort(edge, 1), axis=0, return_inverse=True, return_counts=True)
    for a, b in edge[count[of.reshape(-1)] == 1].tolist():after.setdefault(a, []).append(b)
    while after:
        ring = [next(iter(after))]
        while after.get(ring[-1]):
            a = ring[-1]; ring.append(after[a].pop())
            if not after[a]:del after[a]
            if ring[-1] == ring[0]:yield ring[:-1]; break
        else:after.pop(ring[-1], None)


def close(points, faces, shares):
    """Closes the small holes with a point in their middle."""
    more, new, held = [], [], []
    for ring in loops(faces):
        at = points[ring]
        if np.linalg.norm(at-np.roll(at, -1, 0), axis=1).sum() > SMALL:continue
        middle = len(points)+len(more); more.append(at.mean(0)); held.append(shares[ring].mean(0)); new += [(b, a, middle) for a, b in zip(ring, ring[1:]+ring[:1])]
    return (np.concatenate([points, more]), np.concatenate([faces, new]), np.concatenate([shares, held])) if new else (points, faces, shares)


def fewer(points, faces, shares, most):
    """(points, faces) of the same surface with at most `most` faces or as few as can be: edges are taken away where the surface and
    what moves it change least. Many at a time, no two of which touch the same face."""
    points, shares, n = points.copy(), shares.copy(), len(points); corners = points[faces]; normal, area = g.normals(points, faces)
    def planes(at, way, weight):
        row = np.column_stack([way, -(way*at).sum(1)]); return weight[:, None, None]*row[:, :, None]*row[:, None]
    form = np.zeros((n, 4, 4)); own = planes(corners[:, 0], normal, area)
    for k in range(3):np.add.at(form, faces[:, k], own)
    edge, owner = g.edges(faces); alone = np.unique(edge, axis=0, return_index=True, return_counts=True); rim = alone[1][alone[2] == 1]; ends = edge[rim]
    along = points[ends[:, 1]]-points[ends[:, 0]]; wall = np.cross(along, normal[owner[rim]]); length = np.linalg.norm(along, axis=1); wall = planes(points[ends[:, 0]], wall/np.maximum(length, 1e-12)[:, None], 4*length**2)
    for k in range(2):np.add.at(form, ends[:, k], wall)
    refused, went = np.zeros(0, int), False  # went: something has changed since an edge was last asked again
    while len(faces) > most:
        edge, count = np.unique(g.edges(faces)[0], axis=0, return_counts=True); a, b = edge.T; border = np.zeros(n, bool); border[edge[count == 1]] = True
        both = form[a]+form[b]; middle = (points[a]+points[b])/2; weight = np.trace(both[:, :3, :3], axis1=1, axis2=2)*1e-3+1e-15
        place = np.linalg.solve(both[:, :3, :3]+weight[:, None, None]*np.eye(3), (weight[:, None]*middle-both[:, :3, 3])[:, :, None])[:, :, 0]
        for one, other in ((a, b), (b, a)):place = np.where((border[one] & ~border[other])[:, None], points[one], place)
        length = np.linalg.norm(points[a]-points[b], axis=1); far = np.linalg.norm(place-middle, axis=1) > length; place[far] = middle[far]; row = np.column_stack([place, np.ones(len(place))])
        # What bends her: linear weights over an edge are off by about its length times what they change.
        cost = np.einsum('ni,nij,nj->n', row, both, row)+.02*length**4*((shares[a]-shares[b])**2).sum(1); cost += 1e-9*length**2
        key = a*n+b; cost[(count > 1) & border[a] & border[b]] = np.inf; cost[np.isin(key, refused)] = np.inf
        order = np.argsort(cost, kind='stable'); rank = np.empty(len(order), int); rank[order] = np.arange(len(order)); least = np.full(n, len(order))
        for end in (a, b):np.minimum.at(least, end, rank)
        ring = least.copy()
        for one, other in ((a, b), (b, a)):np.minimum.at(ring, one, least[other])
        chosen = np.flatnonzero((rank == ring[a]) & (rank == ring[b]) & np.isfinite(cost)); chosen = chosen[np.argsort(rank[chosen])][:max(1, (len(faces)-most+1)//2)]
        chosen = chosen[(rank[chosen] < .3*len(order)) | (np.arange(len(chosen)) == 0)]
        if not len(chosen):
            if not went:break
            refused, went = refused[:0], False; continue
        # Of each point and each face the edge that takes it away or moves it: one at most.
        at = np.full(n, -1); at[a[chosen]] = at[b[chosen]] = np.arange(len(chosen)); moved = points.copy(); moved[a[chosen]] = moved[b[chosen]] = place[chosen]; near = at[faces]; touched = near.max(1)
        gone = (near >= 0).sum(1) == 2; stays = (touched >= 0) & ~gone; bad = np.zeros(len(chosen), bool)
        new = np.cross(moved[faces[:, 1]]-moved[faces[:, 0]], moved[faces[:, 2]]-moved[faces[:, 0]]); size = np.linalg.norm(new, axis=1); turned = (new*g.normals(points, faces)[0]).sum(1) < .5*size
        longest = np.max([np.linalg.norm(moved[faces[:, k]]-moved[faces[:, k-1]], axis=1) for k in range(3)], 0); bad[touched[stays & (turned | (longest > LONGEST) | (size < .1*longest**2))]] = True
        # One sheet stays one: the two ends have no common neighbour but those of the faces between them.
        pair = np.concatenate([edge, edge[:, ::-1]]); pair = pair[at[pair[:, 0]] >= 0]; common = np.unique(np.column_stack([at[pair[:, 0]], pair[:, 1], pair[:, 0]]), axis=0)
        again = (common[1:, :2] == common[:-1, :2]).all(1); bad |= np.bincount(common[1:][again][:, 0], minlength=len(chosen)) != count[chosen]
        refused = np.concatenate([refused, key[chosen[bad]]]); good = chosen[~bad]; went |= len(good) > 0; points[a[good]] = place[good]; form[a[good]] += form[b[good]]; shares[a[good]] = (shares[a[good]]+shares[b[good]])/2
        to = np.arange(n); to[b[good]] = a[good]; faces = to[faces]; faces = faces[(faces != faces[:, [1, 2, 0]]).all(1)]
    return used(points, faces)[:2]


def within(points, own, corners, label):
    """Which points lie inside a part other than their own: what each part's faces, label says which, span as seen from a point is the whole
    sphere there, and none of it outside. Each part by itself, for two that are open would hide each other."""
    found = []; order = np.argsort(label, kind='stable'); corners, label = corners[order], label[order]; parts, first = np.unique(label, return_index=True)
    for some, mine in zip(np.array_split(points, len(points)//64+1), np.array_split(own, len(points)//64+1)):
        a, b, c = (corners[None, :, k]-some[:, None] for k in range(3)); x, y, z = (np.linalg.norm(v, axis=2) for v in (a, b, c)); dot = lambda u, v:(u*v).sum(2)
        angle = np.add.reduceat(2*np.arctan2(dot(a, np.cross(b, c)), x*y*z+dot(a, b)*z+dot(b, c)*x+dot(c, a)*y), first, 1); found.append(((angle > 2*np.pi) & (parts[None] != mine[:, None])).any(1))
    return np.concatenate(found)


def outside(points, faces):
    """(points, faces, flags of each face): without what lies inside another part of her, and the places marked where she is open."""
    label = g.components(len(points), faces); inside = within(points, label, points[faces], label[faces[:, 0]])
    points, faces, label = used(points, faces[~inside[faces].all(1)], label); flags = np.zeros(len(faces), int)
    edge = np.concatenate([np.column_stack([faces[:, (k+1) % 3], faces[:, (k+2) % 3]]) for k in range(3)]); _, of, count = np.unique(np.sort(edge, 1), axis=0, return_inverse=True, return_counts=True)
    rim = np.flatnonzero(count[of.reshape(-1)] == 1); middle = points[edge[rim]].mean(1); own = label[edge[rim, 0]]; owner = label[faces[:, 0]]
    goes_on = within(middle, own, points[faces], owner) | (g.nearest(middle, points[faces], lambda rows:own[rows][:, None] != owner)[2] < SEAM)
    for k in rim[~goes_on]:flags[k % len(faces)] |= OPEN << k//len(faces)
    return points, faces, flags


def make(package, scene, base):
    """{'mesh': whose palette moves it, 'points', 'faces', 'flags', 'joints', 'weights'}, or None for a model without skin below the head."""
    parts = skin(package, scene)
    if not parts:return None
    whole, faces, slots, shares = joined(parts); main = slots[shares[faces].sum(1).argmax(1)]; her = ~np.isin(main, [slot for slot in HEAD if slot != 'neck']); tubes = []
    for side in ('left', 'right'):
        finger = [next((one for one in FINGERS if str(slot).startswith(side+one)), '') for slot in main]; mine = np.array([one != '' for one in finger]); wrist = package.joint(side+'Hand', base)
        # One finger is no finer than the arm that ends in it.
        if wrist is not None and len({*finger}) > 2:tubes.append(mitten(whole[np.unique(faces[mine])], wrist)); her &= ~mine
    if not her.any():return None
    points, faces, shares = close(*parted(whole, faces[her], shares)); points, faces = fewer(points, faces, shares, MOST-sum(len(f) for _, f in tubes))
    for p, f in tubes:faces = np.concatenate([faces, f+len(points)]); points = np.concatenate([points, p])
    points, faces, flags = outside(points, faces); mesh = package.frame(parts, base); away = np.array([g.nearest(points, p.points[p.faces])[2] for p in parts]).argmin(0); joints, weights = np.zeros((len(points), 4), int), np.zeros((len(points), 4))
    for k in np.unique(away):mine = away == k; joints[mine], weights[mine] = skinning(package, SimpleNamespace(frame=mesh), parts[k], points[mine])
    return {'mesh': mesh, 'points': points, 'faces': faces, 'flags': flags, 'joints': joints, 'weights': weights}
