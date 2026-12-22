"""What a file without humanoid fields leaves open: which bones are the body's, which way she faces, how tall she is and what its
shape keys mean.

The bone names and the way the tables are scored are from the human_bone_mapper of VRM Add-on for Blender
(https://github.com/saturday06/VRM-Addon-for-Blender), used under the MIT License: Copyright (c) 2018 iCyP, Copyright (c) 2022 saturday06."""
import re
import unicodedata

import numpy as np

from .model import REQUIRED, Expression
from .pmx import CLOSES, HEIGHT, HEIGHTS, SHAPES as SHOWS, ancestors

SIDES = ('left', 'right')
CENTRE = ('hips', 'spine', 'chest', 'upperChest', 'neck', 'head')
SIDED = ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'Eye')
FINGERS = [*('Thumb'+p for p in ('Metacarpal', 'Proximal', 'Distal')), *(f+p for f in ('Index', 'Middle', 'Ring', 'Little') for p in ('Proximal', 'Intermediate', 'Distal'))]
# Each slot's nearest slot above it, which comes before it.
ABOVE = {'hips': None, **dict(zip(CENTRE[1:], CENTRE))}
for _s in SIDES:
    ABOVE.update({_s+'Shoulder': 'upperChest', _s+'UpperLeg': 'hips', _s+'Eye': 'head'})
    ABOVE.update({_s+b: _s+a for a, b in zip(SIDED[:3]+SIDED[4:7], SIDED[1:4]+SIDED[5:8])})
    ABOVE.update({_s+f: _s+(FINGERS[i-1] if i % 3 else 'Hand') for i, f in enumerate(FINGERS)})
MARKS = dict(l='left', r='right', left='left', right='right', 左='left', 右='right')
WORDS = re.compile(r'[左右]|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+|[^\W\d_A-Za-z]+')
PREFIX = re.compile(r'^(mixamorig( \d+)?|bip \d+|cc base|j (bip|adj)( c)?|def|org) ')


def words(name):return [w.lower() for w in WORDS.findall(unicodedata.normalize('NFKC', name))]


def known(name):
    """('left', 'right' or '', the name without its side, its system's prefix, case and separators)."""
    parts = PREFIX.sub('', ' '.join(words(name.rsplit(':', 1)[-1]))).split()
    at = next((i for i, w in enumerate(parts) if w in MARKS), None); side = '' if at is None else MARKS[parts.pop(at)]; base = ''.join(parts)
    if not side and (m := re.match('(left|right)(?=.)', base)):side, base = m[0], base[m.end():]
    return side, base


def table(mark, centre, sided, *fingers):
    """(what shows in a bone name of its files, slot without its side -> the names its bone may have). fingers: (five names, the ends of
    a finger's three joints)."""
    names = ['|'.join(column) for column in zip(*([f+j for f in five.split() for j in joints] for five, joints in fingers))]
    return mark, {s: [known(n)[1] for n in several.split('|')] for s, several in zip((*CENTRE, *SIDED, *FINGERS), (*centre.split(), *sided.split(), *names)) if several != '-'}


# Of two tables that find as much the one whose mark shows wins.
TABLES = {
    'mixamo': table('^mixamorig', 'Hips Spine Spine1 Spine2 Neck Head', 'Shoulder Arm ForeArm Hand UpLeg Leg Foot ToeBase Eye', ('HandThumb HandIndex HandMiddle HandRing HandPinky', '123')),
    'ready_player_me': table('^Hips$', 'Hips Spine Spine1 Spine2 Neck Head', 'Shoulder Arm ForeArm Hand UpLeg Leg Foot ToeBase Eye', ('HandThumb HandIndex HandMiddle HandRing HandPinky', '123')),
    'unreal': table('^ik_', 'pelvis spine_01 spine_02 spine_03 neck_01 head', 'clavicle upperarm lowerarm hand thigh calf foot ball -', ('thumb_ index_ middle_ ring_ pinky_', ('01', '02', '03'))),
    'biped': table('^Bip001', 'Pelvis Spine Spine2|Spine1 - Neck Head', 'Clavicle UpperArm Forearm Hand Thigh Calf Foot Toe0 -', ('Finger0 Finger1 Finger2 Finger3 Finger4', ('', '1', '2'))),
    'rocketbox': table('^Bip0[12] ', 'Pelvis Spine1 Spine2 - Neck Head', 'Clavicle UpperArm Forearm Hand Thigh Calf Foot Toe0 Eye', ('Finger0 Finger1 Finger2 Finger3 Finger4', ('', '1', '2'))),
    'vroid': table('^J_Bip', 'Hips Spine Chest UpperChest Neck Head', 'Shoulder UpperArm LowerArm Hand UpperLeg LowerLeg Foot ToeBase FaceEye', ('Thumb Index Middle Ring Little', '123')),
    'rigify': table('^(DEF|ORG)-', 'spine spine.001 spine.002 spine.003 spine.004 spine.006', 'shoulder upper_arm forearm hand thigh shin foot toe eye', ('thumb. f_index. f_middle. f_ring. f_pinky.', ('01', '02', '03'))),
    'character_creator': table('^CC_Base', 'Hip Waist Spine01 Spine02 NeckTwist01 Head', 'Clavicle Upperarm Forearm Hand Thigh Calf Foot ToeBase Eye', ('Thumb Index Mid Ring Pinky', '123'),
                               ('Finger0 Finger1 Finger2 Finger3 Finger4', '012')),
    # Plain English, for rigs of no system.
    'plain': table('$^', 'hips|hip|pelvis spine|spine1|waist|torso chest|spine2 upperchest neck head', 'shoulder|clavicle|collar upperarm|uparm|bicep|arm lowerarm|forearm|elbow hand|wrist '
                   'upperleg|upleg|thigh|quad|leg lowerleg|calf|shin|knee|leg foot|ankle toes|toe|toebase|ball eye', *((five, joints) for five in ('thumb index middle ring pinky', 'thumb index middle ring little')
                                                                                                                     for joints in ('123', ('01', '02', '03'), ('001', '002', '003'))))}
# A guess leaves out bones that only spread a limb's turn.
SPREADS = re.compile('twist|roll|share|_end$|nub$', re.I)
# Standard expression -> the shape keys that are it, the surest first.
SHAPES = dict(aa='vrcvaa visemeaa fclmtha moutha aa a jawopen', ih='vrcvih vrcvi visemei visemeih fclmthi mouthi ih i', ou='vrcvou vrcvu visemeu visemeou fclmthu mouthu ou u mouthpucker',
              ee='vrcve vrcvee visemee visemeee fclmthe mouthe ee e', oh='vrcvoh vrcvo visemeo visemeoh fclmtho moutho oh o mouthfunnel',
              blink='blink eyesclosed eyeclose eyesclose eyeblink fcleyeclose', blinkLeft='blinkleft eyeblinkleft winkleft leftblink leftwink fcleyecloseleft',
              blinkRight='blinkright eyeblinkright winkright rightblink rightwink fcleyecloseright', happy='happy joy fclalljoy', angry='angry anger fclallangry', sad='sad sorrow sadness fclallsorrow',
              relaxed='relaxed fun fclallfun', surprised='surprised surprise fclallsurprised', lookUp='lookup', lookDown='lookdown', lookLeft='lookleft', lookRight='lookright')
# Standard expression -> the two shape keys that make it together, standard ones or as SHAPES writes them.
PAIRS = dict(blink=('blinkLeft', 'blinkRight'), lookUp=('eyelookupleft', 'eyelookupright'), lookDown=('eyelookdownleft', 'eyelookdownright'), lookLeft=('eyelookoutleft', 'eyelookinright'),
             lookRight=('eyelookinleft', 'eyelookoutright'))


def matched(names, found, parent):
    """Slot -> bone by one table's names; found: known() of a bone -> the bones. Each hangs from the bone of the slot above it."""
    out = {}
    for slot, above in ABOVE.items():
        side = next((s for s in SIDES if slot.startswith(s)), ''); used = set(out.values())
        while above is not None and above not in out:above = ABOVE[above]
        fits = [b for n in names.get(slot[len(side):], ()) for b in found.get((side, n), ()) if b not in used and (above is None or out[above] in ancestors(parent, b))]
        if fits:out[slot] = fits[0]
    return out


def required(slots):return sum(s in slots for s in REQUIRED)


def swapped(slots):return {(SIDES[s.startswith('left')]+s[len(SIDES[s.startswith('right')]):] if s.startswith(SIDES) else s): b for s, b in slots.items()}


def body(bones, usable, weight):
    """(the name of the table its bones follow or 'structure', slot -> bone, the required slots without one). usable: the bones that may be the body's; weight: how much
    skin each bone holds."""
    parent = [b.parent for b in bones]; found = {}
    for i in np.flatnonzero(usable):found.setdefault(known(bones[i].name), []).append(int(i))
    def score(row):name, (mark, _), slots = row; return required(slots), len(slots), any(re.search(mark, bones[i].name) for i in np.flatnonzero(usable))
    rows = [(name, t, matched(t[1], found, parent)) for name, t in TABLES.items()]; system, _, slots = max(rows, key=score)
    # A slot its system finds no bone for takes the one bone the other systems name for it.
    more = {}
    for name, _, other in rows:
        if name != system:
            for slot, b in other.items():more.setdefault(slot, set()).add(b)
    slots = joined(slots, {slot: b for slot, (b, *rest) in more.items() if not rest}, parent)
    if required(slots) < len(REQUIRED):
        guess = guessed(bones, parent, usable, weight)
        if 'leftUpperLeg' in guess and known(bones[guess['leftUpperLeg']].name)[0] == 'right':guess = swapped(guess)
        if required(guess) > required(slots):
            for slot, b in slots.items():
                above = ABOVE[slot]
                while above is not None and above not in guess:above = ABOVE[above]
                if slot not in guess and b not in guess.values() and above is not None and guess[above] in ancestors(parent, b):guess[slot] = b
            system, slots = 'structure', guess
        elif required(filled := joined(slots, guess, parent)) > required(slots):system, slots = 'structure', filled
    return system, slots, [s for s in REQUIRED if s not in slots]


def nearest(slot, slots):
    """The nearest slot above `slot` that slots has, None without one."""
    above = ABOVE[slot]
    while above is not None and above not in slots:above = ABOVE[above]
    return above


def joined(slots, more, parent):
    """slots with the slots of `more` they lack, each bone of one slot only, below the bone of the slot above it and above those of the slots below it."""
    out = dict(slots)
    for slot in ABOVE:
        if slot in out or (b := more.get(slot)) is None or b in out.values():continue
        above, below = nearest(slot, out), [out[s] for s in out if nearest(s, {**out, slot: b}) == slot]
        if (above is None or out[above] in ancestors(parent, b)) and all(b in ancestors(parent, c) for c in below):out[slot] = b
    return out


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
    """guessed() with her left along the axis `side`. at: the bones' places; use: the bones that may be the body's; lines: each with those above it; children: those next below it."""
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
        """(the three joints of a limb, the bones before them, those after): its longest two parts in a row, of an arm the last about as long."""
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
    """The direction of v along the ground, zero without one."""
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
    """A shape key's name as SHAPES writes it: Maya puts the deformer's name before it, VRoid the mesh's."""
    return re.sub('^blendshape[0-9]*(?=.)|^.*(?=fcl(all|eye|mth|brw))', '', ''.join(MARKS.get(w, w) for w in words(name)))


def expressions(meshes):
    """Name -> Expression of each shape key, under its standard name where it has one."""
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
    def dense(n):
        out = np.zeros((start, 3)); at, way = moves.get(n, (np.empty(0, int), np.empty((0, 3)))); np.add.at(out, at, way); return out
    lids, vowels = dense('blink'), ('aa', 'ih', 'ou', 'ee', 'oh'); mouth = max((np.linalg.norm(dense(v), axis=1) for v in vowels), key=np.sum); closed, spoken = max((lids*lids).sum(), 1e-12), max(mouth.sum(), 1e-9)
    def blocks(name):
        """pmx.blocks() of a shape key."""
        at, way = moves[name]; return not name.startswith('blink') and bool((way*lids[at]).sum() > CLOSES*closed), name not in vowels and bool(np.linalg.norm(way[mouth[at] > 1e-4], axis=1).sum() > SHOWS*spoken)
    return {standard: Expression([(i, n, 1.) for n in own for i, m in enumerate(meshes) if n in m.morphs], *blocks(standard)) for standard, own in made.items() if len(moves[standard][0])}
