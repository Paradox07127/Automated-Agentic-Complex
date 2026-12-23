"""Which humanoid bone each name of a skeleton means, for models and motions.

The bone names and the way the tables are scored are from the human_bone_mapper of VRM Add-on for Blender
(https://github.com/saturday06/VRM-Addon-for-Blender), used under the MIT License: Copyright (c) 2018 iCyP, Copyright (c) 2022 saturday06."""
import re
import unicodedata

from .model import REQUIRED, bad_model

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
    """(side or '', the name without its side, its system's prefix, case and separators)."""
    parts = PREFIX.sub('', ' '.join(words(name.rsplit(':', 1)[-1]))).split()
    at = next((i for i, w in enumerate(parts) if w in MARKS), None); side = '' if at is None else MARKS[parts.pop(at)]; base = ''.join(parts)
    if not side and (m := re.match('(left|right)(?=.)', base)):side, base = m[0], base[m.end():]
    return side, base


def table(mark, centre, sided, *fingers):
    """(what shows in a bone name of its files, slot without its side -> its bone's names). fingers: (five names, the ends of a
    finger's three joints)."""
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
                                                                                                                     for joints in ('123', ('01', '02', '03'), ('001', '002', '003')))),
    # Older motion files, whose sided shoulder and hip are the limb's own joints.
    'bvh': table('$^', 'hips|hip|pelvis spine|lowback|abdomen chest - neck|neck1 head', 'collar|clavicle uparm|arm|shldr|shoulder lowarm|forearm|elbow hand|wrist upleg|hip|thigh lowleg|leg|knee|shin ankle|foot toebase|toe|foot -')}


def ancestors(parent, b):
    """The bones above b, nearest first."""
    out = []
    while (b := parent[b]) >= 0:
        out.append(b)
        if len(out) > len(parent):raise bad_model('skeleton', b)
    return out


def matched(names, found, parent):
    """Slot -> bone by one table's names; found: known() of a bone -> the bones."""
    out = {}
    for slot in ABOVE:
        side = next((s for s in SIDES if slot.startswith(s)), ''); used = set(out.values()); above = nearest(slot, out)
        fits = [b for n in names.get(slot[len(side):], ()) for b in found.get((side, n), ()) if b not in used and (above is None or out[above] in ancestors(parent, b))]
        if fits:out[slot] = fits[0]
    return out


def required(slots):return sum(s in slots for s in REQUIRED)


def nearest(slot, slots):
    above = ABOVE[slot]
    while above is not None and above not in slots:above = ABOVE[above]
    return above


def joined(slots, more, parent):
    """slots with the slots of `more` they lack, each below the bone of the slot above it and above those of the slots below it."""
    out = dict(slots)
    for slot in ABOVE:
        if slot in out or (b := more.get(slot)) is None or b in out.values():continue
        above, below = nearest(slot, out), [out[s] for s in out if nearest(s, {**out, slot: b}) == slot]
        if (above is None or out[above] in ancestors(parent, b)) and all(b in ancestors(parent, c) for c in below):out[slot] = b
    return out


def named(names, parent, usable):
    """(the name of the table the usable bones follow, slot -> bone)."""
    found = {}
    for i in usable:found.setdefault(known(names[i]), []).append(i)
    def score(row):name, (mark, _), slots = row; return required(slots), len(slots), any(re.search(mark, names[i]) for i in usable)
    rows = [(name, t, matched(t[1], found, parent)) for name, t in TABLES.items()]; system, _, slots = max(rows, key=score)
    # A slot its system finds no bone for takes the one bone the other systems name for it.
    more = {}
    for name, _, other in rows:
        if name != system:
            for slot, b in other.items():more.setdefault(slot, set()).add(b)
    return system, joined(slots, {slot: b for slot, (b, *rest) in more.items() if not rest}, parent)
