"""The cloth of a garment: one connected mesh of particles over its sheets."""
import os.path
import numpy as np
from . import geometry as g, remesh, sheets
from .parts import LIMITS, RULES, goes_round


class Unmade(ValueError):
    """Why there can be no cloth for a garment."""


class Piece:
    """One sheet of particles: points, faces, the part it comes from, around, the limb that
    passes through it or None, joints and weights in the palette of the frame mesh."""
    def __init__(self, points, faces, part, around, skin):
        self.points, self.faces, self.part, self.around = points, faces, part, around; self.joints, self.weights = skin


class Cloth:
    """All pieces as one mesh. layer is the piece of each face, pieces the parts by piece, role what becomes of each part:
    'cloth' and 'trim' follow point by point, 'hard' as one; order the pieces as they were sewn on, without those that could not be."""


def skinning(package, garment, part, points):
    data = package.load(part.mesh); paths = package.paths[garment.frame]; own = package.paths[part.mesh]
    first = np.zeros(len(part.points), int); first[part.of] = part.vertices
    found, bary, _ = g.nearest(points, part.points[part.faces]); vertex = first[part.faces[found]]
    table = np.zeros((len(points), len(own)))
    np.add.at(table, (np.arange(len(points))[:, None, None], data.joints[vertex]), bary[:, :, None]*data.weights[vertex])
    human = {path: slot for slot, path in package.bones.items()}
    def home(path):
        """The bone itself, else the nearest above it; of a human bone the palette lacks, one that hangs on it. Where none of
        them is there, the one whose way from the root goes along with its longest."""
        at = path
        while at and at not in paths:
            hang = np.flatnonzero(package.slots[garment.frame] == human[at]) if at in human else ()
            if len(hang):return min(hang, key=lambda k:paths[k].count('/'))
            at = at.rpartition('/')[0]
        return paths.index(at) if at else max(range(len(paths)), key=lambda k:len(os.path.commonprefix([path.split('/'), paths[k].split('/')])))
    full = np.zeros((len(points), len(paths)))
    for k in np.flatnonzero(table.any(0)):full[:, home(own[k])] += table[:, k]
    top = np.argsort(-full, 1, kind='stable')[:, :4]; weights = np.take_along_axis(full, top, 1)
    return np.where(weights > 0, top, 0), weights/weights.sum(1, keepdims=True)


def sheet_pieces(package, garment, number, around, spacing):
    part = garment.parts[number]; points, faces = sheets.clean(part.points, part.faces)
    faces = faces[sheets.front(points, faces, LIMITS['wall'])]; label = g.components(len(points), faces)[faces[:, 0]]
    size = np.bincount(label, g.normals(points, faces)[1])
    for one in np.flatnonzero(size > .05*size.sum()):
        used, mine = np.unique(faces[label == one], return_inverse=True); mine = mine.reshape(-1, 3); own = points[used]
        edge = g.open_edges(mine); border = np.linalg.norm(own[edge[:, 0]]-own[edge[:, 1]], axis=1).sum()
        width = 2*size[one]/border if border else np.inf
        new, mesh = remesh.even(own, mine, min(spacing, 3*width), LIMITS['thinnest'])
        yield Piece(new, mesh, number, around, skinning(package, garment, part, new))


def band(package, garment):
    """A tube round the limb that runs through the middle of what a band is made of."""
    limb, = garment.limbs; points = np.concatenate([g.spread(p.points, p.faces, .005) for p in garment.parts if p.share(limb.slots).mean() > .5]); along, angle, radius = limb.place(points)
    rows = max(3, round(np.ptp(along)/LIMITS['spacing'])+1); around = max(8, round(2*np.pi*np.median(radius)/LIMITS['spacing'])); turn = np.arange(around)*2*np.pi/around
    far = np.abs((angle[None]-turn[:, None]+np.pi) % (2*np.pi)-np.pi); near = [np.median(radius[one < max(one.min()+1e-6, np.pi/around)]) for one in far]
    k = min(np.searchsorted(limb.starts, np.median(along), 'right')-1, len(limb.axes)-1); at = np.linspace(along.min(), along.max(), rows)-limb.starts[k]
    tube = np.array([limb.joints[k]+limb.axes[k]*t+r*(np.cos(a)*limb.sides[k]+np.sin(a)*limb.ups[k]) for t in at for r, a in zip(near, turn)])
    if limb.slots[k].endswith(('Foot', 'Toes')):tube[:, package.up] = np.maximum(tube[:, package.up], points[:, package.up].min())  # a shoe stands on it
    faces = np.array([f for i in range(rows-1) for j in range(around) for a, b in [(i*around+j, i*around+(j+1) % around)] for f in ((a, b, a+around), (b, b+around, a+around))])
    return Piece(tube, faces, 0, limb, skinning(package, garment, garment.parts[0], tube))


def make(package, garment):
    """The Cloth of a garment, its net as fine as its fabric asks for and the most particles allow."""
    spacing = RULES['materials'][garment.material].get('spacing', LIMITS['spacing']); cloth = banded(package, garment) if garment.band else sewn(package, garment, spacing)
    while len(cloth.points) > LIMITS['particles'] and spacing < LIMITS['spacing']:
        spacing = min(LIMITS['spacing'], spacing*max(1.05, (len(cloth.points)/LIMITS['particles'])**.5)); cloth = sewn(package, garment, spacing)
    cloth.rings, cloth.limbs = rings(garment, cloth, spacing, LIMITS['band' if garment.band else 'shortest'])
    if not cloth.rings:raise Unmade('its cloth goes round no limb')
    return cloth


def banded(package, garment):
    cloth = sew([band(package, garment)], package.up, LIMITS['spacing']); cloth.role = dict.fromkeys(range(len(garment.parts)), 'trim'); return cloth


def sewn(package, garment, spacing):
    parts, role, pieces = garment.parts, {}, []
    off = lambda points:np.min([g.nearest(points, p.points[p.faces])[2] for p in pieces], 0)
    for number, part in sorted(enumerate(parts), key=lambda one:(one[0] != 0, -one[1].area)):
        around = next((limb for limb in garment.limbs if goes_round(limb, part.points, part.faces)), None)
        if number and not around and np.ptp(part.points, axis=0).max() < LIMITS['clothLength']:role[number] = 'hard';continue
        if pieces:
            away = off(part.points)
            if (away < LIMITS['trim' if around else 'wall']).mean() > .9:role[number] = 'trim';continue
            if away.min() > 2*LIMITS['touch']:role[number] = 'hard';continue
        role[number] = 'cloth'; pieces += sheet_pieces(package, garment, number, around, spacing)
    cloth = sew(pieces, package.up, spacing); cloth.role = role; held = {cloth.pieces[k] for k in cloth.order}
    for number in {*cloth.pieces}-held:role[number] = 'hard'
    return cloth


def sew(pieces, up, spacing):
    """One mesh of all pieces: each is sewn to the nearest one already in it, at the end a limb comes in
    by, or at the top, along the axis up, where no limb passes through. One with no edge to sew it by stays out."""
    cloth = Cloth(); cloth.pieces, cloth.around = [p.part for p in pieces], [p.around for p in pieces]; first, left = pieces[0], list(range(1, len(pieces))); cloth.order = [0]
    points, faces, layer = first.points, first.faces, np.zeros(len(first.faces), int); skin = [first.joints, first.weights]
    while left:
        number = min(left, key=lambda k:g.nearest(pieces[k].points, points[faces])[2].min()); left.remove(number); piece = pieces[number]
        away = g.nearest(piece.points, points[faces])[2]; close = np.flatnonzero(away < max(LIMITS['touch'], away.min()+.005))
        if piece.around:
            along = piece.around.place(piece.points)[0]; edge = np.unique(g.open_edges(piece.faces)); close = np.intersect1d(close, edge[along[edge] < along.mean()])
        else:close = close[piece.points[close, up] > piece.points[close, up].max()-2*spacing]
        base = len(points); joined = piece.points.copy(); same = {}
        length = np.linalg.norm(piece.points[close][:, None]-points[None], axis=2)
        for k in np.argsort(length, axis=None):
            i, j = divmod(k, len(points)); mine = close[i]
            if length[i, j] > .8*spacing:break
            if mine in same or j in same.values():continue
            old = joined[mine].copy(); joined[mine] = points[j]; round_it = piece.faces[(piece.faces == mine).any(1)]
            kept = (g.normals(joined, round_it)[0]*g.normals(piece.points, round_it)[0]).sum(1) > .5
            if kept.all() and g.thinness(joined, round_it).min() > LIMITS['thinnest']:same[mine] = j
            else:joined[mine] = old
        new = np.setdiff1d(np.arange(len(joined)), list(same)); number_of = np.zeros(len(joined), int); number_of[new] = base+np.arange(len(new))
        for mine, j in same.items():number_of[mine] = j
        added = number_of[piece.faces]; points = np.concatenate([points, joined[new]])
        if len(same) < 2:
            if (between := bridge(points, faces, added)) is None:points = points[:base];continue
            added = np.concatenate([added, between])
        skin = [np.concatenate([a, b[new]]) for a, b in zip(skin, (piece.joints, piece.weights))]; cloth.order.append(number)
        faces = np.concatenate([faces, added]); layer = np.concatenate([layer, np.full(len(added), number)])
    cloth.points, cloth.faces, cloth.layer, (cloth.joints, cloth.weights) = points, faces, layer, skin
    return cloth


def bridge(points, faces, added):
    """Two faces from an open edge of the added ones to the nearest edge of the others that gives them a fair shape; None without one."""
    a = g.open_edges(added); b = np.unique(g.edges(faces)[0], axis=0); b = np.concatenate([b, b[:, ::-1]])
    far = np.linalg.norm(points[a[:, 0]][:, None]-points[b[:, 0]], axis=2)+np.linalg.norm(points[a[:, 1]][:, None]-points[b[:, 1]], axis=2)
    for k in np.argsort(far, axis=None):
        (p, q), (r, s) = a[k//len(b)], b[k % len(b)]; new = np.array([[p, q, r], [q, s, r]])
        if len({p, q, r, s}) == 4 and g.thinness(points, new).min() > LIMITS['thinnest']:return new


def rings(garment, cloth, step, shortest):
    """([(particle, ring, angle, metres from the root of the limb)] of the particles that go round a limb, limb by limb
    and ring by ring, [(limb, its first ring, how many)])."""
    found, limbs = [], []
    for limb in garment.limbs:
        begin = len(found); spans = [(np.unique(faces), goes_round(limb, cloth.points, faces, shortest=shortest)) for faces in (cloth.faces[cloth.layer == k] for k in sorted(cloth.order))]
        spans = [(limb.place(cloth.points[used]), used, span) for used, span in spans if span]
        for start in np.arange(min((span[0] for *_, span in spans), default=0), max((span[1] for *_, span in spans), default=0), step):
            best = None
            for (along, angle, radius), used, _ in spans:
                band = (along >= start) & (along < start+step) & (radius < LIMITS['reach']); turn = np.sort(angle[band])
                if len(turn) < 5 or np.diff(turn, append=turn[0]+2*np.pi).max() > np.pi/2:continue
                if best is None or radius[band].mean() < best[0]:best = radius[band].mean(), used[band], angle[band], along[band]
            if best:order = np.argsort(best[2]); found.append([a[order] for a in best[1:]])
        if len(found) > begin:limbs.append((limb, begin, len(found)-begin))
    return [(p, k, a, t) for k, one in enumerate(found) for p, a, t in zip(*one)], limbs
