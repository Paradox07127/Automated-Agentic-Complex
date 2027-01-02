"""Which parts of the meshes are one garment. A part is triangles that hang together, joined over seams."""
import json, re
from pathlib import Path
import numpy as np
from . import geometry as g
from .package import move

RULES = json.loads((Path(__file__).parent/'rules.json').read_text(encoding='utf-8'))
LIMITS = RULES['limits']
LIMBS = {side+'_'+name: [side+bone for bone in bones] for side in ('left', 'right') for name, bones in (
    ('arm', ('UpperArm', 'LowerArm', 'Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal')), ('leg', ('UpperLeg', 'LowerLeg', 'Foot', 'Toes')))}


class Part:
    """Connected triangles of one mesh. faces name points; vertices are the numbers in the mesh, rest the place of each
    and of its point, which is the same but rounded. when is the condition it is drawn under, {setting: the values}. group is the
    number of the garment or sheet it belongs to, -1 for none."""
    def __init__(self, mesh, level, points, faces, vertices, rest, of, slots, shares, skin, when):
        self.mesh, self.level, self.points, self.faces, self.vertices, self.rest, self.of = mesh, level, points, faces, vertices, rest, of
        self.slots, self.shares, self.skin, self.when, self.group = slots, shares, skin, when, -1  # human bones, and the share of each in each vertex
        self.low, self.high, self.area = points.min(0), points.max(0), g.normals(points, faces)[1].sum()

    def drawn(self, state):return all(state[setting] in values for setting, values in self.when.items())

    def near(self, other):
        """The corners of the faces of another part that may lie within touch of this one."""
        corners = other.points[other.faces]; return corners[((corners.min(1) < self.high+LIMITS['touch']) & (corners.max(1) > self.low-LIMITS['touch'])).all(1)]

    def touches(self, other):
        for one, two in ((self, other), (other, self)):
            corners = one.near(two); points = one.points[((one.points < two.high+LIMITS['touch']) & (one.points > two.low-LIMITS['touch'])).all(1)]
            if len(corners) and len(points) and g.nearest(points, corners)[2].min() < LIMITS['touch']:return True
        return False

    def moves_with(self, other):
        """Whether the human bones that move this part move the other one too. A bracelet under a sleeve does not."""
        return self.shares.mean(0)@[other.share([slot]).max() for slot in self.slots] > .5

    def share(self, slots):return self.shares[:, np.isin(self.slots, slots)].sum(1)


def parts_of(package, mesh, level, matrix):
    """The connected parts of one level of a mesh, moved by matrix, each with one condition. A face that is there again, turned
    round to be seen from both sides, is one face as it comes first, but its vertices are all there."""
    data = package.load(mesh, level); places, of = g.weld(data.points); faces = of[data.faces]
    nodes, node = np.unique(data.when[:, None]*len(places)+faces, return_inverse=True); node = node.reshape(-1, 3); label = g.components(len(nodes), node)[node[:, 0]]
    once = np.zeros(len(faces), bool); once[np.unique(np.column_stack([data.when, np.sort(faces, 1)]), axis=0, return_index=True)[1]] = True; slots, slot = np.unique(package.slots[mesh], return_inverse=True)
    shares = np.zeros((len(data.points), len(slots))); skin = re.search(RULES['skinNames'], mesh+' '+package.materials[mesh], re.I) is not None
    for k in range(4):np.add.at(shares, (np.arange(len(shares)), slot[data.joints[:, k]]), data.weights[:, k])
    places, exact = move(matrix, places), move(matrix, data.points); found = []
    for one in np.unique(label):
        mine = label == one; vertices = np.unique(data.faces[mine]); used, local = np.unique(of[vertices], return_inverse=True)
        found.append(Part(mesh, level, places[used], np.searchsorted(used, faces[mine & once]), vertices, exact[vertices], local.reshape(-1), slots, shares[vertices], skin,
                          package.conditions[data.when[mine.argmax()]]))
    return found


class Limb:
    """The line of an arm or a leg through its joints, in the space of the frame mesh."""
    def __init__(self, package, name, frame):
        joints = {slot: package.joint(slot, frame) for slot in LIMBS[name]}; self.name = name
        self.slots = [slot for slot, at in joints.items() if at is not None]; self.joints = np.array([joints[slot] for slot in self.slots])
        step = np.diff(self.joints, axis=0); self.lengths = np.linalg.norm(step, axis=1); self.axes = step/self.lengths[:, None]
        self.starts = np.concatenate([[0], np.cumsum(self.lengths)])
        # One direction square to the limb, carried along its bends, so that an angle means the same side of it everywhere.
        sides = [g.across(self.axes[0])[0]]
        for axis in self.axes[1:]:side = sides[-1]-axis*(sides[-1]@axis); sides.append(side/np.linalg.norm(side))
        self.sides = np.array(sides); self.ups = np.cross(self.axes, self.sides)

    def place(self, points):
        """(metres from the root, angle round the limb, distance from its line) of each point."""
        best = None
        for k, (start, axis, length) in enumerate(zip(self.joints, self.axes, self.lengths)):
            t = (points-start)@axis; low = -np.inf if k == 0 else 0; high = np.inf if k == len(self.axes)-1 else length
            off = points-start-np.clip(t, low, high)[:, None]*axis; r = np.linalg.norm(off, axis=1)
            new = np.stack([self.starts[k]+np.clip(t, low, high), np.arctan2(off@self.ups[k], off@self.sides[k]), r], 1)
            best = new if best is None else np.where((r < best[:, 2])[:, None], new, best)
        return best.T


def goes_round(limb, points, faces, step=.02, ways=16):
    """The stretch of the limb, (from, to) in metres, where a part goes all the way round it; None without one."""
    along, angle, radius = limb.place(g.spread(points, faces, step)); near = (radius < LIMITS['reach']) & (along >= 0); along, angle = along[near], angle[near]; full = []
    for start in np.arange(along.min(), along.max(), step) if len(along) else ():
        here = angle[(along >= start-step/2) & (along < start+1.5*step)]
        if len(np.unique(((here+np.pi)/(2*np.pi)*ways).astype(int) % ways)) >= ways-3:full.append(start)
    return (min(full), max(full)+step) if full and len(full)*step >= LIMITS['shortest'] else None


class Garment:
    """parts, the largest one a limb passes through first; limbs pass through them; all in the space of the frame mesh. switch
    is (a setting, its value with the garment on) where the model has one for it, own the parts that are not in the switch of
    a smaller thing too: a coat has the sleeves as well, but what lies under a sleeve waits for the sleeve."""
    def __init__(self, parts, through, limbs, frame, switch=None, own=None):
        names = {name for p in parts for name in through[id(p)]}; self.parts = sorted(parts, key=lambda p:(not through[id(p)], -p.area))
        self.limbs, self.frame, self.switch = [limb for limb in limbs if limb.name in names], frame, switch; self.own = parts if own is None else own


def find(package):
    """(all parts at full detail in one space, the mesh of that space, the garments)."""
    base = max(package.paths, key=lambda m:len(package.paths[m])); scene = []
    for mesh in package.paths:
        matrix = package.into(mesh, base)
        if matrix is not None:scene += parts_of(package, mesh, 1, matrix)
    limbs = [Limb(package, name, base) for name in LIMBS if package.joint(LIMBS[name][1], base) is not None]
    cloth = sorted((p for p in scene if not p.skin and not p.when and p.share(['head', 'neck', 'leftEye', 'rightEye', 'jaw']).mean() < .5), key=lambda p:-p.area)
    through = {id(p): [limb.name for limb in limbs if goes_round(limb, p.points, p.faces)] for p in cloth}
    sheets = [p for p in cloth if p.area > LIMITS['sheet'] or through[id(p)]]
    for number, sheet in enumerate(sheets):sheet.group = number
    for a in sheets:
        edge = g.open_edges(a.faces); middle, length = a.points[edge].mean(1), np.linalg.norm(a.points[edge[:, 0]]-a.points[edge[:, 1]], axis=1)
        for b in sheets:
            corners = a.near(b) if a.group != b.group and len(edge) else ()
            if len(corners) and length[g.nearest(middle, corners)[2] < LIMITS['seam']].sum() > LIMITS['sewn']*length.sum():
                old = a.group
                for p in sheets:p.group = b.group if p.group == old else p.group
    # A small part goes with the cloth it lies on most, straight or by way of other small parts.
    loose = [p for p in cloth if p.group < 0]; best = {id(p): (0, -1) for p in loose}; new = sheets
    while loose:
        for p in loose:
            for q in (q for q in new if p.moves_with(q)):
                corners, back = p.near(q), q.near(p)
                if not len(corners):continue
                lies = (g.nearest(p.points, corners)[2] < LIMITS['touch']).mean()
                if lies or len(back) and g.nearest(corners.reshape(-1, 3), back)[2].min() < LIMITS['touch']:best[id(p)] = max(best[id(p)], (max(lies, 1e-3), q.group))
        one = max(loose, key=lambda p:best[id(p)][0])
        if not best[id(one)][0]:break
        one.group = best[id(one)][1]; new = [one]; loose = [p for p in loose if p is not one]
    # What hangs on a garment and moves with the same limb alone goes with it, straight or by way of more that hangs there.
    groups = {n: [p for p in cloth if p.group == n] for n in range(len(sheets))}; worn = [n for n in groups if any(through[id(p)] for p in groups[n])]
    for number in worn:
        slots = [slot for limb in limbs if any(limb.name in through[id(p)] for p in groups[number]) for slot in limb.slots]; new = list(groups[number])
        hanging = [n for n in groups if n not in worn and groups[n] and min(p.share(slots).mean() for p in groups[n]) > .9]
        while new:
            one = new.pop()
            for n in [n for n in hanging if any(p.moves_with(one) and len(c := x.near(y)) and g.nearest(x.points, c)[2].min() < LIMITS['touch'] for p in groups[n] for x, y in ((one, p), (p, one)))]:
                hanging.remove(n); new += groups[n]
                for p in groups[n]:p.group = number
                groups[n] = []
    groups = [[p for p in cloth if p.group == number] for number in range(len(sheets))]
    return scene, base, [Garment(mine, through, limbs, base) for mine in groups if any(through[id(p)] for p in mine)]+switched(package, scene, limbs, base)


def switched(package, scene, limbs, base):
    """The garments the model has a switch for: the cloth that is drawn with the switch one way alone and that a limb passes
    through. What touches and moves together is one garment, so the halves of a pair are two."""
    found = []; cloth = [p for p in scene if not p.skin]; size = {setting: sum(setting in p.when for p in cloth) for setting in package.values}
    for setting, values in package.values.items():
        if len(values) != 2:continue
        for worn in sorted(values, key=lambda v:v != package.state[setting]):
            mine = [p for p in cloth if p.when.get(setting) == [worn] and p.drawn({**package.state, setting: worn})]
            through = {id(p): [limb.name for limb in limbs if goes_round(limb, p.points, p.faces)] for p in mine}; groups = []
            if not any(through.values()):continue
            for p in mine:
                touched = [one for one in groups if any((p.moves_with(q) or q.moves_with(p)) and p.touches(q) for q in one)]
                groups = [one for one in groups if one not in touched]+[sum(touched, [p])]
            halves = [one for one in groups if any(through[id(p)] for p in one)]; whole = [list(one) for one in halves]
            # A loose piece goes with the nearest half it moves with. One that moves with none is not on the limb of this garment.
            for one in (one for one in groups if one not in halves):
                points = np.concatenate([p.points for p in one]); near = [k for k, half in enumerate(halves) if any(p.moves_with(q) for p in one for q in half)]
                if near:whole[min(near, key=lambda k:g.nearest(points, np.concatenate([q.points[q.faces] for q in halves[k]]))[2].min())] += one
            found += [Garment(one, through, limbs, base, (setting, worn), [p for p in one if min(p.when, key=size.get) == setting]) for one in whole]; break
    return found


def lower_parts(package, garment):
    """{(mesh, level): [(part, numbers of the garment's parts it is a simpler form of, the main one first)]} for the
    lower levels, or words that say why there can be no data."""
    found = {}
    for mesh in dict.fromkeys(p.mesh for p in garment.parts):
        full = package.load(mesh); owner = np.full(len(full.points), -1)
        for number, part in enumerate(garment.parts):
            if part.mesh == mesh:owner[part.vertices] = number
        used = np.unique(full.faces); matrix = package.into(mesh, garment.frame); places = move(matrix, full.points[used]); owner = owner[used]
        for level in package.levels(mesh)[1:]:
            mine, sewn = [], 0
            for part in parts_of(package, mesh, level, matrix):
                near = owner[np.concatenate([((places[None]-chunk[:, None])**2).sum(2).argmin(1) for chunk in np.array_split(part.points, len(part.points)//256+1)])]
                share = (near >= 0).mean()
                if LIMITS['stray'] < share < 1-LIMITS['stray']:sewn += part.area*min(share, 1-share)
                if share > .5:mine.append((part, np.argsort(-np.bincount(near[near >= 0]), kind='stable')[:len(np.unique(near[near >= 0]))].tolist()))
            if sewn > LIMITS['stray']*sum(p.area for p, _ in mine):return f'level {level} of {mesh} joins it to what stays on her'
            if mine:found[mesh, level] = mine
    return found
