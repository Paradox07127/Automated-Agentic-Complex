"""The model's springs as the actor cloth document. The solver turns what it holds (`Fixed`), so no body bone is in a team."""
from functools import reduce
import re

import numpy as np

from ..mmd.rig_math import units
from ..mmd.rotation import from_matrix
from .skeleton import RIG, SIDES, swing
from character_library import read_json

FILE = 'interaction/actor-cloth.json'
# The fields of a cloth document that are lengths or places.
LENGTHS = ('localPosition', 'center', 'size', 'bakedLocalPosition', 'maxLocalOffsetFromBake', 'position', 'length', 'startRadius', 'endRadius', 'backstopRadius')
# What a chain is by its name, the first that matches; the solver knows a team's part by the same words in the team's name.
KINDS = [(kind, re.compile(words, re.I)) for kind, words in (
    ('Bust', 'breast|bust|oppai|胸|乳'),
    ('Acc', 'earring|pendant|necklace|lantern|bag|(?<!s)wing|armband|ornament|wire|cable|耳环|耳環|耳飾|耳饰|ピアス|イヤリング|项链|項鍊|ネックレス|挂件|吊坠|翼|翅|羽|鈴|铃|鞄|包'),
    ('Ribbon', 'ribbon|scarf|streamer|リボン|丝带|絲帶|飘带|飄帶|蝴蝶结|蝴蝶結|マフラー|スカーフ|围巾|圍巾'),
    ('Hair', 'hair|bang|ahoge|fringe|braid|twintail|ponytail|髪|髮|发|刘海|劉海|辫|辮|アホ毛|ツインテ|ポニテ|おさげ|もみあげ'),
    ('Tail', 'tail|尾|しっぽ|シッポ'),
    ('Ear', '(?<![a-z])ear|(?-i:Ear)|耳|みみ|ミミ'),
    ('Skirt', 'skirt|dress|裙|スカート|ワンピ'),
    ('Coat', 'coat|cloak|cape|mantle|披风|披風|斗篷|マント|コート|外套|大衣|下摆|下擺|裾'),
    ('Sleeve', 'sleeve|cuff|袖|そで'),
    ('Belt', 'belt|strap|rope|chain|thread|(?<![a-z])tie|(?-i:Tie)|ベルト|ネクタイ|带|帶|帯|紐|ひも|绳|繩'),
    ('Cloth', 'cloth|apron|pants|tops|shirt|布|衣|服|エプロン|ズボン'))]
ROUND = ('Skirt', 'Coat')
# The least gravity in m/s2, for a file whose bones hang as they were made often gives none; and the share of it a chain in that place is spared.
GRAVITY, FALLOFF = {'Bust': 0., 'Skirt': 5., 'Coat': 5.}, {'Bust': 1., 'Skirt': .7, 'Coat': .7}
COLLIDERS = 32
# A joint that lets a bone turn this far, in degrees, holds nothing back.
WIDE = 90.
# The solver's settleFrames: cloth that starts on a body already sitting goes there from the pose it was made in, for its bones have no curves.
SETTLE = 15
# The bars that stand for a seat are this thick, of its height.
SEAT = .13
# How much of a thigh's turn the chains of a skirt take before it, and by how far ahead of the hips one lies (the cosine of its direction).
LIFT, AHEAD = .7, ((-.3, .6), (0, 1))
LIMBS = {'pelvis': (('hips',), 'hips', 'spine'), 'chest': (('spine', 'chest', 'upperChest'), 'spine', 'neck')}
for _s in SIDES:
    LIMBS.update({_s+a+b: ((_s+a+b,), _s+a+b, _s+c) for a, b, c in (('Upper', 'Arm', 'LowerArm'), ('Lower', 'Arm', 'Hand'), ('Upper', 'Leg', 'LowerLeg'), ('Lower', 'Leg', 'Foot'))})


def steady(value):return dict(value=round(float(value), 5), useCurve=False, keys=[])


def curve(ends):
    a, b = (round(float(v), 5) for v in ends)
    return steady(a) if a == b else dict(value=1., useCurve=True, keys=[dict(time=t, value=v, inSlope=b-a, outSlope=b-a, weightedMode=0) for t, v in ((0., a), (1., b))])


def limit(value, use=True):return dict(value=value, use=use)


def region(slot):return next((r for r, words in (('head', ('head', 'neck', 'jaw', 'Eye')), ('leg', ('UpperLeg',)), ('foot', ('LowerLeg', 'Foot', 'Toes')),
                                                 ('torso', ('hips', 'spine', 'hest', 'Shoulder'))) if any(w in slot for w in words)), 'arm')


class Tree:
    """Bones that swing from one held node. top: that node. first: the model bone at its place. bones: the swinging model bones, parents
    first. slot: the body bone it hangs from. lies: whether it hangs on a breast."""

    def __init__(self, top, first, slot, lies=False):self.top, self.first, self.slot, self.bones, self.lies = top, first, slot, [], lies


def trees(model, fit):
    moves = {}; aside = {s.bones[0] for s in model.springs if s.aside}
    for s in model.springs:
        for k, a, b in fit.loose(s):
            if b in fit.own and (a in fit.own or b in fit.hold):moves.setdefault(b, (s, k))
    below = dict(moves); mine = fit.own.keys()-fit.follows.keys()-fit.copies.keys()
    for b in sorted(mine, reverse=True):
        if b in below and b not in aside and model.bones[b].parent in mine:below.setdefault(model.bones[b].parent, below[b])
    for b in sorted(mine):
        if b in below and b not in aside and model.bones[b].parent in moves:moves.setdefault(b, below[b])
    slots = {b: s for s, b in model.humanoid.items()}; out = {}; tree_of = {}
    for b in sorted(moves):
        a = model.bones[b].parent
        if a in moves:tree_of[b] = tree_of[a]
        else:
            top = fit.hold[b] if b in fit.hold else fit.own[a]
            if top not in out:
                up = a
                while up >= 0 and up not in slots:up = model.bones[up].parent
                out[top] = Tree(top, a, slots.get(up, 'hips'))
            tree_of[b] = out[top]
        tree_of[b].bones.append(b)
    return list(out.values()), moves


def kind_of(tree, model, fit, moves):
    names = [model.bones[b].name for b in (tree.first, *tree.bones) if b in fit.own]+[moves[tree.bones[0]][0].name]
    found = next((kind for name in names for kind, words in KINDS if words.search(name)), None); at = region(tree.slot)
    if found in ROUND and at in ('arm', 'foot'):return 'Sleeve' if at == 'arm' else 'Cloth'
    if found is None:return {'head': 'Hair', 'arm': 'Sleeve'}.get(at, 'Cloth')
    return found


def spread(tree, model, fit):
    under = [b for b in tree.bones if model.bones[b].parent == tree.first]
    if len(under) < 3 or not all(any(model.bones[c].parent == b for c in tree.bones) for b in under):return [tree]
    out = {b: Tree(fit.own[b], b, tree.slot, tree.lies) for b in under}; root = {b: b for b in under}
    for b in tree.bones:
        if b not in root:root[b] = root[model.bones[b].parent]; out[root[b]].bones.append(b)
    return list(out.values())


def around(group, fit, given):
    """(the trees in their order round the body, the way the solver joins them: a closed cloth, an open one, or None)."""
    if len(group) < 3:return group, None
    p = np.array([fit.bind[t.top][:3, 3] for t in group])-fit.at['hips']; angle = np.degrees(np.arctan2(p[:, 0], p[:, 2])); order = np.argsort(angle, kind='stable'); gaps = np.diff(angle[order], append=angle[order[0]]+360)
    widest = int(np.argmax(gaps)); usual = float(np.median(gaps))
    closed = gaps[widest] <= min(130, 2*usual)
    if not closed:order = np.roll(order, -widest-1); gaps = np.roll(gaps, -widest-1)[:-1]
    if not given and (gaps.min() < .2*usual or gaps.max() > 3*usual):return group, None
    return [group[i] for i in order], 'SequentialLoopMesh' if closed else 'SequentialNonLoopMesh'


def numbers(group, kind, model, fit, moves):
    """The team's numbers from its springs'. A spring moves a bone's tip by so many metres a second; the solver turns a bone back by a
    share of its angle in each of three passes of a step of 1/90 s, and gravity is an acceleration."""
    rows, depth, most = [], {}, []
    for t in group:
        for b in t.bones:
            a = model.bones[b].parent; s, k = moves[b]; length = max(float(np.linalg.norm(fit.heads[b]-fit.heads[a])), 1e-4); depth[b] = depth.get(a, 0)+length
            pull = max(float(s.stiffness[k]), 0)/60; back = 1-(1-pull/(length+pull))**(2/3); power = float(np.linalg.norm(s.gravity[k]))
            rows.append((depth[b], min((1-(1-back)**(1/3))/.2, 1), (np.arctan2(power, 60*pull)*back*length if pull else power/90)*8100/2.75, min((1-(1-np.clip(s.drag[k], 0, 1))**(2/3))/.2, .6), max(float(s.radius[k]), .005), *s.gravity[k])); most.append(180. if s.limit is None else float(s.limit[k]))
    rows, most = np.array(rows), np.array(most); d = rows[:, 0]/rows[:, 0].max()
    def ends(v):
        slope, start = np.polyfit(d, v, 1) if np.ptp(d) > .05 else (0., v.mean()); return np.clip((start, start+slope), v.min(), v.max())
    way = rows[:, 5:].sum(0)@RIG; way = units(way) if np.linalg.norm(way) > 1e-6 else np.array([0., -1, 0])
    return dict(restore=tuple(np.round(ends(rows[:, 1]), 2)), radius=tuple(np.round(ends(rows[:, 4]), 3)), damping=round(float(rows[:, 3].mean()), 2), way=tuple(np.round(way, 2)),
                gravity=round(float(np.clip(rows[:, 2].mean(), GRAVITY.get(kind, 2.), 10)), 1), limit=tuple(5*np.maximum(np.round(ends(most)/5), 1)) if most.min() < WIDE else None)


class Shape:
    """A sphere or capsule in rig axes, where the model is bound. limb: the part of LIMBS an importer's own stands for."""

    def __init__(self, node, start, end, radii, limb=None):self.node, self.start, self.end, self.radii, self.limb = node, np.array(start, float), np.array(end, float), tuple(float(r) for r in radii), limb

    def depth(self, points):
        way = self.end-self.start; size = way@way; t = np.clip((points-self.start)@way/size, 0, 1) if size > 1e-9 else np.zeros(len(points))
        return self.radii[0]+(self.radii[1]-self.radii[0])*t-np.linalg.norm(points-self.start-t[:, None]*way, axis=1)

    def clear_of(self, points, sizes):
        """The shape, thinner at the ends and begun further along where it would hold spheres of radii sizes about the points; None
        where little of it would stay."""
        best, kept = None, .4
        for begin in (0, .1, .2, .3) if np.linalg.norm(self.end-self.start) > 1e-6 else (0,):
            s = Shape(self.node, self.start+begin*(self.end-self.start), self.end, (self.radii[0]+begin*(self.radii[1]-self.radii[0]), self.radii[1]), self.limb)
            way = s.end-s.start; size = way@way; t = np.clip((points-s.start)@way/size, 0, 1) if size > 1e-9 else np.zeros(len(points)); over = s.depth(points)+sizes
            cut = [float(np.maximum(over[on]/share[on], 0).max(initial=0)) for on, share in ((t < .5, 1-t), (t >= .5, t))] if size > 1e-9 else [max(over.max(), 0)]*2
            thin = [r-np.ceil(c*200-1e-6)/200 for r, c in zip(s.radii, cut)]; part = np.mean([a/b for a, b in zip(thin, s.radii)])-begin/2
            if min(thin) > .005 and part > kept:best, kept = Shape(s.node, s.start, s.end, thin, s.limb), part
        return best

    def document(self, fit):
        """A capsule runs along -X of its own frame."""
        into = np.linalg.inv(fit.bind[self.node]); size = np.linalg.norm(fit.bind[self.node][:3, 0]); a, b = ((into@np.append(p, 1))[:3] for p in (self.start, self.end)); length = float(np.linalg.norm(b-a))
        turn = from_matrix(swing(np.array([-1., 0, 0]), b-a)) if length > 1e-6 else (0, 0, 0, 1); ra, rb = (r/size for r in self.radii)
        out = dict(type='BeyondBoneCapsuleCollider' if length > 1e-6 else 'BeyondBoneSphereCollider', enabled=True, bone=node_name(fit, self.node),
                   offsets=[dict(localPosition=exact(a), localRotation=exact(turn), localScale=[1, 1, 1])], center=[0, 0, 0], size=exact((ra, rb, length+ra+rb) if length > 1e-6 else (ra, 0, 0)))
        return dict(out, direction=0, reverseDirection=False, radiusSeparation=True, alignedOnCenter=False) if length > 1e-6 else out


def exact(values):return [round(float(v), 7) for v in values]


def node_name(fit, node):return fit.rest[node]['path'].rsplit('/', 1)[-1]


def body(model, fit, moves):
    """(the vertices that move with the body in rig axes, the body node each follows)."""
    carrier = fit.carriers({}); swings = np.zeros(len(model.bones), bool)
    for b, bone in enumerate(model.bones):swings[b] = b in moves or b in fit.follows or b in fit.copies or bone.parent >= 0 and swings[bone.parent] and b in fit.own
    points, nodes = [], []
    for m in model.meshes:
        # A copy in another look would count her body once more.
        if m.like is not None:continue
        most = np.take_along_axis(m.joints, m.weights.argmax(1)[:, None], 1)[:, 0]; on = (m.weights.max(1) > .5) & ~swings[most]; points.append(fit.placed(m)[on]); nodes.append(carrier[most[on]])
    return np.concatenate(points), np.concatenate(nodes)


def hems(model, fit):
    """Model bone -> how far from it, along its own length, the vertices lie that follow it most."""
    under, held = {}, {}
    for b, bone in enumerate(model.bones):
        if b in fit.own and bone.parent >= 0:under.setdefault(bone.parent, []).append(b)
    for m in model.meshes:
        if m.like is not None:continue
        most = np.take_along_axis(m.joints, m.weights.argmax(1)[:, None], 1)[:, 0]; p = fit.placed(m)
        for b in np.unique(most):
            if int(b) in fit.own:held.setdefault(int(b), []).append(p[most == b])
    return {b: float(np.percentile(reduce(np.minimum, (-Shape(0, fit.heads[b], fit.heads[c], (0, 0)).depth(p) for c in under.get(b, [b]))), 95)) for b, p in ((b, np.concatenate(p)) for b, p in held.items())}


def limbs(fit, points, nodes):
    """The Shapes of her own head, torso and limbs, as thick as the middle of what lies about each bone."""
    out = []; mine = points[nodes == fit.slots['head']]
    if len(mine):
        low, high = np.percentile(mine, (5, 95), axis=0); radius = min(high[0]-low[0], high[2]-low[2])/2; middle = (low+high)/2; middle[1] = high[1]-radius; out.append(Shape(fit.slots['head'], middle, middle, (radius, radius), 'head'))
    for limb, (slots, a, b) in LIMBS.items():
        if b not in fit.at:b = 'head'
        if a not in fit.at:continue
        start, way = fit.at[a], fit.at[b]-fit.at[a]; length = max(np.linalg.norm(way), 1e-6); mine = points[np.isin(nodes, [fit.slots[s] for s in slots if s in fit.at])]
        t = (mine-start)@way/length**2; far = np.linalg.norm(mine-start-np.clip(t, 0, 1)[:, None]*way, axis=1)
        if limb == 'pelvis':
            if len(mine):out.append(Shape(fit.slots[a], start+way/2, start+way/2, (np.median(far),)*2, limb))
            continue
        radii = [float(np.median(far[on])) if on.any() else None for on in ((t >= 0) & (t < .35), (t > .65) & (t <= 1))]; known = [r for r in radii if r]
        if known:out.append(Shape(fit.slots[a], start, fit.at[b], [min(r or known[0], .35*length) for r in radii], limb))
    return out


def the_files(model, fit, moves, points):
    """Per collider of the file its Shape, or None: of more than COLLIDERS that many stay, each the one that covers the most of the body the
    ones before left bare."""
    carrier = fit.carriers(); used = {c for s, _ in moves.values() for c in s.colliders}; shapes = [Shape(int(carrier[c.bone]), c.start@RIG-fit.origin, c.end@RIG-fit.origin, (c.radius,)*2) if c.radius > 0 and i in used else None for i, c in enumerate(model.colliders)]
    if sum(s is not None for s in shapes) <= COLLIDERS:return shapes
    points = points[::max(len(points)//4000, 1)]; covers = np.array([s.depth(points) > -.005 if s else np.zeros(len(points), bool) for s in shapes]); bare = np.ones(len(points), bool); keep = set()
    while len(keep) < COLLIDERS:gain = (covers & bare).sum(1); best = max((i for i, s in enumerate(shapes) if s and i not in keep), key=gain.__getitem__); keep.add(best); bare &= ~covers[best]
    return [s if i in keep else None for i, s in enumerate(shapes)]


def reaches(shape, fit, tops, high, length, at, named=False):
    """Whether chains that hang `length` from the places tops can touch the shape however she bends. high: their highest place. at: the
    region they hang from. named: a shape the model gives them, which only the reach of the limb it is on rules out."""
    ends = np.array([shape.start, shape.end]); slots = {fit.slots[s]: s for s in fit.at}; node = shape.node; r = max(shape.radii)
    while node not in slots and node >= 0:node = fit.rest[node]['parent']
    # What hangs from none of her body stands where it is.
    if node < 0:return True
    slot = slots[node]; limb = region(slot)
    if limb == 'arm':
        # What hangs from the hips is out of the arms' way.
        if at in ('torso', 'leg', 'foot') and not named:return False
        pivot = fit.at[next(s for s in SIDES if slot.startswith(s))+'UpperArm']; extent = np.linalg.norm(ends-pivot, axis=1).max()
    elif limb in ('leg', 'foot'):
        pivot = fit.at[next(s for s in SIDES if slot.startswith(s))+'UpperLeg']; extent = np.linalg.norm(ends-pivot, axis=1).max() if named or at not in ('head', 'arm') else 0
    else:
        # Nothing hangs upwards.
        if ends[:, 1].min()-r > high and not named:return False
        pivot, extent = ends[0], np.linalg.norm(ends[1]-ends[0])
    return bool(np.linalg.norm(tops-pivot, axis=1).min() < length+extent+r)


def surface(group, joined, radius, model, fit):
    """(points of the cloth as the model was made, the radius the solver gives each, the longest chain)."""
    far, rows = {}, []
    for t in group:
        rows.append([[t.first]])
        for b in t.bones:
            a = model.bones[b].parent; far[b] = far.get(a, 0)+float(np.linalg.norm(fit.heads[b]-fit.heads[a])); level = 1+next(i for i, row in enumerate(rows[-1]) if a in row)
            if level == len(rows[-1]):rows[-1].append([])
            rows[-1][level].append(b)
    length = max(far.values()); size = lambda b:radius[0]+(radius[1]-radius[0])*far.get(b, 0)/max(length, 1e-6); points, sizes = [fit.heads[b] for b in far], [size(b) for b in far]
    if joined:
        pairs = [(model.bones[b].parent, b) for b in far]
        for mine, other in zip(rows, rows[1:]+rows[:1] if joined == 'SequentialLoopMesh' else rows[1:]):
            for i in range(1, min(len(mine), len(other))):pairs += [(a, b) for x, y in ((i, i), (i, i-1), (i-1, i)) for a in mine[x] for b in other[y]]
        for a, b in pairs:
            # What touches an edge close by its held end throws the other one far out.
            for t in (0, .1, .25, .5, .75):points.append(fit.heads[a]+t*(fit.heads[b]-fit.heads[a])); sizes.append(size(a)+t*(size(b)-size(a)))
    return np.array(points), np.array(sizes), length


def touched(group, kind, joined, team, model, fit, moves, files, own, hem):
    """(the Shapes a team keeps out of, how high its bones stay off the ground, None where it is out of reach)."""
    if kind == 'Bust':return [], None
    lies = any(t.lies for t in group)
    at = region(group[0].slot); tops = np.array([fit.bind[t.top][:3, 3] for t in group]); points, sizes, length = surface(group, joined, team['radius'], model, fit); high = max(tops[:, 1].max(), points[:, 1].max())
    named = [files[c] for c in sorted({c for t in group for b in t.bones for c in moves[b][0].colliders}) if files[c]]; mine = [s for s in named if reaches(s, fit, tops, high, length+sizes.max(), at, True)]
    # A file's shapes are made for the bones of a cloth, not for what lies between them.
    if joined:mine = [c for s in mine if (c := s.clear_of(points, sizes))]
    for s in own if not lies else ():
        if not reaches(s, fit, tops, high, length+sizes.max(), at):continue
        t = np.linspace(0, 1, 5); middle = s.start+t[:, None]*(s.end-s.start); there = [m.depth(middle) for m in mine if m.node == s.node]
        if there and (np.max(there, 0) >= (s.radii[0]+(s.radii[1]-s.radii[0])*t)/2).all():continue
        # As the model was made its hair and cloth touch nothing.
        if s := s.clear_of(points, sizes):mine.append(s)
    if lies or at in ('head', 'arm') and tops[:, 1].min() >= 2*length:return mine, None
    # Whichever way a bone lies on the ground, what it carries stays above; as the model was made nothing touches.
    wide = max(hem.get(b, 0) for t in group for b in (t.first, *t.bones))-min(team['radius'])
    return mine, max(np.floor(min(wide, .2, float((points[:, 1]-sizes).min()))*200)/200, 0)


def seats(work, fit):
    """[(the Shape of a bar, the clips it is there in)]: bars from side to side of each seat, side by side under the surface."""
    out = []; node = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
    for m in work.palette['meshes']:
        if not m['mesh'].startswith('S_prop_') or not m.get('visible_with_clips') or len(m['bones']) != 1:continue
        bone, = m['bones']; on = node[bone['source_transform_id']]; draws = [d for d in work.source['draws'] if d['mesh'] == m['mesh']]
        points = np.frombuffer(work.read_blob(next(a for a in draws[0]['attributes'] if a['source_channel'] == 0)), '<f4').reshape(-1, 3)
        points = (fit.bind[on]@np.array(bone['bindpose_row_major'], float).reshape(4, 4)@np.c_[points, np.ones(len(points))].T).T[:, :3]
        faces = points[np.concatenate([np.frombuffer(work.read_blob(d['indices']), {2: '<u2', 4: '<u4'}[d['index_component_bytes']]) for d in draws])].reshape(-1, 3, 3)
        # The board and the cushion have the widest level faces, the back and the legs none; she sits on the highest of them.
        normal = np.cross(faces[:, 1]-faces[:, 0], faces[:, 2]-faces[:, 0]); size = np.linalg.norm(normal, axis=1); y = faces[..., 1].mean(1); tall = points[:, 1].max(); level = (abs(normal[:, 1]) > .9*size) & (y > .2*tall) & (y < .8*tall)
        if not level.any():continue
        area, edges = np.histogram(y[level], 50, (0, tall), weights=size[level]); high = edges[np.flatnonzero(area >= .5*area.max())[-1]+1]; near = abs(y-high) < .06*tall; surface = np.median(y[level & near]); top = faces[near & (abs(normal[:, 1]) > .5*size)].reshape(-1, 3); low, far = top.min(0), top.max(0); r = SEAT*high
        for z in np.linspace(low[2]+r, far[2]-r, max(int(np.ceil((far[2]-low[2]-2*r)/(1.2*r)))+1, 2)):
            out.append((Shape(on, (low[0]+r, surface-r, z), (far[0]-r, surface-r, z), (r, r), 'seat'), m['visible_with_clips']))
    return out


def lifted(fit, group):
    """[(top, its rows for drivers())] of a skirt's chains: a leg that rises takes those before it along."""
    out = []; half = (fit.at['leftUpperLeg'][0]-fit.at['rightUpperLeg'][0])/2
    for top in {t.top for t in group}-set(fit.slots.values()):
        x, _, z = fit.bind[top][:3, 3]-fit.at['hips']; share = LIFT*np.interp(z/max(np.hypot(x, z), 1e-6), *AHEAD); left = np.clip(.5+.5*x/half, 0, 1) if abs(half) > 1e-6 else .5
        out.append((top, ((fit.rest[top]['parent'], 1-share), (fit.slots['leftUpperLeg'], share*left), (fit.slots['rightUpperLeg'], share*(1-left)))))
    return out


def drivers(model, fit, moves, skirts):
    """(ribbonDrivers, attachmentRebinds, boneTurns) that turn the tops of skirts, lifted()'s, and the constrained bones: a driver places a
    bone as well as turning it, so a rebind to the parent puts it back. What none can turn goes to model.left_out."""
    slots = {b: s for s, b in model.humanoid.items()}; setups, back, turned, left, turns = [], [], list(skirts), [], []
    # The solver turns the bone that holds a chain too, from where its own share puts it.
    held = {p for b in moves if (p := model.bones[b].parent) in fit.own}-set(moves); swung = set(moves) | held
    for c in sorted(model.constraints, key=lambda c: c.bone):
        if c.bone in slots:model.left_out.append('constraint:'+model.bones[c.bone].name); continue
        # A bone that swings goes by its spring; one that moves nothing has no node, and only a Rigid's bodies move a source.
        if not c.turns or c.bone in moves or c.bone not in fit.own or c.bone in fit.follows:continue
        if c.axis is not None:model.left_out.append('constraint:'+model.bones[c.bone].name); continue
        node, slot = fit.own[c.bone], slots.get(c.source, '')
        # Her own turn on the spot is in the hips' too.
        if slot == 'hips':share = float(np.clip(c.weight, 0, 1)); turned.append((node, ((fit.rest[node]['parent'], 1-share), (fit.slots[slot], share))))
        # The clips turn no bone above her body, and none turns an eye.
        elif c.source in fit.own or any(c.source in bones for bones, *_ in fit.twists) or slot in fit.slots and not slot.endswith('Eye'):left.append(c)
    def frame(node):m = fit.bind[node][:3, :3]; return m/np.linalg.norm(m, axis=0)*np.sign(np.linalg.det(m))
    while left:
        # One comes after those that turn its source.
        waiting = {c.bone for c in left}; ready = [c for c in left if c.source not in waiting] or left[:1]; left = [c for c in left if not any(c is r for r in ready)]
        for c in ready:
            node, source = fit.own[c.bone], int(fit.carriers()[c.source]); above, beside = (frame(fit.rest[n]['parent']) for n in (node, source))
            if c.source in swung:swung.add(c.bone)
            turns.append(dict(bone=node_name(fit, node), source=node_name(fit, source), weight=float(c.weight), afterCloth=c.source in swung and c.bone not in held, sourceRotation=exact(from_matrix(beside.T@frame(source))), between=exact(from_matrix(above.T@beside))))
    for node, by in turned:
        rows = []
        for n, w in by:
            local = np.linalg.inv(fit.bind[n])@fit.bind[node]; rows.append(dict(driver=node_name(fit, n), weight=float(w), baked=True, bakedLocalPosition=exact(local[:3, 3]),
                                                                              bakedLocalRotation=exact(from_matrix(local[:3, :3]/np.linalg.norm(local[:3, :3], axis=0)))))
        setups.append(dict(driven=node_name(fit, node), drivers=rows))
        back.append(dict(script='CamilleRibbonSolver', enabled=True, bExcute=True, bIsExcuteAfterMC=False, armour=node_name(fit, fit.rest[node]['parent']), maxLocalOffsetFromBake=[0, 0, 0], maxLocalPositionSpeed=0, maxLocalRotationSpeed=0,
                         chain=[dict(bone=node_name(fit, node), bakedLocalPosition=fit.rest[node]['position'], bakedLocalRotation=[0, 0, 0, 1], rotationBaked=False)]))
    return [dict(script='JsspsiRibbonSolver', enabled=True, bExcute=True, bIsExcuteAfterMC=False, drivenSetups=setups)] if setups else [], back, turns


def record(name, group, kind, joined, team, colliders, fit):
    bones = [dict(bone=node_name(fit, t.top), attribute='Fixed', parent=None) for t in group]; mode = 2 if joined else 1
    for t in group:bones += [dict(bone=node_name(fit, fit.own[b]), attribute='Move', parent=node_name(fit, fit.rest[fit.own[b]]['parent'])) for b in t.bones]
    out = dict(name=name, enabled=True, clothType=1, connectionMode=0, rootBones=[node_name(fit, t.top) for t in group], bones=bones, clothSimulateWeight=1., blendWeight=1., animationPoseRatio=0., rotationalInterpolation=.5, rootRotation=1. if kind == 'Bust' else .5,
               resetToAnimationPose=dict(whenWeightLow=False, weightThreshold=.1), stabilizationTimeAfterReset=.1, gravity=team['gravity'], gravityDirection=exact(team['way']), gravityFalloff=FALLOFF.get(kind, .5), damping=steady(team['damping']),
               angleRestoration=dict(use=True, stiffness=curve(team['restore']), velocityAttenuation=.8, gravityFalloff=0.), angleLimit=dict(use=team['limit'] is not None, limitAngle=curve(team['limit'] or (60, 60)), stiffness=1.), distance=dict(stiffness=steady(1)), tether=dict(compressionLimit=.4),
               inertia=dict(anchorInertia=0., worldInertia=.5, localInertia=.5, depthInertia=0., centrifugalAcceleration=0., movementInertiaSmoothing=.4, movementSpeedLimit=limit(5.), localMovementSpeedLimit=limit(5., False),
                            particleSpeedLimit=limit(4.), rotationSpeedLimit=limit(720.), localRotationSpeedLimit=limit(720., False), teleportMode=0, teleportDistance=.5, teleportRotation=90.),
               motion=dict(useMaxDistance=False, maxDistance=steady(.3), useBackstop=False, backstopRadius=.1, backstopDistance=steady(0), stiffness=1., normalAxis=2),
               collider=dict(mode=mode, friction=.05, radius=curve(team['radius']), colliders=colliders))
    if joined:out['overrides'] = dict(connectionMode=joined, colliderMode=mode)
    return out


def grouped(model, fit, all_trees, moves):
    """[(kind, its trees in order, how they are joined, its numbers)] of each team."""
    rings, rest = {}, []; kinds = [kind_of(t, model, fit, moves) for t in all_trees]; breasts = {b for t, kind in zip(all_trees, kinds) if kind == 'Bust' for b in (t.first, *t.bones) if b in fit.own}
    while more := {c.bone for c in model.constraints if c.turns and c.source in breasts and c.bone in fit.own}-breasts:breasts |= more
    for t, kind in zip(all_trees, kinds):
        b = t.first
        while b >= 0 and b not in breasts:b = model.bones[b].parent
        t.lies = b >= 0; ring = moves[t.bones[0]][0].ring
        for one in spread(t, model, fit) if kind in ROUND else [t]:
            if kind in ROUND or ring is not None:rings.setdefault((kind, ring, ring is None and t.lies), []).append(one)
            else:rest.append((kind, one))
    out, alike = [], {}
    for (kind, ring, _), group in rings.items():
        # A skirt that hangs from the thighs too: they part its tops, and a joined one buckles.
        legs = any(region(t.slot) == 'leg' for t in group)
        if not legs:group, joined = around(group, fit, ring is not None)
        if legs or joined:out.append((kind, group, None if legs else joined, numbers(group, kind, model, fit, moves)))
        else:rest += [(kind, t) for t in group]
    for kind, t in rest:
        team = numbers([t], kind, model, fit, moves); alike.setdefault((kind, t.slot, tuple(team.values()), tuple(sorted({c for b in t.bones for c in moves[b][0].colliders})), t.lies), []).append(t)
    return out+[(key[0], group, None, dict(zip(('restore', 'radius', 'damping', 'way', 'gravity', 'limit'), key[2]))) for key, group in alike.items()]


def lengths(doc, factor):
    """doc with its lengths, in metres, times factor."""
    if isinstance(doc, list):return [lengths(v, factor) for v in doc]
    if not isinstance(doc, dict):return doc
    return {k: [x*factor for x in v] if k in LENGTHS and isinstance(v, list) else v*factor if k in LENGTHS and isinstance(v, (int, float)) else dict(v, value=v['value']*factor) if k in ('radius', 'maxDistance', 'backstopDistance') else lengths(v, factor) for k, v in doc.items()}


def games(work, fit):
    """The base's own cloth document on the model's body, empty where the model has none of its bones."""
    if not fit.game or not (work.root/FILE).is_file():return {}
    doc = lengths(read_json(work.root/FILE), float(fit.scale)); node = {n['path'].rsplit('/', 1)[-1]: n['index'] for n in fit.nodes}
    def apart(world, a, b):return (np.linalg.inv(world[a])@world[b])[:3, 3]
    # Where a joint of the model lies elsewhere than the base's, so do the places measured from it.
    for driven, by in ((s['driven'], d) for r in doc.get('ribbonDrivers', []) for s in r['drivenSetups'] for d in s['drivers']):
        if by['driver'] in node and driven in node:a, b = node[by['driver']], node[driven]; by['bakedLocalPosition'] = exact(by['bakedLocalPosition']+apart(fit.bind, a, b)-float(fit.scale)*apart(fit.old, a, b))
    return doc


def write(work, model, fit, file=FILE):
    """Write interaction/actor-cloth.json into the package copy `work`; a model without springs and drivers has none, unless it follows the
    base's or has a Rigid, for the player reads that one's beside it. file: another name for one that has nothing of the base's."""
    game = games(work, fit) if file == FILE else {}
    all_trees, moves = trees(model, fit)
    points, nodes = body(model, fit, moves); own = limbs(fit, points, nodes); chair = seats(work, fit); files = the_files(model, fit, moves, points); hem = hems(model, fit); colliders, seen, teams, count, skirts = [], {}, [], {}, []
    def listed(key, made):
        """The number of the collider with this key, made and added when it is new."""
        if key not in seen:seen[key] = len(colliders); colliders.append(dict(made, name='%s_%d' % (made['name'], len(colliders))))
        return seen[key]
    for kind, group, joined, team in grouped(model, fit, all_trees, moves):
        used, floor = touched(group, kind, joined, team, model, fit, moves, files, own, hem); at = [listed((s.node, *exact((*s.start, *s.end, *s.radii))), dict(s.document(fit), name=s.limb or 'file')) for s in used]
        if floor is not None:at.append(listed(floor, dict(type='BeyondBonePlaneCollider', name='ground', enabled=True, bone='Root', offsets=[], center=[0, floor, 0], size=[0, 0, 0])))
        if kind in ROUND:
            skirts += lifted(fit, group); at += [listed(('seat', s.node, *exact((*s.start, *s.end, *s.radii)), *clips), dict(s.document(fit), name=s.limb, clips=clips)) for s, clips in chair if not any(t.lies for t in group)]
        count[kind] = count.get(kind, 0)+1; teams.append(record(f'VRM_{kind}_{count[kind]}', group, kind, joined, team, at, fit))
    ribbons, rebinds, turns = drivers(model, fit, moves, skirts)
    if not teams and not ribbons and not turns and not game and not model.rigid:return
    for t in teams:t['collider']['colliders'] = [c+len(game.get('colliders', [])) for c in t['collider']['colliders']]
    whole = dict(teams=teams, colliders=colliders, ribbonDrivers=ribbons, attachmentRebinds=rebinds, followDampers=[], **({'sleeveSolvers': []} if 'sleeveSolvers' in game else {}))
    work.write(file, dict(schema='actor-cloth/v1', **{k: game.get(k, [])+v for k, v in whole.items()}, boneTurns=turns, extensions=dict(lengthLimit=1.05, **(dict(settleFrames=SETTLE) if teams else {}))))
    work.pack['interaction']['data'].append(dict(file=file))
