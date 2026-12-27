"""What a file without humanoid fields leaves open: which bones are the body's, which way she faces, how tall she is and what its
shape keys mean."""
import re

import numpy as np

from .bone_names import MARKS, SIDED, SIDES, ancestors, joined, known, named, nearest, required, words
from .model import REQUIRED, Expression
from .pmx import HEIGHT, HEIGHTS, blocks

# A guess leaves out bones that only spread a limb's turn.
SPREADS = re.compile('twist|roll|share|_end$|nub$|捩|捻|扭', re.I)
# Standard expression -> the shape keys that are it, the surest first.
SHAPES = dict(aa='vrcvaa visemeaa fclmtha moutha aa a jawopen', ih='vrcvih vrcvi visemei visemeih fclmthi mouthi ih i', ou='vrcvou vrcvu visemeu visemeou fclmthu mouthu ou u mouthpucker',
              ee='vrcve vrcvee visemee visemeee fclmthe mouthe ee e', oh='vrcvoh vrcvo visemeo visemeoh fclmtho moutho oh o mouthfunnel',
              blink='blink eyesclosed eyeclose eyesclose eyeblink fcleyeclose', blinkLeft='blinkleft eyeblinkleft winkleft leftblink leftwink fcleyecloseleft',
              blinkRight='blinkright eyeblinkright winkright rightblink rightwink fcleyecloseright', happy='happy joy fclalljoy', angry='angry anger fclallangry', sad='sad sorrow sadness fclallsorrow',
              relaxed='relaxed fun fclallfun', surprised='surprised surprise fclallsurprised', lookUp='lookup', lookDown='lookdown', lookLeft='lookleft', lookRight='lookright')
# Standard expression -> the two shape keys that make it together, standard ones or as SHAPES writes them.
PAIRS = dict(blink=('blinkLeft', 'blinkRight'), lookUp=('eyelookupleft', 'eyelookupright'), lookDown=('eyelookdownleft', 'eyelookdownright'), lookLeft=('eyelookoutleft', 'eyelookinright'),
             lookRight=('eyelookinleft', 'eyelookoutright'))


def swapped(slots):return {(SIDES[s.startswith('left')]+s[len(SIDES[s.startswith('right')]):] if s.startswith(SIDES) else s): b for s, b in slots.items()}


def body(bones, usable, weight):
    """(the name of the table its bones follow or 'structure', slot -> bone, the required slots without one). weight: how much skin
    each bone holds."""
    parent = [b.parent for b in bones]; system, slots = named([b.name for b in bones], parent, [int(i) for i in np.flatnonzero(usable)])
    if required(slots) < len(REQUIRED):
        guess = guessed(bones, parent, usable, weight)
        if 'leftUpperLeg' in guess and known(bones[guess['leftUpperLeg']].name)[0] == 'right':guess = swapped(guess)
        if required(guess) > required(slots):
            for slot, b in slots.items():
                above = nearest(slot, guess)
                if slot not in guess and b not in guess.values() and above is not None and guess[above] in ancestors(parent, b):guess[slot] = b
            system, slots = 'structure', guess
        elif required(filled := joined(slots, guess, parent)) > required(slots):system, slots = 'structure', filled
    return system, slots, [s for s in REQUIRED if s not in slots]


def guessed(bones, parent, usable, weight):
    """Slot -> bone by where the bones lie, her left at +X or +Z, whichever finds more; {} when they make no body."""
    use = [int(i) for i in np.flatnonzero(usable) if not SPREADS.search(bones[i].name)]
    if not use:return {}
    at = np.array([b.head for b in bones]); tall = max(float(np.ptp(at[use, 1])), 1e-6); lines = {b: [b, *ancestors(parent, b)] for b in use}; children = {b: [] for b in use}
    for b in use:
        if (up := next((a for a in lines[b][1:] if a in lines), None)) is not None:children[up].append(b)
    def uneven(axis):
        """How far the skeleton is from its mirror image."""
        turned = at[use].copy(); turned[:, axis] = 2*np.median(turned[:, axis])-turned[:, axis]; return np.mean([np.linalg.norm(at[use]-p, axis=1).min() for p in turned])
    return max((limbs(axis, at, use, lines, children, weight, tall) for axis in sorted((0, 2), key=uneven) if np.ptp(at[use, axis]) > .04*tall), key=required, default={})


def limbs(side, at, use, lines, children, weight, tall):
    """guessed() with her left along the axis `side`. lines: each bone with those above it; children: those next below it."""
    x, y = at[:, side]-np.median(at[use, side]), at[:, 1]; low = y[use].min()
    def meet(tips):
        common = set.intersection(*(set(lines[t]) for t in tips)); return next((b for b in lines[tips[0]] if b in common and b in lines), None)
    def path(top, tip):line = lines[tip]; return [b for b in line[:line.index(top)][::-1] if b in lines]
    feet, hands = [], []
    for s in (1, -1):
        mine = [b for b in use if s*x[b] > .02*tall]
        if not mine:return {}
        feet.append(min(mine, key=lambda b: y[b])); high = [b for b in mine if y[b] > low+.35*tall]
        if not high:return {}
        hands.append(max(high, key=lambda b: s*x[b]))
    hips, chest = meet(feet+hands), meet(hands)
    if hips is None or hips == chest:return {}
    out = {'hips': hips}; torso = path(hips, chest); out.update(zip(('spine', 'chest', 'upperChest') if len(torso) < 4 else ('spine',), torso))
    if len(torso) > 3:out.update(chest=torso[len(torso)//2], upperChest=torso[-1])
    def limb(top, tip, s, hand):
        """(the three joints of a limb, the bones before them, those after): its longest two parts in a row."""
        line = []
        for b in path(top, tip):
            if s*x[b] > .02*tall and (not line or np.linalg.norm(at[b]-at[line[-1]]) > .01*tall):line.append(b)
        parts = [np.linalg.norm(at[b]-at[a]) for a, b in zip(line, line[1:])]
        if len(line) < 3:return None
        # A hand is where the fingers part.
        palm = [i for i, b in enumerate(line) if i > 1 and len(children[b]) > 2] if hand else []
        both = [min(parts[i:i+2]) for i in range(len(line)-2)]; k = palm[-1]-2 if palm else max(i for i, v in enumerate(both) if v >= (.7 if hand else 1)*max(both)); return line[k:k+3], line[:k], line[k+3:]
    for name, s, foot, hand in zip(SIDES, (1, -1), feet, hands):
        arm, leg = limb(chest, hand, s, True), limb(hips, foot, s, False)
        if not arm or not leg:continue
        out.update(zip((name+p for p in SIDED[1:4]), arm[0])); out.update(zip((name+p for p in SIDED[4:7]), leg[0]))
        if arm[1]:out[name+'Shoulder'] = arm[1][-1]
        if leg[2]:out[name+'Toes'] = leg[2][0]
    # The head holds the most skin of what rises from the chest in the middle.
    rising = [chest]
    for b in rising:rising += [c for c in children[b] if abs(x[c]) < .03*tall and y[c] > y[b] and c not in out.values()]
    if len(rising) > 1:
        out['head'] = max(rising[1:], key=lambda b: weight[b]); neck = path(chest, out['head'])
        if len(neck) > 1:out['neck'] = neck[0]
    return out


def flat(v):
    v = np.array([v[0], v[2]]); size = np.linalg.norm(v); return v/size if size > 1e-6 else np.zeros(2)


def turn(bones, meshes, slots):
    """The matrix of the quarter turns that make her face +Z, by her toes, her face and the names of her sides."""
    at = np.array([b.head for b in bones]); parent = [b.parent for b in bones]; ahead = np.zeros(2)
    def held(bone):
        """The vertices `bone` and what hangs from it hold, one array a mesh."""
        under = np.array([i == bone or bone in ancestors(parent, i) for i in range(len(bones))]); return [(m.weights*under[m.joints]).sum(1) > .5 for m in meshes]
    for s in SIDES:
        points = np.concatenate([m.positions[k] for m, k in zip(meshes, held(slots[s+'Foot']))])
        if len(points):
            # A foot reaches further before the ankle than behind it.
            low, high = points.min(0), points.max(0); ahead += ((low+high)/2-at[slots[s+'Foot']])[[0, 2]]/max(np.ptp(points[:, [0, 2]], axis=0).max(), 1e-6)
    head = held(slots['head']); skull = np.concatenate([m.positions[k] for m, k in zip(meshes, head)])
    if 'leftEye' in slots and 'rightEye' in slots:ahead += flat(at[slots['leftEye']]+at[slots['rightEye']]-2*at[slots['head']])
    elif len(skull) and (moved := [m.positions[a[k[a]]] for m, k in zip(meshes, head) for a, _ in m.morphs.values()]) and sum(map(len, moved)):ahead += flat(np.concatenate(moved).mean(0)-(skull.min(0)+skull.max(0))/2)
    if known(bones[slots['leftUpperLeg']].name)[0] == 'left':ahead += flat(np.cross(at[slots['leftUpperLeg']]-at[slots['rightUpperLeg']], (0, 1, 0)))
    quarters = round(np.arctan2(*ahead)/(np.pi/2)); c, s = ((1, 0), (0, -1), (-1, 0), (0, 1))[quarters % 4]; return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], float)


def stand(bones, meshes, slots, left_out):
    """Turn her to face +Z and bring a height no person has to HEIGHT; returns her slots, her left at +X."""
    way = turn(bones, meshes, slots); extent = [np.ptp(m.positions, axis=0).max() for m in meshes]
    # A mesh of a hidden prop, shrunk to nothing and with no shape key to grow it, shows nowhere.
    points = [m.positions[:, 1] for m, e in zip(meshes, extent) if e >= 1e-4*max(extent) or any(len(at) for at, _ in m.morphs.values())]; tall = max(p.max() for p in points)-min(p.min() for p in points); size = 1.
    if tall > 0 and not HEIGHTS[0] <= tall <= HEIGHTS[1]:size = HEIGHT/tall; left_out.append('height:%.3g' % tall)
    for b in bones:b.head = size*(way@b.head)
    for m in meshes:
        m.positions, m.normals = size*(m.positions@way.T), m.normals@way.T; m.morphs = {n: (at, size*(moves@way.T)) for n, (at, moves) in m.morphs.items()}
    return swapped(slots) if bones[slots['leftUpperLeg']].head[0] < bones[slots['rightUpperLeg']].head[0] else slots


def key(name):
    """Maya puts the deformer's name before a shape key's, VRoid the mesh's."""
    return re.sub('^blendshape[0-9]*(?=.)|^.*(?=fcl(all|eye|mth|brw))', '', ''.join(MARKS.get(w, w) for w in words(name)))


def expressions(meshes):
    # A shape key that moves nothing stands in no other's way.
    names = list(dict.fromkeys(n for m in meshes for n, (at, _) in m.morphs.items() if len(at))); by = {}
    for n in names:by.setdefault(key(n), n)
    alone = {standard: standard if standard in names else next((by[w] for w in wanted.split() if w in by), None) for standard, wanted in SHAPES.items()}; called = {n: s for s, n in alone.items() if n is not None}
    made = {called.get(n, n): [n] for n in names}
    for standard, pair in PAIRS.items():
        both = [alone.get(w) or by.get(w) for w in pair]
        if alone[standard] is None and None not in both:made[standard] = both
    start, moves = 0, {n: ([np.empty(0, int)], [np.empty((0, 3))]) for n in made}
    for m in meshes:
        if not m.morphs:continue
        for standard, own in made.items():
            for n in own:
                if n in m.morphs:moves[standard][0].append(m.morphs[n][0]+start); moves[standard][1].append(m.morphs[n][1])
        start += len(m.positions)
    moves = {n: tuple(np.concatenate(v) for v in rows) for n, rows in moves.items()}
    return {standard: Expression([(i, n, 1.) for n in own for i, m in enumerate(meshes) if n in m.morphs], blocks(moves, standard, start)) for standard, own in made.items() if len(moves[standard][0])}
