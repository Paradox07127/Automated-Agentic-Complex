"""Which parts of the meshes are one garment. A part is triangles that hang together, joined over seams."""
import json, re
from functools import cached_property
from pathlib import Path
import numpy as np
from . import geometry as g
from .package import move

RULES = json.loads((Path(__file__).parent/'rules.json').read_text(encoding='utf-8'))
LIMITS = RULES['limits']
HEAD = ['head', 'neck', 'leftEye', 'rightEye', 'jaw']
LIMBS = {side+'_'+name: [side+bone for bone in bones] for side in ('left', 'right') for name, bones in (
    ('arm', ('UpperArm', 'LowerArm', 'Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal')), ('leg', ('UpperLeg', 'LowerLeg', 'Foot', 'Toes')))}


class Part:
    """Connected triangles of one mesh. faces name points; vertices are the numbers in the mesh, rest the place of each
    and of its point, which is the same but rounded. when is the condition it is drawn under, {setting: the values}. name is its
    material's by the model's author, word what that says it is, None for nothing. group is the number of the garment or sheet it
    belongs to, -1 for none."""
    def __init__(self, mesh, level, points, faces, vertices, rest, of, slots, shares, skin, when, name):
        self.mesh, self.level, self.points, self.faces, self.vertices, self.rest, self.of = mesh, level, points, faces, vertices, rest, of
        self.slots, self.shares, self.skin, self.when, self.group = slots, shares, skin, when, -1  # human bones, and the share of each in each vertex
        self.name, self.word = name, word(name)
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
        return self.held[0]@[other.held[1].get(slot, 0) for slot in self.slots] > .5

    @cached_property
    def held(self):
        """(the mean share of each of slots, {human bone: its largest share in a vertex})."""
        return self.shares.mean(0), {slot: self.share([slot]).max() for slot in {*self.slots}}

    def share(self, slots):return self.shares[:, np.isin(self.slots, slots)].sum(1)


def word(name):
    """What the author's name of a material says the cloth is, of the words in rules.json; None for nothing."""
    return next((one for one, pattern in RULES['garmentNames'].items() if re.search(pattern, name, re.I)), None)


def body(package, mesh):
    """Whether a mesh is her skin. In a look of its own the mesh says so alone, for cloth may share the material of the skin."""
    return re.search(RULES['skinNames'], mesh if package.plain else mesh+' '+package.materials.get(mesh, ''), re.I) is not None


def bare(package, name):
    """Whether the author named a material for skin that the import took for cloth, and not for both."""
    return re.search(RULES['skinNames'], name, re.I) is not None and not any(name == other and body(package, mesh) for (mesh, _), other in package.names.items())


def parts_of(package, mesh, level, matrix):
    """The connected parts of one level of a mesh, moved by matrix, each with one condition, and cut where a material begins
    whose name says what it is. A face that is there again, turned round to be seen from both sides, is one face as it comes
    first, but its vertices are all there."""
    data = package.load(mesh, level); places, of = g.weld(data.points); faces = of[data.faces]; names = package.authored; hers = np.array([bare(package, name) for name in names])
    # A switch tells its cloth from the rest without a name.
    kind = len(names)*data.when+np.where(data.when == 0, np.array([n if word(name) or hers[n] else 0 for n, name in enumerate(names)])[data.named], 0)
    nodes, node = np.unique(kind[:, None]*len(places)+faces, return_inverse=True); node = node.reshape(-1, 3); label = g.components(len(nodes), node)[node[:, 0]]
    once = np.zeros(len(faces), bool); once[np.unique(np.column_stack([kind, np.sort(faces, 1)]), axis=0, return_index=True)[1]] = True; slots, slot = np.unique(package.slots[mesh], return_inverse=True)
    shares = np.zeros((len(data.points), len(slots))); skin = body(package, mesh)
    for k in range(4):np.add.at(shares, (np.arange(len(shares)), slot[data.joints[:, k]]), data.weights[:, k])
    places, exact = move(matrix, places), move(matrix, data.points); found = []
    for one in np.unique(label):
        mine = label == one; first = mine.argmax(); name = data.named[first]; vertices = np.unique(data.faces[mine]); used, local = np.unique(of[vertices], return_inverse=True)
        found.append(Part(mesh, level, places[used], np.searchsorted(used, faces[mine & once]), vertices, exact[vertices], local.reshape(-1), slots, shares[vertices], bool(skin or hers[name]),
                          package.conditions[data.when[first]], names[name]))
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


def goes_round(limb, points, faces, step=.02, ways=16, shortest=LIMITS['shortest']):
    """The stretch of the limb, (from, to) in metres, where a part goes all the way round it; None without one of the shortest length."""
    along, angle, radius = limb.place(g.spread(points, faces, step)); near = (radius < LIMITS['reach']) & (along >= 0); along, angle = along[near], angle[near]; full = []
    for start in np.arange(along.min(), along.max(), step) if len(along) else ():
        here = angle[(along >= start-step/2) & (along < start+1.5*step)]
        if len(np.unique(((here+np.pi)/(2*np.pi)*ways).astype(int) % ways)) >= ways-3:full.append(start)
    return (min(full), max(full)+step) if full and len(full)*step >= shortest else None


class Garment:
    """parts, the largest one a limb passes through first; limbs pass through them; all in the space of the frame mesh. switch
    is (a setting, its value with the garment on) where the model has one for it, own the parts that are not in the switch of
    a smaller thing too: a coat has the sleeves as well, but what lies under a sleeve waits for the sleeve. band: a limb passes
    through the parts together, not through one of them, or the garment is that short. others: [(a part, the number of the garment's
    it is another shape of)], which another setting draws in its place."""
    def __init__(self, parts, through, limbs, frame, switch=None, own=None, band=False, others=()):
        names = {name for p in parts for name in through[id(p)]}; self.parts = sorted(parts, key=lambda p:(not through[id(p)], -p.area))
        self.limbs, self.frame, self.switch = [limb for limb in limbs if limb.name in names], frame, switch; self.own = parts if own is None else own
        self.band = band; self.others = [(part, self.parts.index(like)) for part, like in others]


def find(package):
    """(all parts at full detail in one space, the mesh of that space, the garments)."""
    base = max(package.paths, key=lambda m:len(package.paths[m])); scene = []
    for mesh in package.paths:
        matrix = package.into(mesh, base)
        if matrix is not None:scene += parts_of(package, mesh, 1, matrix)
    limbs = [Limb(package, name, base) for name in LIMBS if package.joint(LIMBS[name][1], base) is not None]
    cloth = sorted((p for p in scene if not p.skin and not p.when and p.word != 'underwear' and p.share(HEAD).mean() < .5), key=lambda p:-p.area)
    through = {id(p): [limb.name for limb in limbs if goes_round(limb, p.points, p.faces)] for p in cloth}
    sheets = [p for p in cloth if p.area > LIMITS['sheet'] or through[id(p)]]
    for number, sheet in enumerate(sheets):sheet.group = number
    # Cloth whose name says what it is is a garment of its own. What no name tells joins it where no limb passes through that.
    words, worn = [p.word for p in sheets], [bool(through[id(p)]) for p in sheets]
    def fits(a, b):return words[a] == words[b] or words[a] is None and not worn[a] or words[b] is None and not worn[b]
    def join(a, b):
        for p in sheets:p.group = b if p.group == a else p.group
        words[b], worn[b] = words[b] or words[a], worn[b] or worn[a]
    for a in sheets:
        edge = g.open_edges(a.faces); middle, length = a.points[edge].mean(1), np.linalg.norm(a.points[edge[:, 0]]-a.points[edge[:, 1]], axis=1)
        for b in sheets:
            corners = a.near(b) if a.group != b.group and len(edge) and fits(a.group, b.group) else ()
            if len(corners) and length[g.nearest(middle, corners)[2] < LIMITS['seam']].sum() > LIMITS['sewn']*length.sum():join(a.group, b.group)
    for k, a in enumerate(sheets):
        for b in sheets[:k] if a.word else ():
            if a.name == b.name and a.group != b.group and (a.moves_with(b) or b.moves_with(a)) and a.touches(b):join(a.group, b.group)
    # A small part goes with the cloth it lies on most, straight or by way of other small parts.
    loose = [p for p in cloth if p.group < 0]; best = {id(p): (0, -1) for p in loose}; new = sheets
    while loose:
        for p in loose:
            for q in (q for q in new if p.moves_with(q) and (p.word is None or words[q.group] in (None, p.word))):
                corners, back = p.near(q), q.near(p)
                if not len(corners):continue
                lies = (g.nearest(p.points, corners)[2] < LIMITS['touch']).mean()
                if lies or len(back) and g.nearest(corners.reshape(-1, 3), back)[2].min() < LIMITS['touch']:best[id(p)] = max(best[id(p)], (max(lies, 1e-3), q.group))
        one = max(loose, key=lambda p:best[id(p)][0])
        if not best[id(one)][0]:break
        one.group = best[id(one)][1]; new = [one]; loose = [p for p in loose if p is not one]
    # What hangs on a garment and moves with the same limb alone goes with it, straight or by way of more that hangs there.
    groups = {n: [p for p in cloth if p.group == n] for n in range(len(sheets))}; passed = [n for n in groups if any(through[id(p)] for p in groups[n])]
    for number in passed:
        slots = [slot for limb in limbs if any(limb.name in through[id(p)] for p in groups[number]) for slot in limb.slots]; new = list(groups[number])
        hanging = [n for n in groups if n not in passed and groups[n] and words[n] in (None, words[number]) and min(p.share(slots).mean() for p in groups[n]) > .9]
        while new:
            one = new.pop()
            for n in [n for n in hanging if any(p.moves_with(one) and len(c := x.near(y)) and g.nearest(x.points, c)[2].min() < LIMITS['touch'] for p in groups[n] for x, y in ((one, p), (p, one)))]:
                hanging.remove(n); new += groups[n]
                for p in groups[n]:p.group = number
                groups[n] = []
    groups = [[p for p in cloth if p.group == number] for number in range(len(sheets))]
    garments = [Garment(mine, through, limbs, base) for mine in groups if any(through[id(p)] for p in mine)]+switched(package, scene, limbs, base)
    for garment in garments:garment.frame = package.frame(garment.parts, base)
    return scene, base, garments


def reshapes(scene, setting):
    """Whether a setting of two values changes the shape of cloth and takes none away: most of what it draws one way is there the
    other way too, of as many faces. A foot in the place of a shoe is not."""
    mine = [p for p in scene if setting in p.when]; again = 0
    for p in mine:
        there = [q for q in mine if len(q.faces) == len(p.faces) and q.when != p.when and {**q.when, setting: 0} == {**p.when, setting: 0}]
        again += p.area*any((p.low < q.high).all() and (q.low < p.high).all() for q in there)
    return again > .5*sum(p.area for p in mine)


def switched(package, scene, limbs, base):
    """The garments the model has a switch for: the cloth that is drawn with the switch one way alone and that a limb passes
    through. What touches and moves together is one garment, so the halves of a pair are two. A switch without a part that no
    smaller one has takes off what has switches of its own."""
    found = []; cloth = [p for p in scene if not p.skin and p.word != 'underwear']
    settings = [setting for setting, values in package.values.items() if len(values) == 2 and word(package.titles[setting]) != 'underwear' and any(setting in p.when for p in cloth)]
    shapes = [setting for setting in settings if reshapes(cloth, setting)]; settings = [setting for setting in settings if setting not in shapes]
    size = {setting: sum(setting in p.when for p in cloth) for setting in settings}
    def owner(p):return min((setting for setting in p.when if setting in size), key=size.get, default=None)
    for setting in settings:
        for worn in sorted(package.values[setting], key=lambda v:v != package.state[setting]):
            state = {**package.state, setting: worn}; mine = [p for p in cloth if p.when.get(setting) == [worn]]
            other = [p for p in mine if not p.drawn(state) and all(state[k] in v for k, v in p.when.items() if k not in shapes)]; mine = [p for p in mine if p.drawn(state)]
            through = {id(p): [limb.name for limb in limbs if goes_round(limb, p.points, p.faces)] for p in mine}; groups = []
            # Pieces that only together go round a limb, or a strip too short for cloth.
            strips = {limb.name: [p for p in mine if p.share(limb.slots).mean() > .5] for limb in limbs if not any(limb.name in names for names in through.values())}
            strips = [limb for limb in limbs if strips.get(limb.name) and together(limb, strips[limb.name])]
            if not strips and not any(through.values()):continue
            for p in mine:
                touched = [one for one in groups if any((p.moves_with(q) or q.moves_with(p)) and p.touches(q) for q in one)]
                groups = [one for one in groups if one not in touched]+[sum(touched, [p])]
            bands = []
            for limb in strips:
                pieces = [p for one in groups if not any(through[id(q)] for q in one) for p in one if p.share(limb.slots).mean() > .5]
                if not pieces or not together(limb, pieces):continue
                band = [p for one in groups if any(p in pieces for p in one) for p in one]; groups = [one for one in groups if not any(p in pieces for p in one)]+[band]; bands.append(band)
                for p in pieces:through[id(p)] = [limb.name]
            halves = [one for one in groups if any(through[id(p)] for p in one)]; whole = [list(one) for one in halves]; forms = [[] for _ in halves]
            if not halves:continue
            def half_of(points, parts):
                near = [k for k, half in enumerate(halves) if any(p.moves_with(q) for p in parts for q in half)]
                return min(near, key=lambda k:g.nearest(points, np.concatenate([q.points[q.faces] for q in halves[k]]))[2].min()) if near else None
            # A loose piece goes with the nearest half it moves with. One that moves with none is not on the limb of this garment.
            for one in (one for one in groups if one not in halves):
                if (k := half_of(np.concatenate([p.points for p in one]), one)) is not None:whole[k] += one
            # What is drawn in place of a part has as many faces; of what has no such part some points tell which is nearest.
            for p in other:
                like = [(k, q) for k, one in enumerate(whole) for q in one if len(q.faces) == len(p.faces) and (p.low < q.high).all() and (q.low < p.high).all()]
                if not like and (k := half_of(few := p.points[::len(p.points)//100+1], [p])) is not None:
                    of = np.repeat(np.arange(len(whole[k])), [len(q.faces) for q in whole[k]]); like = [(k, whole[k][np.bincount(of[g.nearest(few, np.concatenate([q.points[q.faces] for q in whole[k]]))[0]]).argmax()])]
                if like:k, q = min(like, key=lambda one:np.abs(one[1].low-p.low).sum()); forms[k].append((p, q))
            for half, one, form in zip(halves, whole, forms):
                if own := [p for p in one if owner(p) == setting]:found.append(Garment(one, through, limbs, base, (setting, worn), own, half in bands, form))
            break
    return found


def is_band(limb, parts):
    """Whether parts make one short ring round a limb. What is wound along the whole of it is none."""
    points, faces = joined(parts); return np.ptp(limb.place(points)[0]) < LIMITS['clothLength'] and goes_round(limb, points, faces, shortest=LIMITS['band']) is not None


def is_shoe(limb, parts):
    """Whether parts that touch go round a foot together. The strap over it and the sole under it may lie at different places of it."""
    points, faces = joined(parts); feet = [slot for slot in limb.slots if slot.endswith(('Foot', 'Toes'))]; new, rest = parts[:1], parts[1:]
    if np.concatenate([p.share(feet) for p in parts]).mean() < .5 or goes_round(limb, points, faces, LIMITS['clothLength']/2) is None:return False
    while new:one = new.pop(); near = [p for p in rest if p.touches(one)]; rest = [p for p in rest if p not in near]; new += near
    return not rest


def together(limb, parts):return is_band(limb, parts) or is_shoe(limb, parts)


def joined(parts):
    """The points and the faces of parts as of one."""
    base = np.cumsum([0]+[len(p.points) for p in parts]); return np.concatenate([p.points for p in parts]), np.concatenate([p.faces+b for p, b in zip(parts, base)])


def lower_parts(package, garment):
    """{(mesh, level): [(part, numbers of the garment's parts it is a simpler form of, the main one first)]} for the
    lower levels, or words that say why there can be no data."""
    found = {}
    for mesh in dict.fromkeys(p.mesh for p in [*garment.parts, *(p for p, _ in garment.others)]):
        full = package.load(mesh); owner = np.full(len(full.points), -1)
        for number, part in enumerate(garment.parts):
            if part.mesh == mesh:owner[part.vertices] = number
        for part, number in garment.others:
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
